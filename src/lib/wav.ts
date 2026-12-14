/**
 * A self-contained WAV codec: encode 16-bit PCM (mono/stereo) and read back canonical
 * RIFF/WAVE files, with no DOM, no `AudioContext` and no globals.
 *
 * The app owns several places where it has the song as `Float32Array`s and needs real WAV bytes:
 * the probes build fixtures, the scrubber decodes blobs, and the cache gate compares a decoded
 * length against the metadata length. `decodeAudioData` gives the samples but never the container,
 * and every fixture the probes build by hand has had to be a *file* — so this module is the one
 * place that knows where every header field lives.
 *
 * The canonical 44-byte header, field by byte offset. These positions are the documented trap in
 * AGENTS.md ("Fixtures must have a valid `fmt` chunk"): an early probe wrote **channels at 20**
 * and **bits at 22**, so a stereo fixture announced format tag 2 (ADPCM) and died with
 * `MEDIA_ERR_SRC_NOT_SUPPORTED`, while mono worked only because both swapped values happened to
 * be 1. Write the fields in exactly these slots:
 *
 *   0  'RIFF'                       28 byteRate      = sampleRate * blockAlign (u32)
 *   4  chunk size  (u32, total − 8) 32 blockAlign    = channels * bytesPerSample (u16)
 *   8  'WAVE'                       34 bits/sample   = 16 (u16)
 *  12  'fmt '                       36 'data'
 *  16  fmt size = 16 (u32)          40 data size (u32)
 *  20 wFormatTag (u16, 1 = PCM)      44 samples, little-endian, interleaved L,R,L,R,…
 *  22 channels   (u16)
 *  24 sampleRate (u32)
 */

/** Bytes before the first sample: RIFF(8) + WAVE(4) + fmt(8+16) + data header(8). */
export const WAV_HEADER_BYTES = 44

/** A canonical `fmt ` chunk is 16 bytes of body. Files with more carry an extension we ignore. */
const FMT_BODY_BYTES = 16

/** `wFormatTag` values this decoder reads: 1 = PCM (integer), 3 = IEEE float. */
const FORMAT_PCM = 1
const FORMAT_IEEE_FLOAT = 3

/**
 * RIFF/WAVE has no channel-count limit in its own header, and nothing in this app plays more than
 * stereo. Reading a 64-channel file into `Float32Array`s of its own is a memory trap, not a
 * feature, so the decoder refuses anything above this instead of allocating it.
 */
export const MAX_WAV_CHANNELS = 8

/** 16-bit quantization scale: full scale (1.0) is 32768, which clamps to the int16 ceiling. */
const INT16_SCALE = 32768

/**
 * One float sample to one int16, **clamped**.
 *
 * Clamping is not cosmetic: the app's DSP can approach full scale (the filter's dry/wet pair and
 * the clip guard are documented around a 2.64 coherent-bass peak), and a value written past the
 * int16 range wraps to the opposite sign. `setInt16` truncates modulo 65536, so 1.2 would land as
 * a large negative sample — an audible crackle on every transient that rides the ceiling. So the
 * ceiling and floor are applied here, and the endpoints are asymmetric the way int16 is:
 * +1.0 and any finite value above it → 32767, −1.0 and any finite value below it → −32768.
 *
 * A non-finite sample encodes as silence. `DataView.setInt16` coerces NaN to 0 by accident;
 * silence is written deliberately, because a DSP that produced NaN must not smuggle a random
 * integer into the file.
 */
export function quantizePcm16(sample: number): number {
  if (!Number.isFinite(sample)) {
    return 0
  }
  const scaled = Math.round(sample * INT16_SCALE)
  if (scaled > 32767) {
    return 32767
  }
  if (scaled < -32768) {
    return -32768
  }
  return scaled
}

/** The sample rate lands in a u32 field: a NaN or a 0 there is an unreadable file, not a wide one. */
function requireSampleRate(sampleRate: number): number {
  if (!Number.isFinite(sampleRate) || sampleRate < 1) {
    throw new Error(`invalid sample rate ${sampleRate}: it must be a finite number of samples per second above 0`)
  }
  return Math.round(sampleRate)
}

function writeFourCc(view: DataView, at: number, id: string): void {
  for (let i = 0; i < 4; i++) {
    view.setUint8(at + i, id.charCodeAt(i))
  }
}

function readFourCc(view: DataView, at: number): string {
  return (
    String.fromCharCode(view.getUint8(at)) +
    String.fromCharCode(view.getUint8(at + 1)) +
    String.fromCharCode(view.getUint8(at + 2)) +
    String.fromCharCode(view.getUint8(at + 3))
  )
}

/**
 * The encoder behind both exports: `interleaved` is L,R,L,R,… (stereo) or the single channel
 * (mono), full-scale samples in −1..+1, clamped and quantized to 16-bit PCM.
 *
 * An odd trailing sample on a multi-channel call completes its frame with silence rather than
 * throwing: a caller that hands over a half frame (a truncated copy, a loop that stepped past the
 * end) gets a whole, playable file with a silent last channel, which is what the app wants from a
 * copy that arrived short.
 */
