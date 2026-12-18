/**
 * The mesh route: the processed copy appended onto ONE MediaSource timeline.
 *
 * **Why it exists.** The file route (`src/lib/bakedPlayback.ts`) is the reason iOS is audible at
 * slow Speed, and its price is the seam: a chunk is a `blob:` URL written to `audio.src`, and a
 * `src` write is a load (header, decoder reset, `play()` restart). Measured on the shipped route:
 * 0.035–0.467 s of playhead lag and at most one paused sample per seam, ~11 seams per 3-minute song
 * at 0.6×. Scheduling cannot fix that — the element is being handed a new file, not a continuation.
 *
 * The mesh is what a DASH player does, with the app's own DSP in the bytes:
 *
 * - **One `src`, for the whole song.** A `MediaSource` object URL, written once. `remove()` behind
 *   the playhead bounds memory, and nothing after that first write pauses the element — so the mesh
 *   has no play-state handoff, no owed-seek discharge, no seam.
 * - **One timeline.** WebM/Opus clusters appended with monotonic timecodes (`src/lib/webm.ts`),
 *   encoded by WebCodecs from `SoftwareDspRenderer`'s output through `src/lib/meshEncode.ts`, each
 *   block placed at the sum of the packet durations before it.
 * - **One mapping, with no base.** `media = elementSeconds × rate` for the whole session. The file
 *   route's `media = chunk base + element × rate` was why every consumer of the playhead had to ask
 *   which chunk is loaded; on one timeline that question does not exist.
 *
 * **What this module owns.** The append serialization (a `SourceBuffer` accepts one append at a time
 * and answers on `updateend`; an append while updating throws), the duration policy (the song's own
 * element length, published in the init segment so the OS and the end checks are honest from the
 * first frame, and `endOfStream()` when the render is complete, which is what lets `ended` mean the
 * end of the song), the `remove()` window behind the playhead, the reset (a Speed change changes the
 * mapping, so the timeline is rebuilt from 0 with `duration = 0` — the documented MediaSource reset —
 * and the element keeps its `src`), and the render-ahead schedule inherited from the file route's
 * plan (`src/lib/bakedSong.ts`).
 *
 * **Not proven here.** No sound device on this machine (AGENTS.md: WebKit here aborts on audio), so
 * the seam disappearing, the listening comparison and every iOS claim are device-only. What
 * `src/lib/meshPlayback.test.ts` proves, on fakes that enforce the browser's rules
 * (`src/lib/testing/fakeMesh.ts`), is the contract: one `src` write, no append while updating,
 * monotonic cluster timecodes, a duration that never lies, removals that never touch the playhead,
 * an encoder fed 48 kHz 20 ms units with the pre-skip pad first, and a Speed change that rebuilds
 * the timeline without touching the element's source.
 */

import {
  planBakedSong,
  planChunksToRender,
  planSeekTarget,
  type BakedPlan,
} from './bakedSong.ts'
import {
  MESH_MIME,
  meshClustersForPackets,
  meshElementSeconds as encodeElementSeconds,
  meshEncoderConfig,
  meshMediaSeconds as encodeMediaSeconds,
  newResampleState,
  padFramesForPreSkip,
  packetDurationMs,
  resampleInterleaved,
  type MeshEncoderConfig,
  type ResampleState,
} from './meshEncode.ts'
import { SoftwareDspRenderer, type SoftwareDspSettings } from './softwareDsp.ts'
import { opusCodecPrivate, webmInitSegment, type MeshPacket } from './webm.ts'

/** Source seconds rendered per step: keeps the main thread responsive on a phone. */
const MESH_RENDER_SLICE_SEC = 0.75
/** How much played audio stays buffered. 128 kbps Opus is ~16 KB per second, so 20 s is cheap. */
const MESH_KEEP_BEHIND_SEC = 20
/** One cluster per ~6 s of timeline: small enough to append promptly, big enough to stay efficient. */
const MESH_CLUSTER_MS = 6000
/** The mesh is stereo: the app renders stereo, and stereo is the app's listening case. */
const MESH_CHANNELS = 2
/** Opus's frame quantum at 48 kHz: the unit the encoder is fed, and the unit of the timeline. */
const OPUS_FRAME_SAMPLES = 960
const MESH_SAMPLE_RATE = 48000
/** "Is this report inside the song?" — the route's own edge test for an `ended` report. */
const MESH_END_TOLERANCE_SEC = 0.75

// ---------------------------------------------------------------------------
// Structural shapes of the browser APIs, so the route is testable in Node and the real
// `MediaSource` / `SourceBuffer` / `AudioEncoder` / `AudioData` satisfy them.
// ---------------------------------------------------------------------------

type SourceBufferLike = {
  updating: boolean
  appendBuffer: (data: Uint8Array) => void
  remove: (start: number, end: number) => void
  abort: () => void
  addEventListener: (type: string, fn: () => void) => void
  removeEventListener: (type: string, fn: () => void) => void
}

