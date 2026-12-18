/**
 * Node contract for the WebM/Opus muxer the mesh route writes (`src/lib/webm.ts`).
 *
 * The claim this file protects: **a SourceBuffer is a parser, not a container.** The app hands it
 * bytes and the element decides what the timeline is, so a declared element size that disagrees with
 * the bytes is not a cosmetic bug — it is the append being refused, or worse, accepted and then read
 * shifted by a byte, which looks like a broken stream on the device and is unprovable there.
 *
 * So the primary test is structural: walk every element the muxer writes, check each element's
 * declared size against the bytes that follow it, and require the walk to land EXACTLY on the end of
 * the buffer. Then the facts the timeline depends on are read back out of the bytes:
 * TimecodeScale = 1 ms, `SampleRate` as a Matroska Float (not an int), a 2-byte signed block
 * timecode relative to its cluster, all blocks keyframed (Opus is random access, and an append in
 * `sequence` mode must start at a keyframe), and clusters whose timecodes are exactly the sum of the
 * packet durations before them — that is what makes the element's clock agree with the app's playhead.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { ecmDecodeFloat64, readVint } from './ebml.ts'
import { meshClusters, opusCodecPrivate, planClusterSpans, webmCluster, webmInitSegment } from './webm.ts'

type El = { id: number[]; size: number; start: number; payload: number; children: El[] }

const idLength = (first: number) => {
  let n = 1
  while (n < 8 && (first & (0x80 >> (n - 1))) === 0) n += 1
  return n
}

/** Children of one container. An unknown-size element (`all ones`) is reported with size -1. */
function children(data: Uint8Array, from: number, to: number): El[] {
  const out: El[] = []
  let at = from
  while (at < to) {
    const first = data[at]
    if (first === 0) throw new Error(`walk: a zero byte at ${at} is not an element id`)
    const len = idLength(first)
    if (at + len > to) throw new Error(`walk: truncated id at ${at}`)
    const id = Array.from(data.subarray(at, at + len))
    const v = readVint(data, at + len)
    const max = Math.pow(2, 7 * v.size) - 1
    const size = v.value === max ? -1 : v.value
    const payload = v.next
    const end = size < 0 ? to : payload + size
    if (end > to) throw new Error(`walk: element ${id.map((b) => b.toString(16)).join('')} declares ${size} bytes, ${to - payload} are there`)
    out.push({ id, size, start: at, payload, children: [] })
    at = end
  }
  return out
}

/** A full structural walk: every element's declared size matches its bytes, and the last one ends
 *  exactly at the buffer's end. `find` walks down a path of ids. */
function walk(data: Uint8Array): { top: El[]; find: (path: number[][]) => El[] } {
  const top = children(data, 0, data.length)
  const find = (path: number[][]) => {
    let scope = { from: 0, to: data.length }
    let el: El | null = null
    for (const step of path) {
      const kids = children(data, scope.from, scope.to)
      el = kids.find((k) => k.id.length === step.length && k.id.every((b, i) => b === step[i])) ?? null
      if (!el) throw new Error(`find: no element ${step.map((b) => b.toString(16)).join(' ')}`)
      scope = { from: el.payload, to: el.size < 0 ? data.length : el.payload + el.size }
    }
    if (!el) throw new Error('find: empty path')
    return el
  }
  return { top, find }
}

const ID = {
  ebml: [0x1a, 0x45, 0xdf, 0xa3],
  version: [0x42, 0x86],
  readVersion: [0x42, 0xf7],
  maxIdLen: [0x42, 0xf2],
  maxSizeLen: [0x42, 0xf3],
  docType: [0x42, 0x82],
  docTypeVer: [0x42, 0x87],
  segment: [0x18, 0x53, 0x80, 0x67],
  info: [0x15, 0x49, 0xa9, 0x66],
  timecodeScale: [0x2a, 0xd7, 0xb1],
  duration: [0x44, 0x89],
  muxingApp: [0x4d, 0x80],
  tracks: [0x16, 0x54, 0xae, 0x6b],
  trackEntry: [0xae],
  trackNumber: [0xd7],
  trackType: [0x83],
  flagLaced: [0x9c],
  codecId: [0x86],
  codecPrivate: [0x63, 0xa2],
  audio: [0xe1],
  sampleRate: [0xb5],
  channels: [0x9f],
  cluster: [0x1f, 0x43, 0xb6, 0x75],
  timecode: [0xe7],
  simpleBlock: [0xa3],
} as const

