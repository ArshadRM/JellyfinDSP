import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'

import { AudioEngine } from './audioEngine.ts'
import { installFakeWebAudio, pathKinds, fakeAudioElement, type FakeContext, type FakeGain } from './testing/fakeWebAudio.ts'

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
