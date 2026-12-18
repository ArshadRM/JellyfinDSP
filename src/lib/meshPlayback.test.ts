/**
 * Route↔SourceBuffer contract for the mesh (`src/lib/meshPlayback.ts`).
 *
 * **What the mesh is for.** The processed copy (`src/lib/bakedPlayback.ts`) is a sequence of FILES:
 * a chunk is a `blob:` URL written to `audio.src`, and a `src` write is a load — header, decoder
 * reset, `play()` restart. Measured on the shipped route: 0.035–0.467 s of playhead lag and at most
 * one paused sample per seam, and ~11 audible seams per 3-minute song at 0.6×. The listener hears
 * that as a breath in the music. The mesh is the DASH shape: ONE `src`, WebM clusters appended with
 * monotonic timecodes, `remove()` behind the playhead, `duration` grown as the render runs. The
 * element sees one continuous timeline, so there is no boundary to hear and the playhead mapping
 * loses its per-chunk base.
 *
 * The rows below are the rules that make that true, on fakes that enforce the browser's own
 * (`src/lib/testing/fakeMesh.ts`): appends serialized on `updateend`, `addSourceBuffer`/`duration`
 * refused in the `closed` state, a `src` write pausing a playing element, an encoder that rejects an
 * `AudioData` whose rate does not match its config.
 *
 * **What is NOT provable here.** The seam disappearing, the sound, and iOS behaviour are device
 * facts: this machine has no sound device (AGENTS.md: WebKit here aborts on audio, Chromium has no
 * output), so these rows prove the *contract* — one src, monotonic appends, no pause, honest
 * duration — and `dsp-stretch-probe.html`'s `mse …` rows plus the visitor's ears prove the audio.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { planBakedSong } from './bakedSong.ts'
import type { MeshEncoderConfig } from './meshEncode.ts'
import { type BakedStatus } from './bakedPlayback.ts'
import { bakedStatusLabel } from './bakedControl.ts'
import { SOFTWARE_DSP_DEFAULTS, type SoftwareDspSettings } from './softwareDsp.ts'
import { MeshPlayback, isMeshRouteLive, meshElementSeconds, meshMediaSeconds, meshRouteShape } from './meshPlayback.ts'

const encodeElementSecondsFor = (mediaSec: number, rate: number) => mediaSec / rate
import { meshHarness, settle, type FakeAudioData } from './testing/fakeMesh.ts'

const settings = (rate: number): SoftwareDspSettings => ({ ...SOFTWARE_DSP_DEFAULTS, sampleRate: 48000, rate })

/** A decoded fixture the route can render: a 440 Hz tone, stereo, `seconds` long. */
const fakeContext = (sampleRate: number, seconds: number) => ({
  sampleRate,
  decodeAudioData: async () => {
    const frames = Math.round(sampleRate * seconds)
    const l = new Float32Array(frames)
    const r = new Float32Array(frames)
    for (let i = 0; i < frames; i += 1) {
      l[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)
      r[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)
    }
    return {
      sampleRate,
      numberOfChannels: 2,
      length: frames,
      duration: seconds,
      getChannelData: (index: number) => (index === 0 ? l : r),
    }
  },
})

const bytesOf = (u: Uint8Array) => Array.from(u).map((b) => b.toString(16).padStart(2, '0')).join(' ')

const startsWith = (data: Uint8Array, hexId: string) => bytesOf(data.subarray(0, hexId.split(' ').length)) === hexId

const findBytes = (data: Uint8Array, needle: number[]) => {
  outer: for (let i = 0; i + needle.length <= data.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) if (data[i + j] !== needle[j]) continue outer
    return i
  }
  return -1
}

const clusterTimecode = (cluster: Uint8Array): number => {
  assert.ok(startsWith(cluster, '1f 43 b6 75'), `a cluster, not ${bytesOf(cluster.subarray(0, 4))}`)
  // Cluster size is a 1-byte vint here; Timecode is id 0xe7 + a vint size + big-endian bytes.
  const at = findBytes(cluster, [0xe7])
  assert.ok(at > 0, 'a Timecode element')
  const size = cluster[at + 1] & 0x7f
  return Array.from(cluster.subarray(at + 2, at + 2 + size)).reduce((a, b) => a * 256 + b, 0)
}

const makeDeps = (
  h: ReturnType<typeof meshHarness>,
  opts: {
    seconds: number
    sampleRate?: number
    canPlay?: () => boolean
    adopt?: (url: string) => void
    encoderConfig?: MeshEncoderConfig
  },
) => {
  const sampleRate = opts.sampleRate ?? 48000
  return {
    getAudio: () => h.element,
    getBytes: async () => new ArrayBuffer(16),
    getSettings: () => settings(1),
    getContext: () => fakeContext(sampleRate, opts.seconds) as never,
    canPlay: opts.canPlay ?? (() => true),
    onAdopt: opts.adopt,
    encoderConfig: opts.encoderConfig,
    host: h.host,
  }
}

const openRoute = async (
  seconds: number,
  rate: number,
  h: ReturnType<typeof meshHarness>,
  opts: { canPlay?: () => boolean; sampleRate?: number; encoderConfig?: MeshEncoderConfig } = {},
) => {
  const adopt: string[] = []
  const current = { settings: settings(rate) }
  const deps = makeDeps(h, {
    seconds,
    sampleRate: opts.sampleRate,
    canPlay: opts.canPlay,
    encoderConfig: opts.encoderConfig,
    adopt: (url: string) => { adopt.push(url) },
  })
  deps.getSettings = () => current.settings
  const route = new MeshPlayback(deps as never)
  route.prepare({ id: 'song-a', durationSec: seconds }, 1, current.settings)
  await settle()
  return { route, adopt, current, h }
}

const appends = (h: ReturnType<typeof meshHarness>) => h.ms.sourceBuffers[0].appended

/** Play the song forward in 1 s steps so the render window follows the playhead to the end. */
/** The mesh timeline's own length: the song's element length, the pad, and the encoder's tail. */
const timelineSec = (route: MeshPlayback, plan: { processedSec: number }) =>
  Math.max(plan.processedSec + route.facts.padMs / 1000, route.facts.encodedMs / 1000)

const renderThrough = async (route: MeshPlayback, seconds: number, step = 1): Promise<void> => {
  for (let at = 1; at <= seconds; at += step) {
    route.pump(at)
    await settle(60)
  }
}

