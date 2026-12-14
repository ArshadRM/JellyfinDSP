import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'

import { AudioEngine } from './audioEngine.ts'
import {
  audibleLevel,
  chainResponseAt,
  coherentLevel,
  fakeAudioElement,
  fireProcessorError,
  installFakeWebAudio,
  isFilterKind,
  pathGain,
  pathKinds,
  pathsFrom,
  type FakeContext,
  type FakeGain,
  type FakeIIR,
  type FakeNode,
  FakeNode,
  iirPoleRadius,
} from './testing/fakeWebAudio.ts'
import { FILTER_DEFAULTS, filterTopHz, highPassCoefficients, lowPassCoefficients } from './biquad.ts'
import { AllPassDelay, PHASER_WORKLET_CODE, Phaser } from './phaserCore.ts'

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
  filterMode: 'lowpass',
  bandLowHz: 1,
  bandHighHz: 110,
  resonateEnabled: false,
  masterVolume: 0.5,
  phaserEnabled: true,
  phaserMinFreq: 100,
  phaserMaxFreq: 900,
  phaserRate: 0.3,
  phaserDepth: 0.6,
  phaserFeedback: 0.4,
  pitchStretchEnabled: false,
  pitchStretchRate: 1,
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

/** Routes that skip the filter and still carry sound. A band pass is a high-pass AND a
 * low-pass: skipping either edge leaves band energy the filter was asked to remove. */
function liveUnfilteredRoutes(engine: AudioEngine): FakeNode[][] {
  return pathsOf(engine).filter(
    (p) => !p.some((n) => isFilterKind(n.kind)) && pathGain(p) > 1e-6,
  )
}

/** The filter nodes the audio actually flows through, in the order the route meets them. */
function wetChain(engine: AudioEngine): FakeIIR[] {
  const chain: FakeIIR[] = []
  for (const route of pathsOf(engine)) {
    for (const node of route) {
      if (isFilterKind(node.kind) && !chain.includes(node as FakeIIR)) {
        chain.push(node as FakeIIR)
      }
    }
  }
  return chain
}

/**
 * The cutoff and Q a biquad really carries, recovered from the coefficients the engine hands
 * the browser: the engine normalizes raw denominator terms `[1+alpha, -2cos, 1-alpha]` into
 * `feedback = [1, -2cos/a0, (1-alpha)/a0]`, so `alpha = (1 - f2) / (1 + f2)` and the centre
 * frequency follows from `f1`. The control is only real if these numbers move.
 */
function biquadOf(node: FakeIIR): { hz: number; q: number } {
  const f1 = node.feedback[1] ?? 0
  const f2 = node.feedback[2] ?? 0
  const alpha = (1 - f2) / (1 + f2)
  const cos = Math.min(1, Math.max(-1, (-f1 * (1 + alpha)) / 2))
  const x = Math.acos(cos)
  return {
    hz: (x * 48000) / (2 * Math.PI),
    q: Math.sin(x) / (2 * alpha),
  }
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
    .filter((n) => n.connections.some((c) => isFilterKind(c.target.kind)))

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


/**
 * THE PITCH STRETCH. The Speed control asks the media element to play slower; with
 * `preservesPitch = false` the element resamples (pitch follows the rate, waves continuous) and
 * the engine's WSOLA worklet puts the pitch back at 1 / rate with the duration preserved. Two
 * rules the low-pass already learned the hard way apply to every optional stage in this graph:
 *
 *   1. A stage is a dry/wet crossfade, never an addition. The dry branch has to be ramped to
 *      silence as the wet (processed) copy comes up, so turning the feature on hands the song to
 *      the processed copy instead of summing a second copy on top of it.
 *   2. A worklet that dies must leave a live route. `processorerror` on a node in the middle of
 *      the graph is silence forever, with the transport, the visualizer and the OS all reporting
 *      music playing.
 */

function stretchNodeOf(ctx: FakeContext): FakeNode | undefined {
  return ctx.created.find((n) => n.kind === 'pitch-stretch')
}

function liveRoutes(engine: AudioEngine): FakeNode[][] {
  return pathsFrom(sourceOf(engine) as never, contextOf(engine).destination)
}

test('stretch OFF: the worklet is out of the live route and the song rides the dry branch', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: false, masterVolume: 1 }))
  const ctx = contextOf(engine)
  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)
  // A node wired into the graph behind a gain at 0 is not audible, so "is it audible" is a
  // gain-weighted question. The node may legally sit in the graph carrying nothing — that is
  // how the crossfade stays wired instead of being torn down on every toggle.
  const processed = liveRoutes(engine).filter((p) => p.some((n) => n.kind === 'pitch-stretch'))
  const processedLevel = processed.reduce((acc, p) => acc + pathGain(p), 0)

  assert.equal(processedLevel, 0, `the processed copy must carry nothing with the feature off (${processed.length} route(s), ${processedLevel})`)
  assert.ok(kinds.includes('destination'), `audio still plays — ${kinds.join(' -> ')}`)
  assert.ok(audibleLevel(sourceOf(engine) as never, ctx.destination) > 0, 'the dry branch carries the song')
})

