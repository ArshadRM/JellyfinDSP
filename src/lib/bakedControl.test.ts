import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  allowsBufferRoute,
  BAKED_ARMING_NOTE,
  BAKED_LIVE_NOTE,
  BAKED_PREPARING_STATUS,
  BAKED_REFUSED_NOTE,
  bakedCardNote,
  bakedElementRate,
  bakedPreparingStatus,
  bakedStatusLabel,
  buildBakedLatencyNote,
  needsBakedRoute,
  planMeshRoute,
  activeProcessedState,
  type BakedNeedInput,
} from './bakedControl.ts'
import type { BakedStatus } from './bakedPlayback.ts'
import type { PitchCaps } from './pitchControl.ts'

/**
 * THE BAKED ROUTE'S RULES — who gets it, and what the cards say about it.
 *
 * The route exists because iPhone/iPad Safari renders the Web Audio graph only while its
 * AudioContext runs, ignores `preservesPitch`, and granulates its own stretch below 1x. The gate is
 * the same device answer the Adjust Pitch card uses, so the two controls can never disagree about
 * what this device can do. And a control that changes what the visitor hears has to say what it is
 * doing while it is arming, live, and refused — the same rule the Speed card already follows for the
 * decoded-buffer route.
 */

const IPHONE: PitchCaps = {
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15',
  platform: 'iPhone',
  maxTouchPoints: 5,
  preservesPitch: true,
  webkitPreservesPitch: false,
}

const IPAD_DESKTOP_SITE: PitchCaps = {
  // iPadOS 13+ asks for the desktop site: the UA says Macintosh, the platform stays MacIntel, and
  // the touch points are the tell.
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
  platform: 'MacIntel',
  maxTouchPoints: 5,
  preservesPitch: true,
  webkitPreservesPitch: false,
}

const CHROME_DESKTOP: PitchCaps = {
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36',
  platform: 'Linux x86_64',
  maxTouchPoints: 0,
  preservesPitch: true,
  webkitPreservesPitch: true,
}

const SURFACE_TOUCH_WINDOWS: PitchCaps = {
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Safari/537.36',
  platform: 'Win32',
  maxTouchPoints: 5,
  preservesPitch: true,
  webkitPreservesPitch: true,
}

const ANDROID: PitchCaps = {
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0 Mobile Safari/537.36',
  platform: 'Linux armv8l',
  maxTouchPoints: 5,
  preservesPitch: true,
  webkitPreservesPitch: true,
}

const MAC_DESKTOP: PitchCaps = { ...IPAD_DESKTOP_SITE, maxTouchPoints: 0 }

function input(overrides: Partial<BakedNeedInput>): BakedNeedInput {
  return { caps: IPHONE, rate: 1, filterEnabled: false, phaserEnabled: false, ...overrides }
}

function status(state: BakedStatus['state'], overrides: Partial<BakedStatus> = {}): BakedStatus {
  return {
    state,
    trackId: 't1',
    chunkIndex: 0,
    chunkCount: 10,
    wholeFile: true,
    renderedIndices: [],
    reason: null,
    ...overrides,
  }
}

/* ------------------------------------------------------------------------- *
 * WHO GETS THE ROUTE
 * ------------------------------------------------------------------------- */

test('the route is offered on the Safari builds whose element cannot act on the pitch write', () => {
  for (const caps of [IPHONE, IPAD_DESKTOP_SITE]) {
    assert.ok(
      needsBakedRoute(input({ caps, rate: 0.6 })),
      'this device needs the processed copy: the device probe measured 11 context suspensions in one window here',
    )
  }

  for (const caps of [CHROME_DESKTOP, SURFACE_TOUCH_WINDOWS, ANDROID, MAC_DESKTOP]) {
    assert.ok(
      !needsBakedRoute(input({ caps, rate: 0.5, filterEnabled: true, phaserEnabled: true })),
      'this device keeps the graph as its renderer: the graph works here, so a render would be a cost for nothing',
    )
  }
})