function encodePcm16(interleaved: Float32Array, sampleRate: number, channels: number): ArrayBuffer {
  const rate = requireSampleRate(sampleRate)
  if (!Number.isInteger(channels) || channels < 1 || channels > MAX_WAV_CHANNELS) {
    throw new Error(`invalid channel count ${channels}: this encoder writes 1..${MAX_WAV_CHANNELS} channels`)
  }
  const channelsPerFrame = channels
  const frames = Math.ceil(interleaved.length / channelsPerFrame)
  const samples = frames * channelsPerFrame
  const dataBytes = samples * 2
  const blockAlign = channelsPerFrame * 2

  const out = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes)
  const view = new DataView(out)

  writeFourCc(view, 0, 'RIFF')
  view.setUint32(4, WAV_HEADER_BYTES - 8 + dataBytes, true)
  writeFourCc(view, 8, 'WAVE')
  writeFourCc(view, 12, 'fmt ')
  view.setUint32(16, FMT_BODY_BYTES, true)
  view.setUint16(20, FORMAT_PCM, true)
  view.setUint16(22, channelsPerFrame, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  writeFourCc(view, 36, 'data')
  view.setUint32(40, dataBytes, true)

  for (let i = 0; i < samples; i++) {
    view.setInt16(WAV_HEADER_BYTES + i * 2, quantizePcm16(i < interleaved.length ? interleaved[i] : 0), true)
  }
  return out
}

/**
 * Encode 16-bit PCM **stereo**. `interleaved` is L,R,L,R,… with samples in −1..+1.
 *
 * Values outside −1..+1 clamp (see `quantizePcm16`: the app's DSP reaches the ceiling, and a
 * wrap-around there is an audible crackle).
 */
export function encodeWavStereo(interleaved: Float32Array, sampleRate: number): ArrayBuffer {
  return encodePcm16(interleaved, sampleRate, 2)
}

/** Encode 16-bit PCM **mono**. Same clamping and quantization as the stereo encoder. */
export function encodeWavMono(samples: Float32Array, sampleRate: number): ArrayBuffer {
  return encodePcm16(samples, sampleRate, 1)
}

export type DecodedWav = {
  /** One `Float32Array` per channel, each `frames` long, samples in −1..+1. */
  channels: Float32Array[]
  sampleRate: number
  frames: number
}

type WavFormat = {
  formatTag: number
  channels: number
  sampleRate: number
  bitsPerSample: number
}

/**
 * How many bytes a WAV of `seconds` of audio takes: the 44-byte header plus 2 bytes per sample.
 *
 * Callers compare this against a memory cap (`BUFFER_STRETCH_MAX_BUFFER_SEC` is the app's), so it
 * is the exact encoded length, not an estimate: `encodeWavStereo(new Float32Array(frames * 2), …)`
 * is byte-for-byte this number. Non-finite input collapses to the header alone, so a caller with a
 * track length it cannot read gets 44 — under every cap — rather than `NaN`, which compares false
 * against every bound and silently disables the check.
 */
export function wavByteLength(seconds: number, sampleRate: number, channels: number): number {
  if (!Number.isFinite(seconds) || !Number.isFinite(sampleRate)) {
    return WAV_HEADER_BYTES
  }
  const frames = Math.max(0, Math.floor(seconds * sampleRate))
  const channelCount = Number.isFinite(channels) ? Math.max(1, Math.floor(channels)) : 1
  return WAV_HEADER_BYTES + frames * channelCount * 2
}

/**
 * Read a RIFF/WAVE file: the files this module encodes, plus canonical PCM (8/16/24/32-bit) and
 * IEEE float (32/64-bit), mono through `MAX_WAV_CHANNELS` channels.
 *
 * Chunk walking is the RIFF contract, not a list of known offsets: each chunk is a 4-byte id, a
 * 4-byte little-endian body size, that many body bytes, and **one padding byte when the size is
 * odd** (RIFF chunks are word-aligned, and the pad byte is not part of the chunk). Unknown chunks
 * — `LIST`, `fact`, `cue `, `plst`, a vendor's private id — are skipped by their declared size, so
 * a metadata block in front of `data` never misparses as audio.
 *
 * A short `data` chunk decodes **short, it does not throw**: a stream that died mid-transfer is a
 * file with fewer frames than its header promises, and the app's cache gate decides what to do
 * with that by comparing the decoded length against `RunTimeTicks` (`END_OF_TRACK_TOLERANCE_SEC`).
 * A decoder that threw on it would hide the fact the gate exists to catch.
 */
