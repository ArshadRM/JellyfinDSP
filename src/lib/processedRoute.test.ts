/**
 * The processed-copy facade: the decision, the mapping, and the fallback (`src/lib/processedRoute.ts`).
 *
 * **What is at stake.** `App.tsx` defines the playhead exactly once, and every consumer of it (the two
 * time labels, the scrubber, the lyric clock, the OS position state, every end check) reads that one
 * number. The processed copy now has two shapes with two DIFFERENT mappings:
 *
 *   mesh live → `element × rate`            (one timeline, no chunk to know about)
 *   file live → `chunk base + element × rate`
 *   neither   → the element's own number
 *
 * So the facade must (1) choose the shape from facts it can NAME, (2) keep at most ONE route armed —
 * two armed routes is two mappings and two sources in one element — (3) publish the mapping through
 * the chosen route's own module-level fact, never a render's snapshot, and (4) when the mesh refuses a
 * song, hand THAT SONG to the file route. The fourth rule is the one a "quality" complaint comes from:
 * ending the processed copy on a container refusal takes back the pitch control and the filter on the
 * exact device that needs them.
 *
 * The fakes are the routes' own: `testing/fakeMesh.ts` (MediaSource/SourceBuffer/Encoder, a `src`
 * write that pauses a playing element) and the file route, which runs here on Node's `Blob` +
 * `URL.createObjectURL` exactly as `bakedPlayback.test.ts` drives it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { planBakedSong } from './bakedSong.ts'
import { bakedRouteShape, type BakedStatus } from './bakedPlayback.ts'
import { MESH_MIME, type MeshSupport } from './meshEncode.ts'
import { meshRouteShape, type MeshHost } from './meshPlayback.ts'
import { ProcessedRoute, processedElementSeconds, processedMediaSeconds, processedRouteLive, processedSongSeconds } from './processedRoute.ts'
import { SOFTWARE_DSP_DEFAULTS, type SoftwareDspSettings } from './softwareDsp.ts'
import { meshHarness, settle } from './testing/fakeMesh.ts'

const SR = 48000

// The file route yields between render slices with `window.setTimeout`: Node has the timer, not the
// global. (The same line `bakedPlayback.test.ts` needs.)
;(globalThis as Record<string, unknown>).window ??= globalThis

const SUPPORT_YES: MeshSupport = { supported: true, mime: MESH_MIME, reason: null, config: null }
const SUPPORT_NO: MeshSupport = {
  supported: false,
  mime: null,
  reason: 'MediaSource refuses audio/webm; codecs="opus"',
  config: null,
}

const settingsFor = (rate: number): SoftwareDspSettings => ({ ...SOFTWARE_DSP_DEFAULTS, sampleRate: SR, rate })

const fakeContext = (seconds: number) => ({
  sampleRate: SR,
  decodeAudioData: async () => {
    const frames = Math.round(SR * seconds)
    const left = new Float32Array(frames)
    const right = new Float32Array(frames)
    for (let i = 0; i < frames; i += 1) {
      const v = 0.3 * Math.sin((2 * Math.PI * 220 * i) / SR)
      left[i] = v
      right[i] = v
    }
    return {
      sampleRate: SR,
      numberOfChannels: 2,
      length: frames,
      duration: seconds,
      getChannelData: (channel: number) => (channel === 0 ? left : right),
    }
  },
})

/**
 * Both routes on one element, with the mesh's fakes injected and the file route on Node's own
 * `Blob`/`URL.createObjectURL`. `setRate` stands in for the visitor moving the Speed knob: the route
 * learns about it from `pump`, exactly as it does in the app.
 */