test('any effect the visitor asked for puts the route in circuit; none of them leaves it out', () => {
  assert.ok(needsBakedRoute(input({ rate: 0.6 })), 'Speed below 1x needs it (this is the granulation the route removes)')
  assert.ok(needsBakedRoute(input({ rate: 1.5 })), 'Speed above 1x too: the device read 231.6 Hz where 220 is base, i.e. +5.3%')
  assert.ok(needsBakedRoute(input({ rate: 1, filterEnabled: true })), 'the filter alone needs it: the graph is inert while Safari suspends the context')
  assert.ok(needsBakedRoute(input({ rate: 1, phaserEnabled: true })), 'the phaser alone needs it, for the same reason')
  assert.ok(!needsBakedRoute(input({ rate: 1 })), 'nothing asked for: do not pay a render for a song the app can stream')
})

test('a non-finite rate normalizes to 1x (no route); a rate under the floor is the floor (the route)', () => {
  for (const rate of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.ok(
      !needsBakedRoute(input({ rate })),
      `rate ${rate} is not a speed the app can express, so it must not ask for a render`,
    )
  }

  for (const rate of [0, -1, 0.2]) {
    assert.ok(
      needsBakedRoute(input({ rate })),
      `rate ${rate} normalizes to the app's 0.5x floor — slowed, which is what the route fixes`,
    )
  }

  assert.ok(needsBakedRoute(input({ rate: 99 })), 'rate 99 clamps to the 2x ceiling: still not 1x, still the route')
})

/* ------------------------------------------------------------------------- *
 * THE ELEMENT RATE — the two-stretches trap
 * ------------------------------------------------------------------------- */

test('while the processed copy plays, the element runs at 1x', () => {
  for (const rate of [0.9, 0.7, 0.6, 0.5, 1.5, 2, 1]) {
    assert.equal(bakedElementRate(true, rate), 1, `live at ${rate}x: the render already stretched the song, so a ${rate}x element stacks a second stretch`)
    assert.equal(bakedElementRate(false, rate), rate, 'not live: the element carries the Speed as it always has')
  }
  assert.equal(bakedElementRate(true, Number.NaN), 1)
  assert.equal(bakedElementRate(false, Number.NaN), 1, 'a NaN rate must never reach the element')
})

/* ------------------------------------------------------------------------- *
 * WHAT THE CARDS SAY
 * ------------------------------------------------------------------------- */

test('the status label names the route state the card prints', () => {
  for (const state of ['off', 'arming', 'live', 'refused'] as const) {
    assert.equal(bakedStatusLabel(status(state)), state)
  }
  assert.equal(bakedStatusLabel(null), 'off', 'no report from the route is the route being off')
})

test('a desktop card says nothing about the route; the iPhone card always answers', () => {
  assert.equal(bakedCardNote(status('live'), false), null, 'the route is not in circuit on this device: the card is the card it always was')
  assert.equal(bakedCardNote(null, false), null)

  for (const state of ['off', 'arming', 'live', 'refused'] as const) {
    const note = bakedCardNote(status(state), true)
    assert.ok(note && note.length > 20, `state ${state}: the card has no sentence to print`)
  }
})

test('the arming, live and refused notes are three different sentences', () => {
  const arming = bakedCardNote(status('arming'), true)
  const live = bakedCardNote(status('live'), true)
  const refused = bakedCardNote(status('refused'), true)

  assert.equal(arming, BAKED_ARMING_NOTE)
  assert.equal(live, BAKED_LIVE_NOTE)
  assert.equal(refused, BAKED_REFUSED_NOTE)
  assert.notEqual(arming, refused, '"it is being built" and "it could not be built" must not read the same')
})

test('the latency note prints the delay the route charges and the song progress, from the plan', () => {
  const note = buildBakedLatencyNote(1.5, 3, 10)
  assert.ok(note.includes('1.5'), `the note does not name the 1.5 s fast-start chunk: ${note}`)
  assert.ok(note.includes('3 of 10'), `the note does not print the rendered parts: ${note}`)

  const cold = buildBakedLatencyNote(1.5, 0, 0)
  assert.ok(cold.includes('first part'), `a song with nothing rendered must say so: ${cold}`)
})

