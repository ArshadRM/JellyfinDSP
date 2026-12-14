import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bakedMediaSeconds, bakedRouteShape, BakedPlayback, isBakedRouteLive } from './bakedPlayback.ts'
import { softwareDspSettings } from './softwareDsp.ts'

/**
 * THE PROCESSED-COPY ROUTE AND THE ELEMENT IT DRIVES.
 *
 * On this route the media element is the audible source, its own file is a chunk of processed
 * audio, and the app's playhead is `chunk base + element x rate`. That gives the route three jobs
 * that only show up as sound:
 *
 * 1. **A `src` write PAUSES the element.** A chunk adoption, a scrub onto a chunk that is not
 *    loaded, and the whole-file swap are all `src` writes. On this route the media clock is the
 *    only thing that calls `pump`, and the seek path never calls `play()`, so an adoption that
 *    silences a playing element stops the clock, stops the pump, and leaves the song silent with
 *    the transport showing "playing". The chunk seam and the whole-file swap already hand the play
 *    back; **the discharged scrub did not**, and that is the defect the app-level probe found
 *    (`/tmp/opencode/pw/probe-buffer-app.cjs` case D: a scrub left the element paused, the playhead
 *    frozen, the media clock at ratio 0). The seam/swap rows below pin the same rule on the paths
 *    that already obey it — verified red on the build without the seek discharge.
 * 2. **A visitor-paused player stays paused.** The route may position it; starting it is the
 *    App's call (`canPlay`), and an adoption that plays on its own restarts a song the visitor
 *    stopped.
 * 3. **The playhead is continuous.** The route owns the chunk grid, so a song position is a
 *    (chunk, offset) pair — `adopt` publishes the base the mapping uses, and the mapping must
 *    match it exactly.
 *
 * The fake element below *pauses on a `src` write*, the way the browser does, so a test that
 * forgets to resume fails here instead of on a phone.
 */

// The route yields to the UI between render slices with `window.setTimeout`. Node has the timer
// and no `window`, so the render's own yield works here without stubbing the renderer.
;(globalThis as Record<string, unknown>).window ??= globalThis

const SR = 48000

class FakeAudio {
  private value = ''
  currentTime = 0
  playbackRate = 1
  paused = true
  seeking = false
  readyState = 4
  playCalls = 0
  srcWrites = 0

  get src(): string { return this.value }
  set src(url: string) {
    if (url === this.value) return
    this.value = url
    this.srcWrites += 1
    // The load algorithm pauses the element. This is the fact every seam rule exists for.
    this.paused = true
    this.currentTime = 0
    this.readyState = 4
  }

  get currentSrc(): string { return this.value }

  play(): Promise<void> {
    this.playCalls += 1
    this.paused = false
    return Promise.resolve()
  }

  pause(): void { this.paused = true }
}

function fakeBytes(seconds: number): ArrayBuffer {
  // `renderChunk` only counts the decode's SHAPE: the bytes stand in for the song's body.
  return new ArrayBuffer(Math.max(16, Math.round(seconds * SR) * 4))
}

function fakeBuffer(seconds: number) {
  const length = Math.round(seconds * SR)
  const left = new Float32Array(length)
  const right = new Float32Array(length)
  for (let i = 0; i < length; i += 1) {
    left[i] = 0.3 * Math.sin(2 * Math.PI * 220 * i / SR)
    right[i] = left[i]
  }
  return {
    sampleRate: SR,
    numberOfChannels: 2,
    duration: seconds,
    length,
    getChannelData: (channel: number) => (channel === 0 ? left : right),
  }
}

type Harness = {
  route: BakedPlayback
  audio: FakeAudio
  statuses: string[]
  setIntent: (value: boolean) => void
}

function harness(durationSec: number, rate: number): Harness {
  const audio = new FakeAudio()
  const statuses: string[] = []
  let intent = true
  const route = new BakedPlayback({
    getAudio: () => audio,
    getBytes: async () => fakeBytes(durationSec),
    getSettings: () => settings(rate),
    getContext: () => ({
      sampleRate: SR,
      decodeAudioData: async () => fakeBuffer(durationSec),
    }) as never,
    canPlay: () => intent,
    onAdopt: () => {},
    onStatus: (status) => statuses.push(status.state),
  })
  return { route, audio, statuses, setIntent: (value: boolean) => { intent = value } }
}

