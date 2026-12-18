/**
 * Fakes for the mesh route's Node contract (`src/lib/meshPlayback.test.ts`).
 *
 * The mesh's whole point is a browser contract: a `SourceBuffer` is a parser fed bytes on one
 * timeline. So the fakes enforce the rules the browser enforces, because a route that violates them
 * works here and is silent on a phone:
 *
 * - `addSourceBuffer` and writing `duration` **throw in the `closed` state** (measured in the
 *   probe's `mseOpened` row: the attempt has to create the object URL first and wait for
 *   `sourceopen`).
 * - `appendBuffer` / `remove` **throw while `updating`**, and only answer on `updateend`. A route
 *   that appends twice in a row throws in the browser and appends nothing.
 * - a `src` write **pauses** a playing element. The mesh must not need one (that is its advantage),
 *   so the fake counts `src` writes, play calls and pause calls and the rows read those counts.
 * - `AudioEncoder` requires the `AudioData`'s sample rate to match its config, and reports its
 *   latency through `outputTimestamp`/packet durations — so the fake records every `AudioData` it
 *   is given, verbatim.
 */

type Listener = (ev: { type: string }) => void

class FakeEvents {
  private map = new Map<string, Listener[]>()
  addEventListener(type: string, fn: Listener) {
    const list = this.map.get(type) ?? []
    list.push(fn)
    this.map.set(type, list)
  }
  removeEventListener(type: string, fn: Listener) {
    this.map.set(type, (this.map.get(type) ?? []).filter((f) => f !== fn))
  }
  emit(type: string) {
    for (const fn of [...(this.map.get(type) ?? [])]) fn({ type })
  }
}

export class FakeSourceBuffer extends FakeEvents {
  updating = false
  appended: Uint8Array[] = []
  removed: [number, number][] = []
  appendRejected = 0
  removeRejected = 0

  appendBuffer(data: Uint8Array) {
    if (this.updating) {
      this.appendRejected += 1
      throw new Error('appendBuffer while updating (InvalidStateError in the browser)')
    }
    this.updating = true
    this.appended.push(data)
    queueMicrotask(() => {
      this.updating = false
      this.emit('updateend')
    })
  }

  remove(start: number, end: number) {
    if (this.updating) {
      this.removeRejected += 1
      throw new Error('remove while updating (InvalidStateError in the browser)')
    }
    this.updating = true
    this.removed.push([start, end])
    queueMicrotask(() => {
      this.updating = false
      this.emit('updateend')
    })
  }

  timestampOffset = 0
  abort() { this.aborted = (this.aborted ?? 0) + 1 }
  aborted = 0
}

export class FakeMediaSource extends FakeEvents {
  readyState: 'closed' | 'open' | 'ended' = 'closed'
  /** Every write to `duration`, in order: a reset writes 0, growth writes the rendered length. */
  durationWrites: number[] = []
  sourceBuffers: FakeSourceBuffer[] = []
  startCalls = 0
  endOfStreamCalls = 0
  mimeAsked: string | null = null

  start() {
    this.startCalls += 1
    this.readyState = 'open'
    queueMicrotask(() => this.emit('sourceopen'))
  }

  addSourceBuffer(mime: string) {
    if (this.readyState !== 'open') throw new Error('addSourceBuffer throws in the closed state')
    this.mimeAsked = mime
    const sb = new FakeSourceBuffer()
    this.sourceBuffers.push(sb)
    return sb
  }

  private _duration: number | null = null

  get duration(): number | null { return this._duration }

  set duration(value: number | null) {
    // The browser's rule, measured in the probe's `mseOpened` row: writing `duration` in the
    // `closed` state throws, so the route writes it only on an open source.
    if (this.readyState === 'closed') throw new Error('setting duration throws in the closed state')
    this._duration = value
    if (value !== null) this.durationWrites.push(value)
  }

  endOfStream() {
    this.endOfStreamCalls += 1
    this.readyState = 'ended'
  }
}

export type FakeAudioData = {
  format: string
  sampleRate: number
  numberOfFrames: number
  numberOfChannels: number
  timestamp: number
  data: Float32Array
  copyTo: (buf: Float32Array) => void
}

/** The shape `EncodedAudioChunk` presents: bytes are read through `copyToBuffer`, never a field. */
export type FakeEncodedChunk = {
  byteLength: number
  duration: number | null
  timestamp: number
  isKey: boolean
  copyToBuffer: (dest: Uint8Array) => void
  close: () => void
  metadata?: unknown
}

/**
 * The fake encoder: one packet per `AudioData`, 20 ms each (a 20 ms Opus packet is TOC 0x0b =
 * code 0, config 3, stereo). It reports `queueSize` and fires `dequeue` when it drains, which is
 * how the route knows a chunk's packets are all out.
 */
export class FakeEncoder extends FakeEvents {
  config: Record<string, unknown> | null = null
  inputs: FakeAudioData[] = []
  closed = 0
  flushCalls = 0
  queueSize = 0
  packetMs: number
  head: Uint8Array | null
  emitHead: boolean
  private onChunkFn: (chunk: FakeEncodedChunk) => void
  private onErrorFn: (e: unknown) => void

  constructor(
    onChunk: (chunk: FakeEncodedChunk) => void,
    onError: (e: unknown) => void,
    opts?: { packetMs?: number; head?: Uint8Array | null; emitHead?: boolean },
  ) {
    super()
    this.onChunkFn = onChunk
    this.onErrorFn = onError
    this.packetMs = opts?.packetMs ?? 20
    this.head = opts?.head ?? null
    this.emitHead = opts?.emitHead ?? false
  }

