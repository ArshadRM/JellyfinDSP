import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  AllPassDelay,
  Phaser,
  PHASER_WORKLET_CODE,
  buildPhaserWorkletCode,
} from './phaserCore.ts'

/**
 * THE PHASER WORKLET MODULE — proof that the spliced classes are the ones the module constructs.
 *
 * `buildPhaserWorkletCode` splices `AllPassDelay.toString()` and `Phaser.toString()` into an
 * AudioWorklet module, so the module the audio thread compiles is built from strings the bundler
 * produced. Three ways that dies, and all three were measured:
 *
 * - the template hardcodes the source file's name while the bundle renamed the class, so the
 *   processor constructs a binding the module never declares (`ReferenceError` on the audio thread,
 *   `processorerror`, and a phaser that is silently off);
 * - the bundle turns `export class Foo {}` into `var Foo = class {}`, so `toString()` hands back a
 *   NAMELESS class expression, and a nameless class as a statement is a parse error
 *   (`SyntaxError: Unexpected token '{'` in Chromium — the module never loads, `createPhaserNode`
 *   returns null, and the phaser is gone from the production build while every Node test is green);
 * - the minifier drops the parens off the zero-argument stage construction (`new AllPassDelay()` →
 *   `new e`), and a reference probe that demands `new X(` misses it — the module then declares
 *   `AllPassDelay` while the body constructs `e`, the same silent `ReferenceError` as the first.
 *
 * So these rows RUN the emitted module against stub globals, on the named sources, on the
 * class-expression shape, on the paren-less minified shape, and on sources deliberately renamed
 * out of step with each other.
 */

type ProcessorCtor = new () => {
  process: (inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>) => boolean
}

/** Compile the module with stubbed worklet globals and hand back what it registered. */
function loadWorklet(code: string, sampleRate = 48000): { name: string; processor: ProcessorCtor } {
  let captured: { name: string; ctor: ProcessorCtor } | null = null
  const AudioWorkletProcessor = class {
    constructor() { /* the stub base the processor's `super()` calls */ }
  }
  const registerProcessor = (name: string, ctor: ProcessorCtor): void => {
    captured = { name, ctor }
  }
  // The module body runs exactly as an audio thread runs it: `AudioWorkletProcessor`,
  // `registerProcessor` and `sampleRate` are the only globals it is allowed to see.
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', code)(
    AudioWorkletProcessor,
    registerProcessor,
    sampleRate,
  )
  assert.ok(captured, 'the module compiled without registering a processor')
  return { name: captured.name, processor: captured.ctor }
}

/** One 128-sample block of an impulse through the registered processor. */
function processImpulse(ctor: ProcessorCtor): Float32Array {
  const processor = new ctor()
  const inL = new Float32Array(128)
  inL[0] = 1
  const outL = new Float32Array(128)
  const parameters: Record<string, Float32Array> = {
    minFreq: new Float32Array(1).fill(440),
    maxFreq: new Float32Array(1).fill(1600),
    rate: new Float32Array(1).fill(0.5),
    depth: new Float32Array(1).fill(1),
    feedback: new Float32Array(1).fill(0.7),
    enabled: new Float32Array(1).fill(1),
  }
  const keepGoing = processor.process([[inL, inL]], [[outL, new Float32Array(128)]], parameters)
  assert.ok(keepGoing, 'a worklet processor that returns false ends the audio graph')
  return outL
}

const energy = (buffer: Float32Array): number => {
  let sum = 0
  for (let i = 0; i < buffer.length; i++) sum += buffer[i] * buffer[i]
  return Math.sqrt(sum / buffer.length)
}

