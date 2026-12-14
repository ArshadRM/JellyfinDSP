/**
 * The baked song: the plan behind the iOS route.
 *
 * iPhone Safari only pulls the Web Audio graph while its `AudioContext` runs, and it suspends that
 * context constantly (the device probe: 11 `suspend -> resume -> playing` pairs in one window),
 * while the media element's own output keeps running and the OS controls follow *it*. So on iOS the
 * app renders the DSP in software (`src/lib/softwareDsp.ts`) and the element plays the processed
 * copy at 1x: one audible source, controls that match what you hear, effects that survive every
 * suspension.
 *
 * The cost is a mapping, and this module is its only definition:
 *
 *     media = processed x rate          (processed = song seconds / rate)
 *
 * Slowing to 0.6x makes the processed copy 1.67x LONGER, and the element runs it at 1x, so every
 * consumer of the playhead — the two time labels, the scrubber, the lyric clock, the OS position
 * state, the buffering pause, every end check — must convert through these functions. The chunk
 * arithmetic here is the same arithmetic: source ranges the renderer must process, in seconds of
 * the SONG, and where each one lands in the processed stream.
 *
 * Pure and DOM-free on purpose: the numbers the App plays by are testable in Node
 * (`src/lib/bakedSong.test.ts`), including the boundary cases (a seek onto a chunk edge, a Speed
 * change mid-song, a cap that refuses the whole-file shape) that only show up as audible jumps.
 */

import { finiteNumber, FILTER_DEFAULTS } from './biquad.ts'
import { STRETCH_GEOMETRY } from './pitchStretch.ts'

/** Song seconds rendered before playback starts. The delay the visitor pays for a fast first frame. */
export const BAKED_FIRST_CHUNK_SEC = 1.5
/** Song seconds per chunk after the first. Long enough that the seams are rare, short enough to start fast. */
export const BAKED_CHUNK_SEC = 6
/** Song seconds the render keeps ready ahead of the playhead. Must exceed the chunk size, or a swap outruns the render. */
export const BAKED_AHEAD_SEC = 12
/** Processed seconds the app will hold at once. ~350 MB of stereo float at 48 kHz, the same ceiling as the buffer route. */
export const BAKED_MAX_PROCESSED_SEC = 900

export type BakedChunk = {
  index: number
  /** Song seconds (media seconds), where the renderer cuts its source range. */
  sourceStart: number
  sourceEnd: number
  /** Seconds in the processed stream — what the element's clock reads while this chunk plays. */
  processedStart: number
  processedEnd: number
}

