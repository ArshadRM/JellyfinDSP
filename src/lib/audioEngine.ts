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

export class AudioEngine {
  private context: AudioContext | null = null
  private sourceNode: MediaElementAudioSourceNode | null = null
  private splitterNode: ChannelSplitterNode | null = null
  private monoSumNode: GainNode | null = null
  private lowPassNode: IIRFilterNode | null = null
  private monoToStereoNode: ChannelMergerNode | null = null
  private lowPassMixNode: GainNode | null = null
  private masterGainNode: GainNode | null = null
  private phaserNode: AudioWorkletNode | null = null
  private analyserNode: AnalyserNode | null = null
  private connectedElement: HTMLAudioElement | null = null
  // Which wiring the bound element currently has. `connectedElement` alone cannot say
  // this: the iOS transcoded bypass and the DSP graph both count as "connected", so a
  // bypass followed by a normal setup for the same element would skip graph creation
  // and leave the volume, low-pass and phaser with nothing to control.
  private graphTopology: 'dsp' | 'bypass' | null = null
  private lowPassEnabled = true
  private lowPassClipGuardEnabled = true
  private lowPassFrequency = 55
  private lowPassQ = 0.54
  private workletLoaded = false
  private workletFailed = false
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
  private async ensureWorklet(): Promise<boolean> {
    if (this.workletLoaded) {
      return true
    }

    if (this.workletFailed || !this.context) {
      return false
    }

    if (typeof this.context.audioWorklet?.addModule !== 'function') {
      this.workletFailed = true
      console.warn('AudioWorklet is unavailable (needs https or localhost); continuing without the phaser.')
      return false
    }

    try {
      const blob = new Blob([PHASER_WORKLET_CODE], { type: 'application/javascript' })
      const url = URL.createObjectURL(blob)
      await this.context.audioWorklet.addModule(url)
      URL.revokeObjectURL(url)
      this.workletLoaded = true
      return true
    } catch (error) {
      this.workletFailed = true
      console.warn('Could not load the phaser worklet; continuing without it.', error)
      return false
    }
  }