test('prepare opens ONE MediaSource by loading it into the element, writes the init segment once, and hands the element exactly one src', async () => {
  const h = meshHarness()
  const { route, adopt } = await openRoute(2, 0.6, h)

  assert.equal(h.ms.elementLoads, 1, 'the element loaded the source URL: on Chromium/Safari that IS the open')
  assert.equal(h.ms.startStreamingCalls, 0, 'the plain MediaSource is not asked to stream: it has no start method')
  assert.equal(h.ms.sourceBuffers.length, 1, 'one SourceBuffer for the whole song')
  assert.equal(h.ms.mimeAsked, 'audio/webm; codecs="opus"')
  assert.equal(appends(h).length, 1, 'the init segment is the only append so far')
  assert.ok(startsWith(appends(h)[0], '1a 45 df a3'), 'an EBML header')
  assert.ok(findBytes(appends(h)[0], [...'OpusHead'].map((c) => c.charCodeAt(0))) >= 0,
    'the init carries the OpusHead codec-private data')

  assert.equal(h.element.log.srcWrites, 1, 'exactly one src write, for the whole session')
  assert.deepEqual(adopt, [h.element.src], 'the App is told the URL it now holds (its cache lease reads it)')
  assert.equal(route.status.state, 'live')
  route.release()
})

test('clusters append one at a time, serialized on updateend: an append while updating is a throw, and the route never asks for one', async () => {
  const h = meshHarness()
  const { route } = await openRoute(8, 1, h)
  // Drive the render forward the way the media clock does.
  for (let i = 0; i < 12; i += 1) { route.pump(2 * i); await settle(60) }

  const list = appends(h)
  assert.ok(list.length > 2, `${list.length} appends: the init plus clusters`)
  assert.equal(h.ms.sourceBuffers[0].appendRejected, 0, 'no appendBuffer was attempted while updating')
  assert.equal(h.ms.sourceBuffers[0].removeRejected, 0, 'no remove was attempted while updating')
  const clusters = list.slice(1)
  const codes = clusters.map(clusterTimecode)
  assert.ok(codes.every((t, i) => i === 0 || t > codes[i - 1]), `cluster timecodes increase: ${codes.join(', ')}`)
  assert.equal(codes[0], 0, 'the first cluster starts the timeline at 0')
  // Contiguity: each cluster is where the previous one ran out (within the 20 ms frame quantum).
  assert.ok(codes.every((t, i) => i === 0 || t - codes[i - 1] <= 6000 + 40), 'no cluster leaps ahead of the last')
  route.release()
})

test("the timeline declares the song's own element length from the first append, and ends the source exactly once", async () => {
  const h = meshHarness()
  const seconds = 20
  const rate = 0.6
  const { route } = await openRoute(seconds, rate, h)
  const plan = planBakedSong({ sourceSec: seconds, rate })
  assert.ok(plan.chunks.length >= 2, 'a 20 s song at 0.6x renders in chunks')
  assert.ok(Math.abs(plan.processedSec - seconds / rate) < 0.001, 'the timeline is 1/rate longer than the song')

  // Mid-render, with only part of the song on the timeline: the length is the SONG's, declared in
  // the init segment from Jellyfin's RunTimeTicks. A SourceBuffer duration of "what has been
  // appended so far" is how a scrubber, the OS sheet and every end check get a lie.
  for (let i = 0; i < 4; i += 1) { route.pump(0); await settle(60) }
  const early = h.ms.duration
  const pad = route.facts.padMs / 1000
  assert.ok(early !== null, 'a duration is published while the song is still rendering')
  assert.ok(Math.abs(early - timelineSec(route, plan)) < 0.001,
    `duration ${early} is the TIMELINE's own length: song ${plan.processedSec} + pad ${pad} + the encoder's tail`)
  assert.equal(route.facts.complete, false, 'and the route knows it is not finished')
  assert.equal(h.ms.endOfStreamCalls, 0, 'an unfinished song does not end its source')

  // The render arrives: the source can say it is finished, which is what lets the element fire `ended`
  // at the song's end. Measured (`/tmp/opencode/pw/mse-mesh-play.cjs`): without `endOfStream()` the
  // element sat at 5.94 s of a 6.02 s timeline with `waiting`, every byte buffered, and never ended.
  // And it fires at the TAIL, not at "rendered": the closed state refuses `ms.duration`, and the
  // Speed-change rebuild needs that write (rows below).
  for (let i = 0; i < 14; i += 1) { route.pump(seconds * 0.5); await settle(60) }
  assert.equal(route.facts.complete, true, 'the route knows the song is fully on the timeline')
  assert.equal(h.ms.endOfStreamCalls, 0, 'mid-song the source stays open: the tail has not been reached')
  await renderThrough(route, seconds * 0.96)
  assert.equal(h.ms.endOfStreamCalls, 1, 'endOfStream exactly once, at the tail')
  assert.equal(h.ms.readyState, 'ended', 'the source says it is finished')
  assert.ok(Math.abs((h.ms.duration ?? 0) - timelineSec(route, plan)) < 0.001,
    `the duration is the timeline's own length ${timelineSec(route, plan)}, not ${h.ms.duration}`)
  assert.ok(h.ms.durationWrites.every((d) => d <= timelineSec(route, plan) + 0.001),
    `no duration ever claimed more than the timeline: ${h.ms.durationWrites.join(', ')} vs ${timelineSec(route, plan)}`)
  route.release()
})

test('remove() only ever takes bytes behind the playhead, and the removals are serialized', async () => {
  const h = meshHarness()
  const seconds = 60
  const { route } = await openRoute(seconds, 1, h)
  const playhead = 30
  for (let i = 0; i < 40; i += 1) { route.pump(playhead); await settle() }

  const removed = h.ms.sourceBuffers[0].removed
  assert.equal(h.ms.sourceBuffers[0].removeRejected, 0, 'no remove while updating')
  assert.ok(removed.length > 0, `the route trimmed behind the playhead (${removed.length} removals)`)
  removed.forEach(([start, end], i) => {
    assert.ok(end > start, `removal ${i} spans ${start}..${end}`)
    assert.ok(end <= playhead + 0.001, `removal ${i} ends at ${end}, past the playhead at ${playhead}`)
    if (i > 0) assert.ok(start >= removed[i - 1][1] - 0.001, 'removals do not overlap the previous one')
  })
  route.release()
})

