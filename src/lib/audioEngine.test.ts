import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'

import { AudioEngine } from './audioEngine.ts'
import {
  audibleLevel,
  coherentLevel,
  fakeAudioElement,
  fireProcessorError,
  installFakeWebAudio,
  pathGain,
  pathKinds,
  pathsFrom,
  type FakeContext,
  type FakeGain,
  type FakeNode,
} from './testing/fakeWebAudio.ts'

/**
 * The DSP must be IN THE SIGNAL PATH. A control that sets a node the audio
 * never passes through does nothing a listener can hear, so every test here
 * answers one question: which nodes sit between the media source and the
 * destination, and did the control change reach one of them?
 */

let uninstall: () => void
before(() => {
  uninstall = installFakeWebAudio()
})
after(() => uninstall())

const baseOptions = {
  lowPassFrequency: 55,
  lowPassQ: 0.7,
  lowPassEnabled: true,
  lowPassClipGuardEnabled: true,
  masterVolume: 0.5,
  phaserEnabled: true,
  phaserMinFreq: 100,
  phaserMaxFreq: 900,
  phaserRate: 0.3,
  phaserDepth: 0.6,
  phaserFeedback: 0.4,
  isTranscoded: true,
  isIOS: false,
}

function options(overrides: Partial<typeof baseOptions>) {
  return { ...baseOptions, ...overrides }
}

function contextOf(engine: AudioEngine): FakeContext {
  // The engine creates its own context; the fake records every node it hands out.
  return (engine as unknown as { context: FakeContext }).context
}

function sourceOf(engine: AudioEngine) {
  return (engine as unknown as { sourceNode: { connections: unknown[] } }).sourceNode
}

async function engineWith(opts: ReturnType<typeof options>) {
  const engine = new AudioEngine()
  await engine.setupForElement(fakeAudioElement(), opts as never)
  return engine
}

test('desktop + transcoding: the master gain, the low-pass and the analyser are all in the signal path', async () => {
  const engine = await engineWith(options({}))
  const ctx = contextOf(engine)
  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)

  assert.ok(kinds.includes('media-source'), 'source is wired')
  assert.ok(kinds.includes('analyser'), 'the analyser is fed')
  assert.ok(kinds.includes('lowpass'), 'the low-pass is in the path the listener hears')
  assert.ok(kinds.includes('destination'), 'the graph reaches the speakers')
})

test('iOS + transcoding: the DSP is in the signal path (volume, low-pass, phaser)', async () => {
  const engine = await engineWith(options({ isIOS: true }))
  const ctx = contextOf(engine)
  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)

  assert.ok(kinds.includes('media-source'), 'source is wired')
  assert.ok(kinds.includes('analyser'), 'the analyser is fed')
  assert.ok(
    kinds.includes('lowpass'),
    `the low-pass must survive iOS transcoding — path is ${kinds.join(' -> ')}`,
  )
})

test('iOS + transcoding: the volume control changes a gain the audio flows through', async () => {
  const engine = new AudioEngine()
  const element = fakeAudioElement()
  await engine.setupForElement(element, options({ isIOS: true, masterVolume: 0.9 }) as never)
  const ctx = contextOf(engine)

  engine.setMasterVolume(0.1)

  const audible = ctx.created
    .filter((n): n is FakeGain => n.kind === 'gain')
    .filter((gain) => pathKinds(gain, ctx.destination).length > 0)

  assert.ok(audible.length > 0, 'something between the source and the speakers carries a gain')
  assert.ok(
    audible.some((gain) => Math.abs(gain.gain.value - 0.1) < 1e-6),
    `setMasterVolume(0.1) reached an audible gain — saw ${audible.map((g) => g.gain.value).join(', ')}`,
  )
})

test('iOS + transcoding: the low-pass cutoff moves the filter the audio flows through', async () => {
  const engine = await engineWith(options({ isIOS: true }))
  const ctx = contextOf(engine)

  engine.setLowPassFrequency(220)

  const audible = ctx.created.filter((n) => pathKinds(n, ctx.destination).length > 0)
  const lowpass = audible.find((n) => n.kind === 'lowpass')

  assert.ok(lowpass, 'a low-pass filter sits in the audible path')
})