type MediaSourceLike = {
  readyState: string
  duration: number | null
  start: () => void
  addSourceBuffer: (mime: string) => SourceBufferLike
  endOfStream?: () => void
  addEventListener: (type: string, fn: () => void) => void
  removeEventListener: (type: string, fn: () => void) => void
}

type EncodedChunkLike = {
  byteLength: number
  timestamp: number
  copyToBuffer: (dest: Uint8Array) => void
  close?: () => void
  metadata?: unknown
}

type EncoderLike = {
  configure: (config: MeshEncoderConfig) => void
  encode: (data: unknown) => void
  flush: () => void
  close: () => void
  queueSize?: number
  addEventListener?: (type: string, fn: () => void) => void
}

type ElementLike = {
  currentTime: number
  playbackRate: number
  paused: boolean
  src: string
  play: () => Promise<void>
  pause: () => void
}

type DecodedLike = {
  sampleRate: number
  numberOfChannels: number
  length: number
  getChannelData: (index: number) => Float32Array
}

type ContextLike = { decodeAudioData: (encoded: ArrayBuffer) => Promise<DecodedLike> }

export type MeshHost = {
  createMediaSource: () => MediaSourceLike
  createObjectURL: (source: unknown) => string
  revokeObjectURL: (url: string) => void
  createEncoder: (onChunk: (chunk: EncodedChunkLike) => void, onError: (error: unknown) => void) => EncoderLike
  createAudioData: (init: {
    format: string
    sampleRate: number
    numberOfFrames: number
    numberOfChannels: number
    timestamp: number
    data: Float32Array
  }) => unknown
  yield: () => Promise<void>
}

/**
 * The real host. Every line is feature-detected with a NAMED throw: the mesh gate
 * (`detectMeshSupport`) is what keeps this from being reached on an engine without the APIs, and a
 * named failure here is the refusal the cards print.
 */
