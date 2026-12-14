/**
 * The DSP, rendered into the audio.
 *
 * Why this exists: on iPhone Safari the Web Audio graph is only pulled while its `AudioContext`
 * runs, and the device probe records **eleven** `suspend → resume → playing` pairs inside one
 * measurement window. In the suspended windows the graph produces nothing, the media element's own
 * output is all the listener hears, and the OS controls follow that element — which is how "two
 * copies at the same time" and "media controls tracking a song I am not hearing" happen. WebKit
 * also ignores every `preservesPitch` write and granulates its own pitch-preserving stretch below
 * 1x, so no live graph can make slow Speed sound right there.
 *
 * The answer is to bake the effects into the bytes the media element plays, and play them at 1x.
 * Then there is ONE audible source, it is the source the OS is controlling, and the DSP survives
 * every context suspension. This module is that render: pure arithmetic on `Float32Array`s, no
 * `AudioContext`, no DOM — so Node tests measure exactly what the browser runs.
 *
 * **One implementation per effect** (the rule `AGENTS.md` repeats):
 * - the filter uses `src/lib/biquad.ts` — the same coefficients the graph hands `createIIRFilter`,
 *   evaluated by the same `Biquad`. `src/lib/audioEngine.test.ts` pins that the graph agrees.
 * - the phaser uses `src/lib/phaserCore.ts` — literally the classes the worklet module splices.
 * - the time stretch uses `WsolaPitchShifter`'s **stage A** (`feed`/`drainStretch`), NOT its
 *   composed pair: the composition exists to cancel the element's resample, and offline the source
 *   arrives at native rate, so there is nothing to cancel. Feeding native-rate material to the
 *   composed pair is a pitch shifter with the duration untouched.
 *
 * Chain order follows the graph: mono sum (0.5) → filter pair (dry/wet, Resonate blend) → master
 * gain → time stretch → phaser → out. The dry branch is stereo, the wet copy is the filtered mono
 * (the graph sums to mono, filters it, and hands the result to both merger inputs), so the
 * normalized pair lands on both channels exactly as the graph's crossfade does.
 */

import {
  Biquad,
  clampFilterEdges,
  type FilterMode,
  finiteNumber,
  FILTER_DEFAULTS,
  filterTopHz,
  highPassCoefficients,
  lowPassCoefficients,
} from './biquad.ts'
import { AllPassDelay, Phaser } from './phaserCore.ts'
import { buildStretchRatio, STRETCH_GEOMETRY, WsolaPitchShifter } from './pitchStretch.ts'

/** The shifter's quantum. The worklet runs 128; 512 is the same shape with a third of the calls. */
const STRETCH_QUANTUM = 512

export type SoftwareFilter = {
  mode: FilterMode
  enabled: boolean
  cutoffHz: number
  lowHz: number
  highHz: number
  q: number
  resonate: boolean
  /** The dry (unfiltered) share of the Resonate blend, 0..1. */
  blend: number
  clipGuard: boolean
}

export type SoftwarePhaser = {
  enabled: boolean
  minFreq: number
  maxFreq: number
  rate: number
  depth: number
  feedback: number
}

export type SoftwareDspSettings = {
  sampleRate: number
  /** The Speed the app asked for. The render applies `alpha = 1 / rate` and duration x alpha. */
  rate: number
  volume: number
  filter: SoftwareFilter
  phaser: SoftwarePhaser
}

/**
 * The render's NEUTRAL baseline: every effect off, so the processed copy is the song byte for byte.
 * The card defaults (55 Hz low-pass, band 1-110, Resonate on, blend 0.5) live in `App.tsx` and are
 * passed in as settings; this is what a caller gets when nothing is asked for, and what the tests
 * measure the pass-through against.
 */
