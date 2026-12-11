/**
 * The lyric splat: the layout math behind "ASCII Milkdrop + Lyrics".
 *
 * A grid cell is the unit everything is measured in, because the visualization is a
 * grid of ASCII cells. The splat decides WHICH cells carry a lyric character and WHICH
 * character each of them carries, and packs the answer into one byte per channel per
 * cell for the shader (`uLyric` in `visualizer.ts`):
 *
 *   R  glyph index inside the lyric glyph set
 *   G  reveal rank — the character's reveal time as a fraction of the line's window
 *   B  255 when the cell carries a lyric character, 0 when it stays plain ASCII
 *   A  255 everywhere (see the alpha note below)
 *
 * Kept free of canvas, WebGL and the DOM on purpose: density, order and the
 * per-line re-randomization are all measurable from this alone, and they are the
 * parts of the feature a shader screenshot cannot prove.
 *
 * ALPHA IS ALWAYS 255, including on cells the line did not claim. The mask travels
 * through a 2D canvas, and a canvas stores premultiplied pixels: a low alpha would
 * quantize the glyph index in R on the way in and back out, and the cell would draw the
 * wrong character. The per-cell reveal jitter is hashed from the cell id in the shader,
 * so nothing needs this channel.
 */

/** The slider targets at least 1% of the grid and reserves room for one copy, clipped if needed. */
export const LYRIC_DENSITY_DEFAULT = 0.12
export const LYRIC_DENSITY_MIN = 0.01
export const LYRIC_DENSITY_MAX = 0.6

export type SplatOptions = {
  cols: number
  rows: number
  /** Glyph indices in reading order, including blanks. */
  glyphs: number[]
  /** Reveal time in seconds from the line's start, aligned with `glyphs`. */
  reveals: number[]
  /** Length of the line's window in seconds; ranks are normalized against it. */
  lineDuration: number
  /** Fraction of cells the lyric characters should fill. */
  density: number
  seed: number
  /** Reverse the sweep: rows bottom-to-top and sections right-to-left. */
  reverse: boolean
}

export type SplatResult = {
  /** `cols * rows * 4` bytes in the channel order documented above. */
  data: Uint8Array<ArrayBuffer>
  cols: number
  rows: number
  accepted: number
  target: number
  /** Longest character reveal time, so the caller can size the reveal window. */
  maxReveal: number
}

