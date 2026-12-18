/**
 * The encode stage of the mesh route: from the app's rendered samples to Opus packets with a
 * duration each, plus the gate that decides whether a device can do this at all.
 *
 * **Why this file exists.** The processed copy (`src/lib/bakedPlayback.ts`) removes WebKit's
 * granulation at slow Speed by rendering the DSP in software and letting the `<audio>` element play
 * the result at 1×. Its cost is the chunk seam: a chunk is a `src` write, a `src` write is a load,
 * and a load is audible (measured 0.035–0.467 s of playhead lag and at most one paused sample per
 * seam, ~11 seams per 3-minute song at 0.6×). The mesh is the DASH shape — one `src`, WebM clusters
 * appended on one timeline (`src/lib/webm.ts`), `remove()` behind the playhead — and the bytes on
 * that timeline come from here.
 *
 * Three things can silently ruin the result, and each has a Node row in `meshEncode.test.ts`:
 *
 *   1. **Rate.** The render runs at the AudioContext's rate, which is a device fact (44.1 kHz on one
 *      iPhone run, 48 kHz on another). Opus wants 48 kHz and WebCodecs requires the `AudioData`'s
 *      rate to match the encoder config, so the app resamples. The mesh is chunked by construction,
 *      so the resampler is bit-exact across a chunk boundary by carrying its position in **Q32
 *      fixed point**: an integer accumulator advanced by a quantized step, reduced by whole frames at
 *      each chunk end. Two passes over the same audio then produce the same `floor`/`frac` pair for
 *      every output sample, so a seam cannot add a click — which is the artifact the mesh exists to
 *      remove. (Computing positions as `pos - consumed` in floating point is where a 1-ULP
 *      difference per chunk boundary would live.)
 *   2. **Pre-skip.** An `OpusHead` declares `pre-skip` and the player drops that many decoded samples
 *      at the start of the stream. Encode the song from its first sample and 80 ms of music is
 *      dropped; pad the declared amount in silence and it drops padding, leaving the timeline's
 *      second zero at the song's second zero.
 *   3. **Duration accounting.** Every packet must report the duration it decodes to — from its TOC
 *      (`src/lib/ebml.ts`) — and the cluster plan places each block at the sum of the durations
 *      before it. A packet that cannot be measured stops the mesh instead of entering the timeline as
 *      a zero-length block.
 *
 * The gate matters because the seam only exists on the devices that need the processed copy, and a
 * device that refuses the container must keep the file route with the refusal NAMED. That is also
 * the rule the probe rows follow: an engine that cannot answer the question is UNMEASURED, never a
 * quiet pass.
 */

import { parseOpusPacket } from './ebml.ts'
import { planClusterSpans, webmCluster, type MeshPacket } from './webm.ts'

/** The only SourceBuffer type the app can feed: measured accepted in Chromium 149, along with
 *  `AudioEncoder.isConfigSupported` for opus at 48 kHz stereo. PCM in MP4 is refused there. */
export const MESH_MIME = 'audio/webm; codecs="opus"'

/** The rate the mesh encodes at: Opus's timeline rate, and the rate `opusFrameSamples` counts in. */
export const MESH_OPUS_SAMPLE_RATE = 48000

/** 48 kHz = 48 samples per millisecond: the divisor every sample count becomes a duration with. */
const SAMPLES_PER_MS = MESH_OPUS_SAMPLE_RATE / 1000

/** A music bitrate, CBR: a mesh wants a predictable byte rate, and a VBR burst at a loud passage
 *  is a download spike in the middle of a song that is already racing the playhead. */
export const MESH_OPUS_BITRATE = 128000

export type MeshEncoderConfig = {
  codec: 'opus'
  sampleRate: number
  numberOfChannels: number
  bitrate?: number
  /**
   * The WebCodecs `BitrateMode` enum. **`'cbr'` is not in it** — measured in Chromium 149:
   * `isConfigSupported` with `bitrateMode:'cbr'` does not answer "no", it THROWS
   * (`The provided value 'cbr' is not a valid enum value of type BitrateMode`), and a gate that treats a
   * throw as a capability answer invents a refusal. `'constant'` is the spec's CBR.
   */
  bitrateMode?: 'constant' | 'vbr' | 'quantizer'
}