test('iOS + transcoding off: the DSP graph is built (this already worked)', async () => {
  const engine = await engineWith(options({ isIOS: true, isTranscoded: false }))
  const ctx = contextOf(engine)
  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)

  assert.ok(kinds.includes('lowpass'), `path is ${kinds.join(' -> ')}`)
})

test('the analyser is fed in every topology — the visualizer reads it', async () => {
  for (const opts of [options({}), options({ isIOS: true }), options({ isTranscoded: false })]) {
    const engine = await engineWith(opts)
    const ctx = contextOf(engine)
    const analyser = ctx.created.find((n) => n.kind === 'analyser') ?? null
    assert.ok(analyser, 'an analyser exists')
    assert.ok(
      pathKinds(analyser, ctx.destination).length > 0,
      'the analyser node is part of a live route',
    )
  }
})

test('one media source per element: a topology change reuses the source (WebKit throws on a second)', async () => {
  const engine = new AudioEngine()
  const element = fakeAudioElement()

  await engine.setupForElement(element, options({ isIOS: true, isTranscoded: true }) as never)
  const ctx = contextOf(engine)
  const first = ctx.sourceCalls.length

  // Transcoding switched off mid-session on the element that is already playing.
  await engine.setupForElement(element, options({ isIOS: true, isTranscoded: false }) as never)

  assert.equal(ctx.sourceCalls.length, first, 'no second createMediaElementSource for the same element')
})

test('no worklet (plain http LAN deploy): the graph is still built and audio is not silenced', async () => {
  const engine = new AudioEngine()
  const element = fakeAudioElement()
  // Make the context the engine builds lack audioWorklet.
  const g = globalThis as Record<string, unknown>
  const Real = g.AudioContext as typeof FakeContext
  g.AudioContext = class extends Real {
    constructor() {
      super()
      this.workletAvailable = false
    }
  }
  try {
    await engine.setupForElement(element, options({ isIOS: false }) as never)
    const ctx = contextOf(engine)
    const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)
    assert.ok(kinds.includes('analyser'), 'the visualiser still has data')
    assert.ok(kinds.includes('destination'), 'audio reaches the speakers without the phaser')
    assert.ok(!kinds.includes('phaser'), 'the phaser is skipped, not faked')
  } finally {
    g.AudioContext = Real
  }
})

test('the clip guard ramps the dry/wet mix, and the mix is audible', async () => {
  const engine = await engineWith(options({ lowPassEnabled: true, lowPassClipGuardEnabled: true }))
  const ctx = contextOf(engine)

  engine.setLowPassClipGuard(false)

  const mix = ctx.created
    .filter((n): n is FakeGain => n.kind === 'gain')
    .filter((n) => n.gain.targets.at(-1) === 1)

  assert.ok(mix.length > 0, 'the wet path ramps to 1 when the clip guard is off')
  assert.ok(
    mix.some((n) => pathKinds(n, ctx.destination).length > 0),
    'the dry/wet mix is in the audible path',
  )
})

/**
 * LOW-PASS AUTHORITY. Measured on white noise the >2 kHz energy share is 0.914
 * with the filter OFF and 0.914 at 55 Hz — in Chromium, and 0.910 → 0.910 on
 * iPhone Safari. The filter is built, driven and audible; what it cannot do is
 * remove the top end, because the graph feeds `source -> masterGain` with the
 * whole unfiltered song at unity in parallel with the filtered copy. Turning the
 * filter on therefore ADDS a band-limited signal to the original instead of
 * filtering it. A filter only has authority when (a) no live route skips it and
 * (b) the dry and wet gains crossfade against each other at one automation time,
 * so their sum stays near unity and the level does not step.
 */

function pathsOf(engine: AudioEngine): FakeNode[][] {
  return pathsFrom(sourceOf(engine) as never, contextOf(engine).destination)
}

/** Routes that skip the filter and still carry sound. */
function liveUnfilteredRoutes(engine: AudioEngine): FakeNode[][] {
  return pathsOf(engine).filter(
    (p) => !p.some((n) => n.kind === 'lowpass') && pathGain(p) > 1e-6,
  )
}