function facadeHarness(opts: {
  durationSec: number
  rate: number
  support: MeshSupport | null
  meshOpts?: Parameters<typeof meshHarness>[0]
  /** Stands in for the visitor's Play intent, the way `App.tsx`'s `playIntentRef` does. */
  startPaused?: boolean
}) {
  const mesh = meshHarness(opts.meshOpts)
  // ONE element for both routes, and it is the harness's: on a plain `MediaSource` the element's
  // `src` write is what fires `sourceopen`, so a second element would leave the mesh arming.
  const audio = mesh.element
  const statuses: BakedStatus[] = []
  const adopted: string[] = []
  let rate = opts.rate
  let intent = opts.startPaused !== true
  const route = new ProcessedRoute({
    getAudio: () => audio,
    getBytes: async () => new ArrayBuffer(Math.max(16, Math.round(opts.durationSec * SR) * 4)),
    getSettings: () => settingsFor(rate),
    getContext: () => fakeContext(opts.durationSec) as never,
    canPlay: () => intent,
    onAdopt: (url) => adopted.push(url),
    onStatus: (status) => statuses.push(status),
    getMeshHost: () => mesh.host as unknown as MeshHost,
    meshSupport: opts.support,
  })
  return {
    route,
    audio,
    mesh,
    statuses,
    adopted,
    durationSec: opts.durationSec,
    setRate: (value: number) => { rate = value },
    setIntent: (value: boolean) => { intent = value },
  }
}

// ---------------------------------------------------------------------------
// 1. Which shape owns the element — decided from facts the card can name.
// ---------------------------------------------------------------------------

test('no processed copy means no facade route: mode none, nothing handed to the element, the clock stays the element', async () => {
  const h = facadeHarness({ durationSec: 6, rate: 0.6, support: SUPPORT_YES })
  const result = h.route.prepare({ id: 'song-a', durationSec: 6 }, 1, settingsFor(0.6), { bakedNeeded: false })
  await settle(20)

  assert.equal(result.armed, false)
  assert.equal(result.mode, 'none')
  assert.equal(result.reason, null, 'nothing to explain when nothing is asked for')
  assert.equal(h.audio.log.srcWrites, 0, 'a desktop visit writes no source on the element')
  assert.equal(h.route.live, false)
  assert.equal(processedRouteLive(), false, 'the mapping is not in circuit')
  assert.equal(processedMediaSeconds(3), 3, 'the playhead is the element, untouched')
  assert.equal(processedElementSeconds(3), 3)
  assert.equal(processedSongSeconds(), null)
  assert.equal(h.route.facts.mode, 'none')
  assert.equal(h.route.facts.status, null)

  // A refused engine that needs no processed copy is the same visit: no route, no note, no render.
  const plain = facadeHarness({ durationSec: 6, rate: 1, support: SUPPORT_NO })
  const off = plain.route.prepare({ id: 'song-b', durationSec: 6 }, 1, settingsFor(1), { bakedNeeded: false })
  assert.equal(off.mode, 'none')
  assert.equal(plain.audio.log.srcWrites, 0)
})

test('the mesh owns the processed copy on an engine that answered the capability probe yes — ONE src write', async () => {
  const h = facadeHarness({ durationSec: 8, rate: 0.6, support: SUPPORT_YES })
  const result = h.route.prepare({ id: 'song-a', durationSec: 8 }, 1, settingsFor(0.6), { bakedNeeded: true })
  assert.equal(result.armed, true)
  assert.equal(result.mode, 'mse')
  assert.equal(result.reason, null, 'a pass has no refusal to name')

  for (let i = 0; i < 10; i += 1) { h.route.pump(0); await settle(60) }

  assert.equal(h.audio.log.srcWrites, 1, `one src for the whole song, saw ${h.audio.log.srcWrites}`)
  assert.equal(h.route.currentMode, 'mse')
  assert.equal(h.route.live, true)
  assert.ok(h.adopted.length === 1, 'the adoption the app records as its cache lease happened once')
  const facts = h.route.facts
  assert.equal(facts.mode, 'mse')
  assert.equal(facts.supported, true)
  assert.equal(facts.supportReason, null)
  assert.equal(facts.padMs > 0, true, 'the pre-skip pad is on the timeline and the facts carry it')
  assert.equal(facts.appended > 1, true, `init + clusters appended: ${facts.appended}`)
  const shape = meshRouteShape()
  assert.ok(shape !== null && shape.base === 0, 'the mesh timeline has no per-chunk base')
})

