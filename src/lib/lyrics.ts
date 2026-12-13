import { authHeaders, normalizeServerUrl } from './jellyfin.ts'

/**
 * Lyrics for the ASCII Milkdrop + Lyrics mode.
 *
 * Jellyfin serves lyrics from `.lrc` sidecar files through
 * `GET /Audio/{itemId}/Lyrics`. The response shape has changed twice:
 *
 *   10.9+   `{ Metadata, Lyrics: [{ Text, Start, Cues }] }`
 *   10.8    `{ LyricList: [{ Text, Start }] }`
 *   older   `{ Lyrics: "<raw LRC text>" }`, and some servers answer plain LRC at all
 *
 * `Start` is in ticks (100 ns), and nullable. All four shapes are accepted here:
 * a server version we do not recognise costs one line of parsing, not a broken
 * visualization, and a server with no lyrics is the ordinary case, not an error.
 */

/** One timed line. `start`/`end` are seconds, `cues` are per-word timings. */
export type LyricLine = {
  start: number
  end: number
  text: string
  cues: LyricCue[]
}

/**
 * A time-aligned slice of the line: characters `[from, to)` are sung at `start`.
 * `start`/`end` are ABSOLUTE seconds on the track's clock — the unit Jellyfin sends.
 */
export type LyricCue = {
  start: number
  end: number
  from: number
  to: number
}

export type LyricsSource = {
  lines: LyricLine[]
  /** True when the file carried no timestamps and we spread the lines evenly. */
  synthesized: boolean
}

export type LyricCase = 'normal' | 'upper'
export const LYRIC_CASE_DEFAULT: LyricCase = 'upper'

const baseLyricGlyphs = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  ...'0123456789',
  ...' .,:;!?\'"&%#()-+/',
]
export const LYRIC_LEGACY_GLYPH_COUNT = baseLyricGlyphs.length
export const LYRIC_BLANK_GLYPH = baseLyricGlyphs.indexOf(' ')

// The atlas can omit the lowercase block while preserving every legacy glyph index.
export const LYRIC_GLYPHS = [...baseLyricGlyphs, ...'abcdefghijklmnopqrstuvwxyz']

const TICKS_PER_SEC = 10_000_000

const glyphIndexByChar = new Map(LYRIC_GLYPHS.map((ch, i) => [ch, i]))

/** Atlas index of a character inside `LYRIC_GLYPHS`, or -1 when it cannot be drawn. */
export function lyricGlyphIndex(ch: string): number {
  return glyphIndexByChar.get(ch) ?? -1
}

function ticksToSec(ticks: unknown): number | null {
  // `Number(null)` is 0, and 0 is a legal timestamp: a nullable `Start` that arrives as
  // null is an UNTIMED line, and reading it as "at zero seconds" plays the whole song's
  // words at the start. `Number.isFinite` does not catch null on its own.
  if (ticks === null || ticks === undefined || ticks === '') {
    return null
  }

  const n = Number(ticks)
  if (!Number.isFinite(n)) {
    return null
  }
  return n / TICKS_PER_SEC
}

/** LRC metadata keys. `[ar: …]`, `[length: …]` and friends are not sung. */
const LRC_METADATA_KEYS = new Set([
  'ar', 'ti', 'au', 'al', 'by', 'offset', 're', 've', 'lm', 'length', 'author', 'title', 'album',
])