const same = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((x, i) => x === b[i])
const uintOf = (payload: Uint8Array) => Array.from(payload).reduce((a, b) => a * 256 + b, 0)
const textOf = (payload: Uint8Array) => new TextDecoder().decode(payload)
const packets = (durations: number[]) => durations.map((durationMs) => ({
  bytes: Uint8Array.from([0xdc, 9, 0, 1, 2, 3, 4]),
  durationMs,
}))

test('the init segment is an EBML header for docType webm followed by an open-ended Segment', () => {
  const init = webmInitSegment({ channels: 2, sampleRate: 48000 })
  const { top } = walk(init)
  assert.deepEqual(top[0].id, ID.ebml, 'the file starts with the EBML header')
  assert.deepEqual(top[1].id, ID.segment, 'then the Segment')
  // A SourceBuffer is fed pieces of a stream whose length is not known yet: the Segment must carry
  // the unknown-size marker (all value bits ones), never a fixed length that later appends exceed.
  assert.equal(top[1].size, -1, 'Segment size is the unknown-length marker')
  // A vint's marker byte counts toward its width: the all-ones marker is 0x01 + SEVEN 0xff bytes.
  // Write eight and the parser reads the ninth byte as the next element's id.
  assert.equal(top[1].payload - (top[1].start + top[1].id.length), 8, 'the marker is 8 bytes total')
  assert.equal(init[top[1].payload], 0x15, 'the Segment payload starts at the first child id (Info)')

  const header = children(init, top[0].payload, top[0].payload + top[0].size)
  const at = (wanted: readonly number[]) => {
    const el = header.find((e) => same(e.id, wanted))
    return el ? init.subarray(el.payload, el.payload + el.size) : null
  }
  assert.equal(uintOf(at(ID.version)!), 1, 'EBMLVersion')
  assert.equal(uintOf(at(ID.readVersion)!), 1, 'EBMLReadVersion')
  assert.equal(uintOf(at(ID.maxIdLen)!), 4, 'EBMLMaxIDLength')
  assert.equal(uintOf(at(ID.maxSizeLen)!), 8, 'EBMLMaxSizeLength')
  assert.equal(textOf(at(ID.docType)!), 'webm', 'DocType')
  assert.equal(uintOf(at(ID.docTypeVer)!), 4, 'DocTypeVersion (the WebM profile)')
})

test('the init segment declares one audio track: A_OPUS, 2 channels, 48 kHz as a Matroska Float', () => {
  const init = webmInitSegment({ channels: 2, sampleRate: 48000 })
  const { find } = walk(init)
  const info = find([ID.segment, ID.info])
  const scale = find([ID.segment, ID.info, ID.timecodeScale])
  // TimecodeScale = 1e6 ns = 1 ms, so every timecode below is in milliseconds.
  assert.equal(uintOf(init.subarray(scale.payload, scale.payload + scale.size)), 1000000)
  void info

  const entry = find([ID.segment, ID.tracks, ID.trackEntry])
  void entry
  const type = find([ID.segment, ID.tracks, ID.trackEntry, ID.trackType])
  assert.equal(uintOf(init.subarray(type.payload, type.payload + type.size)), 2, 'TrackType 2 = audio')
  const codec = find([ID.segment, ID.tracks, ID.trackEntry, ID.codecId])
  assert.equal(textOf(init.subarray(codec.payload, codec.payload + codec.size)), 'A_OPUS')
  const laced = find([ID.segment, ID.tracks, ID.trackEntry, ID.flagLaced])
  assert.equal(uintOf(init.subarray(laced.payload, laced.payload + laced.size)), 0, 'FlagLaced 0: one frame per block')

  const rate = find([ID.segment, ID.tracks, ID.trackEntry, ID.audio, ID.sampleRate])
  assert.equal(rate.size, 8, 'SampleRate is an 8-byte Float (the spec types it as floating-point)')
  assert.equal(ecmDecodeFloat64(init.subarray(rate.payload, rate.payload + 8)), 48000)
  const ch = find([ID.segment, ID.tracks, ID.trackEntry, ID.audio, ID.channels])
  assert.equal(uintOf(init.subarray(ch.payload, ch.payload + ch.size)), 2)
})

