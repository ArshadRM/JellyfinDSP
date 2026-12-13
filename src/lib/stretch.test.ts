import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  PITCH_STRETCH_WORKLET_CODE,
  buildPitchStretchWorkletCode,
  STRETCH_MAX_RATIO,
  STRETCH_MIN_RATIO,
  STRETCH_GEOMETRY,
  WsolaPitchShifter,
  buildStretchRatio,
  stretchLatencyMs,
} from './pitchStretch.ts'

/**
 * The worklet time-stretch, measured on the samples it produces.
 *
 * Each row runs the app's real chain: the element at `rate` with `preservesPitch = false`
 * (modelled below — pitch follows the rate, waves stay continuous, no browser phase vocoder) and
 * then the shifter at `1 / rate`. So the assertions are app-level promises, and they are the same
 * four statistics the device probe reports:
 *
 *   pitch           — the DFT peak, not autocorrelation (autocorrelation chases the sub-harmonic of
 *                    any amplitude modulation, which is precisely the defect being measured)
 *   duration        — the click train's spacing in samples
 *   level           — peak and rms against the fixture's own (the clipping question)
 *   wave texture    — zero-crossing period, jitter, median sample slope and slope-spike rate
 *                    (this is the granulation metric: the device run measured median slope 0,
 *                    ~21k spikes/s, period 4.55 ms -> 0.89 ms and jitter 1.76 on the same fixture
 *                    at 0.6x, with the pitch held at 220.2 Hz)
 *
 * Pitch is asserted against the DFT peak inside +/- 5 Hz. The reference is a 220 Hz tone: Blink's
 * own pitch-preserving stretch at 0.6x measures period 4.55 ms, jitter 0.0025 and 0 slope spikes,
 * so these bars are set at "as clean as the clean engine", not looser.
 */

const SR = 48000
const BASE_HZ = 220
const BASE_PERIOD_MS = 1000 / BASE_HZ // 4.55 ms
const CLICK_EVERY_SEC = 0.25

/**
 * 220 Hz tone, amplitude 0.5, with an optional 6 ms click every 250 ms of media — the probe's
 * fixture. The click is a designed discontinuity (a 2.4 kHz square wave, ~24x the tone's median
 * slope), so the wave-texture rows run on the tone alone: a frame containing a click reads as
 * "grains" no matter how clean the DSP is.
 */
function fixture(seconds: number, hz = BASE_HZ, clicks = true): Float32Array {
  const n = Math.round(seconds * SR)
  const out = new Float32Array(n)
  const clickLen = Math.round(0.006 * SR)
  const clickEvery = Math.round(CLICK_EVERY_SEC * SR)
  for (let i = 0; i < n; i++) {
    let v = 0.5 * Math.sin(2 * Math.PI * hz * (i / SR))
    if (clicks && i % clickEvery < clickLen) v = 0.7 * Math.sign(Math.sin(2 * Math.PI * 2400 * (i / SR)))
    out[i] = v
  }
  return out
}

/**
 * What `playbackRate = rate` with `preservesPitch = false` puts on the wire.
 *
 * The wire is `floor(sourceLength / rate)` samples long: at 1.6x the element reads the song up
 * faster and finishes it in less wall time. A harness that keeps the source's sample count reads
 * past the end of the song and measures the padding, which is how the fast side looked broken.
 */
function wireAt(source: Float32Array, rate: number): Float32Array {
  const out = new Float32Array(Math.max(1, Math.floor(source.length / rate)))
  for (let i = 0; i < out.length; i++) {
    const pos = i * rate
    const i0 = Math.floor(pos)
    const frac = pos - i0
    const a = source[i0] ?? 0
    const b = source[i0 + 1] ?? 0
    out[i] = a + (b - a) * frac
  }
  return out
}

function shift(x: Float32Array, ratio: number, shifter = new WsolaPitchShifter(SR)): Float32Array {
  const out = new Float32Array(x.length)
  for (let i = 0; i + 128 <= x.length; i += 128) {
    shifter.process(ratio, x.subarray(i, i + 128), out.subarray(i, i + 128))
  }
  return out
}

