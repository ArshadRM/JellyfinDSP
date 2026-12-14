/**
 * The measurements the app's claims are made of, shared by the Node tests.
 *
 * Every definition here is the one the device probes use (`dsp-probe.html`,
 * `dsp-stretch-probe.html`), so a number a test asserts and a number the probe prints mean the
 * same thing. The rules those files document are load-bearing here too:
 *
 * - **Pitch by autocorrelation, texture by zero crossings.** A signal can hold 220 Hz under
 *   autocorrelation and still be stepped plateaus; the period/jitter/spike columns are what see
 *   the grain.
 * - **AM depth is the warble metric.** A quiet cycle still crosses zero, so a zero-crossing count
 *   cannot see WSOLA's crossfade seams: measure the peak of every cycle and report its spread
 *   over its mean.
 * - **A silent measurement is a FAIL, never a pass.** `peak === 0` means nothing was measured.
 * - **Read past the warm-up.** The stretch needs ~4096 samples before it emits and the biquads
 *   need their transient to settle.
 */

/** A pure tone. No clicks: a click is a designed slope discontinuity and it poisons the SMOOTH
 * statistics, exactly as the probe rules say. */
export function tone(seconds: number, hz: number, sampleRate: number, amplitude = 0.3): Float32Array {
  const n = Math.round(seconds * sampleRate)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / sampleRate)
  return out
}

/** A broadband fixture with real low, mid and high energy (white noise, LFG-averaged). */
export function whiteNoise(seconds: number, sampleRate: number, amplitude = 0.2, seed = 7): Float32Array {
  const n = Math.round(seconds * sampleRate)
  const out = new Float32Array(n)
  let s = seed
  let last = 0
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0
    const rnd = (s >>> 8) / 8388608 - 1
    last = last * 0.5 + rnd * 0.5
    out[i] = amplitude * last
  }
  return out
}

/** Coherent (identical L and R) bass — the material the level ceiling is measured on. */
export function coherentBass(seconds: number, hz: number, sampleRate: number, amplitude = 1): Float32Array {
  return tone(seconds, hz, sampleRate, amplitude)
}

export function rms(x: Float32Array, from = 0, to = x.length): number {
  let sum = 0
  for (let i = from; i < to; i++) sum += x[i] * x[i]
  return Math.sqrt(sum / Math.max(1, to - from))
}

export function peak(x: Float32Array, from = 0, to = x.length): number {
  let p = 0
  for (let i = from; i < to; i++) p = Math.max(p, Math.abs(x[i]))
  return p
}

/** Zero-crossing spacing, sample slopes, level — the texture columns the probe prints. */
export function stats(x: Float32Array, from: number, to: number, sampleRate: number) {
  let p = 0
  let sum = 0
  for (let i = from; i < to; i++) {
    p = Math.max(p, Math.abs(x[i]))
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
    periodMs = (mean / sampleRate) * 1000
    for (const g of gaps) jitter += Math.abs(g - mean) / Math.max(1, mean)
    jitter /= gaps.length
  }
  return {
    peak: p,
    rms: Math.sqrt(sum / Math.max(1, to - from)),
    medSlope: med,
    spikesPerSec: spikes / ((to - from) / sampleRate),
    periodMs,
    jitter,
    crossings: gaps.length,
  }
}

/** Autocorrelation pitch (decimated, normalized by window energy) over `lo..hi` Hz. */
export function pitchHz(
  x: Float32Array,
  from: number,
  to: number,
  sampleRate: number,
  lo = 48,
  hi = 1000,
): { hz: number; clarity: number } {
  const n = Math.min(to - from, 2048)
  if (n < 128) return { hz: 0, clarity: 0 }
  const dec = 2
  const win = Math.floor(n / dec)
  const lagMin = Math.max(2, Math.floor(sampleRate / dec / hi))
  const lagMax = Math.min(Math.floor(win / 2), Math.floor(sampleRate / dec / lo))

  let energy = 0
  for (let i = 0; i < win; i++) {
    const v = x[from + i * dec]
    energy += v * v
  }
  if (energy < 1e-7) return { hz: 0, clarity: 0 }

  let best = 0
  let bestLag = 0
  for (let lag = lagMin; lag <= lagMax; lag++) {
    let s = 0
    for (let i = 0; i < win - lag; i++) s += x[from + i * dec] * x[from + (i + lag) * dec]
    const norm = s / energy
    if (norm > best) {
      best = norm
      bestLag = lag
    }
  }
  return { hz: bestLag > 0 ? sampleRate / (bestLag * dec) : 0, clarity: best }
}