test('the Opus codec private data is an OpusHead packet with the pre-skip the encoder expects', () => {
  const init = webmInitSegment({ channels: 2, sampleRate: 48000 })
  const { find } = walk(init)
  const cp = find([ID.segment, ID.tracks, ID.trackEntry, ID.codecPrivate])
  const head = init.subarray(cp.payload, cp.payload + cp.size)
  assert.equal(textOf(head.subarray(0, 8)), 'OpusHead')
  assert.equal(head[8], 1, 'version')
  assert.equal(head[9], 2, 'channel count')
  const preSkip = head[10] | (head[11] << 8)
  assert.equal(preSkip, 3840, 'pre-skip 80 ms at 48 kHz: the codec latency the player must drop')
  const rate = (head[12] | (head[13] << 8) | (head[14] << 16) | (head[15] << 24)) >>> 0
  assert.equal(rate, 48000, 'the input sample rate the OpusHead declares')

  // The same builder accepts the encoder's own description (WebCodecs hands OpusHead in
  // config.description) without re-writing it.
  const theirs = Uint8Array.from([
    0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 1, 0x60, 0x0f, 0x11, 0x22, 0x33, 0x44, 0x00, 0x00,
  ])
  const init2 = webmInitSegment({ channels: 1, sampleRate: 48000, codecPrivate: theirs })
  const cp2 = walk(init2).find([ID.segment, ID.tracks, ID.trackEntry, ID.codecPrivate])
  assert.deepEqual(
    Array.from(init2.subarray(cp2.payload, cp2.payload + cp2.size)),
    Array.from(theirs),
    'a supplied OpusHead is used verbatim',
  )
  assert.throws(
    () => webmInitSegment({ channels: 2, sampleRate: 48000, codecPrivate: Uint8Array.from([1, 2, 3]) }),
    /OpusHead/,
  )
})

test('a cluster is a Timecode plus SimpleBlocks: track vint, signed 16-bit relative timecode, keyframe flag', () => {
  const cluster = webmCluster(2000, packets([20, 20]))
  const { find } = walk(cluster)
  const tc = find([ID.cluster, ID.timecode])
  assert.equal(uintOf(cluster.subarray(tc.payload, tc.payload + tc.size)), 2000)
  const clusterEl = find([ID.cluster])
  const blocks = children(cluster, clusterEl.payload, clusterEl.payload + clusterEl.size)
    .filter((e) => same(e.id, ID.simpleBlock))
  assert.equal(blocks.length, 2, 'one block per packet, directly under the Cluster as WebM defines it')
  blocks.forEach((b, i) => {
    const p = cluster.subarray(b.payload, b.payload + b.size)
    assert.equal(p[0], 0x81, 'track number 1 as a 1-byte vint')
    const rel = (p[1] << 8 | p[2]) << 16 >> 16
    assert.equal(rel, i * 20, 'block timecode is relative to the cluster, in ms')
    assert.equal(p[3] & 0x80, 0x80, 'the keyframe bit is set — Opus frames are random access, and an append must start at a keyframe')
    assert.equal(p[3] & 0x0c, 0, 'lacing bits clear (one frame per block, as FlagLaced says)')
    assert.equal(p[3] & 0x08, 0, 'not invisible')
    assert.equal(p[3] & 0x01, 0, 'not discardable — this is the song, the decoder must never drop it')
    assert.equal(p.length, 4 + 7, 'block = 4 header bytes + the packet')
  })
})

