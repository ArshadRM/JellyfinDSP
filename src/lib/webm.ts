/**
 * WebM + Opus muxer — the byte layer of the mesh route.
 *
 * **Why this file exists.** The processed copy (`src/lib/bakedPlayback.ts`) is a sequence of FILES:
 * each chunk is a `blob:` URL written to `audio.src`, and a `src` write is a load — header, decoder
 * reset, `play()` restart. Measured on the shipped route: 0.035–0.467 s of playhead lag and up to one
 * paused sample at every seam, ~11 audible seams per 3-minute song at 0.6×. The listener hears that
 * as a breath in the music.
 *
 * A SourceBuffer is the shape a DASH player uses: **one** `src`, fragments appended with monotonic
 * timestamps, `remove()` behind the playhead. The element sees one continuous timeline, so there is
 * no boundary to hear, and the playhead mapping loses its per-chunk base (`media = elementSeconds ×
 * rate` for the whole session).
 *
 * **Why WebM/Opus and not PCM.** Measured in Chromium 149 (`dsp-stretch-probe.html`'s `mse …` rows,
 * AGENTS.md): `MediaSource.isTypeSupported` refuses every PCM-in-MP4 codec the app can write without
 * an encoder (`f321`, `ipcm`, `s16le`, `s16be`, `s241`) and accepts `audio/webm; codecs="opus"`, and
 * `AudioEncoder.isConfigSupported` accepts opus at 48 kHz stereo. So the mesh's container is WebM and
 * its codec is Opus, produced by WebCodecs on the device.
 *
 * **Layout.** `TimecodeScale` is 1e6 ns, so every timecode below is in milliseconds. A cluster carries
 * a `Timecode` (uint, ms) and `SimpleBlock`s whose timecode is a **signed 16-bit** offset from the
 * cluster — which is why a cluster cannot exceed ~32 s. Every block is flagged keyframe (Opus frames
 * are random access, and an append in `sequence` mode must begin at a keyframe), never invisible,
 * never discardable. `SampleRate` and `Duration` are Matroska **Floats** (`src/lib/ebml.ts`'s
 * extended-multiplexed encoding), not integers. The Segment uses the unknown-length marker because an
 * append stream has no known end at the time the init segment is written.
 */

import { ecmEncodeFloat64, ebmlElement, ebmlUintPayload, writeVint } from './ebml.ts'

export const WEBM_ID = {
  ebml: [0x1a, 0x45, 0xdf, 0xa3],
  ebmlVersion: [0x42, 0x86],
  ebmlReadVersion: [0x42, 0xf7],
  ebmlMaxIdLength: [0x42, 0xf2],
  ebmlMaxSizeLength: [0x42, 0xf3],
  docType: [0x42, 0x82],
  docTypeVersion: [0x42, 0x87],
  docTypeReadVersion: [0x42, 0x85],
  segment: [0x18, 0x53, 0x80, 0x67],
  info: [0x15, 0x49, 0xa9, 0x66],
  // EBML ids carry their own length in their marker bits (leading zeros + 1 = the id's byte count),
  // so a 3-byte id is written as 3 bytes: TimecodeScale is 2A D7 B1, NOT the "0x2233" shorthand the
  // spec tables print, and DefaultDuration is 23 E3 83. The rule bites in the other direction too: a
  // 1-byte id must have its top bit set, so every single byte below is >= 0x80 — and the Matroska
  // table's "0x64" cannot go on the wire as one byte (see codecPrivate for what Blink accepts).
  timecodeScale: [0x2a, 0xd7, 0xb1],
  duration: [0x44, 0x89],
  muxingApp: [0x4d, 0x80],
  writingApp: [0x57, 0x41],
  tracks: [0x16, 0x54, 0xae, 0x6b],
  trackEntry: [0xae],
  trackNumber: [0xd7],
  trackUid: [0x73, 0xc5],
  trackType: [0x83],
  flagLaced: [0x9c],
  codecId: [0x86],
  /**
   * **The codec's private data goes under `63 A2`, the id Blink's own WebM writer writes.**
   *
   * Matroska names `0x64` CodecPrivate (a 2-byte id on the wire: `40 64`) and names `63 A2` CodecDelay.
   * Blink's SourceBuffer disagrees with the table, measured in Chromium 149
   * (`/tmp/opencode/pw/mse-init-matrix.cjs`, 13 rows):
   *
   * - `63 A2` carrying the 19-byte OpusHead: the init appends, `updateend` with no `error`, the element
   *   reaches `readyState 1` and reports a duration.
   * - `40 64` carrying the same head: `error` on the append, SourceBuffer removed, `readyState 0`,
   *   `error.code 4` — in every combination tested (pre-skip 0 and 3840, the sample rate as a Matroska
   *   ECM double and as a plain IEEE float32, with BitDepth, with CodecDelay + SeekPreRoll, with
   *   Info/Duration). The refusal follows the element id and nothing else.
   *
   * And the ground truth settles it: `MediaRecorder` (Chromium's own WebM/Opus writer) spells its
   * TrackEntry `… 86 86 "A_OPUS" · 63 a2 93 "OpusHead…" · e1 {b5 84 47 3b 80 00 · 9f 81 02 · 62 64 81 20}`
   * — the head under `63 a2`, sampling frequency as a 4-byte IEEE float32, BitDepth 32, no FlagLacing.
   * Our clusters appended under THAT init play: buffered [0, 1.00], `duration 1.02`, `readyState 4`, the
   * media clock advancing 0.627 s in 0.70 s of wall. So the mesh writes the bytes the parser's own
   * writer writes, which is the only vocabulary a SourceBuffer understands.
   */
  codecPrivate: [0x63, 0xa2],
  audio: [0xe1],
  sampleRate: [0xb5],
  channels: [0x9f],
  cluster: [0x1f, 0x43, 0xb6, 0x75],
  timecode: [0xe7],
  position: [0xa7],
  simpleBlock: [0xa3],
} as const