test('a seek moves the element by media / rate with NO src write, and touches no play state', async () => {
  const h = meshHarness()
  const { route } = await openRoute(10, 0.6, h)
  // Give the timeline something to seek ONTO, so this row measures a seek on rendered audio.
  for (let i = 0; i < 8; i += 1) { route.pump(0); await settle(60) }
  h.element.play()
  await settle()
  const before = { src: h.element.src, plays: h.element.log.playCalls, pauses: h.element.log.pauseCalls }
  assert.ok(h.element.log.playCalls > 0, 'the player is playing')

  assert.equal(route.seekTo(3), true, 'the route owns the target: one timeline, no chunk to look for')
  await settle(6)
  assert.equal(h.element.src, before.src, 'no src write: the mesh has one src for the whole song')
  assert.equal(h.element.log.srcWrites, 1, 'still the single src write from prepare')
  const pad = route.facts.padMs / 1000
  assert.ok(Math.abs(h.element.currentTime - (5 + pad)) < 0.001,
    `3 song seconds at 0.6x is element second 5 PLUS the ${pad * 1000} ms of pad on the timeline (element reads ${h.element.currentTime})`)
  assert.equal(h.element.log.playCalls, before.plays, 'a seek on rendered audio starts nothing')
  assert.equal(h.element.log.pauseCalls, before.pauses, 'and stops nothing — a src write is what pauses, and there is none')
  assert.equal(h.element.paused, false, 'the player is still playing after the seek')

  // A seek onto audio the render has not reached keeps the same rule: the seek itself is a position
  // write, and the play that follows it is the render discharging the play state the seek was asked
  // from. That discharge is what a `src` write can never need on this route. Fresh harness: nothing
  // rendered yet, so the target really is past the timeline.
  const h2 = meshHarness()
  const far = await openRoute(10, 0.6, h2)
  h2.element.play()
  await settle(4)
  const playsBeforeFarSeek = h2.element.log.playCalls
  assert.equal(far.route.seekTo(9.5), true)
  await settle(6)
  assert.equal(h2.element.log.playCalls, playsBeforeFarSeek, 'the seek itself started nothing')
  const padFar = far.route.facts.padMs / 1000
  assert.equal(meshMediaSeconds(h2.element.currentTime), 9.5,
    `the playhead is where the visitor put it (element ${h2.element.currentTime} cannot carry song 9.5, so the mapping reports the asked position)`)
  assert.deepEqual(h2.element.positionWrites.filter((w) => w > 1), [],
    `no position write past the appended bytes: the engine clamps those, and the playhead is a readback of the element (${h2.element.positionWrites.join(', ')})`)
  for (let i = 0; i < 14; i += 1) { far.route.pump(9.5); await settle(60) }
  assert.ok(Math.abs(h2.element.currentTime - (9.5 / 0.6 + padFar)) < 0.001,
    `the fill lands the element on the timeline position that carries song 9.5 (${h2.element.currentTime})`)
  assert.ok(h2.element.log.playCalls > playsBeforeFarSeek, 'the render that reached it handed the play back')
  assert.equal(h2.element.paused, false)
  assert.equal(h2.element.log.srcWrites, 1, 'and the whole exchange wrote no src')
  far.route.release()
  route.release()
})

test('a seek onto un-rendered song positions the playhead at once and asks for the render: no play, no pause, no src write', async () => {
  const h = meshHarness()
  const seconds = 30
  const { route } = await openRoute(seconds, 1, h)

  // From a PAUSED player: the position lands, the player stays paused, and nothing is played.
  assert.equal(route.seekTo(28), true, 'one timeline: the route owns every position in the song')
  await settle(2)
  assert.equal(meshMediaSeconds(h.element.currentTime), 28,
    `the playhead moves now, with no chunk to look for: the mapping reports the asked song second while the timeline fills to it (element ${h.element.currentTime})`)
  assert.deepEqual(h.element.positionWrites.filter((w) => w > 1), [],
    `and no position is written past the appended bytes, where the engine would clamp it (${h.element.positionWrites.join(', ')})`)
  assert.equal(h.element.log.playCalls, 0, 'a seek from a paused player never starts the song')
  assert.equal(h.element.log.pauseCalls, 0, 'and a mesh seek stops nothing: there is no src write to pause it')
  assert.equal(h.element.paused, true)
  assert.equal(h.element.log.srcWrites, 1, 'prepare wrote the one src this route ever writes')

  // A seek past the rendered window asks the render for it and the timeline catches up.
  const before = h.ms.sourceBuffers[0].appended.length
  for (let i = 0; i < 30; i += 1) { route.pump(28); await settle() }
  assert.ok(h.ms.sourceBuffers[0].appended.length > before, 'the render ran to the position the visitor asked for')
  assert.ok(Math.abs(h.element.currentTime - (28 + route.facts.padMs / 1000)) < 0.001,
    `the fill landed the element on the timeline position that carries song 28 (${h.element.currentTime})`)
  assert.equal(meshMediaSeconds(h.element.currentTime), 28, 'and the playhead reads the same song second')

  // From a PLAYING player: the position moves, the play state is untouched.
  h.element.play()
  await settle()
  const plays = h.element.log.playCalls
  assert.equal(route.seekTo(26), true)
  await settle(4)
  assert.ok(Math.abs(h.element.currentTime - (26 + route.facts.padMs / 1000)) < 0.001,
    `element ${h.element.currentTime} = song 26 on the padded timeline`)
  assert.equal(meshMediaSeconds(h.element.currentTime), 26, 'the playhead reads the song second it was asked for')
  assert.equal(h.element.log.playCalls, plays, 'the mesh owes no play back: nothing paused it')
  assert.equal(h.element.paused, false)
  route.release()
})

test('requestPlay lands the element at the song second at 1x: at once on rendered audio, on the render that reaches it otherwise', async () => {
  const h = meshHarness()
  const { route } = await openRoute(6, 0.6, h)

  // The very first Play press lands on a timeline with nothing on it yet: the route says "not yet",
  // asks for the render, and starts the element when the render reaches the position.
  assert.equal(route.requestPlay(1), false, 'the timeline does not carry song second 1 yet')
  for (let i = 0; i < 8; i += 1) { route.pump(0); await settle(60) }
  assert.ok(h.element.log.playCalls > 0, 'the Play press is honoured when the bytes arrive')
  const pad = route.facts.padMs / 1000
  assert.ok(Math.abs(h.element.currentTime - (1 / 0.6 + pad)) < 0.001,
    `element ${1 / 0.6} + the ${pad * 1000} ms pad is song second 1 at 0.6x (element reads ${h.element.currentTime})`)
  assert.equal(h.element.playbackRate, 1, 'the element runs at 1x: the slowdown is in the bytes')
  assert.equal(h.element.log.srcWrites, 1, 'the render that landed the play never touched src')

  // Now the timeline carries the song: a Play press inside it starts at once.
  assert.equal(route.requestPlay(2), true, 'rendered audio: the play is immediate')
  await settle(4)
  assert.ok(Math.abs(h.element.currentTime - (2 / 0.6 + pad)) < 0.001,
    `element ${h.element.currentTime} = song 2 at 0.6x + pad`)

  const h2 = meshHarness()
  const gated = await openRoute(6, 0.6, h2, { canPlay: () => false })
  gated.route.requestPlay(1)
  for (let i = 0; i < 8; i += 1) { gated.route.pump(0); await settle(60) }
  assert.equal(h2.element.log.playCalls, 0, 'the App owns the play intent: a Play press that is no longer current does not play')
  gated.route.release()
  route.release()
})

