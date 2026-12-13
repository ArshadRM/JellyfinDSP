import { PITCH_STRETCH_WORKLET_CODE, buildStretchRatio, stretchLatencyMs } from './pitchStretch.ts'

/**
 * One filter stage, two shapes: `lowpass` is the single cutoff the app shipped with, `bandpass`
 * is a high-pass (the low edge) feeding a low-pass (the high edge).
 */
export type FilterMode = 'lowpass' | 'bandpass'

/**
 * The filter card's bounds and defaults, in ONE place: the App's slider bounds, the card's
 * Reset values and the engine's clamps all read these, so the card can never sell an edge the
 * graph would build badly. The low edge floor is 1 Hz, not 0: the RBJ biquad at f0 = 0 has
 * `alpha = 0`, so its denominator is `(1 - z^-1)^2` — a double pole ON the unit circle — with a
 * numerator of all zeros. A 0 Hz edge is not "a wide band", it is silence on a marginally
 * unstable pole.
 */
export const FILTER_DEFAULTS = {
  mode: 'lowpass' as FilterMode,
  bandLowHz: 1,
  bandHighHz: 110,
  bandQ: 0.8,
  bandLowMinHz: 1,
  bandMaxHz: 25000,
  resonateEnabled: true,
  /** Resonate is a MIX, so the pair stays normalized: 0.5 + 0.5 (0.41 guarded) = under unity. */
  resonateDry: 0.5,
  resonateWet: 0.5,
  resonateWetGuarded: 0.41,
  /** The crossfade (Resonate off) levels the app measured. */
  crossfadeWet: 1,
  crossfadeWetGuarded: 0.82,
}

/**
 * The band edges the graph can carry, given a context rate: 1 Hz to 25 kHz, never at/above
 * Nyquist, and the low edge stays under the high edge. Exported so the card displays exactly
 * what the engine will build — one definition of the clamp, like the lyric-density rule.
 */
export function clampFilterEdges(lowHz: number, highHz: number, sampleRate: number): { lowHz: number; highHz: number } {
  const top = Math.min(FILTER_DEFAULTS.bandMaxHz, sampleRate * 0.5 * 0.99)
  const high = Math.min(top, Math.max(10, Number.isFinite(highHz) ? highHz : FILTER_DEFAULTS.bandHighHz))
  const low = Math.min(top, Math.max(FILTER_DEFAULTS.bandLowMinHz, Number.isFinite(lowHz) ? lowHz : FILTER_DEFAULTS.bandLowHz))
  return { lowHz: Math.min(low, Math.max(FILTER_DEFAULTS.bandLowMinHz, high - 10)), highHz: high }
}

type EngineOptions = {
  lowPassFrequency: number
  lowPassQ: number
  lowPassEnabled: boolean
  lowPassClipGuardEnabled: boolean
  filterMode: FilterMode
  bandLowHz: number
  bandHighHz: number
  resonateEnabled: boolean
  masterVolume: number
  phaserEnabled: boolean
  phaserMinFreq: number
  phaserMaxFreq: number
  phaserRate: number
  phaserDepth: number
  phaserFeedback: number
  /** Run the WSOLA pitch stretch between the master gain and the phaser. */
  pitchStretchEnabled: boolean
  /** The element's playbackRate: the shifter applies 1 / this. */
  pitchStretchRate: number
  isTranscoded: boolean
  isIOS: boolean
}

const PHASER_WORKLET_CODE = `
class AllPassDelay {
  constructor() {
    this.a1 = 0;
    this.zm1 = 0;
  }
  setDelay(delay) {
    this.a1 = (1 - delay) / (1 + delay);
  }
  process(sample) {
    let y = sample * -this.a1 + this.zm1;
    this.zm1 = y * this.a1 + sample;
    return y;
  }
}

class Phaser {
  constructor(sampleRate) {
    this.fb = 0.70;
    this.lfoPhase = 0;
    this.depth = 1.00;
    this.zm1 = 0;
    this.lfoInc = 0;
    this.dmin = 0;
    this.dmax = 0;
    this.sampleRate = sampleRate;
    this.alps = Array.from({ length: 6 }, () => new AllPassDelay());
  }

  setRange(min, max) {
    const nyquist = this.sampleRate / 2;
    this.dmin = min / nyquist;
    this.dmax = Math.min(max, nyquist * 0.99) / nyquist;
  }

  setRate(rate) {
    this.lfoInc = 2 * Math.PI * (rate / this.sampleRate);
  }

  setFeedback(fb) {
    this.fb = fb;
  }

  setDepth(depth) {
    this.depth = depth;
  }

  process(sample) {
    let d = this.dmin + (this.dmax - this.dmin) * ((Math.sin(this.lfoPhase) + 1) / 2);

    this.lfoPhase += this.lfoInc;
    if (this.lfoPhase >= Math.PI * 2) {
      this.lfoPhase -= Math.PI * 2;
    }

    for (let i = 0; i < 6; i++) {
        this.alps[i].setDelay(d);
    }

    let y = sample + this.zm1 * this.fb;
    for (let i = 5; i >= 0; i--) {
        y = this.alps[i].process(y);
    }
    
    this.zm1 = y;
    return sample + y * this.depth;
  }
}

class PhaserWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.phaserL = new Phaser(sampleRate);
    this.phaserR = new Phaser(sampleRate);
  }

  static get parameterDescriptors() {
    return [
      { name: 'minFreq', defaultValue: 440, minValue: 10, maxValue: 24000 },
      { name: 'maxFreq', defaultValue: 1600, minValue: 10, maxValue: 24000 },
      { name: 'rate', defaultValue: 0.5, minValue: 0, maxValue: 10 },
      { name: 'depth', defaultValue: 1, minValue: 0, maxValue: 1 },
      { name: 'feedback', defaultValue: 0.7, minValue: 0, maxValue: 0.99 },
      { name: 'enabled', defaultValue: 0, minValue: 0, maxValue: 1 }
    ];
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];

    if (!input || input.length === 0) return true;

    const inL = input[0];
    const inR = input[1] || input[0];
    const outL = output[0];
    const outR = output[1];
    
    if (!outL) return true;

    const enabled = parameters.enabled.length > 1 ? parameters.enabled[0] : parameters.enabled[0];
    
    if (enabled < 0.5) {
      if (inL) outL.set(inL);
      if (outR && inR) outR.set(inR);
      return true;
    }

    const minFreq = parameters.minFreq.length > 1 ? parameters.minFreq[0] : parameters.minFreq[0];
    const maxFreq = parameters.maxFreq.length > 1 ? parameters.maxFreq[0] : parameters.maxFreq[0];
    const rate = parameters.rate.length > 1 ? parameters.rate[0] : parameters.rate[0];
    const depth = parameters.depth.length > 1 ? parameters.depth[0] : parameters.depth[0];
    const fb = parameters.feedback.length > 1 ? parameters.feedback[0] : parameters.feedback[0];

    this.phaserL.setRange(minFreq, maxFreq);
    this.phaserL.setRate(rate);
    this.phaserL.setDepth(depth);
    this.phaserL.setFeedback(fb);

    this.phaserR.setRange(minFreq, maxFreq);
    this.phaserR.setRate(rate);
    this.phaserR.setDepth(depth);
    this.phaserR.setFeedback(fb);

    const length = inL.length;
    for (let i = 0; i < length; i++) {
        outL[i] = this.phaserL.process(inL[i]);
        if (outR) {
            outR[i] = this.phaserR.process(inR ? inR[i] : inL[i]);
        }
    }

    return true;
  }
}

registerProcessor("phaser-worklet", PhaserWorklet);
`;