/** The app's chain at one Speed: element resample, then the shifter at 1 / rate. */
function applySpeed(source: Float32Array, rate: number): Float32Array {
  return shift(wireAt(source, rate), 1 / rate)
}

/**
 * Hann-windowed DFT magnitude scan. A pure tone's fundamental peak lands within a Hz of its true
 * frequency; autocorrelation on the same signal reports the sub-harmonic as soon as the signal is
 * amplitude modulated, which makes it useless for the rows below.
 */
function dftPeak(x: Float32Array, from: number, to: number, lo = 100, hi = 420, step = 1): number {
  const n = to - from
  let best = 0
  let bestHz = 0
  for (let hz = lo; hz <= hi; hz += step) {
    const w = 2 * Math.PI * hz / SR
    let re = 0
    let im = 0
    for (let i = 0; i < n; i++) {
      const env = x[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)))
      re += env * Math.cos(w * i)
      im -= env * Math.sin(w * i)
    }
    const mag = Math.hypot(re, im)
    if (mag > best) {
      best = mag
      bestHz = hz
    }
  }
  return bestHz
}

/** Per-cycle peak amplitude, then the spread of those peaks: the warble, measured directly. */
function amDepth(x: Float32Array, from: number, to: number, hz = BASE_HZ): number {
  const period = SR / hz
  const peaks: number[] = []
  for (let c = from; c + period < to; c += period) {
    let p = 0
    const end = Math.floor(c + period)
    for (let i = Math.floor(c); i < end; i++) p = Math.max(p, Math.abs(x[i]))
    peaks.push(p)
  }
  if (peaks.length < 4) return 1
  const mean = peaks.reduce((a, b) => a + b, 0) / peaks.length
  if (mean <= 0) return 1
  const sd = Math.sqrt(peaks.reduce((a, b) => a + (b - mean) ** 2, 0) / peaks.length)
  return sd / mean
}

function stats(x: Float32Array, from: number, to: number) {
  let peak = 0
  let sum = 0
  for (let i = from; i < to; i++) {
    peak = Math.max(peak, Math.abs(x[i]))
    sum += x[i] * x[i]
  }
  const slopes: number[] = []
  for (let i = from + 1; i < to; i++) slopes.push(Math.abs(x[i] - x[i - 1]))
  const sorted = slopes.slice().sort((a, b) => a - b)
  const med = sorted[Math.floor(sorted.length / 2)] ?? 0
  const bar = Math.max(0.02, med * 4)
  let spikes = 0
  for (const d of slopes) if (d > bar) spikes++
  const gaps: number[] = []
  let last = -1
  for (let i = from + 1; i < to; i++) {
    if (x[i - 1] <= 0 && x[i] > 0) {
      if (last >= 0) gaps.push(i - last)
      last = i
    }
  }
  let periodMs = 0
  let jitter = 0
  if (gaps.length > 2) {
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length
    periodMs = (mean / SR) * 1000
    for (const g of gaps) jitter += Math.abs(g - mean) / Math.max(1, mean)
    jitter /= gaps.length
  }
  return {
    peak,
    rms: Math.sqrt(sum / Math.max(1, to - from)),
    medSlope: med,
    spikesPerSec: spikes / ((to - from) / SR),
    periodMs,
    jitter,
  }
}

/** Click bursts above a threshold, then their median spacing in samples. */
function clickGap(x: Float32Array, from: number, to: number, threshold = 0.6): { count: number; medianGap: number } {
  const hits: number[] = []
  let i = from
  while (i < to) {
    if (Math.abs(x[i]) > threshold) {
      hits.push(i)
      while (i < to && Math.abs(x[i]) > threshold) i++
      // A click is 6 ms of square wave with sign flips: merge bursts inside the same click.
      while (i < to && i - hits[hits.length - 1] < 0.02 * SR) {
        if (Math.abs(x[i]) > threshold) {
          while (i < to && Math.abs(x[i]) > threshold) i++
        } else i++
      }
    } else i++
  }
  const gaps: number[] = []
  for (let k = 1; k < hits.length; k++) gaps.push(hits[k] - hits[k - 1])
  gaps.sort((a, b) => a - b)
  return { count: hits.length, medianGap: gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0 }
}