/** Per-cycle peak spread over its mean: WSOLA's crossfade seams, measured directly. */
export function amDepth(x: Float32Array, from: number, to: number, hz: number, sampleRate: number): number {
  const period = Math.max(2, Math.round(sampleRate / hz))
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

/**
 * Mean-square power in `[fromHz, toHz]`, summed as **linear** power over 1 Hz bins.
 *
 * A share cannot show an edge working: with the filter on, the total shrinks by the same factor as
 * the removed band, so every share stands still. Absolute power per range is the assertion.
 */
export function powerRange(
  x: Float32Array,
  from: number,
  to: number,
  sampleRate: number,
  fromHz: number,
  toHz: number,
  stepHz = 2,
): number {
  const n = to - from
  if (n < 64) return 0
  let total = 0
  for (let hz = fromHz; hz <= toHz; hz += stepHz) {
    const w = (2 * Math.PI * hz) / sampleRate
    let re = 0
    let im = 0
    for (let i = 0; i < n; i++) {
      const env = x[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)))
      re += env * Math.cos(w * i)
      im -= env * Math.sin(w * i)
    }
    const amp = (2 * Math.hypot(re, im)) / n
    total += (amp * amp) / 2
  }
  return total
}

/** The DFT peak in `[lo, hi]` — duration and pitch checks. */
export function dftPeak(
  x: Float32Array,
  from: number,
  to: number,
  sampleRate: number,
  lo = 100,
  hi = 420,
  step = 1,
): number {
  const n = to - from
  let best = 0
  let bestHz = 0
  for (let hz = lo; hz <= hi; hz += step) {
    const w = (2 * Math.PI * hz) / sampleRate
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

/**
 * Band spread over time: the summed power of `[fromHz, toHz]` in each window, and the spread of
 * that series. This is the probe's phaser measurement (`per-bin spectral variance: off 0 -> on 11`)
 * in the same spirit, and it is the shape that works: a phaser **sweeps**, so one spectrum says
 * nothing, and summing the band per window first is what lets the sweep dominate the fixture's own
 * noise variance (measured on white noise: off 0.0017 -> on 0.0145, a ratio of 8.8).
 */
export function spectralVariance(
  x: Float32Array,
  sampleRate: number,
  frame = 2048,
  frames = 22,
  fromHz = 100,
  toHz = 4000,
  stepHz = 20,
): number {
  const series: number[] = []
  const maxFrames = Math.max(1, Math.floor((x.length - frame) / frame))
  const used = Math.min(frames, maxFrames)
  for (let f = 0; f < used; f++) {
    const from = f * frame
    let power = 0
    for (let hz = fromHz; hz <= toHz; hz += stepHz) {
      const w = (2 * Math.PI * hz) / sampleRate
      let re = 0
      let im = 0
      for (let i = 0; i < frame; i++) {
        const env = x[from + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1)))
        re += env * Math.cos(w * i)
        im -= env * Math.sin(w * i)
      }
      const amp = (2 * Math.hypot(re, im)) / frame
      power += (amp * amp) / 2
    }
    series.push(Math.log10(1e-12 + power))
  }
  if (series.length < 2) return 0
  const mean = series.reduce((a, b) => a + b, 0) / series.length
  return series.reduce((a, b) => a + (b - mean) ** 2, 0) / series.length
}

/** A window past the warm-up and before the tail: the stretch and the biquads need their fill. */
export function settledWindow(x: Float32Array, sampleRate: number, spanSec = 0.18): { from: number; to: number } {
  const from = Math.floor(Math.max(x.length * 0.55, sampleRate * 0.25))
  const span = Math.round(sampleRate * spanSec)
  return { from, to: Math.min(x.length, from + span) }
}

export function maxAbsDiff(a: Float32Array, b: Float32Array): number {
  let d = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) d = Math.max(d, Math.abs(a[i] - b[i]))
  return a.length === b.length ? d : Number.POSITIVE_INFINITY
}

export function allFinite(x: Float32Array): boolean {
  for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) return false
  return true
}