  private createPhaserNode(): AudioWorkletNode | null {
    if (!this.context || !this.workletLoaded) {
      return null
    }

    try {
      return new AudioWorkletNode(this.context, 'phaser-worklet', {
        outputChannelCount: [2],
      })
    } catch (error) {
      this.workletFailed = true
      console.warn('Could not create the phaser node; continuing without it.', error)
      return null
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

  private reconnectGraph(): void {
    if (!this.lowPassMixNode) {
      return
    }

    const targetGain = this.lowPassEnabled ? (this.lowPassClipGuardEnabled ? 0.82 : 1) : 0
    this.lowPassMixNode.gain.setTargetAtTime(
      targetGain,
      this.context?.currentTime ?? 0,
      0.04,
    )
  }

  async setupForElement(audioElement: HTMLAudioElement, options: EngineOptions): Promise<void> {
    // For transcoded audio on iOS, bypass Web Audio processing due to compatibility issues
    if (options.isTranscoded && options.isIOS) {
      if (!this.context) {
        this.context = new AudioContext()
      }
      this.attachStateWatch()
      
      // Loading the worklet is optional: when it fails the graph still has to be
      // built, otherwise playback is silent and the visualizers have no analyser.
      await this.ensureWorklet()

      // `createMediaElementSource` may only be called once per element per context
      // for the life of the page. Calling it a second time for the same element
      // throws InvalidStateError, which surfaced as "Audio setup failed" on the
      // second track chosen on iOS with transcoding enabled.
      const reusableSource =
        this.connectedElement === audioElement ? this.sourceNode : null

      this.disconnect() // Clean up any existing connections
      this.connectedElement = audioElement
      this.graphTopology = 'bypass'

      const source = reusableSource ?? this.context.createMediaElementSource(audioElement)
      this.sourceNode = source
      this.analyserNode = this.context.createAnalyser()

      this.analyserNode.fftSize = 2048
      this.analyserNode.smoothingTimeConstant = 0.76

      // For iOS transcoded audio, connect analyser directly to destination for basic visualization
      // but bypass all filters and effects
      source.connect(this.analyserNode)
      this.analyserNode.connect(this.context.destination)

      return
    }

    if (!this.context) {
      this.context = new AudioContext()
    }

    // The resume watch has to be installed here too: `ensureContext()` is only
    // reached through the milkdrop visualizer, so waveform mode would otherwise
    // never undo the AudioContext suspension mobile browsers apply in the background.
    this.attachStateWatch()

    await this.ensureWorklet()

    // The bypass above counts as "connected" too, so the element alone does not say
    // whether the DSP nodes exist: turning transcoding off mid-session has to build the
    // graph on the element that is already bound.
    const reuseSource =
      this.connectedElement === audioElement ? this.sourceNode : null

    if (this.connectedElement !== audioElement || this.graphTopology !== 'dsp') {
      this.disconnect()
      this.connectedElement = audioElement
      this.graphTopology = 'dsp'
      // `createMediaElementSource` is legal once per element for the life of the page,
      // so a topology change on the same element keeps its existing source node.
      this.sourceNode = reuseSource ?? this.context.createMediaElementSource(audioElement)
      this.splitterNode = this.context.createChannelSplitter(2)
      this.monoSumNode = this.context.createGain()
      this.monoToStereoNode = this.context.createChannelMerger(2)
      this.lowPassMixNode = this.context.createGain()
      this.masterGainNode = this.context.createGain()
      this.phaserNode = this.createPhaserNode()
      this.analyserNode = this.context.createAnalyser()

      this.lowPassFrequency = options.lowPassFrequency
      this.lowPassQ = options.lowPassQ
      this.lowPassEnabled = options.lowPassEnabled
      this.lowPassClipGuardEnabled = options.lowPassClipGuardEnabled
      this.masterGainNode.gain.value = options.masterVolume
      
      this.setPhaserParams({
        phaserMinFreq: options.phaserMinFreq,
        phaserMaxFreq: options.phaserMaxFreq,
        phaserRate: options.phaserRate,
        phaserDepth: options.phaserDepth,
        phaserFeedback: options.phaserFeedback
      })
      this.setPhaserEnabled(options.phaserEnabled)
  
      this.analyserNode.fftSize = 2048
      this.analyserNode.smoothingTimeConstant = 0.76
  
      this.rebuildLowPassNode()
  
      this.sourceNode.connect(this.masterGainNode)
      this.sourceNode.connect(this.splitterNode)
      this.splitterNode.connect(this.monoSumNode, 0, 0)
      this.splitterNode.connect(this.monoSumNode, 1, 0)
      this.monoToStereoNode.connect(this.lowPassMixNode)
      this.lowPassMixNode.connect(this.masterGainNode)
      this.masterGainNode.connect(this.phaserNode ?? this.analyserNode)
      if (this.phaserNode) {
        this.phaserNode.connect(this.analyserNode)
      }
      this.analyserNode.connect(this.context.destination)
  
      this.reconnectGraph()
    }

    if (this.connectedElement === audioElement) {
      this.lowPassFrequency = options.lowPassFrequency
      this.lowPassQ = options.lowPassQ
      this.lowPassEnabled = options.lowPassEnabled
      this.lowPassClipGuardEnabled = options.lowPassClipGuardEnabled
      this.rebuildLowPassNode()
      this.masterGainNode?.gain.setTargetAtTime(
        options.masterVolume,
        this.context.currentTime,
        0.04,
      )
      this.setPhaserParams({
        phaserMinFreq: options.phaserMinFreq,
        phaserMaxFreq: options.phaserMaxFreq,
        phaserRate: options.phaserRate,
        phaserDepth: options.phaserDepth,
        phaserFeedback: options.phaserFeedback
      })
      this.setPhaserEnabled(options.phaserEnabled)
      this.reconnectGraph()
    }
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

  disconnect(): void {
    this.sourceNode?.disconnect()
    this.splitterNode?.disconnect()
    this.monoSumNode?.disconnect()
    this.lowPassNode?.disconnect()
    this.monoToStereoNode?.disconnect()
    this.lowPassMixNode?.disconnect()
    this.masterGainNode?.disconnect()
    this.phaserNode?.disconnect()
    this.analyserNode?.disconnect()
    this.sourceNode = null
    this.splitterNode = null
    this.monoSumNode = null
    this.lowPassNode = null
    this.monoToStereoNode = null
    this.lowPassMixNode = null
    this.masterGainNode = null
    this.phaserNode = null
    this.analyserNode = null
    this.connectedElement = null
    this.graphTopology = null
  }
}