/** A window in the middle of the material: past the warm-up, before the tail. */
function window(x: Float32Array): { from: number; to: number } {
  const from = Math.floor(x.length * 0.6)
  return { from, to: Math.min(x.length, from + 8192) }
}

const SPEEDS = [0.9, 0.7, 0.6, 0.5, 1.6]

type ShifterLike = {
  process(alpha: number, input: Float32Array, output: Float32Array): void
  stats: { underruns: number; period: number; midLag: number }
}
type WorkletProc = {
  shifterL?: ShifterLike
  process(inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, number[]>): boolean
}

/**
 * Run the shipped module text the way the AudioWorklet scope does, and hand back the processor it
 * registers. The shifter is constructed inside the processor's constructor, so building the
 * instance is what proves the module's own bindings resolve.
 */
function captureCtor(code: string): new () => WorkletProc {
  let ctor: (new () => WorkletProc) | null = null
  const factory = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', code)
  factory(class { constructor() {} }, (name: string, c: unknown) => {
    if (name === 'pitch-stretch-worklet') ctor = c as new () => WorkletProc
  }, SR)
  assert.ok(ctor, 'registerProcessor did not hand back the processor')
  return ctor
}

test('the ratio the engine asks for is 1 / rate, clamped, and 1 at unity', () => {
  assert.equal(buildStretchRatio(1), 1)
  assert.equal(buildStretchRatio(0.6), 1 / 0.6)
  assert.equal(buildStretchRatio(1.6), 1 / 1.6)
  assert.equal(buildStretchRatio(0), STRETCH_MAX_RATIO, 'a junk rate must not ask for an unbounded shift')
  assert.equal(buildStretchRatio(Number.NaN), 1, 'no speed applied means no shift')
  assert.ok(STRETCH_MIN_RATIO <= 1 / 1.6 && 1 / 0.6 <= STRETCH_MAX_RATIO, 'the Speed range fits the clamp')
})

test('the shipped worklet source registers a processor with the params the engine drives', () => {
  const captured: { name?: string; ctor?: { parameterDescriptors: { name: string }[] } } = {}
  const base = class {
    // The worklet base class only carries the port; this processor uses none.
  }
  const factory = new Function(
    'AudioWorkletProcessor',
    'registerProcessor',
    'sampleRate',
    PITCH_STRETCH_WORKLET_CODE,
  )
  factory(base, (name: string, ctor: unknown) => {
    captured.name = name
    captured.ctor = ctor as { parameterDescriptors: { name: string }[] }
  }, SR)
  assert.equal(captured.name, 'pitch-stretch-worklet')
  const names = captured.ctor!.parameterDescriptors.map((d) => d.name)
  assert.ok(names.includes('enabled'), 'needs the bypass param')
  assert.ok(names.includes('pitchRatio'), 'needs the ratio the App derives from Speed')
  assert.ok(
    PITCH_STRETCH_WORKLET_CODE.includes('sampleRate'),
    'the buffers are sized from the live sampleRate (iOS renders the graph at 48 kHz)',
  )
})

test('the worklet runs the same class the tests measure, so the DSP has one implementation', () => {
  // The worklet source is WsolaPitchShifter.toString() — a copy of the DSP in a string is the
  // thing that drifts from the code the tests drive.
  assert.ok(
    PITCH_STRETCH_WORKLET_CODE.includes(WsolaPitchShifter.toString()),
    'the worklet module must embed the class the tests measure, not a second copy of it',
  )
})

