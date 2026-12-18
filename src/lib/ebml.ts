/**
 * EBML (ISO/IEC 14971 / Matroska) primitives + Opus packet accounting.
 *
 * This is the byte layer of the mesh route: the app's processed copy is a sequence of FILES today,
 * and a `src` write is audible (AGENTS.md: 0.035-0.467 s of playhead lag and up to one paused sample
 * per seam). Appending to a SourceBuffer is the shape a DASH player uses — one `src`, fragments with
 * monotonic timestamps, `remove()` behind the playhead — and Blink tells us the container must be
 * WebM with Opus: `MediaSource.isTypeSupported` refuses every PCM-in-MP4 codec string (f321, ipcm,
 * s16le, s16be, s241) while accepting `audio/webm; codecs="opus"`, and `AudioEncoder.isConfigSupported`
 * accepts opus 48 kHz stereo (measured, `dsp-stretch-probe.html`'s `mse …` rows).
 *
 * Two encodings are load-bearing and easy to get quietly wrong, so they live here with tests:
 *
 * - **vint**: Matroska sizes are variable-length integers whose leading ones mark the width (7 value
 *   bits, then 14, 21, 28 …). A size written at the wrong width is a parser that reads the file
 *   shifted by a byte.
 * - **Float64 in extended multiplexed code** is NOT IEEE-754: sign, an 11-bit biased exponent
 *   (bias 127), and the mantissa's hidden bit stored explicitly. `1.0` is `3f c0 …`; eight zero
 *   bytes is `0`. `TimecodeScale`, `Duration` and `Timecode` all use it.
 * - **a `u*` payload is never empty**: `FlagLacing 0` is `9c 81 00`, and `Timecode 0` is `e7 81 00`.
 *   A zero-length unsigned element is a parse refusal, not a compact zero (see `ebmlUintPayload`).
 *
 * Opus accounting: `BlockDuration` and the block's `TimeSlice` must match the number of samples the
 * packet decodes to, and the only way to know that is the packet's own TOC — so the lengths and the
 * frame count are parsed here rather than assumed from the encoder request.
 */

/** A vint width: the marker bits, and the smallest value that must use this width. */
const VINT_WIDTHS = [
  { size: 1, marker: 0x80, min: 0 },
  { size: 2, marker: 0x40, min: 128 },
  { size: 3, marker: 0x20, min: 16384 },
  { size: 4, marker: 0x10, min: 2097152 },
  { size: 5, marker: 0x08, min: 268435456 },
  { size: 6, marker: 0x04, min: 34359738368 },
  { size: 7, marker: 0x02, min: 4398046511104 },
  { size: 8, marker: 0x01, min: 562949953421312 },
]

/** The canonical (smallest) width for a size. */
export function writeVint(value: number): Uint8Array {
  if (!Number.isFinite(value) || value < 0) throw new Error(`writeVint: ${value} is not a size`)
  for (const w of VINT_WIDTHS) {
    const max = Math.pow(2, 7 * w.size) - 1
    if (value > max) continue
    const out = new Uint8Array(w.size)
    // The value is plain binary in the bits the marker does not take: 7*size bits, of which the
    // top 8-size live in the first byte next to the marker.
    out[0] = (w.marker | Math.floor(value / Math.pow(2, 8 * (w.size - 1)))) & 0xff
    for (let i = 1; i < w.size; i += 1) {
      out[i] = Math.floor(value / Math.pow(2, 8 * (w.size - 1 - i))) & 0xff
    }
    return out
  }
  throw new Error(`writeVint: ${value} is larger than an 8-byte vint`)
}

export type Vint = { value: number; size: number; next: number }

export function readVint(data: Uint8Array, offset: number): Vint {
  if (offset >= data.length) throw new Error('readVint: offset past the end of the buffer')
  const first = data[offset]
  if (first === 0) throw new Error('readVint: a zero byte is not a vint marker')
  let size = 1
  while (size < 8 && (first & (0x80 >> (size - 1))) === 0) size += 1
  if (offset + size > data.length) throw new Error('readVint: truncated vint')
  let value = first & (0xff >> size)
  for (let i = 1; i < size; i += 1) value = value * 256 + data[offset + i]
  return { value, size, next: offset + size }
}

/** An EBML element: id bytes, a vint size, then the payload. */
export function ebmlElement(id: readonly number[], payload: Uint8Array): Uint8Array {
  const size = writeVint(payload.length)
  const out = new Uint8Array(id.length + size.length + payload.length)
  out.set(id, 0)
  out.set(size, id.length)
  out.set(payload, id.length + size.length)
  return out
}

