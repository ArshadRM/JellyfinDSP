import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BAKED_AHEAD_SEC,
  BAKED_CHUNK_SEC,
  BAKED_FIRST_CHUNK_SEC,
  BAKED_MAX_PROCESSED_SEC,
  planBakedSong,
  planBakedSwap,
  planChunksToRender,
  planComplete,
  planEvictableChunks,
  planMediaOfProcessed,
  planPlayheadMedia,
  planProcessedOfMedia,
  planReanchor,
  planRenderedProcessedSec,
  planSeekTarget,
  planChunkAtProcessed,
  type BakedPlan,
} from './bakedSong.ts'

/**
 * THE BAKED SONG PLAN — the mapping behind the iOS route.
 *
 * The iPhone can only hear the media element (the graph goes inert whenever Safari suspends its
 * AudioContext, 11 times in one probe run), so the app renders the DSP into chunks and the element
 * plays the processed copy at 1x. That buys one audible source and OS controls that follow it, and
 * costs a mapping: the file is `1 / rate` times the song, so every consumer of the playhead (the
 * labels, the scrubber, the lyric clock, the OS position state, every end check) has to convert.
 *
 * These rows pin the mapping and the chunk arithmetic. Everything here is seconds of the SONG
 * ("media seconds") versus seconds of the PROCESSED stream, and the rule is one line:
 * `media = processed x rate`.
 */

const SR = 48000
void SR

function plan(sourceSec: number, rate: number, overrides: Partial<Parameters<typeof planBakedSong>[0]> = {}): BakedPlan {
  return planBakedSong({ sourceSec, rate, ...overrides })
}

/* ------------------------------------------------------------------------- *
 * THE SHAPE OF A PLAN
 * ------------------------------------------------------------------------- */

test('a plan tiles the song with no gap and no overlap, and maps every edge', () => {
  const p = plan(60, 0.6)
  assert.ok(p.chunks.length >= 3, `60 s at 0.6x produced ${p.chunks.length} chunks`)

  assert.equal(p.chunks[0].sourceStart, 0, 'the song starts at 0')
  for (let i = 0; i < p.chunks.length; i++) {
    const c = p.chunks[i]
    assert.equal(c.index, i, `chunk ${i} is not indexed in order`)
    assert.ok(c.sourceEnd > c.sourceStart, `chunk ${i} is empty (${c.sourceStart}..${c.sourceEnd})`)
    assert.ok(
      Math.abs(c.processedStart - planProcessedOfMedia(p, c.sourceStart)) < 1e-9,
      `chunk ${i} starts at ${c.processedStart} in the processed stream, want ${planProcessedOfMedia(p, c.sourceStart)}`,
    )
    assert.ok(
      Math.abs(c.processedEnd - planProcessedOfMedia(p, c.sourceEnd)) < 1e-9,
      `chunk ${i} ends at ${c.processedEnd}, want ${planProcessedOfMedia(p, c.sourceEnd)}`,
    )
    if (i > 0) {
      assert.ok(
        Math.abs(p.chunks[i - 1].sourceEnd - c.sourceStart) < 1e-9,
        `chunk ${i} starts at ${c.sourceStart} where ${i - 1} ended at ${p.chunks[i - 1].sourceEnd} — a gap is a silent hole in the song`,
      )
    }
  }
  const last = p.chunks[p.chunks.length - 1]
  assert.ok(Math.abs(last.sourceEnd - 60) < 1e-9, `the last chunk ends at ${last.sourceEnd}, want the song's 60 s`)
  assert.ok(Math.abs(p.processedSec - 60 / 0.6) < 1e-9, `the processed stream is ${p.processedSec} s, want ${60 / 0.6}`)
})