/** The `AudioEncoder` config the mesh asks for. Opus in WebM is mono or stereo at 48 kHz only. */
export function meshEncoderConfig(
  channels: number,
  opts?: { sampleRate?: number; bitrate?: number },
): MeshEncoderConfig {
  if (channels !== 1 && channels !== 2) {
    throw new Error(`meshEncoderConfig: ${channels} channels — Opus is mono or stereo`)
  }
  const sampleRate = opts?.sampleRate ?? MESH_OPUS_SAMPLE_RATE
  if (sampleRate !== MESH_OPUS_SAMPLE_RATE) {
    throw new Error(`meshEncoderConfig: sample rate ${sampleRate} — Opus in the mesh runs at 48000 and the resampler brings the render there`)
  }
  const bitrate = opts?.bitrate ?? MESH_OPUS_BITRATE
  if (!Number.isFinite(bitrate) || bitrate < 6000 || bitrate > 512000) {
    throw new Error(`meshEncoderConfig: bitrate ${bitrate} is not an Opus bitrate`)
  }
  return { codec: 'opus', sampleRate, numberOfChannels: channels, bitrate, bitrateMode: 'constant' }
}

/**
 * The configs the capability gate asks about, in order: the app's preference, then the encoder's
 * defaults.
 *
 * **Why two questions.** Measured in Chromium 149 (`dsp-stretch-probe.html`, the `mse …` group):
 * `AudioEncoder.isConfigSupported` accepts `{codec:'opus', sampleRate:48000, numberOfChannels:2}` and
 * accepted the same config carrying `bitrateMode:'constant'` + `bitrate`, and **threw** on
 * `bitrateMode:'cbr'` (not in the `BitrateMode` enum). A gate that asks only the over-specific question
 * — or that treats a throw as a capability answer — says "no mesh" on the engine that CAN mesh, and the
 * visitor pays the file route's seam: a boundary the app manufactured out of a config string. So the gate asks both, and
 * the config it reports is the one that was accepted: **the app encodes with what the engine said
 * yes to**, never with the answer it preferred.
 */
export function meshEncoderProbeConfigs(channels: number): [MeshEncoderConfig, MeshEncoderConfig] {
  const full = meshEncoderConfig(channels)
  return [full, { codec: 'opus', sampleRate: full.sampleRate, numberOfChannels: full.numberOfChannels }]
}

/**
 * The resampler's carried position, in Q32 fixed point: `posQ` is the position in the CURRENT
 * chunk's input frames, scaled by 2^32, and `prev` is the last input frame of the previous chunk.
 *
 * Integers below 2^53 are exact in a double, and a chunk is far below that, so every `floor`/`frac`
 * the resampler computes is the same number a single pass over the whole render would compute —
 * which is what makes the chunk seam silent.
 */
export type ResampleState = {
  channels: 1 | 2
  posQ: number
  prev: Float32Array | null
}

const Q = 4294967296 // 2^32

export function newResampleState(channels: 1 | 2): ResampleState {
  return { channels, posQ: 0, prev: null }
}

/**
 * Resample interleaved float frames (`[L,R,L,R,…]`) from the render's rate to the codec's rate.
 *
 * Linear interpolation, phase shared by both channels (a per-channel drift is a widening stereo
 * image). `state` is carried across calls: the mesh renders chunks, and the seam must be silent.
 */
