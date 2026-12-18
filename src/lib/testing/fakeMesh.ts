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

/**
 * The cluster's `Timecode` in ms, read straight out of the appended bytes.
 *
 * The fake needs this for one measured engine fact: Blink answers a `duration` write with
 * `max(the number written, the buffered end)`, so a route that compares "did my write land?" against
 * the value it just wrote never settles. Only the cluster id and its timecode element are read —
 * `src/lib/webm.test.ts` walks these bytes in full.
 */
/**
 * Every cluster in these bytes, as the element sees it: `[timecode ms, timecode + the packets it
 * carries]`. Read out of the appended bytes with an EBML walk (`Cluster` `1f 43 b6 75`, its
 * `Timecode` `e7`, its `SimpleBlock`s `a3`), because a fake that reports a buffered window the app
 * invented itself cannot catch the app looping on a `duration` write or writing a position the engine
 * clamps. `src/lib/webm.test.ts` walks the same bytes in full.
 */
function clusterSpansOf(bytes: Uint8Array): Array<[number, number]> {
  const CLUSTER = [0x1f, 0x43, 0xb6, 0x75]
  const TIMECODE = 0xe7
  const SIMPLE_BLOCK = 0xa3
  const out: Array<[number, number]> = []
  for (let at = 0; at + 4 <= bytes.length; at += 1) {
    let isCluster = true
    for (let k = 0; k < 4; k += 1) if (bytes[at + k] !== CLUSTER[k]) { isCluster = false; break }
    if (!isCluster) continue
    let p = at + 4 + vintLength(bytes[at + 4])
    let timecodeMs = 0
    let blocks = 0
    while (p < bytes.length) {
      const lead = bytes[p]
      let idBytes = 0
      for (let m = 1; m <= 4; m += 1) { if (lead & (0x80 >> (m - 1))) { idBytes = m; break } }
      if (idBytes === 0) break
      let id = 0
      for (let m = 0; m < idBytes; m += 1) id = id * 256 + bytes[p + m]
      p += idBytes
      const sizeLen = vintLength(bytes[p])
      const size = readVintNumber(bytes, p)
      p += sizeLen
      if (id === TIMECODE) {
        let v = 0
        for (let m = 0; m < size; m += 1) v = v * 256 + bytes[p + m]
        timecodeMs = v
      }
      // One block = one 20 ms Opus packet: `FakeEncoder.packetMs`, one block per packet.
      if (id === SIMPLE_BLOCK) blocks += 1
      p += size
    }
    out.push([timecodeMs, timecodeMs + blocks * 20])
  }
  return out
}

/** EBML vint: the leading zeros say how many bytes follow. */
function vintLength(lead: number): number {
  for (let m = 1; m <= 8; m += 1) if (lead & (0x80 >> (m - 1))) return m
  return 1
}

function readVintNumber(bytes: Uint8Array, at: number): number {
  const len = vintLength(bytes[at])
  let v = bytes[at] & (0xff >> len)
  for (let m = 1; m < len; m += 1) v = v * 256 + bytes[at + m]
  return v
}

/** One buffered span, in seconds, as the element reports it. */
export type FakeRange = { start: number; end: number }