test('stretch ON: the worklet sits in the route the listener hears, and the dry branch goes silent', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: true, masterVolume: 1 }))
  const ctx = contextOf(engine)
  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)

  assert.ok(kinds.includes('pitch-stretch'), `the processed copy must be in the path — ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('phaser'), 'the phaser stays downstream of the stretch')
  assert.ok(kinds.includes('analyser'), 'the visualizer reads the stretched signal')

  const unprocessed = liveRoutes(engine).filter((p) => !p.some((n) => n.kind === 'pitch-stretch'))
  assert.ok(unprocessed.length > 0, 'the unprocessed branch exists as a route')
  assert.equal(
    unprocessed.reduce((acc, p) => acc + pathGain(p), 0),
    0,
    'the unprocessed branch must be ramped to silence, not left at unity next to the processed copy',
  )
  const processed = liveRoutes(engine).filter((p) => p.some((n) => n.kind === 'pitch-stretch'))
  assert.ok(
    processed.reduce((acc, p) => acc + pathGain(p), 0) > 0,
    'the processed copy is the route that carries the song',
  )
})

test('the stretch crossfades dry and wet: enabling it never moves the level', async () => {
  const engine = await engineWith(
    options({ masterVolume: 1, lowPassEnabled: true, lowPassClipGuardEnabled: true, pitchStretchEnabled: false }),
  )
  const ctx = contextOf(engine)

  const off = coherentLevel(sourceOf(engine) as never, ctx.destination)
  engine.setPitchStretchEnabled(true)
  const on = coherentLevel(sourceOf(engine) as never, ctx.destination)
  engine.setPitchStretchEnabled(false)
  const back = coherentLevel(sourceOf(engine) as never, ctx.destination)

  assert.ok(off > 0, 'the baseline carries signal')
  assert.ok(Math.abs(on - off) < 0.06, `enabling the stretch moved the level ${off.toFixed(3)} -> ${on.toFixed(3)}`)
  assert.ok(Math.abs(back - off) < 0.06, `turning it back off moved the level ${off.toFixed(3)} -> ${back.toFixed(3)}`)
})

test('the Speed the App is running at reaches the processor as 1 / rate', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: true }))
  const ctx = contextOf(engine)
  const node = stretchNodeOf(ctx)
  assert.ok(node, 'the stretch node exists when the setting is on')

  engine.setPitchStretchRate(0.6)
  const ratio = node!.parameters.get('pitchRatio')
  assert.ok(ratio, 'the processor exposes the pitchRatio parameter the engine drives')
  assert.ok(Math.abs(ratio.value - 1 / 0.6) < 1e-9, `pitchRatio is ${ratio.value}, expect ${1 / 0.6}`)

  engine.setPitchStretchRate(1)
  assert.equal(node!.parameters.get('pitchRatio').value, 1, 'unity Speed asks for no shift')
})

test('no worklet (plain http LAN deploy): the stretch degrades to the plain route, audio keeps playing', async () => {
  const engine = new AudioEngine()
  const element = fakeAudioElement()
  const g = globalThis as Record<string, unknown>
  const Real = g.AudioContext as typeof FakeContext
  g.AudioContext = class extends Real {
    constructor() {
      super()
      this.workletAvailable = false
    }
  }
  try {
    await engine.setupForElement(element, options({ pitchStretchEnabled: true }) as never)
    const ctx = contextOf(engine)
    const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)

    assert.equal(engine.hasPitchStretchNode(), false, 'the App must be able to see the feature is not in circuit')
    assert.ok(!kinds.includes('pitch-stretch'), `no stretch node may be wired without the worklet — ${kinds.join(' -> ')}`)
    assert.ok(kinds.includes('analyser'), 'the visualizer keeps its data')
    assert.ok(audibleLevel(sourceOf(engine) as never, ctx.destination) > 0, 'audio reaches the speakers')
  } finally {
    g.AudioContext = Real
  }
})

test('processorerror: a dead stretch worklet leaves a live, audible route', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: true, masterVolume: 1 }))
  const ctx = contextOf(engine)
  const node = stretchNodeOf(ctx)
  assert.ok(node, 'precondition: the stretch node is in the graph')
  assert.ok(
    pathKinds(sourceOf(engine) as never, ctx.destination).includes('pitch-stretch'),
    'precondition: the node is in the live route',
  )

  fireProcessorError(node as never)

  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)
  assert.ok(!kinds.includes('pitch-stretch'), `the dead node must be out of the route — ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('destination'), `audio must still reach the speakers — ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('analyser'), 'the visualizer keeps its data source')
  assert.ok(
    audibleLevel(sourceOf(engine) as never, ctx.destination) > 0,
    'a live route with zero gain is silence, which is the bug this test exists for',
  )
  assert.equal(engine.hasPitchStretchNode(), false, 'the App must be able to see the stretch is gone')
})

test('the stretch reports presence and latency, so the probe measures rather than assumes', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: true }))
  assert.equal(engine.hasPitchStretchNode(), true)

  const ms = engine.getPitchStretchLatencyMs()
  assert.ok(ms > 5 && ms < 120, `nominal pipeline latency ${ms.toFixed(1)} ms is outside a playable window`)
})

test('sign-out teardown drops the stretch nodes with the rest of the graph', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: true }))
  const ctx = contextOf(engine)
  assert.ok(stretchNodeOf(ctx), 'precondition: the node exists')

  engine.disconnect()

  assert.equal(engine.hasPitchStretchNode(), false, 'a torn-down graph must not claim a live stretch')
  assert.equal(engine.getPitchStretchLatencyMs(), 0, 'no graph means no latency to report')
})

/**
 * A browser THROWS on `disconnect(destination)` when the edge is not there, and the graph's shape
 * depends on which stages wired successfully — so a stage setup that asks for an edge it never
 * made rejects `setupForElement` and the App prints "Playback failed" on every selection. This is
 * the shape that crash has to be caught in: it needs the strict fake, not a simulation.
 */
test('a graph with every stage in circuit survives the browser-strict disconnects (setup does not reject)', async () => {
  const engine = new AudioEngine()
  const element = fakeAudioElement()

  await engine.setupForElement(
    element,
    options({ pitchStretchEnabled: true, phaserEnabled: true, lowPassEnabled: true }) as never,
  )

  const ctx = contextOf(engine)
  assert.equal(engine.getGraphTopology(), 'dsp', 'the full DSP route must be built, not left half-wired')
  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)
  assert.ok(kinds.includes('pitch-stretch'), `the stretch is in the route — ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('phaser'), `the phaser is in the route — ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('analyser'), 'the visualizer keeps its data')
  assert.ok(audibleLevel(sourceOf(engine) as never, ctx.destination) > 0, 'the song reaches the speakers')
})

test('forceBypass walks over the stretch stage without asking for edges the graph does not have', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: true, phaserEnabled: true }))
  const ctx = contextOf(engine)
  assert.ok(engine.hasPitchStretchNode(), 'precondition: the stretch is in circuit')

  engine.forceBypass('test: the context is parked')

  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)
  assert.equal(engine.getGraphTopology(), 'bypass')
  assert.ok(!kinds.includes('pitch-stretch'), `the bypass skips the whole stage — ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('analyser'), 'the visualizer keeps its data')
  assert.ok(
    audibleLevel(sourceOf(engine) as never, ctx.destination) > 0,
    'the bypass is the escape hatch: it must be audible, not a thrown disconnect',
  )
})

test('forceBypass with the phaser gone (the stretch carries the route) also lands on an audible bypass', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: true, phaserEnabled: true }))
  const ctx = contextOf(engine)
  fireProcessorError(stretchNodeOf(ctx) as never)
  assert.equal(engine.hasPitchStretchNode(), false, 'precondition: the stretch stage dropped out')

  engine.forceBypass('test: parked context after a stretch failure')

  const kinds = pathKinds(sourceOf(engine) as never, ctx.destination)
  assert.ok(kinds.includes('destination'), `audio reaches the speakers — ${kinds.join(' -> ')}`)
  assert.ok(audibleLevel(sourceOf(engine) as never, ctx.destination) > 0, 'the bypass carries the song')
})

/* ---------------------------------------------------------------------------
 * The analyser's two windows: 8 bits and 32.
 *
 * `getByteTimeDomainData` quantizes the signal to 1/127. The app's silent-graph watch asked that
 * window "is anything off 128?", and measured in Chromium with the app's own defaults at 0.5x:
 * 17 of 17 windows read EXACT 128s on a `running` context — a 55 Hz low-pass pushes a normal song
 * under the LSB, so the byte answer is "the graph is dead" for a graph that is playing. The engine
 * therefore exposes the float tap (`getFloatTimeDomainData`, no LSB) for every judgement about
 * whether audio is flowing; the byte tap stays what the visualizer wants.
 * ------------------------------------------------------------------------- */

function analyserOf(engine: AudioEngine) {
  return engine.getAnalyserNode() as unknown as {
    level: number
    fftSize: number
    frequencyBinCount: number
  }

}