function metadataTag(line: string): boolean {
  const match = /^\[\s*([a-zA-Z]{1,8})\s*:/.exec(line)
  return match !== null && LRC_METADATA_KEYS.has(match[1].toLowerCase())
}

/**
 * Parse LRC text. Handles repeated timestamps on one line (`[00:12.30][00:45.10]text`),
 * one-, two- and three-digit fractions, and the `[offset:±ms]` directive — which LRC
 * defines as a property of the WHOLE file, so it is collected in a first pass and
 * applied to every line no matter where the directive sits.
 *
 * A timed line with an empty body is kept as a REST (`text: ''`): files use bare
 * timestamps to mark the end of a phrase, and dropping them would leave the previous
 * line on screen through the silence.
 *
 * Lines with no timestamp come back as `start: null` — that includes `[ar: …]`-style
 * metadata, which `buildLyricSource` throws away, and a plain lyric dump with no timing
 * at all, which it spreads evenly.
 */
export function parseLrc(text: string): ParsedLyricLine[] {
  const raw = text.split('\n').map((l) => l.trim()).filter(Boolean)

  // Pass 1: the file-wide offset.
  let offsetSec = 0
  for (const line of raw) {
    const offsetMatch = /^\[offset:\s*([-+]?\d+)\s*\]$/.exec(line)
    if (offsetMatch) {
      offsetSec = Number(offsetMatch[1]) / 1000
    }
  }

  const out: ParsedLyricLine[] = []
  const stamp = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g

  for (const line of raw) {
    if (metadataTag(line) && !stamp.test(line)) {
      stamp.lastIndex = 0
      continue
    }
    stamp.lastIndex = 0

    const starts: number[] = []
    let match: RegExpExecArray | null
    let consumed = 0

    while ((match = stamp.exec(line)) !== null) {
      // Only the timestamp RUN at the start of the line is timing. A `[00:12]` in the
      // middle of a sentence is part of the words.
      if (match.index !== consumed) {
        break
      }
      consumed += match[0].length
      const fraction = match[3] ? Number(`0.${match[3]}`) : 0
      starts.push(Number(match[1]) * 60 + Number(match[2]) + fraction)
      stamp.lastIndex = match.index + match[0].length
    }

    if (!starts.length) {
      if (consumed === 0 && metadataTag(line)) {
        continue
      }
      out.push({ start: null, text: line })
      continue
    }

    // `[00:01][ar:Artist]` — a tag carrying a timestamp is still not a sung line.
    let body = line.slice(consumed).trim()
    if (metadataTag(body)) {
      continue
    }
    if (!body) {
      body = ''
    }

    for (const start of starts) {
      out.push({ start: start + offsetSec, text: body })
    }
  }

  return out
}

/** One line as the parser read it: `start` null means "no timestamp on this line". */
export type ParsedLyricLine = {
  start: number | null
  text: string
  cues?: LyricCue[]
}

/**
 * Turn parsed lines into a singable schedule.
 *
 * `end` is the next line's start — the natural window for a line is "until the next
 * line begins" — clamped to the track length, and the last line runs to the end of the
 * song (files that run past the known length are trimmed, and a line whose window is
 * empty keeps a floor so the reveal has time to finish).
 *
 * An LRC file with no timestamps at all (plenty exist: plain lyric dumps saved as
 * `.lrc`) is spread evenly across the track, the usual karaoke fallback.
 */
export function buildLyricSource(
  parsed: ParsedLyricLine[],
  durationSec: number,
): LyricsSource {
  const knownDuration = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0
  // Rests (empty text) are only meaningful against a timed file; an untimed dump of
  // blank lines is nothing to sing.
  const usable = parsed.filter((l) => l.text.trim().length > 0 || (l.start !== null && l.text === ''))
  const timed = usable.filter((l) => l.start !== null)

  if (!timed.length) {
    const singable = usable.filter((l) => l.text.trim().length > 0)
    if (!singable.length) {
      return { lines: [], synthesized: false }
    }

    const span = knownDuration > 0 ? knownDuration : singable.length * 6
    const step = span / singable.length
    return {
      lines: singable.map((l, i) => ({
        start: i * step,
        end: (i + 1) * step,
        text: l.text.trim(),
        cues: l.cues ?? [],
      })),
      synthesized: true,
    }
  }

  // Stable sort by start. Equal starts keep file order, and `findActiveLine` takes the
  // earliest of them, which is what an LRC file's repeated chorus tag means.
  const sorted = timed
    .map((l, at) => ({ line: l, at }))
    .sort((a, b) => (a.line.start as number) - (b.line.start as number) || a.at - b.at)

  const lines: LyricLine[] = []

  for (let i = 0; i < sorted.length; i += 1) {
    const raw = sorted[i].line
    const start = Math.max(0, raw.start as number)
    const next = sorted[i + 1]?.line.start as number | undefined

    let end = start + LATE_LINE_SEC
    if (next !== undefined && next > start) {
      end = next
    }
    if (knownDuration > 0) {
      end = Math.min(end, knownDuration)
    }
    // A window collapsed by the track length (or by equal timestamps) still needs a
    // span for the reveal to run across.
    if (end <= start) {
      end = start + MIN_LINE_SEC
    }

    lines.push({
      start,
      end,
      text: raw.text.trim(),
      cues: sanitizeCues(raw.cues ?? [], [...raw.text.trim()].length, start, end),
    })
  }

  return { lines, synthesized: false }
}

/** Floor for a line whose window collapsed to nothing. */
const MIN_LINE_SEC = 1.2

/**
 * Drop cues that cannot be applied: coordinates outside the line, inverted ranges, and
 * times outside the line's window. A cue is a hint about WHEN a word is sung; a bad one
 * must be ignored, not trusted into a reveal time of 89 seconds.
 *
 * Cue times stay ABSOLUTE (seconds on the track's clock, the unit Jellyfin sends) and
 * are clamped into `[start, end]`; `charRevealTimes` converts to the line's own frame.
 * Keeping them absolute is what lets `applyCues` attach cues to a line that has already
 * been through this function without subtracting the start twice.
 */
export function sanitizeCues(cues: LyricCue[], length: number, start: number, end: number): LyricCue[] {
  return cues
    .filter((cue) => Number.isFinite(cue.start) && Number.isFinite(cue.end))
    .map((cue) => ({
      start: Math.min(end, Math.max(start, cue.start)),
      end: Math.min(end, Math.max(start, cue.end)),
      from: Math.max(0, Math.floor(cue.from)),
      to: Math.min(length, Math.floor(cue.to)),
    }))
    .filter((cue) => cue.to > cue.from)
    // Sorted by CHARACTER, not by time: `charRevealTimes` walks the line's characters
    // and consumes cues in character order. Sorting by time makes a line whose cues
    // arrive out of character order skip the cue it does have.
    .sort((a, b) => a.from - b.from || a.start - b.start)
}

/** How long the final line of a timed file stays on screen. */
const LATE_LINE_SEC = 6

/** Attach word timings to a line, sanitized against it. Cue seconds are absolute. */
export function applyCues(line: LyricLine, cues: LyricCue[]): LyricLine {
  return { ...line, cues: sanitizeCues(cues, [...line.text].length, line.start, line.end) }
}

/**
 * Reveal time (seconds from the line's start) for every character of `text`.
 *
 * A line with cues fills word by word in real time, which is what makes the splat read
 * as karaoke; a line without them reveals over `LYRIC_FILL_RATIO` of its window, in
 * reading order. Character positions count CODE POINTS, matching how the splat builds
 * its glyph list, so surrogate pairs stay aligned with their cues.
 */
export function charRevealTimes(line: LyricLine): number[] {
  const chars = [...line.text]
  const span = Math.max(0.35, line.end - line.start)
  const defaultTimes = chars.map((_, i) => (i / Math.max(1, chars.length)) * span * LYRIC_FILL_RATIO)

  if (!line.cues.length) {
    return defaultTimes
  }

  // A cue range is [from, to) over code points. Words are contiguous, so walking the
  // line once against the sorted cues covers every character; anything outside a cue
  // keeps its reading-order time.
  const times = [...defaultTimes]
  let cueAt = 0

  for (let i = 0; i < chars.length; i += 1) {
    while (cueAt < line.cues.length && line.cues[cueAt].to <= i) {
      cueAt += 1
    }
    const cue = line.cues[cueAt]
    if (cue && i >= cue.from && i < cue.to) {
      times[i] = Math.max(0, cue.start - line.start)
    }
  }

  return times
}

/** Fraction of a line's window its characters reveal across. */
export const LYRIC_FILL_RATIO = 0.62

/** The index of a line that is live at `timeSec`, or -1 when none is. */
export function findActiveLine(lines: LyricLine[], timeSec: number): number {
  if (!lines.length || !Number.isFinite(timeSec)) {
    return -1
  }

  let lo = 0
  let hi = lines.length - 1

  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (lines[mid].start <= timeSec) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }

  return timeSec >= lines[lo].start && timeSec < lines[lo].end ? lo : -1
}

