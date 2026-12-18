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
import { SOFTWARE_DSP_DEFAULTS, type SoftwareDspSettings } from './softwareDsp.ts'
import { MeshPlayback, isMeshRouteLive, meshMediaSeconds, meshRouteShape } from './meshPlayback.ts'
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
  opts: { seconds: number; sampleRate?: number; canPlay?: () => boolean; adopt?: (url: string) => void },
) => {
  const sampleRate = opts.sampleRate ?? 48000
  return {
    getAudio: () => h.element,
    getBytes: async () => new ArrayBuffer(16),
    getSettings: () => settings(1),
    getContext: () => fakeContext(sampleRate, opts.seconds) as never,
    canPlay: opts.canPlay ?? (() => true),
    onAdopt: opts.adopt,
    host: h.host,
  }
}

const openRoute = async (
  seconds: number,
  rate: number,
  h: ReturnType<typeof meshHarness>,
  opts: { canPlay?: () => boolean; sampleRate?: number } = {},
) => {
  const adopt: string[] = []
  const current = { settings: settings(rate) }
  const deps = makeDeps(h, {
    seconds,
    sampleRate: opts.sampleRate,
    canPlay: opts.canPlay,
    adopt: (url: string) => { adopt.push(url) },
  })
  deps.getSettings = () => current.settings
  const route = new MeshPlayback(deps as never)
  route.prepare({ id: 'song-a', durationSec: seconds }, 1, current.settings)
  await settle()
  return { route, adopt, current, h }
}

const appends = (h: ReturnType<typeof meshHarness>) => h.ms.sourceBuffers[0].appended

test('prepare opens ONE MediaSource, writes the init segment once, and hands the element exactly one src', async () => {
  const h = meshHarness()
  const { route, adopt } = await openRoute(2, 0.6, h)

  assert.equal(h.ms.startCalls, 1, 'MediaSource.start() is called once')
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
  assert.ok(early !== null, 'a duration is published while the song is still rendering')
  assert.ok(Math.abs(early - plan.processedSec) < 0.001, `duration ${early} is the song's element length ${plan.processedSec}`)
  assert.equal(route.facts.complete, false, 'and the route knows it is not finished')
  assert.equal(h.ms.endOfStreamCalls, 0, 'an unfinished song does not end its source')

  // The render arrives: the source says it is finished, which is what lets the element fire
  // `ended` at the song's end, and the duration is re-stated after endOfStream (it rewrites
  // duration to the end of the buffered range).
  for (let i = 0; i < 14; i += 1) { route.pump(seconds * 0.5); await settle(60) }
  assert.equal(route.facts.complete, true, 'the route knows the song is fully on the timeline')
  assert.equal(h.ms.endOfStreamCalls, 1, 'endOfStream exactly once')
  assert.ok(Math.abs((h.ms.duration ?? 0) - plan.processedSec) < 0.001,
    `the final duration is the song's own element length, not ${h.ms.duration}`)
  assert.ok(h.ms.durationWrites.every((d) => Math.abs(d - plan.processedSec) < 0.001),
    `no duration ever claimed more than the song: ${h.ms.durationWrites.join(', ')}`)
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
  assert.equal(h.element.currentTime, 5, '3 song seconds at 0.6x is element second 5')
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
  assert.equal(h2.element.currentTime, 9.5 / 0.6, 'and the playhead moved to the position asked for')
  for (let i = 0; i < 10; i += 1) { far.route.pump(9.5); await settle(60) }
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
  assert.equal(h.element.currentTime, 28, 'the playhead moves now — the mesh has no chunk to wait for')
  assert.equal(h.element.log.playCalls, 0, 'a seek from a paused player never starts the song')
  assert.equal(h.element.log.pauseCalls, 0, 'and a mesh seek stops nothing: there is no src write to pause it')
  assert.equal(h.element.paused, true)
  assert.equal(h.element.log.srcWrites, 1, 'prepare wrote the one src this route ever writes')

  // A seek past the rendered window asks the render for it and the timeline catches up.
  const before = h.ms.sourceBuffers[0].appended.length
  for (let i = 0; i < 30; i += 1) { route.pump(28); await settle() }
  assert.ok(h.ms.sourceBuffers[0].appended.length > before, 'the render ran to the position the visitor asked for')
  assert.equal(h.element.currentTime, 28, 'and the playhead was never dragged back by a file swap')

  // From a PLAYING player: the position moves, the play state is untouched.
  h.element.play()
  await settle()
  const plays = h.element.log.playCalls
  assert.equal(route.seekTo(26), true)
  await settle(4)
  assert.equal(h.element.currentTime, 26)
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
  assert.equal(h.element.currentTime, 1 / 0.6, 'element 1.667 is song second 1 at 0.6x')
  assert.equal(h.element.playbackRate, 1, 'the element runs at 1x: the slowdown is in the bytes')
  assert.equal(h.element.log.srcWrites, 1, 'the render that landed the play never touched src')

  // Now the timeline carries the song: a Play press inside it starts at once.
  assert.equal(route.requestPlay(2), true, 'rendered audio: the play is immediate')
  await settle(4)
  assert.equal(h.element.currentTime, 2 / 0.6)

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
  assert.deepEqual(enc.config, { codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000, bitrateMode: 'cbr' },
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

test('an engine that refuses the container is refused with the reason named, and the element is never handed a src it cannot play', async () => {
  const h = meshHarness({ addSourceBufferThrows: true })
  const { route } = await openRoute(4, 1, h)
  await settle()
  assert.equal(route.status.state, 'refused')
  assert.match(route.status.reason!, /opus|webm|source/i)
  assert.equal(h.element.log.srcWrites, 0, 'no src write: the App keeps the file route (or the stream) on the element')
  assert.equal(isMeshRouteLive(), false)
  route.release()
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
  assert.equal(meshMediaSeconds(0), 0)
  assert.equal(meshMediaSeconds(5), 3, 'element 5 is song second 3 at 0.6x — no chunk base to add')
  assert.equal(meshMediaSeconds(10), 6)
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