test('the first chunk is the fast start: small, then the steady chunk size', () => {
  const p = plan(120, 0.6)
  assert.ok(
    Math.abs(p.chunks[0].sourceEnd - Math.min(120, BAKED_FIRST_CHUNK_SEC)) < 1e-9,
    `the first chunk is ${p.chunks[0].sourceEnd} s of song, want ${BAKED_FIRST_CHUNK_SEC} (the delay the visitor pays before audio starts)`,
  )
  for (let i = 1; i < p.chunks.length - 1; i++) {
    const span = p.chunks[i].sourceEnd - p.chunks[i].sourceStart
    assert.ok(
      Math.abs(span - BAKED_CHUNK_SEC) < 1e-9,
      `chunk ${i} is ${span} s, want the steady ${BAKED_CHUNK_SEC} (a chunk that drifts changes the seam spacing)`,
    )
  }
})

test('a song shorter than a chunk is exactly one chunk, and a zero length is no plan', () => {
  const short = plan(2, 0.6)
  assert.equal(short.chunks.length, 1, 'a 2 s song at 0.6x must be one chunk')
  assert.ok(Math.abs(short.chunks[0].sourceEnd - 2) < 1e-9, 'the chunk covers the whole song')

  const empty = plan(0, 0.6)
  assert.equal(empty.chunks.length, 0, 'a song with no length renders nothing')
  assert.equal(empty.processedSec, 0, 'and has no processed length')

  const junk = plan(Number.NaN, Number.NaN)
  assert.equal(junk.chunks.length, 0, 'a NaN length produced chunks')
  assert.ok(Number.isFinite(junk.rate) && junk.rate > 0, `the rate normalized to ${junk.rate}`)
})

test('the memory cap decides whole-file versus chunk playback, never a silent song', () => {
  const fits = plan(120, 0.6)
  assert.ok(fits.processedSec <= BAKED_MAX_PROCESSED_SEC, 'the default cap is smaller than the shipped ceiling')
  assert.equal(fits.wholeFile, true, '120 s at 0.6x is 200 s processed, inside the cap: it must play as ONE seekable file')

  const tight = plan(120, 0.6, { maxProcessedSec: 30 })
  assert.equal(tight.wholeFile, false, `a 200 s processed copy over a 30 s cap is marked whole-file — the app would hand the element a file it cannot hold`)
  assert.ok(tight.chunks.length > 1, 'and it still has chunks to play, so the song is playable, just with seams')

  const tiny = plan(5, 0.6, { maxProcessedSec: 0 })
  assert.equal(tiny.wholeFile, false, 'a zero cap cannot allow a whole file')
  assert.ok(tiny.chunks.length > 0, 'a zero cap must not delete the plan: chunk playback is the fallback, not silence')
})

/* ------------------------------------------------------------------------- *
 * THE MAPPING — media = processed x rate, in both directions.
 * ------------------------------------------------------------------------- */

test('the mapping round-trips, is monotonic, and stretches the right way', () => {
  for (const rate of [1, 0.9, 0.7, 0.6, 0.5, 1.5, 2]) {
    const p = plan(100, rate)
    for (const media of [0, 1, 7.5, 33.33, 99.99, 100]) {
      const processed = planProcessedOfMedia(p, media)
      assert.ok(
        Math.abs(planMediaOfProcessed(p, processed) - media) < 1e-6,
        `rate ${rate}: media ${media} -> processed ${processed} -> media ${planMediaOfProcessed(p, processed)}`,
      )
      assert.ok(processed >= 0, `rate ${rate}: processed ${processed} for media ${media}`)
    }
    const slow = planProcessedOfMedia(p, 10)
    const fast = planProcessedOfMedia(plan(100, 1), 10)
    if (rate < 1) {
      assert.ok(slow > fast, `rate ${rate}: 10 s of song took ${slow} processed s, want more than the 1x ${fast}`)
    } else if (rate > 1) {
      assert.ok(slow < fast, `rate ${rate}: 10 s of song took ${slow} processed s, want less than the 1x ${fast}`)
    }
  }

  let prev = -1
  for (let i = 0; i <= 400; i++) {
    const at = planProcessedOfMedia(plan(100, 0.6), i * 0.25)
    assert.ok(at > prev, `the mapping went backwards at song ${i * 0.25} s (${prev} -> ${at})`)
    prev = at
  }
})