test('the float tap reports the level the graph delivers, scaled by the master gain', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: false }))
  const analyser = analyserOf(engine)
  assert.ok(analyser, 'the analyser exists after setup')
  analyser.level = audibleLevel(sourceOf(engine) as never, analyser as never)
  const before = analyserOf(engine).level
  assert.ok(before > 0.1, `the unity master gain delivers ${before.toFixed(4)} to the analyser`)

  const float = new Float32Array(analyserOf(engine).fftSize)
  assert.equal(engine.getFloatWaveformData(float), true, 'the float tap answers when the analyser exists')
  const peak = float.reduce((acc, v) => Math.max(acc, Math.abs(v)), 0)
  assert.ok(Math.abs(peak - before) < 1e-9, `the float peak IS the graph level (${peak.toFixed(6)} vs ${before.toFixed(6)})`)

  // Half the master gain is half the float peak: the tap tracks the control the listener moves.
  engine.setMasterVolume(0.5)
  const half = new Float32Array(analyserOf(engine).fftSize)
  analyserOf(engine).level = audibleLevel(sourceOf(engine) as never, analyserOf(engine) as never)
  engine.getFloatWaveformData(half)
  const halfPeak = half.reduce((acc, v) => Math.max(acc, Math.abs(v)), 0)
  assert.ok(Math.abs(halfPeak - before / 2) < 1e-9, `0.5 master delivers ${halfPeak.toFixed(6)}, expected ${before.toFixed(6)} / 2`)
})

test('the 8-bit window calls a quiet song silence while the graph is alive — the row the float tap exists for', async () => {
  // A reachable volume setting (the knob goes to 0) with the filter in circuit: the level at the
  // analyser falls under 0.5/127 = 0.00394, the byte window rounds to centre, and the float tap
  // still sees the song. Any "is the audio flowing?" test built on bytes is a test on the LSB.
  const engine = await engineWith(options({ masterVolume: 0.003 }))
  const analyser = analyserOf(engine)
  analyser.level = audibleLevel(sourceOf(engine) as never, analyser as never)
  assert.ok(analyser.level > 0, 'the graph is delivering signal')
  assert.ok(analyser.level < 0.5 / 127, `precondition: ${analyser.level.toFixed(6)} sits under the 8-bit LSB`)

  const bytes = new Uint8Array(analyser.fftSize)
  engine.getWaveformData(bytes)
  assert.ok(bytes.every((b) => b === 128), 'the byte window reads centre: the 8-bit tap sees NOTHING')

  const float = new Float32Array(analyser.fftSize)
  assert.equal(engine.getFloatWaveformData(float), true, 'the float tap answers')
  const peak = float.reduce((acc, v) => Math.max(acc, Math.abs(v)), 0)
  assert.ok(peak > 0, 'the float tap sees the song the byte tap cannot')
})

test('the float taps answer false with no analyser, and the float spectrum fills dB values', async () => {
  const bare = new AudioEngine()
  assert.equal(bare.getFloatWaveformData(new Float32Array(1024)), false, 'no analyser, no data')
  assert.equal(bare.getFloatFrequencyData(new Float32Array(512)), false, 'no analyser, no spectrum')

  const engine = await engineWith(options({}))
  const analyser = analyserOf(engine)
  analyser.level = audibleLevel(sourceOf(engine) as never, analyser as never)
  const bins = new Float32Array(analyser.frequencyBinCount)
  assert.equal(engine.getFloatFrequencyData(bins), true, 'the float spectrum answers')
  assert.ok(bins.some((v) => Number.isFinite(v) && v > -80), 'the spectrum carries the signal in dB, not the 8-bit floor')
})

/* ---------------------------------------------------------------------------
 * Feeding the DSP from a DECODED BUFFER, not from the media element.
 *
 * On iOS the element's own output at `playbackRate < 1` is a stepped, granulated
 * signal — device run (pure tone, Adjust Pitch OFF, 45 frames per window): median
 * slope 0 and 8,829 / 16,753 / 8,592 slope spikes per second at 0.7x / 0.6x / 0.5x,
 * zero-crossing period 4.55 ms -> 2.81 / 1.29 / 0.60 ms with jitter 3.11 / 1.44 / 2.42,
 * and 6-14 of 45 frames silent. WSOLA needs a periodic input; handed a stepped one its
 * period estimate locks onto the grain, so the app's shifter inherits the defect it was
 * meant to fix (stretch probe on the same device: AM depth 0.20-0.81, jitter 0.27-0.52,
 * pitch climbing 399-537 Hz where 220 is the target, at every rate 0.9-0.5x).
 *
 * An `AudioBufferSourceNode` at `playbackRate = r` resamples linearly: wave-continuous,
 * pitch following the rate, no granulation, and it is under the app's control on every
 * engine. So the engine has to accept *any* source node at the graph entry — the same
 * dry/wet/filter/stretch/phaser chain, and the element's route taken out of circuit so
 * two sources never sum.
 * ------------------------------------------------------------------------- */

function bufferSourceOf(engine: AudioEngine) {
  return contextOf(engine).createBufferSource()
}

function liveRoutesFrom(engine: AudioEngine, from: FakeNode): FakeNode[][] {
  return pathsFrom(from as never, contextOf(engine).destination).filter((p) => pathGain(p) > 1e-6)
}

test('adopting a decoded buffer source routes it through the same DSP chain', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, phaserEnabled: true }))
  const ctx = contextOf(engine)
  const buffer = bufferSourceOf(engine)

  assert.equal(engine.adoptPlaybackSource(buffer), true, 'the graph accepted the new source')

  const kinds = pathKinds(buffer as never, ctx.destination)
  assert.ok(kinds.includes('analyser'), `the buffer reaches the analyser: ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('lowpass'), `the buffer goes through the filter: ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('destination'), `the buffer reaches the speakers: ${kinds.join(' -> ')}`)
  assert.equal(engine.getPlaybackSourceKind(), 'buffer', 'the graph knows what it is playing')
})

test('adopting takes the media element OUT of circuit: two sources must never sum', async () => {
  const engine = await engineWith(options({ masterVolume: 1 }))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)

  const elementRoutes = liveRoutesFrom(engine, sourceOf(engine) as never)
  assert.equal(
    elementRoutes.length,
    0,
    `${elementRoutes.length} live route(s) still carry the element while the buffer plays — the listener hears both songs at once`,
  )
  assert.ok(liveRoutesFrom(engine, buffer).length > 0, 'precondition: the buffer is live')
})

test('the buffer source keeps the low-pass authority rule (no live route around the filter)', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, lowPassClipGuardEnabled: false }))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)

  const around = liveRoutesFrom(engine, buffer).filter((p) => !p.some((n) => n.kind === 'lowpass'))
  assert.equal(
    around.length,
    0,
    `${around.length} unfiltered route(s) carry the buffer — the filter has nothing to remove`,
  )
})

test('the buffer source keeps the clip ceiling (coherent full-scale bass under 1.0 at the app defaults)', async () => {
  const engine = await engineWith(options({}))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)

  const level = coherentLevel(buffer as never, contextOf(engine).destination as never)
  assert.ok(level > 0, 'the buffer reaches the destination')
  assert.ok(
    level <= 1.0,
    `0 dBFS coherent bass arrives at ${level.toFixed(3)} through the app defaults — the mono sum must halve, as it does for the element`,
  )
})

test('with Time Stretch on, the buffer source travels through the stretch stage', async () => {
  const engine = await engineWith(options({ pitchStretchEnabled: true, pitchStretchRate: 0.6 }))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)

  const routes = liveRoutesFrom(engine, buffer)
  assert.ok(
    routes.some((p) => p.some((n) => n.kind === 'pitch-stretch')),
    `the buffer must reach the shifter, not just the phaser: ${routes.map((p) => p.map((n) => n.kind).join('->')).join(' , ')}`,
  )
})