export const SOFTWARE_DSP_DEFAULTS = {
  sampleRate: 48000,
  rate: 1,
  volume: 1,
  filter: {
    mode: 'lowpass' as FilterMode,
    enabled: false,
    cutoffHz: 55,
    lowHz: FILTER_DEFAULTS.bandLowHz,
    highHz: FILTER_DEFAULTS.bandHighHz,
    q: FILTER_DEFAULTS.bandQ,
    resonate: FILTER_DEFAULTS.resonateEnabled,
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
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/**
 * Every number is checked at the door, exactly like `setupForElement` does for the graph:
 * `clamp(undefined)` and `clamp(NaN)` are NaN, and a NaN inside a biquad or a phaser feedback loop
 * becomes NaN in every sample it touches — which the element then plays as noise, forever.
 * A control the app cannot express degrades to the shipped default, never to silence.
 */
export function softwareDspSettings(input: {
  sampleRate: number
  rate?: number
  volume?: number
  filter?: Partial<SoftwareFilter>
  phaser?: Partial<SoftwarePhaser>
}): SoftwareDspSettings {
  const sampleRate = finiteNumber(input.sampleRate, SOFTWARE_DSP_DEFAULTS.sampleRate)
  const filter = input.filter ?? {}
  const phaser = input.phaser ?? {}

  const rate = clamp(finiteNumber(input.rate, 1), STRETCH_GEOMETRY.minRatio, STRETCH_GEOMETRY.maxRatio)
  const volume = clamp(finiteNumber(input.volume, 1), 0, 1)

  const mode: FilterMode = filter.mode === 'bandpass' ? 'bandpass' : 'lowpass'
  const edges = clampFilterEdges(
    finiteNumber(filter.lowHz, FILTER_DEFAULTS.bandLowHz),
    finiteNumber(filter.highHz, FILTER_DEFAULTS.bandHighHz),
    sampleRate,
  )

  const pMin = clamp(finiteNumber(phaser.minFreq, SOFTWARE_DSP_DEFAULTS.phaser.minFreq), 10, 24000)
  const pMax = clamp(finiteNumber(phaser.maxFreq, SOFTWARE_DSP_DEFAULTS.phaser.maxFreq), 10, 24000)

  return {
    sampleRate,
    rate,
    volume,
    filter: {
      mode,
      enabled: filter.enabled !== false,
      // The single-cutoff card sells 10 Hz - 10 kHz; a band edge gets the card's full range,
      // under Nyquist — the same numbers `getFilterConfig()` reports for the graph.
      cutoffHz: mode === 'bandpass'
        // In band mode the low-pass IS the high edge — `getFilterConfig()` reports it that way for
        // the graph, so the render reports and uses the same number.
        ? edges.highHz
        : clamp(finiteNumber(filter.cutoffHz, 55), 10, 10000),
      lowHz: edges.lowHz,
      highHz: edges.highHz,
      q: clamp(finiteNumber(filter.q, FILTER_DEFAULTS.bandQ), 0.01, 10),
      resonate: filter.resonate !== false,
      blend: clamp(finiteNumber(filter.blend, FILTER_DEFAULTS.resonateBlend), 0, 1),
      clipGuard: filter.clipGuard !== false,
    },
    phaser: {
      enabled: phaser.enabled === true,
      minFreq: pMin,
      maxFreq: Math.max(pMin + 1, pMax),
      rate: clamp(finiteNumber(phaser.rate, SOFTWARE_DSP_DEFAULTS.phaser.rate), 0, 10),
      depth: clamp(finiteNumber(phaser.depth, 1), 0, 1),
      feedback: clamp(finiteNumber(phaser.feedback, 0.7), 0, 0.99),
    },
  }
}

/**
 * Frames the processed copy carries for N source frames.
 *
 * The render stretches the source by `1 / rate`, so the file the element plays is LONGER when the
 * visitor asked for slow Speed — and the element runs it at 1x. Every consumer of the playhead
 * (labels, scrubber, lyrics, the OS position state, every end check) converts with
 * `mediaSecondsOfProcessed`.
 */
export function processedFrameCount(sourceFrames: number, rate: number): number {
  if (!Number.isFinite(sourceFrames) || sourceFrames <= 0) return 0
  const r = finiteNumber(rate, 1)
  if (r <= 0) return sourceFrames
  return Math.round(sourceFrames / clamp(r, STRETCH_GEOMETRY.minRatio, STRETCH_GEOMETRY.maxRatio))
}

/** A position in the processed file, in media seconds: `media = processed x rate`. */
export function mediaSecondsOfProcessed(processedSec: number, rate: number): number {
  if (!Number.isFinite(processedSec)) return 0
  return processedSec * clamp(finiteNumber(rate, 1), STRETCH_GEOMETRY.minRatio, STRETCH_GEOMETRY.maxRatio)
}

/** A media position (what the visitor seeks to), in the processed file's seconds. */
export function processedSecondsOfMedia(mediaSec: number, rate: number): number {
  if (!Number.isFinite(mediaSec)) return 0
  const r = clamp(finiteNumber(rate, 1), STRETCH_GEOMETRY.minRatio, STRETCH_GEOMETRY.maxRatio)
  return mediaSec / r
}

/**
 * A FIFO of pre-stretch samples.
 *
 * The shifter's whole-period jitter is chosen by a period estimate taken from the raw ring at the
 * moment each frame is written, so *when* a frame is written is part of the result. If the caller's
 * block size decided that, a 1-second chunk and a 2-second chunk would render the same song
 * differently — the chunk design needs the render to be chunk-size invariant, so the renderer keeps
 * its own queue and always feeds the shifter the same fixed quantum.
 */
class FloatFifo {
  private chunks: Float32Array[] = []
  private offset = 0
  length = 0

  append(values: Float32Array): void {
    if (values.length === 0) return
    this.chunks.push(values)
    this.length += values.length
  }

  /** Take exactly `count` samples, zero-padded when the queue runs short (the tail). */
  take(count: number, padWithSilence: boolean): Float32Array | null {
    if (this.length === 0 && !padWithSilence) return null
    const out = new Float32Array(count)
    let at = 0
    while (at < count && this.chunks.length > 0) {
      const head = this.chunks[0]
      const take = Math.min(count - at, head.length - this.offset)
      out.set(head.subarray(this.offset, this.offset + take), at)
      this.offset += take
      this.length -= take
      at += take
      if (this.offset >= head.length) {
        this.chunks.shift()
        this.offset = 0
      }
    }
    return out
  }
}

/** Growable float buffer: the render emits a variable number of samples per block. */
class GrowBuffer {
  private data = new Float32Array(1024)
  length = 0

  private ensure(extra: number): void {
    const want = this.length + extra
    if (want <= this.data.length) return
    let cap = this.data.length * 2
    while (cap < want) cap *= 2
    const next = new Float32Array(cap)
    next.set(this.data.subarray(0, this.length))
    this.data = next
  }

  write(value: number): void {
    this.ensure(1)
    this.data[this.length++] = value
  }

  append(values: Float32Array, from: number, to: number): void {
    const n = to - from
    if (n <= 0) return
    this.ensure(n)
    this.data.set(values.subarray(from, to), this.length)
    this.length += n
  }

  take(): Float32Array {
    const out = this.data.slice(0, this.length)
    this.length = 0
    return out
  }
}

/**
 * The stateful chain. Keep one per song: the biquads, the shifter's ring and the phaser's LFO all
 * carry state across blocks, which is what makes a chunk boundary inaudible. A mid-song parameter
 * change goes through `setSettings` and keeps that state — dropping the shifter's buffers to
 * "clean the geometry" is what made the app's Speed sweep drop out.
 */
export class SoftwareDspRenderer {
  private settings: SoftwareDspSettings
  private dry = 1
  private wet = 0
  private chain: Biquad[] = []
  private shifterL: WsolaPitchShifter | null = null
  private shifterR: WsolaPitchShifter | null = null
  private phaserL: Phaser | null = null
  private phaserR: Phaser | null = null
  private outL = new GrowBuffer()
  private outR = new GrowBuffer()
  private stretched = false
  private queueL = new FloatFifo()
  private queueR = new FloatFifo()
  /**
   * The latency the stretch emits at the head of the render, in samples — the read heads start
   * `latencyFrames` frames behind the mid writer, so those samples are silence. It is trimmed off
   * the first block so the processed file starts at the song, and callers who need to account for
   * it (the probe rows) read this value.
   */
  private trimLeading = 0
  leadingSilenceFrames = 0

  /** Source frames consumed and processed frames emitted, for the caller's position bookkeeping. */
  sourceFrames = 0
  processedFrames = 0

  constructor(settings: SoftwareDspSettings) {
    this.settings = softwareDspSettings({
      sampleRate: settings.sampleRate,
      rate: settings.rate,
      volume: settings.volume,
      filter: settings.filter,
      phaser: settings.phaser,
    })
    this.buildFilter()
    this.buildPhaser()
    this.buildStretch()
  }

  get current(): SoftwareDspSettings {
    return this.settings
  }

  setSettings(next: SoftwareDspSettings): void {
    const normalized = softwareDspSettings({
      sampleRate: next.sampleRate,
      rate: next.rate,
      volume: next.volume,
      filter: next.filter,
      phaser: next.phaser,
    })
    const rateChanged = Math.abs(normalized.rate - this.settings.rate) >= 0.001
    this.settings = normalized
    this.buildFilter()
    this.buildPhaser()
    if (rateChanged) this.buildStretch()
  }

  /** The dry/wet pair, computed exactly as `reconnectGraph()` computes it. */
  private buildFilter(): void {
    const f = this.settings.filter
    const blending = f.enabled && f.resonate
    const blend = blending ? clamp(f.blend, 0, 1) : 0
    const scale = f.clipGuard ? FILTER_DEFAULTS.crossfadeWetGuarded : FILTER_DEFAULTS.crossfadeWet

    this.dry = f.enabled ? blend : 1
    this.wet = f.enabled ? (1 - blend) * scale : 0

    if (!f.enabled) {
      this.chain = []
      return
    }
    const q = f.q
    if (f.mode === 'bandpass') {
      // The band is a high-pass (the low edge) feeding a low-pass (the high edge) IN SERIES.
      // The band is a high-pass (the low edge) feeding a low-pass (the high edge) IN SERIES, and
      // the low-pass takes the HIGH edge: `getFilterConfig()` reports `cutoffHz = highHz` in band
      // mode for exactly this reason. Feeding it the lowpass card's cutoff instead is a band whose
      // edges cross, i.e. silence.
      this.chain = [
        new Biquad(highPassCoefficients(f.lowHz, q, this.settings.sampleRate)),
        new Biquad(lowPassCoefficients(f.highHz, q, this.settings.sampleRate, filterTopHz(this.settings.sampleRate))),
      ]
    } else {
      this.chain = [new Biquad(lowPassCoefficients(f.cutoffHz, q, this.settings.sampleRate, 10000))]
    }
  }

  private buildPhaser(): void {
    const p = this.settings.phaser
    if (!p.enabled) {
      this.phaserL = null
      this.phaserR = null
      return
    }
    const make = (): Phaser => {
      const phaser = new Phaser(this.settings.sampleRate)
      phaser.setRange(p.minFreq, p.maxFreq)
      phaser.setRate(p.rate)
      phaser.setDepth(p.depth)
      phaser.setFeedback(p.feedback)
      return phaser
    }
    this.phaserL = make()
    this.phaserR = make()
  }

  private buildStretch(): void {
    const alpha = buildStretchRatio(this.settings.rate)
    this.stretched = Math.abs(alpha - 1) >= 0.001
    if (!this.stretched) {
      this.shifterL = null
      this.shifterR = null
      this.trimLeading = 0
      return
    }
    this.shifterL = new WsolaPitchShifter(this.settings.sampleRate, STRETCH_GEOMETRY)
    this.shifterR = new WsolaPitchShifter(this.settings.sampleRate, STRETCH_GEOMETRY)
    this.trimLeading = STRETCH_GEOMETRY.latencyFrames * STRETCH_GEOMETRY.synthHop
    this.leadingSilenceFrames = this.trimLeading
  }

  /** The filter stage, on the graph's shape: dry = the stereo song, wet = the filtered mono sum. */
  private filterBlock(left: Float32Array, right: Float32Array | null, intoL: Float32Array, intoR: Float32Array): void {
    const dry = this.dry
    const wet = this.wet
    const volume = this.settings.volume
    const chain = this.chain

    for (let i = 0; i < left.length; i++) {
      const l = Number.isFinite(left[i]) ? left[i] : 0
      const r = right && Number.isFinite(right[i]) ? right[i] : l
      let outL = dry * l
      let outR = dry * r
      if (wet !== 0) {
        let mono = (l + r) * 0.5
        for (let k = 0; k < chain.length; k++) mono = chain[k].process(mono)
        outL += wet * mono
        outR += wet * mono
      }
      intoL[i] = outL * volume
      intoR[i] = outR * volume
    }
  }

  private phaserSample(channel: Phaser | null, value: number): number {
    if (!channel) return value
    const y = channel.process(value)
    return Number.isFinite(y) ? y : 0
  }

  /**
   * Process one block of SOURCE samples (native rate, as the decoded buffer holds them) and return
   * the processed samples this block produced. The block is fed in quanta, like the worklet's
   * 128-sample quantum, so a big block cannot outrun the shifter's frame loop.
   */
  push(left: Float32Array, right: Float32Array | null): { left: Float32Array; right: Float32Array } {
    const n = left.length
    if (n === 0) {
      return { left: new Float32Array(0), right: new Float32Array(0) }
    }

    const stageL = new Float32Array(n)
    const stageR = new Float32Array(n)
    this.filterBlock(left, right, stageL, stageR)
    this.sourceFrames += n

    if (!this.stretched || !this.shifterL || !this.shifterR) {
      for (let i = 0; i < n; i++) {
        this.outL.write(this.phaserSample(this.phaserL, stageL[i]))
        this.outR.write(this.phaserSample(this.phaserR, stageR[i]))
      }
    } else {
      this.queueL.append(stageL)
      this.queueR.append(stageR)
      while (this.queueL.length >= STRETCH_QUANTUM) this.runQuantum()
    }

    return this.emit()
  }

  /** One shifter quantum: feed both channels, then hand over whatever stage A produced. */
  private runQuantum(left: Float32Array | null = null, right: Float32Array | null = null): void {
    if (!this.shifterL || !this.shifterR) return
    const alpha = buildStretchRatio(this.settings.rate)
    const inL = left ?? this.queueL.take(STRETCH_QUANTUM, false)
    const inR = right ?? this.queueR.take(STRETCH_QUANTUM, false)
    if (!inL || !inR) return

    this.shifterL.feed(alpha, inL)
    this.shifterR.feed(alpha, inR)

    const drain = new Float32Array(STRETCH_GEOMETRY.ring)
    const count = Math.min(this.shifterL.available, this.shifterR.available)
    const gotL = this.shifterL.drainStretch(drain, 0, count)
    for (let i = 0; i < gotL; i++) this.outL.write(this.phaserSample(this.phaserL, drain[i]))
    const gotR = this.shifterR.drainStretch(drain, 0, count)
    for (let i = 0; i < gotR; i++) this.outR.write(this.phaserSample(this.phaserR, drain[i]))
  }

  /** Hand over what has been produced, trimming the stretch's leading latency off the head. */
  private emit(): { left: Float32Array; right: Float32Array } {
    let l = this.outL.take()
    let r = this.outR.take()
    if (this.trimLeading > 0) {
      const drop = Math.min(this.trimLeading, l.length)
      l = l.subarray(drop)
      r = r.subarray(Math.min(this.trimLeading, r.length))
      this.trimLeading -= drop
    }
    this.processedFrames += l.length
    return { left: l, right: r }
  }

  /**
   * End of the song: push the shifter's last frames out. The tail crossfades against silence,
   * which is the seam the chunk design accepts — better than the last frames never arriving.
   */
  flush(): { left: Float32Array; right: Float32Array } {
    if (this.stretched && this.shifterL && this.shifterR) {
      // The queued tail is zero-padded to a full quantum: the flush's bytes depend only on the
      // song, never on where the caller's last chunk happened to end.
      while (this.queueL.length > 0) this.runQuantum()
      const silence = new Float32Array(STRETCH_QUANTUM)
      for (let round = 0; round < 2; round++) this.runQuantum(silence, silence)
    }

    return this.emit()
  }
}

/**
 * One-shot render of a decoded source: the whole song at once. Chunked playback uses
 * `SoftwareDspRenderer` directly; this is the shape the probes and tests measure.
 */
export function renderSourceDsp(
  left: Float32Array,
  right: Float32Array | null,
  settings: SoftwareDspSettings,
): { left: Float32Array; right: Float32Array } {
  const renderer = new SoftwareDspRenderer(settings)
  const block = renderer.push(left, right)
  const tail = renderer.flush()
  const out = new Float32Array(block.left.length + tail.left.length)
  out.set(block.left, 0)
  out.set(tail.left, block.left.length)
  const outR = new Float32Array(block.right.length + tail.right.length)
  outR.set(block.right, 0)
  outR.set(tail.right, block.right.length)
  return { left: out, right: outR }
}

/** A phaser stage, exposed for the probe rows that measure the software render on a device. */
export { AllPassDelay, Phaser }
