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
/**
 * How close to the song's end the playhead must be before the route closes its MediaSource.
 *
 * `endOfStream()` is a one-way door: Chromium 149 puts the object in the `ended` state, and the state
 * refuses `ms.duration` writes (`/tmp/opencode/pw/mse-mesh-play.cjs`: `duration threw: InvalidStateError`).
 * The route needs an OPEN source for a Speed change, because its rebuild is the documented reset
 * `duration = 0`. Closing on "the render is finished" therefore killed a mid-song Speed change; closing
 * only when the playhead is within this distance of the end keeps the reset legal and still arrives
 * before the element reaches the appended end (measured: 0 backwards steps, 0 stalls, `ended` fires).
 */
const MESH_END_TAIL_SEC = 5
/** One cluster per ~6 s of timeline: small enough to append promptly, big enough to stay efficient. */
const MESH_CLUSTER_MS = 6000
/** The mesh is stereo: the app renders stereo, and stereo is the app's listening case. */
const MESH_CHANNELS = 2
/** Opus's frame quantum at 48 kHz: the unit the encoder is fed, and the unit of the timeline. */
const OPUS_FRAME_SAMPLES = 960
const MESH_SAMPLE_RATE = 48000
/** "Is this report inside the song?" — the route's own edge test for an `ended` report. */
const MESH_END_TOLERANCE_SEC = 0.75

/**
 * How long the route waits for `sourceopen` before it calls the engine a dead timeline.
 *
 * The plain `MediaSource` opens when the element loads the object URL, so on a healthy engine this is
 * a fraction of a second. A source that never opens leaves the app silent with a card saying
 * "processing", and the facade's fallback needs a NAMED refusal to run on — this is it.
 */
export const MESH_SOURCE_OPEN_MS = 4000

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
  /**
   * `ManagedMediaSource` only: the app tells it to start streaming. The plain `MediaSource` has
   * **neither this nor `start()`** — it opens when a media element loads its object URL.
   */
  startStreaming?: () => void
  /** WebKit's legacy appendable source had `start()`. Feature-detected, never assumed. */
  start?: () => void
  addSourceBuffer: (mime: string) => SourceBufferLike
  endOfStream?: () => void
  addEventListener: (type: string, fn: () => void) => void
  removeEventListener: (type: string, fn: () => void) => void
}

type EncodedChunkLike = {
  byteLength: number
  timestamp: number
  /** The packet's own length in MICROSECONDS, when the engine reports one. The timeline unit. */
  duration?: number
  /**
   * The bytes come out through a copy method, and **which one the engine names is a measured
   * difference**: Chromium 149's `EncodedAudioChunk` has `copyTo` and NO `copyToBuffer`
   * (`/tmp/opencode/pw/mse-encode.cjs`, `hasCopy: "undefined"`); the older spelling is
   * `copyToBuffer`. Neither is a refusal — see `OpusEncodeStream.onChunk`.
   */
  copyTo?: (dest: Uint8Array) => void
  copyToBuffer?: (dest: Uint8Array) => void
  close?: () => void
  metadata?: unknown
}

type EncoderLike = {
  configure: (config: MeshEncoderConfig) => void
  encode: (data: unknown) => void
  /** The engines that implement flush return a PROMISE (measured in Chromium 149). */
  flush: () => unknown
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
  /**
   * Arm a deadline and get back the cancel. Injected so the Node contract can measure a source that
   * never opens without sleeping four seconds.
   */
  armTimer: (fn: () => void, ms: number) => () => void
}

/**
 * The real host. Every line is feature-detected with a NAMED throw: the mesh gate
 * (`detectMeshSupport`) is what keeps this from being reached on an engine without the APIs, and a
 * named failure here is the refusal the cards print.
 */