/** Small deterministic PRNG (mulberry32). A line's splat is reproducible from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Stable seed for one line of one track: same file, same splat, every replay. */
export function splatSeed(trackKey: string, lineIndex: number, salt: number): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < trackKey.length; i += 1) {
    h ^= trackKey.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  h = (h ^ (Math.imul(lineIndex + 1, 0x9e3779b1))) >>> 0
  h = (h ^ Math.imul(salt + 1, 0x85ebca6b)) >>> 0
  // Final avalanche (murmur3's `fmix32`). Without it the identity cases are visible:
  // `lineIndex 0` and `salt 0` both XOR in zero, so a track's first line seeded with
  // salt 0 hashed to the bare track key, and the two parameters bled into each other.
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

const SECTION_ATTEMPTS = 48
const DENSITY_OVERSHOOT = 0.2
/**
 * At least one plain ASCII cell between two sections in the same row. Without it the
 * copies of the line fuse — `SINGINGWORDS KEEP SINGING` stops reading as words, and the
 * whole point of laying the line out in cells is that it reads.
 */
const SECTION_GAP = 1

/** Free cell range in sweep order, half-open: `[start, end)`. */
type Gap = { start: number; end: number }

/** Lay out one line as randomly placed, disjoint horizontal sections. */
export function layoutLyricSplat(options: SplatOptions): SplatResult | null {
  const cols = Math.floor(options.cols)
  const rows = Math.floor(options.rows)
  const cellCount = cols * rows
  const { glyphs, reveals, reverse } = options
  // `Infinity` and `NaN` are real inputs here: the mask grid is the viewport divided by
  // the ramped cell size. `Math.floor(Infinity)` is Infinity, and `new Uint8Array(Infinity)`
  // throws inside the render loop, where an exception costs the session its animation frame.
  if (cols < 1 || rows < 1 || !Number.isSafeInteger(cellCount * 4) || !glyphs.length) {
    return null
  }

  const density = Number.isFinite(options.density)
    ? Math.min(LYRIC_DENSITY_MAX, Math.max(LYRIC_DENSITY_MIN, options.density))
    : LYRIC_DENSITY_DEFAULT
  const target = Math.max(1, Math.round(cellCount * density))
  const length = glyphs.length
  const minWhole = Math.min(length, cellCount)
  // The last section can overshoot by up to 20% of the rounded target: sections are the
  // line's length, so the final one is not splittable. A tiny target still gets one copy.
  const limit = Math.min(cellCount, Math.max(target + Math.floor(target * DENSITY_OVERSHOOT), minWhole))
  const minFirstSection = Math.min(length, cols)
  const data = new Uint8Array(cellCount * 4)
  const random = rng(options.seed)
  const duration = Number.isFinite(options.lineDuration) ? Math.max(0.35, options.lineDuration) : 0.35
  const ranks = glyphs.map((_, i) => {
    const reveal = reveals[i] ?? 0
    // Cap the normalized rank so the shader still has room for the per-cell join jitter.
    // A NaN rank would store as 0 (the cell appears before the line starts) and a negative
    // one wraps to 255 (it appears after the line ends).
    return Number.isFinite(reveal) ? Math.min(224, Math.max(0, Math.round((reveal / duration) * 255))) : 224
  })

  // Sweep order: row 0 is the top of the screen, and `reverse` walks rows bottom-to-top
  // with each section laid out right-to-left. Gaps are kept in sweep coordinates, so the
  // clipped tail always lands on the far edge of the sweep.
  const gapsByRow: Gap[][] = Array.from({ length: rows }, () => [{ start: 0, end: cols }])
  let accepted = 0
  let maxReveal = 0

  /**
   * How many cells the remaining gaps can still host. A gap holds whole sections, and the
   * leftover sliver is only usable where the gap touches the far edge of the row, because
   * that is the only place a section runs off the screen and is cut off. Recomputed after
   * every placement: the layout runs once per line and per cell-size step, and this is the
   * number that decides whether the density slider delivers what it promises.
   */
  function capacity(): number {
    let cells = 0
    for (const gaps of gapsByRow) {
      for (const gap of gaps) {
        const width = gap.end - gap.start
        const whole = Math.floor(width / length) * length
        cells += whole
        if (gap.end === cols) {
          cells += width - whole
        }
      }
    }
    return cells
  }

  function trySection(sweepRow: number, gapIndex: number, start: number, finalFill: boolean): boolean {
    const gaps = gapsByRow[sweepRow]
    const gap = gaps[gapIndex]
    const end = Math.min(start + length, cols)
    const size = end - start
    if (size < 1 || end > gap.end || accepted + size > limit) {
      return false
    }
    // A section that does not reach the edge of the row is the whole line. Cutting
    // characters off in mid-row would splice two sections together.
    if (end < cols && size < length) {
      return false
    }
    // A tiny target must leave room for the longest copy that fits in one row.
    // Otherwise a clipped tail could reach the target and end the fill first.
    if (accepted === 0 && target < minFirstSection && size < minFirstSection) {
      return false
    }
    // A clipped section is the tail that tops the density up, so a random start only gets
    // one when it actually reaches the target. Left to itself it would grab a one-cell
    // sliver, spend the row's last gap on a separator, and stop at half the density the
    // slider asked for.
    if (size < length && !finalFill && accepted + size < target) {
      return false
    }

    // Consume a separator cell on each side, so the neighbours stay readable.
    const free: Gap[] = []
    if (gap.start < start - SECTION_GAP) {
      free.push({ start: gap.start, end: start - SECTION_GAP })
    }
    if (end + SECTION_GAP < gap.end) {
      free.push({ start: end + SECTION_GAP, end: gap.end })
    }
    gaps.splice(gapIndex, 1, ...free)

    const row = reverse ? rows - 1 - sweepRow : sweepRow
    for (let i = 0; i < size; i += 1) {
      const col = reverse ? cols - 1 - start - i : start + i
      const at = (row * cols + col) * 4
      data[at] = glyphs[i]
      data[at + 1] = ranks[i]
      data[at + 2] = 255
      const reveal = reveals[i]
      if (Number.isFinite(reveal) && reveal > maxReveal) {
        maxReveal = reveal
      }
    }
    accepted += size
    return true
  }

  function placeSection(): boolean {
    for (let attempt = 0; attempt < SECTION_ATTEMPTS; attempt += 1) {
      const sweepRow = Math.floor(random() * rows)
      const start = Math.floor(random() * cols)
      const gapIndex = gapsByRow[sweepRow].findIndex(
        (gap) => start >= gap.start && start < gap.end,
      )
      if (gapIndex >= 0 && trySection(sweepRow, gapIndex, start, false)) {
        return true
      }
    }

    // Random starts run out near the end of a fill: with a separator cell between
    // sections, the legal starts get sparse, and stopping there would leave the density
    // short of the target. Look at every gap and every start before giving up.
    const firstRow = Math.floor(random() * rows)
    for (let offset = 0; offset < rows; offset += 1) {
      const sweepRow = (firstRow + offset) % rows
      const gaps = gapsByRow[sweepRow]
      for (let gapIndex = 0; gapIndex < gaps.length; gapIndex += 1) {
        const gap = gaps[gapIndex]
        for (let k = 0; k < gap.end - gap.start; k += 1) {
          // `trySection` splices the gap list, so stop the moment one lands. The
          // systematic pass may top the density up with a clipped tail; the random
          // starts may not, so a row is never left holding a one-cell sliver.
          if (trySection(sweepRow, gapIndex, gap.start + k, true)) {
            return true
          }
        }
      }
    }
    return false
  }

  while (accepted < target && capacity() > 0) {
    if (!placeSection()) {
      break
    }
  }

  // The mask travels through a 2D canvas, and a canvas stores premultiplied pixels: a low
  // alpha quantizes the glyph index in R on the way in and back out, so the cell draws the
  // wrong character. Alpha is opaque on every cell, claimed or not.
  for (let i = 3; i < data.length; i += 4) {
    data[i] = 255
  }

  return accepted ? { data, cols, rows, accepted, target, maxReveal } : null
}