/** The muxer's element ids, exported under the name the tests walk with (`WEBM_ID`). */
const ID = WEBM_ID

/** libopus's encoder delay, in samples at 48 kHz: the player must drop this much from the start. */
export const OPUS_PRE_SKIP_SAMPLES = 3840

/** The signed 16-bit ceiling of a block's timecode relative to its cluster. */
const MAX_BLOCK_TIMECODE_MS = 32767

function cat(parts: Uint8Array[]): Uint8Array {
  let n = 0
  for (const p of parts) n += p.length
  const out = new Uint8Array(n)
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

const ascii = (s: string) => Uint8Array.from([...s].map((c) => c.charCodeAt(0) & 0xff))

/**
 * The unknown-length marker: vint `0x01` with **all** its value bits ones. Matroska reserves that
 * all-ones value for "length not known yet". A vint's marker byte counts toward its width, so the
 * 8-byte vint is `01` + **7** `ff` bytes = 8 bytes — write 9 and the parser reads the extra `ff` as
 * the next element's id. Writing zeros instead would declare a length of 0: a Segment the parser
 * reads as empty, so nothing after the header ever appends.
 */
const unknownSize = () => Uint8Array.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])

/**
 * `OpusHead` (RFC 7845 §5): magic, version, channels, pre-skip LE16, input sample rate LE32,
 * output gain LE16, channel mapping family. WebCodecs hands the same packet in
 * `config.description`, so a supplied one is used verbatim.
 */
export function opusCodecPrivate(opts: { channels: number; sampleRate?: number; preSkip?: number }): Uint8Array {
  const channels = opts.channels
  if (channels !== 1 && channels !== 2) {
    throw new Error(`opusCodecPrivate: ${channels} channels — Opus in WebM is mono or stereo`)
  }
  const sampleRate = opts.sampleRate ?? 48000
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error(`opusCodecPrivate: sample rate ${sampleRate} is not usable`)
  const preSkip = opts.preSkip ?? OPUS_PRE_SKIP_SAMPLES
  if (!Number.isInteger(preSkip) || preSkip < 0) throw new Error(`opusCodecPrivate: pre-skip ${preSkip} is not a sample count`)
  const out = new Uint8Array(19)
  out.set(ascii('OpusHead'), 0)
  out[8] = 1
  out[9] = channels
  out[10] = preSkip & 0xff
  out[11] = (preSkip >> 8) & 0xff
  out[12] = sampleRate & 0xff
  out[13] = (sampleRate >> 8) & 0xff
  out[14] = (sampleRate >> 16) & 0xff
  out[15] = (sampleRate >>> 24) & 0xff
  // Output gain stays 0: the app's level rides on the element / the render, never in the codec.
  out[16] = 0
  out[17] = 0
  out[18] = 0
  return out
}

export type WebmInitOptions = {
  channels: number
  sampleRate: number
  /** The encoder's own `config.description` when WebCodecs provided one, else built here. */
  codecPrivate?: Uint8Array
  /** Known length in ms (a whole song rendered up front); omitted while streaming. */
  durationMs?: number
  app?: string
}

