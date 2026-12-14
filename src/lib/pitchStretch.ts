/**
 * The worklet time-stretch: WSOLA pitch shifting with the duration preserved.
 *
 * Why this exists. Below 1x the app's speed control asks the media element to slow the song, and
 * `preservesPitch = true` makes the *browser* do the stretching. On iPhone 18.7.8 / Safari 18.7.8
 * that stretch granulates: the awake-screen probe run measured, on a 220 Hz pure tone at 0.6x, the
 * pitch held at 220.2 Hz but median sample slope **0**, ~21k slope spikes per second, mean
 * zero-crossing period 4.55 ms -> 0.89 ms, jitter 1.76, and 6 of 45 frames silent. A zero median
 * slope beside 20k spikes a second is a stepped signal — flat plateaus with hard edges — and that
 * is the texture the ear hears as granulation. Chromium has no such defect (period 4.55 ms,
 * jitter 0.0025, 0 spikes at every rate), so this is the route to the same result on both engines
 * without asking the browser for a stretch at all.
 *
 * The shape the app runs:
 *   element `playbackRate = rate` with `preservesPitch = false`  (the cheap, grain-free resample:
 *     pitch follows the rate, waves stay continuous)
 *   + this shifter at `alpha = 1 / rate`, which puts the pitch back with the duration untouched.
 *
 * The rate budget fixes the design. A Web Audio worklet consumes exactly what the graph gives it:
 * 128 samples in, 128 out, at the context rate. A duration-preserving pitch shift by `alpha` needs
 * `alpha` input samples per output sample, so a single-stage shifter starves (an 8192-sample
 * lookahead empties in 0.26 s of play at 0.6x — `/tmp/opencode/rate-budget.mjs`). These two stages
 * are individually rate-unequal and exactly rate-neutral in composition:
 *   Stage A  WSOLA time-stretch by alpha: fixed synthesis hop `synthHop` mid samples per frame,
 *            analysis hop `synthHop / alpha` raw samples per frame. Mid production is
 *            `128 * alpha` samples per quantum. Pitch untouched — the pitch-synchronized overlap is
 *            what holds it.
 *   Stage B  linear resample of the mid buffer at stride `alpha`: consumes `128 * alpha` mid
 *            samples per 128-sample quantum, pitch multiplied by alpha, duration divided by alpha.
 * Net: one raw sample in per output sample out (the graph contract holds), duration unchanged,
 * pitch multiplied by alpha.
 *
 * Two separate geometry traps, both measured on the 220 Hz fixture at 0.6x, both with the target
 * ratio alpha = 1.667 and a 132 Hz wire (period 363.6 samples):
 *
 * 1. **Advance the accumulator, never the read head.** The analysis position must advance by
 *    exactly `synthHop / alpha` and the period snap must be a *read offset* around it. Taking the
 *    hop from the snapped position makes the material each frame spends depend on the period
 *    lattice, and the pitch factor becomes that lattice: 165.5 Hz instead of 220, 22 mid-buffer
 *    underruns, rms wandering 0.22–0.31 against the fixture's 0.354.
 *
 * 2. **The frames live on the lattice `k * synthHop + m * period`.** The crossfade blends
 *    `raw[start(k-1) + synthHop + i]` with `raw[start(k) + i]`, so continuity needs
 *    `start(k) - start(k-1) ≡ synthHop (mod period)` — the hop is the synthesis hop plus a whole
 *    number of periods. Quantizing the *start* to a plain period grid (the shape this file had
 *    before, which is the obvious reading of "snap to the period") does not satisfy that: with a
 *    1024-sample synthesis hop on a 363.6-sample period, plain-grid hops land on 1024, 2048, 3072
 *    … while the ratio asks for 614, so the stitched frames keep their period-grid spacing and the
 *    output pitch drifts to 235 Hz at 0.6x, 205 at 0.7x, 187 at 0.5x. Anchoring the quantization on
 *    `k * synthHop` gives hops 660 and 296, whose average is the 614 the ratio asks for: the
 *    analysis hop jitters by whole periods, the pitch does not move, and the crossfade lands on
 *    matching phases so the amplitude stays flat.
 *
 * `src/lib/stretch.test.ts` drives this with a synthetic 220 Hz + click fixture and asserts the
 * pitch, the duration, the level, the wave texture and the amplitude modulation — the things the
 * device probe measures.
 */