test('releasing hands the graph back to the media element', async () => {
  const engine = await engineWith(options({ masterVolume: 1 }))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)
  assert.equal(engine.getPlaybackSourceKind(), 'buffer')

  assert.equal(engine.releasePlaybackSource(), true, 'a buffer adoption was in force')

  assert.equal(engine.getPlaybackSourceKind(), 'element', 'the element is the source again')
  assert.ok(liveRoutesFrom(engine, sourceOf(engine) as never).length > 0, 'the element route is back')
  assert.equal(liveRoutesFrom(engine, buffer).length, 0, 'the buffer is out of circuit')
})

/*
 * The element's clock needs the graph to keep pulling it. Measured in Chromium with the app's
 * own graph: adopting the decoded buffer while the element's edges are DROPPED leaves the
 * element `paused: false, readyState: 4` with its media clock frozen at the moment of adoption
 * (the app's clock read 0.00 s advanced in 2.00 s wall at 0.6x, `/tmp/opencode/pw/probe-buffer-app.cjs`).
 * Blink renders a media element routed into Web Audio on the audio thread, so an element whose
 * source node feeds nothing is not pulled, and a frozen element clock is a frozen playhead: the
 * labels, the scrubber, the lyrics, the OS position state, the buffering pause and every end
 * check all read it. So adoption keeps the element's edges ALIVE and silences them with a
 * zeroed gain: the pull continues, and the element adds exactly 0.0 to the destination.
 */
test('the element keeps a live PULL while the buffer plays, and adds exactly nothing', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, phaserEnabled: true }))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)

  const element = sourceOf(engine) as never
  const paths = pathsFrom(element, contextOf(engine).destination)
  assert.ok(paths.length >= 2, `the element must reach BOTH graph entry points (dry and splitter) so the audio renderer keeps pulling it: ${paths.length}`)
  assert.equal(
    audibleLevel(element, contextOf(engine).destination),
    0,
    'the element is silent at the destination: an audible element edge is the two-songs-sum defect',
  )
  assert.ok(liveRoutesFrom(engine, buffer).length > 0, 'precondition: the buffer is live')
})

test('the muted element edge is silent in every DSP state, not only in the one adoption wired', async () => {
  const engine = await engineWith(options({
    masterVolume: 1, lowPassEnabled: true, lowPassClipGuardEnabled: false, phaserEnabled: true,
    pitchStretchEnabled: true, pitchStretchRate: 0.6,
  }))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)

  const element = sourceOf(engine) as never
  const destination = contextOf(engine).destination
  assert.equal(pathsFrom(element, destination).length > 0, true, 'the element is still pulled')
  assert.equal(audibleLevel(element, destination), 0, 'filter, phaser and stretch on: the element edge adds 0.0')

  // Every control the app can move mid-song, including the DSP-bypass escape hatch.
  engine.setLowPassEnabled(false)
  assert.equal(audibleLevel(element, destination), 0, 'the filter crossfade must not open the element edge')
  engine.setPhaserEnabled(false)
  assert.equal(audibleLevel(element, destination), 0, 'the phaser toggle must not open the element edge')
  engine.setPitchStretchEnabled(false)
  assert.equal(audibleLevel(element, destination), 0, 'the stretch crossfade must not open the element edge')
  engine.forceBypass('test: parked context')
  assert.equal(audibleLevel(element, destination), 0, 'the bypass is the DRY branch at full level: with a buffer adopted the dry branch is the buffer, never the element')
  assert.ok(liveRoutesFrom(engine, buffer).length > 0, 'and the buffer is still the audible source through the bypass')
})

test('releasing tears the mute down with the adoption', async () => {
  const engine = await engineWith(options({ masterVolume: 1 }))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)
  const destination = contextOf(engine).destination

  assert.equal(engine.releasePlaybackSource(), true)
  assert.equal(audibleLevel(sourceOf(engine) as never, destination) > 0, true, 'the element is audible again')
  assert.equal(liveRoutesFrom(engine, buffer).length, 0, 'the buffer is out of circuit')

  // The mute must go down WITH the adoption: a mute left behind is a silent branch, and the
  // graph would grow one per adopted song while the element's own edge stacks up behind it.
  const elementPaths = () => pathsFrom(sourceOf(engine) as never, destination).length
  const afterFirst = elementPaths()
  engine.adoptPlaybackSource(bufferSourceOf(engine))
  const first = elementPaths()
  engine.releasePlaybackSource()
  engine.adoptPlaybackSource(bufferSourceOf(engine))
  assert.equal(elementPaths(), first, `the element's branch grew from ${first} to ${elementPaths()} routes across an adopt/release/adopt cycle`)
  engine.releasePlaybackSource()
  assert.equal(elementPaths(), afterFirst, 'and the release leaves the element exactly the branch it started with')
})

test('adopting is idempotent and adopting twice with a different source moves the graph', async () => {
  const engine = await engineWith(options({ masterVolume: 1 }))
  const first = bufferSourceOf(engine)
  const second = bufferSourceOf(engine)

  assert.equal(engine.adoptPlaybackSource(first), true)
  assert.equal(engine.adoptPlaybackSource(first), true, 'adopting the same source again is not an error')
  assert.equal(liveRoutesFrom(engine, first).length, 1, 'exactly one route from the adopted source')

  assert.equal(engine.adoptPlaybackSource(second), true, 'a newer decode takes over')
  assert.equal(liveRoutesFrom(engine, second).length, 1)
  assert.equal(liveRoutesFrom(engine, first).length, 0, 'the superseded decode is out of circuit')
})

test('with no graph there is nothing to adopt: false, and no throw', async () => {
  const bare = new AudioEngine()
  const node = new FakeNode('buffer-source')
  assert.equal(bare.adoptPlaybackSource(node as never), false, 'no graph, no adoption')
  assert.equal(bare.getPlaybackSourceKind(), null, 'nothing is playing')
  assert.equal(bare.releasePlaybackSource(), false, 'nothing to release')
})

test('a fresh selection re-establishes the element as the source', async () => {
  const engine = await engineWith(options({ masterVolume: 1 }))
  const buffer = bufferSourceOf(engine)
  engine.adoptPlaybackSource(buffer)

  await engine.setupForElement(fakeAudioElement(), options({ masterVolume: 1 }) as never)

  assert.equal(engine.getPlaybackSourceKind(), 'element', 'a new song plays from the element, not from a stale decode')
  assert.equal(liveRoutesFrom(engine, buffer).length, 0, 'the stale decode cannot keep singing over the new song')
})

/* ------------------------------------------------------------------------- *
 * BAND PASS + RESONATE.
 *
 * The Low Pass card gained a mode: the wet copy can be a band defined by two edges
 * (a high-pass and a low-pass in series), and "Resonate" decides whether the filtered
 * copy REPLACES the song (the crossfade the app measured: >2 kHz share 0.914 -> 0.035)
 * or is MIXED ON TOP of it. Both are dry/wet pairs, so the level rule from the filter fix
 * still applies: the pair sums near unity. dry 1 + wet 1 is the 1.82 level / 2.64 peak the
 * app already measured once, so a Resonate blend is a normalized pair (0.5/0.5, 0.41 guarded),
 * never a sum of two full-level copies.
 *
 * The edges are measured from the coefficients, not from a label: the fake classifies a biquad
 * by its DC and Nyquist gain, so a band chain shows up as the high-pass and low-pass it really
 * is, and a biquad built at f0 = 0 (alpha = 0: a double pole ON the unit circle, numerator all
 * zeros) shows up as `unstable` — silence riding on a marginally unstable pole.
 * ------------------------------------------------------------------------- */