test('cluster timecodes are exactly the sum of the packet durations before them, so the element clock and the app playhead agree', () => {
  const { clusters, timecodes, totalMs } = meshClusters(packets(Array.from({ length: 12 }, () => 20)), { chunkMs: 100 })
  assert.deepEqual(timecodes, [0, 100, 200], 'three contiguous clusters, no gap and no overlap')
  assert.equal(totalMs, 240, 'the timeline is as long as the packets')
  assert.equal(clusters.length, 3)
  const each = clusters.map((c) => {
    const { find } = walk(c)
    const tc = find([ID.cluster, ID.timecode])
    const clusterEl = find([ID.cluster])
    const blocks = children(c, clusterEl.payload, clusterEl.payload + clusterEl.size)
      .filter((e) => same(e.id, ID.simpleBlock))
    const last = blocks[blocks.length - 1]
    const p = c.subarray(last.payload, last.payload + last.size)
    return { tc: uintOf(c.subarray(tc.payload, tc.payload + tc.size)), lastRel: (p[1] << 8 | p[2]) << 16 >> 16 }
  })
  assert.deepEqual(each.map((x) => x.tc), timecodes, 'each cluster carries the timecode the plan gave it')
  // The element derives a block's duration from the NEXT block's timecode, and the last block of a
  // cluster from the next cluster's timecode — so contiguity is what keeps that last packet exactly
  // one packet long instead of an ever-growing gap. (The FINAL cluster has no next cluster: its tail
  // is bounded by the segment Duration / the end of the buffered range, not by a timecode.)
  const derivedTailMs = each.slice(0, -1).map((x, i) => each[i + 1].tc - (x.tc + x.lastRel))
  assert.deepEqual(derivedTailMs, [20, 20], 'the last block of each cluster is measured as one packet: no gap, no overlap')
  assert.deepEqual(each.map((x) => x.lastRel), [80, 80, 20], 'a block timecode is the duration sum of the packets before it, inside its cluster')
})

test('a block timecode that would overflow the signed 16-bit field THROWS (a wrapped timecode is a rewound stream)', () => {
  // 1700 x 20 ms = 34 s in ONE cluster: the last block would need +34000 ms relative.
  const long = packets(Array.from({ length: 1700 }, () => 20))
  assert.throws(() => webmCluster(0, long), /32767|int16|overflow|relative|overflow/)
  // The field is RELATIVE to the cluster, so a late cluster is not the overflow condition: a 2 s
  // cluster at 32 s is legal, and meshClusters cuts clusters before the field overflows.
  const late = webmCluster(32000, packets([20, 20, 20]))
  const clusterEl = walk(late).find([ID.cluster])
  assert.equal(children(late, clusterEl.payload, clusterEl.payload + clusterEl.size)
    .filter((e) => same(e.id, ID.simpleBlock)).length, 3)
  const planned = meshClusters(packets(Array.from({ length: 1700 }, () => 20)), { chunkMs: 2000 })
  assert.ok(planned.timecodes.every((t, i) => i === 0 || t > planned.timecodes[i - 1]), 'cluster timecodes strictly increase')
  assert.equal(planned.totalMs, 34000, 'the plan covers the whole 34 s with no gap')
})

test('the muxer refuses bytes it cannot put on the timeline: empty packets, zero/negative durations, non-finite timecodes', () => {
  assert.throws(() => webmCluster(0, [{ bytes: new Uint8Array(0), durationMs: 20 }]), /empty/)
  assert.throws(() => webmCluster(0, [{ bytes: Uint8Array.from([0xdc, 9, 0]), durationMs: 0 }]), /duration/)
  assert.throws(() => webmCluster(0, [{ bytes: Uint8Array.from([0xdc, 9, 0]), durationMs: -20 }]), /duration/)
  assert.throws(() => webmCluster(0, [{ bytes: Uint8Array.from([0xdc, 9, 0]), durationMs: Number.NaN }]), /duration/)
  assert.throws(() => webmCluster(Number.NaN, packets([20])), /timecode/)
  assert.throws(() => webmCluster(-20, packets([20])), /timecode/)
  assert.throws(() => webmCluster(0, []), /empty cluster|no packets/)
})

test('the init segment carries a Duration in ms as a Matroska Float when the length is known', () => {
  const init = webmInitSegment({ channels: 2, sampleRate: 48000, durationMs: 1234.5 })
  const { find } = walk(init)
  const dur = find([ID.segment, ID.info, ID.duration])
  assert.equal(dur.size, 8, 'Duration is an 8-byte Float')
  assert.ok(Math.abs(ecmDecodeFloat64(init.subarray(dur.payload, dur.payload + 8)) - 1234.5) < 1e-9)
  // No duration known -> no Duration element (a 0 there is a 0-length timeline to the parser).
  const plain = webmInitSegment({ channels: 2, sampleRate: 48000 })
  assert.throws(() => walk(plain).find([ID.segment, ID.info, ID.duration]), /no element/)
})

