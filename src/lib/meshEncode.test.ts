/**
 * Node contract for the encode stage of the mesh route (`src/lib/meshEncode.ts`).
 *
 * The mesh hands the element ONE timeline: WebM clusters appended to a SourceBuffer, each block's
 * timecode the running sum of the packet durations before it (that is `src/lib/webm.ts`). The bytes
 * come from the app's own software render (`src/lib/softwareDsp.ts`), so this file owns the three
 * steps between them, and each one is a place where a silent error becomes a song that is short,
 * out of step, or clipped:
 *
 *   1. **Resample.** The render runs at the AudioContext's rate (44.1 kHz on one iPhone run,
 *      48 kHz on another — AGENTS.md: the rate is a device fact). Opus wants 48 kHz, and the
 *      WebCodecs encoder requires the AudioData's rate to MATCH its config, so the app resamples.
 *      The claim is bit-exactness across a chunk boundary: the mesh is chunked by construction, so a
 *      resampler that drops or duplicates a sample at every seam puts a click into the song at
 *      regular intervals, which is exactly the artifact the mesh exists to remove.
 *   2. **Pre-skip.** An Opus stream declares `pre-skip` in its `OpusHead`, and the player drops that
 *      many decoded samples at the start of the stream. Encode the song from its first sample and
 *      the player eats 80 ms of the music. Pad the declared amount in silence and it eats padding.
 *   3. **Accounting.** Every packet must report the duration it decodes to, and the cluster plan
 *      must place each block at the sum of the durations before it. A packet with no duration is a
 *      gap; a block placed by the number of packets is a gap.
 *
 * The gate rows are here because the mesh can only ship behind a capability check: the seam only
 * exists on the devices that need the processed copy, and a device that refuses the container must
 * keep the file route, with the refusal NAMED rather than a silent fallback.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MESH_MIME,
  detectMeshSupport,
  meshClustersForPackets,
  meshElementSeconds,
  MESH_OPUS_BITRATE,
  MESH_OPUS_SAMPLE_RATE,
  meshEncoderConfig,
  meshEncoderProbeConfigs,
  meshMediaSeconds,
  newResampleState,
  opusHeadPreSkip,
  padFramesForPreSkip,
  packetDurationMs,
  padForPreSkip,
  resampleInterleaved,
} from './meshEncode.ts'

const interleaved = (frames: number[], channels: 1 | 2) => {
  const out = new Float32Array(frames.length * channels)
  frames.forEach((v, i) => { for (let c = 0; c < channels; c += 1) out[i * channels + c] = v })
  return out
}
const tone = (frames: number, hz: number, amplitude = 0.5, rate = 48000) => {
  const out = new Float32Array(frames)
  for (let i = 0; i < frames; i += 1) out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / rate)
  return out
}
const peak = (data: Float32Array) => data.reduce((a, v) => Math.max(a, Math.abs(v)), 0)
const maxDiff = (a: Float32Array, b: Float32Array) => {
  let m = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i += 1) m = Math.max(m, Math.abs(a[i] - b[i]))
  return { m, lengthDiff: Math.abs(a.length - b.length) }
}
const newState = (channels: 1 | 2) => newResampleState(channels)

const opusHead = (channels: number, preSkip: number, sampleRate = 48000) => {
  const out = new Uint8Array(19)
  out.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0)
  out[8] = 1
  out[9] = channels
  out[10] = preSkip & 0xff
  out[11] = (preSkip >> 8) & 0xff
  out[12] = sampleRate & 0xff
  out[13] = (sampleRate >> 8) & 0xff
  out[14] = (sampleRate >> 16) & 0xff
  out[15] = (sampleRate >>> 24) & 0xff
  return out
}

// A 20 ms stereo Opus packet: TOC 0x0b = code 0 (ONE frame, no coded lengths), s2=1 (stereo),
// config 3 = 20 ms = 960 samples at 48 kHz.
const PKT_20MS_STEREO = Uint8Array.from([0x0b, 1, 2, 3, 4, 5])
// A 10 ms mono packet carrying TWO frames: TOC 0xe1 = code 7 (one length byte per frame,
// terminated by a zero), s1=0 s2=0 (mono), config 1 = 5 ms -> 2 x 240 samples.
const PKT_10MS_MULTI = Uint8Array.from([0xe1, 5, 5, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9])

test('the codec, the mime string and the encoder config the mesh asks the browser for', () => {
  assert.equal(MESH_MIME, 'audio/webm; codecs="opus"')
  const cfg = meshEncoderConfig(2)
  assert.equal(cfg.codec, 'opus')
  assert.equal(cfg.sampleRate, 48000, 'Opus at 48 kHz: the only rate the codec family the app needs runs at')
  assert.equal(cfg.numberOfChannels, 2)
  assert.equal(cfg.bitrateMode, 'constant', 'the spec name for CBR: a mesh wants a predictable byte rate, not a VBR burst at a quiet passage')
  assert.ok(cfg.bitrate >= 64000 && cfg.bitrate <= 256000, 'a music bitrate')
  assert.equal(meshEncoderConfig(1).numberOfChannels, 1)
  assert.throws(() => meshEncoderConfig(2, { sampleRate: 44100 }), /48000|rate/)
  assert.throws(() => meshEncoderConfig(3), /mono|stereo|channels/)
})

test('a 48 kHz render needs no resample: the samples pass through untouched', () => {
  const src = tone(960, 440)
  const state = newState(1)
  const out = resampleInterleaved(src, 1, 48000, 48000, state)
  assert.equal(maxDiff(out, src).m, 0, 'bit-exact: no interpolation on a rate that already matches')
  assert.equal(out.length, src.length)
})

test('44.1 kHz to 48 kHz produces 48/44.1 the samples and keeps the level', () => {
  const src = tone(4410, 440, 0.5, 44100)
  const state = newState(1)
  const out = resampleInterleaved(src, 1, 44100, 48000, state)
  const want = Math.floor((4410 * 48000) / 44100)
  assert.ok(Math.abs(out.length - want) <= 2, `${out.length} samples for a target of ${want}`)
  // A 440 Hz tone behind linear interpolation loses almost nothing of its amplitude; a resampler
  // that aliases throws the peak away.
  assert.ok(peak(out) > 0.49 && peak(out) < 0.52, `peak ${peak(out)} for a 0.5-amplitude tone`)
})

test('a chunk seam is bit-exact: two chunks through one state equal the whole render in one pass', () => {
  // THE row. The mesh renders in chunks, so the seam is where a resampler defect lands in the song.
  const whole = tone(3000, 440, 0.5, 44100)
  const single = resampleInterleaved(whole, 1, 44100, 48000, newState(1))
  const state = newState(1)
  const a = resampleInterleaved(whole.subarray(0, 1000), 1, 44100, 48000, state)
  const b = resampleInterleaved(whole.subarray(1000, 2000), 1, 44100, 48000, state)
  const c = resampleInterleaved(whole.subarray(2000), 1, 44100, 48000, state)
  const joined = new Float32Array(a.length + b.length + c.length)
  joined.set(a, 0); joined.set(b, a.length); joined.set(c, a.length + b.length)
  assert.equal(maxDiff(joined, single).m, 0, 'the seam changes nothing: not a sample, not a value')
  assert.equal(maxDiff(joined, single).lengthDiff, 0)
})

test('stereo resamples both channels on the same phase (a per-channel drift is a widening image)', () => {
  const src = new Float32Array(2000)
  for (let i = 0; i < 1000; i += 1) {
    src[i * 2] = Math.sin((2 * Math.PI * 440 * i) / 44100)
    src[i * 2 + 1] = Math.sin((2 * Math.PI * 440 * i) / 44100)
  }
  const single = resampleInterleaved(src, 2, 44100, 48000, newState(2))
  const state = newState(2)
  const a = resampleInterleaved(src.subarray(0, 800), 2, 44100, 48000, state)
  const b = resampleInterleaved(src.subarray(800), 2, 44100, 48000, state)
  const joined = new Float32Array(a.length + b.length)
  joined.set(a, 0); joined.set(b, a.length)
  assert.equal(maxDiff(joined, single).m, 0)
  // Identical input channels stay identical output channels.
  let drift = 0
  for (let i = 0; i + 1 < joined.length; i += 2) drift = Math.max(drift, Math.abs(joined[i] - joined[i + 1]))
  assert.equal(drift, 0, 'L and R on the same phase')
})

test('the resampler refuses rates it cannot measure: zero, negative, NaN, absurd', () => {
  const data = interleaved([0, 0.1, 0.2], 1)
  assert.throws(() => resampleInterleaved(data, 1, 0, 48000, newState(1)), /rate/)
  assert.throws(() => resampleInterleaved(data, 1, 48000, 0, newState(1)), /rate/)
  assert.throws(() => resampleInterleaved(data, 1, Number.NaN, 48000, newState(1)), /rate/)
  assert.throws(() => resampleInterleaved(data, 1, 48000, 48, newState(1)), /rate|ratio/)
})

test("the encoder pads the OpusHead's declared pre-skip in silence — the player drops exactly that", () => {
  const head = opusHead(2, 3840)
  assert.equal(opusHeadPreSkip(head), 3840, 'LE16 at offset 10')
  const pad = padForPreSkip(head)
  assert.equal(pad.length, 3840 * 2, 'interleaved stereo: the pad is the shape the encoder eats')
  assert.equal(peak(pad), 0, 'silence, so the drop consumes padding and not the song')
  const mono = padForPreSkip(opusHead(1, 312))
  assert.equal(mono.length, 312)
  assert.equal(opusHeadPreSkip(opusHead(2, 0)), 0)
  assert.equal(padForPreSkip(opusHead(2, 0)).length, 0, 'a head that declares no delay needs no pad')
  assert.throws(() => opusHeadPreSkip(Uint8Array.from([1, 2, 3])), /OpusHead/)
  assert.throws(() => padForPreSkip(Uint8Array.from([1, 2, 3])), /OpusHead/)
})

test('a pre-skip that is not a whole frame is rounded UP, so the drop consumes silence and never the song', () => {
  // An encoder is fed whole frames (2.5/5/10/20/40/60 ms). A head declaring 4168 samples cannot be
  // padded exactly, so the pad overshoots by at most one frame and the overshoot is SILENCE.
  assert.equal(padFramesForPreSkip(opusHead(2, 3840)), 3840, 'libopus default: exactly 4 frames')
  assert.equal(padFramesForPreSkip(opusHead(2, 4168)), 4800, 'ceil(4168/960) = 5 frames')
  assert.equal(padFramesForPreSkip(opusHead(1, 312)), 960, 'a low-latency head: one frame of pad')
  assert.equal(padFramesForPreSkip(opusHead(2, 0)), 0)
  assert.ok(padFramesForPreSkip(opusHead(2, 4168)) - 4168 < 960, 'the residue is under one frame of silence')
  assert.throws(() => padFramesForPreSkip(opusHead(2, 3840), 0), /frame/)
})

test('a packet reports the duration it decodes to — that number IS the timeline', () => {
  assert.equal(packetDurationMs(PKT_20MS_STEREO), 20, 'one frame of 960 samples at 48 kHz')
  assert.equal(packetDurationMs(PKT_10MS_MULTI), 10, 'code 7: two 5 ms frames in ONE packet is 10 ms of block')
  assert.throws(() => packetDurationMs(new Uint8Array(0)), /empty|truncat/)
  // A packet whose duration cannot be computed must stop the mesh, not slip in as a zero-length
  // block — a zero-length block is a gap the element reads as a stalled clock.
  assert.throws(() => packetDurationMs(Uint8Array.from([0xf9, 8, 0])), /config|unsupported|duration/)
})

test('the cluster plan places every packet at the sum of the durations before it', () => {
  const plan = meshClustersForPackets([
    { bytes: PKT_20MS_STEREO, durationMs: 20 },
    { bytes: PKT_20MS_STEREO, durationMs: 20 },
    { bytes: PKT_10MS_MULTI, durationMs: 30 },
    { bytes: PKT_20MS_STEREO, durationMs: 20 },
  ], { chunkMs: 60 })
  assert.deepEqual(plan.startsMs, [0, 20, 40, 70], 'start = the running sum, so there is no gap and no overlap')
  assert.deepEqual(plan.durationsMs, [20, 20, 30, 20], 'each packet keeps the duration it decodes to')
  assert.deepEqual(plan.timecodes, [0, 40], 'clusters are cut at the chunk budget, contiguous: the second cluster starts where the first ran out')
  assert.equal(plan.totalMs, 90, 'the timeline is as long as the audio')
})

test('a batch that is not the first lands where the previous batch ran out — a SourceBuffer is ONE timeline', () => {
  const batch = [
    { bytes: PKT_20MS_STEREO, durationMs: 20 },
    { bytes: PKT_20MS_STEREO, durationMs: 20 },
  ]
  const first = meshClustersForPackets(batch, { chunkMs: 40 })
  const second = meshClustersForPackets(batch, { chunkMs: 40, startMs: first.totalMs })
  const third = meshClustersForPackets(batch, { chunkMs: 40, startMs: first.totalMs + second.totalMs })
  const timecodes = [...first.timecodes, ...second.timecodes, ...third.timecodes]
  assert.deepEqual(timecodes, [0, 40, 80], 'every append continues the timeline; none restarts it at 0')
  assert.deepEqual([...first.startsMs, ...second.startsMs, ...third.startsMs], [0, 20, 40, 60, 80, 100],
    'each packet sits at the sum of the durations before it, across the batch boundary')
  assert.throws(() => meshClustersForPackets(batch, { startMs: -1 }), /start/)
  assert.throws(() => meshClustersForPackets(batch, { startMs: Number.NaN }), /start/)
})

test('the mesh playhead has NO per-chunk base: media = element x rate, and the inverse', () => {
  // The file route maps `media = chunk base + element x rate`. The mesh has one timeline, so the
  // base is gone — every consumer of the playhead uses this pair and nothing has to know which
  // chunk is loaded.
  assert.equal(meshMediaSeconds(0, 0.6), 0)
  assert.equal(meshMediaSeconds(10, 0.6), 6)
  assert.equal(meshMediaSeconds(10, 1), 10, 'Speed off: the mesh is the song')
  assert.equal(meshMediaSeconds(10, 2), 20)
  assert.equal(meshElementSeconds(6, 0.6), 10)
  assert.equal(meshElementSeconds(6, 1), 6)
  // Round trip both ways at every rate the Speed card offers.
  for (const rate of [2, 1.5, 1, 0.9, 0.7, 0.6, 0.5]) {
    for (const media of [0, 0.5, 12.34, 300]) {
      const el = meshElementSeconds(media, rate)
      assert.ok(Math.abs(meshMediaSeconds(el, rate) - media) < 1e-9, `rate ${rate}`)
    }
  }
  assert.throws(() => meshMediaSeconds(1, 0), /rate/)
  assert.throws(() => meshElementSeconds(1, Number.NaN), /rate/)
  assert.throws(() => meshMediaSeconds(Number.NaN, 0.6), /seconds/)
})

const facts = (over: Record<string, unknown> = {}) => ({
  hasMediaSource: true,
  hasAudioEncoder: true,
  isTypeSupported: (mime: string) => mime === 'audio/webm; codecs="opus"',
  isConfigSupported: async () => true,
  ...over,
})

test('the gate says yes on an engine with MediaSource, the opus WebM type and a usable encoder', async () => {
  const res = await detectMeshSupport(facts())
  assert.equal(res.supported, true)
  assert.equal(res.mime, MESH_MIME)
  assert.equal(res.reason, null, 'a pass has no refusal to name')
})

test('every refusal is NAMED, and no mesh ships on an engine that cannot answer the question', async () => {
  const noMs = await detectMeshSupport(facts({ hasMediaSource: false }))
  assert.equal(noMs.supported, false)
  assert.match(noMs.reason!, /MediaSource/)

  const noEnc = await detectMeshSupport(facts({ hasAudioEncoder: false }))
  assert.equal(noEnc.supported, false)
  assert.match(noEnc.reason!, /AudioEncoder/)

  const refused = await detectMeshSupport(facts({ isTypeSupported: () => false }))
  assert.equal(refused.supported, false)
  assert.match(refused.reason!, /opus/)

  const cfg = await detectMeshSupport(facts({ isConfigSupported: async () => false }))
  assert.equal(cfg.supported, false)
  assert.match(cfg.reason!, /config/i)

  // An engine that throws on the probe is an engine we know nothing about: no mesh.
  const boom = await detectMeshSupport(facts({ isConfigSupported: async () => { throw new Error('nope') } }))
  assert.equal(boom.supported, false)
  assert.match(boom.reason!, /config|probe/i)
})

test('the probe order is the app preference first, then the encoder defaults', () => {
  const [preferred, defaults] = meshEncoderProbeConfigs(2)
  assert.equal(preferred.bitrateMode, 'constant', 'the app wants a predictable byte rate: constant is the spec name for CBR')
  assert.equal(preferred.bitrate, MESH_OPUS_BITRATE)
  assert.equal(defaults.bitrateMode, undefined, 'the defaults name nothing the encoder was not asked for')
  assert.equal(defaults.bitrate, undefined)
  assert.equal(defaults.sampleRate, MESH_OPUS_SAMPLE_RATE, 'the rate is not optional: Opus is 48 kHz in a WebM')
  assert.equal(defaults.numberOfChannels, 2)
  assert.throws(() => meshEncoderProbeConfigs(3), /channels/)
})

test('the gate probes the app config AND the defaults, and reports the config the encoder is given', async () => {
  // Measured in Chromium 149 (`/tmp/opencode/pw/mse-encode.cjs`): `isConfigSupported` accepts
  // `{codec:'opus', sampleRate:48000, numberOfChannels:2}` and the same config carrying
  // `bitrateMode:'constant'` + `bitrate`, and **THROWS** on `bitrateMode:'cbr'` — not in the
  // `BitrateMode` enum. A throw is not a capability answer, so the gate must catch it and keep asking.
  const picky = await detectMeshSupport(facts({
    isConfigSupported: async (config: { bitrateMode?: string }) => config.bitrateMode === undefined,
  }))
  assert.equal(picky.supported, true, 'the encoder defaults are an answer, and the app encodes with them')
  assert.equal(picky.config?.bitrateMode, undefined, 'the ACCEPTED config is what the encoder gets, not the app preference')
  assert.equal(picky.config?.bitrate, undefined)
  assert.equal(picky.config?.codec, 'opus')
  assert.equal(picky.config?.sampleRate, MESH_OPUS_SAMPLE_RATE)
  assert.equal(picky.config?.numberOfChannels, 2)
  assert.equal(picky.reason, null)

  const exact = await detectMeshSupport(facts({ isConfigSupported: async () => true }))
  assert.equal(exact.config?.bitrateMode, 'constant', 'when the app config is accepted, the mesh keeps the byte rate it asked for')
  assert.equal(exact.config?.bitrate, MESH_OPUS_BITRATE)

  const none = await detectMeshSupport(facts({ isConfigSupported: async () => false }))
  assert.equal(none.supported, false)
  assert.equal(none.config, null, 'a refusal hands back no config to encode with')
  assert.match(none.reason!, /opus/, `the refusal names the config: ${none.reason}`)
})

test('the packet duration the ENCODER reports wins; the TOC parse is the fallback', () => {
  // Measured in Chromium 149 (`/tmp/opencode/pw/mse-encode.cjs`): every `EncodedAudioChunk` carries
  // `duration: 20000` (microseconds) for the 20 ms units the route feeds. That is the engine's own
  // statement about its output, and the mesh timeline is built from it, so a TOC parse that disagrees
  // (multi-frame packets report the whole code, not what this engine intended) must not win: a
  // timeline that is a frame long per packet is a playhead that drifts a frame per packet.
  assert.equal(packetDurationMs(PKT_10MS_MULTI, 20000), 20, '20000 us is 20 ms, whatever the TOC code implies')
  assert.equal(packetDurationMs(PKT_10MS_MULTI, 0), 10, 'a duration of 0 is no report: parse the packet')
  assert.equal(packetDurationMs(PKT_10MS_MULTI, Number.NaN), 10, 'neither is a report')
  assert.equal(packetDurationMs(PKT_10MS_MULTI, -5), 10, 'and a negative one is not')
  assert.equal(packetDurationMs(PKT_20MS_STEREO, 20000), 20, 'the agreeing case agrees')
  assert.throws(() => packetDurationMs(new Uint8Array(0), 5000), /empty|truncat/,
    'an empty packet is broken bytes even when the engine names a duration')
})
