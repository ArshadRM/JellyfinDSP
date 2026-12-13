/**
 * A minimal Web Audio implementation for Node tests.
 *
 * It models the behaviour the app's audio graph depends on, and nothing else:
 * connections are recorded so a test can ask which nodes sit between the media
 * source and the destination, gains remember the value they were last told to
 * reach, and `createMediaElementSource` enforces the rule every engine enforces
 * — one source node per element for the life of the page.
 */

export type Conn = { target: FakeNode; output: number; input: number }

export class FakeNode {
  readonly kind: string
  readonly connections: Conn[] = []
  /** Handlers the engine registers. `processorerror` on an AudioWorkletNode is the live case. */
  private readonly handlers = new Map<string, ((ev: unknown) => void)[]>()

  constructor(kind: string) {
    this.kind = kind
  }

  connect(target: FakeNode, output = 0, input = 0): void {
    this.connections.push({ target, output, input })
  }

  disconnect(target?: FakeNode): void {
    if (!target) {
      this.connections.length = 0
      return
    }
    const at = this.connections.findIndex((c) => c.target === target)
    if (at < 0) {
      // A browser THROWS here: Chromium answers `disconnect(destination)` with
      // "Failed to execute 'disconnect' on 'AudioNode': the given destination is not connected."
      // The fake is deliberately as strict as the browser, because every targeted disconnect in
      // the engine is a "make sure this edge is gone" request asked against a graph whose shape
      // depends on which stages wired successfully. A lenient fake hid one of these: the phaser's
      // "keep the direct route" line asked its upstream to drop an `-> analyser` edge the
      // pitch-stretch stage never made, `setupForElement` rejected, and the real app printed
      // "Playback failed" on every selection.
      throw new Error("Failed to execute 'disconnect' on 'AudioNode': the given destination is not connected.")
    }
    this.connections.splice(at, 1)
  }

  addEventListener(type: string, handler: (ev: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    list.push(handler)
    this.handlers.set(type, list)
  }

  removeEventListener(type: string, handler: (ev: unknown) => void): void {
    const list = this.handlers.get(type) ?? []
    const at = list.indexOf(handler)
    if (at >= 0) {
      list.splice(at, 1)
    }
  }

  /** Fire an event the way the engine's own listener would receive it. */
  emit(type: string): void {
    for (const handler of [...(this.handlers.get(type) ?? [])]) {
      handler({ type })
    }
  }
}

export class FakeParam {
  value: number
  /** Every value the node was ramped to, in order — `setTargetAtTime` is how the engine moves gains. */
  readonly targets: number[] = []
  /**
   * The full automation requests, so a test can check that a dry/wet pair moves at ONE
   * context time with ONE rate constant — the shape that keeps their sum from stepping.
   */
  readonly automations: { value: number; time: number; constant: number }[] = []

  constructor(value = 1) {
    this.value = value
  }

  setTargetAtTime(...automation: [value: number, time: number, constant: number]): void {
    this.value = automation[0]
    this.targets.push(automation[0])
    this.automations.push({ value: automation[0], time: automation[1], constant: automation[2] })
  }
}

export class FakeGain extends FakeNode {
  readonly gain = new FakeParam()

  constructor(kind = 'gain') {
    super(kind)
  }
}

export class FakeAnalyser extends FakeNode {
  fftSize = 2048
  smoothingTimeConstant = 0.8
  readonly frequencyBinCount = 1024

  /**
   * The level the graph delivers here. A test sets it from the graph it built
   * (`audibleLevel(source, analyser)`), so the taps below report that level the way a browser
   * reports it: `getByteTimeDomainData` quantizes it to 8 bits, `getFloatTimeDomainData` does
   * not. That difference is the whole reason the app's silence test needs the float tap — a
   * 55 Hz low-pass at 0.5x measured 17 of 17 windows of EXACT 128s in Chromium while the
   * context was `running`, because the song sat under the 8-bit LSB.
   */
  level = 0

  constructor() {
    super('analyser')
  }

  /** One period of the level, so the window has sign changes like a real signal. */
  private sampleAt(i: number): number {
    const period = 64
    const phase = (i % period) / period
    return this.level * Math.sin(2 * Math.PI * phase)
  }

  getByteTimeDomainData(bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i++) {
      // The browser's 8-bit view: round(level * 127) added to the centre. |level| < 0.5/127
      // rounds to 0, i.e. every byte reads exactly 128 — the floor the app must not read as
      // "the graph is dead".
      bytes[i] = 128 + Math.round(this.sampleAt(i) * 127)
    }
  }