export function resampleInterleaved(
  input: Float32Array,
  channels: 1 | 2,
  fromRate: number,
  toRate: number,
  state: ResampleState,
): Float32Array {
  const ch = channels
  if (ch !== 1 && ch !== 2) throw new Error(`resampleInterleaved: ${channels} channels — the render is mono or stereo`)
  if (state.channels !== ch) throw new Error(`resampleInterleaved: the state is ${state.channels}-channel, the input is ${ch}`)
  if (input.length % ch !== 0) throw new Error(`resampleInterleaved: ${input.length} values are not whole ${ch}-channel frames`)
  if (!Number.isFinite(fromRate) || fromRate <= 0 || !Number.isFinite(toRate) || toRate <= 0) {
    throw new Error(`resampleInterleaved: rates ${fromRate} -> ${toRate} are not sample rates`)
  }
  const ratio = toRate / fromRate
  if (ratio < 0.25 || ratio > 4) {
    throw new Error(`resampleInterleaved: ratio ${ratio.toFixed(5)} is outside the 0.25..4 the app renders between`)
  }
  const frames = Math.floor(input.length / ch)
  if (frames === 0) return new Float32Array(0)

  const lastFrame = () => {
    const last = new Float32Array(ch)
    for (let c = 0; c < ch; c += 1) last[c] = input[(frames - 1) * ch + c]
    return last
  }

  if (ratio === 1) {
    // The render's rate already IS the codec's rate (a 48 kHz device): pass the samples through.
    const out = new Float32Array(input.length)
    out.set(input)
    state.posQ = 0
    state.prev = lastFrame()
    return out
  }

  const stepQ = Math.round((fromRate / toRate) * Q)
  if (!Number.isFinite(stepQ) || stepQ <= 0) throw new Error(`resampleInterleaved: step ${stepQ} is not a fixed-point step`)

  const limitQ = frames * Q
  const out: number[] = []
  let posQ = state.posQ
  while (posQ < limitQ) {
    const floor = Math.floor(posQ / Q)
    const frac = (posQ - floor * Q) / Q
    for (let c = 0; c < ch; c += 1) {
      const b = input[floor * ch + c]
      const a = floor === 0 ? (state.prev ? state.prev[c] : b) : input[(floor - 1) * ch + c]
      out.push(a + (b - a) * frac)
    }
    posQ += stepQ
  }

  state.posQ = posQ - limitQ
  state.prev = lastFrame()
  return Float32Array.from(out)
}

const OPUS_HEAD_MAGIC = 'OpusHead'
const readHead = (head: Uint8Array, who: string) => {
  if (head.length < 19 || new TextDecoder().decode(head.subarray(0, 8)) !== OPUS_HEAD_MAGIC) {
    throw new Error(`${who}: not an OpusHead packet (magic missing, ${head.length} bytes)`)
  }
}

/** The decoder delay the head declares, in samples: the player drops this from the decoded start. */
export function opusHeadPreSkip(head: Uint8Array): number {
  readHead(head, 'opusHeadPreSkip')
  return head[10] | (head[11] << 8)
}

/**
 * The silence to prepend, in WHOLE codec frames: at least the head's declared pre-skip.
 *
 * The player drops the pre-skip from the decoded stream, so the pad is what gets dropped. Pad
 * nothing and the song starts 80 ms in. An encoder is fed whole frames (2.5/5/10/20/40/60 ms), so
 * a pre-skip that is not a whole number of frames is rounded UP: the residue stays as silence at
 * the head of the song (the drop consumes padding either way), never as the song. 4168 samples
 * (the shape a low-latency head declares) becomes 4800 = 5 frames, leaving 632 samples — 13 ms of
 * silence, well under one line of the app's lyric reveal.
 */
export function padFramesForPreSkip(head: Uint8Array, frameSamples = 960): number {
  const preSkip = opusHeadPreSkip(head)
  if (frameSamples <= 0) throw new Error(`padFramesForPreSkip: ${frameSamples} is not a frame length`)
  return Math.ceil(preSkip / frameSamples) * frameSamples
}

/**
 * The silence to prepend to the encoder's input: exactly the head's declared pre-skip.
 *
 * The player drops the pre-skip from the decoded stream, so the pad is what gets dropped. Pad
 * nothing and the song starts 80 ms in; pad in the wrong channel count and the pad is a click.
 */
export function padForPreSkip(head: Uint8Array): Float32Array {
  readHead(head, 'padForPreSkip')
  const channels = head[9] === 2 ? 2 : 1
  const preSkip = opusHeadPreSkip(head)
  return new Float32Array(preSkip * channels)
}

/** What an `OpusHead` declares about the stream: the mesh reads it instead of assuming it. */
export function opusHeadFacts(head: Uint8Array): { channels: 1 | 2; preSkip: number; sampleRate: number } {
  readHead(head, 'opusHeadFacts')
  return {
    channels: head[9] === 2 ? 2 : 1,
    preSkip: opusHeadPreSkip(head),
    sampleRate: (head[12] | (head[13] << 8) | (head[14] << 16) | (head[15] << 24)) >>> 0,
  }
}

/**
 * The duration one encoded packet decodes to, in ms.
 *
 * The **encoder's own report wins**: `EncodedAudioChunk.duration` is microseconds, and it is the
 * engine stating what its packet is. The TOC parse is the fallback for an engine that reports nothing
 * (and it is what `meshEncode`'s own fixtures exercise). This matters for the timeline: the cluster
 * timecodes are the running sum of these numbers, so a per-packet error is a per-packet playhead
 * drift, and the playhead is the one number the whole app reads.
 */