test('the preparing line names the song the visitor is waiting for', () => {
  const line = bakedPreparingStatus('Guest Song')
  assert.ok(line.includes('Guest Song'), line)
  assert.ok(line.includes(BAKED_PREPARING_STATUS), 'the line must carry the status the route prints, not a paraphrase of it')
})

// ---------------------------------------------------------------------------
// Which route owns the element. The two slow-Speed routes (decoded buffer, processed copy) both
// take the graph's entry and both drive the element, so on a device where BOTH apply — iPhone/iPad
// Safari below 1x — exactly one of them may be in circuit. The processed copy is the better answer
// (it carries the filter, the phaser and the stretch, and it survives a parked AudioContext), so it
// owns the element for the whole time it is in circuit: arming, live and off. The decoded buffer
// returns only where the processed copy is unavailable: on the engines that do not need it, and on
// the one state where the render failed.
//
// Why this is load-bearing: `watchBufferStretch` is driven by `timeupdate`, and while the processed
// copy is arming, the element's clock is running on the stream. A decode adopted in that window
// plays the song through the graph *under* the processed copy the route is about to hand the
// element — the two-copies defect this route exists to remove, arriving from the other direction.
// Measured in the app probe (probe-buffer-app case A on the pre-gate build): the Speed card read
// `data-playback-source="baked"` with `data-buffer-stretch="arming"` at the same time.
// ---------------------------------------------------------------------------

test('the processed copy owns the element on the device it applies to, in every state of its build', () => {
  assert.equal(allowsBufferRoute({ bakedNeeded: true, bakedState: 'arming' }), false,
    'the arming window is exactly where a second source appears under the one that is coming')
  assert.equal(allowsBufferRoute({ bakedNeeded: true, bakedState: 'live' }), false,
    'a decode adopted on top of the processed copy is a third copy')
  assert.equal(allowsBufferRoute({ bakedNeeded: true, bakedState: 'off' }), false,
    'a route in circuit on this device is not a reason to run the other one beside it')
})

test('the decoded buffer comes back only when the processed copy failed', () => {
  const open = (['off', 'arming', 'live', 'refused'] as const)
    .filter((state) => allowsBufferRoute({ bakedNeeded: true, bakedState: state }))
  assert.deepEqual(open, ['refused'],
    'exactly one state may run the buffer on a device that needs a route: the render refused the song')
})

test('a device the processed copy does not apply to keeps its own routes untouched', () => {
  for (const state of [null, 'off', 'arming', 'live', 'refused'] as const) {
    assert.equal(allowsBufferRoute({ bakedNeeded: false, bakedState: state }), true,
      `state ${state}: the desktop buffer route is not this gate's business`)
  }
})

// ---------------------------------------------------------------------------
// The mesh and the file are two shapes of the SAME processed copy. The seam is a property of the
// file shape (a chunk is a `src` write, and a src write is a load: measured 0.035-0.467 s of
// playhead lag per seam, ~11 seams per 3-minute song at 0.6x), so on an engine that can append
// (MediaSource + opus-in-WebM + an Opus encoder — measured accepted in Chromium 149, PCM in MP4
// refused) the processed copy goes on ONE MediaSource timeline. Everywhere else it stays the file
// route, with the refusal NAMED: a device that keeps the seam must be told why, and a silent
// fallback is how a bug becomes a "quality" complaint.
// ---------------------------------------------------------------------------

test('no processed copy means no mesh: on the engines where the graph renders, neither route runs', () => {
  const off = planMeshRoute({ bakedNeeded: false, meshSupported: true })
  assert.equal(off.mode, 'none')
  assert.equal(off.reason, null, 'nothing to explain when nothing is asked for')
  assert.equal(planMeshRoute({ bakedNeeded: false, meshSupported: false }).mode, 'none',
    'a desktop without the mesh APIs is unchanged — no route, no note, no render')
})