  getByteFrequencyData(bytes: Uint8Array): void {
    bytes.fill(Math.round(this.level * 127))
  }

  getFloatTimeDomainData(out: Float32Array): void {
    for (let i = 0; i < out.length; i++) {
      out[i] = this.sampleAt(i)
    }
  }

  getFloatFrequencyData(out: Float32Array): void {
    // dB, the shape the browser reports: the signal bin at the level, the floor elsewhere.
    out.fill(-100)
    if (this.level > 0) {
      out[8] = 20 * Math.log10(this.level)
    }
  }
}

/**
 * A biquad IS its coefficients, so the fake reads the filter's identity out of them instead of
 * trusting a label the engine could hand out for free. `H(z) = (Σ b_k z^-k) / (Σ a_k z^-k)` with
 * `a` = the Web Audio `feedback` array, which is exactly what the browser evaluates.
 *
 * The pole test is the one that matters for a band pass asked for a 0 Hz edge: the RBJ low-pass
 * at f0 = 0 has `alpha = 0`, so the denominator is `1 - 2z^-1 + z^-1 = (1 - z^-1)²` — a double
 * pole ON the unit circle — and its numerator is all zeros. A node like that is not "a wide
 * low-pass", it is silence riding on a marginally unstable pole.
 */
export function iirPoleRadius(feedback: number[]): number {
  const c1 = feedback[1] ?? 0
  const c2 = feedback[2] ?? 0
  const disc = c1 * c1 - 4 * c2
  if (disc >= 0) {
    const root = Math.sqrt(disc)
    return Math.max(Math.abs((-c1 + root) / 2), Math.abs((-c1 - root) / 2))
  }
  return Math.sqrt(c2)
}

/** |H| at a frequency, computed from the coefficients the browser is given. */
export function iirResponseAt(node: { feedforward: number[]; feedback: number[] }, freqHz: number, sampleRate: number): number {
  const w = (2 * Math.PI * freqHz) / sampleRate
  const mag = (coeffs: number[]): number => {
    let re = 0
    let im = 0
    for (let k = 0; k < coeffs.length; k++) {
      re += coeffs[k] * Math.cos(k * w)
      im -= coeffs[k] * Math.sin(k * w)
    }
    return Math.hypot(re, im)
  }
  const num = mag(node.feedforward)
  const den = mag(node.feedback)
  if (den < 1e-15) {
    return num < 1e-15 ? 0 : Number.POSITIVE_INFINITY
  }
  return num / den
}

/** The response of filters wired in series (the band pass chain): the gains multiply. */
export function chainResponseAt(
  nodes: { feedforward: number[]; feedback: number[] }[],
  freqHz: number,
  sampleRate: number,
): number {
  return nodes.reduce((acc, node) => acc * iirResponseAt(node, freqHz, sampleRate), 1)
}

/** Kinds a test treats as "audio is inside a filter here". */
export function isFilterKind(kind: string | undefined): boolean {
  return kind === 'lowpass' || kind === 'highpass' || kind === 'bandpass' || kind === 'filter' || kind === 'unstable'
}

function classifyIIR(feedforward: number[], feedback: number[]): string {
  if (iirPoleRadius(feedback) >= 1 - 1e-9) {
    return 'unstable'
  }
  // z = 1 is DC and z = -1 is Nyquist, so the identity test needs no sample rate.
  const dc = magAt(feedforward, feedback, 0)
  const top = magAt(feedforward, feedback, Math.PI)
  if (dc >= 0.95 && top <= 0.05) return 'lowpass'
  if (dc <= 0.05 && top >= 0.95) return 'highpass'
  if (dc <= 0.1 && top <= 0.1) return 'bandpass'
  return 'filter'
}

function magAt(feedforward: number[], feedback: number[], w: number): number {
  const mag = (coeffs: number[]): number => {
    let re = 0
    let im = 0
    for (let k = 0; k < coeffs.length; k++) {
      re += coeffs[k] * Math.cos(k * w)
      im -= coeffs[k] * Math.sin(k * w)
    }
    return Math.hypot(re, im)
  }
  const num = mag(feedforward)
  const den = mag(feedback)
  if (den < 1e-15) {
    return num < 1e-15 ? 0 : Number.POSITIVE_INFINITY
  }
  return num / den
}

export class FakeIIR extends FakeNode {
  readonly feedforward: number[]
  readonly feedback: number[]

