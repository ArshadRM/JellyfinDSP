import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  MAX_WAV_CHANNELS,
  WAV_HEADER_BYTES,
  decodeWav,
  encodeWavMono,
  encodeWavStereo,
  quantizePcm16,
  wavByteLength,
} from './wav.ts'

/**
 * The WAV container contract, asserted on bytes.
 *
 * AGENTS.md ("Fixtures must have a valid `fmt` chunk") records the defect this file exists to make
 * impossible: a probe fixture wrote **channels at byte 20** and **bits at byte 22**, so a stereo
 * file announced `wFormatTag` 2 (ADPCM) and every stereo fixture died with
 * `MEDIA_ERR_SRC_NOT_SUPPORTED`, while mono worked only because both swapped values happened to
 * be 1. A fixture that decodes *short* is invisible in a row comparing two states of the same
 * fixture and fatal in one that needs N seconds of media — so the header layout is asserted by
 * byte offset, on the encoder's own output, and the decoder's chunk walk is asserted against files
 * with chunks in them this module has never written.
 */

/** The 16-bit step: everything a round trip may lose is inside one of these. */
const STEP = 1 / 32768

const view = (buf: ArrayBuffer) => new DataView(buf)
const four = (buf: ArrayBuffer, at: number) => {
  const v = view(buf)
  return String.fromCharCode(v.getUint8(at)) + String.fromCharCode(v.getUint8(at + 1)) +
    String.fromCharCode(v.getUint8(at + 2)) + String.fromCharCode(v.getUint8(at + 3))
}

/** A private copy of an encoded file, so a row that rewites a field cannot leak into the next. */
const patched = (src: ArrayBuffer, write: (v: DataView) => void): ArrayBuffer => {
  const copy = new Uint8Array(src.byteLength)
  copy.set(new Uint8Array(src))
  write(new DataView(copy.buffer))
  return copy.buffer
}

const writeId = (v: DataView, at: number, id: string) => {
  for (let i = 0; i < 4; i++) {
    v.setUint8(at + i, id.charCodeAt(i))
  }
}

const sine = (frames: number, sampleRate: number, hz: number, amp: number, phase = 0) => {
  const out = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * hz * i) / sampleRate + phase)
  }
  return out
}

const interleave = (l: Float32Array, r: Float32Array) => {
  const out = new Float32Array(l.length * 2)
  for (let i = 0; i < l.length; i++) {
    out[i * 2] = l[i]
    out[i * 2 + 1] = r[i]
  }
  return out
}

/** A canonical 44-byte header with the caller's fmt fields, plus the caller's data bytes. */
const buildWav = (channels: number, sampleRate: number, tag: number, bits: number, data: Uint8Array): ArrayBuffer => {
  const out = new Uint8Array(WAV_HEADER_BYTES + data.length)
  const v = new DataView(out.buffer)
  const block = channels * (bits / 8)
  writeId(v, 0, 'RIFF')
  v.setUint32(4, 36 + data.length, true)
  writeId(v, 8, 'WAVE')
  writeId(v, 12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, tag, true)
  v.setUint16(22, channels, true)
  v.setUint32(24, sampleRate, true)
  v.setUint32(28, sampleRate * block, true)
  v.setUint16(32, block, true)
  v.setUint16(34, bits, true)
  writeId(v, 36, 'data')
  v.setUint32(40, data.length, true)
  out.set(data, WAV_HEADER_BYTES)
  return out.buffer
}

/**
 * Insert a chunk at byte offset `at`, with the RIFF word-pad byte when its size is odd, and fix
 * the RIFF container size — i.e. a *legal* file this encoder has never written.
 */
const insertChunk = (src: ArrayBuffer, at: number, id: string, body: Uint8Array): ArrayBuffer => {
  const srcBytes = new Uint8Array(src)
  const pad = body.length % 2
  const out = new Uint8Array(srcBytes.length + 8 + body.length + pad)
  out.set(srcBytes.subarray(0, at), 0)
  const v = new DataView(out.buffer)
  writeId(v, at, id)
  v.setUint32(at + 4, body.length, true)
  out.set(body, at + 8)
  if (pad === 1) {
    out[at + 8 + body.length] = 0
  }
  out.set(srcBytes.subarray(at), at + 8 + body.length + pad)
  v.setUint32(4, out.length - 8, true)
  return out.buffer
}