export function packetDurationMs(bytes: Uint8Array, engineDurationUs?: number): number {
  if (bytes.length === 0) throw new Error('packetDurationMs: an empty packet has no duration')
  if (typeof engineDurationUs === 'number' && Number.isFinite(engineDurationUs) && engineDurationUs > 0) {
    // Microseconds to milliseconds — a different divisor from the sample count `SAMPLES_PER_MS` divides.
    return engineDurationUs / 1000
  }
  const p = parseOpusPacket(bytes, 0)
  const ms = p.samples / SAMPLES_PER_MS
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`packetDurationMs: ${p.samples} samples is not a duration (ms ${ms})`)
  return ms
}

export type MeshPacketPlan = {
  /** One entry per packet: where it lands on the mesh timeline, and how long it is. */
  startsMs: number[]
  durationsMs: number[]
  /** The cluster each packet landed in, and the cluster timecodes. */
  clusterOf: number[]
  timecodes: number[]
  /** The clusters, ready to append in order. */
  clusters: Uint8Array[]
  totalMs: number
}

/**
 * Turn encoded packets into the clusters to append, in append order.
 *
 * The packing rule lives in `src/lib/webm.ts` (`planClusterSpans`) so the muxer and the route can
 * never disagree about where a block sits. Durations come from the packets themselves, never from
 * the frame count the app hoped for.
 *
 * `startMs` is the offset of THIS batch on the mesh timeline. The mesh renders in chunks, and a
 * SourceBuffer is ONE timeline: batch 2's clusters must carry the timecodes where batch 1 ran out.
 * Ask each batch for 0 and every append lands on second 0, which the parser reads as a stream that
 * restarts — the two-copies defect in a new place, with the element's clock as the thing that lies.
 */
export function meshClustersForPackets(
  packets: readonly MeshPacket[],
  opts?: { chunkMs?: number; startMs?: number },
): MeshPacketPlan {
  const chunkMs = opts?.chunkMs ?? 2000
  const startMs = opts?.startMs ?? 0
  if (!Number.isFinite(startMs) || startMs < 0) throw new Error(`meshClustersForPackets: start ${startMs} is not a timeline position in ms`)
  const { spans, totalMs } = planClusterSpans(packets, chunkMs)
  const startsMs: number[] = new Array<number>(packets.length)
  const durationsMs: number[] = new Array<number>(packets.length)
  const clusterOf: number[] = new Array<number>(packets.length)
  const clusters: Uint8Array[] = []
  spans.forEach((span, index) => {
    let at = startMs + span.startMs
    for (let i = 0; i < span.packetCount; i += 1) {
      const p = packets[span.firstPacket + i]
      startsMs[span.firstPacket + i] = at
      durationsMs[span.firstPacket + i] = p.durationMs
      clusterOf[span.firstPacket + i] = index
      at += p.durationMs
    }
    clusters.push(webmCluster(startMs + span.timecodeMs, packets.slice(span.firstPacket, span.firstPacket + span.packetCount)))
  })
  return { startsMs, durationsMs, clusterOf, timecodes: spans.map((s) => startMs + s.timecodeMs), clusters, totalMs }
}

/**
 * The mesh playhead: `media = elementSeconds × rate`, with NO per-chunk base.
 *
 * The file route maps `media = chunk base + element × rate`, so every consumer of the playhead has
 * to ask which chunk is loaded. On the mesh there is one timeline, so the base is gone: the labels,
 * the scrubber, the lyric clock, the OS position state and every end check read this pair and never
 * learn about clusters. The pre-skip does not enter here either — the player drops the pad, so the
 * timeline's second zero is the song's second zero.
 */
export function meshMediaSeconds(elementSeconds: number, rate: number): number {
  if (!Number.isFinite(elementSeconds)) throw new Error(`meshMediaSeconds: ${elementSeconds} is not a position in seconds`)
  if (!Number.isFinite(rate) || rate <= 0) throw new Error(`meshMediaSeconds: rate ${rate} is not a playback rate`)
  return elementSeconds * rate
}

