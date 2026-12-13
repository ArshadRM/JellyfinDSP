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
    if (at >= 0) {
      this.connections.splice(at, 1)
    }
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

  constructor(value = 1) {
    this.value = value
  }

  setTargetAtTime(...automation: [value: number, time: number, constant: number]): void {
    this.value = automation[0]
    this.targets.push(automation[0])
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

  constructor() {
    super('analyser')
  }

  getByteTimeDomainData(bytes: Uint8Array): void {
    bytes.fill(128)
  }

  getByteFrequencyData(bytes: Uint8Array): void {
    bytes.fill(0)
  }
}

export class FakeIIR extends FakeNode {
  readonly feedforward: number[]
  readonly feedback: number[]

  constructor(feedforward: number[], feedback: number[]) {
    super('lowpass')
    this.feedforward = feedforward
    this.feedback = feedback
  }
}

export class FakeContext {
  readonly destination = new FakeNode('destination')
  readonly created: FakeNode[] = []
  currentTime = 0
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
  const summing = (node: FakeNode): boolean =>
    node.kind === 'gain' &&
    node.connections.some((c) => c.target.kind === 'lowpass')
  return pathsFrom(from, destination).reduce((acc, path) => {
    let share = 1
    for (const node of path) {
      const param = (node as { gain?: FakeParam }).gain
      if (!param) {
        continue
      }
      share *= summing(node) ? param.value * 2 : param.value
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
    /** The phaser is driven entirely through these AudioParams. */
    readonly parameters = new Map<string, FakeParam>(
      ['enabled', 'minFreq', 'maxFreq', 'rate', 'depth', 'feedback'].map((name) => [name, new FakeParam(0)]),
    )

    constructor(context: FakeContext) {
      super('phaser')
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