const maxAbsError = (a: Float32Array, b: Float32Array) => {
  let worst = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    worst = Math.max(worst, Math.abs(a[i] - b[i]))
  }
  return worst
}

test('the header fields land on the documented byte offsets — the swapped-fmt trap, pinned', () => {
  const frames = 64
  const buf = encodeWavStereo(new Float32Array(frames * 2), 44100)
  const v = view(buf)

  assert.equal(four(buf, 0), 'RIFF', 'byte 0: RIFF')
  assert.equal(v.getUint32(4, true), buf.byteLength - 8, 'byte 4: container size = total - 8')
  assert.equal(four(buf, 8), 'WAVE', 'byte 8: WAVE')
  assert.equal(four(buf, 12), 'fmt ', 'byte 12: fmt ')
  assert.equal(v.getUint32(16, true), 16, 'byte 16: fmt chunk size 16')

  // The trap, one assertion per field: 20 is wFormatTag, 22 is channels, 34 is bits.
  assert.equal(v.getUint16(20, true), 1, 'byte 20: wFormatTag 1 = PCM (writing channels here announced ADPCM)')
  assert.equal(v.getUint16(22, true), 2, 'byte 22: channels')
  assert.equal(v.getUint32(24, true), 44100, 'byte 24: sample rate')
  assert.equal(v.getUint32(28, true), 44100 * 4, 'byte 28: byte rate = rate * block align')
  assert.equal(v.getUint16(32, true), 4, 'byte 32: block align = channels * 2')
  assert.equal(v.getUint16(34, true), 16, 'byte 34: bits per sample (writing bits here made channels the tag)')

  assert.equal(four(buf, 36), 'data', 'byte 36: data')
  assert.equal(v.getUint32(40, true), frames * 2 * 2, 'byte 40: data size in bytes')
  assert.equal(buf.byteLength, WAV_HEADER_BYTES + frames * 4, 'the file is header + samples, nothing else')
})

test('a mono file carries the same header shape with channels = 1 and a 2-byte block align', () => {
  const buf = encodeWavMono(new Float32Array(120), 48000)
  const v = view(buf)
  assert.equal(four(buf, 12), 'fmt ')
  assert.equal(v.getUint16(20, true), 1, 'byte 20 stays the format tag')
  assert.equal(v.getUint16(22, true), 1, 'byte 22 channels')
  assert.equal(v.getUint32(24, true), 48000, 'byte 24 rate')
  assert.equal(v.getUint32(28, true), 48000 * 2, 'byte 28 byte rate')
  assert.equal(v.getUint16(32, true), 2, 'byte 32 block align')
  assert.equal(v.getUint16(34, true), 16, 'byte 34 bits')
})

test('encode -> decode round-trips rate, frames, channel count and the samples inside one 16-bit step', () => {
  const rate = 44100
  const l = sine(1024, rate, 220, 0.9)
  const r = sine(1024, rate, 440, 0.5, 1.1)
  const d = decodeWav(encodeWavStereo(interleave(l, r), rate))

  assert.equal(d.sampleRate, rate, 'sample rate survives the round trip')
  assert.equal(d.frames, 1024, 'frame count survives the round trip')
  assert.equal(d.channels.length, 2, 'channel count survives the round trip')
  assert.ok(d.channels[0] instanceof Float32Array && d.channels[1] instanceof Float32Array, 'channels are Float32Array')
  assert.equal(d.channels[0].length, 1024, 'each channel is frames long')
  assert.equal(d.channels[1].length, 1024)

  const worstL = maxAbsError(l, d.channels[0])
  const worstR = maxAbsError(r, d.channels[1])
  assert.ok(worstL <= STEP + 1e-9, `L is within one 16-bit step of the source: max ${worstL}`)
  assert.ok(worstR <= STEP + 1e-9, `R is within one 16-bit step of the source: max ${worstR}`)
  assert.ok(worstL > 0 && worstR > 0, 'a 16-bit encoding is not bit-exact — the row means a quantized round trip')
})