export const meshHostDefaults: MeshHost = {
  createMediaSource: () => {
    if (typeof MediaSource !== 'function') throw new Error('MediaSource is not available')
    return new MediaSource() as unknown as MediaSourceLike
  },
  createObjectURL: (source) => URL.createObjectURL(source as Blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
  createEncoder: (onChunk, onError) =>
    new AudioEncoder({
      output: (chunk) => onChunk(chunk as unknown as EncodedChunkLike),
      error: (error) => onError(error),
    }) as unknown as EncoderLike,
  createAudioData: (init) => new AudioData(init as AudioDataInit) as unknown,
  yield: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
}

// ---------------------------------------------------------------------------
// The playhead the mesh publishes. Module-level, exactly like the file route's: `readMediaTime` is
// a module-level function that mount-only listeners call, and a value published by a render would
// be that render's snapshot, not the live route.
// ---------------------------------------------------------------------------

type ActiveMesh = { rate: number; songSec: number; spanSec: number }

let activeMesh: ActiveMesh | null = null

export function isMeshRouteLive(): boolean {
  return activeMesh !== null
}

/** The element's clock, in song seconds: `element x rate`, with no chunk base to add. */
export function meshMediaSeconds(elementSeconds: number): number {
  const raw = Number.isFinite(elementSeconds) ? Math.max(0, elementSeconds) : 0
  if (!activeMesh) return raw
  return encodeMediaSeconds(raw, activeMesh.rate)
}

/** A song position as the element understands it. */
export function meshElementSeconds(mediaSec: number): number {
  if (!activeMesh) return Number.isFinite(mediaSec) ? Math.max(0, mediaSec) : 0
  return Math.min(encodeElementSeconds(mediaSec, activeMesh.rate), activeMesh.spanSec)
}

/** The song's own length in seconds: what every end check and the OS duration compare against. */
export function meshSongSeconds(): number | null {
  return activeMesh?.songSec ?? null
}

export function meshRouteShape(): { mode: 'mse'; base: number; rate: number; songSec: number; spanSec: number } | null {
  if (!activeMesh) return null
  return { mode: 'mse', base: 0, rate: activeMesh.rate, songSec: activeMesh.songSec, spanSec: activeMesh.spanSec }
}

// ---------------------------------------------------------------------------
// The encode stream: rendered samples in, Opus packets with durations out.
// ---------------------------------------------------------------------------

/**
 * One encoder session: the resampler, the 20 ms batcher, the packet accounting, and the OpusHead.
 *
 * The head comes from the encoder's own metadata when it provides one — that head is its real
 * latency, and the `CodecPrivate` the player reads must be exactly it, so it is used VERBATIM. The
 * leading silence is padded in two steps because a head can only arrive with the encoder's first
 * output: pad the libopus delay, read the head, then top the pad up to what the head declares. Both
 * parts are silence, so the player's pre-skip drop consumes padding whichever way they land, and
 * never the song — which is the whole point of the pad.
 */
class OpusEncodeStream {
  private host: MeshHost
  private channels: 1 | 2
  private resampler: ResampleState
  private batch: Float32Array = new Float32Array(0)
  private framesFed = 0
  private packets: MeshPacket[] = []
  private encoder: EncoderLike
  private padFrames = 0
  head: Uint8Array

  constructor(host: MeshHost, channels: 1 | 2) {
    this.host = host
    this.channels = channels
    this.resampler = newResampleState(channels)
    this.head = opusCodecPrivate({ channels, sampleRate: MESH_SAMPLE_RATE })
    this.encoder = host.createEncoder(
      (chunk) => this.onChunk(chunk),
      (error) => { throw error instanceof Error ? error : new Error('the Opus encoder failed') },
    )
    this.encoder.configure(meshEncoderConfig(channels))
  }

  private onChunk(chunk: EncodedChunkLike): void {
    const fromMeta = (chunk.metadata as { decoderConfig?: { config?: { description?: Uint8Array } } } | undefined)
      ?.decoderConfig?.config?.description
    if (fromMeta && fromMeta.length >= 19) this.head = fromMeta
    const bytes = new Uint8Array(chunk.byteLength)
    chunk.copyToBuffer(bytes)
    this.packets.push({ bytes, durationMs: packetDurationMs(bytes) })
    chunk.close?.()
  }

  /** Everything the encoder was given has come out. */
  private drained(): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (!this.encoder.queueSize || this.encoder.queueSize === 0) resolve()
      }
      this.encoder.addEventListener?.('dequeue', check)
      check()
    })
  }

  private encodeUnits(units: Float32Array, frames: number): void {
    // Timestamps are microseconds on a monotonic clock: this stream's own input position.
    const timestamp = Math.round((this.framesFed / MESH_SAMPLE_RATE) * 1e6)
    const data = this.host.createAudioData({
      format: 'f32',
      sampleRate: MESH_SAMPLE_RATE,
      numberOfFrames: frames,
      numberOfChannels: this.channels,
      timestamp,
      data: units,
    })
    this.encoder.encode(data)
    this.framesFed += frames
  }

  /** The pad packets, returned by the first `encode` call.
   *
   *  They are real content on the timeline: a `CodecPrivate` head that declares a pre-skip is the
   *  player's instruction to drop that many decoded samples, so the pad is what the drop eats.
   *  Append the song's first packet instead and the player eats 80 ms of the song.
   */
  private leading: MeshPacket[] = []

  /** The pad, then the head, then the top-up. See the class notes. */
  async start(): Promise<void> {
    const first = padFramesForPreSkip(this.head, OPUS_FRAME_SAMPLES)
    await this.writeSilence(first)
    this.encoder.flush()
    await this.drained()
    // The head arrives with the encoder's first output: top the pad up to the pre-skip IT declares,
    // rounded to whole frames (`padFramesForPreSkip`), so the player's drop eats silence.
    const extra = padFramesForPreSkip(this.head, OPUS_FRAME_SAMPLES) - first
    if (extra > 0) {
      await this.writeSilence(extra)
      this.encoder.flush()
      await this.drained()
    }
    this.leading = this.packets.slice()
  }

  /**
   * The pad's own length in ms.
   *
   * The pad is real content on the timeline — clusters carry it — but the player drops it, so the
   * element's media clock runs on the AUDIBLE stream. Any question of the form "does the timeline
   * carry this song second?" must subtract it, or the route believes it is 80 ms further along than
   * the listener is.
   */
  get padMs(): number { return this.padFrames / (MESH_SAMPLE_RATE / 1000) }

  private async writeSilence(samples: number): Promise<void> {
    let left = Math.max(0, Math.floor(samples))
    while (left >= OPUS_FRAME_SAMPLES) {
      this.padFrames += OPUS_FRAME_SAMPLES
      this.encodeUnits(new Float32Array(OPUS_FRAME_SAMPLES * this.channels), OPUS_FRAME_SAMPLES)
      left -= OPUS_FRAME_SAMPLES
      if (left >= OPUS_FRAME_SAMPLES) await this.host.yield()
    }
  }

  /**
   * Render output in, this chunk's packets out.
   *
   * The resampler's state is carried across calls, so a chunk boundary cannot move a sample —
   * `src/lib/meshEncode.test.ts` proves that bit-exact. The remainder under one frame carries to the
   * next chunk, so the timeline is never quantized a frame short at every chunk.
   */
  async encode(interleaved: Float32Array, sampleRate: number): Promise<MeshPacket[]> {
    const resampled = resampleInterleaved(interleaved, this.channels, sampleRate, MESH_SAMPLE_RATE, this.resampler)
    const joined = new Float32Array(this.batch.length + resampled.length)
    joined.set(this.batch, 0)
    joined.set(resampled, this.batch.length)

    const startPacketIndex = this.packets.length
    const framesTotal = Math.floor(joined.length / this.channels)
    let at = 0
    while (framesTotal - at >= OPUS_FRAME_SAMPLES) {
      const units = joined.slice(at * this.channels, (at + OPUS_FRAME_SAMPLES) * this.channels)
      this.encodeUnits(units, OPUS_FRAME_SAMPLES)
      at += OPUS_FRAME_SAMPLES
    }
    this.batch = joined.slice(at * this.channels)

    this.encoder.flush()
    await this.drained()
    const out = this.packets.slice(startPacketIndex)
    if (this.leading.length > 0) {
      // The pad rides at the head of the timeline, in the first cluster, where the player's
      // pre-skip drop can eat it.
      out.unshift(...this.leading)
      this.leading = []
    }
    return out
  }

  close(): void {
    try { this.encoder.close() } catch { /* already gone */ }
  }
}

