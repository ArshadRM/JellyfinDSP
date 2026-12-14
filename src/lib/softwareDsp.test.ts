import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  Biquad,
  FILTER_DEFAULTS,
  filterTopHz,
  lowPassCoefficients,
} from './biquad.ts'
import {
  SoftwareDspRenderer,
  mediaSecondsOfProcessed,
  processedFrameCount,
  processedSecondsOfMedia,
  renderSourceDsp,
  softwareDspSettings,
  SOFTWARE_DSP_DEFAULTS,
  type SoftwareDspSettings,
} from './softwareDsp.ts'
import {
  allFinite,
  amDepth,
  coherentBass,
  maxAbsDiff,
  peak,
  pitchHz,
  powerRange,
  rms,
  settledWindow,
  spectralVariance,
  stats,
  tone,
  whiteNoise,
} from './testing/dspMeasure.ts'

/**
 * THE SOFTWARE DSP — the iOS route.
 *
 * iPhone Safari renders the graph only while its AudioContext runs, and it suspends that context
 * constantly (device run: 11 suspend/resume pairs in one probe window), so the graph's DSP is
 * audible in slices and the media element's own output is what the OS controls follow. The answer
 * is to bake the DSP into the audio BEFORE the element plays it: speed + pitch, filter, Resonate,
 * phaser, in software, and the element plays the result at 1x.
 *
 * These rows assert the rendered bytes do what the cards claim, on the same measurements the
 * device probes use: pitch, duration, wave texture, warble, per-range power, level ceiling.
 */

const SR = 48000
const BASE_HZ = 220

function settings(overrides: Partial<SoftwareDspSettings> = {}): SoftwareDspSettings {
  return softwareDspSettings({
    sampleRate: SR,
    rate: 1,
    volume: 1,
    filter: {
      mode: 'lowpass',
      enabled: false,
      cutoffHz: 55,
      lowHz: FILTER_DEFAULTS.bandLowHz,
      highHz: FILTER_DEFAULTS.bandHighHz,
      q: FILTER_DEFAULTS.bandQ,
      resonate: false,
      blend: FILTER_DEFAULTS.resonateBlend,
      clipGuard: true,
    },
    phaser: {
      enabled: false,
      minFreq: 440,
      maxFreq: 1600,
      rate: 0.5,
      depth: 1,
      feedback: 0.7,
    },
    ...overrides,
  })
}

/** Render a mono fixture through the chain (the graph's own mono shape: identical L and R). */
function render(source: Float32Array, overrides: Partial<SoftwareDspSettings> = {}) {
  return renderSourceDsp(source, source, settings(overrides))
}

/* ------------------------------------------------------------------------- *
 * THE PASS-THROUGH CASES — a control that is off must change nothing.
 * ------------------------------------------------------------------------- */

test('unity with every effect off is a bit-exact pass-through', () => {
  const src = tone(0.4, BASE_HZ, SR)
  const out = render(src)
  assert.equal(out.left.length, src.length, 'unity must not change the length')
  assert.equal(maxAbsDiff(out.left, src), 0, 'unity with the DSP off is not "close", it is the same bytes')
  assert.equal(maxAbsDiff(out.right, src), 0, 'and on both channels')
})

test('the volume control lands in the rendered signal (rms ratio = the setting)', () => {
  const src = whiteNoise(0.4, SR, 0.3)
  const base = rms(render(src).left)
  assert.ok(base > 0, 'the fixture carries signal (a silent measurement is not a pass)')

  for (const volume of [1, 0.5, 0.25, 0.06]) {
    const out = rms(render(src, { volume }).left)
    const ratio = out / base
    assert.ok(
      Math.abs(ratio - volume) < 0.02,
      `volume ${volume}: rendered rms ratio ${ratio.toFixed(4)}, want ~${volume} — a ratio of 1 means the gain is not in the chain`,
    )
  }
})

test('a mono source comes out as the two channels the element plays', () => {
  const src = tone(0.2, BASE_HZ, SR)
  const out = renderSourceDsp(src, null, settings())
  assert.equal(out.right.length, out.left.length, 'a mono render hands back a stereo pair')
  assert.equal(maxAbsDiff(out.left, out.right), 0, 'the mono copy is identical in L and R')
  assert.equal(maxAbsDiff(out.left, src), 0, 'and is the song, not silence')
})

