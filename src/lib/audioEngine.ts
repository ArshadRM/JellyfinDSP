type EngineOptions = {
  lowPassFrequency: number
  lowPassQ: number
  lowPassEnabled: boolean
  lowPassClipGuardEnabled: boolean
  masterVolume: number
  phaserEnabled: boolean
  phaserMinFreq: number
  phaserMaxFreq: number
  phaserRate: number
  phaserDepth: number
  phaserFeedback: number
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

type GraphTopology = 'idle' | 'dsp' | 'dsp-no-phaser' | 'bypass'

export class AudioEngine {
  private context: AudioContext | null = null
  // A detached element can come back. Keep its one source available without
  // keeping the element alive after its owner releases it.
  private readonly sources = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>()
  private sourceNode: MediaElementAudioSourceNode | null = null
  private splitterNode: ChannelSplitterNode | null = null
  private monoSumNode: GainNode | null = null
  private lowPassNode: IIRFilterNode | null = null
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
  private analyserNode: AnalyserNode | null = null
  private connectedElement: HTMLAudioElement | null = null
  private graphTopology: GraphTopology = 'idle'
  private bypassEngaged = false
  private setupRequest = 0
  private lowPassEnabled = true
  private lowPassClipGuardEnabled = true
  private lowPassFrequency = 55
  private lowPassQ = 0.54
  private workletReady: Promise<boolean> | null = null
  private resumeIntent = false

  private clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value))
  }

  private buildLowPassCoefficients(frequency: number, qFactor: number): {
    feedforward: number[]
    feedback: number[]
  } {
    if (!this.context) {
      return {
        feedforward: [1, 0, 0],
        feedback: [1, 0, 0],
      }
    }

    const freq = this.clamp(frequency, 10, 10000)
    const q = this.clamp(qFactor, 0.01, 10)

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

    return {
      // Web Audio expects subtraction on feedback terms, so invert the script's +a1/+a2 terms.
      feedforward: [b0, b1, b2],
      feedback: [1, -a1, -a2],
    }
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

  private connectPhaser(
    context: AudioContext,
    masterGain: GainNode,
    analyser: AnalyserNode,
  ): void {
    let phaser: AudioWorkletNode | null = null
    try {
      phaser = new AudioWorkletNode(context, 'phaser-worklet', {
        outputChannelCount: [2],
      })
      phaser.connect(analyser)
      masterGain.connect(phaser)
    } catch (error) {
      phaser?.disconnect()
      console.warn('Could not connect the phaser node; continuing without it.', error)
      return
    }

    // Keep the direct route until both phaser connections have succeeded.
    masterGain.disconnect(analyser)
    this.phaserNode = phaser
    phaser.addEventListener('processorerror', () => {
      this.recoverFromPhaserError(phaser, masterGain, analyser)
    }, { once: true })
  }

  private recoverFromPhaserError(
    phaser: AudioWorkletNode,
    masterGain: GainNode,
    analyser: AnalyserNode,
  ): void {
    // Ignore duplicate events and events queued before a teardown or replacement.
    if (this.phaserNode !== phaser) return
    this.phaserNode = null
    this.graphTopology = 'dsp-no-phaser'

    try {
      masterGain.connect(analyser)
    } catch (error) {
      console.warn('Could not restore the direct analyser route after a phaser failure.', error)
    }
    try {
      masterGain.disconnect(phaser)
    } catch {
      // A targeted disconnect can throw if the edge is already gone.
    }
    try {
      phaser.disconnect()
    } catch (error) {
      console.warn('Could not disconnect the failed phaser output.', error)
    }
  }

  private rebuildLowPassNode(): void {
    if (!this.context || !this.monoSumNode || !this.monoToStereoNode) {
      return
    }

    this.monoSumNode.disconnect()
    this.lowPassNode?.disconnect()

    const coeffs = this.buildLowPassCoefficients(
      this.lowPassFrequency,
      this.lowPassQ,
    )

    this.lowPassNode = this.context.createIIRFilter(
      coeffs.feedforward,
      coeffs.feedback,
    )

    this.monoSumNode.connect(this.lowPassNode)
    this.lowPassNode.connect(this.monoToStereoNode, 0, 0)
    this.lowPassNode.connect(this.monoToStereoNode, 0, 1)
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
   */
  private reconnectGraph(): void {
    const time = this.context?.currentTime ?? 0

    if (this.dryGainNode) {
      const dry = this.bypassEngaged || !this.lowPassEnabled ? 1 : 0
      this.dryGainNode.gain.setTargetAtTime(dry, time, 0.04)
    }

    if (!this.lowPassMixNode) {
      return
    }

    const wet = this.bypassEngaged
      ? 0
      : this.lowPassEnabled
        ? (this.lowPassClipGuardEnabled ? 0.82 : 1)
        : 0
    this.lowPassMixNode.gain.setTargetAtTime(wet, time, 0.04)
  }

  async setupForElement(audioElement: HTMLAudioElement, options: EngineOptions): Promise<void> {
    const request = ++this.setupRequest
    const context = this.context ??= new AudioContext()

    // Waveform mode can reach setup before the visualizer calls ensureContext().
    this.attachStateWatch()

    let workletReady = false
    if (!this.bypassEngaged) {
      // Concurrent selections share one registration for this context.
      this.workletReady ??= this.loadWorklet(context)
      workletReady = await this.workletReady
      if (request !== this.setupRequest) {
        return
      }
    }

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
      this.connectDspGraph(context, workletReady)
    }

    this.lowPassFrequency = options.lowPassFrequency
    this.lowPassQ = options.lowPassQ
    this.lowPassEnabled = options.lowPassEnabled
    this.lowPassClipGuardEnabled = options.lowPassClipGuardEnabled
    this.rebuildLowPassNode()
    this.setMasterVolume(options.masterVolume)
    this.setPhaserParams(options)
    this.setPhaserEnabled(options.phaserEnabled)
    this.reconnectGraph()
  }

  private connectDspGraph(context: AudioContext, workletReady: boolean): void {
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

    if (workletReady) {
      this.connectPhaser(context, masterGain, analyser)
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

    // Preserve the master gain automation and the analyser feeding the visualizer.
    this.sourceNode.disconnect(splitter)
    if (this.phaserNode) {
      this.masterGainNode.disconnect(this.phaserNode)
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

  getWaveformData(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyserNode) {
      return false
    }

    this.analyserNode.getByteTimeDomainData(target)
    return true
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
    this.monoToStereoNode?.disconnect()
    this.lowPassMixNode?.disconnect()
    this.phaserNode?.disconnect()
    this.splitterNode = null
    this.monoSumNode = null
    this.lowPassNode = null
    this.monoToStereoNode = null
    this.lowPassMixNode = null
    this.phaserNode = null
  }

  disconnect(): void {
    // A setup waiting on worklet registration must not reattach after cleanup.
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