test('the mesh owns the processed copy on an engine that answered the capability question yes', () => {
  const on = planMeshRoute({ bakedNeeded: true, meshSupported: true })
  assert.equal(on.mode, 'mse')
  assert.equal(on.reason, null, 'a pass has no refusal to name')
})

test('an engine that refuses the container keeps the file route, and the refusal is the reason the card prints', () => {
  const no = planMeshRoute({
    bakedNeeded: true,
    meshSupported: false,
    meshReason: 'MediaSource refuses audio/webm; codecs="opus"',
  })
  assert.equal(no.mode, 'file')
  assert.match(no.reason!, /opus/)

  // A device that gave NO answer at all is the same case, with a different sentence.
  const unknown = planMeshRoute({ bakedNeeded: true, meshSupported: false, meshReason: 'AudioEncoder is not available — the app has no Opus encoder' })
  assert.equal(unknown.mode, 'file')
  assert.match(unknown.reason!, /AudioEncoder/)
})

test('a song the mesh refused falls back to the FILE route for that song, keeping the DSP', () => {
  const song = planMeshRoute({ bakedNeeded: true, meshSupported: true, meshRefusedTrack: true })
  assert.equal(song.mode, 'file', 'the mesh is not a licence to drop the effects: the processed copy continues as a file')
  assert.match(song.reason!, /song/i)
})

test('the buffer gate reads the state of the route that OWNS the element, whichever shape was chosen', () => {
  // The mesh live: the file route is not running, and its `off` state must not read as "the
  // processed copy is out of circuit" — that is the answer that lets a decoded copy sing under it.
  assert.deepEqual(activeProcessedState('mse', 'live', null), 'live')
  assert.deepEqual(activeProcessedState('mse', 'arming', 'refused'), 'arming',
    'the mesh is arming: its state is the one the app must act on')
  assert.deepEqual(activeProcessedState('mse', null, 'live'), 'arming',
    'a mesh that has not reported yet is not a gap the other source may fill')
  // The file route chosen: its own state, unchanged.
  assert.deepEqual(activeProcessedState('file', 'refused', 'live'), 'live')
  assert.deepEqual(activeProcessedState('file', null, 'refused'), 'refused')
  assert.deepEqual(activeProcessedState('none', null, null), null, 'no route in circuit')

  // And the gate itself: the mesh live is exactly as exclusive as the file live.
  assert.equal(allowsBufferRoute({ bakedNeeded: true, bakedState: activeProcessedState('mse', 'live', null) }), false)
  assert.equal(allowsBufferRoute({ bakedNeeded: true, bakedState: activeProcessedState('mse', 'refused', null) }), true,
    'the mesh refused this song: the buffer is back, exactly as for the file route')
})

test('the mesh card says the stream it plays is continuous — the claim the seam was the problem with', () => {
  const st = (state: BakedStatus['state']): BakedStatus => ({ state, trackId: 'a' }) as BakedStatus
  const meshNote = bakedCardNote(st('live'), true, 'mse')
  const fileNote = bakedCardNote(st('live'), true, 'file')
  assert.ok(meshNote !== null && /continuous|one stream|single stream/i.test(meshNote), `mesh note: ${meshNote}`)
  assert.notEqual(meshNote, fileNote, 'the two shapes do not print the same claim')
  assert.equal(bakedCardNote(st('live'), true), fileNote, 'the default is the shape the app shipped')
  assert.equal(bakedCardNote(st('live'), false, 'mse'), null, 'a device with no route says nothing')
  assert.equal(bakedCardNote(st('arming'), true, 'mse'), BAKED_ARMING_NOTE,
    'arming is arming: the mesh does not promise bytes it has not rendered')
  assert.equal(bakedCardNote(st('refused'), true, 'mse'), BAKED_REFUSED_NOTE)
})