export type BakedPlan = {
  rate: number
  alpha: number
  sourceSec: number
  processedSec: number
  /** The processed copy fits the memory cap, so it can play as ONE seekable file. */
  wholeFile: boolean
  maxProcessedSec: number
  chunks: BakedChunk[]
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

function normalizeRate(rate: number | undefined): number {
  return clamp(finiteNumber(rate, 1), STRETCH_GEOMETRY.minRatio, STRETCH_GEOMETRY.maxRatio)
}

/**
 * Build the plan for one song.
 *
 * `sourceSec` is the song's own length (`getAuthoritativeDuration()` — Jellyfin's `RunTimeTicks`,
 * not the element's streaming estimate). A length that is missing, NaN or zero produces an empty
 * plan: the route renders nothing rather than guessing a song's size.
 */
export function planBakedSong(input: {
  sourceSec: number
  rate: number
  maxProcessedSec?: number
  chunkSec?: number
  firstChunkSec?: number
}): BakedPlan {
  const rate = normalizeRate(input.rate)
  const alpha = 1 / rate
  const sourceSec = finiteNumber(input.sourceSec, 0)
  const maxProcessedSec = clamp(finiteNumber(input.maxProcessedSec, BAKED_MAX_PROCESSED_SEC), 1, Number.POSITIVE_INFINITY)
  const chunkSec = clamp(finiteNumber(input.chunkSec, BAKED_CHUNK_SEC), 0.5, 120)
  const firstChunkSec = clamp(finiteNumber(input.firstChunkSec, BAKED_FIRST_CHUNK_SEC), 0.25, chunkSec)

  const processedSec = sourceSec > 0 ? sourceSec * alpha : 0
  const wholeFile = sourceSec > 0 && processedSec <= maxProcessedSec && Math.abs(rate - 1) >= 0.001

  if (!(sourceSec > 0)) {
    return { rate, alpha, sourceSec: 0, processedSec: 0, wholeFile: false, maxProcessedSec, chunks: [] }
  }

  // Chunk edges in song seconds: the fast-start chunk, then the steady size. A tail shorter than a
  // whole chunk joins the last one — a 0.4 s final chunk is a seam for nothing.
  const edges: number[] = [0]
  let at = Math.min(sourceSec, firstChunkSec)
  edges.push(at)
  while (at < sourceSec) {
    at = Math.min(sourceSec, at + chunkSec)
    edges.push(at)
  }
  if (edges.length > 2 && sourceSec - edges[edges.length - 2] < chunkSec) edges.splice(edges.length - 2, 1)

  const chunks: BakedChunk[] = []
  for (let i = 0; i < edges.length - 1; i++) {
    const sourceStart = edges[i]
    const sourceEnd = edges[i + 1]
    chunks.push({
      index: i,
      sourceStart,
      sourceEnd,
      processedStart: sourceStart * alpha,
      processedEnd: sourceEnd * alpha,
    })
  }

  return { rate, alpha, sourceSec, processedSec, wholeFile, maxProcessedSec, chunks }
}

/** Song seconds -> seconds in the processed stream. */
export function planProcessedOfMedia(plan: BakedPlan, mediaSec: number): number {
  if (!Number.isFinite(mediaSec)) return 0
  return clamp(mediaSec, 0, plan.sourceSec) * plan.alpha
}

/** Seconds in the processed stream -> song seconds. */
export function planMediaOfProcessed(plan: BakedPlan, processedSec: number): number {
  if (!Number.isFinite(processedSec)) return 0
  return clamp(processedSec, 0, plan.processedSec) / plan.alpha
}

/**
 * Where the element's clock is, in song seconds.
 *
 * The element plays a chunk from its own 0, so the app's playhead is `chunk.sourceStart +
 * (processed elapsed x rate)`. One definition, used by the labels, the scrubber, the lyric clock
 * and the OS position state — and continuous across a swap by construction (the end of chunk `i`
 * is the start of chunk `i + 1`).
 */
export function planPlayheadMedia(plan: BakedPlan, chunkIndex: number, processedInChunk: number): number {
  const chunk = plan.chunks[chunkIndex]
  if (!chunk) return plan.sourceSec
  const within = clamp(finiteNumber(processedInChunk, 0), 0, chunk.processedEnd - chunk.processedStart)
  return chunk.sourceStart + within * plan.rate
}

/** The chunk that carries a position in the processed stream. Past the song: null (the end path). */
export function planChunkAtProcessed(plan: BakedPlan, processedSec: number): BakedChunk | null {
  if (!Number.isFinite(processedSec) || processedSec < 0 || processedSec > plan.processedSec) return null
  for (const chunk of plan.chunks) {
    if (processedSec >= chunk.processedStart && processedSec < chunk.processedEnd) return chunk
  }
  return plan.chunks.length > 0 ? plan.chunks[plan.chunks.length - 1] : null
}

/** The chunk that carries a song position, and where to start it. */
export function planSeekTarget(plan: BakedPlan, mediaSec: number): { chunkIndex: number; processedInChunk: number } | null {
  if (!Number.isFinite(mediaSec) || mediaSec < 0 || mediaSec > plan.sourceSec) return null
  const processed = planProcessedOfMedia(plan, mediaSec)
  const chunk = planChunkAtProcessed(plan, processed)
  if (!chunk) return null
  return { chunkIndex: chunk.index, processedInChunk: processed - chunk.processedStart }
}

/**
 * Re-anchor after a Speed change: the same song position, in the plan the new rate needs.
 *
 * This is the row that catches the "the song lurches when I move the Speed knob while the baked
 * route is live" failure: the new file is a different length, so the playhead has to be recomputed
 * from the song position, never carried across as a raw element position.
 */
export function planReanchor(plan: BakedPlan, mediaSec: number): { chunkIndex: number; processedInChunk: number } | null {
  return planSeekTarget(plan, mediaSec)
}

/** Processed seconds the app is holding for the given rendered chunks (indices count once each). */
export function planRenderedProcessedSec(plan: BakedPlan, doneIndices: number[]): number {
  const seen = new Set<number>()
  let total = 0
  for (const index of doneIndices) {
    if (seen.has(index)) continue
    const chunk = plan.chunks[index]
    if (!chunk) continue
    seen.add(index)
    total += chunk.processedEnd - chunk.processedStart
  }
  return total
}

export function planComplete(plan: BakedPlan, doneIndices: number[]): boolean {
  if (plan.chunks.length === 0) return false
  const seen = new Set(doneIndices)
  return plan.chunks.every((c) => seen.has(c.index))
}

/**
 * Which chunks to render next, in order.
 *
 * Three rules, in this precedence: (1) the chunk the playhead is in — a visitor who has been
 * dropped at 60 s must get 60 s first, not the rest of the song in order; (2) fill index order
 * until `BAKED_AHEAD_SEC` of song is ready; (3) never push the live total past the memory cap.
 */
export function planChunksToRender(plan: BakedPlan, doneIndices: number[], playheadMediaSec: number): number[] {
  if (plan.chunks.length === 0) return []
  const cap = plan.maxProcessedSec
  const live = new Set(doneIndices.filter((i) => plan.chunks[i]))
  let held = planRenderedProcessedSec(plan, [...live])

  const queue: number[] = []
  const push = (index: number): boolean => {
    const chunk = plan.chunks[index]
    if (!chunk || live.has(index)) return false
    const span = chunk.processedEnd - chunk.processedStart
    // A chunk may always be queued when the window is under the cap; the cap is what keeps the
    // memory bounded, not a reason to leave the playhead with nothing to play.
    if (queue.length === 0 || held + span <= cap) {
      queue.push(index)
      live.add(index)
      held += span
      return true
    }
    return false
  }

  // Cold start: nothing is rendered, so the queue is the FIRST chunk alone. Filling the lookahead
  // before the visitor hears anything is the delay this route is not supposed to pay — the first
  // 1.5 s of song is what starts playback, and the queue fills the window on the next tick.
  if (live.size === 0) {
    push(0)
    return queue
  }

  const playhead = planSeekTarget(plan, playheadMediaSec)
  if (playhead && !live.has(playhead.chunkIndex)) push(playhead.chunkIndex)

  const need = Math.min(
    planProcessedOfMedia(plan, Math.min(plan.sourceSec, playheadMediaSec + BAKED_AHEAD_SEC)),
    plan.processedSec,
  )
  const playheadProcessed = planProcessedOfMedia(plan, playheadMediaSec)
  let covered = 0
  for (const index of live) {
    const chunk = plan.chunks[index]
    if (chunk && chunk.processedEnd > playheadProcessed) {
      covered = Math.max(covered, Math.min(chunk.processedEnd, plan.processedSec))
    }
  }
  for (let i = 0; i < plan.chunks.length && covered < need - 1e-9; i++) {
    if (queue.includes(i)) {
      covered = Math.max(covered, plan.chunks[i].processedEnd)
      continue
    }
    if (push(i)) covered = Math.max(covered, plan.chunks[i].processedEnd)
  }

  return queue
}

/**
 * Chunks the app can drop to stay inside the memory cap.
 *
 * Only chunks BEHIND the playhead: the chunk playing and everything ahead of it (within the
 * lookahead) are the song the visitor is hearing and about to hear. Dropping the playhead's chunk
 * is how a route "saves memory" by silencing the music.
 */
export function planEvictableChunks(plan: BakedPlan, doneIndices: number[], playheadMediaSec: number): number[] {
  const done = [...new Set(doneIndices.filter((i) => plan.chunks[i]))].sort((a, b) => a - b)
  if (done.length === 0) return []

  const playhead = planSeekTarget(plan, playheadMediaSec)
  const playheadIndex = playhead ? playhead.chunkIndex : -1
  const playheadProcessed = planProcessedOfMedia(plan, playheadMediaSec)
  const need = planProcessedOfMedia(plan, Math.min(plan.sourceSec, playheadMediaSec + BAKED_AHEAD_SEC))

  // What must stay: the playhead's chunk, and every chunk that reaches the lookahead window.
  const keep = new Set<number>()
  if (playheadIndex >= 0) keep.add(playheadIndex)
  for (const index of done) {
    const chunk = plan.chunks[index]
    if (chunk.processedStart <= need && chunk.processedEnd >= playheadProcessed) keep.add(index)
  }

  let held = planRenderedProcessedSec(plan, done)
  const evictable: number[] = []
  for (const index of done) {
    if (held <= plan.maxProcessedSec) break
    if (keep.has(index)) continue
    evictable.push(index)
    const chunk = plan.chunks[index]
    held -= chunk.processedEnd - chunk.processedStart
  }
  return evictable
}

/**
 * The move from chunk playback to ONE file: once every chunk is rendered and the copy fits the
 * cap, the app swaps to the whole song, which is gapless and seekable — the seam budget is spent
 * once, mid-song, instead of every `BAKED_CHUNK_SEC`.
 *
 * Returns `none` when the swap would be a lie: the render is unfinished, the copy is over the
 * memory cap, or the rate is 1x, where the route is not in circuit at all.
 */
export function planBakedSwap(
  plan: BakedPlan,
  doneIndices: number[],
  playheadMediaSec: number,
): { kind: 'none' } | { kind: 'whole-file'; processedInFile: number; mediaSec: number } {
  if (!plan.wholeFile || !planComplete(plan, doneIndices)) return { kind: 'none' }
  if (Math.abs(plan.rate - 1) < 0.001) return { kind: 'none' }
  const media = clamp(finiteNumber(playheadMediaSec, 0), 0, plan.sourceSec)
  return { kind: 'whole-file', processedInFile: planProcessedOfMedia(plan, media), mediaSec: media }
}

/** The filter defaults the baked render inherits — the cards' bounds, in one place. */
export const BAKED_FILTER_DEFAULTS = FILTER_DEFAULTS
