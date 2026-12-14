/**
 * The phaser, as data.
 *
 * The app runs the phaser twice: once in the live Web Audio graph (an AudioWorklet processor) and
 * once in the iOS software render, where the DSP is baked into the audio BEFORE the media element
 * plays it. Two implementations of the same effect is how one of them drifts, so this file is the
 * only place the phaser's arithmetic exists: `buildPhaserWorkletCode` splices these very classes
 * into the worklet module (the pattern `src/lib/pitchStretch.ts` uses for the time stretch), and
 * `src/lib/softwareDsp.ts` instantiates `Phaser` directly.
 *
 * SELF-CONTAINED ON PURPOSE. `toString()` is what the worklet template splices, so these classes
 * must reference each other only by the names they declare, must not import anything, and must not
 * touch a global beyond `Math`/`Array`/the typed arrays. Bundlers rename identifiers in production
 * chunks — splicing both sources verbatim keeps the declaration and the reference on the same
 * renamed name, which is why the module builder emits what the sources say rather than the names
 * written here (`src/lib/stretch.test.ts` pins the same rule for the shifter).
 */

export class AllPassDelay {
  a1 = 0
  zm1 = 0

  setDelay(delay: number): void {
    this.a1 = (1 - delay) / (1 + delay)
  }

  process(sample: number): number {
    const y = sample * -this.a1 + this.zm1
    this.zm1 = y * this.a1 + sample
    return y
  }
}

/** Six all-pass stages swept by a sine LFO, with feedback around the comb. */
export class Phaser {
  fb = 0.7
  lfoPhase = 0
  depth = 1
  zm1 = 0
  lfoInc = 0
  dmin = 0
  dmax = 0
  sampleRate: number
  alps: AllPassDelay[]

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate
    this.alps = Array.from({ length: 6 }, () => new AllPassDelay())
  }

  setRange(min: number, max: number): void {
    const nyquist = this.sampleRate / 2
    this.dmin = min / nyquist
    this.dmax = Math.min(max, nyquist * 0.99) / nyquist
  }

  setRate(rate: number): void {
    this.lfoInc = 2 * Math.PI * (rate / this.sampleRate)
  }

  setFeedback(fb: number): void {
    this.fb = fb
  }

  setDepth(depth: number): void {
    this.depth = depth
  }

  process(sample: number): number {
    const d = this.dmin + (this.dmax - this.dmin) * ((Math.sin(this.lfoPhase) + 1) / 2)

    this.lfoPhase += this.lfoInc
    if (this.lfoPhase >= Math.PI * 2) {
      this.lfoPhase -= Math.PI * 2
    }

    for (let i = 0; i < 6; i++) {
      this.alps[i].setDelay(d)
    }

    let y = sample + this.zm1 * this.fb
    for (let i = 5; i >= 0; i--) {
      y = this.alps[i].process(y)
    }

    this.zm1 = y
    return sample + y * this.depth
  }
}

/**
 * The worklet module, built from the class sources above.
 *
 * `classSources` is a parameter so a test can hand it deliberately renamed classes and assert the
 * module it emits declares and constructs the same names — the defect that makes a Time-Stretch-
 * style switch silently do nothing is a template that hardcodes the source file's name while the
 * bundle renamed the class.
 */