test('stereo deinterleaves: channel 0 is the L samples, channel 1 the R samples', () => {
  const rate = 48000
  const l = sine(256, rate, 220, 0.9)
  const r = sine(256, rate, 220, 0.9, Math.PI / 2)
  const d = decodeWav(encodeWavStereo(interleave(l, r), rate))

  assert.ok(maxAbsError(d.channels[0], d.channels[1]) > 0.5, 'L and R really differ in the decoded file')
  assert.ok(maxAbsError(d.channels[0], l) <= STEP + 1e-9, 'channel 0 carries L')
  assert.ok(maxAbsError(d.channels[1], r) <= STEP + 1e-9, 'channel 1 carries R (not a copy of L)')
})

test('mono encodes and decodes as 1 channel with the same length', () => {
  const rate = 8000
  const mono = sine(500, rate, 220, 0.75)
  const d = decodeWav(encodeWavMono(mono, rate))
  assert.equal(d.channels.length, 1, 'one channel')
  assert.equal(d.frames, 500, 'the same number of frames in as out')
  assert.equal(d.channels[0].length, d.frames, 'the channel is frames long')
  assert.equal(d.sampleRate, rate)
  assert.ok(maxAbsError(mono, d.channels[0]) <= STEP + 1e-9, 'quantization only, max ' + maxAbsError(mono, d.channels[0]))
})

test('+2.0 and -2.0 clamp to the int16 endpoints: 32767 and -32768, with no wrap-around', () => {
  const loud = new Float32Array([2, -2, 1, -1, 0.5, -0.5])
  const buf = encodeWavStereo(loud, 44100)
  const v = view(buf)

  assert.equal(v.getInt16(44, true), 32767, 'byte 44 (first L sample): the int16 ceiling, not 65536 mod 65536')
  assert.equal(v.getInt16(46, true), -32768, 'byte 46 (first R sample): the int16 floor')
  assert.equal(v.getInt16(48, true), 32767, 'a full-scale +1 lands on the ceiling too')
  assert.equal(v.getInt16(50, true), -32768, 'and -1 on the floor')

  const d = decodeWav(buf)
  assert.ok(d.channels[0][0] > 0.99, `2.0 reads back as +full scale (${d.channels[0][0]}), never negative`)
  assert.equal(d.channels[1][0], -1, '-2.0 reads back as exactly -1.0')
  assert.ok(d.channels[0][1] > 0.99, 'the second L sample (1.0) is positive as well')
  assert.ok(d.channels[1][1] < -0.99)
  assert.equal(d.channels[0][2], Math.round(0.5 * 32768) / 32768, 'an in-range sample quantizes to the nearest step')
})

test('quantizePcm16 clamps and never wraps, and a non-finite sample is silence', () => {
  assert.equal(quantizePcm16(1), 32767)
  assert.equal(quantizePcm16(1.4), 32767, 'past full scale stays at the ceiling: setInt16 would modulo it')
  assert.equal(quantizePcm16(2), 32767)
  assert.equal(quantizePcm16(Number.POSITIVE_INFINITY), 0, 'a non-finite sample is silence: the one rule for everything outside the finite range')
  assert.equal(quantizePcm16(-1), -32768)
  assert.equal(quantizePcm16(-2), -32768)
  assert.equal(quantizePcm16(Number.NEGATIVE_INFINITY), 0, 'and it is silence at both infinities, not a hard clip')
  assert.equal(quantizePcm16(0), 0)
  assert.equal(quantizePcm16(Number.NaN), 0, 'a DSP NaN is silence, deliberately, not DataView coercion by luck')
  assert.equal(quantizePcm16(0.5), 16384, 'round to nearest')
  assert.equal(quantizePcm16(-0.5), -16384)
  for (const v of [1.2, 1.9, 3.5, 400]) {
    assert.ok(quantizePcm16(v) > 0, `${v} must never read as a negative sample (an audible crackle)`)
  }
  for (const v of [-1.2, -1.9, -3.5, -400]) {
    assert.ok(quantizePcm16(v) < 0, `${v} clamps at the floor`)
  }
})