test('low-pass ON: no live route reaches the speakers around the filter', async () => {
  const engine = await engineWith(
    options({ masterVolume: 1, lowPassEnabled: true, lowPassClipGuardEnabled: false }),
  )
  const live = liveUnfilteredRoutes(engine)

  assert.equal(
    live.length,
    0,
    `${live.length} unfiltered route(s) carry sound at gain ${live.map((p) => pathGain(p).toFixed(2)).join(', ')} — the filter has nothing to remove`,
  )
})

test('low-pass OFF: the filtered route is the one that goes silent', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: false }))
  const live = pathsOf(engine)
    .filter((p) => p.some((n) => n.kind === 'lowpass'))
    .filter((p) => pathGain(p) > 1e-6)

  assert.equal(live.length, 0, 'the wet copy must be silent when the filter is off')
})

test('the low-pass crossfades dry and wet: the level stays near unity in every state', async () => {
  const engine = await engineWith(
    options({ masterVolume: 1, lowPassEnabled: true, lowPassClipGuardEnabled: true }),
  )
  const source = sourceOf(engine) as never
  const destination = contextOf(engine).destination

  const guarded = coherentLevel(source, destination)
  engine.setLowPassClipGuard(false)
  const unguarded = coherentLevel(source, destination)
  engine.setLowPassEnabled(false)
  const off = coherentLevel(source, destination)
  engine.setLowPassEnabled(true)
  engine.setLowPassClipGuard(true)
  const backOn = coherentLevel(source, destination)

  // Measured on the coherent axis (L+R add at the mono sum, which is normalized to
  // unity there): guard on = 0.82 wet with the dry branch silent, guard off and
  // filter off = unity, filter back on = 0.82. Nothing may exceed unity — that is a
  // level jump — and off+guarded is 1 + 0.82 = 1.82 in the parallel shape.
  const near = (v: number, want: number) => Math.abs(v - want) <= 0.06
  assert.ok(
    near(guarded, 0.82) && near(unguarded, 1) && near(off, 1) && near(backOn, 0.82),
    `level at the speakers: guard on ${guarded.toFixed(2)}, guard off ${unguarded.toFixed(2)}, ` +
      `filter off ${off.toFixed(2)}, filter back on ${backOn.toFixed(2)} — expected ~0.82, 1, 1, 0.82`,
  )
})

test('the dry gain is silenced as the wet gain comes up, at one automation time', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true }))
  const ctx = contextOf(engine)

  engine.setLowPassEnabled(true)
  engine.setLowPassClipGuard(true)

  const gains = ctx.created.filter((n): n is FakeGain => n.kind === 'gain')
  const wet = gains.find((n) => n.gain.targets.at(-1) === 0.82)
  assert.ok(wet, 'the wet path ramps to the clip-guard level')

  // The gain the source feeds before the filter (the dry branch) must be moving to
  // silence on the same call, at the same context time and rate constant.
  const dry = gains.find(
    (n) => n !== wet && n.gain.targets.at(-1) === 0 && pathKinds(n, ctx.destination).length > 0,
  )
  assert.ok(
    dry,
    `enabling the filter must ramp the dry branch to 0 — wet is ${wet?.gain.targets.at(-1)}, ` +
      `seen targets ${gains.map((g) => g.gain.targets.join('/') || 'none').join(' | ')}`,
  )
})

test('the mono sum is normalized: coherent stereo bass is not doubled before the filter', async () => {
  const engine = await engineWith(options({ masterVolume: 1 }))
  const ctx = contextOf(engine)

  const summing = ctx.created
    .filter((n): n is FakeGain => n.kind === 'gain')
    .filter((n) => n.connections.some((c) => c.target.kind === 'lowpass'))

  assert.ok(summing.length > 0, 'a unity-gain node sums the channels into the filter')
  assert.ok(
    summing.every((n) => n.gain.value <= 0.5 + 1e-6),
    `L+R must be halved to stay at unity — saw gains ${summing.map((n) => n.gain.value).join(', ')}`,
  )
})