// ---------------------------------------------------------------------------
// The route.
// ---------------------------------------------------------------------------

export type MeshTrack = { id: string; durationSec: number }

export type MeshStatus = {
  state: 'off' | 'arming' | 'live' | 'refused'
  trackId: string | null
  reason: string | null
  encodedMs: number
  appended: number
  durationSec: number | null
  complete: boolean
  /** The fields the cards print. The mesh has no "chunk under the playhead" — its timeline is
   *  continuous — so `chunkIndex` is the last part it rendered, and `wholeFile` says the whole
   *  song is on the timeline. Same field names as `BakedStatus` on purpose: the cards speak on ONE
   *  processed-copy status, whichever shape of the route is feeding it. */
  chunkIndex: number
  chunkCount: number
  wholeFile: boolean
  renderedIndices: number[]
}

export type MeshDeps = {
  /** Asked for when the route needs it: the App builds the route before the `<audio>` node exists. */
  getAudio: () => ElementLike | null
  getBytes: (trackId: string) => Promise<ArrayBuffer>
  getSettings: () => SoftwareDspSettings
  /** The route needs an AudioContext to DECODE with — never to play through. */
  getContext: () => ContextLike | null
  /** The App's play-intent veto: a newer command, an explicit pause, a sign-out all say no. */
  canPlay: () => boolean
  /** The element's `src` is now the mesh's URL: the App records it as its cache lease. */
  onAdopt?: (url: string) => void
  onStatus?: (status: MeshStatus) => void
  host?: MeshHost
}