test('an ended report inside the song is a boundary the route owns, never the end of playback', async () => {
  const h = meshHarness()
  const seconds = 20
  const { route } = await openRoute(seconds, 1, h)
  for (let i = 0; i < 20; i += 1) { route.pump(i); await settle() }

  assert.equal(route.boundary(5), 'advanced', 'the render is ahead of it: the element goes back to the playhead')
  assert.equal(route.boundary(19.9), 'none', 'this is the end of the song — the App may advance the queue')
  assert.equal(route.boundary(40), 'none', 'past the song: the App decides, the route does not')
  route.release()
})

test('the encoder eats 48 kHz frames in 20 ms units, its timestamps advance in microseconds, and the pre-skip pad is the first thing in', async () => {
  const h = meshHarness()
  const { route } = await openRoute(4, 1, h)
  for (let i = 0; i < 10; i += 1) { route.pump(1); await settle(60) }

  const enc = h.encoder!
  assert.deepEqual(enc.config, { codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000, bitrateMode: 'constant' },
    'the config the encode stage asks for (measured accepted in Chromium 149)')
  const inputs: FakeAudioData[] = enc.inputs
  assert.ok(inputs.length > 10, `${inputs.length} AudioData units`)
  assert.ok(inputs.every((d) => d.sampleRate === 48000), 'every AudioData matches the config rate — WebCodecs requires it')
  assert.ok(inputs.every((d) => d.numberOfChannels === 2))
  assert.ok(inputs.every((d) => d.numberOfFrames === 960), `20 ms units, saw ${inputs[0].numberOfFrames}`)
  inputs.forEach((d, i) => {
    assert.equal(d.timestamp, i * 20000, `unit ${i} timestamp ${d.timestamp} (${i * 20000} expected)`)
  })
  assert.ok(inputs.every((d) => d.format === 'f32'))

  // The pre-skip: the player drops this many decoded samples at the start of the stream, so the
  // first 80 ms the encoder sees is silence and the drop eats padding, not the song.
  const PAD = 3840
  const framesOf = (units: FakeAudioData[]) => {
    const out: number[] = []
    for (const d of units) for (let i = 0; i < d.data.length; i += 2) out.push(d.data[i])
    return out
  }
  const firstNonZero = (frames: number[]) => {
    for (let i = 0; i < frames.length; i += 1) if (Math.abs(frames[i]) > 1e-6) return i
    return -1
  }
  const frames = framesOf(inputs)
  assert.ok(frames.length > PAD, 'the stream is longer than its pad')
  assert.equal(frames.slice(0, PAD).reduce((a, v) => a + Math.abs(v), 0), 0, 'the pad is silence')
  // At 1x the render is a bit-exact pass-through, so the song starts on the frame after the pad
  // (the fixture's frame 0 is sin(0) = 0, hence the +2).
  const arrived1 = firstNonZero(frames)
  assert.ok(arrived1 >= PAD && arrived1 <= PAD + 2, `the song follows the pad immediately (frame ${arrived1})`)

  // Slow Speed: the WSOLA stage primes its ring before it emits, so the head of the stream is pad
  // PLUS the stage's priming. Measured ~30 ms on this fixture — inside the ~93 ms latency the Speed
  // card prints. The claim is only that the song arrives, not that it arrives at the pad's edge.
  const h2 = meshHarness()
  const slow = await openRoute(4, 0.6, h2)
  for (let i = 0; i < 10; i += 1) { slow.route.pump(1); await settle(60) }
  const slowFrames = framesOf(h2.encoder!.inputs)
  assert.equal(slowFrames.slice(0, PAD).reduce((a, v) => a + Math.abs(v), 0), 0, 'the pad is silence at 0.6x too')
  const arrived = firstNonZero(slowFrames)
  assert.ok(arrived >= PAD && arrived < PAD + 6000, `the song arrives at frame ${arrived}, inside the stretch's priming`)
  slow.route.release()
  route.release()
})

test('the init segment uses the encoder’s own OpusHead when it provides one, and pads the pre-skip that head declares', async () => {
  const head = Uint8Array.from([
    0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, 2, 0x48, 0x10, 0xc0, 0xbb, 0x00, 0x00, 0x00, 0x00, 0x00,
  ]) // pre-skip 0x1048 = 4168, 48000 Hz
  const h = meshHarness({ head, emitHead: true })
  const { route } = await openRoute(4, 1, h)
  for (let i = 0; i < 10; i += 1) { route.pump(1); await settle(60) }

  const init = appends(h)[0]
  const at = findBytes(init, [...'OpusHead'].map((c) => c.charCodeAt(0)))
  assert.ok(at >= 0, 'the init carries a codec-private OpusHead')
  assert.deepEqual(
    Array.from(init.subarray(at, at + 19)),
    Array.from(head),
    'the encoder’s own description is used VERBATIM — the app’s OpusHead would be a guess about its latency',
  )
  const padMs = 4168 / 48
  const inputs = h.encoder!.inputs
  const frames: number[] = []
  for (const d of inputs) for (let i = 0; i < d.data.length; i += 2) frames.push(d.data[i])
  assert.equal(frames.slice(0, 4168).reduce((a, v) => a + Math.abs(v), 0), 0, `the pad covers the ${padMs} ms this head declares`)
  // 4168 is not a whole number of 20 ms frames, so the pad overshoots to the next whole frame
  // (4800) and the overshoot is SILENCE: the player's drop eats padding either way, never the song.
  assert.equal(frames.slice(4168, 4800).reduce((a, v) => a + Math.abs(v), 0), 0, 'the overshoot is silence too')
  let firstAfterPad = -1
  for (let i = 4168; i < frames.length; i += 1) if (Math.abs(frames[i]) > 1e-6) { firstAfterPad = i; break }
  assert.equal(firstAfterPad, 4801, 'and the song starts on the frame after the whole-frame pad')
  route.release()
})

test('an engine that refuses the container is refused with the reason named, on the way the engine opens a source', async () => {
  const h = meshHarness({ addSourceBufferThrows: true })
  const { route } = await openRoute(4, 1, h)
  await settle()
  assert.equal(route.status.state, 'refused')
  assert.match(route.status.reason!, /opus|webm|source/i)
  // The `src` write is not optional on a plain MediaSource — it is the only way it leaves `closed`,
  // so the refusal is discovered AFTER it. The route lets the URL go and the facade hands the song to
  // the file route; a silent arming is what the source-open deadline exists to prevent.
  assert.equal(h.element.log.srcWrites, 1, 'the open-write it takes to learn the engine refuses, and no more')
  assert.equal(h.ms.sourceBuffers.length, 0, 'no SourceBuffer was created: the refusal is the engine answer')
  assert.equal(isMeshRouteLive(), false)
  route.release()
  assert.deepEqual(h.revokedUrls, [h.element.src], 'the URL the element is holding is not left live')
})