/**
 * The init segment: EBML header + `Segment{Info, Tracks}`, written once, before any cluster.
 * The Segment carries the unknown-length marker because an append stream has no end to declare.
 */
export function webmInitSegment(opts: WebmInitOptions): Uint8Array {
  const { channels, sampleRate } = opts
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new Error(`webmInitSegment: sample rate ${sampleRate} is not usable`)
  if (opts.codecPrivate) {
    const magic = opts.codecPrivate.length >= 8 ? new TextDecoder().decode(opts.codecPrivate.subarray(0, 8)) : ''
    if (magic !== 'OpusHead') {
      throw new Error('webmInitSegment: codecPrivate must be an OpusHead packet (WebCodecs config.description)')
    }
  }
  const app = opts.app ?? 'JellyfinDSP'

  const header = ebmlElement(ID.ebml, cat([
    ebmlElement(ID.ebmlVersion, ebmlUintPayload(1)),
    ebmlElement(ID.ebmlReadVersion, ebmlUintPayload(1)),
    ebmlElement(ID.ebmlMaxIdLength, ebmlUintPayload(4)),
    ebmlElement(ID.ebmlMaxSizeLength, ebmlUintPayload(8)),
    ebmlElement(ID.docType, ascii('webm')),
    ebmlElement(ID.docTypeVersion, ebmlUintPayload(4)),
    ebmlElement(ID.docTypeReadVersion, ebmlUintPayload(2)),
  ]))

  const infoBody = [
    ebmlElement(ID.timecodeScale, ebmlUintPayload(1000000)),
    ebmlElement(ID.muxingApp, ascii(app)),
    ebmlElement(ID.writingApp, ascii(app)),
  ]
  if (opts.durationMs !== undefined) {
    if (!Number.isFinite(opts.durationMs) || opts.durationMs < 0) {
      throw new Error(`webmInitSegment: duration ${opts.durationMs} is not a length in ms`)
    }
    infoBody.push(ebmlElement(ID.duration, ecmEncodeFloat64(opts.durationMs)))
  }
  const info = ebmlElement(ID.info, cat(infoBody))

  const track = ebmlElement(ID.trackEntry, cat([
    ebmlElement(ID.trackNumber, ebmlUintPayload(1)),
    ebmlElement(ID.trackUid, ebmlUintPayload(1)),
    // TrackType 2 = audio.
    ebmlElement(ID.trackType, ebmlUintPayload(2)),
    // One frame per block, matching the SimpleBlocks written below.
    ebmlElement(ID.flagLaced, ebmlUintPayload(0)),
    ebmlElement(ID.codecId, ascii('A_OPUS')),
    ebmlElement(ID.codecPrivate, opts.codecPrivate
      ?? opusCodecPrivate({ channels, sampleRate, preSkip: OPUS_PRE_SKIP_SAMPLES })),
    ebmlElement(ID.audio, cat([
      // The spec types SampleRate as floating-point; write it as a Matroska Float.
      ebmlElement(ID.sampleRate, ecmEncodeFloat64(sampleRate)),
      ebmlElement(ID.channels, ebmlUintPayload(channels)),
    ])),
  ]))

  const segmentBody = cat([info, ebmlElement(ID.tracks, track)])
  return cat([header, Uint8Array.from([...ID.segment, ...unknownSize()]), segmentBody])
}

/** One Opus packet plus the duration it decodes to, in ms. */
export type MeshPacket = {
  bytes: Uint8Array
  durationMs: number
}

/**
 * One cluster: `Timecode` (ms) + `Blocks{SimpleBlock…}`.
 *
 * Every block's timecode is a signed 16-bit offset from the cluster, so a cluster that would push a
 * block past 32767 ms THROWS: a wrapped timecode is a stream that rewinds on itself mid-append.
 */
