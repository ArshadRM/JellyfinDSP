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
}

export class FakeParam {
  value: number
  /** Every value the node was ramped to, in order — `setTargetAtTime` is how the engine moves gains. */
  readonly targets: number[] = []

  constructor(value = 1) {
    this.value = value
  }

  setTargetAtTime(value: number, _time: number, _constant: number): void {
    this.value = value
    this.targets.push(value)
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

/** Kinds of every node that sits on some path from `from` to the destination. */
export function pathKinds(from: FakeNode | null, destination: FakeNode): string[] {
  if (!from) {
    return []
  }
  const seen = new Set<string>()
  const walk = (node: FakeNode): boolean => {
    if (node === destination) {
      return true
    }
    const key = `${node.kind}:${node.connections.length}`
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return node.connections.some((c) => walk(c.target))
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