// ---------------------------------------------------------------- Jellyfin fetch

type RawCue = { Position?: number; EndPosition?: number; Start?: number; End?: number }
type RawLine = {
  Start?: number | null
  Text?: string
  Cues?: RawCue[]
}
type RawLyricPayload = {
  Lyrics?: RawLine[] | string
  LyricList?: RawLine[]
  Metadata?: { Offset?: number | null }
}

/**
 * Fetch a track's lyrics. `null` means "nothing to show": no lyrics on the server, an
 * item we cannot read, a network failure. Lyrics are a garnish, so none of those is
 * worth an error line in the UI.
 */
export async function fetchLyrics(
  serverUrl: string,
  itemId: string,
  token: string,
  durationSec: number,
): Promise<LyricsSource | null> {
  const base = normalizeServerUrl(serverUrl)
  const response = await fetch(`${base}/Audio/${encodeURIComponent(itemId)}/Lyrics`, {
    headers: authHeaders(token),
  })

  if (response.status === 404) {
    return null
  }

  if (!response.ok) {
    throw new Error(`Lyrics request failed (${response.status})`)
  }

  const body = await response.text()
  return parseLyricPayload(body, durationSec)
}

/** Public for tests: the payload shape juggling behind `fetchLyrics`. */
export function parseLyricPayload(body: string, durationSec: number): LyricsSource | null {
  let offsetSec = 0
  let parsed: ParsedLyricLine[] = []
  const cuesByIndex: { index: number; cues: LyricCue[] }[] = []

  let payload: RawLyricPayload | null
  try {
    payload = JSON.parse(body) as RawLyricPayload
  } catch {
    payload = null
  }

  if (payload && typeof payload === 'object') {
    offsetSec = (ticksToSec(payload.Metadata?.Offset) ?? 0)

    const rawLines = Array.isArray(payload.Lyrics)
      ? payload.Lyrics
      : Array.isArray(payload.LyricList)
        ? payload.LyricList
        : typeof payload.Lyrics === 'string'
          ? null
          : null

    if (rawLines) {
      rawLines.forEach((raw) => {
        const text = (raw.Text ?? '').trim()
        if (!text) {
          return
        }
        // A server that hands back the `.lrc` header lines verbatim would otherwise sing
        // them: `[ar:Artist]` as a wall of glyphs across the screen is the classic way a
        // lyrics feature looks broken. Same rule the LRC path uses.
        if (metadataTag(text)) {
          return
        }
        parsed.push({ start: ticksToSec(raw.Start), text })
        const cues = (raw.Cues ?? []).map((cue) => ({
          start: (ticksToSec(cue.Start) ?? 0) + offsetSec,
          end: (ticksToSec(cue.End) ?? 0) + offsetSec,
          from: Number(cue.Position ?? 0),
          to: Number(cue.EndPosition ?? 0),
        }))
        if (cues.length) {
          cuesByIndex.push({ index: parsed.length - 1, cues })
        }
      })
    } else if (typeof payload.Lyrics === 'string') {
      parsed = parseLrc(payload.Lyrics)
    }
  } else {
    parsed = parseLrc(body)
  }

  if (!parsed.length) {
    return null
  }

  // The LRC `[offset]` and the Jellyfin metadata offset mean the same thing.
  if (offsetSec !== 0) {
    parsed = parsed.map((l) => (l.start === null ? l : { ...l, start: l.start + offsetSec }))
  }

  const source = buildLyricSource(parsed, durationSec)

  if (cuesByIndex.length && !source.synthesized) {
    // Cues were collected against `parsed` indices, which survive the sort inside
    // `buildLyricSource` only as a set, so re-attach them by text + start time.
    const byKey = new Map<string, LyricCue[]>()
    for (const { index, cues } of cuesByIndex) {
      const line = parsed[index]
      if (line) {
        byKey.set(`${line.start}\u0000${line.text}`, cues)
      }
    }
    source.lines = source.lines.map((line) => {
      const cues = byKey.get(`${line.start}\u0000${line.text}`)
      return cues ? applyCues(line, cues) : line
    })
  }

  return source
}

/** Map each code point to a glyph in the available atlas and retain its reveal time. */
export function splatChars(
  line: LyricLine,
  lyricCase: LyricCase = LYRIC_CASE_DEFAULT,
  glyphCount = LYRIC_GLYPHS.length,
): { glyphs: number[]; reveals: number[] } {
  // A row too short for space at its usual index reserves its final lyric slot for it.
  const blank = Math.min(LYRIC_BLANK_GLYPH, glyphCount - 1)
  const glyphs = Array.from(line.text, (ch) => {
    let glyph = lyricGlyphIndex(lyricCase === 'upper' ? ch.toUpperCase() : ch)
    if (glyph >= LYRIC_LEGACY_GLYPH_COUNT && glyphCount < LYRIC_GLYPHS.length) {
      glyph = lyricGlyphIndex(ch.toUpperCase())
    }
    return glyph >= 0 && glyph < glyphCount ? glyph : blank
  })
  return { glyphs, reveals: charRevealTimes(line) }
}