test('an engine that refuses the container keeps the FILE route, and the facts carry the refusal the card prints', async () => {
  const h = facadeHarness({ durationSec: 6, rate: 0.6, support: SUPPORT_NO })
  const result = h.route.prepare({ id: 'song-a', durationSec: 6 }, 1, settingsFor(0.6), { bakedNeeded: true })
  assert.equal(result.armed, true)
  assert.equal(result.mode, 'file', 'the fallback is the processed copy as a file: the effects survive the refusal')
  assert.match(result.reason!, /opus/, 'the refusal travels with the plan, so the card can name it')

  for (let i = 0; i < 10; i += 1) { h.route.pump(0); await settle(60) }

  const facts = h.route.facts
  assert.equal(facts.mode, 'file')
  assert.equal(facts.supported, false)
  assert.match(facts.supportReason!, /opus/, 'the facts keep the engine answer, not just this song plan')
  assert.equal(facts.padMs, 0, 'the file route has no pre-skip pad to report')
  assert.equal(facts.appended, 0, 'the file route appends nothing to a SourceBuffer')
  assert.ok(h.audio.src.length > 0, 'the element got its processed chunk')
  assert.equal(h.mesh.encoder, null, 'no encoder ran: the fallback is a refusal, not a mesh that was ignored')
  h.route.release()
})

test('an unknown engine (no capability answer yet) gets the file route, and the mesh arrives on the next prepare', async () => {
  const h = facadeHarness({ durationSec: 6, rate: 0.6, support: null })
  const first = h.route.prepare({ id: 'song-a', durationSec: 6 }, 1, settingsFor(0.6), { bakedNeeded: true })
  assert.equal(first.mode, 'file')
  assert.ok(first.reason !== null, 'no answer is a reason to print, not a silent choice')

  h.route.setSupport(SUPPORT_YES)
  const second = h.route.prepare({ id: 'song-b', durationSec: 6 }, 2, settingsFor(0.6), { bakedNeeded: true })
  assert.equal(second.mode, 'mse', 'the probe resolving is what lets the mesh take the element')
})

// ---------------------------------------------------------------------------
// 2. The playhead: one number, in the shape the route is running.
// ---------------------------------------------------------------------------

test('the mesh maps element x rate with no base, and a bare element keeps its own number', async () => {
  const h = facadeHarness({ durationSec: 8, rate: 0.6, support: SUPPORT_YES })
  h.route.prepare({ id: 'song-a', durationSec: 8 }, 1, settingsFor(0.6), { bakedNeeded: true })
  for (let i = 0; i < 10; i += 1) { h.route.pump(0); await settle(60) }
  assert.equal(processedRouteLive(), true, 'the mesh mapping is in circuit')

  // The mesh timeline starts with the pre-skip pad the player drops, so the element's clock is the
  // song's clock plus that head. `padMs` is in the route's facts for exactly this conversion.
  const pad = h.route.facts.padMs / 1000
  assert.ok(pad > 0, `the mesh timeline carries a ${pad * 1000} ms pad`)
  assert.equal(Math.round(processedMediaSeconds(2 + pad) * 1000) / 1000, 1.2,
    'element second 2 + pad at 0.6x is song second 1.2 — no chunk base to add')
  assert.equal(processedMediaSeconds(0), 0, 'inside the pad the song has not started')
  assert.equal(Math.round(processedElementSeconds(1.2) * 1000) / 1000, Math.round((2 + pad) * 1000) / 1000,
    'the inverse lands on the padded element position')
  assert.equal(processedSongSeconds(), 8, 'the song length, not the 13.3 s of timeline')

  h.route.release()
  assert.equal(processedRouteLive(), false)
  assert.equal(processedMediaSeconds(3), 3, 'with no route the playhead is the element')
  assert.equal(processedSongSeconds(), null)
})