const BARE_NAMELESS_CLASS = /(^|\n)\s*class\s*\{/

/* ------------------------------------------------------------------------- */

test('the shipped module registers the processor the engine asks for, and it runs', () => {
  const { name, processor } = loadWorklet(PHASER_WORKLET_CODE)
  assert.equal(name, 'phaser-worklet', 'the engine registers by this name; a different one is a dead phaser')

  const out = processImpulse(processor)
  const rms = energy(out)
  assert.ok(rms > 0.05, `an impulse through an enabled phaser produced rms ${rms} — the processor is inert`)
  assert.ok(rms < 4, `the phaser's feedback loop reached rms ${rms} — it is oscillating`)
})

test('the module declares the very classes the render instantiates — one implementation, splice verbatim', () => {
  assert.ok(
    PHASER_WORKLET_CODE.includes(Phaser.toString()),
    'the module is not spliced from the same source `src/lib/softwareDsp.ts` runs, so the two phasers can drift apart',
  )
})

test('a bundle that lowers the classes to nameless expressions still gets a module that compiles', () => {
  // Rolldown's shape: `var a = class { … }`, so `toString()` has no name after `class`.
  const nameless = (source: string): string => source.replace(/^class\s+[A-Za-z0-9_$]+/, 'class')
  const allPassSource = nameless(AllPassDelay.toString())
  const phaserSource = nameless(Phaser.toString())

  assert.ok(BARE_NAMELESS_CLASS.test(`\n${allPassSource}`), 'the fixture is not the nameless shape the test is about')

  const code = buildPhaserWorkletCode(allPassSource, phaserSource)
  assert.ok(
    !BARE_NAMELESS_CLASS.test(code),
    'the module splices a nameless class as a statement — the audio thread reports SyntaxError and the phaser is gone',
  )
  assert.ok(/const\s+AllPassDelay\s*=\s*class/.test(code), 'the nameless all-pass has no declaration under the name the Phaser body says')

  const out = processImpulse(loadWorklet(code).processor)
  assert.ok(energy(out) > 0.05, 'the class-expression module registers a processor that does nothing')
})

test('a bundle that names the declaration and the reference differently still gets a legal binding', () => {
  // The mangled case: the Phaser body says `new b()`, the all-pass class declares `a`.
  const allPassSource = AllPassDelay.toString().replace(/^class\s+AllPassDelay/, 'class a')
  const phaserSource = Phaser.toString()
    .replace(/^class\s+Phaser/, 'class mPhaser')
    .replace(/new\s+AllPassDelay\s*\(/, 'new b(')

  const code = buildPhaserWorkletCode(allPassSource, phaserSource)
  assert.ok(/new\s+b\(/.test(code), 'the fixture lost its mangled reference')
  assert.ok(/\bconst\s+b\s*=\s*a\b/.test(code), 'the reference `b` the Phaser body uses is never declared')
  assert.ok(/new\s+mPhaser\(sampleRate/.test(code), 'the module does not construct the class it declares')

  const out = processImpulse(loadWorklet(code).processor)
  assert.ok(energy(out) > 0.05, 'the aliased module registers a processor that does nothing')
})

test('a minified bundle that drops the parens off the stage construction still gets a declared binding', () => {
  // The production shape measured in `dist/` (2026-12-14): Rolldown minifies
  // `new AllPassDelay()` to `new e` — no parens at a zero-argument call. The reference probe
  // that demands `new X(` misses it, the builder falls back to the source-file name, and the
  // module declares `AllPassDelay` while the Phaser body constructs `e`. The ReferenceError
  // lands on the audio thread at construction: `processorerror`, and a phaser that is silently
  // off in the production build — the probe's PHASER row measured variance 0 -> 0 with peaks
  // 0.208/0.208, i.e. signal flowing through an inert stage.
  const allPassSource = AllPassDelay.toString().replace(/^class\s+AllPassDelay/, 'class')
  const phaserSource = Phaser.toString()
    .replace(/^class\s+Phaser/, 'class')
    .replace(/new\s+AllPassDelay\s*\(\s*\)/, 'new e')
  assert.ok(/new\s+e\s*(?!\()/.test(phaserSource), 'the fixture is not the paren-less shape the test is about')

  const code = buildPhaserWorkletCode(allPassSource, phaserSource)
  const declared = [...code.matchAll(/class\s+([A-Za-z0-9_$]+)|const\s+([A-Za-z0-9_$]+)\s*=/g)]
    .map((m) => m[1] ?? m[2])
  const constructed = [...code.matchAll(/new\s+([A-Za-z0-9_$]+)/g)].map((m) => m[1])
  for (const name of constructed) {
    assert.ok(declared.includes(name), `the module constructs \`${name}\`, which it never declares`)
  }

  const out = processImpulse(loadWorklet(code).processor)
  assert.ok(energy(out) > 0.05, 'the paren-less-reference module registers a processor that does nothing')
})

test('the worklet module declares only what the splice declares — no invented names', () => {
  const code = buildPhaserWorkletCode()
  const declared = [...code.matchAll(/class\s+([A-Za-z0-9_$]+)|const\s+([A-Za-z0-9_$]+)\s*=/g)]
    .map((m) => m[1] ?? m[2])
  // Parens are optional at a zero-argument `new`, and minifiers drop them — a guard that
  // demands `new X(` lets the exact production reference walk past it.
  const constructed = [...code.matchAll(/new\s+([A-Za-z0-9_$]+)/g)].map((m) => m[1])

  for (const name of constructed) {
    assert.ok(declared.includes(name), `the module constructs \`${name}\`, which it never declares`)
  }
  assert.ok(declared.includes('PhaserWorklet'), 'the processor class is not declared')
  assert.ok(/registerProcessor\('phaser-worklet',\s*PhaserWorklet\)/.test(code))
})
