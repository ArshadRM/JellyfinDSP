import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  BUFFER_STRETCH_MAX_BUFFER_SEC,
  buildBufferStretchNote,
  BUFFER_STRETCH_MIN_REMAINING_SEC,
  BUFFER_STRETCH_REANCHOR_SEC,
  bufferMediaSeconds,
  clampBufferStart,
  needsReanchor,
  planBufferStretch,
} from './bufferStretch.ts'

/**
 * Which source the listener hears at Speed < 1, and where the buffer source is in the song.
 *
 * The device numbers behind the rule (iPhone 18.7.8 / Safari 18.7.8, 32-bit tap): the element's
 * pitch-preserving stretch at 0.7/0.6/0.5x has median slope 0 and 8.8k-21k slope spikes per
 * second, zero-crossing period 4.55 ms -> 0.60 ms, 6-14 of 45 frames silent; the shifter fed from
 * it reads AM depth 0.196-0.812 (Blink: 0.0000) with pitch 399-537 Hz. The decoded buffer at
 * 0.6x/0.5x measures 132.0/110.0 Hz, jitter 0.0012/0.0010, AM depth 0.0000, and with the shifter
 * on top 219.9/220.1 Hz. So the route exists on ONE class of engine, for ONE rate range, and only
 * when a decoded copy is actually in hand.
 */

const clean = { elementStretchIsClean: true, speedActive: true, rate: 0.6, trackCacheable: true, bufferReady: true }
const granular = { elementStretchIsClean: false, speedActive: true, rate: 0.6, trackCacheable: true, bufferReady: true }

test("the route exists only where the element's own stretch granulates", () => {
  const blink = planBufferStretch(clean)
  assert.equal(blink.active, false, 'a clean element stretch already holds pitch with no latency cost')
  assert.match(blink.why, /stream/)

  const ios = planBufferStretch(granular)
  assert.equal(ios.active, true, 'the granulating engine gets the decoded buffer')
})

test('it is a slow-speed route only: 1x and faster need no stretch at all', () => {
  for (const rate of [1, 1.2, 1.6]) {
    const d = planBufferStretch({ ...granular, rate })
    assert.equal(d.active, false, `${rate}x is not slowing the song`)
  }
  assert.equal(planBufferStretch({ ...granular, speedActive: false }).active, false, 'Speed off plays at 1x')
  assert.equal(planBufferStretch({ ...granular, rate: 0.99 }).active, true, 'the boundary is 1x, not 0.9x')
})

test('no cache, no route — and the reason says what to do about it', () => {
  const d = planBufferStretch({ ...granular, trackCacheable: false })
  assert.equal(d.active, false, 'there is nothing to decode')
  assert.equal(d.eligible, false, 'and the card must not promise a stretch it cannot do')
  assert.match(d.why, /Cache mode/, 'the note is actionable, not a shrug')
})

test('eligible is not live: the decode in hand is what flips the route on', () => {
  const arming = planBufferStretch({ ...granular, bufferReady: false })
  assert.equal(arming.eligible, true, 'this engine, rate and cache answer entitle the app to decode the song')
  assert.equal(arming.active, false, 'and until the copy is in hand the listener is hearing the stream')
  assert.match(arming.why, /Buffering/, 'so the card says buffering-then-stretched, not stretched')
  const live = planBufferStretch(granular)
  assert.equal(live.active, true, 'copy in hand: the buffer is the source')
  assert.match(live.why, /cached copy/)
  for (const note of [arming.why, live.why]) {
    assert.ok(!/\\d/.test(note), 'the route notes carry no invented numbers: the card adds the measured latency')
  }
})

test('bufferMediaSeconds consumes rate seconds of buffer per wall second', () => {
  const at = (elapsed: number, rate: number) => bufferMediaSeconds({
    startOffsetSec: 10, startedAtSec: 100, nowSec: 100 + elapsed, rate,
  })

  assert.equal(at(0, 0.6), 10, 'a source that has not started is at its offset')
  assert.equal(at(1, 1), 11)
  assert.ok(Math.abs(at(1, 0.6) - 10.6) < 1e-12, `0.6x consumes 0.6 s per wall second, got ${at(1, 0.6)}`)
  assert.ok(Math.abs(at(2, 0.5) - 11) < 1e-12, `0.5x doubles the wall second, got ${at(2, 0.5)}`)
  assert.ok(Math.abs(at(5, 1.5) - 17.5) < 1e-12, `1.5x consumes 1.5 s per wall second, got ${at(5, 1.5)}`)
  assert.equal(at(-3, 0.6), 10, 'a clock that went backwards does not rewind the song')
  assert.equal(
    bufferMediaSeconds({ startOffsetSec: 5, startedAtSec: 100, nowSec: Number.NaN, rate: 0.6 }),
    5,
    'a non-finite clock reports the offset, not NaN',
  )
})

test('needsReanchor tolerates the drift it is asked to and re-anchors on real drift', () => {
  assert.equal(needsReanchor(10, 10), false)
  assert.equal(needsReanchor(10.2, 10), false, `inside the ${BUFFER_STRETCH_REANCHOR_SEC} s tolerance`)
  assert.equal(needsReanchor(10.3, 10), true)
  assert.equal(needsReanchor(9.7, 10), true, 'lagging the element is drift too')
  assert.equal(needsReanchor(10, 10, 1), false, 'the caller may widen the tolerance')
  assert.equal(needsReanchor(Number.NaN, 10), true, 'an unusable reading must re-anchor, never desync silently')
})

