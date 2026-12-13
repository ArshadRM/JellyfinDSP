import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  SILENT_GRAPH_DURATION_MS,
  SILENT_GRAPH_SAMPLE_MS,
  createGraphHealthWatch,
  peakDeviation,
} from './graphHealth.ts'

/**
 * The silent-graph watch is the app's escape hatch for a parked AudioContext: WebKit suspends it in
 * the background, and Gecko's `resume()` can never settle, and in both cases the graph outputs
 * silence while the element plays. Firing that hatch on a HEALTHY graph is its own bug: the bypass
 * drops the low-pass, the phaser and the stretch, and the app prints "DSP bypass is on" over a
 * song the listener is hearing perfectly well.
 *
 * The two states look identical to an 8-bit analyser. A 55 Hz low-pass at 0.5x pushes a normal
 * song under the 8-bit LSB — measured in Chromium: 17 of 17 windows read EXACT 128s, context
 * `running` — so "the bytes are all 128" is not evidence of a parked context, and the rule has to
 * be built from evidence that separates them: the float tap, and the context's own state.
 */

const zeros = (n = 8) => new Float32Array(n)
const withPeak = (peak: number, n = 8) => {
  const out = new Float32Array(n)
  out[0] = peak
  return out
}

test('a non-zero float sample is signal: never a silent tick, and an engaged bypass is cleared', () => {
  const watch = createGraphHealthWatch()
  const seen = watch.observe({ samples: withPeak(0.003), contextRunning: true, advancing: true })
  assert.equal(seen.action, 'clear', 'the float tap says the graph is alive')

  const engaged = watch.observe({ samples: zeros(), contextRunning: false, advancing: true })
  assert.notEqual(engaged.action, 'bypass', 'precondition: not past the duration yet')
  const recovered = watch.observe({ samples: withPeak(1e-4), contextRunning: false, advancing: true })
  assert.equal(recovered.action, 'clear', 'a running graph with a 1e-4 signal is not silence')
})

test('true zeros on a RUNNING context is not the parked-context failure: no bypass, ever', () => {
  const watch = createGraphHealthWatch()
  let fired = false
  // Long past SILENT_GRAPH_DURATION_MS: a silent SOURCE (a decoded gap, a muted stream, a song
  // between tracks) is not the defect the hatch exists for, and bypassing a parked-context graph
  // that is not parked changes nothing audible while it throws the DSP away.
  for (let i = 0; i < 40; i++) {
    const r = watch.observe({ samples: zeros(), contextRunning: true, advancing: true })
    fired = fired || r.action === 'bypass'
  }
  assert.equal(fired, false, 'a quiet-but-running graph must never flip the hatch')
})

test('true zeros plus a parked context is the failure: the bypass fires after the duration, not before', () => {
  const watch = createGraphHealthWatch()
  const needed = Math.ceil(SILENT_GRAPH_DURATION_MS / SILENT_GRAPH_SAMPLE_MS)

  const first = watch.observe({ samples: zeros(), contextRunning: false, advancing: true })
  assert.equal(first.action, 'silent-tick', 'the first parked-and-silent sample counts, and does not fire')
  assert.equal(first.silentMs, SILENT_GRAPH_SAMPLE_MS)

  let fired = false
  for (let i = 1; i < needed - 1; i++) {
    const r = watch.observe({ samples: zeros(), contextRunning: false, advancing: true })
    fired = fired || r.action === 'bypass'
  }
  assert.equal(fired, false, `must not fire before ${SILENT_GRAPH_DURATION_MS} ms of parked silence`)

  let firedAtEnd = false
  for (let i = needed - 1; i < needed + 2; i++) {
    const r = watch.observe({ samples: zeros(), contextRunning: false, advancing: true })
    firedAtEnd = firedAtEnd || r.action === 'bypass'
  }
  assert.equal(firedAtEnd, true, 'the parked-and-silent evidence earns the bypass')
})

test('a clock that is not advancing is not evidence: the counter stays down', () => {
  const watch = createGraphHealthWatch()
  let fired = false
  for (let i = 0; i < 40; i++) {
    const r = watch.observe({ samples: zeros(), contextRunning: false, advancing: false })
    fired = fired || r.action === 'bypass'
  }
  assert.equal(fired, false, 'a paused/stalled player is a pause, not a parked context')
})

test('a parked gap that ends mid-window is rebased: split evidence never adds up to a bypass', () => {
  const watch = createGraphHealthWatch()
  const needed = Math.ceil(SILENT_GRAPH_DURATION_MS / SILENT_GRAPH_SAMPLE_MS)
  let fired = false
  // Parked silence, then the context comes good, then parked silence again: the samples on either
  // side of the recovery are not one consecutive run, exactly the visibility rule the preset cycle
  // uses for the same reason.
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < needed - 1; i++) {
      const r = watch.observe({ samples: zeros(), contextRunning: false, advancing: true })
      fired = fired || r.action === 'bypass'
    }
    const back = watch.observe({ samples: withPeak(0.2), contextRunning: true, advancing: true })
    fired = fired || back.action === 'bypass'
  }
  assert.equal(fired, false, 'the recovery resets the run')
})

test('reset() drops the run: a fresh observation window starts clean', () => {
  const watch = createGraphHealthWatch()
  const needed = Math.ceil(SILENT_GRAPH_DURATION_MS / SILENT_GRAPH_SAMPLE_MS)
  for (let i = 0; i < needed - 1; i++) {
    watch.observe({ samples: zeros(), contextRunning: false, advancing: true })
  }
  watch.reset()
  const after = watch.observe({ samples: zeros(), contextRunning: false, advancing: true })
  assert.equal(after.silentMs, SILENT_GRAPH_SAMPLE_MS, 'the counter restarts from the reset')
  assert.notEqual(after.action, 'bypass')
})

test('peakDeviation reads the float tap the way the rule needs it: a floor-level signal is signal', () => {
  assert.equal(peakDeviation(zeros()), 0, 'a parked context is EXACT zeros')
  // Float32 round-trip: 0.0031 is not representable, so this compares magnitudes with the
  // tolerance the tap itself carries, not byte-exact.
  assert.ok(Math.abs(peakDeviation(withPeak(-0.0031)) - 0.0031) < 1e-9, 'a negative sample counts by magnitude')
  // The 8-bit floor this rule exists to escape: 0.0031 rounds to 128 in the byte view (the LSB is
  // 1/127 = 0.00787), so the byte tap sees nothing and the float tap sees the song.
  assert.ok(peakDeviation(withPeak(0.0031)) > 0, 'the float tap has no LSB to sit under')
})