/** Pitch-shift factors the app ever asks for: 1 / rate for rate in [0.6, 1.6]. */
export const STRETCH_MIN_RATIO = 0.5
export const STRETCH_MAX_RATIO = 2

/**
 * The factor the shifter must apply for an element running at `rate`: 1 / rate.
 * A non-finite rate means "no speed applied" -> unity; rate 0 is outside the app's range and takes
 * the clamp, so a junk value can never ask for an unbounded shift.
 */
export function buildStretchRatio(rate: number): number {
  if (!Number.isFinite(rate)) return 1
  if (rate <= 0) return STRETCH_MAX_RATIO
  return Math.min(STRETCH_MAX_RATIO, Math.max(STRETCH_MIN_RATIO, 1 / rate))
}

export type StretchGeometry = {
  /**
   * Analysis frame length. 50% overlap, so a Hann crossfade across the synthesis hop is
   * constant-power (COLA). It must cover `synthHop + period`: the crossfade reads the previous
   * frame from index `synthHop` onward, and the frame being read spans the analysis hop plus that
   * crossfade tail. 2048 covers the period range the estimator accepts (down to 48 Hz at 48 kHz).
   */
  frame: number
  /**
   * Samples each frame contributes to the mid buffer, i.e. the lattice's step: frames live at
   * `k * synthHop + m * period` (header, trap 2), so this is the part of the analysis hop that
   * never moves, and `m` is the whole-period jitter that carries the ratio.
   */
  synthHop: number
  ring: number
  /** Frames of lookahead the drain keeps behind the mid write head. */
  latencyFrames: number
  minRatio: number
  maxRatio: number
}

export const STRETCH_GEOMETRY: StretchGeometry = {
  frame: 2048,
  synthHop: 1024,
  ring: 32768,
  latencyFrames: 2,
  minRatio: STRETCH_MIN_RATIO,
  maxRatio: STRETCH_MAX_RATIO,
}

export type StretchStats = {
  underruns: number
  period: number
  periodStrength: number
  rawLag: number
  midLag: number
}

/**
 * WSOLA pitch shifter: stage A (pitch-synchronized time stretch) + stage B (resample), as
 * described in the file header.
 *
 * The class is written **self-contained on purpose**: `buildPitchStretchWorkletCode` splices
 * `WsolaPitchShifter.toString()` straight into the AudioWorklet module, so the code the tests
 * measure is literally the code the worklet runs. That rules out module-scope constants inside the
 * class body (a worklet module has none) — every value the class needs arrives through the
 * constructor, and no field may use a `declare` modifier.
 */
export class WsolaPitchShifter {
  private readonly sampleRate: number
  private readonly frame: number
  private readonly synthHop: number
  private readonly ringMask: number
  private readonly latencyFrames: number
  private readonly minRatio: number
  private readonly maxRatio: number
  private readonly raw: Float32Array
  private readonly mid: Float32Array
  private readonly frameBuf: Float32Array
  private readonly prevBuf: Float32Array
  private rawWrite = 0
  /**
   * Absolute analysis position: advances by exactly the analysis hop the ratio asks for. The frame
   * is read from the lattice near it, never from this value plus a snap — header, trap 1.
   */
  private analysisPos = 0
  /** The last frame's real start: the lattice anchors here (frameStart + synthHop + m * period). */
  private frameStart = 0
  private midWrite = 0
  private midRead = 0
  private alpha = 1
  private period = 0
  private periodStrength = 0
  private primed = false
  private underruns = 0

  constructor(sampleRate: number, geometry: StretchGeometry = STRETCH_GEOMETRY) {
    this.sampleRate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000
    this.frame = geometry.frame
    this.synthHop = geometry.synthHop
    this.ringMask = geometry.ring - 1
    this.latencyFrames = geometry.latencyFrames
    this.minRatio = geometry.minRatio
    this.maxRatio = geometry.maxRatio
    this.raw = new Float32Array(geometry.ring)
    this.mid = new Float32Array(geometry.ring)
    this.frameBuf = new Float32Array(geometry.frame)
    this.prevBuf = new Float32Array(geometry.frame)
    this.reset()
  }