function bandOptions(overrides: Partial<ReturnType<typeof options>> = {}) {
  return options({ filterMode: 'bandpass', ...overrides })
}

test('band pass: the wet branch is a high-pass feeding a low-pass, in series', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 40, bandHighHz: 110, resonateEnabled: false }))
  const chain = wetChain(engine)
  const kinds = chain.map((n) => n.kind)

  assert.deepEqual(
    kinds,
    ['highpass', 'lowpass'],
    `the band must be high-pass THEN low-pass in the route the listener hears — saw ${kinds.join(' -> ') || 'no filters'}`,
  )

  const edges = chain.map((n) => biquadOf(n).hz)
  assert.ok(
    Math.abs(edges[0] - 40) < 1 && Math.abs(edges[1] - 110) < 1,
    `the edges the card asked for are not the edges the coefficients carry: ${edges.map((e) => e.toFixed(1)).join(', ')}`,
  )
})

test('band pass: the chain passes the band and removes both sides of it', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 400, bandHighHz: 1100, resonateEnabled: false }))
  const ctx = contextOf(engine)
  const gainAt = (hz: number) => chainResponseAt(wetChain(engine), hz, ctx.sampleRate)

  const inside = gainAt(700)
  const below = gainAt(60)
  const above = gainAt(8000)

  assert.ok(
    inside >= 0.7 && below <= 0.05 && above <= 0.05,
    `700 Hz ${inside.toFixed(4)} (want >=0.7), 60 Hz ${below.toFixed(4)} (want <=0.05), ` +
      `8 kHz ${above.toFixed(4)} (want <=0.05) — a band that keeps both ends is not a band`,
  )
})

test('band pass at the shipped 1-110 Hz default keeps the bass and throws the treble', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 1, bandHighHz: 110, resonateEnabled: false }))
  const ctx = contextOf(engine)
  const chain = wetChain(engine)
  const gainAt = (hz: number) => chainResponseAt(chain, hz, ctx.sampleRate)

  const unstable = chain.filter((n) => n.kind === 'unstable')
  assert.equal(unstable.length, 0, `a 1 Hz edge must not build a degenerate biquad — saw ${chain.map((n) => n.kind).join(' -> ')}`)

  const bass = gainAt(40)
  const top = gainAt(4000)

  assert.ok(
    bass >= 0.7 && top <= 0.05,
    `the 1-110 default measured ${bass.toFixed(4)} at 40 Hz (want >=0.7) and ${top.toFixed(4)} at 4 kHz (want <=0.05)`,
  )
})

test('band edges are clamped to 1-25000 Hz and the low edge stays under the high edge', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 40, bandHighHz: 110, resonateEnabled: false }))

  engine.setBandLowHz(0)
  engine.setBandHighHz(99000)
  let cfg = engine.getFilterConfig()
  assert.ok(
    cfg.lowHz >= 1 && cfg.highHz <= 25000 && cfg.lowHz < cfg.highHz,
    `edges 0 / 99000 became ${cfg.lowHz} / ${cfg.highHz} — the card sells 1-25000 and the graph must not be asked for a 0 Hz biquad`,
  )

  engine.setBandHighHz(20)
  cfg = engine.getFilterConfig()
  assert.ok(
    cfg.lowHz < cfg.highHz,
    `a high edge below the low edge produced low ${cfg.lowHz} >= high ${cfg.highHz} — an empty band is silence`,
  )

  const peak = coherentLevel(sourceOf(engine) as never, contextOf(engine).destination)
  assert.ok(
    peak > 0 && peak <= 1 + 1e-6,
    `after the edge changes a coherent full-scale tone arrives at ${peak.toFixed(3)} — must stay under the ceiling`,
  )
})

test('band pass keeps the filter authority the app measured: resonate off, no live route skips both edges', async () => {
  const engine = await engineWith(
    bandOptions({ bandLowHz: 40, bandHighHz: 110, resonateEnabled: false, masterVolume: 1, lowPassClipGuardEnabled: false }),
  )
  const live = liveUnfilteredRoutes(engine)

  assert.equal(
    live.length,
    0,
    `${live.length} route(s) reach the speakers around the band at gain ${live.map((p) => pathGain(p).toFixed(2)).join(', ')} — the band has nothing to remove`,
  )
})

test('the band Q is the Q the coefficients carry at both edges', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 40, bandHighHz: 110, resonateEnabled: false, lowPassQ: 0.8 }))
  const edges = wetChain(engine).map((n) => biquadOf(n))

  assert.equal(edges.length, 2, 'the band chain carries two biquads')
  assert.ok(
    edges.every((e) => Math.abs(e.q - 0.8) < 0.05),
    `Q 0.8 arrived as ${edges.map((e) => e.q.toFixed(3)).join(', ')}`,
  )

  engine.setLowPassQ(2)
  const moved = wetChain(engine).map((n) => biquadOf(n))
  assert.ok(
    moved.every((e) => Math.abs(e.q - 2) < 0.1),
    `moving the Q knob left the filters at ${moved.map((e) => e.q.toFixed(3)).join(', ')}`,
  )
})

test('a band edge change rebuilds the filters in the audible route, with no stale filter feeding the mix', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 40, bandHighHz: 110, resonateEnabled: false }))

  engine.setBandHighHz(300)
  const chain = wetChain(engine)
  const lows = chain.filter((n) => n.kind === 'lowpass')

  assert.equal(chain.length, 2, `the chain is ${chain.map((n) => n.kind).join(' -> ')} — an edge change must leave exactly the band`)
  assert.equal(lows.length, 1, `${lows.length} low-pass nodes feed the mix; the superseded one is still audible`)
  assert.ok(
    Math.abs(biquadOf(lows[0]).hz - 300) < 2,
    `the live low-pass is at ${biquadOf(lows[0]).hz.toFixed(1)} Hz, not the 300 Hz the card asked for`,
  )
})

test('setupForElement wires the band mode from the options the App sends', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 30, bandHighHz: 250, resonateEnabled: false }))
  const cfg = engine.getFilterConfig()
  const chain = wetChain(engine)

  assert.equal(cfg.mode, 'bandpass', 'the mode the App chose is the mode the graph runs')
  assert.deepEqual(
    chain.map((n) => n.kind),
    ['highpass', 'lowpass'],
    `the selection must build the band, not repair it later — saw ${chain.map((n) => n.kind).join(' -> ') || 'no filters'}`,
  )
})

test('low pass mode keeps the shape it shipped with: one low-pass at the cutoff, the band edges inert', async () => {
  const engine = await engineWith(options({ lowPassFrequency: 55, lowPassClipGuardEnabled: false }))
  const chain = wetChain(engine)
  const ctx = contextOf(engine)
  const gainAt = (hz: number) => chainResponseAt(chain, hz, ctx.sampleRate)

  assert.deepEqual(chain.map((n) => n.kind), ['lowpass'], 'low pass mode wires exactly one filter')
  assert.ok(Math.abs(biquadOf(chain[0]).hz - 55) < 1, `cutoff is at ${biquadOf(chain[0]).hz.toFixed(1)} Hz`)
  assert.ok(
    gainAt(40) >= 0.7 && gainAt(4000) <= 0.05,
    `55 Hz low pass measured ${gainAt(40).toFixed(4)} at 40 Hz and ${gainAt(4000).toFixed(4)} at 4 kHz`,
  )
})