test('the playhead is continuous across a chunk swap: the end of one chunk is the start of the next', () => {
  const p = plan(45, 0.6)
  for (let i = 0; i < p.chunks.length; i++) {
    const c = p.chunks[i]
    const span = c.processedEnd - c.processedStart
    const atEnd = planPlayheadMedia(p, i, span)
    const nextStart = planPlayheadMedia(p, i + 1, 0)
    assert.ok(
      Math.abs(atEnd - nextStart) < 0.01,
      `chunk ${i} ends at song ${atEnd.toFixed(4)} s and chunk ${i + 1} starts at ${nextStart.toFixed(4)} s — a swap must not jump the playhead`,
    )
  }
  assert.ok(Math.abs(planPlayheadMedia(p, 0, 0)) < 1e-9, 'the playhead at chunk 0 offset 0 is the top of the song')
  assert.ok(
    Math.abs(planPlayheadMedia(p, p.chunks.length - 1, p.chunks[p.chunks.length - 1].processedEnd) - 45) < 0.01,
    'the last chunk ends at the song length',
  )
})

test('a seek names the chunk and the offset inside it, and lands on the song position asked for', () => {
  const p = plan(60, 0.5)
  for (const media of [0.3, 1.4, 12.5, 25, 25.0, 59.7]) {
    const target = planSeekTarget(p, media)
    assert.ok(target, `no chunk for song ${media} s`)
    const landing = planPlayheadMedia(p, target.chunkIndex, target.processedInChunk)
    assert.ok(
      Math.abs(landing - media) < 0.02,
      `seek to ${media} s lands at ${landing.toFixed(4)} (chunk ${target.chunkIndex} + ${target.processedInChunk.toFixed(4)} s)`,
    )
    assert.ok(
      target.processedInChunk >= 0 && target.processedInChunk <= p.chunks[target.chunkIndex].processedEnd - p.chunks[target.chunkIndex].processedStart + 1e-9,
      `the offset ${target.processedInChunk} is outside chunk ${target.chunkIndex}`,
    )
  }
  assert.equal(planSeekTarget(p, -5), null, 'a negative seek has no target')
  assert.equal(planSeekTarget(p, 500), null, 'a seek past the end of a 60 s song has no target')
})

test('the chunk lookup answers the boundary questions the way the player needs them', () => {
  const p = plan(30, 0.6)
  const second = planChunkAtProcessed(p, 0)
  assert.ok(second && second.index === 0, 'processed 0 is the first chunk')
  const end = planChunkAtProcessed(p, p.processedSec + 1)
  assert.equal(end, null, 'past the end of the song there is no chunk — that is the end-of-list path')
  for (let i = 0; i < p.chunks.length; i++) {
    const c = planChunkAtProcessed(p, p.chunks[i].processedStart + 1e-6)
    assert.ok(c && c.index === i, `processed ${p.chunks[i].processedStart} answered chunk ${c ? c.index : 'null'}, want ${i}`)
  }
})

/* ------------------------------------------------------------------------- *
 * THE RENDER QUEUE — fast start, render ahead, seek, and the memory cap.
 * ------------------------------------------------------------------------- */

test('the queue renders the first chunk first, then keeps the window ahead of the playhead', () => {
  const p = plan(120, 0.6)
  const start = planChunksToRender(p, [], 0)
  assert.deepEqual(start, [0], 'with nothing rendered, the queue is the first chunk (the fast start), not a sweep of the song')

  const early = planChunksToRender(p, [0], 1)
  assert.ok(early.length > 0, `nothing queued while the playhead sits in chunk 0 at ${p.chunks[0].sourceEnd.toFixed(2)} s`)
  assert.ok(!early.includes(0), 'the queue re-rendered the chunk that is already done')

  // The steady state: chunks are queued in index order and cover the documented lookahead.
  const done = [0, 1, 2, 3, 4]
  const aheadOf = planPlayheadMedia(p, 4, p.chunks[4].processedEnd - p.chunks[4].processedStart)
  const queued = planChunksToRender(p, done, aheadOf)
  assert.ok(queued.length > 0, `nothing queued at song ${aheadOf.toFixed(2)} s with only 5 chunks rendered`)
  assert.ok(
    queued.every((i, k) => k === 0 || i > queued[k - 1]),
    `the queue is not in index order: ${queued.join(',')}`,
  )
  const covered = planRenderedProcessedSec(p, [...done, ...queued])
  const need = (aheadOf + BAKED_AHEAD_SEC) * (1 / p.rate)
  assert.ok(
    covered >= Math.min(need, p.processedSec) - 1e-6,
    `rendered ${covered.toFixed(2)} processed s at song ${aheadOf.toFixed(2)} s, want the ${BAKED_AHEAD_SEC} s lookahead (${need.toFixed(2)} processed s)`,
  )
})