test('the file route mapping carries the chunk base the mesh does not — a seam IS a base change', async () => {
  const h = facadeHarness({ durationSec: 8, rate: 0.6, support: SUPPORT_NO })
  h.route.prepare({ id: 'song-b', durationSec: 8 }, 1, settingsFor(0.6), { bakedNeeded: true })
  const plan = planBakedSong({ sourceSec: 8, rate: 0.6 })
  assert.ok(plan.chunks.length >= 2, 'this song renders in chunks: the seam exists here')

  // Render the cold-start chunk and the lookahead chunk, BEFORE the whole-file swap takes over.
  for (let i = 0; i < 2; i += 1) { h.route.pump(0); await settle(60) }
  assert.deepEqual(h.route.facts.rendered, [0, 1], `both parts rendered: ${JSON.stringify(h.route.facts.rendered)}`)
  assert.equal(h.audio.log.srcWrites, 1, 'the element is on the first chunk')

  // A scrub onto the second chunk: the file route hands the element a new FILE and the mapping's base
  // moves to that chunk's start. Two src writes for a song this short is what the mesh removes.
  assert.equal(h.route.seekTo(2), true, 'the route owns the target: it knows which chunk carries it')
  await settle(20)
  const shape = bakedRouteShape()
  assert.ok(shape !== null, 'the file route publishes its shape')
  assert.equal(shape.baseMedia, plan.chunks[1].sourceStart, 'the base is the chunk start in SONG seconds')
  assert.equal(processedMediaSeconds(0), plan.chunks[1].sourceStart, 'element 0 at the seam is song second 1.5')
  assert.equal(processedElementSeconds(1.5), 0, 'and a song position lands at the start of the chunk file')
  assert.equal(h.audio.log.srcWrites, 2, 'a seam is a src write: the load the listener hears')
  assert.equal(meshRouteShape(), null, 'the mesh is not in circuit while the file route owns the element')
  h.route.release()
})

// ---------------------------------------------------------------------------
// 3. Letting go, and the mesh's refusal.
// ---------------------------------------------------------------------------

test('release hands the element back: both routes are cleared, the mapping stops, and the mesh URL is revoked', async () => {
  const h = facadeHarness({ durationSec: 8, rate: 0.6, support: SUPPORT_YES })
  h.route.prepare({ id: 'song-a', durationSec: 8 }, 1, settingsFor(0.6), { bakedNeeded: true })
  for (let i = 0; i < 10; i += 1) { h.route.pump(0); await settle(60) }
  assert.equal(processedRouteLive(), true)
  const url = h.mesh.createdUrls[0]
  assert.ok(url, 'the mesh created its object URL')

  h.route.release()

  assert.equal(h.route.currentMode, 'none')
  assert.equal(h.route.live, false)
  assert.equal(h.route.currentStatus, null, 'no status describes a released song')
  assert.equal(processedRouteLive(), false, 'the playhead is the element again')
  assert.equal(processedMediaSeconds(4), 4)
  assert.equal(h.mesh.revokedUrls.includes(url), true, 'the mesh URL is not left live')
  assert.equal(h.audio.log.srcWrites, 1, 'release does not hand the element a new source')
})

test('a song the mesh refused re-arms on the FILE route: same song, the file status, the refusal recorded', async () => {
  const h = facadeHarness({ durationSec: 6, rate: 0.6, support: SUPPORT_YES, meshOpts: { addSourceBufferThrows: true } })
  h.route.prepare({ id: 'song-c', durationSec: 6 }, 1, settingsFor(0.6), { bakedNeeded: true })
  await settle(60)

  assert.equal(h.route.currentMode, 'file', 'the mesh refused and the processed copy continued as a file')
  const status = h.route.currentStatus
  assert.ok(status !== null, 'the cards read a status, not a gap')
  assert.equal(status.trackId, 'song-c', 'the fallback is THE SAME SONG, not the next one')
  assert.equal(h.route.facts.refusedTracks.includes('song-c'), true, 'the refusal is recorded per song')
  assert.match(h.route.facts.modeReason!, /opus|mesh|append|timeline/i, `the card can say why: ${h.route.facts.modeReason}`)
  assert.ok(h.audio.src.length > 0, 'the element got its processed chunk: the seam, not silence')
  // Two writes, and both are honest: on a plain `MediaSource` the mesh MUST write the element's `src`
  // to learn the engine refuses (the write is the open), and the file route then hands the element
  // its chunk. A refusal discovered after one load is still a refusal the visitor pays for once.
  assert.equal(h.audio.log.srcWrites, 2, `mesh open-write + the fallback's chunk (${h.audio.log.srcWrites})`)
  assert.equal(h.mesh.revokedUrls.includes(h.mesh.createdUrls[0]), true, 'the refused mesh URL is not left on the element')

  // Per-song, not per-session: the next song is asked for the mesh again.
  const next = h.route.prepare({ id: 'song-d', durationSec: 6 }, 2, settingsFor(0.6), { bakedNeeded: true })
  assert.equal(next.mode, 'mse', 'a refusal on one song does not retire the mesh')
  h.route.release()
})