test('unity passes the signal through bit-exactly', () => {
  const src = fixture(0.5)
  const out = shift(src, 1)
  // The runner feeds whole 128-sample quanta, so the tail is not part of the contract.
  const end = Math.floor(out.length / 128) * 128
  let max = 0
  for (let i = 4096; i < end; i++) max = Math.max(max, Math.abs(out[i] - src[i]))
  assert.ok(max < 1e-6, `unity output differs from the input by ${max}`)
})

test('at every Speed the pitch lands back on the song pitch', () => {
  const src = fixture(4)
  for (const rate of SPEEDS) {
    const wire = wireAt(src, rate)
    const w = window(wire)
    const wireHz = dftPeak(wire, w.from, w.to)
    assert.ok(
      Math.abs(wireHz - BASE_HZ * rate) <= 5,
      `fixture check: preservesPitch=false at ${rate}x should read ${BASE_HZ * rate} Hz, read ${wireHz}`,
    )
    const out = shift(wire, 1 / rate)
    const o = window(out)
    const outHz = dftPeak(out, o.from, o.to)
    assert.ok(
      Math.abs(outHz - BASE_HZ) <= 5,
      `rate ${rate}: pitch is ${outHz} Hz, expect ${BASE_HZ} (the wire carried ${wireHz})`,
    )
  }
})

test('duration is preserved: the click train keeps its spacing at every Speed', () => {
  const src = fixture(4)
  for (const rate of SPEEDS) {
    const wire = wireAt(src, rate)
    const span = { from: Math.floor(wire.length * 0.1), to: Math.floor(wire.length * 0.9) }
    const base = clickGap(wire, span.from, span.to)
    const want = (CLICK_EVERY_SEC * SR) / rate
    assert.ok(base.count >= 4, `rate ${rate}: the wire has ${base.count} clicks`)
    assert.ok(
      Math.abs(base.medianGap - want) < 0.05 * want,
      `rate ${rate}: fixture spacing is ${base.medianGap}, expect ${want.toFixed(0)}`,
    )
    const out = shift(wire, 1 / rate)
    const got = clickGap(out, span.from, Math.min(span.to, out.length))
    assert.ok(got.count >= 3, `rate ${rate}: the shifted output has ${got.count} clicks`)
    assert.ok(
      Math.abs(got.medianGap - base.medianGap) <= 0.05 * base.medianGap,
      `rate ${rate}: click spacing moved to ${got.medianGap} from ${base.medianGap} — the shift changed the duration`,
    )
  }
})

test('the shift does not clip: peak and rms stay where the song put them', () => {
  const src = fixture(4)
  for (const rate of SPEEDS) {
    const wire = wireAt(src, rate)
    const out = shift(wire, 1 / rate)
    const w = window(out)
    const a = stats(out, w.from, w.to)
    const b = stats(wire, w.from, w.to)
    assert.ok(a.rms > 0, `rate ${rate}: no signal (rms 0) is not a pass`)
    assert.ok(a.peak < 0.99, `rate ${rate}: peak ${a.peak.toFixed(4)} is at the ceiling`)
    assert.ok(a.peak < b.peak * 1.15, `rate ${rate}: peak rose ${a.peak.toFixed(4)} vs the wire's ${b.peak.toFixed(4)}`)
    assert.ok(
      a.rms > b.rms * 0.85 && a.rms < b.rms * 1.15,
      `rate ${rate}: level moved ${a.rms.toFixed(4)} vs the wire's ${b.rms.toFixed(4)}`,
    )
  }
})