  reset(): void {
    this.raw.fill(0)
    this.mid.fill(0)
    this.prevBuf.fill(0)
    this.rawWrite = 0
    // Read heads start a frame behind the writer so the first frames are complete.
    this.analysisPos = -this.frame
    this.frameStart = -this.frame
    this.midWrite = 0
    this.midRead = -this.latencyFrames * this.synthHop
    this.primed = false
    this.period = 0
    this.periodStrength = 0
    this.underruns = 0
  }

  /** True once stage A has emitted a frame. */
  get ready(): boolean {
    return this.primed
  }

  /** Nominal pipeline depth in output samples, for the probe to report rather than assume. */
  get latencySamples(): number {
    return this.frame + this.latencyFrames * this.synthHop
  }

  get stats(): StretchStats {
    return {
      underruns: this.underruns,
      period: this.period,
      periodStrength: this.periodStrength,
      rawLag: this.rawWrite - this.analysisPos,
      midLag: this.midWrite - this.midRead,
    }
  }

  /**
   * A ratio change needs no re-priming: stage A's consumption and stage B's consumption of its
   * product move together, so the buffers keep their level across the change. Dropping the mid
   * buffer to "clean" the geometry is what made the mid-song sweep drop out.
   */
  setAlpha(value: number): void {
    this.alpha = Number.isFinite(value)
      ? Math.min(this.maxRatio, Math.max(this.minRatio, value))
      : 1
  }

  /** Ring read with linear interpolation; positions are absolute sample counters. */
  private readLerp(buf: Float32Array, pos: number): number {
    const i = Math.floor(pos)
    const frac = pos - i
    const a = buf[i & this.ringMask]
    const b = buf[(i + 1) & this.ringMask]
    return a + (b - a) * frac
  }

  /**
   * Pitch period by autocorrelation on the raw ring, decimated by 4.
   *
   * The overlap must land on a matching phase of the pitch period, or the crossfade produces
   * exactly the warble this module exists to remove — so the frames are placed on period
   * boundaries. The score is normalized by the window energy, not by `length * energy`: a periodic
   * signal then reads near 1 at its own period, which is what the acceptance threshold means. A
   * weak estimate leaves `period` at 0 and the overlap goes plain (unsnaped) rather than snapping
   * to a period the signal does not have.
   */
  private estimatePeriod(): void {
    const win = 1024
    const dec = 4
    const start = this.rawWrite - win * dec
    if (start < 0) return

    const lagMin = Math.max(2, Math.floor(this.sampleRate / dec / 1000))
    const lagMax = Math.min(Math.floor(win / 2), Math.floor(this.sampleRate / dec / 48))
    let energy = 0
    for (let i = 0; i < win; i++) {
      const v = this.raw[(start + i * dec) & this.ringMask]
      energy += v * v
    }
    if (energy < 1e-6) {
      this.period = 0
      this.periodStrength = 0
      return
    }

    let best = 0
    let bestLag = 0
    for (let lag = lagMin; lag <= lagMax; lag++) {
      let s = 0
      for (let i = 0; i < win - lag; i++) {
        s += this.raw[(start + i * dec) & this.ringMask] * this.raw[(start + (i + lag) * dec) & this.ringMask]
      }
      const norm = s / energy
      if (norm > best) {
        best = norm
        bestLag = lag
      }
    }

    if (best > 0.4 && bestLag > 0) {
      const candidate = bestLag * dec
      this.period = this.period > 0 ? this.period * 0.7 + candidate * 0.3 : candidate
      this.periodStrength = best
    } else {
      this.period = 0
      this.periodStrength = 0
    }
  }