export const meshHostDefaults: MeshHost = {
  createMediaSource: () => {
    // `ManagedMediaSource` first where it exists (Safari 17.4+): it defers the load to
    // `startStreaming()`, which is what a locked screen wants. The plain `MediaSource` is the Blink
    // shape and the one that has NO `start()` — see `prepare`. Both are read off `globalThis`,
    // because the DOM types do not agree with the engines about which of them exist.
    const globals = globalThis as unknown as Record<string, unknown>
    const managed = globals.ManagedMediaSource
    if (typeof managed === 'function') {
      return new (managed as new () => unknown)() as unknown as MediaSourceLike
    }
    const plain = globals.MediaSource
    if (typeof plain !== 'function') throw new Error('MediaSource is not available')
    return new (plain as new () => unknown)() as unknown as MediaSourceLike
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
  armTimer: (fn, ms) => {
    const id = setTimeout(fn, ms)
    return () => clearTimeout(id)
  },
}

// ---------------------------------------------------------------------------
// The playhead the mesh publishes. Module-level, exactly like the file route's: `readMediaTime` is
// a module-level function that mount-only listeners call, and a value published by a render would
// be that render's snapshot, not the live route.
// ---------------------------------------------------------------------------

/**
 * The mapping the App's single playhead reads while this route owns the element.
 *
 * `padSec` is the leading silence the route put on the timeline for the codec's pre-skip and its own
 * lookahead. The player DROPS those samples, so the element's clock counts a head the listener never
 * hears: `media = (elementSeconds − padSec) × rate`. Publish it without the pad and every consumer of
 * the playhead — both labels, the scrubber, the lyric reveal, the OS position, every end check —
 * leads the listener by `padSec × rate` (80-190 ms of song: the words arrive early).
 *
 * `held()` is the scrub gap. A MediaSource CLAMPS a `currentTime` write to its seekable ranges, so
 * asking for element second 20 on a timeline carrying 3 s answers 3, and a playhead read back from
 * that element reports the scrub as undone. While the route owes a position the timeline has not
 * reached, the playhead reports the ASKED song second — the rule the App already applies across a
 * reconnect gap, where the clock reports the checkpoint and not the replacement stream at zero.
 */
type ActiveMesh = {
  rate: number
  songSec: number
  spanSec: number
  padSec: number
  held: () => number | null
}

let activeMesh: ActiveMesh | null = null

export function isMeshRouteLive(): boolean {
  return activeMesh !== null
}

/** The element's clock, in song seconds: `element x rate`, with no chunk base to add. */
export function meshMediaSeconds(elementSeconds: number): number {
  const raw = Number.isFinite(elementSeconds) ? Math.max(0, elementSeconds) : 0
  if (!activeMesh) return raw
  const held = activeMesh.held()
  if (held !== null) return held
  // The pad is on the timeline and off the listener's ears.
  return encodeMediaSeconds(Math.max(0, raw - activeMesh.padSec), activeMesh.rate)
}

/** A song position as the element understands it. */
export function meshElementSeconds(mediaSec: number): number {
  if (!activeMesh) return Number.isFinite(mediaSec) ? Math.max(0, mediaSec) : 0
  return Math.min(encodeElementSeconds(mediaSec, activeMesh.rate) + activeMesh.padSec, activeMesh.spanSec)
}

/** The song's own length in seconds: what every end check and the OS duration compare against. */
export function meshSongSeconds(): number | null {
  return activeMesh?.songSec ?? null
}

export function meshRouteShape(): { mode: 'mse'; base: number; rate: number; songSec: number; spanSec: number; padSec: number } | null {
  if (!activeMesh) return null
  return {
    mode: 'mse', base: 0, rate: activeMesh.rate, songSec: activeMesh.songSec,
    spanSec: activeMesh.spanSec, padSec: activeMesh.padSec,
  }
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

  constructor(host: MeshHost, channels: 1 | 2, config?: MeshEncoderConfig) {
    this.host = host
    this.channels = channels
    this.resampler = newResampleState(channels)
    this.head = opusCodecPrivate({ channels, sampleRate: MESH_SAMPLE_RATE })
    this.encoder = host.createEncoder(
      (chunk) => this.onChunk(chunk),
      (error) => { throw error instanceof Error ? error : new Error('the Opus encoder failed') },
    )
    this.encoder.configure(config ?? meshEncoderConfig(channels))
  }

  private onChunk(chunk: EncodedChunkLike): void {
    const fromMeta = (chunk.metadata as { decoderConfig?: { config?: { description?: Uint8Array } } } | undefined)
      ?.decoderConfig?.config?.description
    if (fromMeta && fromMeta.length >= 19) this.head = fromMeta
    // The copy method is feature-detected because the engine decides it. Calling the one the build
    // lacks THROWS INSIDE the encoder's own callback, and that is the shape the failure took in real
    // Chromium: the app produced the init segment, no clusters, an element paused at 0 with `ended`
    // on it, and `e.copyToBuffer is not a function` as a pageerror. An engine with NEITHER method is
    // a named refusal, so the facade hands the song to the file route.
    const bytes = new Uint8Array(chunk.byteLength)
    if (typeof chunk.copyTo === 'function') chunk.copyTo(bytes)
    else if (typeof chunk.copyToBuffer === 'function') chunk.copyToBuffer(bytes)
    else {
      this.readFailure = 'the Opus encoder hands out chunks with neither copyTo() nor copyToBuffer() — no packet bytes to append'
      return
    }
    this.packets.push({ bytes, durationMs: packetDurationMs(bytes, chunk.duration) })
    chunk.close?.()
  }

  /**
   * The `onChunk` failure, thrown where the route is listening.
   *
   * `onChunk` runs on the encoder's callback, so a throw there is an uncaught pageerror and nothing
   * the route can name. Recording it and throwing at the next await is what turns it into the refusal
   * the cards print and the fallback runs on.
   */
  private readFailure: string | null = null

  private assertReadable(): void {
    if (this.readFailure) throw new Error(this.readFailure)
  }

  /**
   * Everything the encoder was given has come out — packets in hand, ready to read.
   *
   * **`queueSize` is not the signal.** Measured in Chromium 149 (`/tmp/opencode/pw/mse-encode-order.cjs`):
   * `typeof enc.queueSize === "undefined"` on a configured `AudioEncoder`, so "resolve when the queue
   * reports empty" resolves on the spot and the route reads a packet list the engine has not filled —
   * that is exactly what `diag-mesh.cjs` caught the app doing: the init segment appended, **zero**
   * clusters. The same run shows the signal the engine really gives: every `output` callback fires
   * **between the `flush()` call and that promise resolving** (5 packets, `dequeue` first, outputs
   * 1–5, flush resolved), so awaiting flush is what means "the bytes are here".
   *
   * `dequeue`/`queueSize` stay as the supplement for an engine that reports a real queue — an engine
   * that reports none is asked for no extra event at all, which is the shape that made the real one
   * silently read zero.
   */
  private async flushed(): Promise<void> {
    const pending = this.encoder.flush() as unknown
    if (pending && typeof (pending as Promise<void>).then === 'function') {
      // A flush rejection means the encoder is in an error state. The packet count the caller reads
      // right after is the fact the route reports, so nothing is thrown from here.
      await (pending as Promise<void>).catch(() => {})
    }
    if (typeof this.encoder.queueSize === 'number' && this.encoder.queueSize > 0) {
      await new Promise<void>((resolve) => {
        const check = () => {
          if (!this.encoder.queueSize) resolve()
        }
        this.encoder.addEventListener?.('dequeue', check)
        check()
      })
    }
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
    await this.flushed()
    // The head arrives with the encoder's first output: top the pad up to the pre-skip IT declares,
    // rounded to whole frames (`padFramesForPreSkip`), so the player's drop eats silence.
    const extra = padFramesForPreSkip(this.head, OPUS_FRAME_SAMPLES) - first
    if (extra > 0) {
      await this.writeSilence(extra)
      await this.flushed()
    }
    this.leading = this.packets.slice()
    this.assertReadable()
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

    await this.flushed()
    this.assertReadable()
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
  /**
   * The encoder config the capability gate measured as accepted (`detectMeshSupport`). The route
   * encodes with THIS and not with its preference: `AudioEncoder.isConfigSupported` refused the app's
   * CBR config in Chromium 149 and accepted the bare one, and `configure()` with a refused string is
   * an encoder that never outputs — silence with a card that says "live".
   */
  encoderConfig?: MeshEncoderConfig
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

/** The name a refused MediaSource write carries, spelled for the card that prints it. */
function writerReason(e: unknown): string {
  const err = e as { name?: string; message?: string } | null
  const name = err?.name ?? 'error'
  const message = err?.message ? ` ${err.message}` : ''
  return `${name}${message}`
}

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
  /** The playhead this route last saw, in SONG seconds: the tail gate reads it. */
  private lastMediaSec = 0
  /** A refused duration / endOfStream write, named. `null` on a source that answers. */
  private writerFailure: string | null = null
  private writeQueue: Uint8Array[] = []
  private removeQueue: [number, number][] = []
  private removedTo = 0
  private appendedCount = 0
  /** The cancel for the `sourceopen` deadline. Cleared on the open, on release, and on re-arm. */
  private cancelSourceOpenWatch: (() => void) | null = null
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
    /** A refused duration / endOfStream write, named. `null` on a source that answers. */
    writerFailure: string | null
    /** The playhead the tail gate last saw, in song seconds. */
    playheadSec: number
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
      writerFailure: this.writerFailure,
      playheadSec: this.lastMediaSec,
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
    const padSec = this.padSec
    activeMesh = plan && this.state === 'live'
      ? {
          rate: plan.rate, songSec: plan.sourceSec, spanSec: plan.processedSec + padSec, padSec,
          held: () => this.heldMediaSec(),
        }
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
    this.writerFailure = null
    this.lastMediaSec = 0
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
      // The object URL exists before the source opens: a MediaSource that never opens still has a
      // URL the route must revoke on release.
      this.url = this.host.createObjectURL(ms)
      // **The `src` write IS the open on the plain `MediaSource`.** Chromium 149 has no `start()` on
      // it — measured through the app, where `ms.start()` threw `e.start is not a function` and every
      // song fell back to the file route's seam. The plain source leaves the `closed` state when a
      // media element loads its object URL, so the write comes first in EVERY shape; only then does
      // the route ask a source that declares a start method to use it (`ManagedMediaSource` defers
      // its load to `startStreaming()`, and WebKit's legacy source had `start()`).
      this.adoptElementSource()
      if (typeof ms.startStreaming === 'function') ms.startStreaming()
      else if (typeof ms.start === 'function') ms.start()
      this.armSourceOpenWatch()
    } catch (error) {
      this.fail(error instanceof Error ? error.message : 'the MediaSource could not be created', error)
    }
  }

  /**
   * Hand the element the route's URL — the ONE `src` write this route makes.
   *
   * `audio.src = url` is a LOAD: header, decoder reset, a pause. So the write is guarded on the
   * element already holding it. A Speed change rebuilds the timeline on the SAME MediaSource
   * (`duration = 0`, abort, a fresh init segment) and the URL never changes: re-writing it there is a
   * seam manufactured out of nothing, on the one route whose whole point is that there is no seam.
   * The un-guarded case is the repair: something else took the element (a stream the app assigned),
   * so the copy has to be adopted again.
   */
  private adoptElementSource(): boolean {
    const audio = this.element()
    const url = this.url
    if (!audio || !url || audio.src === url) return false
    audio.src = url
    audio.playbackRate = 1
    this.deps.onAdopt?.(url)
    return true
  }

  /**
   * A source that never fires `sourceopen` is a refusal, not a wait. The route has already handed the
   * element its URL by now, so a silent arming would leave the app with no sound and a card that
   * says "processing" — the facade's fallback (the file route) only runs on a NAMED refusal.
   */
  private armSourceOpenWatch(): void {
    this.clearSourceOpenWatch()
    this.cancelSourceOpenWatch = this.host.armTimer(() => {
      this.cancelSourceOpenWatch = null
      const ms = this.ms
      if (!ms || this.sourceOpen || (this.state !== 'arming' && this.state !== 'live')) return
      this.fail(`the MediaSource never opened (readyState ${ms.readyState}) — no timeline to append to`)
    }, MESH_SOURCE_OPEN_MS)
  }

  private clearSourceOpenWatch(): void {
    const cancel = this.cancelSourceOpenWatch
    this.cancelSourceOpenWatch = null
    if (cancel) cancel()
  }

  private async onSourceOpen(): Promise<void> {
    const ms = this.ms
    if (!ms) return
    this.sourceOpen = true
    this.clearSourceOpenWatch()
    try {
      const sb = ms.addSourceBuffer(MESH_MIME)
      this.sb = sb
      sb.addEventListener('updateend', this.updateEndHandler)
    } catch (error) {
      this.fail(error instanceof Error ? error.message : `the SourceBuffer refused ${MESH_MIME}`, error)
      return
    }

    try {
      const stream = new OpusEncodeStream(this.host, MESH_CHANNELS, this.deps.encoderConfig)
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
      // The source is open and its init segment is in: the element is already on this URL (that
      // write is what opened a plain MediaSource), so this is normally a no-op. It is the repair path
      // for the case where something else took the element in the meantime.
      this.adoptElementSource()
      this.state = 'live'
      this.publishMapping()
      this.publish()
    }
    this.pumpWriter()
    // **The append is the moment the timeline can express a position.** A scrub onto song seconds the
    // timeline had not reached is owed a `currentTime` write, and that write is clamped by the engine
    // until the bytes covering it are appended — so the discharge belongs here, on every `updateend`,
    // not only at the end of a render. Trying it once per render is what left the app-level scrub
    // (Chromium, `probe-baked-app.cjs` case E) sitting on the clamped position: the render said
    // "done", the clusters were still queued behind it, and nothing tried the write again.
    this.finishOwedPosition()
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

  /** The leading silence on the timeline, in seconds: the head the player drops. */
  private get padSec(): number { return (this.stream?.padMs ?? 0) / 1000 }

  private desiredDurationSec(): number | null {
    const plan = this.plan
    if (!plan || !this.ms || !this.initAppended) return null
    // The timeline's OWN length, pad and the encoder's final flush frame included. This is the
    // number the engine reports anyway (`max(written, buffered end)`, measured in `diag-mesh.cjs`),
    // so declaring it is what lets the writer settle on ONE write instead of twenty.
    return Math.max(plan.processedSec + this.padSec, this.encodedMs / 1000)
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
    // The duration is the song's own element length, written while the source is OPEN. Two measured
    // refusals shape this: the write is refused in the `closed` state (`mseOpened`), and in the `ended`
    // state after `endOfStream()` (`mse-mesh-play.cjs`). A throw here runs inside an `updateend`
    // handler, so it is caught and named — an uncaught one silences the writer with the card saying
    // "live".
    const want = this.desiredDurationSec()
    // GROW ONLY. `duration` is what the element plays TO, so the route declares the song's own
    // element length and lets it stand; re-writing the same number on every `updateend` is what the
    // app-level instrument (`/tmp/opencode/pw/diag-mesh.cjs`) caught: 20 identical writes across one
    // song, because Chromium reports the element's duration as `max(duration, seekable end)` — 20.64
    // once every byte is in — so "is it equal to 20?" is never true and the writer never settles.
    // The Speed-change reset writes 0 through `resetTimeline`, and that shrink is deliberate.
    if (want !== null && ms.readyState === 'open' && want > (ms.duration ?? -1) + 0.0005) {
      try {
        ms.duration = want
      } catch (e) {
        this.writerFailure = `the timeline length ${want} s was refused: ${writerReason(e)}`
      }
    }
    if (this.canCloseSource() && ms.endOfStream && ms.readyState === 'open') {
      // The element fires `ended` at the duration only when the source says it is finished — measured:
      // without `endOfStream()` the element sat at 5.94 s of a 6.02 s timeline with `waiting`, with the
      // bytes already buffered, and never ended.
      try {
        ms.endOfStream()
      } catch (e) {
        this.writerFailure = `endOfStream was refused: ${writerReason(e)}`
      }
      // NO duration write here: `endOfStream()` moves the object to `ended`, and that state refuses the
      // write. The length was written above, in the open state, which is the value every end check and
      // the OS sheet compare against.
    }
  }

  /**
   * The song is over, not just rendered: the source closes only when the playhead is inside the tail,
   * so a Speed change anywhere in the body of the song finds an open source to reset.
   */
  private canCloseSource(): boolean {
    const plan = this.plan
    return this.complete
      && this.initAppended
      && plan !== null
      && this.lastMediaSec >= plan.sourceSec - MESH_END_TAIL_SEC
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
      // A chunk of audio that produced no packets means the encoder is silent — the engine accepted
      // the config and never hands out a chunk. Marking such a chunk rendered would take the route to
      // `state: live`, write a duration the timeline cannot back, and leave the listener in silence
      // under a card that says the song is playing. Say what is missing and hand the song to the
      // facade's file route (`AGENTS.md`: this is exactly the hole `copyToBuffer` opened in Chromium).
      if (packets.length === 0 && chunk.sourceEnd > chunk.sourceStart) {
        this.fail('the Opus encoder produced no packets for this song — the mesh timeline has nothing to append')
        return
      }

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

  /**
   * Land a position the render has now reached.
   *
   * **The write is not gated on the play intent; only the play start is.** The App asks the route to
   * land a position from `handleScrub` while the element is PAUSED (that is exactly how a scrub onto
   * un-rendered song works: pause, buffer, resume), so letting `canPlay()` veto the whole discharge
   * strands the seek forever — measured in Chromium: with the App's play gate false at the moment the
   * bytes landed, the element sat at 1.5 s while the App reported song second 12, the element never
   * moved, and `timeupdate` stopped firing so nothing re-ran the discharge. The file route keeps the
   * same separation for the same reason: it seeks the element, and only a live intent plays.
   */
  private finishOwedPosition(): void {
    const owed = this.owedPosition
    if (!owed) return
    if (!this.renderedUpTo(owed.media)) return
    const written = this.writePosition(owed.media)
    if (owed.play) this.startElement()
    if (written) this.owedPosition = null
  }

  /** Does the timeline carry that song second yet? (Measured on the AUDIBLE stream: the pad is on
   *  the timeline, and the player drops it.) */
  private renderedUpTo(mediaSec: number): boolean {
    const plan = this.plan
    if (!plan) return false
    const audibleMs = this.encodedMs - (this.stream?.padMs ?? 0)
    return encodeElementSeconds(mediaSec, plan.rate) <= audibleMs / 1000 + 0.001
  }

  /**
   * Write the element's position, and report whether it LANDED — read back from the element.
   *
   * A MediaSource clamps a `currentTime` write to its seekable ranges (measured in Chromium, and the
   * Node fake now models it: ask for 35 s on a timeline carrying 13.5 s and the element answers
   * 13.5). So "the write is issued" is not "the playhead is there", and the App's playhead is a
   * readback of this element. Reporting the readback is what keeps the owed position owed: the fill
   * in `pump` keeps appending toward it and `finishOwedPosition` writes it again once the bytes carry
   * it. Claim success on an issued write and the route marks a clamped position landed, the held
   * playhead drops, and a scrub to 60% of the bar reads as 51%.
   */
  private writePosition(mediaSec: number): boolean {
    const plan = this.plan
    const audio = this.element()
    if (!plan || !audio) return false
    const target = clamp(encodeElementSeconds(mediaSec, plan.rate) + this.padSec, 0, plan.processedSec + this.padSec)
    try {
      audio.currentTime = target
      // The element runs at 1x, always, on this route: the slowdown is in the bytes.
      audio.playbackRate = 1
    } catch {
      return false
    }
    const read = Number(audio.currentTime)
    return Number.isFinite(read) && Math.abs(read - target) < 0.05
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
    this.lastMediaSec = mediaSec
    // Only write a position the timeline can EXPRESS: past the appended bytes the element clamps the
    // seek to its own buffered end, and the app's playhead — a readback of the element — reads the
    // scrub as undone. `pump` fills the timeline toward the owed position in append order and lands
    // the write there.
    const expressible = this.renderedUpTo(mediaSec)
    const written = expressible ? this.writePosition(mediaSec) : false
    const play = this.element()?.paused !== true
    if (written) {
      this.owedPosition = null
      this.publish()
      return true
    }
    this.owedPosition = { media: mediaSec, play }
    this.publish()
    return true
  }

  /** Ask for audio at a song position. */
  requestPlay(mediaSec: number): boolean {
    const plan = this.plan
    if (!plan || !planSeekTarget(plan, mediaSec)) return false
    this.lastMediaSec = mediaSec
    if (this.renderedUpTo(mediaSec)) {
      this.owedPosition = null
      this.writePosition(mediaSec)
      this.startElement()
      this.publish()
      return true
    }
    // Not on the timeline yet: hold the playhead at the asked position and land the element when the
    // fill reaches it — a `currentTime` write past the appended bytes is clamped by the engine.
    this.owedPosition = { media: mediaSec, play: true }
    this.publish()
    return false
  }

  /** The scrub gap: a position the route owes and the timeline cannot yet express. */
  private heldMediaSec(): number | null {
    const owed = this.owedPosition
    if (!owed) return null
    return this.renderedUpTo(owed.media) ? null : owed.media
  }

  /**
   * The seek asked for a position. Nothing is rendered here.
   *
   * Rendering the chunk that contains the target is the out-of-order append the mesh cannot do:
   * `pump` owns the schedule, and it fills the timeline toward `owedPosition` in index order.
   * Keeping this a no-op is what stops a scrub from splicing the far end of the song into the
   * near end of the timeline.
   */
  private renderTarget(mediaSec: number): void {
    const plan = this.plan
    if (!plan) return
    this.lastMediaSec = mediaSec
  }

  /**
   * An `ended` report inside the song is a timeline the route owns, never the end of playback: the
   * duration is the song's length while the render is behind the playhead, so a stalled mid-song
   * playhead can report `ended` — and the App must not spend its reconnect budget or pop the queue
   * on it. `advanced` = back to the playhead, `waiting` = the render is running to catch up, `none`
   * = this really is the end.
   */
  boundary(mediaSec: number): 'advanced' | 'waiting' | 'none' {
    this.lastMediaSec = mediaSec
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
    this.lastMediaSec = mediaSec

    const settings = this.deps.getSettings()
    if (settingsKeyOf(settings) !== this.settingsKey) {
      this.applySettings(settings, mediaSec)
      return 'none'
    }

    if (!this.initAppended || !this.sourceOpen) return 'none'

    // 1. Render. Two anchors, and the mesh's own shape decides which one rules.
    //
    // The mesh timeline is APPEND-ONLY: a cluster's timecode is the running sum of the packets
    // already on it, so song second 12 lives at timeline position 12 / rate ONLY once everything
    // before it has been appended. A seek to a position the timeline has not reached therefore
    // cannot be answered by rendering the chunk that contains it — that would splice song 12 into
    // the timeline at song 2 and every byte after it would carry the wrong music. Fill the path
    // first, in index order; the lookahead window is what the playhead gets when nothing is owed.
    const owed = this.owedPosition
    const targetChunk = owed ? planSeekTarget(plan, owed.media)?.chunkIndex ?? null : null
    let nextIndex: number | null = null
    if (targetChunk !== null) {
      for (let i = 0; i <= targetChunk; i += 1) {
        if (!this.rendered.has(i) && !this.running.has(i)) { nextIndex = i; break }
      }
    }
    if (nextIndex === null) {
      const queue = planChunksToRender(plan, [...this.rendered], mediaSec)
      nextIndex = queue[0] ?? null
    }
    if (nextIndex !== null) void this.renderChunk(this.trackId!, this.command ?? 0, nextIndex, settings)

    // 2. Memory: only what is BEHIND the playhead leaves the buffer.
    const target = encodeElementSeconds(mediaSec, plan.rate) + this.padSec - MESH_KEEP_BEHIND_SEC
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

    // The reset is `duration = 0`, and that write is legal only on an OPEN source: `closed` refuses it
    // (nothing is loaded), and `ended` — the state `endOfStream()` puts the object in — refuses it too
    // (both measured in Chromium 149). A closed timeline cannot be re-mapped under the element, so say
    // so and stand down: the facade's file route takes the song from here.
    const ms = this.ms
    if (ms && ms.readyState === 'ended') {
      this.writerFailure = 'the timeline is closed (endOfStream ran): a Speed change cannot reset an ended MediaSource'
      this.refused = 'the mesh timeline is closed: Speed changes take over on the next song'
      this.state = 'refused'
      this.publishMapping()
      this.publish()
      return
    }

    this.stream?.close()
    this.stream = null
    this.writeQueue = []
    this.removeQueue = []
    this.sb?.abort()
    if (ms && ms.readyState === 'open') {
      try {
        ms.duration = 0
      } catch (e) {
        this.writerFailure = `the timeline reset was refused: ${writerReason(e)}`
      }
    }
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
      const stream = new OpusEncodeStream(this.host, MESH_CHANNELS, this.deps.encoderConfig)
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
    this.clearSourceOpenWatch()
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
    this.writerFailure = null
    this.lastMediaSec = 0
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