type GraphTopology = 'idle' | 'dsp' | 'dsp-no-phaser' | 'dsp-no-stretch' | 'bypass'

export class AudioEngine {
  private context: AudioContext | null = null
  // A detached element can come back. Keep its one source available without
  // keeping the element alive after its owner releases it.
  private readonly sources = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>()
  private sourceNode: MediaElementAudioSourceNode | null = null
  private splitterNode: ChannelSplitterNode | null = null
  private monoSumNode: GainNode | null = null
  private lowPassNode: IIRFilterNode | null = null
  /**
   * The band's LOW edge: a high-pass sitting in front of `lowPassNode`, which is then the high
   * edge. Low pass mode never builds it, so the shipped single-cutoff shape is untouched.
   */
  private bandLowEdgeNode: IIRFilterNode | null = null
  private monoToStereoNode: ChannelMergerNode | null = null
  /**
   * The dry branch. It sits BETWEEN the source and the master gain, so the
   * unfiltered copy of the song can be ramped to silence when the filter is on.
   * Wired straight from the source to the master gain it can never be silenced,
   * which is the defect the low-pass tests measure.
   */
  private dryGainNode: GainNode | null = null
  private lowPassMixNode: GainNode | null = null
  private masterGainNode: GainNode | null = null
  private phaserNode: AudioWorkletNode | null = null
  /**
   * The pitch-stretch stage, as a crossfade pair like the low-pass:
   * `masterGain -> stretchBypass -> stretchInput` (the unprocessed song) and
   * `masterGain -> stretchNode -> stretchWet -> stretchInput` (the stretched copy).
   * `stretchInput` is what feeds the phaser, so the whole stage can be walked over by
   * ramping the two gains, and a dead worklet can be dropped without touching the rest.
   */
  private stretchNode: AudioWorkletNode | null = null
  /**
   * The node currently feeding the graph entry points, when that is NOT the media element.
   * `adoptPlaybackSource` sets it; the element's own edges are down while it is set, so the
   * listener never hears the element and the decode summed together.
   */
  private playbackSourceNode: AudioNode | null = null
  /**
   * The media element's branch, silenced while an adopted source carries the song.
   *
   * The element's edges stay ALIVE and its gain is 0. A media element routed into Web Audio is
   * pulled by the audio renderer, and an element whose source node feeds nothing is not pulled:
   * measured in Chromium with the app's graph, dropping the edges left the element `paused: false`
   * with its media clock frozen at the adoption instant (0.00 s advanced in 2.00 s wall at 0.6x),
   * which freezes every consumer of the playhead — labels, scrubber, lyrics, OS position state,
   * the buffering pause and every end check. So the branch is muted, never unplugged.
   */
  private elementMuteNode: GainNode | null = null
  private stretchBypassNode: GainNode | null = null
  private stretchWetNode: GainNode | null = null
  private stretchInputNode: GainNode | null = null
  private stretchEnabled = false
  private stretchRate = 1
  private stretchWorkletReady: Promise<boolean> | null = null
  private analyserNode: AnalyserNode | null = null
  private connectedElement: HTMLAudioElement | null = null
  private graphTopology: GraphTopology = 'idle'
  private bypassEngaged = false
  private setupRequest = 0
  private lowPassEnabled = true
  private lowPassClipGuardEnabled = true
  private lowPassFrequency = 55
  private lowPassQ = 0.54
  private filterMode: FilterMode = FILTER_DEFAULTS.mode
  private bandLowHz = FILTER_DEFAULTS.bandLowHz
  private bandHighHz = FILTER_DEFAULTS.bandHighHz
  private resonateEnabled = FILTER_DEFAULTS.resonateEnabled
  private workletReady: Promise<boolean> | null = null
  private resumeIntent = false