test('the waves stay continuous: no flat plateaus, no spike trains, period and jitter intact', () => {
  // The tone only. The fixture's click is a 2.4 kHz square wave by design — a slope-spike counter
  // measures the click, not the DSP, which is why the device probe judges smoothness on a
  // clickless window too.
  const src = fixture(4, BASE_HZ, false)
  const song = window(src)
  const base = stats(src, song.from, song.to)
  for (const rate of SPEEDS) {
    const wire = wireAt(src, rate)
    const out = shift(wire, 1 / rate)
    const w = window(out)
    const a = stats(out, w.from, w.to)
    const b = stats(wire, w.from, w.to)
    // The device numbers these bars are written against. iPhone 18.7.8 / Safari 18.7.8, 220 Hz
    // pure tone at 0.6x with the browser's own stretch: median slope 0, ~21k slope spikes per
    // second, period 4.55 -> 0.89 ms, jitter 1.76. Blink: period 4.55, jitter 0.0025, 0 spikes.
    //
    // The slope reference is the SONG at its own pitch, not the wire: at 1.6x the wire is a third
    // sharper than the song (pitch 352 Hz) and the shifter's job is to bring it back to 220, so a
    // wire reference would demand that the output stay sharper than the song.
    assert.ok(
      a.medSlope > base.medSlope * 0.75,
      `rate ${rate}: median slope ${a.medSlope.toFixed(5)} vs the song's ${base.medSlope.toFixed(5)} — a stepped signal`,
    )
    assert.ok(a.spikesPerSec < 50, `rate ${rate}: slope spikes ${a.spikesPerSec.toFixed(1)}/s (expect none)`)
    assert.ok(Math.abs(a.periodMs - BASE_PERIOD_MS) < 0.15, `rate ${rate}: zero-crossing period ${a.periodMs.toFixed(2)} ms (expect ${BASE_PERIOD_MS.toFixed(2)})`)
    assert.ok(a.jitter < 0.01, `rate ${rate}: zero-crossing jitter ${a.jitter.toFixed(4)} (Blink measures 0.0025)`)
    assert.ok(b.medSlope > 0, `rate ${rate}: the wire itself is silent, so this row measured nothing`)
  }
})

test('the amplitude holds steady across the stitches: no warble', () => {
  // WSOLA's known failure is the level wobble from crossfades that land on mismatched phases.
  // Zero-crossing statistics do not see it (a quiet cycle still crosses zero), so measure it.
  const src = fixture(4)
  for (const rate of SPEEDS) {
    const out = applySpeed(src, rate)
    const w = window(out)
    const am = amDepth(out, w.from, w.to)
    assert.ok(am < 0.02, `rate ${rate}: per-cycle peak amplitude varies by ${(am * 100).toFixed(1)}% (warble)`)
  }
})

test('the mid buffer never starves: no underruns at steady state', () => {
  // The rate budget is the whole design (see the module header): an underrun is the graph
  // contract being broken, which is what a single-stage pitch shift does at slow Speed.
  const src = fixture(4)
  for (const rate of SPEEDS) {
    const wire = wireAt(src, rate)
    const shifter = new WsolaPitchShifter(SR)
    shift(wire, 1 / rate, shifter)
    const { underruns } = shifter.stats
    assert.ok(underruns <= 1, `rate ${rate}: ${underruns} output samples were invented as silence`)
  }
})

test('the pitch period is tracked on the incoming material', () => {
  // The crossfade is pitch-synchronized, so the estimate must lock near the true period —
  // 48000 / (220 * rate) for the fixture at each Speed.
  const src = fixture(4)
  for (const rate of SPEEDS) {
    const wire = wireAt(src, rate)
    const shifter = new WsolaPitchShifter(SR)
    shift(wire, 1 / rate, shifter)
    const want = SR / (BASE_HZ * rate)
    assert.ok(
      Math.abs(shifter.stats.period - want) <= want * 0.05,
      `rate ${rate}: period estimate ${shifter.stats.period.toFixed(1)} samples, expect ${want.toFixed(1)} (strength ${shifter.stats.periodStrength.toFixed(2)})`,
    )
  }
})