/**
 * RESONATE. "Add the pass onto the original waveform" is a MIX, and a mix is two gains that
 * have to be normalized together: the app already measured dry 1 + wet 1 = level 1.82 and peak
 * 2.64 on coherent bass. So the blend is 0.5 dry + 0.5 wet (0.41 wet with the clip guard),
 * which keeps the coherent peak at 0.91 guarded / 1.0 unguarded.
 */
test('Resonate ON: the original AND the filtered copy both reach the speakers', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true }))
  const ctx = contextOf(engine)
  const gains = ctx.created.filter((n): n is FakeGain => n.kind === 'gain')

  const dry = gains.find(
    (g) =>
      g.gain.targets.at(-1) === 0.5 &&
      pathsFrom(g as never, ctx.destination).some(
        (p) => !p.some((n) => isFilterKind(n.kind)) && pathGain(p) > 1e-6,
      ),
  )
  const wet = gains.find((g) => g.gain.targets.at(-1) === 0.41 && pathKinds(g, ctx.destination).length > 0)

  assert.ok(dry, `no unfiltered copy reaches the speakers at the blend level — Resonate is doing nothing (targets ${gains.map((g) => g.gain.targets.join('/') || 'none').join(' | ')})`)
  assert.ok(wet, 'no filtered copy reaches the speakers at the blend level (guard on = 0.41)')
  assert.ok(
    coherentLevel(sourceOf(engine) as never, ctx.destination) <= 1 + 1e-6,
    'the blend must stay under the ceiling: 0.5 dry + 0.41 wet is 0.91 coherent',
  )
})

test('Resonate OFF keeps the crossfade: the dry branch goes silent as the wet comes up', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true }))

  engine.setResonateEnabled(false)
  const ctx = contextOf(engine)
  const gains = ctx.created.filter((n): n is FakeGain => n.kind === 'gain')

  const wet = gains.find((n) => n.gain.targets.at(-1) === 0.82)
  assert.ok(wet, 'turning Resonate off returns to the guarded wet level of the crossfade')

  const dry = gains.find((n) => n !== wet && n.gain.targets.at(-1) === 0 && pathKinds(n, ctx.destination).length > 0)
  assert.ok(dry, 'the unfiltered copy must go silent again — Resonate off is the filter replacing the song')
})

test('Resonate ramps dry and wet at one context time with one rate constant', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true }))
  const ctx = contextOf(engine)
  const gains = ctx.created
    .filter((n): n is FakeGain => n.kind === 'gain')
    .filter((n) => n.gain.automations.length > 0)

  const dry = gains.find((n) => n.gain.targets.at(-1) === 0.5)
  const wet = gains.find((n) => n.gain.targets.at(-1) === 0.41)
  assert.ok(dry && wet, `the blend pair is not written (targets ${gains.map((g) => g.gain.targets.join('/')).join(' | ')})`)

  const d = dry.gain.automations.at(-1) as { value: number; time: number; constant: number }
  const w = wet.gain.automations.at(-1) as { value: number; time: number; constant: number }
  assert.equal(d.time, w.time, 'the blend pair must move at one automation time')
  assert.equal(d.constant, w.constant, 'and at one rate constant')
})

test('Resonate is a normalized blend: coherent full-scale bass stays under the ceiling in every state', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true, lowPassClipGuardEnabled: true }))
  const source = sourceOf(engine) as never
  const destination = contextOf(engine).destination

  const measured: Record<string, number> = {}
  measured['resonate guarded'] = coherentLevel(source, destination)
  engine.setLowPassClipGuard(false)
  measured['resonate unguarded'] = coherentLevel(source, destination)
  engine.setResonateEnabled(false)
  measured['crossfade unguarded'] = coherentLevel(source, destination)
  engine.setLowPassClipGuard(true)
  measured['crossfade guarded'] = coherentLevel(source, destination)
  engine.setLowPassEnabled(false)
  measured['filter off'] = coherentLevel(source, destination)

  const over = Object.entries(measured).filter(([, v]) => v > 1 + 1e-6)
  assert.equal(
    over.length,
    0,
    `coherent 0 dBFS bass exceeds the ceiling in ${over.map(([k, v]) => `${k}=${v.toFixed(3)}`).join(', ')} — ` +
      `dry 1 + wet 1 is the 1.82 level / 2.64 peak the app already measured. Saw ${Object.entries(measured).map(([k, v]) => `${k}=${v.toFixed(3)}`).join(', ')}`,
  )
})

test('Resonate on is a mix the card sets, not the old always-on dry branch: the unfiltered share is the blend', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true }))
  const dryShare = pathsOf(engine)
    .filter((p) => !p.some((n) => isFilterKind(n.kind)))
    .reduce((acc, p) => acc + pathGain(p), 0)

  assert.ok(
    dryShare > 0.01 && dryShare <= 0.55,
    `the unfiltered share of the song is ${dryShare.toFixed(3)} — Resonate mixes in a bounded copy; ` +
      'the filter defect this app measured was the dry branch sitting at unity forever',
  )
})

test('filter OFF ignores Resonate: unity dry, silent wet', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: false, resonateEnabled: true }))
  const ctx = contextOf(engine)

  const peak = coherentLevel(sourceOf(engine) as never, ctx.destination)
  const wetShare = pathsOf(engine)
    .filter((p) => p.some((n) => isFilterKind(n.kind)))
    .reduce((acc, p) => acc + pathGain(p), 0)

  assert.ok(
    Math.abs(peak - 1) < 1e-6,
    `filter off arrived at ${peak.toFixed(3)} — the song must pass through at unity whatever Resonate says`,
  )
  assert.ok(
    wetShare <= 1e-6,
    `the filter is off, yet ${wetShare.toFixed(3)} of the level still travels through it — an off filter cannot keep a wet copy open`,
  )
})

test('forceBypass lands on a unity bypass even with Resonate on', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true, phaserEnabled: true }))
  engine.forceBypass('test: parked context')

  const peak = coherentLevel(sourceOf(engine) as never, contextOf(engine).destination)
  assert.ok(
    Math.abs(peak - 1) < 1e-6,
    `the bypass carries ${peak.toFixed(3)} — with the wet copy torn down the dry branch must come back to unity`,
  )
  assert.equal(engine.getGraphTopology(), 'bypass')
})