  constructor(feedforward: number[], feedback: number[]) {
    // The kind is DERIVED: a band pass wired as two biquads shows up as the two filters it
    // really is, and a degenerate edge shows up as `unstable`, not as a filter that works.
    super(classifyIIR(feedforward, feedback))
    this.feedforward = feedforward
    this.feedback = feedback
  }
}

export class FakeContext {
  readonly destination = new FakeNode('destination')
  readonly created: FakeNode[] = []
  currentTime = 0
  /** 48 kHz, because that is what the app's audio graph renders at on iOS. */
  readonly sampleRate = 48000
  state: 'suspended' | 'running' = 'running'
  onstatechange: (() => void) | null = null
  /** WebKit throws here; the app must never ask twice for the same element. */
  readonly sourceCalls: unknown[] = []

  /** Set false to model a plain-http deploy, where `audioWorklet` is absent. */
  workletAvailable = true

  get audioWorklet(): { addModule: (url: string) => Promise<void> } | undefined {
    return this.workletAvailable
      ? { addModule: async () => {} }
      : undefined
  }

  resume(): Promise<void> {
    this.state = 'running'
    return Promise.resolve()
  }

  /** The app decodes a cached track and plays it through the same chain (see adoptPlaybackSource). */
  createBufferSource(): FakeNode {
    const node = new FakeNode('buffer-source')
    this.created.push(node)
    return node
  }

  createGain(): FakeGain {
    const node = new FakeGain()
    this.created.push(node)
    return node
  }

  createAnalyser(): FakeAnalyser {
    const node = new FakeAnalyser()
    this.created.push(node)
    return node
  }

  createChannelSplitter(): FakeGain {
    const node = new FakeGain('splitter')
    this.created.push(node)
    return node
  }

  createChannelMerger(): FakeGain {
    const node = new FakeGain('merger')
    this.created.push(node)
    return node
  }

  createIIRFilter(feedforward: number[], feedback: number[]): FakeIIR {
    const node = new FakeIIR(feedforward, feedback)
    this.created.push(node)
    return node
  }

  createMediaElementSource(element: HTMLAudioElement): FakeNode {
    if (this.sourceCalls.includes(element)) {
      throw new DOMException('The element is already bound to an AudioContext.', 'InvalidStateError')
    }
    this.sourceCalls.push(element)
    const node = new FakeNode('media-source')
    this.created.push(node)
    return node
  }
}

/**
 * Every simple path (node list, source first, destination last) from `from` to the
 * destination. A DSP control is only real if it sits on ALL of them: one route that
 * bypasses the filter is enough for the filter to have nothing to remove.
 */
export function pathsFrom(from: FakeNode | null, destination: FakeNode): FakeNode[][] {
  if (!from) {
    return []
  }
  // A splitter feeding one mono node on two outputs, or a merger fed on two inputs,
  // is ONE signal travelling with a channel index attached — not two copies of it.
  // Routes are therefore unique NODE SEQUENCES, so a level sum over routes is the
  // level a listener hears. (Channel summation is a separate, explicit factor.)
  const ids = new Map<FakeNode, number>()
  const idOf = (node: FakeNode): number => {
    let at = ids.get(node)
    if (at === undefined) {
      at = ids.size
      ids.set(node, at)
    }
    return at
  }
  const out: FakeNode[][] = []
  const seen = new Set<string>()
  const walk = (node: FakeNode, trail: FakeNode[]): void => {
    if (node === destination) {
      const route = [...trail, node]
      const key = route.map((n) => idOf(n)).join(',')
      if (!seen.has(key)) {
        seen.add(key)
        out.push(route)
      }
      return
    }
    const targets: FakeNode[] = []
    for (const c of node.connections) {
      if (!targets.includes(c.target)) {
        targets.push(c.target)
      }
    }
    for (const target of targets) {
      if (!trail.includes(target)) {
        walk(target, [...trail, node])
      }
    }
  }
  walk(from, [])
  return out
}

/**
 * The gain a signal carries along one path: every GainNode on it, multiplied.
 * A node whose gain was automated reports its last scheduled target, so this
 * measures the graph the controls are driving, not the graph as constructed.
 */
export function pathGain(path: FakeNode[]): number {
  return path.reduce((acc, node) => {
    const param = (node as { gain?: FakeParam }).gain
    return acc * (param ? param.value : 1)
  }, 1)
}

/** The total level a signal arrives at the destination with: the sum over routes. */
export function audibleLevel(from: FakeNode | null, destination: FakeNode): number {
  return pathsFrom(from, destination).reduce((acc, p) => acc + pathGain(p), 0)
}