test('the shift works from the very first frames and never invents signal out of silence', () => {
  const shifter = new WsolaPitchShifter(SR)
  const quiet = new Float32Array(128)
  let lastQuiet = new Float32Array(128)
  for (let k = 0; k < 400; k++) {
    lastQuiet = new Float32Array(128)
    shifter.process(1 / 0.6, quiet, lastQuiet)
    for (const v of lastQuiet) assert.ok(Number.isFinite(v), 'the processor produced a non-finite sample')
  }
  let peakQuiet = 0
  for (const v of lastQuiet) peakQuiet = Math.max(peakQuiet, Math.abs(v))
  assert.ok(peakQuiet < 0.02, `invented ${peakQuiet.toFixed(4)} of signal out of silence`)

  const loud = fixture(0.5)
  let peakBack = 0
  for (let i = 0; i + 128 <= loud.length; i += 128) {
    const out = new Float32Array(128)
    shifter.process(1 / 0.6, loud.subarray(i, i + 128), out)
    for (const v of out) peakBack = Math.max(peakBack, Math.abs(v))
  }
  assert.ok(peakBack > 0.1, `the processor never came back after silence (peak ${peakBack.toFixed(4)})`)
})

test('the warm-up is bounded by the reported latency, not by luck', () => {
  const src = fixture(1)
  const out = shift(src, 1 / 0.6)
  let first = -1
  for (let i = 0; i < out.length; i++) {
    if (Math.abs(out[i]) > 0.05) {
      first = i
      break
    }
  }
  assert.ok(first >= 0, 'nothing came out at all')
  const ms = (first / SR) * 1000
  assert.ok(ms <= stretchLatencyMs(SR) + 5, `the output starts ${(ms).toFixed(1)} ms in, above the reported ${stretchLatencyMs(SR).toFixed(1)} ms`)
})

test('the ratio can move mid-song without dropping the signal', () => {
  const src = fixture(4)
  const shifter = new WsolaPitchShifter(SR)
  let peak = 0
  let silent = 0
  let quanta = 0
  for (let i = 0; i + 128 <= src.length; i += 128) {
    const ratio = 1 + (i / src.length) * 0.66 // 1.0 -> 1/0.6
    const out = new Float32Array(128)
    shifter.process(ratio, src.subarray(i, i + 128), out)
    let q = 0
    for (const v of out) q = Math.max(q, Math.abs(v))
    peak = Math.max(peak, q)
    if (q === 0) silent++
    quanta++
  }
  assert.ok(peak > 0.1, 'the sweep never produced signal')
  assert.ok(peak < 0.99, `the sweep clipped at ${peak.toFixed(4)}`)
  assert.ok(silent < quanta * 0.1, `${silent} of ${quanta} quanta went silent during the sweep`)
})

test('the latency is a reported number, bounded by the frame geometry', () => {
  const ms = stretchLatencyMs(48000)
  assert.ok(ms > 5 && ms < 120, `nominal latency ${ms.toFixed(1)} ms is outside a playable window`)
  assert.ok(stretchLatencyMs(44100) > ms, 'a lower sample rate stretches the same frame count')
})

/**
 * The worklet module is assembled from `WsolaPitchShifter.toString()` plus a template that
 * constructs it. A production bundle renames the class (Rolldown mangles identifiers), and the
 * string form of the renamed class declares the NEW name — so a template that hardcodes the
 * source name builds a module whose constructor references a binding the module never defines.
 * That is a `ReferenceError` inside the AudioWorklet at node creation, which the engine swallows
 * as "continuing without it": the app then plays the un-stretched song with the switch on, and
 * the only visible symptom is measurements that do not move. `npm run build` is where this shows
 * up, so the check is on the generated text.
 */