export function buildPhaserWorkletCode(
  allPassSource: string = AllPassDelay.toString(),
  phaserSource: string = Phaser.toString(),
): string {
  const declaredName = (source: string): string | null =>
    /^\s*class\s+([A-Za-z0-9_$]+)/.exec(source)?.[1] ?? null

  // Splice VERBATIM. A renamed `Phaser` references `AllPassDelay` under the name the bundler gave
  // that class, so emitting the sources exactly as they come out of `toString()` is what keeps the
  // reference and the declaration on the same binding. Rewriting either name here is how the
  // processor ends up constructing a class the module never declares.
  const phaserName = declaredName(phaserSource) ?? 'Phaser'
  // The binding the Phaser body actually says when it builds its stages. In a source file that is
  // `AllPassDelay`; in a production chunk it is whatever the bundler named it. **Parens are
  // optional at a zero-argument `new` and the minifier drops them** — the 2026-12-14 production
  // chunk writes `()=>new e)`, and a probe demanding `new X(` misses it, falls back to the source
  // name, and emits a module that declares `AllPassDelay` while the body constructs `e`:
  // `ReferenceError` on the audio thread, `processorerror`, phaser silently off.
  const allPassRef = /new\s+([A-Za-z0-9_$]+)/.exec(phaserSource)?.[1] ?? 'AllPassDelay'
  const allPassName = declaredName(allPassSource) ?? allPassRef

  // **The class-expression case.** Rolldown turns `export class Foo {}` into `var Foo = class {}`,
  // so `Foo.toString()` hands back a NAMELESS `class { … }`. Spliced verbatim as a statement, that
  // is a syntax error on the audio thread — Chromium reports `SyntaxError: Unexpected token '{'`,
  // the module never loads, `createPhaserNode` returns null, and the phaser is silently gone from
  // the production build while every Node test stays green. Same rule `buildPitchStretchWorkletCode`
  // follows: a nameless source gets a `const` declaration under the name its references use.
  const declaration = (source: string, name: string): string =>
    declaredName(source) ? source : `const ${name} = ${source};`
  // A renamed bundle can name the declaration and the reference differently (a mangled property, a
  // scope-merged binding). The alias is what makes the reference legal in either case.
  const alias = allPassName !== allPassRef ? `const ${allPassRef} = ${allPassName};` : null

  return [
    declaration(allPassSource, allPassName),
    ...(alias ? [alias] : []),
    declaration(phaserSource, phaserName),
    'class PhaserWorklet extends AudioWorkletProcessor {',
    '  constructor() {',
    '    super();',
    `    this.phaserL = new ${phaserName}(sampleRate);`,
    `    this.phaserR = new ${phaserName}(sampleRate);`,
    '  }',
    '  static get parameterDescriptors() {',
    '    return [',
    "      { name: 'minFreq', defaultValue: 440, minValue: 10, maxValue: 24000 },",
    "      { name: 'maxFreq', defaultValue: 1600, minValue: 10, maxValue: 24000 },",
    "      { name: 'rate', defaultValue: 0.5, minValue: 0, maxValue: 10 },",
    "      { name: 'depth', defaultValue: 1, minValue: 0, maxValue: 1 },",
    "      { name: 'feedback', defaultValue: 0.7, minValue: 0, maxValue: 0.99 },",
    "      { name: 'enabled', defaultValue: 0, minValue: 0, maxValue: 1 }",
    '    ];',
    '  }',
    '  process(inputs, outputs, parameters) {',
    '    const input = inputs[0];',
    '    const output = outputs[0];',
    '    if (!input || input.length === 0) return true;',
    '    const inL = input[0];',
    '    const inR = input[1] || input[0];',
    '    const outL = output[0];',
    '    const outR = output[1];',
    '    if (!outL) return true;',
    '    if (parameters.enabled[0] < 0.5) {',
    '      outL.set(inL);',
    '      if (outR && inR) outR.set(inR);',
    '      return true;',
    '    }',
    '    const minFreq = parameters.minFreq[0];',
    '    const maxFreq = parameters.maxFreq[0];',
    '    const rate = parameters.rate[0];',
    '    const depth = parameters.depth[0];',
    '    const fb = parameters.feedback[0];',
    '    for (const stage of [this.phaserL, this.phaserR]) {',
    '      stage.setRange(minFreq, maxFreq);',
    '      stage.setRate(rate);',
    '      stage.setDepth(depth);',
    '      stage.setFeedback(fb);',
    '    }',
    '    const length = inL.length;',
    '    for (let i = 0; i < length; i++) {',
    '      outL[i] = this.phaserL.process(inL[i]);',
    '      if (outR) outR[i] = this.phaserR.process(inR ? inR[i] : inL[i]);',
    '    }',
    '    return true;',
    '  }',
    '}',
    "registerProcessor('phaser-worklet', PhaserWorklet);",
  ].join('\n')
}

export const PHASER_WORKLET_CODE = buildPhaserWorkletCode()