test('release lets go of everything: the encoder closes, the object URL is revoked, and the published mapping is cleared', async () => {
  const h = meshHarness()
  const { route } = await openRoute(8, 0.6, h)
  for (let i = 0; i < 8; i += 1) { route.pump(2); await settle() }
  assert.equal(isMeshRouteLive(), true)
  const urls = [...h.createdUrls]

  route.release()
  await settle(2)
  assert.ok(h.encoder!.closed > 0, 'the encoder is closed')
  assert.deepEqual(h.revokedUrls, urls, 'every URL the route created is revoked')
  assert.equal(isMeshRouteLive(), false, 'no route owns the playhead any more')
  assert.equal(meshRouteShape(), null)
  assert.equal(meshMediaSeconds(10), 10, 'with no route, the element clock IS the media clock')
})

test('the mesh playhead has NO per-chunk base: media = element x rate, published live for every consumer', async () => {
  const h = meshHarness()
  const { route } = await openRoute(10, 0.6, h)
  assert.equal(isMeshRouteLive(), true)
  const pad = route.facts.padMs / 1000
  assert.ok(pad > 0, `the timeline carries a pad (${pad * 1000} ms) the player drops`)
  assert.equal(meshMediaSeconds(0), 0, 'a clock inside the pad is song second 0, never a negative song position')
  assert.equal(meshMediaSeconds(pad), 0, 'the pad ends where the song starts')
  assert.equal(meshMediaSeconds(5 + pad), 3, 'element 5 + pad is song second 3 at 0.6x — no chunk base to add')
  assert.equal(meshMediaSeconds(10 + pad), 6)
  assert.equal(meshElementSeconds(3), 5 + pad, 'and the inverse: a song position lands on the padded timeline')
  const shape = meshRouteShape()
  assert.equal(shape?.base, 0, 'the base is 0 for the whole song: one timeline')
  assert.equal(shape?.rate, 0.6)
  assert.equal(shape?.mode, 'mse')
  route.release()
})

test('a Speed change rebuilds the timeline from 0 and re-anchors the playhead — the element keeps its src', async () => {
  const h = meshHarness()
  const seconds = 12
  const { route, current } = await openRoute(seconds, 0.6, h)
  for (let i = 0; i < 12; i += 1) { route.pump(1); await settle() }
  const srcBefore = h.element.src
  const appendsBefore = appends(h).length
  assert.ok(appendsBefore > 1)

  // The knob moves: the settings key changes, so the next pump re-plans.
  current.settings = settings(1)
  h.element.currentTime = 1
  route.pump(1)
  await settle(40)

  assert.equal(h.element.src, srcBefore, 'no new src: a MediaSource timeline is reset, not replaced')
  assert.ok(h.ms.durationWrites.includes(0), 'duration 0 clears the buffered timeline (the documented MediaSource reset)')
  const list = appends(h)
  const inits = list.filter((b) => startsWith(b, '1a 45 df a3')).length
  assert.equal(inits, 2, 'the init segment is written again after the reset, before any cluster')
  assert.ok(list.length > appendsBefore, 'and the new plan is rendering')
  route.release()
})

test('the render follows the playhead ahead of time and never stacks two renders of one chunk', async () => {
  const h = meshHarness()
  const { route } = await openRoute(30, 1, h)
  // Twenty pumps at the same playhead: the route must not start twenty renders of the same chunk.
  for (let i = 0; i < 20; i += 1) { route.pump(1); await settle(60) }
  const enc = h.encoder!
  const inputs = enc.inputs.length
  const plan = planBakedSong({ sourceSec: 30, rate: 1 })
  const facts = route.facts
  // 20 ms units: the lookahead is bounded by the plan's window (~12 s of song ahead of the
  // playhead at 1x is ~600 units), so a route that rendered the whole song in one pump is a frozen
  // UI, and one that rendered nothing is silence.
  assert.ok(inputs > 240, `the lookahead rendered ahead (${inputs} units)`)
  assert.ok(inputs < 900, `the lookahead window is honoured, it did not render the whole 30 s (${inputs} units)`)
  assert.ok(facts.rendered.length < plan.chunks.length, 'the lookahead is a window, not the whole song')
  // Each rendered chunk contributed EXACTLY once: twenty pumps at one playhead did not stack twenty
  // copies of the same audio onto the timeline.
  const wantMs = facts.rendered.reduce((a, i) => a + (plan.chunks[i].sourceEnd - plan.chunks[i].sourceStart) * 1000, 0)
  assert.ok(Math.abs(facts.encodedMs - (wantMs + facts.padMs)) <= 20 * facts.rendered.length,
    `${facts.encodedMs} ms of timeline for chunks ${facts.rendered.join(',')} (expected ${wantMs} + the ${facts.padMs} ms pad)`)
  assert.equal(h.ms.sourceBuffers[0].appendRejected, 0)
  route.release()
})

test('the mesh reports the SAME status fields the cards read from the processed copy', async () => {
  const h = meshHarness()
  const seconds = 20
  const { route } = await openRoute(seconds, 0.6, h)
  for (let i = 0; i < 8; i += 1) { route.pump(1); await settle(60) }

  const s = route.status
  const plan = planBakedSong({ sourceSec: seconds, rate: 0.6 })
  assert.equal(s.chunkCount, plan.chunks.length, 'the card counts the parts of THIS song')
  assert.deepEqual(s.renderedIndices, [...s.renderedIndices].sort((a, b) => a - b), 'the rendered parts, in order')
  assert.ok(s.renderedIndices.length > 0 && s.renderedIndices.length <= plan.chunks.length)
  assert.equal(s.chunkIndex, s.renderedIndices[s.renderedIndices.length - 1], 'the last part the render reached')
  assert.equal(s.wholeFile, s.complete, 'the whole song is on the timeline exactly when the render is done')
  assert.equal(s.trackId, 'song-a')
  assert.equal(s.reason, null, 'a healthy mesh has no refusal to print')

  // The fields the cards read are present with the same names as the file route's status, so
  // `bakedStatusLabel` / `buildBakedLatencyNote` / `bakedCardNote` speak on one status.
  const bakedLike: BakedStatus = s
  assert.equal(bakedStatusLabel(bakedLike), 'live', 'the card label reads the mesh state unchanged')
  assert.equal(bakedStatusLabel(route.status), bakedStatusLabel(s))
  route.release()
})

test('the encoder is configured with the config the capability gate accepted, not the app preference', async () => {
  const defaults: MeshEncoderConfig = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 }
  const h = meshHarness()
  const { route } = await openRoute(4, 1, h, { encoderConfig: defaults })
  for (let i = 0; i < 6; i += 1) { route.pump(0); await settle(60) }

  // Chromium 149 accepted this config; the same one carrying `bitrateMode:'cbr'` + bitrate THROWS in
  // `isConfigSupported` (not a `BitrateMode`), which is why the gate asks twice.
  // Encoding with a string the engine refused is a dead encoder: the app would render, append nothing,
  // and the card would say "live" over silence.
  assert.deepEqual(h.encoder!.config, defaults, `configure() got ${JSON.stringify(h.encoder!.config)}`)
  assert.ok(h.encoder!.inputs.length > 10, 'and the encoder runs on it')
  route.release()
})