/* ------------------------------------------------------------------------- *
 * THE FILTER — the same dry/wet shape the graph carries, on the rendered bytes.
 * ------------------------------------------------------------------------- */

test('the low-pass removes the top end of the rendered audio', () => {
  const src = whiteNoise(0.5, SR)
  const off = render(src).left
  const on = render(src, {
    filter: { ...settings().filter, enabled: true, mode: 'lowpass', cutoffHz: 55, resonate: false },
  }).left

  const w1 = settledWindow(off, SR)
  const w2 = settledWindow(on, SR)
  assert.ok(peak(off, w1.from, w1.to) > 0 && peak(on, w2.from, w2.to) > 0, 'no signal = no measurement')

  const above = (x: Float32Array, from: number, to: number) =>
    powerRange(x, from, to, SR, 2000, 8000, 50)
  const total = (x: Float32Array, from: number, to: number) =>
    powerRange(x, from, to, SR, 40, 8000, 50)

  const shareOff = above(off, w1.from, w1.to) / total(off, w1.from, w1.to)
  const shareOn = above(on, w2.from, w2.to) / total(on, w2.from, w2.to)
  const levelDrop = peak(off, w1.from, w1.to) / Math.max(1e-9, peak(on, w2.from, w2.to))

  assert.ok(
    shareOn < shareOff * 0.3,
    `>2 kHz share ${shareOff.toFixed(4)} -> ${shareOn.toFixed(4)}: the filter must take the top end OUT (the graph measures 0.933 -> 0.174 on the device)`,
  )
  assert.ok(levelDrop > 5, `level drop through the 55 Hz cutoff is ${levelDrop.toFixed(1)}x (device: 43.5x)`)
})

test('the band edges both do their job on the rendered audio', () => {
  const src = whiteNoise(0.5, SR)
  const off = render(src).left
  const on = render(src, {
    filter: { ...settings().filter, enabled: true, mode: 'bandpass', lowHz: 200, highHz: 1000, q: 0.8, resonate: false },
  }).left

  const w1 = settledWindow(off, SR)
  const w2 = settledWindow(on, SR)
  const ranges = { rumble: [20, 90], middle: [300, 800], top: [3000, 8000] } as const

  const measured: string[] = []
  for (const [name, [lo, hi]] of Object.entries(ranges)) {
    const a = powerRange(off, w1.from, w1.to, SR, lo, hi, 4)
    const b = powerRange(on, w2.from, w2.to, SR, lo, hi, 4)
    measured.push(`${name} ${a.toExponential(2)} -> ${b.toExponential(2)} (x${(b / a).toFixed(4)})`)
    if (name === 'middle') {
      assert.ok(b / a > 0.2, `the band's own middle fell to x${(b / a).toFixed(4)} — a band pass that kills its own band is a broken biquad: ${measured.join(', ')}`)
    } else {
      assert.ok(b / a < 0.1, `${name} fell only to x${(b / a).toFixed(4)} — the edges must fall >10x: ${measured.join(', ')}`)
    }
  }
})

test('the render applies THE SAME biquad the graph runs (shared coefficients, shared arithmetic)', () => {
  const src = tone(0.5, BASE_HZ, SR, 0.5)
  const cutoff = 110
  const rendered = render(src, {
    filter: { ...settings().filter, enabled: true, mode: 'lowpass', cutoffHz: cutoff, resonate: false },
  }).left

  // The reference is `src/lib/biquad.ts` run straight: the coefficients `createIIRFilter` is
  // handed, fed through the software biquad. Same formula, same result — the app's two consumers
  // of the filter must not drift apart.
  const biquad = new Biquad(lowPassCoefficients(cutoff, FILTER_DEFAULTS.bandQ, SR, 10000))
  const ref = new Float32Array(src.length)
  for (let i = 0; i < src.length; i++) ref[i] = biquad.process(src[i]) * FILTER_DEFAULTS.crossfadeWetGuarded

  const w = settledWindow(rendered, SR)
  const r = settledWindow(ref, SR)
  const a = rms(rendered, w.from, w.to)
  const b = rms(ref, r.from, r.to)
  assert.ok(b > 0, 'the reference biquad carries signal (a silent comparison is not a pass)')
  assert.ok(
    Math.abs(a / b - 1) < 0.05,
    `rendered rms ${a.toFixed(5)} vs shared-biquad rms ${b.toFixed(5)} (ratio ${(a / b).toFixed(4)}) — the render has its own filter`,
  )
})