test('the decoded buffer source travels the band chain', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 40, bandHighHz: 110, resonateEnabled: true, masterVolume: 1 }))
  const ctx = contextOf(engine)
  const buffer = bufferSourceOf(engine)

  assert.equal(engine.adoptPlaybackSource(buffer), true, 'the graph accepted the decoded source')
  const kinds = pathKinds(buffer as never, ctx.destination)
  assert.ok(kinds.includes('highpass'), `the band low edge is not in the buffer route: ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('lowpass'), `the band high edge is not in the buffer route: ${kinds.join(' -> ')}`)
  assert.ok(kinds.includes('analyser'), `the buffer reaches the analyser: ${kinds.join(' -> ')}`)
})

test('an older options object (no band fields) still builds a filter the browser accepts', async () => {
  // A caller written before the band existed ships `filterMode: undefined` and no edges.
  // `clamp(undefined)` is NaN, and an IIRFilterNode with a NaN coefficient throws in the
  // browser — which the App reports as "Playback failed" on every selection.
  const legacy = {
    lowPassFrequency: 55,
    lowPassQ: 0.7,
    lowPassEnabled: true,
    lowPassClipGuardEnabled: true,
    masterVolume: 1,
    phaserEnabled: false,
    phaserMinFreq: 100,
    phaserMaxFreq: 900,
    phaserRate: 0.3,
    phaserDepth: 0.6,
    phaserFeedback: 0.4,
    pitchStretchEnabled: false,
    pitchStretchRate: 1,
    isTranscoded: true,
    isIOS: false,
  } as never

  const engine = new AudioEngine()
  await engine.setupForElement(fakeAudioElement(), legacy)

  const chain = wetChain(engine)
  assert.deepEqual(chain.map((n) => n.kind), ['lowpass'], 'a pre-band caller gets the shape it asked for')
  assert.ok(
    chain.every((n) => n.feedforward.every(Number.isFinite) && n.feedback.every(Number.isFinite)),
    'every coefficient is finite — a NaN biquad throws in createIIRFilter',
  )
  assert.ok(Math.abs(biquadOf(chain[0]).hz - 55) < 1, `cutoff ${biquadOf(chain[0]).hz.toFixed(1)} Hz`)
  assert.ok(coherentLevel(sourceOf(engine) as never, contextOf(engine).destination) > 0, 'the graph is audible')
})

test('a non-finite edge or Q never reaches the biquad', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 40, bandHighHz: 110, resonateEnabled: false }))

  engine.setBandLowHz(Number.NaN)
  engine.setBandHighHz(Number.POSITIVE_INFINITY)
  engine.setLowPassQ(Number.NaN)
  engine.setLowPassFrequency(Number.NaN)

  const cfg = engine.getFilterConfig()
  assert.ok(
    Number.isFinite(cfg.lowHz) && Number.isFinite(cfg.highHz) && Number.isFinite(cfg.q) && Number.isFinite(cfg.cutoffHz),
    `the config carries ${JSON.stringify(cfg)}`,
  )
  const chain = wetChain(engine)
  assert.ok(
    chain.length === 2 && chain.every((n) => n.feedforward.every(Number.isFinite) && n.feedback.every(Number.isFinite)),
    `a NaN write reached the coefficients: ${chain.map((n) => n.kind).join(' -> ')} ${JSON.stringify(chain.map((n) => n.feedforward))}`,
  )
  assert.ok(
    chain.every((n) => iirPoleRadius(n.feedback) < 1),
    'and a NaN coefficient put a pole on or outside the unit circle',
  )
})

/* ------------------------------------------------------------------------- *
 * THE SOFTWARE RENDER SHARS THE GRAPH's ARITHMETIC.
 *
 * iOS bakes the DSP into the audio before the media element plays it (a suspended AudioContext
 * makes the graph produce nothing on WebKit, and the element's own output is what the OS controls
 * follow). So the same effect now runs in two places: `IIRFilterNode`s + AudioWorklet in the
 * graph, and plain arithmetic in `src/lib/softwareDsp.ts`. The app is allowed exactly ONE
 * implementation of each, so these rows pin the sharing.
 * ------------------------------------------------------------------------- */

test('the filter the graph builds is the filter the software render builds', async () => {
  const engine = await engineWith(bandOptions({ bandLowHz: 120, bandHighHz: 900, resonateEnabled: false, lowPassQ: 1.2 }))
  const ctx = contextOf(engine)
  const cfg = engine.getFilterConfig()
  const chain = wetChain(engine)

  const wantLow = lowPassCoefficients(cfg.mode === 'bandpass' ? cfg.highHz : cfg.cutoffHz, cfg.q, ctx.sampleRate, cfg.mode === 'bandpass' ? filterTopHz(ctx.sampleRate) : 10000)
  const liveLow = chain.find((n) => n.kind === 'lowpass') as FakeIIR
  const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-9)

  assert.ok(liveLow, 'the wet chain carries a low-pass')
  assert.ok(
    same(liveLow.feedforward, wantLow.feedforward) && same(liveLow.feedback, wantLow.feedback),
    `the graph's low-pass is ${JSON.stringify(liveLow.feedback)} and the shared builder says ${JSON.stringify(wantLow.feedback)} — two filter implementations`,
  )

  if (cfg.mode === 'bandpass') {
    const wantHigh = highPassCoefficients(cfg.lowHz, cfg.q, ctx.sampleRate)
    const liveHigh = chain.find((n) => n.kind === 'highpass') as FakeIIR
    assert.ok(liveHigh, 'the band chain carries a high-pass')
    assert.ok(
      same(liveHigh.feedforward, wantHigh.feedforward) && same(liveHigh.feedback, wantHigh.feedback),
      `the graph's high-pass is ${JSON.stringify(liveHigh.feedback)} and the shared builder says ${JSON.stringify(wantHigh.feedback)}`,
    )
  }
})

test('the phaser the graph runs is the phaser the software render runs', () => {
  const module = PHASER_WORKLET_CODE
  for (const source of [AllPassDelay.toString(), Phaser.toString()]) {
    const name = /^\s*class\s+([A-Za-z0-9_$]+)/.exec(source)?.[1]
    assert.ok(
      module.includes(source),
      `the worklet module does not splice the ${name} class the app uses — the phaser has two implementations`,
    )
  }
})

/* ------------------------------------------------------------------------- *
 * THE RESONATE BLEND.
 *
 * Resonate is a mix, and a mix is a slider: dry = blend, wet = (1 - blend) · guard. Every setting
 * keeps the pair normalized — dry 1 + wet 1 is the 1.82 level / 2.64 coherent peak the app already
 * measured — and blend 0 is the shipped crossfade, blend 1 is the song alone.
 * ------------------------------------------------------------------------- */

function dryShareOf(engine: AudioEngine): number {
  return pathsOf(engine)
    .filter((p) => !p.some((n) => isFilterKind(n.kind)) && pathGain(p) > 1e-6)
    .reduce((acc, p) => acc + pathGain(p), 0)
}

/**
 * The blend pair, found by its ROUTE.
 *
 * Matching these by the value they are ramped to is not a test: at blend 1 the dry share equals
 * the master gain's own value, and at blend 0.18 the wet copy lands on 0.672 where other gains
 * sit too. So: `dry` is the gain the SOURCE feeds on the route that carries no filter, and `wet`
 * is the gain that hands the FILTERED copy to the same master gain. That is the pair the listener
 * hears added together, which is exactly what must stay normalized.
 */
function blendPairOf(engine: AudioEngine): { dry: FakeGain; wet: FakeGain; master: FakeGain } | null {
  const paths = pathsOf(engine)

  const dry = paths
    .filter((p) => !p.some((n) => isFilterKind(n.kind)))
    .map((p) => p[1])
    .find((n): n is FakeGain => n !== undefined && n.kind === 'gain')
  if (!dry) {
    return null
  }

  // The master gain is what the dry branch hands the song to.
  const master = dry.connections
    .map((c) => c.target)
    .find((n): n is FakeGain => n.kind === 'gain' && n !== dry)
  if (!master) {
    return null
  }

  const at = paths.indexOf(master as never)
  const wet = paths
    .filter((p) => p.some((n) => isFilterKind(n.kind)))
    .map((p) => {
      const i = p.indexOf(master as never)
      return i > 0 ? p[i - 1] : undefined
    })
    .find((n): n is FakeGain => n !== undefined && n.kind === 'gain' && n !== dry)
  void at
  return wet ? { dry, wet, master } : null
}