// ---------------------------------------------------------------------------
// The engine's own shape of MediaSource. Measured in Chromium 149 through the app
// (`/tmp/opencode/pw/probe-baked-app.cjs` printed the refusal `e.start is not a function`): the plain
// `MediaSource` has NO `start()`, so a route that calls it arms nothing and every song pays the file
// route's seam. The plain source opens when a media element LOADS its object URL — the `src` write is
// the open. `ManagedMediaSource` defers the load to `startStreaming()`.
// ---------------------------------------------------------------------------

test('a MediaSource with no start() opens on the element src write and appends — the Chromium 149 shape', async () => {
  const h = meshHarness()
  assert.equal((h.ms as unknown as { start?: unknown }).start, undefined,
    'the fake matches the engine the app measured: the plain MediaSource has no start()')

  const { route, adopt } = await openRoute(4, 0.6, h)
  for (let i = 0; i < 6; i += 1) { route.pump(0); await settle(60) }

  assert.equal(h.ms.elementLoads, 1, 'the element loaded the source URL: that is the open')
  assert.notEqual(h.ms.readyState, 'closed', `the source left the closed state with no start(): ${h.ms.readyState}`)
  assert.equal(h.ms.sourceBuffers.length, 1, 'so the SourceBuffer exists and the timeline is real')
  assert.ok(appends(h).length > 1, `init + clusters appended: ${appends(h).length}`)
  assert.equal(h.element.log.srcWrites, 1, `ONE src for the whole song, saw ${h.element.log.srcWrites}`)
  assert.equal(adopt.length, 1)
  assert.equal(route.status.state, 'live', `the mesh is live, not: ${route.status.reason}`)
  assert.equal(route.status.reason, null, 'no "start is not a function" refusal')
  route.release()
})

test('ManagedMediaSource arms through startStreaming(), and still writes exactly one src', async () => {
  const h = meshHarness({ managed: true })
  const { route } = await openRoute(4, 0.6, h)
  for (let i = 0; i < 6; i += 1) { route.pump(0); await settle(60) }

  assert.equal(h.ms.startStreamingCalls, 1, 'the managed source is asked to stream, once')
  assert.notEqual(h.ms.readyState, 'closed', `the managed source streamed: ${h.ms.readyState}`)
  assert.equal(h.ms.elementLoads, 1, 'and the element is loaded on it, exactly once')
  assert.ok(appends(h).length > 1, 'and the managed timeline takes its clusters')
  assert.equal(h.element.log.srcWrites, 1, `one src, saw ${h.element.log.srcWrites}`)
  assert.equal(route.status.state, 'live', route.status.reason ?? '')
  route.release()
})

test('a source that never opens is refused with the source named — never a card saying live over silence', async () => {
  const h = meshHarness({ sourceOpenNever: true, fastTimers: true })
  const { route } = await openRoute(4, 0.6, h)
  await settle(20)

  assert.equal(h.ms.readyState, 'closed', 'the engine never answered the src write')
  assert.equal(route.status.state, 'refused', 'the route says so, and the facade hands the song to the file route')
  assert.match(route.status.reason!, /MediaSource|source/i, `the refusal names the source: ${route.status.reason}`)
  assert.equal(isMeshRouteLive(), false, 'no mapping is published by a route with no timeline')
  route.release()
})

// ---------------------------------------------------------------------------
// Reading the encoder's bytes. Measured in Chromium 149 (`/tmp/opencode/pw/mse-encode.cjs`): the
// `EncodedAudioChunk` the `output` callback receives exposes **`copyTo`** and has **no
// `copyToBuffer`** (`hasCopy: "undefined"`), no `isKey`, no `metadata`. A route that calls
// `copyToBuffer` throws inside the encoder's own callback — the app produced no packets, appended
// only the init segment, and the element sat paused at 0 with `ended` on it, the mesh refusal
// printed as a pageerror.
// ---------------------------------------------------------------------------

test('the route reads the encoder bytes through copyTo — Chromium 149 has no copyToBuffer', async () => {
  const h = meshHarness()
  const { route } = await openRoute(4, 0.6, h)
  const shape = (h.encoder!.chunks ?? [])[0] as Record<string, unknown> | undefined
  for (let i = 0; i < 8; i += 1) { route.pump(0); await settle(60) }

  assert.ok(appends(h).length > 1, `clusters appended on copyTo: ${appends(h).length}`)
  assert.equal(route.status.state, 'live', route.status.reason ?? '')
  assert.equal(route.status.reason, null, 'no "copyToBuffer is not a function" refusal')
  assert.equal(typeof shape?.copyToBuffer, 'undefined', 'the fake chunk is the engine shape, not a convenience')
  route.release()
})

test('the older copy method works too, and an engine that names neither is refused with the method named', async () => {
  const old = meshHarness({ copyMethod: 'copyToBuffer' })
  const { route: oldRoute } = await openRoute(4, 0.6, old)
  for (let i = 0; i < 8; i += 1) { oldRoute.pump(0); await settle(60) }
  assert.ok(appends(old).length > 1, `copyToBuffer appended: ${appends(old).length}`)
  assert.equal(oldRoute.status.state, 'live', oldRoute.status.reason ?? '')
  oldRoute.release()

  const none = meshHarness({ copyMethod: 'none' })
  const { route: noneRoute } = await openRoute(4, 0.6, none)
  for (let i = 0; i < 8; i += 1) { noneRoute.pump(0); await settle(60) }
  assert.equal(noneRoute.status.state, 'refused', 'an unreadable packet is a refusal, not silence')
  assert.match(noneRoute.status.reason!, /copyTo|packet|encoder/i, `the refusal names the method: ${noneRoute.status.reason}`)
  noneRoute.release()
})

// ---------------------------------------------------------------------------
// The order of the two closing writes, measured (`/tmp/opencode/pw/mse-mesh-play.cjs`).
//
// Chromium 149, 6 s of the app's own mesh shape appended up front, played at 1x:
//  - with `endOfStream()`: the playhead ran the full 6.02 s with 0 backwards steps and 0 stalls, and
//    `ended` fired — 6 appends, ranges [0, 6.02], no SourceBuffer error.
//  - without it: the element sat at 5.94 s with `waiting` and never ended, while the buffered range
//    already held everything. The source has to SAY it is finished.
//  - writing `duration` AFTER `endOfStream()` answers `InvalidStateError` — the `ended` state refuses
//    it (the row's events list prints `duration threw: InvalidStateError`). The length must be written
//    before the source is closed, which is the opposite of the order this file had.
// ---------------------------------------------------------------------------