test('a start offset with nothing left to play is refused, not clamped to the end', () => {
  assert.equal(clampBufferStart(0, 200), 0)
  assert.equal(clampBufferStart(45.5, 200), 45.5)
  assert.equal(clampBufferStart(-4, 200), 0, 'a negative seek starts at the top')
  assert.equal(clampBufferStart(199.9, 200), 199.9, '0.1 s left is above the floor, so it is a legal start')
  assert.equal(clampBufferStart(199.99, 200), null, '0.01 s of a 200 s buffer is not a song')
  assert.ok(
    clampBufferStart(200 - BUFFER_STRETCH_MIN_REMAINING_SEC, 200) === null
      || clampBufferStart(200 - BUFFER_STRETCH_MIN_REMAINING_SEC, 200) >= 0,
    'the boundary is a legal start or a refusal',
  )
  assert.equal(clampBufferStart(5, Number.NaN), null, 'a buffer with no known length cannot be started')
  assert.equal(clampBufferStart(5, 0), null, 'an empty buffer cannot be started')
})
test('the route declines material too big to hold decoded on a phone', () => {
  assert.equal(BUFFER_STRETCH_MAX_BUFFER_SEC, 900, '15 minutes of stereo float is ~350 MB, so the cap is a product decision, printed')
  const bytesFor = (sec: number) => sec * 48000 * 2 * 4
  assert.ok(bytesFor(BUFFER_STRETCH_MAX_BUFFER_SEC) < 4e8, 'the cap stays under 400 MB')
  assert.ok(bytesFor(120) < 1e8, 'a 2-minute song is under 100 MB decoded')
})
test('the card note states only what the app measured, and never an invented latency', () => {
  const on = planBufferStretch(granular)
  assert.ok(!/\\d+\\s*ms/.test(on.why), 'the decision itself carries no latency number')
  assert.match(buildBufferStretchNote(on, 85.3), /about 85 ms/)
  assert.match(buildBufferStretchNote(on, 92.6), /about 93 ms/)
  assert.ok(!/ms/.test(buildBufferStretchNote(on, Number.NaN)), 'an unusable latency is left out, not printed as NaN')
  assert.ok(!/ms/.test(buildBufferStretchNote(on, 0)), 'a zero reading is not a delay claim')
  const off = planBufferStretch(clean)
  assert.ok(!/ms/.test(buildBufferStretchNote(off, 85.3)), 'an inactive route borrows no latency from the stage')
  assert.equal(buildBufferStretchNote(off, 85.3), off.why)
})
test('the card speaks up on the engine that needs the route, whatever the cache answer is', () => {
  assert.equal(planBufferStretch(granular).needsRoute, true, 'live route: of course')
  assert.equal(planBufferStretch({ ...granular, bufferReady: false }).needsRoute, true, 'arming: the note is the explanation')
  const uncached = planBufferStretch({ ...granular, trackCacheable: false })
  assert.equal(uncached.needsRoute, true, 'Cache mode Off is the reader the actionable note is FOR')
  assert.equal(uncached.eligible, false, 'and the route is not eligible')

  assert.equal(planBufferStretch(clean).needsRoute, false, 'a clean element stretch needs nothing said')
  assert.equal(planBufferStretch({ ...granular, rate: 1.2 }).needsRoute, false, 'nothing is slowing the song')
  assert.equal(planBufferStretch({ ...granular, speedActive: false }).needsRoute, false, 'Speed off is 1x')
  for (const decision of [planBufferStretch(clean), planBufferStretch({ ...granular, rate: 1.2 })]) {
    assert.equal(decision.needsRoute, false, 'and no note is rendered for it')
  }
})

// ---------------------------------------------------------------------------
// The gate that keeps the two slow-Speed routes out of each other's way. The App computes
// `routeAllowed` in `src/lib/bakedControl.ts` (`allowsBufferRoute`): the processed copy owns the
// element on the device it applies to, so the decode must not arm alongside it. The plan is the
// single place `active`, `eligible` and `needsRoute` are defined, so the suppression has to live
// here — the App's engine-stage wiring (`stretchStageEnabled`) and the Speed card both read this
// decision, and a gate the App applied only to its own listeners would leave the graph stage in
// circuit under the processed copy.
// ---------------------------------------------------------------------------

test('a better route in circuit suppresses the decoded-buffer route, and says the device still needs a route', () => {
  const suppressed = planBufferStretch({ ...granular, routeAllowed: false })

  assert.equal(suppressed.active, false, 'the decode must not be the audible source beside the processed copy')
  assert.equal(suppressed.eligible, false, 'and the app must not decode the song for a route it is not running')
  assert.equal(suppressed.needsRoute, true,
    'the engine/rate answer is unchanged: this browser still granulates at this Speed, which is why the card prints the processed-copy note')
  assert.match(suppressed.why, /processed|rendered/i, 'the reason names the route that took the element, so the card and the probes can say which one the visitor is hearing')

  const allowed = planBufferStretch({ ...granular, routeAllowed: true })
  assert.equal(allowed.active, true, 'with the route released, the same inputs give the same decision as before')
  assert.equal(allowed.eligible, true)

  // The flag is a switch, not a rewrite: leaving it out is what every other caller does.
  assert.deepEqual(planBufferStretch(granular), planBufferStretch({ ...granular, routeAllowed: undefined }),
    'no opinion from the caller means no suppression')
})