test('a half frame completes with a silent channel, and a bad sample rate is refused', () => {
  const odd = decodeWav(encodeWavStereo(new Float32Array([0.5]), 44100))
  assert.equal(odd.frames, 1, 'one frame from one sample')
  assert.equal(odd.channels[1].length, 1)
  assert.equal(odd.channels[1][0], 0, 'the missing R channel is silence, not a shifted frame')
  assert.ok(Math.abs(odd.channels[0][0] - 0.5) <= STEP)

  const nan = decodeWav(encodeWavMono(new Float32Array([Number.NaN, 0.25, Number.POSITIVE_INFINITY]), 44100))
  assert.equal(nan.channels[0][0], 0, 'NaN -> silence')
  assert.equal(nan.channels[0][2], 0, 'inf -> silence, the same rule: a non-finite sample is a broken measurement, not a loud one')
  assert.ok(Math.abs(nan.channels[0][1] - 0.25) <= STEP)

  assert.throws(() => encodeWavMono(new Float32Array(4), 0), /sample rate/)
  assert.throws(() => encodeWavMono(new Float32Array(4), Number.NaN), /sample rate/)
  assert.throws(() => encodeWavMono(new Float32Array(4), -44100), /sample rate/)
  assert.throws(() => encodeWavStereo(new Float32Array(4), Number.POSITIVE_INFINITY), /sample rate/)
})

test('an unknown chunk is skipped by its declared size — including a LIST with an odd size and its pad byte', () => {
  const rate = 44100
  const l = sine(400, rate, 220, 0.8)
  const r = sine(400, rate, 330, 0.4)
  const src = encodeWavStereo(interleave(l, r), rate)
  const original = decodeWav(src)

  // LIST's size counts its own "INFO" fourcc: 4 + 3 = 7, odd, so a pad byte follows it.
  const list = new Uint8Array(7)
  const lv = new DataView(list.buffer)
  writeId(lv, 0, 'INFO')
  list[4] = 0x61
  list[5] = 0x62
  list[6] = 0x63
  const withList = insertChunk(src, 36, 'LIST', list)
  assert.equal(view(withList).getUint32(4, true), withList.byteLength - 8, 'the RIFF size was fixed, so the file is legal')
  assert.equal(withList.byteLength, src.byteLength + 8 + 7 + 1, 'chunk header + odd body + one pad byte')

  const d = decodeWav(withList)
  assert.equal(d.frames, original.frames, 'the pad byte is not a sample: same frame count as the original')
  assert.equal(d.channels.length, 2)
  assert.equal(d.sampleRate, rate)
  assert.equal(maxAbsError(d.channels[0], original.channels[0]), 0, 'and byte-identical samples')
  assert.equal(maxAbsError(d.channels[1], original.channels[1]), 0)

  // Several unknown chunks in front of data, one of them odd: the walk keys on ids and sizes.
  const fact = new Uint8Array(4)
  new DataView(fact.buffer).setUint32(0, 400, true)
  const cue = new Uint8Array(3)
  const stacked = insertChunk(insertChunk(withList, 36, 'fact', fact), 36, 'cue ', cue)
  const d2 = decodeWav(stacked)
  assert.equal(d2.frames, original.frames, 'a 3-byte chunk (padded) and a 4-byte chunk are both skipped')
  assert.equal(maxAbsError(d2.channels[0], original.channels[0]), 0, 'data still decodes from where it really is')
})

test('a data chunk shorter than it promises decodes SHORT — it does not throw', () => {
  const rate = 44100
  const frames = 200
  const src = encodeWavStereo(interleave(sine(frames, rate, 220, 0.8), sine(frames, rate, 220, 0.4)), rate)
  const declaredFrames = decodeWav(src).frames
  assert.equal(declaredFrames, frames)

  // Cut the transfer mid-stream: the header (and its data size) stays intact, the bytes run out,
  // and 610 bytes is not a whole number of 4-byte frames.
  const cut = 610
  const truncated = src.slice(0, WAV_HEADER_BYTES + cut)
  const expected = Math.floor(cut / 4)

  const d = decodeWav(truncated)
  assert.equal(d.frames, expected, `the frames the bytes carry (${expected} of ${frames}), not the header's promise`)
  assert.ok(d.frames < declaredFrames, 'and the row measures a genuinely short file')
  assert.equal(d.channels.length, 2, 'a short file is still stereo')
  assert.equal(maxAbsError(d.channels[0], decodeWav(src).channels[0]), 0, 'what it does carry is the real audio')
  assert.equal(d.sampleRate, rate, 'a short file is not a re-timed file')
})