test('the timeline length is written BEFORE endOfStream: the ended state refuses a duration write', async () => {
  const h = meshHarness()
  const seconds = 20
  const rate = 0.6
  const { route } = await openRoute(seconds, rate, h)
  const plan = planBakedSong({ sourceSec: seconds, rate })
  await renderThrough(route, seconds - 0.5)

  assert.equal(route.facts.complete, true, 'the whole song is on the timeline')
  assert.equal(h.ms.endOfStreamCalls, 1, 'the finished song closes its source — that is what lets ended fire')
  const writes = h.ms.durationWritesAt
  assert.ok(writes.length > 0, 'the timeline publishes a length')
  assert.deepEqual(writes.filter((w) => w.readyState === 'ended').map((w) => w.value), [],
    'no duration write is attempted in the ended state: Chromium 149 answers it with InvalidStateError')
  const lastOpen = writes.filter((w) => w.readyState === 'open').slice(-1)[0]
  assert.ok(lastOpen, 'the length is written while the source is open')
  // The claim sits between "the whole song" and "what the timeline actually is". Below the song's
  // element length and the element would stop short of the song; above the timeline and the engine
  // clamps it back (`max(written, buffered end)`) and the writer starts looping. The tail gate closes
  // the source at the audible tail, so the last write is made while the render's final flush frame
  // (a few tens of ms) may still be on its way — the pad is the same story.
  assert.ok(lastOpen!.value >= plan.processedSec - 0.001,
    `the write claims the whole song's element length (${lastOpen!.value} vs song ${plan.processedSec})`)
  assert.ok(lastOpen!.value <= timelineSec(route, plan) + 0.001,
    `and never more than the timeline (${lastOpen!.value} vs ${timelineSec(route, plan)})`)
  assert.equal(route.facts.writerFailure ?? null, null, 'a source that answers leaves no writer failure')
  route.release()
})

test('a refused duration write is named, and the writer keeps appending the song', async () => {
  const h = meshHarness({ refuseDurationWrites: true })
  const seconds = 20
  const { route } = await openRoute(seconds, 1, h)
  for (let i = 0; i < 12; i += 1) { route.pump(0); await settle(60) }

  const appended = h.ms.sourceBuffers[0].appended.length
  assert.ok(appended > 1, `the writer did not stop at the refusal (${appended} appends)`)
  const named = `${route.status.reason ?? ''} ${route.facts.writerFailure ?? ''}`
  assert.ok(/duration|length|timeline/i.test(named),
    `the refusal is named where a card can print it (reason "${route.status.reason ?? ''}", writerFailure "${route.facts.writerFailure ?? ''}")`)
  route.release()
})

// ---------------------------------------------------------------------------
// The two writes that close a MediaSource are one-way, and the app's rebuild path needs the source to
// still be OPEN. Chromium 149 (`/tmp/opencode/pw/mse-mesh-play.cjs`): after `endOfStream()` the object
// is in the `ended` state, and `ms.duration = 0` — the documented MediaSource reset this route uses for
// a Speed change — answers `InvalidStateError`. A song whose render finished while the listener sat at
// 30% therefore had its Speed change die on a closed source.
// ---------------------------------------------------------------------------

test('endOfStream waits for the audible tail, so a mid-song Speed change finds the source open', async () => {
  const h = meshHarness()
  // A song whose TAIL is further away than the render window can reach while the playhead is mid-song:
  // the tail gate is what this row is about, so the song has to be long enough for the render to
  // finish BEFORE the playhead is inside the tail.
  const seconds = 120
  const { route, current } = await openRoute(seconds, 1, h)

  await renderThrough(route, seconds * 0.9)
  assert.equal(route.facts.complete, true, 'every cluster is on the timeline')
  assert.equal(h.ms.endOfStreamCalls, 0,
    'and the source is NOT closed: endOfStream is the song being over, not the render being over')
  assert.equal(h.ms.readyState, 'open', 'so the MediaSource is in the state a reset needs')

  const next = settings(0.8)
  current.settings = next
  assert.doesNotThrow(() => route.applySettings(next, seconds * 0.9),
    'ms.duration = 0 on an open source is the documented reset; on an ended one it throws')
  for (let i = 0; i < 10; i += 1) { route.pump(seconds * 0.9); await settle(60) }
  assert.equal(route.status.state, 'live', 'the rebuilt timeline arms and plays on the same src')
  assert.equal(h.ms.endOfStreamCalls, 0, 'and the rebuilt timeline is open too: the playhead is mid-song')
  route.release()
})

test('the source closes once the playhead reaches the tail, which is what lets ended fire', async () => {
  const h = meshHarness()
  const seconds = 120
  const { route } = await openRoute(seconds, 1, h)
  await renderThrough(route, seconds * 0.9)
  assert.equal(route.facts.complete, true, 'the render is finished')
  route.pump(seconds * 0.3)
  await settle(20)
  assert.equal(h.ms.endOfStreamCalls, 0, 'not while the playhead is mid-song')
  route.pump(seconds - 1)
  await settle(60)
  assert.equal(h.ms.endOfStreamCalls, 1, 'the tail reached: the source says it is finished')
  assert.equal(h.ms.readyState, 'ended', 'and Chromium fires ended at the duration only in this state')
  route.release()
})

test('a Speed change on a closed timeline is refused with the reason named, never a throw from the pump', async () => {
  const h = meshHarness()
  const seconds = 30
  const { route, current } = await openRoute(seconds, 1, h)
  await renderThrough(route, seconds - 0.5)
  assert.equal(h.ms.endOfStreamCalls, 1, 'the tail reached, the source closed')

  const next = settings(0.7)
  current.settings = next
  assert.doesNotThrow(() => route.pump(seconds - 0.5),
    'applySettings runs from pump: a throw here escapes from a media event handler')
  const named = `${route.status.reason ?? ''} ${route.facts.writerFailure ?? ''}`
  assert.ok(/closed|ended|tail|finished/i.test(named),
    `the refusal names the closed source (reason "${route.status.reason ?? ''}", writerFailure "${route.facts.writerFailure ?? ''}")`)
  assert.deepEqual(h.ms.durationWritesAt.filter((w) => w.readyState === 'ended').map((w) => w.value), [],
    'and no duration write is attempted in the ended state')
  route.release()
})

// ---------------------------------------------------------------------------
// A mesh that appended NOTHING is not a live route.
//
// The engine decides this: `AGENTS.md` records the shape the failure took in real Chromium when the
// app called the copy method the build lacked — `e.copyToBuffer is not a function` inside the
// encoder's own callback, so the app produced the init segment, no clusters, an element paused at 0
// with `ended` on it. The same hole in a quieter shape: an encoder that accepts every frame and never
// hands out a packet. The route then marks every chunk rendered, publishes `state: 'live'`, writes a
// duration the timeline cannot back, and the card says the song is playing while the element has
// nothing to decode. A silence under a "live" card is the defect, not a pass.
// ---------------------------------------------------------------------------