test('the packing rule is one rule: spans are contiguous, carry every packet, and start where the last ran out', () => {
  const pkts = packets([20, 20, 30, 20, 5, 60])
  const { spans, totalMs } = planClusterSpans(pkts, 60)
  assert.equal(totalMs, 155, 'the timeline is the sum of the packet durations (20+20+30+20+5+60)')
  let at = 0
  let counted = 0
  spans.forEach((s) => {
    assert.equal(s.startMs, at, 'a span starts where the previous ran out')
    assert.equal(s.timecodeMs, at, 'its cluster timecode IS its start — no per-cluster base to remember')
    assert.ok(s.durationMs <= 60, 'the chunk budget is honoured')
    at += s.durationMs
    counted += s.packetCount
  })
  assert.equal(at, 155, 'no gap and no overlap at the end of the plan')
  assert.equal(counted, pkts.length, 'every packet lands in exactly one span')
  // The container cap is not a tuning knob: asking for a 60 s chunk still cuts under 32767 ms,
  // because a block timecode is a SIGNED 16-bit offset from its cluster.
  const wide = planClusterSpans(packets(Array.from({ length: 4000 }, () => 20)), 60000)
  assert.ok(wide.spans.every((s) => s.durationMs <= 32767), `a span of ${Math.max(...wide.spans.map((s) => s.durationMs))} ms`)
  assert.equal(wide.totalMs, 80000)
})

test('every element written is walked exactly: no padding, no size lie, the walk ends at the buffer end', () => {
  const init = webmInitSegment({ channels: 2, sampleRate: 48000 })
  const cluster = webmCluster(0, packets([20, 20, 20]))
  const stream = new Uint8Array(init.length + cluster.length)
  stream.set(init, 0)
  stream.set(cluster, init.length)

  // Container ids we know how to descend. Anything else is leaf data.
  const CONTAINERS = ['1a45dfa3', '18538067', '1549a966', '1654ae6b', 'ae', 'e1', '1f43b675']
  const isContainer = (id: number[]) => CONTAINERS.includes(id.map((b) => b.toString(16).padStart(2, '0')).join(''))

  // For every container: its declared size equals the sum of its children's full lengths, and every
  // leaf's payload lies inside it. The walk ends exactly at the buffer end.
  const check = (from: number, to: number): number => {
    let consumed = 0
    for (const el of children(stream, from, to)) {
      const declared = el.size < 0 ? to - el.payload : el.size
      const full = (el.payload - el.start) + declared
      const kids = isContainer(el.id) ? children(stream, el.payload, el.payload + declared) : []
      const kidBytes = kids.reduce((a, k) => a + (k.payload - k.start) + (k.size < 0 ? 0 : k.size), 0)
      if (kids.length) {
        assert.equal(kidBytes, declared,
          `element ${el.id.map((b) => b.toString(16)).join(' ')} declares ${declared} bytes and its children are ${kidBytes}`)
        check(el.payload, el.payload + declared)
      }
      consumed += full
    }
    return consumed
  }
  const top = children(stream, 0, stream.length)
  const total = top.reduce((a, e) => a + (e.payload - e.start) + (e.size < 0 ? stream.length - e.payload : e.size), 0)
  assert.equal(total, stream.length, 'the top level consumes the whole buffer')
  check(0, stream.length)
})

test('opusCodecPrivate builds the OpusHead the player needs, in the layout RFC 7845 specifies', () => {
  const head = opusCodecPrivate({ channels: 2, sampleRate: 48000 })
  assert.equal(head.length, 19, 'OpusHead is 19 bytes: magic(8) version(1) channels(1) pre-skip(2) rate(4) gain(2) mapping(1)')
  assert.equal(textOf(head.subarray(0, 8)), 'OpusHead')
  assert.equal(head[8], 1)
  assert.equal(head[9], 2, 'the channel count the call asked for')
  const preSkip = head[10] | (head[11] << 8)
  assert.equal(preSkip, 3840, 'the default pre-skip: 80 ms of codec latency at 48 kHz')
  const gain = head[16] | (head[17] << 8)
  assert.equal((gain << 16 >> 16) << 1, 0, 'output gain 0 — the app sets the level on the element, not in the codec')
  assert.equal(head[18], 0, 'channel mapping family 0')
  const mono = opusCodecPrivate({ channels: 1, sampleRate: 48000, preSkip: 0 })
  assert.equal(mono[9], 1)
  assert.equal(mono[10], 0)
  assert.equal(mono[11], 0)
  assert.throws(() => opusCodecPrivate({ channels: 3, sampleRate: 48000 }), /channels/)
})