  private clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value))
  }

  /**
   * A control that arrives as `undefined` (a caller written before the setting existed) or NaN
   * is not a number to clamp: `clamp(NaN, 1, 25000)` is NaN, and an `IIRFilterNode` built from
   * NaN coefficients THROWS in the browser, which the App reads as a playback failure on every
   * selection. So every number the filter stage consumes is checked at the door.
   */
  private finite(value: number, fallback: number): number {
    return Number.isFinite(value) ? value : fallback
  }

  /** A biquad the browser will accept: finite coefficients, or the pass-through. */
  private safeCoefficients(coeffs: { feedforward: number[]; feedback: number[] }): {
    feedforward: number[]
    feedback: number[]
  } {
    const ok = coeffs.feedforward.every(Number.isFinite) && coeffs.feedback.every(Number.isFinite)
    return ok ? coeffs : { feedforward: [1, 0, 0], feedback: [1, 0, 0] }
  }

  /**
   * The edges the graph is allowed to carry: 1 Hz to 25 kHz, and never at/above Nyquist (the
   * 25 kHz the card sells is past Nyquist on a 44.1 kHz context, where 22 kHz is the top the
   * biquad can express). The low edge always stays under the high edge: a band whose edges
   * cross is an empty band, i.e. silence.
   */
  private clampBandEdges(lowHz: number, highHz: number): { lowHz: number; highHz: number } {
    return clampFilterEdges(lowHz, highHz, this.context?.sampleRate ?? 48000)
  }

  private bandEdges(): { lowHz: number; highHz: number } {
    return this.clampBandEdges(this.bandLowHz, this.bandHighHz)
  }

  /** The Q both edges carry (the card's single Q knob). */
  private filterQ(): number {
    return this.clamp(this.finite(this.lowPassQ, FILTER_DEFAULTS.bandQ), 0.01, 10)
  }

  private buildHighPassCoefficients(frequency: number, qFactor: number): {
    feedforward: number[]
    feedback: number[]
  } {
    if (!this.context) {
      return {
        feedforward: [1, 0, 0],
        feedback: [1, 0, 0],
      }
    }

    const nyquist = (this.context?.sampleRate ?? 48000) / 2
    const top = Math.min(FILTER_DEFAULTS.bandMaxHz, nyquist * 0.99)
    const freq = this.clamp(this.finite(frequency, FILTER_DEFAULTS.bandLowHz), FILTER_DEFAULTS.bandLowMinHz, top)
    const q = this.clamp(this.finite(qFactor, FILTER_DEFAULTS.bandQ), 0.01, 10)

    const x = (freq * 2 * Math.PI) / this.context.sampleRate
    const sinX = Math.sin(x)
    const cosX = Math.cos(x)
    const alpha = sinX / (2 * q)
    const a0 = 1 + alpha

    const b0Raw = (1 + cosX) / 2
    const b1Raw = -(1 + cosX)
    const b2Raw = (1 + cosX) / 2
    const a1Raw = -2 * cosX
    const a2Raw = 1 - alpha

    return this.safeCoefficients({
      feedforward: [b0Raw / a0, b1Raw / a0, b2Raw / a0],
      // Same convention as the low-pass: Web Audio subtracts the feedback terms.
      feedback: [1, a1Raw / a0, a2Raw / a0],
    })
  }

  private buildLowPassCoefficients(
    frequency: number,
    qFactor: number,
    maxHz = 10000,
  ): {
    feedforward: number[]
    feedback: number[]
  } {
    if (!this.context) {
      return {
        feedforward: [1, 0, 0],
        feedback: [1, 0, 0],
      }
    }

    // The single-cutoff card sells 10 Hz - 10 kHz; a band pass asks for the card's full range,
    // which `rebuildFilterChain` passes as `maxHz`.
    const freq = this.clamp(this.finite(frequency, 55), 10, maxHz)
    const q = this.clamp(this.finite(qFactor, FILTER_DEFAULTS.bandQ), 0.01, 10)

    const x = (freq * 2 * Math.PI) / this.context.sampleRate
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

    return this.safeCoefficients({
      // Web Audio expects subtraction on feedback terms, so invert the script's +a1/+a2 terms.
      feedforward: [b0, b1, b2],
      feedback: [1, -a1, -a2],
    })
  }

  /**
   * AudioWorklet only exists in a secure context (https or localhost). Plain http
   * over a LAN address has no `audioWorklet` at all, and reading `.addModule` off
   * undefined throws before the graph is built, leaving playback silent and the
   * visualizers with no analyser.
   */
  private async loadWorklet(context: AudioContext): Promise<boolean> {
    try {
      const worklet = context.audioWorklet
      if (typeof worklet?.addModule !== 'function') {
        console.warn('AudioWorklet is unavailable (needs https or localhost); continuing without the phaser.')
        return false
      }

      const blob = new Blob([PHASER_WORKLET_CODE], { type: 'application/javascript' })
      const url = URL.createObjectURL(blob)
      try {
        await worklet.addModule(url)
        return true
      } finally {
        URL.revokeObjectURL(url)
      }
    } catch (error) {
      console.warn('Could not load the phaser worklet; continuing without it.', error)
      return false
    }
  }

  /**
   * The pitch stretch is its own module, registered independently of the phaser: losing it
   * must not cost the phaser, and losing the phaser must not cost the stretch. Same rule as
   * the phaser's loader — plain http has no `audioWorklet`, and reading `.addModule` off
   * undefined throws, so availability is checked, not assumed.
   */
  private async loadStretchWorklet(context: AudioContext): Promise<boolean> {
    try {
      const worklet = context.audioWorklet
      if (typeof worklet?.addModule !== 'function') {
        console.warn('AudioWorklet is unavailable (needs https or localhost); continuing without the pitch stretch.')
        return false
      }

      const blob = new Blob([PITCH_STRETCH_WORKLET_CODE], { type: 'application/javascript' })
      const url = URL.createObjectURL(blob)
      try {
        await worklet.addModule(url)
        return true
      } finally {
        URL.revokeObjectURL(url)
      }
    } catch (error) {
      console.warn('Could not load the pitch stretch worklet; continuing without it.', error)
      return false
    }
  }

  /**
   * The pitch-stretch stage. Returns the node everything downstream hangs off: with the
   * worklet in circuit that node is fed by the bypass/wet crossfade, and without it the
   * bypass is the only route, so the stage is a no-op rather than a silence.
   */
  private connectStretchStage(context: AudioContext, masterGain: GainNode, workletReady: boolean): GainNode {
    const input = context.createGain()
    input.gain.value = 1
    this.stretchInputNode = input

    const bypass = context.createGain()
    bypass.gain.value = 1
    this.stretchBypassNode = bypass
    masterGain.connect(bypass)
    bypass.connect(input)

    if (!workletReady) {
      return input
    }

    let node: AudioWorkletNode | null = null
    try {
      node = new AudioWorkletNode(context, 'pitch-stretch-worklet', {
        outputChannelCount: [2],
      })
    } catch (error) {
      node?.disconnect()
      console.warn('Could not create the pitch stretch node; continuing without it.', error)
      return input
    }

    const wet = context.createGain()
    wet.gain.value = 0
    this.stretchWetNode = wet
    this.stretchNode = node

    try {
      masterGain.connect(node)
      node.connect(wet)
      wet.connect(input)
    } catch (error) {
      node.disconnect()
      wet.disconnect()
      this.stretchNode = null
      this.stretchWetNode = null
      console.warn('Could not wire the pitch stretch into the graph; continuing without it.', error)
      return input
    }

    node.addEventListener('processorerror', () => {
      this.recoverFromStretchError(node!, masterGain, input)
    }, { once: true })

    return input
  }

  /**
   * A dead worklet is silent forever. With the stretch node feeding the phaser, that is not
   * "the stretch stopped" — it is a silent app with the transport and the OS reporting music.
   * Drop the node, unplug it from the master gain, and let the bypass carry the song.
   */
  private recoverFromStretchError(
    node: AudioWorkletNode,
    masterGain: GainNode,
    input: GainNode,
  ): void {
    if (this.stretchNode !== node) return
    this.stretchNode = null
    this.graphTopology = 'dsp-no-stretch'

    this.safeDisconnect(masterGain, node)
    try {
      node.disconnect()
    } catch (error) {
      console.warn('Could not disconnect the failed pitch stretch output.', error)
    }
    try {
      this.stretchWetNode?.disconnect()
    } catch {
      // Same: the wet copy's edge may already be down.
    }
    this.stretchWetNode = null

    // The bypass is the only route left, so it must be open before the wet gain is dropped.
    if (this.stretchBypassNode) {
      this.stretchBypassNode.gain.setTargetAtTime(1, this.context?.currentTime ?? 0, 0.04)
    }
    try {
      masterGain.connect(input)
    } catch (error) {
      console.warn('Could not restore the unprocessed route after a pitch stretch failure.', error)
    }
  }

  /**
   * @returns true when the phaser is in the route from `upstream` to the analyser, so the caller
   *   knows the chain owns the signal and the unprocessed edge may be dropped. A phaser that
   *   failed to wire must leave the existing route alone.
   */
  private connectPhaser(
    context: AudioContext,
    upstream: GainNode,
    analyser: AnalyserNode,
  ): boolean {
    let phaser: AudioWorkletNode | null = null
    try {
      phaser = new AudioWorkletNode(context, 'phaser-worklet', {
        outputChannelCount: [2],
      })
      phaser.connect(analyser)
      upstream.connect(phaser)
    } catch (error) {
      phaser?.disconnect()
      console.warn('Could not connect the phaser node; continuing without it.', error)
      return false
    }

    // Keep the upstream's own direct route until both phaser connections have succeeded. With
    // the pitch stretch upstream there IS no such edge — the stage output feeds the phaser only —
    // so this is a request, not a claim (see safeDisconnect).
    this.safeDisconnect(upstream, analyser)
    this.phaserNode = phaser
    phaser.addEventListener('processorerror', () => {
      this.recoverFromPhaserError(phaser, upstream, analyser)
    }, { once: true })
    return true
  }

  private recoverFromPhaserError(
    phaser: AudioWorkletNode,
    upstream: GainNode,
    analyser: AnalyserNode,
  ): void {
    // Ignore duplicate events and events queued before a teardown or replacement.
    if (this.phaserNode !== phaser) return
    this.phaserNode = null
    this.graphTopology = 'dsp-no-phaser'

    try {
      upstream.connect(analyser)
    } catch (error) {
      console.warn('Could not restore the direct analyser route after a phaser failure.', error)
    }
    this.safeDisconnect(upstream, phaser)
    try {
      phaser.disconnect()
    } catch (error) {
      console.warn('Could not disconnect the failed phaser output.', error)
    }
  }

  /**
   * `AudioNode.disconnect(destination)` THROWS when the edge is not there (Chromium: "the given
   * destination is not connected"), and every targeted disconnect in this graph is a "make sure
   * this edge is gone" request asked against a graph whose shape depends on which stages wired
   * successfully — the phaser's upstream is the stretch stage's output, and that node has a
   * direct analyser edge only when the phaser failed to wire. Asking for an edge the graph does
   * not have rejects `setupForElement`/`forceBypass`, which the App reads as a playback failure,
   * so the request is always defensive.
   */
  private safeDisconnect(from: AudioNode | null, to: AudioNode | null): void {
    if (!from || !to) {
      return
    }
    try {
      from.disconnect(to)
    } catch {
      // The edge was already down: the shape we are leaving has no such route.
    }
  }

  /**
   * The wet branch's filter, for both modes. Low pass: the one cutoff the app shipped with.
   * Band pass: the low edge (high-pass) feeding the high edge (low-pass) in series, so the wet
   * copy is the band and everything below AND above it is what the filter removes.
   *
   * The stale nodes are disconnected before the new ones are wired, and the mono sum feeds the
   * chain's head — leaving the superseded biquad connected to the merger is how a filter change
   * would keep singing.
   */
  private rebuildLowPassNode(): void {
    if (!this.context || !this.monoSumNode || !this.monoToStereoNode) {
      return
    }

    this.monoSumNode.disconnect()
    this.lowPassNode?.disconnect()
    this.bandLowEdgeNode?.disconnect()
    this.lowPassNode = null
    this.bandLowEdgeNode = null

    const q = this.filterQ()
    const nyquist = this.context.sampleRate / 2
    const maxHz = Math.min(FILTER_DEFAULTS.bandMaxHz, nyquist * 0.99)
    const bandpass = this.filterMode === 'bandpass'
    const edges = this.bandEdges()

    const cutoff = bandpass ? edges.highHz : this.lowPassFrequency
    const lowCoeffs = bandpass
      ? this.buildLowPassCoefficients(cutoff, q, maxHz)
      : this.buildLowPassCoefficients(cutoff, q)
    const lowPassNode = this.context.createIIRFilter(lowCoeffs.feedforward, lowCoeffs.feedback)
    this.lowPassNode = lowPassNode

    if (bandpass) {
      const highCoeffs = this.buildHighPassCoefficients(edges.lowHz, q)
      const highPassNode = this.context.createIIRFilter(highCoeffs.feedforward, highCoeffs.feedback)
      this.bandLowEdgeNode = highPassNode
      highPassNode.connect(lowPassNode)
      this.monoSumNode.connect(highPassNode)
    } else {
      this.monoSumNode.connect(lowPassNode)
    }

    lowPassNode.connect(this.monoToStereoNode, 0, 0)
    lowPassNode.connect(this.monoToStereoNode, 0, 1)
  }

  /**
   * Dry/wet CROSSFADE. The two gains move against each other at one automation
   * time and rate, so their sum stays near unity: enabling the filter hands the
   * song to the filtered copy instead of adding it on top of the unfiltered one.
   *
   * The old shape left `source -> masterGain` at unity forever, so white noise
   * measured the same >2 kHz share with the filter off and at 55 Hz (0.914 in
   * Chromium, 0.910 on iPhone Safari) — the filter was audible but had nothing to
   * remove, and the summed level reached 1.82 (2.64 peak on coherent bass, whose
   * L+R the mono sum doubles).
   *
   * RESONATE is the third state of the same pair: the filtered copy MIXED ON TOP of the song
   * instead of replacing it. A mix is two gains that must be normalized together — 1 + 1 is the
   * 1.82 level / 2.64 peak above — so Resonate is dry 0.5 / wet 0.5 (wet 0.41 with the clip
   * guard): 0.91 coherent guarded, 1.0 unguarded, and the unfiltered share is the card's setting
   * rather than the old always-unity dry branch.
   */
  private reconnectGraph(): void {
    const time = this.context?.currentTime ?? 0

    const filtering = this.lowPassEnabled && !this.bypassEngaged
    const blending = filtering && this.resonateEnabled

    if (this.dryGainNode) {
      const dry = filtering ? (blending ? FILTER_DEFAULTS.resonateDry : 0) : 1
      this.dryGainNode.gain.setTargetAtTime(dry, time, 0.04)
    }

    if (!this.lowPassMixNode) {
      return
    }

    const wet = filtering
      ? this.resonateEnabled
        ? (this.lowPassClipGuardEnabled ? FILTER_DEFAULTS.resonateWetGuarded : FILTER_DEFAULTS.resonateWet)
        : (this.lowPassClipGuardEnabled ? FILTER_DEFAULTS.crossfadeWetGuarded : FILTER_DEFAULTS.crossfadeWet)
      : 0
    this.lowPassMixNode.gain.setTargetAtTime(wet, time, 0.04)

    // The same crossfade shape as the filter pair: the processed copy replaces the song, it is
    // never summed on top of it. A stretch node that failed to wire leaves `stretchNode` null,
    // which pins the bypass open — the feature degrades to a no-op, never to silence.
    const stretched = this.stretchEnabled && !this.bypassEngaged && this.stretchNode !== null
    if (this.stretchBypassNode) {
      this.stretchBypassNode.gain.setTargetAtTime(stretched ? 0 : 1, time, 0.04)
    }
    if (this.stretchWetNode) {
      this.stretchWetNode.gain.setTargetAtTime(stretched ? 1 : 0, time, 0.04)
    }
  }

  async setupForElement(audioElement: HTMLAudioElement, options: EngineOptions): Promise<void> {
    const request = ++this.setupRequest
    const context = this.context ??= new AudioContext()

    // Waveform mode can reach setup before the visualizer calls ensureContext().
    this.attachStateWatch()

    let workletReady = false
    let stretchReady = false
    if (!this.bypassEngaged) {
      // Concurrent selections share one registration for this context. Each module is
      // registered on its own: losing the stretch must not cost the phaser, and vice versa.
      this.workletReady ??= this.loadWorklet(context)
      this.stretchWorkletReady ??= this.loadStretchWorklet(context)
      const [phaser, stretch] = await Promise.all([this.workletReady, this.stretchWorkletReady])
      workletReady = phaser
      stretchReady = stretch
      if (request !== this.setupRequest) {
        return
      }
    }

    // A selection owns the element route: a decode adopted for the previous song must not
    // keep singing under this one.
    this.releasePlaybackSource()

    if (this.connectedElement !== audioElement) {
      this.disconnect()

      let source = this.sources.get(audioElement)
      if (!source) {
        source = context.createMediaElementSource(audioElement)
        this.sources.set(audioElement, source)
      }
      this.sourceNode = source

      const masterGain = context.createGain()
      masterGain.gain.value = options.masterVolume
      this.masterGainNode = masterGain

      const analyser = context.createAnalyser()
      analyser.fftSize = 2048
      analyser.smoothingTimeConstant = 0.76
      this.analyserNode = analyser

      // The dry branch is a gain, never a bare edge: `reconnectGraph` has to be able
      // to silence it, and a direct source -> masterGain edge cannot be ramped.
      const dryGain = context.createGain()
      dryGain.gain.value = 1
      this.dryGainNode = dryGain

      source.connect(dryGain)
      dryGain.connect(masterGain)
      masterGain.connect(analyser)
      analyser.connect(context.destination)
      this.connectedElement = audioElement
      this.graphTopology = 'bypass'
    }

    if (!this.bypassEngaged && this.graphTopology === 'bypass') {
      this.connectDspGraph(context, workletReady, stretchReady)
    }

    this.stretchEnabled = options.pitchStretchEnabled
    this.stretchRate = options.pitchStretchRate
    this.lowPassFrequency = this.finite(options.lowPassFrequency, 55)
    this.lowPassQ = this.finite(options.lowPassQ, FILTER_DEFAULTS.bandQ)
    this.lowPassEnabled = options.lowPassEnabled !== false
    this.lowPassClipGuardEnabled = options.lowPassClipGuardEnabled !== false
    this.filterMode = options.filterMode === 'bandpass' ? 'bandpass' : 'lowpass'
    this.bandLowHz = this.finite(options.bandLowHz, FILTER_DEFAULTS.bandLowHz)
    this.bandHighHz = this.finite(options.bandHighHz, FILTER_DEFAULTS.bandHighHz)
    this.resonateEnabled = options.resonateEnabled === true || options.resonateEnabled === undefined
    this.rebuildLowPassNode()
    this.setMasterVolume(options.masterVolume)
    this.setPhaserParams(options)
    this.setPhaserEnabled(options.phaserEnabled)
    this.writeStretchParams()
    this.reconnectGraph()
  }

  private connectDspGraph(context: AudioContext, workletReady: boolean, stretchReady: boolean): void {
    const source = this.sourceNode
    const masterGain = this.masterGainNode
    const analyser = this.analyserNode
    if (!source || !masterGain || !analyser) {
      return
    }

    this.splitterNode = context.createChannelSplitter(2)
    this.monoSumNode = context.createGain()
    // L+R summing halves a full-scale signal: identical (coherent) channels add, so
    // a unity sum feeds the filter at 2x. 0.5 keeps the wet copy at unity, which is
    // what keeps 0 dBFS bass below the ceiling once the dry branch is silenced.
    this.monoSumNode.gain.value = 0.5
    this.monoToStereoNode = context.createChannelMerger(2)
    this.lowPassMixNode = context.createGain()

    source.connect(this.splitterNode)
    this.splitterNode.connect(this.monoSumNode, 0, 0)
    this.splitterNode.connect(this.monoSumNode, 1, 0)
    this.monoToStereoNode.connect(this.lowPassMixNode)
    this.lowPassMixNode.connect(masterGain)

    // The stretch rides between the master gain and the phaser, so the phaser's upstream node is
    // the stage's output node — and its own processorerror recovery reconnects THAT node to the
    // analyser, which is the unprocessed song with the wet copy ramped down.
    const prePhaser = this.connectStretchStage(context, masterGain, stretchReady)

    let routed = false
    if (workletReady) {
      routed = this.connectPhaser(context, prePhaser, analyser)
    } else {
      // No phaser: the stage's output feeds the analyser directly, so the stage is still the
      // single route and the same authority rule below applies.
      try {
        prePhaser.connect(analyser)
        routed = true
      } catch (error) {
        console.warn('Could not feed the analyser from the pitch stretch stage.', error)
      }
    }

    // The bypass wiring opens with `masterGain -> analyser`. Now that the signal is routed
    // through the stage, that edge must go: left in place it feeds the analyser (and the
    // speakers) an unprocessed copy in parallel with the processed one, which is the low-pass
    // defect in a new place — a DSP stage summed on top of the song instead of replacing it.
    // Only drop it once a stage route to the analyser actually exists, so a stage that failed
    // to wire cannot take the song down with it.
    if (routed) {
      this.safeDisconnect(masterGain, analyser)
    }
    this.graphTopology = 'dsp'
  }

  getGraphTopology(): GraphTopology {
    return this.graphTopology
  }

  forceBypass(reason: string): void {
    if (this.bypassEngaged) {
      return
    }

    this.bypassEngaged = true
    console.warn('Audio DSP bypass engaged.', reason)

    const splitter = this.splitterNode
    if (!splitter || !this.sourceNode || !this.masterGainNode || !this.analyserNode) {
      return
    }

    // Preserve the master gain automation and the analyser feeding the visualizer. Every edge
    // below may already be down — which stages wired decides the shape — so each request is
    // defensive and the audible route is the thing that must succeed.
    this.safeDisconnect(this.sourceNode, splitter)
    if (this.phaserNode || this.stretchNode || this.stretchInputNode) {
      this.safeDisconnect(this.masterGainNode, this.phaserNode)
      if (this.stretchInputNode) {
        // The stage's output node is what feeds the phaser; the bypass route has to skip
        // the whole stage, not just the worklet inside it.
        this.safeDisconnect(this.masterGainNode, this.stretchInputNode)
        this.safeDisconnect(this.stretchInputNode, this.analyserNode)
      }
      this.masterGainNode.connect(this.analyserNode)
    }
    this.disconnectDspNodes()
    this.graphTopology = 'bypass'
    // The bypass is the dry branch at full level: with the wet copy torn down, the
    // dry gain has to come back up or the bypass plays silence.
    this.reconnectGraph()
  }

  clearBypass(): void {
    // The next setup can restore DSP while reusing the same media source.
    this.bypassEngaged = false
  }

  isBypassEngaged(): boolean {
    return this.bypassEngaged
  }

  setLowPassEnabled(enabled: boolean): void {
    this.lowPassEnabled = enabled
    this.reconnectGraph()
  }

  setLowPassClipGuard(enabled: boolean): void {
    this.lowPassClipGuardEnabled = enabled
    this.reconnectGraph()
  }

  /**
   * Resonate: mix the filtered copy ON TOP of the song instead of handing the song to it.
   * Level-only change — the pair is normalized (0.5/0.5, 0.41 guarded), so this never re-opens
   * the dry-branch-at-unity defect the filter fix closed.
   */
  setResonateEnabled(enabled: boolean): void {
    this.resonateEnabled = enabled
    this.reconnectGraph()
  }

  setFilterMode(mode: FilterMode): void {
    if (this.filterMode === mode) {
      return
    }
    this.filterMode = mode
    this.rebuildLowPassNode()
    this.reconnectGraph()
  }

  setBandLowHz(value: number): void {
    if (!Number.isFinite(value)) {
      return
    }
    this.bandLowHz = value
    this.rebuildLowPassNode()
    this.reconnectGraph()
  }

  setBandHighHz(value: number): void {
    if (!Number.isFinite(value)) {
      return
    }
    this.bandHighHz = value
    this.rebuildLowPassNode()
    this.reconnectGraph()
  }

  /**
   * What the filter stage is ACTUALLY carrying, after every clamp — the card and the probes read
   * this so a number on screen is the number in the graph, never the number that was typed.
   */
  getFilterConfig(): {
    mode: FilterMode
    enabled: boolean
    cutoffHz: number
    lowHz: number
    highHz: number
    q: number
    resonate: boolean
    clipGuard: boolean
  } {
    const edges = this.bandEdges()
    return {
      mode: this.filterMode,
      enabled: this.lowPassEnabled,
      cutoffHz: this.filterMode === 'bandpass' ? edges.highHz : this.clamp(this.lowPassFrequency, 10, 10000),
      lowHz: edges.lowHz,
      highHz: edges.highHz,
      q: this.filterQ(),
      resonate: this.resonateEnabled,
      clipGuard: this.lowPassClipGuardEnabled,
    }
  }

  setMasterVolume(value: number): void {
    if (!this.context || !this.masterGainNode) {
      return
    }

    this.masterGainNode.gain.setTargetAtTime(value, this.context.currentTime, 0.04)
  }

  setPhaserEnabled(enabled: boolean): void {
    if (!this.context || !this.phaserNode) return
    const param = this.phaserNode.parameters.get('enabled')
    if (param) param.setTargetAtTime(enabled ? 1 : 0, this.context.currentTime, 0.04)
  }

  setPhaserDepth(depth: number): void {
    if (!this.context || !this.phaserNode) return
    this.phaserNode.parameters.get('depth')?.setTargetAtTime(depth, this.context.currentTime, 0.04)
  }

  setPhaserParams(params: {
    phaserMinFreq: number
    phaserMaxFreq: number
    phaserRate: number
    phaserDepth: number
    phaserFeedback: number
  }): void {
    if (!this.context || !this.phaserNode) return
    const t = this.context.currentTime
    this.phaserNode.parameters.get('minFreq')?.setTargetAtTime(params.phaserMinFreq, t, 0.04)
    this.phaserNode.parameters.get('maxFreq')?.setTargetAtTime(params.phaserMaxFreq, t, 0.04)
    this.phaserNode.parameters.get('rate')?.setTargetAtTime(params.phaserRate, t, 0.04)
    this.phaserNode.parameters.get('depth')?.setTargetAtTime(params.phaserDepth, t, 0.04)
    this.phaserNode.parameters.get('feedback')?.setTargetAtTime(params.phaserFeedback, t, 0.04)
  }

  /**
   * @param enabled route the song through the WSOLA pitch stretch
   */
  setPitchStretchEnabled(enabled: boolean): void {
    this.stretchEnabled = enabled
    this.writeStretchParams()
    this.reconnectGraph()
  }

  /**
   * @param rate the element's playbackRate. The shifter applies 1 / rate, so the pair
   *   (element resample at `rate`, shifter at `1 / rate`) is rate-neutral: the pitch lands
   *   back on the song's pitch and the duration is untouched.
   */
  setPitchStretchRate(rate: number): void {
    this.stretchRate = rate
    this.writeStretchParams()
  }

  getPitchStretchRate(): number {
    return this.stretchRate
  }

  /** The App needs to know the feature is IN CIRCUIT, not just switched on. */
  hasPitchStretchNode(): boolean {
    return this.stretchNode !== null
  }

  /** Nominal pipeline latency in ms, 0 when the stage is not in the graph. */
  getPitchStretchLatencyMs(): number {
    if (!this.stretchNode || !this.context) {
      return 0
    }
    return stretchLatencyMs(this.context.sampleRate)
  }

  private writeStretchParams(): void {
    if (!this.context || !this.stretchNode) {
      return
    }
    const time = this.context.currentTime
    this.stretchNode.parameters.get('enabled')?.setTargetAtTime(this.stretchEnabled ? 1 : 0, time, 0.04)
    this.stretchNode.parameters.get('pitchRatio')?.setTargetAtTime(buildStretchRatio(this.stretchRate), time, 0.04)
  }

  getWaveformData(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyserNode) {
      return false
    }

    this.analyserNode.getByteTimeDomainData(target)
    return true
  }

  /**
   * The 32-bit time tap: `AnalyserNode.getFloatTimeDomainData`, which has no quantization step.
   *
   * The byte tap (`getWaveformData`) is the visualizer's window — it wants 0..255 — and it is
   * fine for drawing. It is NOT a fine instrument for deciding whether audio is flowing:
   * `getByteTimeDomainData` rounds to 1/127, so any signal under 0.5/127 = 0.00394 reports
   * every byte as exactly 128. Measured in Chromium with the app's own defaults at 0.5x (a
   * 55 Hz low-pass plus the clip guard): 17 of 17 windows read exact 128s, context
   * `running`, peak 0.0000 on the float tap of a running graph? No — the float tap of that
   * graph is non-zero (the same fixture at 1x measures peak 0.0313), and the byte tap's "all
   * 128" is the LSB, not the song. So: bytes for pixels, floats for every judgement about
   * whether audio is flowing.
   */
  getFloatWaveformData(target: Float32Array<ArrayBuffer>): boolean {
    if (!this.analyserNode) {
      return false
    }

    this.analyserNode.getFloatTimeDomainData(target)
    return true
  }

  /** The spectrum in dB (Float32Array of `frequencyBinCount`), the 8-bit floor removed. */
  getFloatFrequencyData(target: Float32Array<ArrayBuffer>): boolean {
    if (!this.analyserNode) {
      return false
    }

    this.analyserNode.getFloatFrequencyData(target)
    return true
  }

  /**
   * Evidence that the context itself is not running: WebKit suspends it on background/lock and
   * leaves it `interrupted` after a phone call, and Gecko's `resume()` can never settle. Both
   * make the whole Web Audio chain output silence while the element plays, which is what the
   * app's bypass escape hatch is for.
   *
   * This is deliberately NOT "the analyser is quiet": a heavily filtered quiet song is a
   * running graph, and bypassing it throws the low-pass, the phaser and the stretch away while
   * answering nothing about the listener's silence. `closed` is not reported here — that context
   * is gone and no bypass route through it can be built.
   */
  isContextParked(): boolean {
    return this.needsResume()
  }

  getFrequencyData(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyserNode) {
      return false
    }

    this.analyserNode.getByteFrequencyData(target)
    return true
  }

  getAnalyserNode(): AnalyserNode | null {
    return this.analyserNode
  }

  getAudioContext(): AudioContext | null {
    return this.context
  }

  /**
   * Mobile browsers suspend an AudioContext when the page moves to the background
   * or the screen locks. While a song is supposed to be playing we resume it right
   * away, which is what keeps audio running with the tab hidden.
   *
   * `interrupted` is the state WebKit leaves the context in after a phone call, Siri,
   * an alarm or an audio-focus loss. It is NOT `suspended`, so watching only
   * `suspended` is exactly why audio stays silent after the interruption ends even
   * though the element is still "playing". `closed` is terminal for this context and
   * can never be resumed.
   */
  private needsResume(): boolean {
    const state = this.context?.state as string | undefined
    return state === 'suspended' || state === 'interrupted'
  }

  private attachStateWatch(): void {
    if (!this.context) {
      return
    }

    this.context.onstatechange = () => {
      if (this.resumeIntent && this.needsResume()) {
        void this.context?.resume().catch(() => {})
      }
    }
  }

  setResumeIntent(active: boolean): void {
    this.resumeIntent = active
    if (active) {
      void this.resume()
    }
  }

  /**
   * Creates the context without a media element so the visualizers can render
   * before the first track is selected. `setupForElement` reuses this context,
   * which matters because a MediaElementAudioSourceNode can only be created once
   * per element per context.
   */
  ensureContext(): AudioContext | null {
    if (!this.context) {
      try {
        this.context = new AudioContext()
      } catch (error) {
        console.warn('Could not create an AudioContext for the visualizer.', error)
        return null
      }
    }

    this.attachStateWatch()
    return this.context
  }

  async resume(): Promise<void> {
    if (!this.context) {
      return
    }

    if (this.needsResume()) {
      try {
        await this.context.resume()
      } catch (error) {
        // The autoplay policy can refuse the resume. Playback paths report that
        // themselves, so it must not escape as an unhandled rejection.
        console.warn('AudioContext resume was blocked.', error)
      }
    }
  }

  setLowPassFrequency(value: number): void {
    if (!this.context) {
      return
    }

    this.lowPassFrequency = value
    this.rebuildLowPassNode()
    this.reconnectGraph()
  }

  setLowPassQ(value: number): void {
    if (!this.context) {
      return
    }

    this.lowPassQ = value
    this.rebuildLowPassNode()
    this.reconnectGraph()
  }

  private disconnectDspNodes(): void {
    this.splitterNode?.disconnect()
    this.monoSumNode?.disconnect()
    this.lowPassNode?.disconnect()
    this.bandLowEdgeNode?.disconnect()
    this.monoToStereoNode?.disconnect()
    this.lowPassMixNode?.disconnect()
    this.phaserNode?.disconnect()
    this.stretchNode?.disconnect()
    this.stretchBypassNode?.disconnect()
    this.stretchWetNode?.disconnect()
    this.stretchInputNode?.disconnect()
    this.splitterNode = null
    this.monoSumNode = null
    this.lowPassNode = null
    this.bandLowEdgeNode = null
    this.monoToStereoNode = null
    this.lowPassMixNode = null
    this.phaserNode = null
    this.stretchNode = null
    this.stretchBypassNode = null
    this.stretchWetNode = null
    this.stretchInputNode = null
  }

  /**
   * Feed the DSP chain from an arbitrary source node — the app's decoded
   * `AudioBufferSourceNode` — with the media element's route taken out of circuit.
   *
   * The reason this exists is iOS at Speed < 1. There, the element's pitch-preserving
   * stretch is granular, and the granulation is in the samples the graph receives: the
   * device run on a 220 Hz tone at 0.7/0.6/0.5x reads median slope **0** with 8,829 /
   * 16,753 / 8,592 slope spikes per second, zero-crossing period 4.55 ms collapsing to
   * 2.81 / 1.29 / 0.60 ms with jitter up to 3.11, and 6-14 of 45 frames silent. WSOLA
   * needs a periodic input, so the app's shifter locks onto the grain instead of the song
   * (same device, worklet rows: AM depth 0.20-0.81, jitter 0.27-0.52, pitch 399-537 Hz
   * where 220 is the target). An `AudioBufferSourceNode` at `playbackRate = r` is the
   * input that path needs: a plain linear resample, wave-continuous, pitch following the
   * rate, no engine-specific stretch involved.
   *
   * The two graph entry points (the dry branch gain and the channel splitter) move
   * together, so the adopted source gets the same dry/wet filter crossfade, the same
   * stretch stage, the same phaser and the same analyser as the element — the low-pass
   * authority rule and the mono-sum ceiling are not re-derived here, they are inherited.
   */
  adoptPlaybackSource(node: AudioNode): boolean {
    const dry = this.dryGainNode
    if (!dry) {
      // No graph yet: there is nothing to feed.
      return false
    }
    if (this.playbackSourceNode === node) {
      return true
    }

    const splitter = this.splitterNode
    const element = this.sourceNode
    const superseded = this.playbackSourceNode

    // Drop every previous entry edge BEFORE connecting the new source: an entry point fed
    // by two sources sums them, which is two songs at once.
    for (const stale of [superseded, element]) {
      if (!stale) {
        continue
      }
      this.safeDisconnect(stale as AudioNode, dry)
      if (splitter) {
        this.safeDisconnect(stale as AudioNode, splitter)
      }
    }

    // The element keeps a branch to both entry points through a zeroed gain: its audio keeps
    // being pulled (so its media clock keeps advancing — that clock IS the app's playhead) and
    // it contributes exactly 0.0 to the destination (so it can never sum with the decode).
    this.muteElementBranch(dry, splitter)

    try {
      node.connect(dry)
      if (splitter) {
        node.connect(splitter)
      }
    } catch (error) {
      console.warn('The decoded source could not join the audio graph.', error)
      // A failed adoption must not leave the graph silent: hand the route back to the element.
      if (element) {
        element.connect(dry)
        if (splitter) {
          element.connect(splitter)
        }
      }
      this.playbackSourceNode = null
      return false
    }

    this.playbackSourceNode = node
    return true
  }

  /**
   * Build (or reuse) the element's silent branch: `element -> mute(0) -> {dry, splitter}`.
   * Returns false when the edges could not be made, in which case the element is simply out of
   * circuit — silent, and with a frozen clock — which the caller reports by keeping the source
   * it adopted as the only thing the listener hears.
   */
  private muteElementBranch(dry: GainNode, splitter: AudioNode | null): boolean {
    const element = this.sourceNode
    if (!element) {
      return false
    }

    let gain = this.elementMuteNode
    if (!gain) {
      const context = this.context
      if (!context) {
        return false
      }
      gain = context.createGain()
      this.elementMuteNode = gain
    }
    gain.gain.value = 0

    try {
      element.connect(gain)
      gain.connect(dry)
      if (splitter) {
        gain.connect(splitter)
      }
    } catch (error) {
      console.warn('The media element branch could not be silenced; it stays out of circuit.', error)
      gain.disconnect()
      this.elementMuteNode = null
      return false
    }
    return true
  }

  /** Hand the graph back to the media element. False when no adoption is in force. */
  releasePlaybackSource(): boolean {
    const node = this.playbackSourceNode
    if (!node) {
      return false
    }

    const dry = this.dryGainNode
    const splitter = this.splitterNode
    this.safeDisconnect(node as AudioNode, dry)
    if (splitter) {
      this.safeDisconnect(node as AudioNode, splitter)
    }
    this.playbackSourceNode = null

    // The silent branch goes down with the adoption it belongs to: leaving it in place would
    // stack a second silent copy of the element's output on the next adoption.
    const mute = this.elementMuteNode
    if (mute) {
      this.safeDisconnect(mute, dry)
      if (splitter) {
        this.safeDisconnect(mute, splitter)
      }
      this.sourceNode?.disconnect(mute as unknown as AudioNode)
      mute.disconnect()
      this.elementMuteNode = null
    }

    const element = this.sourceNode
    if (element && dry) {
      element.connect(dry)
      if (splitter) {
        element.connect(splitter)
      }
    }
    return true
  }

  /** What is feeding the DSP right now. The app prints this; the probes gate on it. */
  getPlaybackSourceKind(): 'element' | 'buffer' | null {
    if (this.playbackSourceNode) {
      return 'buffer'
    }
    return this.sourceNode ? 'element' : null
  }

  disconnect(): void {
    // A setup waiting on worklet registration must not reattach after cleanup.
    // An adopted external source loses its feed with this graph, so forget it here too.
    this.playbackSourceNode = null
    this.elementMuteNode?.disconnect()
    this.elementMuteNode = null
    this.setupRequest++
    this.sourceNode?.disconnect()
    this.dryGainNode?.disconnect()
    this.masterGainNode?.disconnect()
    this.analyserNode?.disconnect()
    this.disconnectDspNodes()
    this.sourceNode = null
    this.dryGainNode = null
    this.masterGainNode = null
    this.analyserNode = null
    this.connectedElement = null
    this.graphTopology = 'idle'
  }
}