test('a lying RIFF container size is tolerated: a streamed file decodes from its chunks', () => {
  const src = encodeWavStereo(interleave(sine(128, 44100, 220, 0.8), sine(128, 44100, 220, 0.2)), 44100)
  const known = decodeWav(src)
  // Writers that stream a WAV (a transcode piped to the client) often patch the size late or never.
  const zeroed = patched(src, (v) => v.setUint32(4, 0, true))
  const d = decodeWav(zeroed)
  assert.equal(d.frames, known.frames, 'the chunk walk, not byte 4, decides how much audio is here')
  assert.equal(maxAbsError(d.channels[0], known.channels[0]), 0)
})

test('the decoder refuses what it cannot read, and says what it found', () => {
  const data = new Uint8Array(16)
  const rate = 44100

  assert.throws(
    () => decodeWav(buildWav(2, rate, 2, 16, data)),
    /format tag 2/,
    'tag 2 is ADPCM — the value the swapped-fmt fixture announced',
  )
  assert.throws(() => decodeWav(buildWav(2, rate, 0, 16, data)), /format tag 0/)
  assert.throws(() => decodeWav(buildWav(2, rate, 0xfffe, 16, data)), /format tag 65534/, 'extensible is refused, not guessed')
  assert.throws(() => decodeWav(buildWav(2, rate, 1, 12, data)), /bit depth 12/)
  assert.throws(() => decodeWav(buildWav(2, rate, 3, 16, data)), /bit depth 16 for format tag 3/)
  assert.throws(
    () => decodeWav(buildWav(MAX_WAV_CHANNELS + 8, rate, 1, 16, new Uint8Array(64))),
    /channel count 16/,
    `more than ${MAX_WAV_CHANNELS} channels is a memory trap, not a feature`,
  )
  assert.throws(() => decodeWav(buildWav(0, rate, 1, 16, data)), /channel count 0/)
  assert.throws(() => decodeWav(buildWav(2, 0, 1, 16, data)), /sample rate 0/)
  assert.throws(() => decodeWav(buildWav(2, rate, 1, 16, new Uint8Array(0))), /no complete/, 'zero frames is not audio')
  assert.throws(() => decodeWav(buildWav(2, rate, 1, 16, new Uint8Array(3))), /no complete/, '3 bytes is not a 4-byte frame')
})

test('a container that is not RIFF/WAVE is refused by name', () => {
  const src = encodeWavStereo(new Float32Array(16), 44100)

  const notRiff = patched(src, (v) => writeId(v, 0, 'RIFX'))
  assert.throws(() => decodeWav(notRiff), /RIFX/, 'the id it found, not just "bad file"')

  const notWave = patched(src, (v) => writeId(v, 8, 'AVI '))
  assert.throws(() => decodeWav(notWave), /"AVI "/, 'a RIFF container is not a WAVE file')

  assert.throws(() => decodeWav(new ArrayBuffer(11)), /shorter than the 12-byte RIFF header/)
  assert.throws(() => decodeWav(new ArrayBuffer(0)), /shorter than the 12-byte RIFF header/)
})

test('a missing fmt or data chunk is named in the failure', () => {
  const src = encodeWavStereo(new Float32Array(32), 44100)

  const noFmt = patched(src, (v) => writeId(v, 12, 'FMT!'))
  assert.throws(() => decodeWav(noFmt), /fmt/, 'chunk ids are case-sensitive: "FMT!" is not "fmt "')

  const noData = patched(src, (v) => writeId(v, 36, 'DATa'))
  assert.throws(() => decodeWav(noData), /data/)

  const fmtTooSmall = patched(src, (v) => v.setUint32(16, 8, true))
  assert.throws(() => decodeWav(fmtTooSmall), /fmt chunk carries 8 bytes/, 'a header too small to describe the format is refused')
})