/**
 * Matroska unsigned-integer payload: big-endian, minimal — **and never zero bytes long.**
 *
 * "Minimal" for a u* element means the fewest bytes that carry the value, and for 0 that reads
 * naturally as "no bytes". A real parser refuses that. Measured in Chromium 149
 * (`/tmp/opencode/pw/mse-tracks-bisect.cjs`): the app's init segment — header, TrackType, CodecID,
 * OpusHead and floats all matching what Chromium's own writer emits — was refused with a SourceBuffer
 * `error` **only** while `FlagLacing 0` was spelled `9c 80` (an empty payload). Spelled `9c 81 00`,
 * `9c 82 00 00`, or left absent, the same bytes landed on `readyState 1` with `audio.duration`
 * readable. The first cluster's `Timecode 0` is the identical shape (`e7 80` → `e7 81 00`), and that
 * is the first append of every song.
 */
export function ebmlUintPayload(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0) throw new Error(`ebmlUintPayload: ${value} is not a count`)
  const bytes: number[] = []
  let rest = value
  while (rest > 0) {
    bytes.unshift(rest & 0xff)
    rest = Math.floor(rest / 256)
  }
  if (bytes.length === 0) bytes.push(0)
  return Uint8Array.from(bytes)
}

const IEEE = () => new DataView(new ArrayBuffer(8))

/**
 * Float64 in extended multiplexed code (Matroska's "floating-point"): sign in the top bit, an
 * 11-bit exponent biased by 127 (7 bits here, 1 in the next byte), then the 52-bit mantissa with
 * its hidden bit stored, 7 bits in that same byte and the rest in bytes 2..7.
 */
export function ecmEncodeFloat64(value: number): Uint8Array {
  const out = new Uint8Array(8)
  if (value === 0) return out
  if (!Number.isFinite(value)) throw new Error(`ecmEncodeFloat64: ${value} cannot be written to the timeline`)
  const neg = value < 0
  const d = IEEE()
  d.setFloat64(0, Math.abs(value), false)
  const hi = d.getUint32(0, false)
  const lo = d.getUint32(4, false)
  const ieeeExp = (hi >>> 20) & 0x7ff
  const mant52 = (hi & 0xfffff) * 0x100000000 + lo
  let exp: number
  let m53: number
  if (ieeeExp === 0) {
    exp = 1
    m53 = mant52
  } else {
    exp = ieeeExp - 1023 + 127
    m53 = 0x10000000000000 + mant52
  }
  out[0] = ((neg ? 0x80 : 0) | Math.floor(exp / 2)) & 0xff
  out[1] = (((exp & 1) << 7) | (Math.floor(m53 / Math.pow(2, 46)) & 0x7f)) & 0xff
  // The 46 bits under byte1 fill bytes 2..6 and the top 6 bits of byte7; the payload's last two
  // bits are padding at the least-significant end.
  const rest = m53 % Math.pow(2, 46)
  for (let i = 0; i < 5; i += 1) {
    out[2 + i] = Math.floor(rest / Math.pow(2, 38 - 8 * i)) & 0xff
  }
  out[7] = ((rest % 64) << 2) & 0xff
  return out
}

export function ecmDecodeFloat64(data: Uint8Array, offset = 0): number {
  if (data.length - offset < 8) throw new Error('ecmDecodeFloat64: a Float64 element needs 8 bytes')
  const sign = data[offset] & 0x80
  const exp = ((data[offset] & 0x7f) << 1) | (data[offset + 1] >> 7)
  if (exp === 0) return sign ? -0 : 0
  let m53 = (data[offset + 1] & 0x7f) * Math.pow(2, 46)
  for (let i = 0; i < 5; i += 1) m53 += data[offset + 2 + i] * Math.pow(2, 38 - 8 * i)
  m53 += (data[offset + 7] & 0xfc) >> 2
  const hidden = m53 >= 0x10000000000000
  const mant52 = m53 % 0x10000000000000
  const ieeeExp = exp === 1 && !hidden ? 0 : (exp + 1023 - 127) & 0x7ff
  const d = IEEE()
  // The 52-bit mantissa splits 20/32 across the IEEE words: the high word carries sign +
  // exponent + mantissa[51:32], the low word carries mantissa[31:0].
  d.setUint32(0, ((sign ? 0x80000000 : 0) | (ieeeExp << 20) | Math.floor(mant52 / 0x100000000)) >>> 0, false)
  d.setUint32(4, (mant52 % 0x100000000) >>> 0, false)
  return d.getFloat64(0, false)
}

/**
 * The RFC 6716 TOC: 3-bit frame-count code, s1, s2 (channels), 3-bit config.
 * Code 7 is "the length of each frame is coded in one byte", so the count comes from the packet.
 */