/** The inverse: the element position that carries a given song second. */
export function meshElementSeconds(mediaSeconds: number, rate: number): number {
  if (!Number.isFinite(mediaSeconds)) throw new Error(`meshElementSeconds: ${mediaSeconds} is not a position in seconds`)
  if (!Number.isFinite(rate) || rate <= 0) throw new Error(`meshElementSeconds: rate ${rate} is not a playback rate`)
  return mediaSeconds / rate
}

export type MeshProbe = {
  hasMediaSource: boolean
  hasAudioEncoder: boolean
  isTypeSupported: (mime: string) => boolean
  isConfigSupported: (config: MeshEncoderConfig) => Promise<boolean>
}

export type MeshSupport = {
  supported: boolean
  mime: string | null
  reason: string | null
  /**
   * The encoder config the engine accepted — the one the mesh encodes with. `null` on every refusal:
   * there is nothing to encode with on an engine that said no.
   */
  config: MeshEncoderConfig | null
}

const refused = (reason: string): MeshSupport => ({ supported: false, mime: null, reason, config: null })

/**
 * Can this device mesh? Every NO names what is missing, so the app can say why it is playing the
 * file route, and a probe can report an engine that cannot answer as UNMEASURED.
 *
 * The encoder probe is a promise that can throw: an engine that throws on the probe is an engine we
 * know nothing about, so it does not get the mesh. It is asked twice (`meshEncoderProbeConfigs`): the
 * app's CBR config, then the bare config the encoder defines itself, because a config string is not a
 * capability and refusing the mesh over it is how a seam gets invented.
 */
export async function detectMeshSupport(probe: MeshProbe): Promise<MeshSupport> {
  if (!probe.hasMediaSource) return refused('MediaSource is not available — no appendable timeline')
  if (!probe.hasAudioEncoder) return refused('AudioEncoder is not available — the app has no Opus encoder')
  let accepted: boolean
  try {
    accepted = probe.isTypeSupported(MESH_MIME)
  } catch {
    return refused(`MediaSource.isTypeSupported refused to answer for ${MESH_MIME}`)
  }
  if (!accepted) return refused(`MediaSource refuses ${MESH_MIME}`)
  const [preferred, defaults] = meshEncoderProbeConfigs(2)
  let lastReason = ''
  for (const config of [preferred, defaults]) {
    const describe = `opus ${config.sampleRate}x2${config.bitrateMode ? ` ${config.bitrateMode} ${config.bitrate}` : ' (encoder defaults)'}`
    let usable: boolean
    try {
      usable = await probe.isConfigSupported(config)
    } catch {
      lastReason = `AudioEncoder.isConfigSupported refused to answer for ${describe}`
      continue
    }
    if (usable) return { supported: true, mime: MESH_MIME, reason: null, config }
    lastReason = `AudioEncoder refuses the config ${describe}`
  }
  return refused(lastReason)
}

/**
 * The browser-side probe for `detectMeshSupport`, feature-detected so a browser without the APIs
 * answers "no" instead of throwing on a missing global.
 *
 * Either appendable source counts: `MediaSource` (Blink, Safari) and `ManagedMediaSource` (Safari
 * 17.4+). Which one is present decides how the route OPENS it — see `MeshPlayback.prepare` — so the
 * answer is read from whichever global the engine exposes.
 */
export async function probeMeshSupport(): Promise<MeshSupport> {
  // Read off `globalThis` as unknown: the DOM types do not agree with the engines about which of
  // these exist, and a feature-detect that leans on the types is not a feature-detect.
  const g = globalThis as unknown as Record<string, unknown>
  const plain = g.MediaSource as { isTypeSupported?: (mime: string) => boolean } | undefined
  const managed = g.ManagedMediaSource as { isTypeSupported?: (mime: string) => boolean } | undefined
  const encoder = g.AudioEncoder as { isConfigSupported?: (cfg: MeshEncoderConfig) => Promise<{ supported: boolean }> } | undefined
  const source = plain && typeof plain.isTypeSupported === 'function'
    ? plain
    : managed && typeof managed.isTypeSupported === 'function'
      ? managed
      : null
  return detectMeshSupport({
    hasMediaSource: source !== null,
    hasAudioEncoder: typeof encoder?.isConfigSupported === 'function',
    isTypeSupported: (mime) => (source ? source.isTypeSupported?.(mime) === true : false),
    isConfigSupported: async (config) => {
      if (typeof encoder?.isConfigSupported !== 'function') return false
      const res = await encoder.isConfigSupported(config)
      return res.supported === true
    },
  })
}
