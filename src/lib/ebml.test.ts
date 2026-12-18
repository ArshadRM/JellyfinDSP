/**
 * Node contract for the EBML/Float64 primitives and the Opus packet accounting the WebM mesh
 * needs (`src/lib/ebml.ts`).
 *
 * Why these are tested before anything plays: a meshed stream is written by hand, and two of its
 * numbers decide whether the element's clock agrees with the app's playhead.
 *
 * - Matroska "floating-point" is NOT IEEE-754: it is a twos-complement negation with an 11-bit
 *   biased exponent (bias 127) and the mantissa's hidden bit stored explicitly, so 1.0 is
 *   `3f c0 …`, not `3f f0 …`, and 0 is eight zero bytes.
 * - A packet's frame lengths are what makes `TimeSlice`/`BlockDuration` agree with the Opus
 *   payload. Read them short and the timeline drifts by a millisecond per packet, per song.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ecmDecodeFloat64,
  ecmEncodeFloat64,
  ebmlElement,
  ebmlUintPayload,
  opusFrameCount,
  opusFrameSamples,
  parseOpusPacket,
  readVint,
  writeVint,
} from './ebml.ts'

const bytes = (...v: number[]) => Uint8Array.from(v)
const hex = (u: Uint8Array) => Array.from(u).map((b) => b.toString(16).padStart(2, '0')).join('')

test('vint: the leading marker sets the width and the value is plain binary in the remaining bits', () => {
  // Canonical widths: 7 bits, then 14, 21, 28, 35 … so 127 is the last 1-byte value, 128 the
  // first 2-byte one, 16383 the last 2-byte, 16384 the first 3-byte.
  const cases: Array<[number, string]> = [
    [0, '80'],
    [44, 'ac'],
    [127, 'ff'],
    [128, '4080'],
    [16383, '7fff'],
    [16384, '204000'],
    [2097151, '3fffff'],
    // 2097152 = 0x200000: the first value that needs a 4-byte vint, so the marker is 0x10 and the
    // 28 value bits start at 0 in byte0 — the value lands in bytes 1..3.
    [2097152, '10200000'],
    [268435455, '1fffffff'],
    [268435456, '0810000000'],
  ]
  for (const [value, want] of cases) assert.equal(hex(writeVint(value)), want, `vint ${value}`)
})

test('vint round-trips and reports how many bytes it consumed', () => {
  for (const v of [0, 1, 2, 31, 32, 127, 128, 1000, 16383, 16384, 100000, 2097151, 2097152, 70000000, 44]) {
    const enc = writeVint(v)
    const pad = bytes(0xff, ...enc, 0xfe)
    const out = readVint(pad, 1)
    assert.equal(out.value, v, `round trip ${v}`)
    assert.equal(out.size, enc.length, `size ${v}`)
    assert.equal(out.next, 1 + enc.length, `next ${v}`)
  }
})

test('Float64 in extended multiplexed code: 1.0 is biased exponent 127 with the hidden bit stored', () => {
  assert.equal(hex(ecmEncodeFloat64(1)), '3fc0000000000000')
  assert.equal(hex(ecmEncodeFloat64(-1)), 'bfc0000000000000')
  assert.equal(hex(ecmEncodeFloat64(0)), '0000000000000000')
  assert.equal(ecmDecodeFloat64(bytes(0x3f, 0xc0, 0, 0, 0, 0, 0, 0)), 1)
  assert.equal(ecmDecodeFloat64(bytes(0xbf, 0xc0, 0, 0, 0, 0, 0, 0)), -1)
  assert.equal(ecmDecodeFloat64(new Uint8Array(8)), 0)
  assert.throws(() => ecmDecodeFloat64(new Uint8Array(5)), /8 bytes|length/)
  assert.throws(() => ecmEncodeFloat64(Number.NaN), /finite|timeline/)
  assert.throws(() => ecmEncodeFloat64(Infinity), /finite|timeline/)
})

test('Float64 ECM round-trips the numbers the timeline and the volume carry', () => {
  for (const v of [0, 1, -1, 0.5, -0.5, 2, 1000000, 45000, 1e6, 1e-9, -1.23456789, 2 ** 40, 0.9999999999999999, 8, 6.4]) {
    const enc = ecmEncodeFloat64(v)
    assert.equal(enc.length, 8, `length ${v}`)
    const got = ecmDecodeFloat64(enc)
    assert.ok(Math.abs(got - v) <= Math.abs(v) * 1e-12 + 1e-15, `round trip ${v} -> ${got}`)
  }
})

test('an element is its id, a vint size, then the payload', () => {
  assert.equal(hex(ebmlElement([0x1a, 0x45, 0xdf, 0xa3], bytes(1, 2, 3))), '1a45dfa383010203')
  const cluster = ebmlElement([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(200))
  assert.equal(hex(cluster.subarray(0, 6)), '1f43b67540c8', '200 is 128 + 200-128, so a 2-byte vint')
  assert.equal(cluster.length, 4 + 2 + 200)
})

test('unsigned-integer payloads are minimal big-endian', () => {
  // "Minimal" is not "empty": the zero case is one zero byte, proved in a browser by the row below.
  assert.equal(hex(ebmlUintPayload(0)), '00')
  assert.equal(hex(ebmlUintPayload(1)), '01')
  assert.equal(hex(ebmlUintPayload(255)), 'ff')
  assert.equal(hex(ebmlUintPayload(256)), '0100')
  assert.equal(hex(ebmlUintPayload(65536)), '010000')
})

test('the TOC frame-count codes are RFC 6716 Table 3, s1 included', () => {
  // code = toc >> 5: 0->1, 1->2, 2->3, 3->4+s1, 4->16+s1, 5->2 (cbr), 6->2*s1 (vbr), 7->variable.
  assert.equal(opusFrameCount(0x01), 1)
  assert.equal(opusFrameCount(0x21), 2)
  assert.equal(opusFrameCount(0x41), 3)
  assert.equal(opusFrameCount(0x61), 4)
  assert.equal(opusFrameCount(0x71), 5)
  assert.equal(opusFrameCount(0x81), 16)
  assert.equal(opusFrameCount(0x91), 17)
  assert.equal(opusFrameCount(0xa1), 2)
  assert.equal(opusFrameCount(0xb1), 2)
  assert.equal(opusFrameCount(0xd1), 2)
  assert.equal(opusFrameCount(0xe1, [10, 20, 30]), 3)
  assert.throws(() => opusFrameCount(0xe1), /variable|lengths/)
})

test('the config number is the frame duration: 20 ms is 960 samples at 48 kHz', () => {
  assert.equal(opusFrameSamples(0), 120)
  assert.equal(opusFrameSamples(3), 960)
  assert.equal(opusFrameSamples(5), 2880)
  assert.equal(opusFrameSamples(9), 960)
  // 12-15 are the hybrid configs: 2.5, 5, 10, 20 ms — 13 is 5 ms.
  assert.equal(opusFrameSamples(12), 120)
  assert.equal(opusFrameSamples(13), 240)
  assert.equal(opusFrameSamples(15), 960)
  assert.equal(opusFrameSamples(16), 120)
  assert.equal(opusFrameSamples(19), 720)
  assert.equal(opusFrameSamples(20), 960)
  assert.throws(() => opusFrameSamples(21), /config/)
})

test('a variable-length Opus packet lists every frame and stops at the terminating zero', () => {
  // 0xe1 = 1110 0001: code 7 (one length byte per frame), s1=0, s2=0 -> mono, and for code 7 the
  // config number is the full 5 bits, so 0b00001 = 1 = 10 ms.
  const p = parseOpusPacket(bytes(0xe1, 10, 20, 30, 0), 0)
  assert.deepEqual(Array.from(p.lengths), [10, 20, 30])
  assert.equal(p.frameCount, 3)
  assert.equal(p.channels, 1)
  assert.equal(p.config, 1)
  // TOC + 3 coded lengths + the terminating zero = 5 bytes before the first frame's payload.
  assert.equal(p.totalBytes, 4 + 1)
  // 3 frames x 5 ms = 720 samples of 48 kHz audio in this packet.
  assert.equal(p.samples, 720)
})

test('the compact codes carry the lengths they promise (cbr = one length for every frame)', () => {
  // 0xb1: code 5, s1=1 -> 2 frames, mono. One cbr length byte.
  const two = parseOpusPacket(bytes(0xb1, 10, 0), 0)
  assert.deepEqual(Array.from(two.lengths), [10, 10])
  assert.equal(two.channels, 1)
  assert.equal(two.totalBytes, 2)

  // 0xb9: code 5, s1=1, s2=1 -> 2 frames stereo.
  const st = parseOpusPacket(bytes(0xb9, 9, 0), 0)
  assert.deepEqual(Array.from(st.lengths), [9, 9])
  assert.equal(st.channels, 2)

  // 0x01: code 0 -> a single frame, and NO length byte.
  const one = parseOpusPacket(bytes(0x01, 0), 0)
  assert.deepEqual(Array.from(one.lengths), [])
  assert.equal(one.frameCount, 1)
  assert.equal(one.totalBytes, 1)

  // 0x41: code 2 -> 3 frames cbr.
  const three = parseOpusPacket(bytes(0x41, 7, 0), 0)
  assert.deepEqual(Array.from(three.lengths), [7, 7, 7])
  assert.equal(three.totalBytes, 2)
})

test('a packet that promises more length bytes than it has THROWS instead of sizing the block short', () => {
  assert.throws(() => parseOpusPacket(bytes(0xe1, 10, 20), 0), /truncat|length/)
  assert.throws(() => parseOpusPacket(new Uint8Array(0), 0), /empty|truncat/)
  assert.throws(() => parseOpusPacket(bytes(0x41), 0), /truncat|length/)
  // Code 6 with s1=0 codes zero frames: no duration, so it can never enter a timeline.
  assert.throws(() => parseOpusPacket(bytes(0xc1, 0), 0), /unsupported|frames/)
})

test('parseOpusPacket reads at an offset, so a packet stream stays slice-free', () => {
  const stream = bytes(0xff, 0xff, 0xb1, 5, 0, 0x01)
  const a = parseOpusPacket(stream, 2)
  assert.deepEqual(Array.from(a.lengths), [5, 5])
  const b = parseOpusPacket(stream, 2 + a.totalBytes + 1)
  assert.equal(b.frameCount, 1)
})

test('the config NUMBER is code-derived, not the TOC low bits: 20 ms stereo is config 20, 960 samples', () => {
  // 0x71: code 3, s1=1 -> 5 frames, mono, config 8+1 = 9 (20 ms) -> 5*960 = 4800 samples.
  const silkWide = parseOpusPacket(bytes(0x71, 12, 0), 0)
  assert.equal(silkWide.frameCount, 5)
  assert.equal(silkWide.config, 9)
  assert.equal(silkWide.channels, 1)
  assert.equal(silkWide.samples, 5 * 960)

  // 0xd1: code 6, s1=1 -> 2 frames, mono, config 16+1 = 17 (5 ms CELT) -> 480 samples.
  const celt = parseOpusPacket(bytes(0xd1, 40, 0), 0)
  assert.equal(celt.frameCount, 2)
  assert.equal(celt.config, 17)
  assert.equal(celt.samples, 2 * 240)

  // 0xf9: code 7, s1=1 (bit 4) s2=1 (bit 2) c=1 -> config 16+4+1 = 21, outside the 0..20 table.
  // The packet accounting must say so rather than size a block with an undefined duration.
  assert.throws(() => parseOpusPacket(bytes(0xf9, 8, 0), 0), /config|unsupported/)

  // 0xdc: code 6, s1=1 -> 2 frames, s2=1 -> stereo, config bits 4 -> config 20 (20 ms CELT
  // stereo) -> 2*960 = 1920 samples. This is the shape the app's encoder output arrives as.
  const stereoCelt20 = parseOpusPacket(bytes(0xdc, 9, 0), 0)
  assert.equal(stereoCelt20.frameCount, 2)
  assert.equal(stereoCelt20.config, 20)
  assert.equal(stereoCelt20.channels, 2)
  assert.equal(stereoCelt20.samples, 1920)
})

// ---------------------------------------------------------------------------
// A Matroska unsigned int is never zero bytes long. `ebmlUintPayload(0)` used to return an EMPTY
// payload, and a 0-length `u*` element is exactly what a real parser refuses. Measured in Chromium 149
// (`/tmp/opencode/pw/mse-tracks-bisect.cjs`, 16 rows): the app's init segment — same header, same
// TrackType, same CodecID, same OpusHead, same floats as Chromium's own writer produces — was refused
// with a SourceBuffer `error` **only** when `FlagLacing 0` was spelled `9c 80`; spelled `9c 81 00`,
// `9c 82 00 00`, or left absent, the same bytes landed on `readyState 1`. The first cluster's
// `Timecode 0` is the same shape (`e7 80`), and it is the first append of every song.
// ---------------------------------------------------------------------------

test('a zero count is written as one zero byte, never as an empty payload', () => {
  assert.deepEqual(Array.from(ebmlUintPayload(0)), [0x00],
    'FlagLacing 0 is 9c 81 00 in a real file: a u* element with no bytes is a parse refusal')
  assert.deepEqual(Array.from(ebmlUintPayload(1)), [0x01], 'the non-zero case is unchanged')
  assert.deepEqual(Array.from(ebmlUintPayload(255)), [0xff])
  assert.deepEqual(Array.from(ebmlUintPayload(1000000)), [0x0f, 0x42, 0x40], 'and a big count is still minimal')

  const element = ebmlElement([0xe7], ebmlUintPayload(0))
  assert.deepEqual(Array.from(element), [0xe7, 0x81, 0x00],
    'a cluster Timecode of 0 is e7 81 00: e7 80 is what made the first cluster append die')
})