test('blend 1 leaves the song alone, blend 0 hands it to the filter', () => {
  const src = whiteNoise(0.5, SR)
  const off = render(src).left
  const blendFull = render(src, {
    filter: { ...settings().filter, enabled: true, mode: 'lowpass', cutoffHz: 55, resonate: true, blend: 1 },
  }).left
  const blendNone = render(src, {
    filter: { ...settings().filter, enabled: true, mode: 'lowpass', cutoffHz: 55, resonate: true, blend: 0 },
  }).left

  const w = settledWindow(off, SR)
  const wf = settledWindow(blendFull, SR)
  const wn = settledWindow(blendNone, SR)

  const aboveOff = powerRange(off, w.from, w.to, SR, 2000, 8000, 50)
  const aboveFull = powerRange(blendFull, wf.from, wf.to, SR, 2000, 8000, 50)
  const aboveNone = powerRange(blendNone, wn.from, wn.to, SR, 2000, 8000, 50)

  assert.ok(
    Math.abs(aboveFull / aboveOff - 1) < 0.05,
    `blend 1 (the song alone) changed the >2 kHz power to x${(aboveFull / aboveOff).toFixed(3)} — the dry share must be the unfiltered song`,
  )
  assert.ok(
    aboveNone < aboveOff * 0.3,
    `blend 0 left the >2 kHz power at x${(aboveNone / aboveOff).toFixed(4)} — blend 0 is the crossfade: the filter replaces the song`,
  )
})

test('the blend pair stays normalized: 0 dBFS coherent bass never exceeds unity, guard on or off', () => {
  const src = coherentBass(0.5, 40, SR, 1)
  for (const clipGuard of [true, false]) {
    for (const blend of [0, 0.25, 0.5, 0.75, 1]) {
      const out = render(src, {
        filter: {
          ...settings().filter,
          enabled: true,
          mode: 'lowpass',
          cutoffHz: 55,
          resonate: true,
          blend,
          clipGuard,
        },
      }).left
      const w = settledWindow(out, SR)
      const p = peak(out, w.from, w.to)
      assert.ok(
        p <= 1.001,
        `coherent 0 dBFS bass at guard ${clipGuard ? 'on' : 'off'} blend ${blend} renders at ${p.toFixed(3)} — dry + wet must stay <= 1 (dry 1 + wet 1 is the 1.82 level / 2.64 peak defect the graph fixed)`,
      )
    }
  }
})

test('a filter change mid-render stays finite and bounded (no NaN reaching the speakers)', () => {
  const src = whiteNoise(1.2, SR)
  const renderer = new SoftwareDspRenderer(settings({
    filter: { ...settings().filter, enabled: true, mode: 'bandpass', lowHz: 200, highHz: 1000 },
  }))
  const block = 4096
  let worst = 0
  for (let i = 0; i < src.length; i += block) {
    const end = Math.min(src.length, i + block)
    if (i === 4096) renderer.setSettings(settings({ filter: { ...settings().filter, enabled: true, mode: 'lowpass', cutoffHz: 9000 } }))
    if (i === 8192) renderer.setSettings(settings({ filter: { ...settings().filter, enabled: true, mode: 'bandpass', lowHz: 1, highHz: 20000, q: 0.8 } }))
    const out = renderer.push(src.slice(i, end), src.slice(i, end))
    assert.ok(allFinite(out.left) && allFinite(out.right), `block at ${i}: a non-finite sample reached the rendered copy`)
    worst = Math.max(worst, peak(out.left), peak(out.right))
  }
  assert.ok(worst <= 1.2, `the rendered copy peaks at ${worst.toFixed(3)} — a mid-song parameter change must not create a level spike`)
})

/* ------------------------------------------------------------------------- *
 * THE STRETCH — the thing the user cares most about: pitch held, duration true, texture clean.
 * ------------------------------------------------------------------------- */

const SLOW = [0.9, 0.7, 0.6, 0.5]