export function decodeWav(buffer: ArrayBuffer): DecodedWav {
  const total = buffer.byteLength
  if (total < 12) {
    throw new Error(`not a RIFF/WAVE file: ${total} bytes is shorter than the 12-byte RIFF header`)
  }
  const view = new DataView(buffer)
  const form = readFourCc(view, 0)
  if (form !== 'RIFF') {
    throw new Error(`not a RIFF/WAVE file: the form id at byte 0 is "${form}", expected "RIFF"`)
  }
  const wave = readFourCc(view, 8)
  if (wave !== 'WAVE') {
    throw new Error(`not a WAVE file: the form type at byte 8 is "${wave}", expected "WAVE"`)
  }

  let format: WavFormat | null = null
  let dataStart = -1
  let dataBytes = 0

  // The first chunk header sits at 12: RIFF(4) + size(4) + WAVE(4).
  let at = 12
  while (at + 8 <= total) {
    const id = readFourCc(view, at)
    const size = view.getUint32(at + 4, true)
    const body = at + 8
    const available = Math.min(size, total - body)
    if (id === 'fmt ' && format === null) {
      if (available < FMT_BODY_BYTES) {
        throw new Error(`the fmt chunk carries ${available} bytes, too few to describe the format`)
      }
      // fmt body offsets: tag 0, channels 2, rate 4, byteRate 8, blockAlign 12, bits 14.
      // (The absolute byte offsets 20/22/24/34 in the header doc above are these plus the
      //  20 bytes that precede the fmt body in a canonical file — adding them here is the swap
      //  that the probe fixtures fell into.)
      format = {
        formatTag: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      }
    } else if (id === 'data' && dataStart < 0) {
      dataStart = body
      dataBytes = Math.max(0, available)
    }
    // Body, then the word-alignment pad byte when the body size is odd.
    at = body + size + (size % 2)
  }

  if (format === null) {
    throw new Error(`missing the fmt chunk: ${total} bytes of "${wave}" container carry no format header`)
  }
  if (dataStart < 0) {
    throw new Error(`missing the data chunk: the file declares ${format.channels} channel(s) and no audio`)
  }

  const { formatTag, channels, sampleRate, bitsPerSample } = format
  if (formatTag !== FORMAT_PCM && formatTag !== FORMAT_IEEE_FLOAT) {
    throw new Error(`unsupported format tag ${formatTag} at byte 20: this decoder reads PCM (1) and IEEE float (3)`)
  }
  if (channels < 1) {
    throw new Error(`unsupported channel count ${channels}: a WAV file has at least 1 channel`)
  }
  if (channels > MAX_WAV_CHANNELS) {
    throw new Error(`unsupported channel count ${channels}: this decoder reads up to ${MAX_WAV_CHANNELS} channels`)
  }
  if (sampleRate < 1) {
    throw new Error(`unsupported sample rate ${sampleRate}: it must be above 0`)
  }
  const isFloat = formatTag === FORMAT_IEEE_FLOAT
  const supportedBits = isFloat ? [32, 64] : [8, 16, 24, 32]
  if (!supportedBits.includes(bitsPerSample)) {
    throw new Error(
      `unsupported bit depth ${bitsPerSample} for format tag ${formatTag}: ` +
        `this decoder reads ${supportedBits.join('/')} bit ${isFloat ? 'float' : 'PCM'}`,
    )
  }

  const bytesPerSample = bitsPerSample / 8
  const stride = channels * bytesPerSample
  // A declared data size the file cannot supply is a truncated transfer: decode what is here.
  const frames = Math.floor(dataBytes / stride)
  if (frames < 1) {
    throw new Error(
      `the data chunk carries ${dataBytes} byte(s), which is no complete ${bitsPerSample}-bit ` +
        `${channels}-channel frame (${stride} bytes per frame)`,
    )
  }

  const out: Float32Array[] = []
  for (let c = 0; c < channels; c++) {
    out.push(new Float32Array(frames))
  }
  for (let frame = 0; frame < frames; frame++) {
    const frameAt = dataStart + frame * stride
    for (let c = 0; c < channels; c++) {
      out[c][frame] = readSample(view, frameAt + c * bytesPerSample, bitsPerSample, isFloat)
    }
  }
  return { channels: out, sampleRate, frames }
}

/**
 * One little-endian sample, scaled to −1..+1.
 *
 * The integer depths divide by their own headroom (8-bit unsigned with its 128 centre, 16-bit
 * signed by 32768 — the scale `quantizePcm16` writes), so a file this module encodes reads back
 * with the samples it carried. Float files are read as what they are.
 */
function readSample(view: DataView, at: number, bitsPerSample: number, isFloat: boolean): number {
  switch (bitsPerSample) {
    case 8:
      return (view.getUint8(at) - 128) / 128
    case 16:
      return view.getInt16(at, true) / 32768
    case 24: {
      const raw = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16)
      return (raw & 0x800000 ? raw - 0x1000000 : raw) / 8388608
    }
    case 32:
      return isFloat ? view.getFloat32(at, true) : view.getInt32(at, true) / 2147483648
    default:
      return view.getFloat64(at, true)
  }
}