  /**
   * Stage A. Frames live at `lattice + m * period` where `lattice` advances by exactly the
   * synthesis hop and `analysisPos` advances by exactly the analysis hop the ratio asks for; `m` is
   * the whole-period jitter that closes the gap (header, trap 2). The hop between two frames is
   * therefore `synthHop + m * period`, which satisfies the crossfade's phase condition exactly, and
   * its average is the analysis hop, which is what makes the pitch factor exactly alpha.
   */
  private fillFrames(): void {
    const hop = this.synthHop
    const analysisHop = hop / this.alpha
    let guard = 0

    while (guard < 64) {
      guard++

      // The lattice is anchored on the last frame's real start, so a period estimate that arrives
      // mid-song continues from where the plain mode left off.
      const nextLattice = this.frameStart + hop
      const nextIdeal = this.analysisPos + analysisHop
      // No usable period means no pitch to stay synchronous with: fall back to the plain WSOLA
      // hop, which advances the frame by exactly the analysis hop. That keeps the rate budget
      // (consumption per frame = analysisHop) true in both modes; the lattice is the mode that
      // additionally lands the crossfade on matching phases.
      let start = nextIdeal
      if (this.period >= 2) {
        start = nextLattice + Math.round((nextIdeal - nextLattice) / this.period) * this.period
      }
      // Never read past the writer: a frame spans `frame` samples from its start.
      if (this.rawWrite - start < this.frame + 2) break

      for (let i = 0; i < this.frame; i++) {
        this.frameBuf[i] = this.raw[(start + i) & this.ringMask]
      }

      // Hann (raised-cosine) crossfade across the synthesis hop: 50% overlap with a Hann window
      // is constant-power. A linear ramp dips the level in the middle of every crossfade, which is
      // the rms wander the first build measured.
      for (let i = 0; i < hop; i++) {
        const body = this.frameBuf[i]
        if (this.primed) {
          const t = i / hop
          const w = 0.5 - 0.5 * Math.cos(Math.PI * t)
          this.mid[this.midWrite & this.ringMask] = this.prevBuf[hop + i] * (1 - w) + body * w
        } else {
          this.mid[this.midWrite & this.ringMask] = body
        }
        this.midWrite++
      }

      this.prevBuf.set(this.frameBuf)
      this.analysisPos = nextIdeal
      this.frameStart = start
      this.primed = true
      this.estimatePeriod()

      // Bounded latency: the read heads never sit more than a ring behind their writers. Shifting
      // the ideal position and the lattice together keeps the ratio the two encode.
      if (this.rawWrite - this.analysisPos > this.ringMask - this.frame) {
        const shift = this.rawWrite - this.analysisPos - (this.ringMask - this.frame)
        this.analysisPos += shift
        this.frameStart += shift
      }
      const midBudget = this.latencyFrames * hop
      if (this.midWrite - this.midRead > midBudget + hop) {
        this.midRead = this.midWrite - midBudget
      }
    }
  }

  /**
   * Stage B: linear resample at stride `alpha` — the rate-neutral half of the composition. One
   * output sample consumes `alpha` mid samples, which cancels stage A's `1 / alpha` consumption.
   */
  private drain(output: Float32Array): void {
    const hop = this.synthHop
    for (let i = 0; i < output.length; i++) {
      if (this.midWrite - this.midRead < 2) {
        output[i] = 0
        this.underruns++
        this.midRead = this.midWrite - this.latencyFrames * hop
        continue
      }
      output[i] = this.readLerp(this.mid, this.midRead)
      this.midRead += this.alpha
    }
  }

  /**
   * @param alpha   pitch multiplier: 1 / the element's playbackRate
   * @param input   the resampled (pitch-following) stream the element puts on the wire
   * @param output  pitch restored, duration untouched
   */
  /**
   * Stage A on its own — the **offline** time stretch.
   *
   * The worklet composes stage A with stage B because the element has ALREADY resampled: stage B
   * cancels that, and the pair is rate-neutral. Offline there is no resample to cancel — the
   * source arrives at native rate — so stage A's product IS the answer, read at stride 1: duration
   * x `alpha`, pitch held, because the frames are period-locked. Reusing the composed pair here
   * would multiply the pitch by `alpha` (a pitch shifter) and leave the duration untouched.
   *
   * `src/lib/softwareDsp.ts` (the iOS baked route) is the only caller; the worklet never uses it.
   */
  feed(alpha: number, input: Float32Array, from = 0, to = input.length): void {
    this.setAlpha(alpha)
    for (let i = from; i < to; i++) {
      const v = input[i]
      this.raw[this.rawWrite & this.ringMask] = Number.isFinite(v) ? v : 0
      this.rawWrite++
    }
    this.fillFrames()
  }

  /** Stage A's product, read at stride 1. Never reads ahead of the writer. */
  drainStretch(output: Float32Array, at = 0, count = output.length - at): number {
    let n = 0
    while (n < count && this.midWrite - this.midRead >= 2) {
      output[at + n] = this.readLerp(this.mid, this.midRead)
      this.midRead++
      n++
    }
    return n
  }