for (const rate of SLOW) {
  test(`the rendered copy holds the pitch and stretches the duration at ${rate}x`, () => {
    const src = tone(1.2, BASE_HZ, SR)
    const out = render(src, { rate }).left

    const wantFrames = Math.round(src.length / rate)
    assert.ok(
      Math.abs(out.length - wantFrames) <= src.length * 0.02 + SR * 0.05,
      `at ${rate}x the rendered copy is ${out.length} samples, want ~${wantFrames} (duration = source / rate)`,
    )

    const w = settledWindow(out, SR)
    assert.ok(peak(out, w.from, w.to) > 0, `no signal at ${rate}x — nothing was measured, which is not a pass`)

    const { hz, clarity } = pitchHz(out, w.from, w.to, SR)
    assert.ok(
      Math.abs(hz - BASE_HZ) <= 3 && clarity > 0.7,
      `pitch at ${rate}x is ${hz.toFixed(1)} Hz (clarity ${clarity.toFixed(3)}), want ~${BASE_HZ} — the element resamples, the render must put the pitch back`,
    )

    const s = stats(out, w.from, w.to, SR)
    assert.ok(
      Math.abs(s.periodMs - 1000 / BASE_HZ) < 0.25,
      `zero-crossing period ${s.periodMs.toFixed(2)} ms, want ~${(1000 / BASE_HZ).toFixed(2)} (WebKit's element stretch reads 0.89-2.41 ms — that is the granulation this route exists to remove)`,
    )
    assert.ok(s.jitter < 0.1, `zero-crossing jitter ${s.jitter.toFixed(4)} at ${rate}x, want <0.10 (Blink's clean stretch: 0.0025)`)
    assert.ok(s.spikesPerSec < 200, `slope spikes ${s.spikesPerSec.toFixed(1)}/s at ${rate}x, want <200 (iPhone's element: 2,756-22,028/s)`)
    assert.ok(s.medSlope > 0, `median slope 0 at ${rate}x = flat plateaus with hard edges — the stepped signal the ear hears as grain`)

    const depth = amDepth(out, w.from, w.to, BASE_HZ, SR)
    assert.ok(depth < 0.02, `AM depth ${depth.toFixed(4)} at ${rate}x — WSOLA's crossfade seams are audible warble (the clean shifter: 0.0000)`)

    assert.ok(s.peak < 1.0, `peak ${s.peak.toFixed(3)} at ${rate}x — the rendered copy must not clip`)
    assert.ok(allFinite(out), 'the rendered copy carries a non-finite sample')
  })
}

test('the stretch is honest above unity too: 1.5x shortens the copy and holds the pitch', () => {
  const src = tone(1.2, BASE_HZ, SR)
  const out = render(src, { rate: 1.5 }).left
  const wantFrames = Math.round(src.length / 1.5)

  assert.ok(
    Math.abs(out.length - wantFrames) <= src.length * 0.02 + SR * 0.05,
    `at 1.5x the rendered copy is ${out.length} samples, want ~${wantFrames}`,
  )
  const w = settledWindow(out, SR)
  const { hz, clarity } = pitchHz(out, w.from, w.to, SR)
  assert.ok(hz > 0 && Math.abs(hz - BASE_HZ) <= 4, `pitch at 1.5x is ${hz.toFixed(1)} Hz, want ~${BASE_HZ} (WebKit's element reads 232.1 Hz = +5.3%: the reason the element route cannot be trusted above unity)`)
  assert.ok(clarity > 0.7, `pitch clarity ${clarity.toFixed(3)} at 1.5x`)
  const s = stats(out, w.from, w.to, SR)
  assert.ok(s.spikesPerSec < 200 && s.jitter < 0.1, `1.5x texture: jitter ${s.jitter.toFixed(4)}, spikes ${s.spikesPerSec.toFixed(1)}/s`)
})

test('the DSP composes with the stretch: pitch held AND the band still removed', () => {
  const src = whiteNoise(1.0, SR)
  const out = render(src, {
    rate: 0.6,
    filter: { ...settings().filter, enabled: true, mode: 'bandpass', lowHz: 200, highHz: 1000, resonate: false },
  }).left

  const w = settledWindow(out, SR)
  const wRef = settledWindow(render(src, {
    filter: { ...settings().filter, enabled: true, mode: 'bandpass', lowHz: 200, highHz: 1000, resonate: false },
  }).left, SR)

  const rumbleOn = powerRange(out, w.from, w.to, SR, 20, 90, 4)
  const topOn = powerRange(out, w.from, w.to, SR, 3000, 8000, 10)
  const rumbleRef = powerRange(render(src).left, wRef.from, wRef.to, SR, 20, 90, 4)
  const topRef = powerRange(render(src).left, wRef.from, wRef.to, SR, 3000, 8000, 10)

  assert.ok(
    rumbleOn < rumbleRef * 0.1 && topOn < topRef * 0.1,
    `at 0.6x through the 200-1000 Hz band: rumble x${(rumbleOn / rumbleRef).toFixed(4)}, top x${(topOn / topRef).toFixed(4)} — the edges must still fall >10x after the stretch`,
  )
})