test('8-bit PCM, 24-bit PCM and 32-bit IEEE float decode to -1..+1', () => {
  const eight = decodeWav(buildWav(1, 8000, 1, 8, new Uint8Array([128, 255, 0, 192])))
  assert.equal(eight.frames, 4)
  assert.equal(eight.channels[0][0], 0, 'byte 128 is the unsigned centre: silence')
  assert.equal(eight.channels[0][1], 127 / 128)
  assert.equal(eight.channels[0][2], -1, 'byte 0 is the floor')
  assert.equal(eight.channels[0][3], 0.5)
  assert.equal(eight.sampleRate, 8000)

  const twentyFour = buildWav(1, 48000, 1, 24, new Uint8Array([0x00, 0x00, 0x80, 0x00, 0x00, 0x40, 0xff, 0xff, 0x7f]))
  const d24 = decodeWav(twentyFour)
  assert.equal(d24.frames, 3, '3 bytes per frame, 9 bytes of data')
  assert.equal(d24.channels[0][0], -1, '0x800000 is the 24-bit floor')
  assert.equal(d24.channels[0][1], 0.5)
  assert.equal(d24.channels[0][2], 8388607 / 8388608, 'and 0x7FFFFF sits just under +1')

  const floatBytes = new Uint8Array(12)
  const fv = new DataView(floatBytes.buffer)
  fv.setFloat32(0, 0.25, true)
  fv.setFloat32(4, -0.5, true)
  fv.setFloat32(8, 1, true)
  const d32 = decodeWav(buildWav(1, 44100, 3, 32, floatBytes))
  assert.equal(d32.frames, 3)
  assert.deepEqual(Array.from(d32.channels[0]), [0.25, -0.5, 1], 'float samples are read as what they are, at tag 3')

  const stereo8 = decodeWav(buildWav(2, 8000, 1, 8, new Uint8Array([128, 255, 0, 128])))
  assert.equal(stereo8.frames, 2, '8-bit stereo: 2 bytes per frame')
  assert.equal(stereo8.channels[0][1], -1, 'L carries byte 0')
  assert.equal(stereo8.channels[1][0], 127 / 128, 'R carries byte 255 — the channels are not the same bytes')
})

test('wavByteLength is the exact encoded length, for mono and stereo', () => {
  const rate = 44100
  const seconds = 2
  const stereoFrames = Math.floor(seconds * rate)
  const stereo = encodeWavStereo(new Float32Array(stereoFrames * 2), rate)
  assert.equal(wavByteLength(seconds, rate, 2), stereo.byteLength, 'header + 2 bytes x frames, exactly')

  const monoFrames = Math.floor(1.5 * rate)
  const mono = encodeWavMono(new Float32Array(monoFrames), rate)
  assert.equal(wavByteLength(1.5, rate, 1), mono.byteLength, 'mono matches too')

  assert.equal(wavByteLength(0.25, 48000, 1), WAV_HEADER_BYTES + 12000 * 2)
  assert.equal(wavByteLength(1, 44100, 2), WAV_HEADER_BYTES + 88200 * 2, '1 s of stereo = 88200 samples x 2 bytes')
  assert.equal(WAV_HEADER_BYTES, 44, 'the header the memory-cap comparisons start from')
  assert.ok(wavByteLength(60, 48000, 2) > wavByteLength(60, 48000, 1), 'channels cost bytes: a cap check must see them')
})

test('wavByteLength degrades to the header for a length the caller cannot read', () => {
  // 44 compares below every cap. NaN would compare false against every bound and switch the
  // app's memory guard off silently.
  assert.equal(wavByteLength(Number.NaN, 44100, 2), WAV_HEADER_BYTES)
  assert.equal(wavByteLength(10, Number.NaN, 2), WAV_HEADER_BYTES)
  assert.equal(wavByteLength(-30, 44100, 2), WAV_HEADER_BYTES, 'a negative length is no audio')
  assert.equal(wavByteLength(1, 44100, 0), WAV_HEADER_BYTES + 44100 * 2, 'a 0-channel request is answered as mono, not as NaN')
})

test('an all-silence file is a header and nothing but zero bytes', () => {
  const frames = 256
  const buf = encodeWavStereo(new Float32Array(frames * 2), 44100)
  const bytes = new Uint8Array(buf)
  for (let i = WAV_HEADER_BYTES; i < bytes.length; i++) {
    assert.equal(bytes[i], 0, `data byte ${i - WAV_HEADER_BYTES} is 0`)
  }
  const d = decodeWav(buf)
  assert.equal(d.frames, frames)
  assert.equal(maxAbsError(d.channels[0], new Float32Array(frames)), 0, 'silence round-trips exactly')
  assert.equal(maxAbsError(d.channels[1], new Float32Array(frames)), 0)
  assert.ok(bytes.slice(0, WAV_HEADER_BYTES).some((b) => b !== 0), 'the header is present: this is not a run of zeros')
})
