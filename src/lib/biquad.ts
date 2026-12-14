/**
 * The filter's arithmetic, in one place.
 *
 * The app runs the filter twice: as `IIRFilterNode`s in the live Web Audio graph, and in the iOS
 * software render, where the DSP is baked into the audio before the media element plays it (see
 * `src/lib/softwareDsp.ts`). Two copies of the same formula is how one of them drifts, so the
 * engine builds its coefficients here and the software render uses the same coefficients with its
 * own sample-by-sample state.
 *
 * The conventions below are the ones the engine has always used, kept byte-for-byte so the
 * coefficients handed to `createIIRFilter` do not move:
 *
 * - Web Audio evaluates `y[n] = Σ b_k x[n-k] − Σ a_k y[n-k]` (the feedback terms are SUBTRACTED),
 *   so the `feedback` array carries the sign the browser wants, not the textbook `+a1 +a2`.
 * - **Every number is checked at the door.** `clamp(undefined)` and `clamp(NaN)` are NaN, and
 *   `createIIRFilter` with a NaN coefficient throws in the browser — which the App reports as
 *   "Playback failed" on every selection. A non-finite coefficient set becomes the pass-through.
 * - **The floor is 1 Hz, not 0.** The RBJ biquad at `f0 = 0` has `alpha = 0`, so its denominator
 *   is `(1 - z^-1)²` — a double pole ON the unit circle — with a numerator of all zeros. A 0 Hz
 *   edge is not a wide band, it is silence riding on a marginally unstable pole.
 */

export type FilterMode = 'lowpass' | 'bandpass'

export const FILTER_DEFAULTS = {
  mode: 'lowpass' as FilterMode,
  bandLowHz: 1,
  bandHighHz: 110,
  bandQ: 0.8,
  bandLowMinHz: 1,
  bandMaxHz: 25000,
  resonateEnabled: true,
  /** The Resonate blend: the dry (unfiltered) share. 0.5 is the shipped 50/50 mix. */
  resonateBlend: 0.5,
  /** Resonate is a MIX, so the pair stays normalized: dry b + wet (1-b)·guard ≤ 1. */
  resonateDry: 0.5,
  resonateWet: 0.5,
  resonateWetGuarded: 0.41,
  /** The crossfade (Resonate off) levels the app measured. */
  crossfadeWet: 1,
  crossfadeWetGuarded: 0.82,
}

/**
 * A number the graph can consume: a control that arrives `undefined` or NaN is not a number.
 * `clamp(undefined)` and `clamp(NaN)` are NaN, and `createIIRFilter` with a NaN coefficient throws
 * in the browser, so the door check has to accept what a caller may actually hold.
 */
export function finiteNumber(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) ? (value as number) : fallback
}

/** A biquad the browser will accept: finite coefficients, or the pass-through. */
export function safeCoefficients(coeffs: {
  feedforward: number[]
  feedback: number[]
}): { feedforward: number[]; feedback: number[] } {
  const ok = coeffs.feedforward.every(Number.isFinite) && coeffs.feedback.every(Number.isFinite)
  return ok ? coeffs : { feedforward: [1, 0, 0], feedback: [1, 0, 0] }
}

/** The top edge the card can sell on this context: 25 kHz, and under Nyquist. */
export function filterTopHz(sampleRate: number): number {
  return Math.min(FILTER_DEFAULTS.bandMaxHz, sampleRate * 0.5 * 0.99)
}

/**
 * The band edges the graph can carry: 1 Hz to 25 kHz, never at/above Nyquist, and the low edge
 * stays under the high edge (a band whose edges cross is an empty band, i.e. silence).
 * Exported so the card displays exactly what the engine builds — one definition of the clamp.
 */
export function clampFilterEdges(
  lowHz: number,
  highHz: number,
  sampleRate: number,
): { lowHz: number; highHz: number } {
  const top = filterTopHz(sampleRate)
  const high = Math.min(top, Math.max(10, finiteNumber(highHz, FILTER_DEFAULTS.bandHighHz)))
  const low = Math.min(top, Math.max(FILTER_DEFAULTS.bandLowMinHz, finiteNumber(lowHz, FILTER_DEFAULTS.bandLowHz)))
  return { lowHz: Math.min(low, Math.max(FILTER_DEFAULTS.bandLowMinHz, high - 10)), highHz: high }
}