test('the stretch is bit-exact at unity and needs no re-priming across a mid-song Speed move', () => {
  const src = tone(1.0, BASE_HZ, SR)
  const renderer = new SoftwareDspRenderer(settings({ rate: 1 }))
  const block = 4096
  const out: Float32Array[] = []
  for (let i = 0; i < src.length; i += block) {
    if (i === 8192) renderer.setSettings(settings({ rate: 0.6 }))
    const r = renderer.push(src.slice(i, i + block), src.slice(i, i + block))
    out.push(r.left)
  }
  const tail = renderer.flush()
  if (tail.left.length) out.push(tail.left)

  const flat = Float32Array.from(out.reduce<string[]>((acc, c) => acc.concat(Array.from(c)), []))
  assert.ok(allFinite(flat), 'the Speed move produced a non-finite sample')

  // The 1x prefix is the song untouched: bit-exact, the same rule the worklet's unity pass-through
  // has. A drop-out at the knob move is what the app measured when it cleared its buffers.
  const prefix = Math.floor(8192 / 1)
  assert.equal(maxAbsDiff(flat.subarray(0, prefix), src.subarray(0, prefix)), 0, 'the 1x part of the render is not the song bit-exactly')

  const w = settledWindow(flat, SR)
  const { hz, clarity } = pitchHz(flat, w.from, w.to, SR)
  assert.ok(hz > 0 && clarity > 0.5, `the window after the Speed move measured ${hz.toFixed(1)} Hz at clarity ${clarity.toFixed(3)} — the render dropped out`)
})

/* ------------------------------------------------------------------------- *
 * THE PHASER.
 * ------------------------------------------------------------------------- */

test('the phaser sweeps the rendered audio (per-bin variance rises over the dry copy)', () => {
  const src = whiteNoise(1.0, SR, 0.3)
  const off = render(src).left
  const on = render(src, {
    phaser: { enabled: true, minFreq: 440, maxFreq: 1600, rate: 0.5, depth: 1, feedback: 0.7 },
  }).left

  assert.ok(peak(off) > 0 && peak(on) > 0, 'no signal = no measurement')
  // Measured across the sweep range: bins outside it dilute the comparison toward the fixture's own
  // variance, and a phaser that never moves is exactly what that dilution looks like.
  const vOff = spectralVariance(off, SR, 2048, 22, 440, 1600, 20)
  const vOn = spectralVariance(on, SR, 2048, 22, 440, 1600, 20)
  assert.ok(
    vOn > vOff * 2,
    `band spread over time off ${vOff.toFixed(5)} -> on ${vOn.toFixed(5)} (ratio ${(vOn / vOff).toFixed(2)}) — a phaser that never moves the spectrum is a no-op (device: 90 -> 177)`,
  )

  const p = peak(on)
  assert.ok(p <= 1.2, `the phaser peaks at ${p.toFixed(3)} on a 0.3-amplitude fixture — the feedback must stay bounded (device: 0.547)`)
})

test('the phaser is inert when the switch is off (bit-exact)', () => {
  const src = whiteNoise(0.3, SR, 0.3)
  const out = render(src, { phaser: { enabled: false, minFreq: 440, maxFreq: 1600, rate: 0.5, depth: 1, feedback: 0.7 } })
  assert.equal(maxAbsDiff(out.left, src), 0, 'phaser off must be the bytes the element was given')
})

/* ------------------------------------------------------------------------- *
 * THE RENDER'S CONTRACTS — determinism, junk at the door, block continuity.
 * ------------------------------------------------------------------------- */

test('rendering is deterministic: the same song and settings produce identical bytes', () => {
  const src = whiteNoise(0.5, SR, 0.3)
  const overrides = {
    rate: 0.7,
    volume: 0.6,
    filter: { ...settings().filter, enabled: true, mode: 'bandpass', lowHz: 40, highHz: 2000, resonate: true, blend: 0.4 },
    phaser: { enabled: true, minFreq: 300, maxFreq: 2000, rate: 0.6, depth: 0.8, feedback: 0.6 },
  }
  const a = render(src, overrides)
  const b = render(src, overrides)
  assert.equal(maxAbsDiff(a.left, b.left), 0, 'two runs of the same render disagree in L')
  assert.equal(maxAbsDiff(a.right, b.right), 0, 'and in R')
})