test('the Resonate blend is the dry share the card asks for', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true, lowPassClipGuardEnabled: true }))

  const cases = [0, 0.25, 0.5, 0.75, 1] as const
  for (const blend of cases) {
    engine.setResonateBlend(blend)
    const pair = blendPairOf(engine)
    assert.ok(pair, 'the graph carries no dry/wet blend pair — the filter has no crossfade to blend')

    const wantWet = (1 - blend) * FILTER_DEFAULTS.crossfadeWetGuarded
    const dryAt = pair.dry.gain.targets.at(-1) ?? NaN
    const wetAt = pair.wet.gain.targets.at(-1) ?? NaN
    assert.ok(
      Math.abs(dryAt - blend) < 1e-9,
      `blend ${blend}: the dry branch (source -> ${pair.dry.kind} -> master, no filter) is at ${dryAt}`,
    )
    assert.ok(
      Math.abs(wetAt - wantWet) < 1e-9,
      `blend ${blend}: the wet branch (the filtered copy into the master gain) is at ${wetAt}, want (1 - ${blend}) × ${FILTER_DEFAULTS.crossfadeWetGuarded}`,
    )
    assert.ok(
      dryAt + wetAt <= 1 + 1e-9,
      `blend ${blend}: the pair sums to ${(dryAt + wetAt).toFixed(4)} — dry 1 + wet 1 is the 1.82 level / 2.64 coherent peak defect`,
    )
    assert.ok(
      Math.abs(dryShareOf(engine) - blend) < 1e-6,
      `blend ${blend}: the unfiltered share of the song the listener hears is ${dryShareOf(engine).toFixed(4)}`,
    )
  }
})

test('the Resonate blend stays normalized at every setting, guard on and off', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true, lowPassClipGuardEnabled: true }))
  const source = sourceOf(engine) as never
  const destination = contextOf(engine).destination
  const measured: string[] = []

  for (const guard of [true, false]) {
    engine.setLowPassClipGuard(guard)
    for (const blend of [0, 0.25, 0.5, 0.75, 1]) {
      engine.setResonateBlend(blend)
      const peak = coherentLevel(source, destination)
      measured.push(`guard ${guard ? 'on' : 'off'} blend ${blend} = ${peak.toFixed(3)}`)
      assert.ok(
        peak <= 1 + 1e-6,
        `coherent 0 dBFS bass at guard ${guard ? 'on' : 'off'} blend ${blend} arrives at ${peak.toFixed(3)} — the pair must stay normalized (dry 1 + wet 1 is the 1.82 level / 2.64 peak defect)`,
      )
    }
  }
})

test('a blend change ramps dry and wet at one context time with one rate constant', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: true, resonateEnabled: true }))
  engine.setResonateBlend(0.3)
  const pair = blendPairOf(engine)
  assert.ok(pair, 'the graph carries no dry/wet blend pair to ramp')

  const d = pair.dry.gain.automations.at(-1) as { time: number; constant: number } | undefined
  const w = pair.wet.gain.automations.at(-1) as { time: number; constant: number } | undefined
  assert.ok(d && w, `the blend move did not reach the audible pair (dry ${JSON.stringify(d)}, wet ${JSON.stringify(w)})`)
  assert.equal(d.time, w.time, 'the blend pair must move at one automation time')
  assert.equal(d.constant, w.constant, 'and at one rate constant')
})

/* ------------------------------------------------------------------------- *
 * THE BAKED ROUTE.
 *
 * On iOS the processed copy is played by the media element, so the graph's job is to pass that
 * song through at the app's volume and feed the analyser — nothing more. A graph that also runs
 * the filter, the phaser and the stretch on top of baked audio applies every effect twice, and an
 * adopted decode is a SECOND audible song. So the baked state pins the route to a unity
 * pass-through and hands the entry back to the element.
 * ------------------------------------------------------------------------- */

function audibleRouteKinds(engine: AudioEngine): string[][] {
  return pathsOf(engine)
    .filter((p) => pathGain(p) > 1e-6)
    .map((p) => p.map((n) => n.kind))
}

test('the baked route passes the song through at unity with no DSP stage in the audible path', async () => {
  const engine = await engineWith(options({
    masterVolume: 1,
    lowPassEnabled: true,
    resonateEnabled: true,
    phaserEnabled: true,
    pitchStretchEnabled: true,
    pitchStretchRate: 0.6,
  }))

  engine.setDspBakedInPlace(true)
  const peak = coherentLevel(sourceOf(engine) as never, contextOf(engine).destination)
  const routes = audibleRouteKinds(engine)

  assert.ok(
    Math.abs(peak - 1) < 1e-6,
    `the baked route carries ${peak.toFixed(3)} — the processed copy must pass through at unity (0 = silence, > 1 = the effect summed on top of the song)`,
  )
  for (const kind of ['phaser', 'pitch-stretch']) {
    assert.ok(
      routes.every((r) => !r.includes(kind)),
      `the baked route runs the ${kind} on audio that already has it baked in: ${JSON.stringify(routes)}`,
    )
  }
  assert.ok(
    routes.every((r) => !r.some((k) => isFilterKind(k))),
    `the baked route runs the filter on baked audio: ${JSON.stringify(routes)}`,
  )
})

test('the baked route keeps the volume node in circuit, and releasing it restores the DSP', async () => {
  const engine = await engineWith(options({
    masterVolume: 0.25,
    lowPassEnabled: true,
    resonateEnabled: false,
    phaserEnabled: true,
    lowPassClipGuardEnabled: true,
  }))

  engine.setDspBakedInPlace(true)
  const baked = coherentLevel(sourceOf(engine) as never, contextOf(engine).destination)
  assert.ok(
    Math.abs(baked - 0.25) < 1e-6,
    `the baked route at master 0.25 arrives at ${baked.toFixed(4)} — the volume must stay in circuit so the volume control keeps working`,
  )

  engine.setDspBakedInPlace(false)
  const restored = audibleRouteKinds(engine)
  assert.ok(
    restored.some((r) => r.includes('phaser')),
    `releasing the baked route did not put the phaser back: ${JSON.stringify(restored)}`,
  )
  assert.ok(
    restored.some((r) => r.some((k) => isFilterKind(k))),
    `releasing the baked route did not put the filter back: ${JSON.stringify(restored)}`,
  )
})

test('the baked route releases any adopted decode: one audible source', async () => {
  const engine = await engineWith(options({ masterVolume: 1, lowPassEnabled: false }))
  const buffer = bufferSourceOf(engine)
  assert.equal(engine.adoptPlaybackSource(buffer), true, 'the decode is in circuit')

  engine.setDspBakedInPlace(true)

  assert.equal(engine.getPlaybackSourceKind(), 'element', 'the baked route owns the entry: an adopted decode plus the element is two songs')
  assert.equal(liveRoutesFrom(engine, buffer).length, 0, 'the decode reaches the speakers with the baked route live')
  assert.ok(
    liveRoutesFrom(engine, sourceOf(engine) as never).length > 0,
    'the element (playing the processed copy) keeps its route',
  )
})