function settingsKeyOf(s: SoftwareDspSettings): string {
  return [
    s.rate,
    s.filter.enabled, s.filter.mode, s.filter.cutoffHz, s.filter.lowHz, s.filter.highHz,
    s.filter.q, s.filter.resonate, s.filter.blend, s.filter.clipGuard,
    s.phaser.enabled, s.phaser.minFreq, s.phaser.maxFreq, s.phaser.rate, s.phaser.depth, s.phaser.feedback,
  ].join('/')
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

/**
 * The route for one song. One instance per app: `prepare` when the player owns a song, `pump` from
 * the media clock, `seekTo` / `requestPlay` for the playhead, `release` at selection, terminal end
 * and sign-out.
 */
export class MeshPlayback {
  private deps: MeshDeps
  private host: MeshHost
  private plan: BakedPlan | null = null
  private trackId: string | null = null
  private command: number | null = null
  private state: MeshStatus['state'] = 'off'
  private refused: string | null = null
  private settingsKey: string | null = null

  private ms: MediaSourceLike | null = null
  private sb: SourceBufferLike | null = null
  private stream: OpusEncodeStream | null = null
  private url: string | null = null
  private sourceOpen = false
  private initAppended = false
  private writeQueue: Uint8Array[] = []
  private removeQueue: [number, number][] = []
  private removedTo = 0
  private appendedCount = 0
  /** Where the NEXT cluster goes on the SourceBuffer's timeline: the running sum of appended ms.
   *  `encodedMs` is the same fact under the name the status and the coverage test use. */
  private timelineMs = 0
  private get encodedMs(): number { return this.timelineMs }
  private complete = false
  private rendered = new Set<number>()
  private running = new Set<number>()
  /** The position the route owes the visitor, with the play state it was asked from. */
  private owedPosition: { media: number; play: boolean } | null = null

  private sourceOpenHandler = (): void => { void this.onSourceOpen() }

  constructor(deps: MeshDeps) {
    this.deps = deps
    this.host = deps.host ?? meshHostDefaults
  }

  get status(): MeshStatus {
    const rendered = [...this.rendered].sort((a, b) => a - b)
    return {
      state: this.state,
      trackId: this.trackId,
      reason: this.refused,
      encodedMs: this.encodedMs,
      appended: this.appendedCount,
      durationSec: this.ms ? this.ms.duration : null,
      complete: this.complete,
      chunkIndex: rendered.length > 0 ? rendered[rendered.length - 1] : 0,
      chunkCount: this.plan?.chunks.length ?? 0,
      wholeFile: this.complete,
      renderedIndices: rendered,
    }
  }

  get live(): boolean { return isMeshRouteLive() && this.state === 'live' }
  get ownedTrackId(): string | null { return this.trackId }
  get ownedCommand(): number | null { return this.command }

  /** `startPlayback` bumps the play-command generation; the route carries it to stay current. */
  adoptCommand(command: number): void { this.command = command }

  get facts(): {
    live: boolean
    mode: 'mse'
    state: MeshStatus['state']
    trackId: string | null
    encodedMs: number
    appended: number
    durationSec: number | null
    complete: boolean
    sourceSec: number
    processedSec: number
    rate: number
    /** The pre-skip pad's length: the timeline is this much longer than the audible song. */
    padMs: number
    rendered: number[]
    shape: ReturnType<typeof meshRouteShape>
  } {
    return {
      live: this.live,
      mode: 'mse',
      state: this.state,
      trackId: this.trackId,
      encodedMs: this.encodedMs,
      appended: this.appendedCount,
      durationSec: this.ms ? this.ms.duration : null,
      complete: this.complete,
      sourceSec: this.plan?.sourceSec ?? 0,
      processedSec: this.plan?.processedSec ?? 0,
      rate: this.plan?.rate ?? 1,
      padMs: this.stream?.padMs ?? 0,
      rendered: [...this.rendered].sort((a, b) => a - b),
      shape: meshRouteShape(),
    }
  }

  private element(): ElementLike | null { return this.deps.getAudio() }

  private publish(): void { this.deps.onStatus?.(this.status) }

  /**
   * Publish this route's mapping into the module-level playhead. The App's `readMediaTime` reads
   * that, so the labels, the scrubber, the lyric clock, the OS position state and every end check
   * follow the copy that is making the sound — and none of them learns which cluster is loaded.
   */
  private publishMapping(): void {
    const plan = this.plan
    activeMesh = plan && this.state === 'live'
      ? { rate: plan.rate, songSec: plan.sourceSec, spanSec: plan.processedSec }
      : null
  }

  private isCurrent(trackId: string, command: number): boolean {
    return this.trackId === trackId && this.command === command && this.plan !== null
  }

  private fail(reason: string, error?: unknown): void {
    this.refused = reason
    this.state = 'refused'
    this.publish()
    console.warn(`The mesh route is not available: ${reason}`, error ?? '')
  }

  // -------------------------------------------------------------------------
  // Arming
  // -------------------------------------------------------------------------

  prepare(track: MeshTrack, command: number, settings: SoftwareDspSettings): void {
    if (this.trackId !== track.id) this.release()
    if (!(track.durationSec > 0)) return

    const plan = planBakedSong({ sourceSec: track.durationSec, rate: settings.rate })
    if (plan.chunks.length === 0) return

    this.trackId = track.id
    this.command = command
    this.plan = plan
    this.settingsKey = settingsKeyOf(settings)
    this.refused = null
    this.state = 'arming'
    this.publishMapping()
    this.rendered.clear()
    this.running.clear()
    this.timelineMs = 0
    this.complete = false
    this.removedTo = 0
    this.initAppended = false
    this.owedPosition = null
    this.publish()

    try {
      const ms = this.host.createMediaSource()
      this.ms = ms
      ms.addEventListener('sourceopen', this.sourceOpenHandler)
      // The object URL exists before `sourceopen`: a MediaSource that never opens has a URL the
      // route must still revoke on release.
      this.url = this.host.createObjectURL(ms)
      ms.start()
    } catch (error) {
      this.fail(error instanceof Error ? error.message : 'the MediaSource could not be created', error)
    }
  }

  private async onSourceOpen(): Promise<void> {
    const ms = this.ms
    if (!ms) return
    this.sourceOpen = true
    try {
      const sb = ms.addSourceBuffer(MESH_MIME)
      this.sb = sb
      sb.addEventListener('updateend', this.updateEndHandler)
    } catch (error) {
      this.fail(error instanceof Error ? error.message : `the SourceBuffer refused ${MESH_MIME}`, error)
      return
    }

    try {
      const stream = new OpusEncodeStream(this.host, MESH_CHANNELS)
      this.stream = stream
      // The pad first, the head resolved from the encoder's own output: the init segment's
      // CodecPrivate must be the head that stream's bytes were made with.
      await stream.start()
      this.appendInit(stream.head)
    } catch (error) {
      this.fail(error instanceof Error ? error.message : 'the Opus encoder could not be started', error)
    }
  }

  private updateEndHandler = (): void => {
    this.appendedCount += 1
    if (!this.initAppended) {
      this.initAppended = true
      const audio = this.element()
      const url = this.url
      if (audio && url && audio.src !== url) {
        // The ONE src write of this route. After it, nothing pauses the element: an append is not a
        // load, and `remove()` behind the playhead is not a load.
        //
        // The guard is not cosmetic. A Speed change rebuilds the timeline on the SAME MediaSource
        // (`duration = 0`, abort, a fresh init segment), and writing the same URL again IS a load:
        // the element detaches its source, resets, and pauses — a seam manufactured out of nothing,
        // on the one route whose whole point is that there is no seam.
        audio.src = url
        audio.playbackRate = 1
        this.deps.onAdopt?.(url)
      }
      this.state = 'live'
      this.publishMapping()
      this.publish()
    }
    this.pumpWriter()
  }

  private appendInit(head: Uint8Array): void {
    const plan = this.plan
    if (!plan) return
    // The song's length is known from Jellyfin's RunTimeTicks, so the timeline declares it up front:
    // the OS sheet and every end check are honest from the first frame.
    this.writeQueue.push(webmInitSegment({
      channels: MESH_CHANNELS,
      sampleRate: MESH_SAMPLE_RATE,
      codecPrivate: head,
      durationMs: plan.processedSec * 1000,
    }))
    this.pumpWriter()
  }

  // -------------------------------------------------------------------------
  // The writer: one append at a time; `duration` only on an idle SourceBuffer.
  // -------------------------------------------------------------------------

  private desiredDurationSec(): number | null {
    const plan = this.plan
    if (!plan || !this.ms || !this.initAppended) return null
    return plan.processedSec
  }

  private pumpWriter(): void {
    const sb = this.sb
    const ms = this.ms
    if (!sb || !ms || sb.updating) return
    if (this.writeQueue.length > 0) {
      sb.appendBuffer(this.writeQueue.shift()!)
      return
    }
    if (this.removeQueue.length > 0) {
      const range = this.removeQueue.shift()!
      sb.remove(range[0], range[1])
      return
    }
    const want = this.desiredDurationSec()
    if (want !== null && Math.abs((ms.duration ?? -1) - want) > 0.0005) {
      ms.duration = want
    }
    if (this.complete && this.initAppended && ms.endOfStream && ms.readyState === 'open') {
      // The element fires `ended` at the duration only when the source says it is finished.
      ms.endOfStream()
      const plan = this.plan
      // endOfStream() sets duration to the end of the buffered range; the song's own element length
      // is the value every end check compares against, so write it after.
      if (plan && ms.duration !== plan.processedSec) ms.duration = plan.processedSec
    }
  }

  // -------------------------------------------------------------------------
  // Render → encode → append
  // -------------------------------------------------------------------------

  /**
   * Render one chunk, encode it, queue its clusters.
   *
   * The render is the file route's: the song's bytes from the app's cache layer, decoded with an
   * AudioContext used as a decoder only, `SoftwareDspRenderer` fed in slices with yields between so
   * the UI stays responsive on a phone (measured: 63.8 ms of render per audio second on the iPhone).
   */
  private async renderChunk(trackId: string, command: number, chunkIndex: number, settings: SoftwareDspSettings): Promise<void> {
    const plan = this.plan
    const stream = this.stream
    if (!plan || !stream || this.rendered.has(chunkIndex) || this.running.has(chunkIndex)) return
    const chunk = plan.chunks[chunkIndex]
    if (!chunk) return

    this.running.add(chunkIndex)
    try {
      const bytes = await this.deps.getBytes(trackId)
      if (!this.isCurrent(trackId, command)) return
      const context = this.deps.getContext()
      if (!context) throw new Error('the app has no AudioContext to decode the song with')
      const decoded = await context.decodeAudioData(bytes.slice(0))
      if (!this.isCurrent(trackId, command)) return

      const sampleRate = decoded.sampleRate
      const startSample = Math.floor(chunk.sourceStart * sampleRate)
      const endSample = Math.min(
        Math.round(plan.sourceSec * sampleRate),
        Math.floor(chunk.sourceEnd * sampleRate),
      )
      const slice = Math.max(1, Math.round(MESH_RENDER_SLICE_SEC * sampleRate))
      const left = decoded.getChannelData(0)
      const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null
      const renderer = new SoftwareDspRenderer({ ...settings, sampleRate, volume: 1 })
      const packets = await this.renderAndEncode(renderer, left, right, startSample, endSample, slice, sampleRate, trackId, command)
      if (!this.isCurrent(trackId, command)) return

      const built = meshClustersForPackets(packets, { chunkMs: MESH_CLUSTER_MS, startMs: this.timelineMs })
      for (const cluster of built.clusters) this.writeQueue.push(cluster)
      this.timelineMs += built.totalMs
      this.rendered.add(chunkIndex)
      if (this.state === 'arming') { this.state = 'live'; this.publishMapping() }
      this.publish()
      this.pumpWriter()
      // A seek asked for a position the render has now reached. The playhead is already written and
      // the timeline now carries it: nothing to hand back, because no `src` write ever paused it.
      this.finishOwedPosition()
      if (this.rendered.size >= plan.chunks.length) {
        this.complete = true
        this.publish()
        this.pumpWriter()
      }
    } catch (error) {
      if (this.isCurrent(trackId, command)) {
        this.fail(error instanceof Error ? error.message : 'the mesh render failed', error)
      }
    } finally {
      this.running.delete(chunkIndex)
    }
  }

  private async renderAndEncode(
    renderer: SoftwareDspRenderer,
    left: Float32Array,
    right: Float32Array | null,
    startSample: number,
    endSample: number,
    slice: number,
    sampleRate: number,
    trackId: string,
    command: number,
  ): Promise<MeshPacket[]> {
    const stream = this.stream
    if (!stream) return []
    const all: MeshPacket[] = []
    for (let at = startSample; at < endSample; at += slice) {
      const to = Math.min(endSample, at + slice)
      const out = renderer.push(left.subarray(at, to), right ? right.subarray(at, to) : null)
      const frames = out.left.length
      if (frames > 0) {
        all.push(...await stream.encode(this.interleave(out.left, out.right.length === out.left.length ? out.right : out.left), sampleRate))
      }
      if (!this.isCurrent(trackId, command)) return all
      // One macrotask per slice: the phone measures 63.8 ms of render per audio second, so a slice
      // is tens of milliseconds of work, and the visitor's taps get the main thread between them.
      await this.host.yield()
    }
    const tail = renderer.flush()
    if (tail.left.length > 0) {
      all.push(...await stream.encode(this.interleave(tail.left, tail.right.length === tail.left.length ? tail.right : tail.left), sampleRate))
    }
    return all
  }

  private interleave(l: Float32Array, r: Float32Array): Float32Array {
    const frames = l.length
    const out = new Float32Array(frames * MESH_CHANNELS)
    for (let i = 0; i < frames; i += 1) {
      out[i * 2] = l[i]
      out[i * 2 + 1] = r[i]
    }
    return out
  }

  // -------------------------------------------------------------------------
  // The playhead
  // -------------------------------------------------------------------------

  private finishOwedPosition(): void {
    const owed = this.owedPosition
    if (!owed) return
    if (!this.renderedUpTo(owed.media)) return
    this.writePosition(owed.media)
    if (owed.play) this.startElement()
    this.owedPosition = null
  }

  /** Does the timeline carry that song second yet? (Measured on the AUDIBLE stream: the pad is on
   *  the timeline, and the player drops it.) */
  private renderedUpTo(mediaSec: number): boolean {
    const plan = this.plan
    if (!plan) return false
    const audibleMs = this.encodedMs - (this.stream?.padMs ?? 0)
    return encodeElementSeconds(mediaSec, plan.rate) <= audibleMs / 1000 + 0.001
  }

  private writePosition(mediaSec: number): boolean {
    const plan = this.plan
    const audio = this.element()
    if (!plan || !audio) return false
    const target = clamp(encodeElementSeconds(mediaSec, plan.rate), 0, plan.processedSec)
    try {
      audio.currentTime = target
      // The element runs at 1x, always, on this route: the slowdown is in the bytes.
      audio.playbackRate = 1
      return true
    } catch {
      return false
    }
  }

  private startElement(): void {
    const audio = this.element()
    if (!audio || !this.deps.canPlay()) return
    audio.play().catch(() => {
      // An autoplay rejection is the App's to report: the play intent, the unlock hint and the
      // command guard all live there. The route's job ends at "the bytes are on the timeline and
      // the element is at the position".
    })
  }

  /**
   * Move the playhead. On the mesh this is a position write and nothing else: no chunk to find, no
   * `src` write, no pause to hand back. A position past the rendered window is asked of the render —
   * the timeline grows under it — and the play state the seek was asked from is honoured when it
   * lands.
   */
  seekTo(mediaSec: number): boolean {
    const plan = this.plan
    if (!plan || !planSeekTarget(plan, mediaSec)) return false
    const written = this.writePosition(mediaSec)
    const play = this.element()?.paused !== true
    if (written && this.renderedUpTo(mediaSec)) {
      this.owedPosition = null
      return true
    }
    this.owedPosition = { media: mediaSec, play }
    this.renderTarget(mediaSec)
    return true
  }

  /** Ask for audio at a song position. */
  requestPlay(mediaSec: number): boolean {
    const plan = this.plan
    if (!plan || !planSeekTarget(plan, mediaSec)) return false
    this.writePosition(mediaSec)
    if (this.renderedUpTo(mediaSec)) {
      this.owedPosition = null
      this.startElement()
      return true
    }
    this.owedPosition = { media: mediaSec, play: true }
    this.renderTarget(mediaSec)
    return false
  }

  private renderTarget(mediaSec: number): void {
    const plan = this.plan
    if (!plan) return
    const target = planSeekTarget(plan, mediaSec)
    if (!target) return
    void this.renderChunk(this.trackId ?? '', this.command ?? 0, target.chunkIndex, this.deps.getSettings())
  }

  /**
   * An `ended` report inside the song is a timeline the route owns, never the end of playback: the
   * duration is the song's length while the render is behind the playhead, so a stalled mid-song
   * playhead can report `ended` — and the App must not spend its reconnect budget or pop the queue
   * on it. `advanced` = back to the playhead, `waiting` = the render is running to catch up, `none`
   * = this really is the end.
   */
  boundary(mediaSec: number): 'advanced' | 'waiting' | 'none' {
    const plan = this.plan
    if (!plan) return 'none'
    if (mediaSec >= plan.sourceSec - MESH_END_TOLERANCE_SEC) return 'none'
    if (!planSeekTarget(plan, mediaSec)) return 'none'

    if (this.renderedUpTo(mediaSec)) {
      this.writePosition(mediaSec)
      this.startElement()
      this.owedPosition = null
      return 'advanced'
    }
    this.owedPosition = { media: mediaSec, play: true }
    this.renderTarget(mediaSec)
    return 'waiting'
  }

  // -------------------------------------------------------------------------
  // The periodic job
  // -------------------------------------------------------------------------

  pump(mediaSec: number): 'advanced' | 'swapped' | 'none' {
    const plan = this.plan
    if (!plan || (this.state !== 'live' && this.state !== 'arming')) return 'none'

    const settings = this.deps.getSettings()
    if (settingsKeyOf(settings) !== this.settingsKey) {
      this.applySettings(settings, mediaSec)
      return 'none'
    }

    if (!this.initAppended || !this.sourceOpen) return 'none'

    // 1. Render ahead of the playhead, inside the plan's lookahead window.
    const queue = planChunksToRender(plan, [...this.rendered], mediaSec)
    if (queue.length > 0) void this.renderChunk(this.trackId!, this.command ?? 0, queue[0], settings)

    // 2. Memory: only what is BEHIND the playhead leaves the buffer.
    const target = encodeElementSeconds(mediaSec, plan.rate) - MESH_KEEP_BEHIND_SEC
    if (target > this.removedTo + 0.5) {
      this.removeQueue.push([this.removedTo, target])
      this.removedTo = target
    }

    this.pumpWriter()
    return 'none'
  }

  /**
   * A DSP change, applied to the mesh.
   *
   * A filter / Q / blend / phaser move does not change the mapping: the timeline keeps growing and
   * the new numbers take over at the next appended cluster — with no seam at that handover, which is
   * the point of the mesh (the file route pays a seam there, by design, because a chunk is a file).
   *
   * A Speed change changes the mapping itself (`media = element x rate`, and the timeline is
   * `1 / rate` longer than the song), so the timeline is rebuilt from 0 and the playhead is
   * re-anchored. `duration = 0` is the documented MediaSource reset: it clears every buffered range
   * and the element keeps its `src`.
   */
  applySettings(settings: SoftwareDspSettings, playhead: number): void {
    const plan = this.plan
    this.settingsKey = settingsKeyOf(settings)
    if (!plan) return
    if (Math.abs(settings.rate - plan.rate) < 0.001) return

    this.stream?.close()
    this.stream = null
    this.writeQueue = []
    this.removeQueue = []
    this.sb?.abort()
    if (this.ms && this.ms.readyState !== 'closed') this.ms.duration = 0
    this.initAppended = false
    this.rendered.clear()
    this.running.clear()
    this.timelineMs = 0
    this.removedTo = 0
    this.complete = false
    this.owedPosition = null

    const next = planBakedSong({ sourceSec: plan.sourceSec, rate: settings.rate })
    this.plan = next
    this.state = 'arming'
    this.publishMapping()
    this.publish()
    void this.rebuild(settings, playhead)
  }

  private async rebuild(settings: SoftwareDspSettings, playhead: number): Promise<void> {
    const ms = this.ms
    const sb = this.sb
    const trackId = this.trackId
    const command = this.command ?? 0
    if (!ms || !sb || !trackId) return
    if (ms.readyState === 'closed') {
      this.fail('the MediaSource closed mid-song; the mesh cannot rebuild its timeline')
      return
    }
    try {
      const stream = new OpusEncodeStream(this.host, MESH_CHANNELS)
      this.stream = stream
      await stream.start()
      this.appendInit(stream.head)
      this.writePosition(playhead)
      this.state = 'live'
      this.publishMapping()
      this.publish()
      void this.renderChunk(trackId, command, 0, settings)
    } catch (error) {
      this.fail(error instanceof Error ? error.message : 'the mesh timeline could not be rebuilt', error)
    }
  }

  // -------------------------------------------------------------------------
  // Letting go
  // -------------------------------------------------------------------------

  release(): void {
    this.stream?.close()
    this.stream = null
    if (this.sb) {
      try { this.sb.removeEventListener('updateend', this.updateEndHandler) } catch { /* nothing installed */ }
      try { this.sb.abort() } catch { /* nothing to abort */ }
      this.sb = null
    }
    if (this.ms) {
      try { this.ms.removeEventListener('sourceopen', this.sourceOpenHandler) } catch { /* nothing installed */ }
      this.ms = null
    }
    if (this.url) {
      this.host.revokeObjectURL(this.url)
      this.url = null
    }
    this.writeQueue = []
    this.removeQueue = []
    this.plan = null
    this.trackId = null
    this.command = null
    this.settingsKey = null
    this.refused = null
    this.state = 'off'
    this.sourceOpen = false
    this.initAppended = false
    this.appendedCount = 0
    this.timelineMs = 0
    this.removedTo = 0
    this.complete = false
    this.rendered.clear()
    this.running.clear()
    this.owedPosition = null
    activeMesh = null
    this.publish()
  }
}