test('block-by-block rendering is continuous: the same song in 128-sample blocks matches one big block', () => {
  const src = tone(0.6, BASE_HZ, SR)
  const overrides = { rate: 0.6, phaser: { enabled: true, minFreq: 440, maxFreq: 1600, rate: 0.5, depth: 1, feedback: 0.7 } }

  const big = render(src, overrides)

  const renderer = new SoftwareDspRenderer(settings(overrides))
  const parts: Float32Array[] = []
  for (let i = 0; i < src.length; i += 128) {
    const r = renderer.push(src.slice(i, i + 128), src.slice(i, i + 128))
    if (r.left.length) parts.push(r.left)
  }
  const tail = renderer.flush()
  if (tail.left.length) parts.push(tail.left)

  const flat = new Float32Array(parts.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of parts) {
    flat.set(c, at)
    at += c.length
  }

  assert.ok(
    Math.abs(flat.length - big.left.length) <= 128,
    `block rendering produced ${flat.length} samples, whole-buffer rendering ${big.left.length}`,
  )
  const n = Math.min(flat.length, big.left.length)
  let worst = 0
  for (let i = 0; i < n; i++) worst = Math.max(worst, Math.abs(flat[i] - big.left[i]))
  assert.ok(worst < 1e-3, `block rendering diverges from the whole-buffer render by ${worst} — a chunk swap audibly resets the effect`)
})

test('junk at the door cannot poison the render (non-finite settings and samples stay finite)', () => {
  const src = tone(0.3, BASE_HZ, SR)

  const junk = softwareDspSettings({
    sampleRate: SR,
    rate: Number.NaN,
    volume: Number.NaN,
    filter: {
      mode: 'bandpass',
      enabled: true,
      cutoffHz: Number.NaN,
      lowHz: undefined as unknown as number,
      highHz: Number.POSITIVE_INFINITY,
      q: undefined as unknown as number,
      resonate: true,
      blend: Number.NaN,
      clipGuard: true,
    },
    phaser: {
      enabled: true,
      minFreq: Number.NaN,
      maxFreq: undefined as unknown as number,
      rate: Number.NaN,
      depth: undefined as unknown as number,
      feedback: Number.NaN,
    },
  })

  const out = renderSourceDsp(src, src, junk)
  assert.ok(allFinite(out.left) && allFinite(out.right), 'a NaN control reached the rendered copy as a NaN sample')
  assert.ok(rms(out.left) > 0, 'the junk-normalized render silenced the song — a NaN setting must degrade to a working default, not to silence')
  assert.ok(peak(out.left) <= 1.2, `the junk-normalized render peaks at ${peak(out.left).toFixed(3)}`)

  const dirty = tone(0.2, BASE_HZ, SR)
  dirty[100] = Number.NaN
  dirty[101] = Number.POSITIVE_INFINITY
  dirty[200] = Number.NaN
  const cleaned = render(dirty)
  assert.ok(allFinite(cleaned.left) && allFinite(cleaned.right), 'a non-finite source sample reached the rendered copy')
})

test('the render refuses to invent samples from an empty block, and flush releases the tail', () => {
  const renderer = new SoftwareDspRenderer(settings({ rate: 0.5 }))
  const empty = renderer.push(new Float32Array(0), new Float32Array(0))
  assert.equal(empty.left.length, 0, 'an empty push emits nothing')

  const src = tone(0.5, BASE_HZ, SR)
  let emitted = 0
  for (let i = 0; i < src.length; i += 4096) {
    emitted += renderer.push(src.slice(i, i + 4096), src.slice(i, i + 4096)).left.length
  }
  assert.ok(emitted > 0, 'the render emitted nothing at all')
  const tail = renderer.flush()
  assert.ok(tail.left.length > 0, 'flush emitted no tail: the song ends mid-word on iOS')
  assert.ok(allFinite(tail.left), 'the tail carries a non-finite sample')
  const want = Math.round(src.length / 0.5)
  assert.ok(
    Math.abs(emitted + tail.left.length - want) <= src.length * 0.05 + SR * 0.1,
    `0.5x emitted ${emitted + tail.left.length} processed samples for ${src.length} source samples, want ~${want}`,
  )
})