test('an encoder that emits no packets is a named refusal, never a live route with an empty timeline', async () => {
  const h = meshHarness({ encoderSilent: true })
  const seconds = 20
  const { route } = await openRoute(seconds, 1, h)

  for (let i = 0; i < 12; i += 1) { route.pump(0); await settle(60) }

  assert.equal(route.status.state, 'refused',
    `no packets means no route (state "${route.status.state}", encodedMs ${route.status.encodedMs})`)
  assert.ok(/packet|encode/i.test(route.status.reason ?? ''),
    `the refusal names the encoder (reason "${route.status.reason ?? ''}")`)
  assert.equal(route.facts.live, false, 'and the facade is free to hand the song to the file route')
  assert.equal(h.element.log.playCalls, 0,
    'and the route never starts the element on a timeline with nothing appended — that is the renderer crash this file measures')
  assert.equal(h.ms.endOfStreamCalls, 0, 'and a route that appended nothing does not close the source')
  assert.equal(route.status.encodedMs, 0, 'and the facts say plainly: 0 ms of audio on the timeline')
  route.release()
})

// ---------------------------------------------------------------------------
// The timeline length is written ONCE per increase.
//
// Measured on the app's own route in Chromium (`/tmp/opencode/pw/diag-mesh.cjs`): twenty writes of
// the SAME number across one song. The engine reports `MediaSource.duration` as
// `max(the number written, the highest buffered end)`, so a writer that asks "did my write land?"
// reads 20.64 where it wrote 20 and keeps writing. Every append then runs a duration write through
// a `try/catch` inside an `updateend` handler — noise at best, a refused write at worst.
// ---------------------------------------------------------------------------

test('the timeline length only grows: the writer stops re-writing what the engine already reports', async () => {
  const h = meshHarness()
  const seconds = 30
  const { route } = await openRoute(seconds, 1, h)
  await renderThrough(route, seconds * 0.95, 2)
  assert.equal(route.facts.complete, true, 'the song rendered')

  const writes = h.ms.durationWrites.filter((w) => w > 0)
  const claim = planBakedSong({ sourceSec: seconds, rate: 1 })
  assert.ok(writes.length >= 1, `the timeline declared its length (${writes.join(', ')})`)
  assert.ok(writes.length <= 3,
    `the length is written once per increase, not once per append: ${writes.join(', ')} (${writes.length} writes for a ${seconds} s song)`)
  assert.ok(writes.every((w) => w <= timelineSec(route, claim) + 0.001),
    `no write ever claimed more than the timeline (${writes.join(', ')}, timeline ${timelineSec(route, claim)} s)`)
  assert.ok(writes.every((w, i) => i === 0 || w > writes[i - 1]),
    `and the writes grow: ${writes.join(', ')}`)
  route.release()
})

// ---------------------------------------------------------------------------
// A forward scrub onto song seconds the timeline has not reached.
//
// A MediaSource clamps a `currentTime` write to its seekable ranges: ask for element second 20 on a
// timeline that carries 3 s and the element answers 3. The app's playhead is a READBACK of the
// element, so a scrub to 60% of the bar that lands on the clamped position reads as "the song is
// back at 1.8 s" — the gate `probe-baked-app.cjs` case E measured red (playhead 1.79 s for a
// requested 12 s, element 3.09).
//
// The mesh therefore does two things the file route does not need: it does not write a position the
// timeline cannot express, and it holds the app's playhead at the asked song second while the
// timeline is filled toward it — the same "the clock reports the checkpoint, not the replacement
// stream at zero" rule the App uses across a reconnect gap.
// ---------------------------------------------------------------------------

test('a forward scrub onto un-reached song seconds holds the playhead there and never writes a position the timeline would clamp', async () => {
  const h = meshHarness()
  const seconds = 40
  const rate = 0.6
  const { route } = await openRoute(seconds, rate, h)

  // Play the first moments, then scrub deep into the song.
  await renderThrough(route, 2, 1)
  h.element.play()
  await settle()
  const carried = route.facts.encodedMs / 1000
  const wanted = 24
  assert.ok(encodeElementSecondsFor(wanted, rate) > carried + 1,
    `the target is past the timeline (${carried} s appended, target element second ${encodeElementSecondsFor(wanted, rate)})`)

  assert.equal(route.seekTo(wanted), true, 'the route owns the target')
  await settle(30)

  const shape = meshRouteShape()
  assert.ok(shape, 'the mesh mapping is in circuit')
  assert.equal(meshMediaSeconds(h.element.currentTime), wanted,
    `the playhead reports the asked song second, not the clamped element (${h.element.currentTime})`)
  assert.equal(meshMediaSeconds(carried), wanted, 'whatever the element reads, the song is where the visitor put it')

  // The fill: the timeline is append-only, so the path to the target is rendered IN ORDER.
  // The fill ends when the ELEMENT can carry the position — not when the mapping reports the held
  // number, which is the point of the hold.
  const target = wanted / rate
  for (let i = 0; i < 60 && h.element.currentTime < target - 0.01; i += 1) {
    route.pump(meshMediaSeconds(h.element.currentTime))
    await settle(60)
  }
  assert.ok(h.element.currentTime >= target - 0.01,
    `the fill lands the element on the timeline position that carries song ${wanted} (${h.element.currentTime} vs ${target})`)
  assert.ok(Math.abs(meshMediaSeconds(h.element.currentTime) - wanted) < 0.5,
    `and the playhead reads the song second the scrub asked for (${meshMediaSeconds(h.element.currentTime)})`)
  assert.equal(h.element.log.srcWrites, 1, 'and none of this wrote src — one timeline the whole way')
  route.release()
})

// ---------------------------------------------------------------------------
// The fake element clamps like the engine.
//
// Every "the mesh seeks" row above is only worth what the element's position semantics are worth, and
// the measured semantics (`probe-baked-app.cjs` case E in Chromium: request element second 20 on a
// timeline carrying 1.5 s, the element answers 1.5) are a CLAMP, not a landing. A route tested against
// an element that accepts every position writes seeks the real player answers with a jump back to the
// buffered end — and the App's playhead is a readback of that element.
// ---------------------------------------------------------------------------

test('the fake element clamps a position write to the appended ranges, the way Chromium answers one', async () => {
  const h = meshHarness()
  const { route } = await openRoute(40, 1, h)
  for (let i = 0; i < 4; i += 1) { route.pump(0); await settle(60) }
  const carried = route.facts.encodedMs / 1000
  assert.ok(carried > 0 && carried < 30, `the timeline carries part of the song (${carried} s)`)

  h.element.currentTime = 35
  assert.ok(h.element.currentTime <= carried + 0.001,
    `writing 35 s on a timeline carrying ${carried} s lands on the appended end, not 35 (${h.element.currentTime})`)
  assert.ok(h.element.positionWrites.includes(35), 'and the write the route asked for is recorded')

  h.element.currentTime = 1
  assert.equal(h.element.currentTime, 1, 'a position inside the ranges lands where it was asked')
  route.release()
})