export class FakeSourceBuffer extends FakeEvents {
  updating = false
  appended: Uint8Array[] = []
  removed: [number, number][] = []
  appendRejected = 0
  removeRejected = 0
  /** Every appended cluster's span, in seconds: `[cluster timecode end, + its blocks]`. */
  /**
   * The buffered window the element reports: every appended cluster, with `remove(start, end)`
   * applied. A `remove` that SPLITS a cluster's span is the shape the mesh's rolling trim produces.
   */
  ranges(): FakeRange[] {
    const out: FakeRange[] = []
    for (const bytes of this.appended) {
      for (const [fromMs, toMs] of clusterSpansOf(bytes)) out.push({ start: fromMs / 1000, end: toMs / 1000 })
    }
    // Removals cut the timeline exactly as `remove(start, end)` does in the engine.
    for (const [from, to] of this.removed) {
      for (const r of out) {
        if (to <= r.start || from >= r.end) continue
        if (from <= r.start && to >= r.end) { r.start = r.end = 0; continue }
        if (from <= r.start) {
          r.start = to
        } else if (to >= r.end) {
          r.end = from
        } else {
          // A removal that lands INSIDE a span splits it — `remove(start, end)` in the engine.
          out.push({ start: to, end: r.end })
          r.end = from
        }
      }
    }
    return out.filter((r) => r.end > r.start)
  }
  /**
   * The highest cluster timecode this buffer was given, in seconds — the number Blink compares a
   * `duration` write against (`max(written, buffered end)`). It is read out of the appended bytes
   * with an EBML walk (`cluster` id `1f 43 b6 75`, then its `Timecode` `e7`), because a fake that
   * reports a duration the app invented itself cannot catch the app looping on a write.
   */
  highestBufferedEnd(): number {
    let end = 0
    for (const bytes of this.appended) {
      for (const [, toMs] of clusterSpansOf(bytes)) end = Math.max(end, toMs / 1000)
    }
    return end
  }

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

/**
 * The two shapes of appendable source a browser exposes, and they open in DIFFERENT ways:
 *
 * - `plain` — Blink's `MediaSource` and Safari's. It has **no `start()` at all** (measured in
 *   Chromium 149 through the app: the route's `ms.start()` threw `e.start is not a function`, so
 *   every song fell back to the file route). It becomes `open` when a media element loads its
 *   object URL: the `src` write IS the open.
 * - `managed` — `ManagedMediaSource` (Safari 17.4+): the load is deferred until the app calls
 *   `startStreaming()`.
 *
 * A route that calls `start()` works in a fake that invents it, and is dead on the engine the app
 * ships to. So the fake's DEFAULT is the plain shape.
 */
export type FakeMediaSourceShape = 'plain' | 'managed'

/** The three answers an engine gives about reading an `EncodedAudioChunk`'s bytes. */
export type FakeCopyMethod = 'copyTo' | 'copyToBuffer' | 'none'

export class FakeMediaSource extends FakeEvents {
  readyState: 'closed' | 'open' | 'ended' = 'closed'
  /** Every write to `duration`, in order: a reset writes 0, growth writes the rendered length. */
  durationWrites: number[] = []
  sourceBuffers: FakeSourceBuffer[] = []
  /** `ManagedMediaSource.startStreaming()` calls. The plain source has no such method. */
  startStreamingCalls = 0
  /** How many times the element loaded this source's URL: on the plain shape, that IS the open. */
  elementLoads = 0
  endOfStreamCalls = 0
  mimeAsked: string | null = null
  /** `false` stands in for an engine whose source never opens. */
  opensFromElement = true
  startStreaming: (() => void) | undefined = undefined

  constructor(shape: FakeMediaSourceShape = 'plain') {
    super()
    // Only the plain shape opens when the element loads the URL; `ManagedMediaSource` defers the
    // load until the app calls `startStreaming()`.
    this.opensFromElement = shape === 'plain'
    if (shape === 'managed') {
      this.startStreaming = () => {
        this.startStreamingCalls += 1
        this.open()
      }
    }
  }

  /** The element assigned this source's object URL to its `src`. */
  loadedByElement() {
    this.elementLoads += 1
    if (this.opensFromElement) this.open()
  }