/**
 * Peak a full-scale COHERENT tone (identical in L and R) reaches at the
 * destination — the level the master output has to stay under. A gain node fed by
 * the channel splitter SUMS the channels, so its contribution is 2x its gain.
 */
export function coherentLevel(from: FakeNode | null, destination: FakeNode): number {
  return pathsFrom(from, destination).reduce((acc, path) => {
    let share = 1
    for (let i = 0; i < path.length; i++) {
      const node = path[i]
      const param = (node as { gain?: FakeParam }).gain
      if (!param) {
        continue
      }
      // The edge THIS signal leaves on, not "this node feeds a low-pass somewhere". A stage
      // wired as a crossfade pair (master gain -> bypass gain, master gain -> worklet -> wet
      // gain) is fed from the same output as the mono sum, and a node-wide test counts the
      // sum's 2x on the bypass route too: the app's own defaults then measure 1.64 at the
      // destination for a 0.82 wet copy.
      const next = path[i + 1]
      const edge = next ? node.connections.find((c) => c.target === next) : undefined
      // Any filter the mono sum feeds — a band pass is a high-pass feeding a low-pass, and
      // the summing factor belongs to the edge the signal leaves on, not to the filter name.
      const summing = node.kind === 'gain' && isFilterKind(edge?.target.kind)
      share *= summing ? param.value * 2 : param.value
    }
    return acc + share
  }, 0)
}

/** Kinds of every node that sits on some path from `from` to the destination. */
export function pathKinds(from: FakeNode | null, destination: FakeNode): string[] {
  if (!from) {
    return []
  }
  const kinds: string[] = []
  const collect = (node: FakeNode, trail: FakeNode[]): void => {
    if (trail.includes(node)) {
      return
    }
    if (node === destination) {
      for (const step of [...trail, node]) {
        kinds.push(step.kind)
      }
      return
    }
    for (const c of node.connections) {
      collect(c.target, [...trail, node])
    }
  }
  collect(from, [])
  return [...new Set(kinds)]
}

/** The gain node feeding the destination path, so a test can check what volume is audible. */
export function nodesOfKind(ctx: FakeContext, kind: string): FakeNode[] {
  return ctx.created.filter((n) => n.kind === kind)
}

/**
 * A worklet processor that throws is silent FOREVER and fires `processorerror` once.
 * The engine must treat that as a topology event — drop the dead node and restore the
 * route around it — because with the phaser node in the route, a dead processor means
 * the whole graph outputs silence while the media clock keeps running.
 */
export function fireProcessorError(workletNode: FakeNode): void {
  workletNode.emit('processorerror')
}

/**
 * `AudioWorkletNode` takes the processor name, and a graph can now hold two of them
 * (phaser and pitch stretch). The fake names its `kind` after the processor so a test can
 * ask which stage is in the route, and it hands out AudioParams on demand — the module is
 * never loaded here, so the parameter list the engine writes to is whatever it asks for.
 */
function workletKind(name: string): string {
  if (name.includes('phaser')) return 'phaser'
  if (name.includes('pitch-stretch')) return 'pitch-stretch'
  return name
}

function lazyParameters(): Map<string, FakeParam> {
  const store = new Map<string, FakeParam>()
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return (name: string) => {
          let param = target.get(name)
          if (!param) {
            param = new FakeParam(0)
            target.set(name, param)
          }
          return param
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
}

/** Install the fake as the globals the engine reaches for. Returns the uninstaller. */
export function installFakeWebAudio(): () => void {
  const g = globalThis as Record<string, unknown>
  const previous = {
    AudioContext: g.AudioContext,
    AudioWorkletNode: g.AudioWorkletNode,
  }

  g.AudioContext = FakeContext
  g.AudioWorkletNode = class FakeAudioWorkletNode extends FakeNode {
    readonly port = { postMessage: () => {}, onmessage: null, close: () => {} }
    /** The phaser and the stretch are driven entirely through these AudioParams. */
    readonly parameters = lazyParameters()

    constructor(context: FakeContext, name = 'phaser-worklet') {
      super(workletKind(name))
      context.created.push(this)
    }
  }

  return () => {
    g.AudioContext = previous.AudioContext
    g.AudioWorkletNode = previous.AudioWorkletNode
  }
}

export function fakeAudioElement(): HTMLAudioElement {
  return { webkitAudioContextPlaceholder: true } as unknown as HTMLAudioElement
}