test('a source that never opens falls back to the file route: the app is never left on a copy nothing appends to', async () => {
  // The plain MediaSource opens on the element's `src` write. An engine that never answers that write
  // is the silent case this route must not sit in: the stream is not playing (the processed copy owns
  // the element) and a card saying "processing" over silence is worse than a seam.
  const h = facadeHarness({
    durationSec: 6,
    rate: 0.6,
    support: SUPPORT_YES,
    meshOpts: { sourceOpenNever: true, fastTimers: true },
  })
  h.route.prepare({ id: 'song-e', durationSec: 6 }, 1, settingsFor(0.6), { bakedNeeded: true })
  for (let i = 0; i < 8; i += 1) { h.route.pump(0); await settle(60) }

  assert.equal(h.route.currentMode, 'file', `the mesh never opened: ${h.route.facts.modeReason}`)
  assert.match(h.route.facts.modeReason!, /source|MediaSource/i, `the reason names the source: ${h.route.facts.modeReason}`)
  assert.ok(h.audio.src.startsWith('blob:'), 'the element has a processed chunk it can actually play')
  assert.equal(h.route.facts.refusedTracks.includes('song-e'), true, 'and the refusal is per song')
  h.route.release()
})

// ---------------------------------------------------------------------------
// 4. Speed: the mapping changes, the src does not.
// ---------------------------------------------------------------------------

test('a Speed change keeps the mesh: the timeline is rebuilt under the same src, and the mapping follows', async () => {
  const h = facadeHarness({ durationSec: 6, rate: 0.6, support: SUPPORT_YES })
  h.route.prepare({ id: 'song-a', durationSec: 6 }, 1, settingsFor(0.6), { bakedNeeded: true })
  for (let i = 0; i < 10; i += 1) { h.route.pump(0); await settle(60) }
  assert.equal(h.audio.log.srcWrites, 1)

  // The knob move reaches the route through the pump, in both shapes (see the file route's
  // settings-key compare): a React effect pushing values is the closed-over-render defect.
  h.setRate(1)
  h.route.pump(1)
  for (let i = 0; i < 14; i += 1) { h.route.pump(1); await settle(60) }

  assert.equal(h.route.currentMode, 'mse', 'a Speed change is not a reason to leave the mesh')
  assert.equal(h.audio.log.srcWrites, 1, `the rebuild appended, it did not hand over a new file (${h.audio.log.srcWrites} src writes)`)
  assert.equal(h.route.facts.rate, 1, 'the mapping the playhead reads moved with the Speed')
  const pad = h.route.facts.padMs / 1000
  assert.equal(Math.round(processedMediaSeconds(2 + pad) * 1000) / 1000, 2,
    `at 1x the element and the song agree once the ${pad * 1000} ms pad is off the clock`)
  assert.equal(h.audio.playbackRate, 1, 'the element runs at 1x: the slowdown is in the bytes')
  assert.equal(h.route.currentStatus?.state, 'live', 'the rebuilt timeline is live, not stuck arming')
})