function settings(rate: number) {
  return softwareDspSettings({ sampleRate: SR, rate, volume: 1 })
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Render every chunk the plan asks for, driving the route the way `timeupdate` does. The lookahead
 * window is 12 s of song, so the harness has to move the playhead too — a harness that pumps at
 * media 0 forever measures the window, not the song.
 */
async function renderAll(h: Harness, durationSec: number): Promise<void> {
  const count = h.route.status.chunkCount
  for (let media = 0; media <= durationSec + 1; media += 3) {
    for (let i = 0; i < 150; i += 1) {
      h.route.pump(media)
      if (count > 0 && h.route.status.renderedIndices.length >= count) return
      await sleep(2)
    }
  }
  throw new Error(`the render did not finish: ${h.route.status.renderedIndices.length} of ${count}`)
}

/**
 * The same render on a STOPPED player. This is the state an explicit pause leaves: the App's play
 * intent is off (so nothing may start audio), `timeupdate` has stopped, and the 1 s poll is what
 * keeps calling `pump` — so the render catches up on a silent, stopped element.
 */
async function renderAllWhileStopped(h: Harness, durationSec: number): Promise<void> {
  h.setIntent(false)
  try {
    await renderAll(h, durationSec)
  } finally {
    h.setIntent(true)
  }
}

const RENEWED = settings(0.6)

test('a chunk adoption hands a PLAYING element straight back to playing', async () => {
  const h = harness(20, 0.6)
  h.route.prepare({ id: 'song', durationSec: 20 }, 1, RENEWED)
  await renderAll(h, 20)

  // The element is playing chunk 0 (chunk 0 is 1.5 s of song = 2.5 s of file).
  h.route.requestPlay(0)
  const playedAtStart = h.audio.playCalls
  assert.ok(playedAtStart >= 1, 'requestPlay must start the element it just positioned')
  h.audio.currentTime = 2.5

  const before = h.audio.playCalls
  const outcome = h.route.pump(2.0) // past chunk 0's end: chunk 1 carries media 2.0

  assert.equal(outcome, 'advanced', `the seam was not crossed: ${outcome}`)
  assert.ok(h.audio.srcWrites >= 2, `the seam did not change the source (${h.audio.srcWrites} writes)`)
  assert.ok(h.audio.playCalls > before,
    'a `src` write pauses the element, and the route did not start it again: the song is silent at the seam, the pump has no clock to run on, and the UI shows it playing')
  assert.equal(h.audio.paused, false, 'the element is still paused after the adoption')
  // media 2.0 in chunk 1 (base 1.5) at 0.6x → 0.833 s into that file.
  assert.ok(Math.abs(h.audio.currentTime - (2.0 - 1.5) / 0.6) < 0.05,
    `the adoption landed at ${h.audio.currentTime} element seconds, not 0.83`)
})

test('the seam follows a stopped player without un-stopping it', async () => {
  const h = harness(20, 0.6)
  h.route.prepare({ id: 'song', durationSec: 20 }, 1, RENEWED)
  await renderAll(h, 20)

  h.route.requestPlay(0)
  // The pause press: the App clears its play intent (`playIntentRef`) and the element stops. A
  // chunk boundary that arrives afterwards may MOVE the player, it may not un-stop it.
  h.setIntent(false)
  h.audio.pause()
  const before = h.audio.playCalls

  const outcome = h.route.pump(2.0)

  assert.equal(outcome, 'advanced', 'a stopped player still follows the playhead: the position is the route’s to set')
  assert.equal(h.audio.playCalls, before, 'the play belongs to the App’s Play press, not to a chunk that finished rendering')
  assert.equal(h.audio.paused, true, 'the seam restarted a song the visitor stopped')
})

test('the App’s play-intent gate is the route’s only veto over starting audio', async () => {
  const h = harness(20, 0.6)
  h.route.prepare({ id: 'song', durationSec: 20 }, 1, RENEWED)
  await renderAll(h, 20)

  h.route.requestPlay(0)
  h.audio.currentTime = 2.5
  // The element claims it is playing while the App's gate is shut — a state a real pause cannot
  // leave, so this row pins WHERE the veto lives: `canPlay`, never the element's own flag.
  h.setIntent(false) // a pause press, a new selection, a sign-out: the App owns the element now
  const before = h.audio.playCalls

  h.route.pump(2.0)

  assert.equal(h.audio.playCalls, before, '`canPlay` is the App’s veto; the route overrode it')
})

test('a scrub onto a chunk that is not rendered yet is discharged at the target, on a playing element', async () => {
  const h = harness(20, 0.6)
  h.route.prepare({ id: 'song', durationSec: 20 }, 1, RENEWED)
  // Only the playhead's chunk is rendered: the scrub asks for song seconds the app has not built.
  for (let i = 0; i < 200 && h.route.status.renderedIndices.length < 1; i += 1) {
    h.route.pump(0)
    await sleep(2)
  }

  h.route.requestPlay(0)
  const before = h.audio.playCalls

  assert.equal(h.route.seekTo(18), true, 'the route owns a position the loaded file does not contain — the caller must not write the raw position')
  assert.equal(h.audio.playCalls, before, 'nothing is at 18 s yet: the obligation is recorded, not played')

  for (let i = 0; i < 400; i += 1) {
    if (h.route.status.renderedIndices.includes(3)) break
    h.route.pump(0)
    await sleep(2)
  }
  await sleep(20)

  assert.equal(h.audio.paused, false,
    'a scrub from a PLAYING player must end playing: this is the "the song sits paused at the scrub position" symptom')
  // The grid is 1.5 s then 6 s of song, so chunk 3 starts at 13.5 s: media 18 sits 4.5 s of song
  // into it = 7.5 s of file at 0.6x.
  assert.ok(Math.abs(h.audio.currentTime - (18 - 13.5) / 0.6) < 0.2,
    `the discharged seek landed at ${h.audio.currentTime} element seconds, not 7.5`)
})

test('a scrub issued on a paused player positions it and leaves it paused', async () => {
  const h = harness(20, 0.6)
  h.route.prepare({ id: 'song', durationSec: 20 }, 1, RENEWED)
  await renderAllWhileStopped(h, 20)

  const before = h.audio.playCalls
  assert.equal(h.audio.paused, true, 'the fixture is a stopped player')

  h.route.seekTo(12)

  assert.equal(h.audio.playCalls, before, 'a seek onto a stopped player is a position, not a play command')
  assert.equal(h.audio.paused, true)
  // media 12 in chunk 2 (base 7.5) at 0.6x → 7.5 s into that file.
  assert.ok(Math.abs(h.audio.currentTime - (12 - 7.5) / 0.6) < 0.05,
    `the seek landed at ${h.audio.currentTime} element seconds, not 7.5`)
})

test('the whole-file swap keeps a playing element playing', async () => {
  const h = harness(20, 0.6)
  h.route.prepare({ id: 'song', durationSec: 20 }, 1, RENEWED)
  assert.equal(h.route.status.wholeFile, true, 'a 20 s song at 0.6x fits the cap: the gapless shape is the plan')
  await renderAll(h, 20)

  h.route.requestPlay(0)
  const before = h.audio.playCalls
  // The first pump starts the whole-file build (a decode plus a full-song render), so the swap is
  // what a LATER pump reports. The element keeps playing chunks in between — that is the point of
  // building it behind the playback.
  let outcome: string = 'none'
  for (let i = 0; i < 200 && outcome !== 'swapped'; i += 1) {
    outcome = h.route.pump(2.0)
    await sleep(5)
  }

  assert.equal(outcome, 'swapped', `the grid never became one file: ${outcome}`)
  assert.ok(h.audio.playCalls > before,
    'the swap pauses the element (it is a `src` write) and the swap is only a win if the seam disappears: a paused swap is a silent song with the grid gone')
  assert.equal(h.audio.paused, false)
})

test('the published mapping matches the chunk the element is really playing', async () => {
  const h = harness(20, 0.6)
  h.route.prepare({ id: 'song', durationSec: 20 }, 1, RENEWED)
  await renderAll(h, 20)
  h.route.requestPlay(0)

  h.route.seekTo(2.1)
  assert.ok(isBakedRouteLive(), 'the mapping goes live with the adoption: every consumer of the playhead reads it')

  // Chunk 1 starts at 1.5 s of song; the element is 1.0 s into that file → 1.5 + 0.6.
  const shape = bakedRouteShape()
  assert.ok(shape, 'the route published no shape to map through')
  const mapped = bakedMediaSeconds(h.audio.currentTime)
  assert.ok(Math.abs(mapped - 2.1) < 0.05,
    `the mapping reads the song at ${mapped.toFixed(3)} s after a seek to 2.1 s — the labels, the scrubber, the lyric clock and every end check read that number`)
  assert.equal(shape?.baseMedia, 1.5, 'the base is the chunk the element is playing, not the chunk the plan started with')
  assert.ok(Math.abs(h.audio.currentTime - (2.1 - 1.5) / 0.6) < 0.05,
    `the element sits at ${h.audio.currentTime} element seconds, not 1.0`)
})