  /** How many stretched samples are readable right now. */
  get available(): number {
    return Math.max(0, this.midWrite - this.midRead)
  }

  process(alpha: number, input: Float32Array, output: Float32Array): void {
    this.setAlpha(alpha)

    for (let i = 0; i < input.length; i++) {
      const v = input[i]
      this.raw[this.rawWrite & this.ringMask] = Number.isFinite(v) ? v : 0
      this.rawWrite++
    }

    // Unity is a pass-through: running overlap math at 1.0 can only add artifacts.
    if (Math.abs(this.alpha - 1) < 0.001) {
      output.set(input)
      this.analysisPos = this.rawWrite
      this.frameStart = this.rawWrite
      this.midRead = this.midWrite
      return
    }

    this.fillFrames()
    this.drain(output)
  }
}

/**
 * The AudioWorklet module source, inline like the phaser's: AudioWorklet modules are loaded from a
 * Blob URL and cannot import the app bundle.
 *
 * The processor body **is `WsolaPitchShifter.toString()`**, so there is exactly one implementation
 * of the DSP — the one `src/lib/stretch.test.ts` measures. The geometry travels as a literal
 * because the class body may not reach for a module-scope constant the worker does not have.
 */
export function buildPitchStretchWorkletCode(
  geometry: StretchGeometry = STRETCH_GEOMETRY,
  classSource: string = WsolaPitchShifter.toString(),
): string {
  // The name the spliced source DECLARES, which is not necessarily `WsolaPitchShifter`: the
  // production bundle renames identifiers, so the app's own `toString()` hands back
  // `class x { ... }`. A template that hardcodes the source name then builds a module whose
  // constructor references a binding the module never defines — a `ReferenceError` on the audio
  // thread, which surfaces as `processorerror`, and the engine's recovery drops the stage. The
  // app plays the un-stretched song with the switch on and the only symptom is measurements that
  // refuse to move. `classSource` is a parameter so a test can hand it a renamed class.
  const declared = /^\s*class\s+([A-Za-z0-9_$]+)/.exec(classSource)
  const shifterName = declared ? declared[1] : 'WsolaPitchShifter'
  const shifterDecl = declared ? classSource : `const ${shifterName} = ${classSource};`
  return [
    'const GEOMETRY = ' + JSON.stringify(geometry) + ';',
    shifterDecl,
    'class PitchStretchWorklet extends AudioWorkletProcessor {',
    '  constructor() {',
    '    super();',
    `    this.shifterL = new ${shifterName}(sampleRate, GEOMETRY);`,
    `    this.shifterR = new ${shifterName}(sampleRate, GEOMETRY);`,
    '  }',
    '  static get parameterDescriptors() {',
    '    return [',
    "      { name: 'enabled', defaultValue: 0, minValue: 0, maxValue: 1 },",
    "      { name: 'pitchRatio', defaultValue: 1, minValue: " + geometry.minRatio + ', maxValue: ' + geometry.maxRatio + ' }',
    '    ];',
    '  }',
    '  process(inputs, outputs, parameters) {',
    '    const input = inputs[0];',
    '    const output = outputs[0];',
    '    if (!input || input.length === 0 || !output || output.length === 0) return true;',
    '    const outL = output[0];',
    '    const inL = input[0];',
    '    if (!outL || !inL) return true;',
    '    const inR = input[1] || input[0];',
    '    const outR = output[1];',
    '    if (parameters.enabled[0] < 0.5) {',
    '      outL.set(inL);',
    '      if (outR && inR) outR.set(inR);',
    '      return true;',
    '    }',
    '    const ratio = parameters.pitchRatio[0];',
    '    this.shifterL.process(ratio, inL, outL);',
    '    if (outR) this.shifterR.process(ratio, inR, outR);',
    '    return true;',
    '  }',
    '}',
    "registerProcessor('pitch-stretch-worklet', PitchStretchWorklet);",
  ].join('\n')
}

export const PITCH_STRETCH_WORKLET_CODE = buildPitchStretchWorkletCode()

/** Nominal pipeline latency in ms, for the probe to report rather than assume. */
export function stretchLatencyMs(sampleRate: number, geometry: StretchGeometry = STRETCH_GEOMETRY): number {
  const samples = geometry.frame + geometry.latencyFrames * geometry.synthHop
  return (samples / Math.max(1, sampleRate)) * 1000
}