test('the facade hands the same commands to the route that owns the element', async () => {
  const h = facadeHarness({ durationSec: 8, rate: 0.6, support: SUPPORT_YES })
  h.route.prepare({ id: 'song-a', durationSec: 8 }, 1, settingsFor(0.6), { bakedNeeded: true })
  for (let i = 0; i < 10; i += 1) { h.route.pump(0); await settle(60) }

  const active = h.route.active
  assert.ok(active !== null)
  assert.equal(active.ownedTrackId, 'song-a', 'the App play-intent veto reads the route making the sound')
  assert.equal(active.ownedCommand, 1)

  h.route.adoptCommand(7)
  assert.equal(h.route.active?.ownedCommand, 7, 'a newer command is inherited by the active route')

  // The playhead calls go through the facade and reach the element.
  assert.equal(h.route.seekTo(3), true)
  await settle(20)
  assert.equal(Math.round(h.audio.currentTime * 1000) / 1000,
    Math.round((5 + h.route.facts.padMs / 1000) * 1000) / 1000,
    `song second 3 at 0.6x is element second 5 + the ${h.route.facts.padMs} ms the player drops`)
  assert.equal(h.audio.log.srcWrites, 1, 'a seek on one timeline writes no new source')
  assert.equal(h.route.boundary(3), 'advanced', 'an ended report inside the song is the route boundary')
  assert.equal(h.route.requestPlay(2), true, 'rendered audio: the play is immediate')
  await settle(20)
  assert.ok(h.audio.log.playCalls > 0)

  // Nothing armed: the calls answer "no route" instead of throwing on a null instance.
  h.route.release()
  assert.equal(h.route.pump(1), 'none')
  assert.equal(h.route.seekTo(1), false)
  assert.equal(h.route.requestPlay(1), false)
  assert.equal(h.route.boundary(1), 'none')
})

test('the play-intent veto is the App answer: a visitor who stopped the song is not started by a finished render', async () => {
  const h = facadeHarness({ durationSec: 6, rate: 0.6, support: SUPPORT_YES, startPaused: true })
  h.route.prepare({ id: 'song-a', durationSec: 6 }, 1, settingsFor(0.6), { bakedNeeded: true })
  for (let i = 0; i < 10; i += 1) { h.route.pump(0); await settle(60) }

  assert.equal(h.audio.log.playCalls, 0, 'no play intent, no play call')
  assert.equal(h.audio.log.srcWrites, 1, 'the copy still built: the veto is about starting it, not rendering it')
  assert.equal(h.route.currentStatus?.state, 'live', 'the timeline is ready for the Play press')

  h.setIntent(true)
  assert.equal(h.route.requestPlay(0), true, 'Play pressed: the route starts the copy it built')
  await settle(20)
  assert.ok(h.audio.log.playCalls > 0, 'and the element plays')

  h.setIntent(false)
  h.audio.pause()
  const plays = h.audio.log.playCalls
  h.route.pump(1)
  await settle(40)
  assert.equal(h.audio.log.playCalls, plays, 'a render that lands after the pause press starts nothing')
})

test('the mesh encodes with the config the capability probe accepted — a refused config is a silent encoder', async () => {
  // Chromium 149: `AudioEncoder.isConfigSupported` accepted `{opus, 48000, 2}` and THREW on that config
  // carrying `bitrateMode:'cbr'` (not a `BitrateMode`). The gate reports the accepted one; the route uses
  // it, because `configure()` with a refused config is an encoder that never outputs.
  const accepted: MeshSupport = {
    supported: true,
    mime: MESH_MIME,
    reason: null,
    config: { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 },
  }
  const h = facadeHarness({ durationSec: 4, rate: 1, support: accepted })
  h.route.prepare({ id: 'song-a', durationSec: 4 }, 1, settingsFor(1), { bakedNeeded: true })
  for (let i = 0; i < 6; i += 1) { h.route.pump(0); await settle(60) }
  assert.deepEqual(h.mesh.encoder!.config, accepted.config, `the encoder was configured with ${JSON.stringify(h.mesh.encoder!.config)}`)
  h.route.release()

  // No answer about the config means the app's own preference, which is the config `meshEncoderConfig`
  // builds — the shape the encode rows in `meshPlayback.test.ts` assert.
  const plain = facadeHarness({ durationSec: 4, rate: 1, support: SUPPORT_YES })
  plain.route.prepare({ id: 'song-b', durationSec: 4 }, 1, settingsFor(1), { bakedNeeded: true })
  for (let i = 0; i < 6; i += 1) { plain.route.pump(0); await settle(60) }
  assert.equal(plain.mesh.encoder!.config?.bitrateMode, 'constant', 'the preference is used when the engine answered with no config')
  plain.route.release()
})