export function webmCluster(timecodeMs: number, packets: readonly MeshPacket[], opts?: { positionMs?: number }): Uint8Array {
  if (!Number.isFinite(timecodeMs) || timecodeMs < 0) {
    throw new Error(`webmCluster: timecode ${timecodeMs} is not a cluster position in ms`)
  }
  if (packets.length === 0) throw new Error('webmCluster: no packets — an empty cluster is a timeline gap')

  const blocks: Uint8Array[] = []
  let rel = 0
  for (const p of packets) {
    if (!p.bytes || p.bytes.length === 0) throw new Error('webmCluster: an empty packet has no block (nothing to decode)')
    if (!Number.isFinite(p.durationMs) || p.durationMs <= 0) {
      throw new Error(`webmCluster: packet duration ${p.durationMs} is not a positive number of ms`)
    }
    if (rel > MAX_BLOCK_TIMECODE_MS) {
      throw new Error(`webmCluster: block timecode ${rel} ms overflows the signed 16-bit field (cap a cluster under ${MAX_BLOCK_TIMECODE_MS} ms)`)
    }
    const body = new Uint8Array(4 + p.bytes.length)
    body.set(writeVint(1), 0) // track number 1, as a 1-byte position vint
    const signed = rel < 0 ? rel + 0x10000 : rel
    body[1] = (signed >> 8) & 0xff
    body[2] = signed & 0xff
    // keyframe | not invisible | not discardable | not laced
    body[3] = 0x80
    body.set(p.bytes, 4)
    blocks.push(ebmlElement(ID.simpleBlock, body))
    rel += p.durationMs
  }

  const body = [ebmlElement(ID.timecode, ebmlUintPayload(Math.round(timecodeMs)))]
  if (opts?.positionMs !== undefined && Number.isFinite(opts.positionMs)) {
    body.push(ebmlElement(ID.position, ebmlUintPayload(Math.round(opts.positionMs))))
  }
  // WebM's schema puts SimpleBlocks directly under the Cluster (the `Blocks` container is a
  // Matroska habit, and its 1F43BA… id is the one element whose byte length the spec tables print
  // ambiguously — one more reason to write the shape WebM's own players read).
  body.push(...blocks)
  return ebmlElement(ID.cluster, cat(body))
}

export type MeshPlan = {
  clusters: Uint8Array[]
  /** The cluster timecodes, in ms — the same numbers the playhead math uses. */
  timecodes: number[]
  totalMs: number
}

/**
 * Pack packets into contiguous clusters of at most `chunkMs`.
 *
 * Contiguity is the whole point: the element derives each block's duration from the NEXT block's
 * timecode (and the last block of a cluster from the next cluster's timecode), so if the cluster
 * timecodes are not exactly the running sum of packet durations, the timeline grows a gap or an
 * overlap — and the app's `media = elementSeconds × rate` mapping desyncs from the song.
 *
 * A cluster is also capped under the signed 16-bit block timecode, which is a property of the
 * container, not a tuning knob.
 */
export type ClusterSpan = {
  timecodeMs: number
  /** The index of the first packet in this span, and how many it carries. */
  firstPacket: number
  packetCount: number
  /** The span's own place on the timeline: startMs === timecodeMs, always. */
  startMs: number
  durationMs: number
}

export function planClusterSpans(
  packets: readonly MeshPacket[],
  chunkMs: number,
): { spans: ClusterSpan[]; totalMs: number } {
  if (!Number.isFinite(chunkMs) || chunkMs <= 0) throw new Error(`planClusterSpans: chunk ${chunkMs} is not a length in ms`)
  const cap = Math.min(chunkMs, MAX_BLOCK_TIMECODE_MS)
  const spans: ClusterSpan[] = []
  let timecode = 0
  let consumedMs = 0
  let spanStart = 0
  let spanMs = 0
  packets.forEach((p, i) => {
    if (!Number.isFinite(p.durationMs) || p.durationMs <= 0) {
      throw new Error(`planClusterSpans: packet duration ${p.durationMs} is not a positive number of ms`)
    }
    if (spanMs > 0 && spanMs + p.durationMs > cap) {
      spans.push({ timecodeMs: timecode, firstPacket: spanStart, packetCount: i - spanStart, startMs: consumedMs, durationMs: spanMs })
      timecode += spanMs
      consumedMs += spanMs
      spanStart = i
      spanMs = 0
    }
    spanMs += p.durationMs
  })
  if (spanMs > 0) {
    spans.push({ timecodeMs: timecode, firstPacket: spanStart, packetCount: packets.length - spanStart, startMs: consumedMs, durationMs: spanMs })
    consumedMs += spanMs
  }
  return { spans, totalMs: consumedMs }
}

export function meshClusters(packets: readonly MeshPacket[], opts?: { chunkMs?: number }): MeshPlan {
  const chunkMs = opts?.chunkMs ?? 2000
  const { spans, totalMs } = planClusterSpans(packets, chunkMs)
  const clusters = spans.map((s) => webmCluster(s.timecodeMs, packets.slice(s.firstPacket, s.firstPacket + s.packetCount)))
  return { clusters, timecodes: spans.map((s) => s.timecodeMs), totalMs }
}