/* ------------------------------------------------------------------------- *
 * THE MEDIA MAPPING — the playhead the OS follows is in media seconds, the file is longer.
 * ------------------------------------------------------------------------- */

test('the playhead mapping: media = processed x rate, in both directions', () => {
  for (const rate of [1, 0.9, 0.6, 0.5, 1.5]) {
    const processedSec = 12
    const media = mediaSecondsOfProcessed(processedSec, rate)
    assert.ok(
      Math.abs(media - processedSec * rate) < 1e-9,
      `rate ${rate}: processed ${processedSec} s maps to media ${media} s, want ${processedSec * rate}`,
    )
    assert.ok(
      Math.abs(processedSecondsOfMedia(media, rate) - processedSec) < 1e-9,
      `rate ${rate}: the round trip must land back on ${processedSec}, got ${processedSecondsOfMedia(media, rate)}`,
    )
  }
  // Slower speed = LONGER file for the same media span.
  assert.ok(processedSecondsOfMedia(10, 0.5) > processedSecondsOfMedia(10, 1), 'slowing the song must make the processed copy longer')
  assert.ok(processedSecondsOfMedia(10, 1.5) < processedSecondsOfMedia(10, 1), 'speeding it up must make it shorter')
})

test('the frame count the processed copy carries is the source count / rate (integer, monotonic)', () => {
  assert.equal(processedFrameCount(48000, 1), 48000)
  assert.equal(processedFrameCount(48000, 0.5), 96000)
  assert.equal(processedFrameCount(0, 0.6), 0)
  let prev = 0
  for (let n = 0; n <= 20000; n += 137) {
    const at = processedFrameCount(n, 0.6)
    assert.ok(at >= prev, `processed frames went backwards at ${n} source frames (${prev} -> ${at})`)
    assert.ok(Number.isInteger(at), `processed frames is not an integer: ${at}`)
    assert.ok(Math.abs(at - n / 0.6) <= 1, `${n} source frames at 0.6x = ${at} processed, want ~${n / 0.6}`)
    prev = at
  }
})

test('the settings builder keeps the card inside the graph\'s bounds (1 Hz - 25 kHz, under Nyquist)', () => {
  const s = softwareDspSettings({
    sampleRate: SR,
    rate: 99,
    volume: 4,
    filter: { mode: 'bandpass', enabled: true, cutoffHz: 999999, lowHz: 0, highHz: 999999, q: 99, resonate: true, blend: 5, clipGuard: true },
    phaser: { enabled: true, minFreq: -50, maxFreq: 999999, rate: 99, depth: 9, feedback: 9 },
  })
  assert.ok(s.filter.lowHz >= 1, `the low edge landed on ${s.filter.lowHz} — the floor is 1 Hz (f0 = 0 is a double pole on the unit circle)`)
  assert.ok(s.filter.highHz <= filterTopHz(SR), `the high edge landed on ${s.filter.highHz}, want <= ${filterTopHz(SR)}`)
  assert.ok(s.filter.lowHz < s.filter.highHz, 'a band whose edges cross is silence')
  assert.ok(s.rate >= 0.5 && s.rate <= 2, `the rate landed on ${s.rate} — the app sells 50%-200%`)
  assert.ok(s.volume >= 0 && s.volume <= 1, `the volume landed on ${s.volume}`)
  assert.ok(s.filter.blend >= 0 && s.filter.blend <= 1, `the Resonate blend landed on ${s.filter.blend}`)
  assert.ok(s.phaser.feedback >= 0 && s.phaser.feedback <= 0.99, `the phaser feedback landed on ${s.phaser.feedback}`)
  assert.ok(s.phaser.depth >= 0 && s.phaser.depth <= 1, `the phaser depth landed on ${s.phaser.depth}`)
})

test('the shipped defaults are the card\'s defaults, and they render a bit-exact copy of the song', () => {
  assert.equal(SOFTWARE_DSP_DEFAULTS.rate, 1, 'the shipped Speed default is off: the render must not touch the song')
  const src = tone(0.3, 440, SR)
  const out = renderSourceDsp(src, src, softwareDspSettings({ ...SOFTWARE_DSP_DEFAULTS, sampleRate: SR }))
  assert.equal(maxAbsDiff(out.left, src), 0, 'the default settings change the song')
})