test('a seek renders the target chunk before anything else, and the queue never skips it', () => {
  const p = plan(120, 0.6)
  const target = planSeekTarget(p, 60)
  assert.ok(target, 'a seek to 60 s has a target')
  const queued = planChunksToRender(p, [0, 1, 2], planPlayheadMedia(p, target!.chunkIndex, 0))
  assert.equal(queued[0], target!.chunkIndex, `a seek to 60 s queued ${queued.join(',')} — the target chunk must be first, or the visitor waits for songs they are not asking for`)
})

test('the memory cap bounds the live window and never evicts the playhead chunk', () => {
  const p = plan(120, 0.6, { maxProcessedSec: 40 })
  const done = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
  const playhead = planPlayheadMedia(p, 5, 1)
  const evictable = planEvictableChunks(p, done, playhead)
  assert.ok(evictable.length > 0, `with a 40 s cap and ${planRenderedProcessedSec(p, done).toFixed(1)} s rendered, nothing is evictable`)
  assert.ok(!evictable.includes(5), 'the playhead chunk is evictable — that drops the song the visitor is hearing')
  // The live window is the playhead through `BAKED_AHEAD_SEC` of song. Everything inside it is the
  // music that is playing or about to play; only the past and the far future may go.
  const playheadProcessed = planProcessedOfMedia(p, playhead)
  const windowEnd = planProcessedOfMedia(p, playhead + BAKED_AHEAD_SEC)
  for (const i of evictable) {
    const c = p.chunks[i]
    const insideWindow = c.processedEnd > playheadProcessed && c.processedStart < windowEnd
    assert.ok(!insideWindow, `chunk ${i} (${c.sourceStart}-${c.sourceEnd} s of song) is inside the live window and marked evictable`)
  }
  const remaining = done.filter((i) => !evictable.includes(i))
  assert.ok(
    planRenderedProcessedSec(p, remaining) <= 40 + p.chunks[5].processedEnd - p.chunks[5].processedStart,
    `after eviction ${planRenderedProcessedSec(p, remaining).toFixed(2)} s is still live, over a 40 s cap`,
  )
})

test('render progress and completion are the plan\'s own facts, computed from indices', () => {
  const p = plan(30, 0.6)
  assert.equal(planComplete(p, []), false, 'an unrendered song is complete')
  assert.equal(planComplete(p, p.chunks.map((c) => c.index)), true, 'every chunk rendered and the plan says incomplete')
  assert.equal(planComplete(p, p.chunks.map((c) => c.index).slice(0, -1)), false, 'a missing chunk is not complete')
  const sum = planRenderedProcessedSec(p, [0])
  assert.ok(Math.abs(sum - (p.chunks[0].processedEnd - p.chunks[0].processedStart)) < 1e-9, `chunk 0 counted ${sum} s`)
  assert.equal(planRenderedProcessedSec(p, [0, 0, 0]), planRenderedProcessedSec(p, [0]), 'a duplicated index counts twice')
})

/* ------------------------------------------------------------------------- *
 * THE MID-SONG SWITCHES: the swap to the whole file, and a Speed change.
 * ------------------------------------------------------------------------- */