  private open(): void {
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

  /** Every write attempt with the readyState it was made in — the order is load-bearing. */
  durationWritesAt: { value: number; readyState: 'closed' | 'open' | 'ended' }[] = []

  /** Make every duration write throw: the shape of a browser that refuses the timeline length. */
  refuseDurationWrites = false

  /**
   * Blink reports `max(the number written, the highest buffered end)` (`diag-mesh.cjs` on the app's own
   * route: 20 s written, ranges [0, 20.64], `ms.duration` reading **20.64**). A route that compares
   * "is the duration the one I want?" therefore never settles — it wrote the same number 20 times in
   * one song. The clamp lives in the fake so the row can catch that loop.
   */
  get duration(): number | null {
    let end = 0
    for (const sb of this.sourceBuffers) end = Math.max(end, sb.highestBufferedEnd())
    return this._duration === null ? null : Math.max(this._duration, end)
  }

  set duration(value: number | null) {
    const at = this.readyState
    if (value !== null) {
      this.durationWrites.push(value)
      this.durationWritesAt.push({ value, readyState: at })
    }
    // The browser's rule, measured in the probe's `mseOpened` row: writing `duration` in the
    // `closed` state throws, so the route writes it only on an open source.
    if (at === 'closed') throw new Error('setting duration throws in the closed state')
    // Measured in Chromium 149 (`/tmp/opencode/pw/mse-mesh-play.cjs`, cadence row): the write AFTER
    // `endOfStream()` answers `InvalidStateError` — the `ended` state refuses it. The duration has to
    // be written BEFORE the source is closed.
    if (at === 'ended') throw new Error('InvalidStateError: setting duration throws in the ended state')
    if (this.refuseDurationWrites) throw new Error('InvalidStateError: the timeline length was refused')
    this._duration = value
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

/**
 * The shape `EncodedAudioChunk` presents. The bytes are read through a copy method — and **which one
 * exists is an engine fact**: Chromium 149 has `copyTo` and no `copyToBuffer`, the older spelling is
 * `copyToBuffer`. `isKey` is likewise not universal (Chromium 149 exposes `type: 'key'`).
 */
export type FakeEncodedChunk = {
  byteLength: number
  duration: number | null
  timestamp: number
  type?: string
  isKey?: boolean
  copyTo?: (dest: Uint8Array) => void
  copyToBuffer?: (dest: Uint8Array) => void
  close: () => void
  metadata?: unknown
}

/**
 * The fake encoder: one packet per `AudioData`, 20 ms each (a 20 ms Opus packet is TOC 0x0b =
 * code 0, config 3, stereo).
 *
 * **The delivery order is the Chromium order, measured** (`/tmp/opencode/pw/mse-encode-order.cjs`):
 * `AudioEncoder.queueSize` is **not a number in Chromium 149** (`typeof enc.queueSize === "undefined"`,
 * printed by the probe's bisect), so a route that waits for "the queue reported empty" is waiting on
 * `undefined` — it resolves on the spot and reads a packet list the engine has not filled yet. The
 * output arrives only by the time the **`flush()` promise** resolves, which is what this fake ships:
 * `queueSize` is absent unless a row opts in, and `flush()` returns a promise that settles once every
 * queued `output` callback has run. A route that trusts the queue reads ZERO packets here, exactly as
 * `diag-mesh.cjs` shows it reading zero clusters in a real browser.
 */
export class FakeEncoder extends FakeEvents {
  config: Record<string, unknown> | null = null
  inputs: FakeAudioData[] = []
  /** Every chunk the engine handed the route, verbatim: the rows read its shape off this. */
  chunks: FakeEncodedChunk[] = []
  closed = 0
  flushCalls = 0
  /** Chromium: absent. `reportQueueSize: true` gives the engine that exposes it. */
  queueSize: number | undefined = undefined
  /**
   * Chromium 149 hands out NOTHING until `flush()` is called — the same run recorded 4 `encode()`
   * calls, `dequeue`, then outputs 1–5, then the flush promise resolving. `false` is an engine that
   * outputs as it goes.
   */
  outputOnFlush: boolean
  packetMs: number
  head: Uint8Array | null
  emitHead: boolean
  /** Which copy method this engine's `EncodedAudioChunk` exposes. */
  copyMethod: FakeCopyMethod
  /** An engine whose encoder accepts every AudioData and never hands out a packet. */
  emitsPackets: boolean
  private onChunkFn: (chunk: FakeEncodedChunk) => void
  private onErrorFn: (e: unknown) => void

  constructor(
    onChunk: (chunk: FakeEncodedChunk) => void,
    onError: (e: unknown) => void,
    opts?: {
      packetMs?: number
      head?: Uint8Array | null
      emitHead?: boolean
      copyMethod?: FakeCopyMethod
      emitsPackets?: boolean
      /** An engine that DOES expose `queueSize` (not Chromium 149). */
      reportQueueSize?: boolean
      /** False = an engine that outputs as it goes, not at flush. */
      outputOnFlush?: boolean
    },
  ) {
    super()
    this.onChunkFn = onChunk
    this.onErrorFn = onError
    this.packetMs = opts?.packetMs ?? 20
    this.head = opts?.head ?? null
    this.emitHead = opts?.emitHead ?? false
    this.copyMethod = opts?.copyMethod ?? 'copyTo'
    this.emitsPackets = opts?.emitsPackets ?? true
    this.reportQueueSize = opts?.reportQueueSize === true
    this.outputOnFlush = opts?.outputOnFlush !== false
  }
  reportQueueSize: boolean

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
    this.pending += 1
    if (this.reportQueueSize && this.queueSize !== undefined) this.queueSize += 1
    // The silent encoder: the input is accepted, the queue drains, and NO chunk ever arrives. This
    // is the shape an engine takes when it accepts the config and never outputs — the app then has
    // an init segment, no clusters, and an element with a duration it cannot reach.
    if (!this.emitsPackets) {
      this.pendingSilent += 1
      if (!this.outputOnFlush) queueMicrotask(() => this.settleOne())
      return
    }
    const ms = this.packetMs
    const packet = Uint8Array.from([0x0b, 1, 2, 3, 4, 5])
    const metadata = this.meta()
    if (metadata) this.headSent = true
    // The bytes are handed over by a copy method, and which method the engine names is a measured
    // difference between builds. Chromium 149's `EncodedAudioChunk` carries `copyTo` and NO
    // `copyToBuffer` (`hasCopy: "undefined"`, measured in `/tmp/opencode/pw/mse-encode.cjs`); the
    // older spelling is `copyToBuffer`. A route that assumes one of the two is a silent encoder on
    // the other, so the fake ships the Chromium shape by default.
    const copy = (dest: Uint8Array) => { dest.set(packet.subarray(0, dest.length)) }
    const copyShape = this.copyMethod === 'copyToBuffer'
      ? { copyToBuffer: copy }
      : this.copyMethod === 'copyTo'
        ? { copyTo: copy }
        : {}
    const chunk = {
      byteLength: packet.length,
      // Microseconds, the engine's unit: `EncodedAudioChunk.duration` is 20000 for a 20 ms packet.
      duration: ms * 1000,
      timestamp: data.timestamp,
      type: 'key',
      ...copyShape,
      close: () => {},
      ...(metadata ? { metadata } : {}),
    }
    this.chunks.push(chunk)
    this.queued.push(chunk)
    if (!this.outputOnFlush) queueMicrotask(() => this.deliver(chunk))
  }

  /** Inputs accepted and not yet handed to the `output` callback. */
  private queued: FakeEncodedChunk[] = []
  private pending = 0
  private pendingSilent = 0

  private deliver(chunk: FakeEncodedChunk) {
    this.onChunkFn(chunk)
    this.pending -= 1
    this.afterDrain()
  }

  private settleOne() {
    this.pendingSilent -= 1
    this.afterDrain()
  }

  private afterDrain() {
    if (this.queueSize !== undefined && this.queueSize > 0) this.queueSize -= 1
    if (this.pending === 0 && this.pendingSilent === 0) this.emit('dequeue')
  }

  /**
   * The flush promise. In the spec — and in Chromium 149, measured — it settles AFTER the pending
   * `output` callbacks have run. With `queueSize` absent from the engine, that is the ONLY signal a
   * route has that the packets are in its hands.
   */
  flush(): Promise<void> {
    this.flushCalls += 1
    return new Promise<void>((resolve) => {
      queueMicrotask(() => {
        const list = this.queued
        this.queued = []
        for (const c of list) this.deliver(c)
        const silent = this.pendingSilent
        this.pendingSilent = 0
        this.pending -= silent
        if (this.queueSize !== undefined) this.queueSize = 0
        if (this.pending === 0) this.emit('dequeue')
        resolve()
      })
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

export function fakeElement(opts?: {
  /** Stands in for the browser's rule that a `src` write starts a load — on a plain `MediaSource`,
   *  that load is what fires `sourceopen`. */
  onSrc?: (value: string) => void
  /**
   * The element's seekable ranges, supplied by the source it is playing.
   *
   * Measured in Chromium (`probe-baked-app.cjs` case E): a `currentTime` write PAST the appended
   * bytes does not land where you asked — the engine clamps the seek to its own buffered end (ask for
   * element second 20 on a timeline carrying 1.5 s and the element reads 1.5). A route tested against
   * an element that accepts every position writes seeks the real player answers with a jump back.
   */
  seekable?: () => { start: number; end: number } | null
}): HTMLAudioElement & { log: FakeElementLog } {
  const log: FakeElementLog = { srcWrites: 0, playCalls: 0, pauseCalls: 0, rateWrites: 0 }
  // Backing values live in the closure: an accessor that reads its own property recurses.
  let srcValue = ''
  let rateValue = 1
  let position = 0
  /** Every position write the route asked for, before the engine's clamp: the rows read the clamp off
   *  the difference between this list and `currentTime`. */
  const positionWrites: number[] = []
  const el = {
    log,
    positionWrites,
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
      opts?.onSrc?.(value)
    },
  })
  Object.defineProperty(el, 'currentTime', {
    get: () => position,
    set(value: number) {
      positionWrites.push(value)
      const range = opts?.seekable?.() ?? null
      position = range === null ? value : Math.min(Math.max(value, range.start), range.end)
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
  /** Which copy method the engine's `EncodedAudioChunk` exposes. Default `copyTo` (Chromium 149). */
  copyMethod?: FakeCopyMethod
  /** `ManagedMediaSource` instead of the plain `MediaSource` (which has no `start()`). */
  managed?: boolean
  /** A source that never fires `sourceopen`, whatever the route does. */
  sourceOpenNever?: boolean
  /** Fire the route's arm timers early, so a "never opened" row measures without sleeping. */
  fastTimers?: boolean
  /** Every `duration` write throws — a browser that refuses the timeline length. */
  refuseDurationWrites?: boolean
  /** The engine's `AudioEncoder` accepts every frame and never emits a packet. */
  encoderSilent?: boolean
  /** An engine that exposes `queueSize` (Chromium 149 does NOT — measured). */
  reportQueueSize?: boolean
  /** False = an engine that outputs as it goes. Default: Chromium's flush-driven delivery. */
  outputOnFlush?: boolean
}): MeshHarness {
  const ms = new FakeMediaSource(opts?.managed ? 'managed' : 'plain')
  ms.refuseDurationWrites = opts?.refuseDurationWrites === true
  if (opts?.sourceOpenNever) ms.opensFromElement = false
  const createdUrls: string[] = []
  const element = fakeElement({
    onSrc: (value) => { if (createdUrls.includes(value)) ms.loadedByElement() },
    // The element's seekable window IS the source buffer's appended bytes, so a `currentTime` write
    // past them is clamped exactly as Chromium answers it.
    seekable: () => {
      let start: number | null = null
      let end: number | null = null
      for (const sb of ms.sourceBuffers) {
        for (const r of sb.ranges()) {
          start = start === null ? r.start : Math.min(start, r.start)
          end = end === null ? r.end : Math.max(end, r.end)
        }
      }
      return start === null || end === null ? null : { start, end }
    },
  })
  const revokedUrls: string[] = []
  let encoder: FakeEncoder | null = null
  let yields = 0

  const host = {
    createMediaSource: () => {
      if (opts?.addSourceBufferThrows) {
        // The engine has a MediaSource that refuses the container when asked for a SourceBuffer.
        // Mutate the harness's own source: the element's `src` write opens THAT object, which is
        // where the refusal is discovered.
        ms.addSourceBuffer = function () { throw new Error('MediaSource refuses audio/webm; codecs="opus"') }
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
        {
        packetMs: opts?.packetMs ?? 20,
        head: opts?.head ?? null,
        emitHead: opts?.emitHead ?? false,
        copyMethod: opts?.copyMethod ?? 'copyTo',
        emitsPackets: opts?.encoderSilent !== true,
        reportQueueSize: opts?.reportQueueSize === true,
        outputOnFlush: opts?.outputOnFlush !== false,
      },
      )
      encoder = enc
      return enc
    },
    createAudioData: (init: Omit<FakeAudioData, 'copyTo'>) => ({
      ...init,
      copyTo: (buf: Float32Array) => { buf.set(init.data.subarray(0, buf.length)) },
    }),
    yield: () => { yields += 1; return new Promise<void>((r) => setTimeout(r, 0)) },
    armTimer: (fn: () => void, ms: number) => {
      const id = setTimeout(fn, opts?.fastTimers ? 1 : ms)
      return () => clearTimeout(id)
    },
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