test('every name the worklet module constructs is declared inside it (bundler renaming cannot orphan the template)', () => {
  const code = PITCH_STRETCH_WORKLET_CODE
  const declared = new Set<string>()
  for (const m of code.matchAll(/\bclass\s+([A-Za-z0-9_$]+)/g)) declared.add(m[1])
  for (const m of code.matchAll(/\b(?:const|let|var|function)\s+([A-Za-z0-9_$]+)/g)) declared.add(m[1])

  // Only names the module must resolve in its OWN scope count. Typed-array constructors are
  // globals the worklet scope provides.
  const builtins = new Set(['Float32Array', 'Int8Array', 'Uint8Array', 'Array', 'Error', 'Map', 'Set', 'Math'])
  const constructed = [...code.matchAll(/\bnew\s+([A-Za-z0-9_$]+)\s*\(/g)]
    .map((m) => m[1])
    .filter((name) => !builtins.has(name))
  assert.ok(constructed.length >= 2, 'the processor must construct the shifter (L and R)')
  for (const name of constructed) {
    assert.ok(declared.has(name), `the module constructs ${name}, which it never declares — the class binding was renamed by the bundler`)
  }
})

/**
 * The renamed case, on purpose: the production chunk ships this class under a short name, and the
 * builder must follow the source it splices instead of naming the class the source file uses.
 */
test('the builder follows a renamed class: the module it emits declares and constructs the same name', () => {
  const renamed = WsolaPitchShifter.toString().replace(/^\s*class\s+[A-Za-z0-9_$]+/, '  class zzRenamed')
  const code = buildPitchStretchWorkletCode(STRETCH_GEOMETRY, renamed)

  assert.ok(/class\s+zzRenamed\b/.test(code), 'the renamed class source must reach the module verbatim')
  assert.ok(/new\s+zzRenamed\s*\(/.test(code), 'the processor must construct the name the module declares')
  assert.ok(!/new\s+WsolaPitchShifter\s*\(/.test(code), 'a hardcoded source name is the ReferenceError this row exists for')

  // And it must construct: the shifter is built in the processor constructor, which is where a
  // missing binding throws in the browser.
  const ctor = captureCtor(code)
  const proc = new ctor()
  assert.ok(proc.shifterL, 'the processor constructor resolved the renamed shifter')
})

/**
 * Construct the shipped processor the way the AudioWorklet does, and make it produce sound.
 * `registerProcessor` is called with the ctor; the shifter is built in the ctor, so this is the
 * first place the module's own bindings are exercised — a name the module does not define throws
 * here, exactly as it throws in the browser.
 */
test('the shipped processor constructs and runs: signal in, pitch-shifted signal out', () => {
  const ctor = captureCtor(PITCH_STRETCH_WORKLET_CODE)

  // The AudioWorklet calls process(inputs, outputs) with one CHANNEL ARRAY per port, so the
  // processor's `inputs[0]` is the L channel. Hand it that shape, not the channels bare.
  const params = { enabled: [1], pitchRatio: [1 / 0.6] }
  const input = [new Float32Array(128), new Float32Array(128)]
  const output = [new Float32Array(128), new Float32Array(128)]

  const proc = new ctor()
  let peak = 0
  for (let k = 0; k < 900; k++) {
    for (let i = 0; i < 128; i++) input[0][i] = input[1][i] = 0.5 * Math.sin((2 * Math.PI * 132 * (k * 128 + i)) / SR)
    assert.equal(proc.process([input], [output], params), true, 'the processor must keep the graph alive')
    for (const v of output[0]) peak = Math.max(peak, Math.abs(v))
  }
  assert.ok(peak > 0.1, `the processor produced peak ${peak.toFixed(4)} from a 0.5-amplitude tone`)
  assert.ok(peak < 0.99, `the processor clipped at ${peak.toFixed(4)}`)

  // enabled = 0 is the bypass the engine's crossfade relies on: bit-exact pass-through.
  const bypass = [new Float32Array(128)]
  const src = new Float32Array(128)
  for (let i = 0; i < 128; i++) src[i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / SR)
  proc.process([[src, src]], [[bypass[0], bypass[0]]], { enabled: [0], pitchRatio: [1 / 0.6] })
  let max = 0
  for (let i = 0; i < 128; i++) max = Math.max(max, Math.abs(bypass[0][i] - src[i]))
  assert.ok(max < 1e-9, `the bypass path altered the signal by ${max}`)
})