test('the swap to the whole file is decided by the cap and the render state, not by hope', () => {
  const p = plan(60, 0.6)
  const all = p.chunks.map((c) => c.index)
  const playhead = planPlayheadMedia(p, 1, 0.5)

  assert.deepEqual(planBakedSwap(p, all.slice(0, -1), playhead), { kind: 'none' }, 'an unfinished render must not propose a swap')
  const swap = planBakedSwap(p, all, playhead)
  assert.equal(swap.kind, 'whole-file', 'a finished, cap-fitting render should not stay on chunk playback')
  assert.ok(
    Math.abs(planMediaOfProcessed(p, swap.processedInFile) - playhead) < 0.02,
    `the swap points at processed ${swap.processedInFile} for a playhead at song ${playhead.toFixed(3)} s — the swap must land where the visitor is hearing`,
  )

  const capped = plan(60, 0.6, { maxProcessedSec: 20 })
  assert.equal(planBakedSwap(capped, capped.chunks.map((c) => c.index), 5).kind, 'none', 'over the memory cap the app must stay on chunks, not build a file it cannot hold')

  const unity = plan(60, 1)
  assert.equal(planBakedSwap(unity, unity.chunks.map((c) => c.index), 5).kind, 'none', 'at 1x there is nothing to bake: the route is not in circuit')
})

test('a mid-song Speed change re-anchors the playhead to the same song position', () => {
  const before = plan(120, 0.6)
  const media = planPlayheadMedia(before, 4, 1.2)

  const after = plan(120, 0.8)
  const anchor = planReanchor(after, media)
  assert.ok(anchor, 'the new plan has no target for a playhead inside the song')
  const landing = planPlayheadMedia(after, anchor!.chunkIndex, anchor!.processedInChunk)
  assert.ok(
    Math.abs(landing - media) < 0.02,
    `the Speed move 0.6x -> 0.8x put the playhead at song ${landing.toFixed(4)} s, want ${media.toFixed(4)} — this is the jump the visitor hears as the song lurching`,
  )

  const pastEnd = planReanchor(after, 999)
  assert.equal(pastEnd, null, 'a playhead past the song has no anchor')
})

test('a plan is deterministic and safe: same inputs, same plan; junk never produces NaN positions', () => {
  const a = planBakedSong({ sourceSec: 97.3, rate: 0.6 })
  const b = planBakedSong({ sourceSec: 97.3, rate: 0.6 })
  assert.deepEqual(a, b, 'the same song and rate produced two different plans')

  const junk = planBakedSong({
    sourceSec: 60,
    rate: 0,
    maxProcessedSec: Number.NaN,
    chunkSec: Number.NaN,
    firstChunkSec: -3,
  })
  assert.ok(junk.chunks.length > 0, 'a rate of 0 deleted the plan')
  for (const c of junk.chunks) {
    for (const v of [c.sourceStart, c.sourceEnd, c.processedStart, c.processedEnd]) {
      assert.ok(Number.isFinite(v) && v >= 0, `chunk ${c.index} carries ${v}`)
    }
  }
  assert.ok(junk.rate > 0 && Number.isFinite(junk.rate), `the rate normalized to ${junk.rate}`)
  assert.ok(junk.processedSec >= 0 && Number.isFinite(junk.processedSec), `the processed length is ${junk.processedSec}`)
})

test('the shipped budget is the documented one, and the plan respects it', () => {
  assert.equal(BAKED_FIRST_CHUNK_SEC, 1.5, 'the fast-start chunk')
  assert.ok(BAKED_CHUNK_SEC >= 4, 'the steady chunk is long enough that the seams are rare')
  assert.ok(BAKED_AHEAD_SEC > BAKED_CHUNK_SEC, 'the lookahead must cover more than one chunk, or a chunk swap outruns the render')
  assert.ok(BAKED_MAX_PROCESSED_SEC >= 300, 'a cap under 5 minutes of processed audio refuses the route on ordinary albums')

  const p = plan(600, 0.5)
  assert.equal(p.wholeFile, 600 / 0.5 <= BAKED_MAX_PROCESSED_SEC, 'the whole-file flag must be the cap, measured')
})