export function opusFrameCount(toc: number, frameLengths?: readonly number[]): number {
  const code = (toc >> 5) & 7
  const s1 = (toc >> 4) & 1
  switch (code) {
    case 0: return 1
    case 1: return 2
    case 2: return 3
    case 3: return 4 + s1
    case 4: return 16 + s1
    // Code 5 is CBR and is always 2 frames; code 6 is the VBR form where s1 is the multiplier.
    case 5: return 2
    case 6: return 2 * s1
    case 7: {
      if (!frameLengths) throw new Error('opusFrameCount: code 7 carries a length per frame, so the lengths are required')
      return frameLengths.length
    }
    default: return 1
  }
}

/** The config number is the frame duration: 2.5/5/10/20/40/60 ms (SILK), 2.5/5/10/20 (hybrid),
 *  2.5/5/10/15/20 (CELT). In samples at Opus's 48 kHz timeline. */
const OPUS_FRAME_SAMPLES_BY_CONFIG: number[] = [
  120, 240, 480, 960, 1920, 2880, // 0-5   SILK NB
  120, 240, 480, 960, 1920, 2880, // 6-11  SILK MB
  120, 240, 480, 960,              // 12-15 hybrid, stereo
  120, 240, 480, 720, 960,         // 16-20 CELT
]

export function opusFrameSamples(config: number): number {
  const s = OPUS_FRAME_SAMPLES_BY_CONFIG[config]
  if (s === undefined) throw new Error(`opusFrameSamples: config ${config} is outside 0..20`)
  return s
}

export type OpusPacket = {
  /** The coded lengths, excluding the TOC and the length bytes themselves. Empty for code 0. */
  lengths: number[]
  frameCount: number
  channels: 1 | 2
  config: number
  samples: number
  /** TOC + length bytes + the terminating zero, i.e. where the payload starts. */
  totalBytes: number
}

/**
 * Read one packet's TOC and lengths at `offset` (no slicing: a packet stream stays intact).
 *
 * The config NUMBER is not the TOC's low 3 bits: RFC 6716 Table 5 derives its top 2 bits from the
 * frame-count code (codes 0-2 -> 0-7, 3-4 -> 8-15, 5-6 -> 16-17/16-20, 7 -> the full 5 bits from
 * s1/s2 plus the 3 coded bits). A frame duration read off the raw 3 bits is wrong for every
 * packet that is not SILK narrowband, and the block's duration would advance the timeline short.
 */
export function parseOpusPacket(data: Uint8Array, offset: number): OpusPacket {
  if (offset >= data.length) throw new Error('parseOpusPacket: nothing to read at this offset (empty)')
  const toc = data[offset]
  const code = (toc >> 5) & 7
  const s1 = (toc >> 4) & 1
  const s2 = (toc >> 3) & 1
  const configBits = toc & 7
  // Code 7's config number is the FULL 5 bits — s1 at bit 4, s2 at bit 2, the 3 coded bits below
  // them (so 0xe1 is config 2 = 5 ms mono, as RFC 6716's example packet shows). Every other code
  // derives the top 2 bits from the frame-count code.
  const config = code === 7
    ? ((s1 << 4) | (s2 << 2) | configBits)
    : code <= 2
      ? configBits
      : code === 3 || code === 4
        ? 8 + configBits
        : 16 + configBits
  const lengths: number[] = []
  let at = offset + 1

  if (code === 0) {
    // A single frame: its length is the whole rest of the packet, and nothing is coded.
  } else if (code === 7) {
    // One byte per frame, terminated by a zero byte.
    for (;;) {
      if (at >= data.length) throw new Error('parseOpusPacket: truncated (no terminating zero for the coded lengths)')
      const len = data[at]
      at += 1
      if (len === 0) break
      lengths.push(len)
    }
  } else {
    if (at >= data.length) throw new Error('parseOpusPacket: truncated (the cbr length byte is missing)')
    const len = data[at]
    at += 1
    const frames = opusFrameCount(toc)
    for (let i = 0; i < frames; i += 1) lengths.push(len)
  }

  const frameCount = opusFrameCount(toc, lengths)
  if (code !== 0 && lengths.length !== frameCount) {
    throw new Error(`parseOpusPacket: truncated (the TOC promises ${frameCount} frames, ${lengths.length} lengths were coded)`)
  }
  // Code 6 with s1=0 is the "0 frames" corner of the table. A packet with no frames has no
  // duration, and a zero-duration block is a timeline that never advances: say so.
  if (frameCount < 1) {
    throw new Error(`parseOpusPacket: unsupported packet (TOC ${toc.toString(16)} codes ${frameCount} frames)`)
  }
  const channels: 1 | 2 = s2 === 1 ? 2 : 1
  return {
    lengths,
    frameCount,
    channels,
    config,
    samples: frameCount * opusFrameSamples(config),
    totalBytes: at - offset,
  }
}