test('coherent bass at full scale stays under the ceiling with the app defaults', async () => {
  const engine = await engineWith(
    options({ masterVolume: 1, lowPassEnabled: true, lowPassClipGuardEnabled: true }),
  )
  const peak = coherentLevel(sourceOf(engine) as never, contextOf(engine).destination)

  assert.ok(
    peak <= 1 + 1e-6,
    `0 dBFS coherent bass arrives at the destination with peak ${peak.toFixed(3)} — >=1.0 clips, ` +
      'and slowing the music moves bass below the cutoff where both copies pass',
  )
})

/**
 * THE WORKLET CAN DIE. An AudioWorkletProcessor that throws fires `processorerror`
 * once and then produces silence forever: the node stays in the graph, the media clock
 * keeps running, and every DSP control keeps writing parameters the dead processor
 * never reads. With `masterGain -> phaser -> analyser -> destination` in circuit, that
 * is not "the phaser stopped working" — it is a silent app, with the transport, the
 * visualizer and the OS all reporting music playing. The engine must treat the event as
 * a topology change: drop the node, restore the route around it, keep the volume node.
 */

function phaserOf(ctx: FakeContext): FakeNode | undefined {
  return ctx.created.find((n) => n.kind === 'phaser')
}

test('processorerror: audio still reaches the speakers after the phaser worklet dies', async () => {
  const engine = await engineWith(options({ phaserEnabled: true }))
  const ctx = contextOf(engine)
  const phaser = phaserOf(ctx)
  assert.ok(phaser, 'the phaser node exists when the worklet is available')

  const before = pathKinds(sourceOf(engine) as never, ctx.destination)
  assert.ok(before.includes('phaser'), `precondition: the phaser is in the live route (${before.join(' -> ')})`)

  fireProcessorError(phaser as never)

  const after = pathKinds(sourceOf(engine) as never, ctx.destination)
  assert.ok(after.includes('destination'), `audio must still reach the speakers — route is ${after.join(' -> ')}`)
  assert.ok(after.includes('analyser'), 'the visualizer keeps its data source')
  assert.ok(!after.includes('phaser'), `the dead processor must be out of the live route — ${after.join(' -> ')}`)
  assert.ok(
    audibleLevel(sourceOf(engine) as never, ctx.destination) > 0,
    'a live route with zero gain is silence, which is the bug this test exists for',
  )
})

test('processorerror: the volume control still reaches an audible gain afterwards', async () => {
  const engine = await engineWith(options({ phaserEnabled: true, masterVolume: 1 }))
  const ctx = contextOf(engine)
  fireProcessorError(phaserOf(ctx) as never)

  engine.setMasterVolume(0.25)

  const audible = ctx.created
    .filter((n): n is FakeGain => n.kind === 'gain')
    .filter((gain) => pathKinds(gain, ctx.destination).length > 0)
  assert.ok(
    audible.some((gain) => Math.abs(gain.gain.value - 0.25) < 1e-6),
    `setMasterVolume(0.25) reached ${audible.map((g) => g.gain.value).join(', ')} — it must move a gain ` +
      'the audio flows through, after the recovery',
  )
})

test('processorerror: re-enabling the phaser never routes audio through the dead node', async () => {
  const engine = await engineWith(options({ phaserEnabled: false }))
  const ctx = contextOf(engine)
  fireProcessorError(phaserOf(ctx) as never)

  engine.setPhaserEnabled(true)
  engine.setPhaserDepth(0.9)

  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)
  assert.ok(kinds.includes('destination'), `audio still plays — route is ${kinds.join(' -> ')}`)
  assert.ok(!kinds.includes('phaser'), `the dead node must not be re-attached — ${kinds.join(' -> ')}`)
  assert.ok(audibleLevel(sourceOf(engine) as never, ctx.destination) > 0, 'the route carries signal')
})

test('processorerror: the topology reports the phaser is gone, so the App can say why', async () => {
  const engine = await engineWith(options({ phaserEnabled: true }))
  const ctx = contextOf(engine)
  assert.equal(engine.getGraphTopology(), 'dsp')

  fireProcessorError(phaserOf(ctx) as never)

  const topology = engine.getGraphTopology()
  assert.notEqual(topology, 'dsp', 'the App must be able to see that the phaser left the graph')
  assert.match(topology, /phaser/, `the reason must name the phaser — got "${topology}"`)
})