  configure(cfg: Record<string, unknown>) {
    this.config = cfg
  }

  onMetadata?: (meta: unknown) => void

  private headSent = false

  private meta() {
    if (!this.emitHead || !this.head || this.headSent) return undefined
    return { decoderConfig: { config: { description: this.head } } }
  }

  encode(data: FakeAudioData) {
    if (!this.config) throw new Error('encode before configure')
    if (data.sampleRate !== this.config.sampleRate) {
      throw new Error(`AudioData rate ${data.sampleRate} does not match the encoder config ${this.config.sampleRate}`)
    }
    if (data.numberOfChannels !== this.config.numberOfChannels) {
      throw new Error(`AudioData channels ${data.numberOfChannels} do not match the config ${this.config.numberOfChannels}`)
    }
    this.inputs.push(data)
    this.queueSize += 1
    const ms = this.packetMs
    const packet = Uint8Array.from([0x0b, 1, 2, 3, 4, 5])
    const metadata = this.meta()
    if (metadata) this.headSent = true
    queueMicrotask(() => {
      this.onChunkFn({
        byteLength: packet.length,
        duration: ms,
        timestamp: data.timestamp,
        isKey: true,
        copyToBuffer: (dest: Uint8Array) => { dest.set(packet.subarray(0, dest.length)) },
        close: () => {},
        ...(metadata ? { metadata } : {}),
      })
      this.queueSize -= 1
      if (this.queueSize === 0) this.emit('dequeue')
    })
  }

  flush() {
    this.flushCalls += 1
    queueMicrotask(() => {
      if (this.queueSize === 0) this.emit('dequeue')
    })
  }

  close() { this.closed += 1 }
  closeSync() { this.closed += 1 }
  reset() {}
}

export type FakeElementLog = {
  srcWrites: number
  playCalls: number
  pauseCalls: number
  rateWrites: number
}

export function fakeElement(): HTMLAudioElement & { log: FakeElementLog } {
  const log: FakeElementLog = { srcWrites: 0, playCalls: 0, pauseCalls: 0, rateWrites: 0 }
  // Backing values live in the closure: an accessor that reads its own property recurses.
  let srcValue = ''
  let rateValue = 1
  const el = {
    log,
    currentTime: 0,
    volume: 1,
    paused: true,
    readyState: 4,
    duration: null,
    play() {
      log.playCalls += 1
      this.paused = false
      return Promise.resolve()
    },
    pause() {
      log.pauseCalls += 1
      this.paused = true
    },
    addEventListener() {},
    removeEventListener() {},
  }
  Object.defineProperty(el, 'src', {
    get: () => srcValue,
    set(value: string) {
      srcValue = value
      log.srcWrites += 1
      // The browser's rule, and the reason the file route has a play-state handoff: assigning a
      // source PAUSES a playing element. The mesh writes exactly one src, so it pays this once.
      el.paused = true
    },
  })
  Object.defineProperty(el, 'playbackRate', {
    get: () => rateValue,
    set(value: number) {
      rateValue = value
      log.rateWrites += 1
    },
  })
  return el as HTMLAudioElement & { log: FakeElementLog }
}

export type MeshHarness = {
  ms: FakeMediaSource
  sb: FakeSourceBuffer | null
  encoder: FakeEncoder | null
  element: HTMLAudioElement & { log: FakeElementLog }
  host: unknown
  createdUrls: string[]
  revokedUrls: string[]
  yields: number
  sourceBuffer: () => FakeSourceBuffer
}

/** Build the injected host the route runs on, with everything the rows need to inspect. */
export function meshHarness(opts?: {
  head?: Uint8Array | null
  emitHead?: boolean
  addSourceBufferThrows?: boolean
  packetMs?: number
}): MeshHarness {
  const ms = new FakeMediaSource()
  const element = fakeElement()
  const createdUrls: string[] = []
  const revokedUrls: string[] = []
  let encoder: FakeEncoder | null = null
  let yields = 0

  const host = {
    createMediaSource: () => {
      if (opts?.addSourceBufferThrows) {
        const broken = new FakeMediaSource()
        broken.addSourceBuffer = function () { throw new Error('MediaSource refuses audio/webm; codecs="opus"') }
        return broken
      }
      return ms
    },
    createObjectURL: (blob: unknown) => {
      void blob
      const url = `blob:mesh/${createdUrls.length}`
      createdUrls.push(url)
      return url
    },
    revokeObjectURL: (url: string) => { revokedUrls.push(url) },
    createEncoder: (onChunk: (c: FakeEncodedChunk) => void, onError: (e: unknown) => void) => {
      const enc = new FakeEncoder(
        (c) => onChunk(c),
        onError,
        { packetMs: opts?.packetMs ?? 20, head: opts?.head ?? null, emitHead: opts?.emitHead ?? false },
      )
      encoder = enc
      return enc
    },
    createAudioData: (init: Omit<FakeAudioData, 'copyTo'>) => ({
      ...init,
      copyTo: (buf: Float32Array) => { buf.set(init.data.subarray(0, buf.length)) },
    }),
    yield: () => { yields += 1; return new Promise<void>((r) => setTimeout(r, 0)) },
  }

  return {
    ms,
    get sb() { return ms.sourceBuffers[0] ?? null },
    get encoder() { return encoder },
    element,
    host,
    createdUrls,
    revokedUrls,
    get yields() { return yields },
    sourceBuffer: () => ms.sourceBuffers[0],
  } as unknown as MeshHarness
}

/** Let every queued microtask/timer in the harness run, N times over. */
export async function settle(times = 40): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise<void>((r) => setTimeout(r, 0))
}