export type BiquadCoefficients = { feedforward: number[]; feedback: number[] }

/** RBJ low-pass. `maxHz` is what the caller's control sells: 10 kHz for the cutoff card, 25 kHz for a band edge. */
export function lowPassCoefficients(
  frequency: number,
  qFactor: number,
  sampleRate: number,
  maxHz = 10000,
): BiquadCoefficients {
  const freq = Math.min(maxHz, Math.max(10, finiteNumber(frequency, 55)))
  const q = Math.min(10, Math.max(0.01, finiteNumber(qFactor, FILTER_DEFAULTS.bandQ)))

  const x = (freq * 2 * Math.PI) / sampleRate
  const sinX = Math.sin(x)
  const y = sinX / (q * 2)
  const cosX = Math.cos(x)
  const z = (1 - cosX) / 2

  const a0 = y + 1
  const a1Raw = -2 * cosX
  const a2Raw = 1 - y
  const b0Raw = z
  const b1Raw = 1 - cosX
  const b2Raw = z

  const b0 = b0Raw / a0
  const b1 = b1Raw / a0
  const b2 = b2Raw / a0
  const a1 = -a1Raw / a0
  const a2 = -a2Raw / a0

  return safeCoefficients({
    // Web Audio expects subtraction on feedback terms, so invert the script's +a1/+a2 terms.
    feedforward: [b0, b1, b2],
    feedback: [1, -a1, -a2],
  })
}

/** RBJ high-pass — the band pass's LOW edge, wired in series in front of the low-pass. */
export function highPassCoefficients(
  frequency: number,
  qFactor: number,
  sampleRate: number,
): BiquadCoefficients {
  const top = filterTopHz(sampleRate)
  const freq = Math.min(top, Math.max(FILTER_DEFAULTS.bandLowMinHz, finiteNumber(frequency, FILTER_DEFAULTS.bandLowHz)))
  const q = Math.min(10, Math.max(0.01, finiteNumber(qFactor, FILTER_DEFAULTS.bandQ)))

  const x = (freq * 2 * Math.PI) / sampleRate
  const sinX = Math.sin(x)
  const cosX = Math.cos(x)
  const alpha = sinX / (2 * q)
  const a0 = 1 + alpha

  const b0Raw = (1 + cosX) / 2
  const b1Raw = -(1 + cosX)
  const b2Raw = (1 + cosX) / 2
  const a1Raw = -2 * cosX
  const a2Raw = 1 - alpha

  return safeCoefficients({
    feedforward: [b0Raw / a0, b1Raw / a0, b2Raw / a0],
    // Same convention as the low-pass: Web Audio subtracts the feedback terms.
    feedback: [1, a1Raw / a0, a2Raw / a0],
  })
}

/**
 * The same biquad the browser runs, evaluated in software. `y[n] = Σ b_k x[n-k] − Σ a_k y[n-k]`,
 * which is exactly the sign convention `feedback` carries above.
 */
export class Biquad {
  readonly feedforward: number[]
  readonly feedback: number[]
  private x1 = 0
  private x2 = 0
  private y1 = 0
  private y2 = 0

  constructor(coeffs: BiquadCoefficients) {
    const safe = safeCoefficients(coeffs)
    this.feedforward = safe.feedforward
    this.feedback = safe.feedback
  }

  process(sample: number): number {
    const input = Number.isFinite(sample) ? sample : 0
    const b = this.feedforward
    const a = this.feedback
    const y = b[0] * input + b[1] * this.x1 + b[2] * this.x2 - a[1] * this.y1 - a[2] * this.y2
    this.x2 = this.x1
    this.x1 = input
    this.y2 = this.y1
    this.y1 = y
    return y
  }

  reset(): void {
    this.x1 = 0
    this.x2 = 0
    this.y1 = 0
    this.y2 = 0
  }
}
