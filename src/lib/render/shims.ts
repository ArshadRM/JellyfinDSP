type ShimScope = {
  window?: unknown
  devicePixelRatio?: number
  document?: unknown
  OffscreenCanvas?: typeof OffscreenCanvas
  Image?: unknown
  onload?: (event: object) => void
}

function audioParam() {
  return {
    value: 0,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
  }
}

function audioNode(kind: string) {
  return {
    kind,
    channelCount: 2,
    channelCountMode: 'max',
    numberOfInputs: 1,
    numberOfOutputs: 1,
    fftSize: 2048,
    frequencyBinCount: 1024,
    type: 'allpass',
    Q: audioParam(),
    gain: audioParam(),
    delayTime: audioParam(),
    connect() {},
    disconnect() {},
    getByteTimeDomainData: (data: Uint8Array) => data.fill(128),
    getFloatTimeDomainData: (data: Float32Array) => data.fill(0),
    getByteFrequencyData: (data: Uint8Array) => data.fill(0),
    getFloatFrequencyData: (data: Float32Array) => data.fill(-100),
  }
}

export class FakeAudioContext {
  sampleRate = 44100
  currentTime = 0
  state = 'suspended'
  baseLatency = 0.01
  destination = audioNode('destination')
  createAnalyser() { return audioNode('analyser') }
  createDelay() { return audioNode('delay') }
  createChannelSplitter() { return audioNode('splitter') }
  createChannelMerger() { return audioNode('merger') }
  createGain() { return audioNode('gain') }
  createBiquadFilter() { return audioNode('filter') }
  createStereoPanner() { return audioNode('panner') }
  createWaveShaper() { return audioNode('shaper') }
  createBufferSource() { return audioNode('source') }

  createBuffer(numberOfChannels: number, length: number, sampleRate: number) {
    const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length))
    return { numberOfChannels, length, sampleRate, getChannelData: (channel: number) => channels[channel] }
  }
}

class ShimImage {
  width = 0
  height = 0
  complete = false
  bitmap?: ImageBitmap
  onload: ((event: { target: ShimImage }) => void) | null = null
  onerror: ((event: { target: ShimImage }) => void) | null = null
  #src = ''
  #loading = Promise.resolve()

  get src() { return this.#src }
  set src(value: string) {
    this.#src = value
    this.#loading = this.#loading.then(async () => {
      this.complete = false
      try {
        const response = await fetch(value)
        if (!response.ok) throw new Error(`image fetch ${response.status}`)
        const bitmap = await createImageBitmap(await response.blob())
        this.bitmap?.close()
        this.bitmap = bitmap
        this.width = bitmap.width
        this.height = bitmap.height
        this.complete = true
      } catch {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        this.onerror?.({ target: this })
        return
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      try {
        this.onload?.({ target: this })
      } finally {
        const scope = self as ShimScope
        scope.onload?.({})
      }
    })
    // A consumer callback can throw without poisoning the next queued load.
    this.#loading = this.#loading.catch((error: unknown) => {
      globalThis.reportError?.(error)
    })
  }
}

const contexts = new WeakMap<object, FakeAudioContext>()

export function installWorkerShims(): { fakeAudioContext: FakeAudioContext } {
  const scope = self as ShimScope
  scope.window ??= self
  scope.devicePixelRatio ??= 1
  scope.document ??= {
    createElement(tag: string) {
      if (tag.toLowerCase() !== 'canvas') throw new Error(`Cannot create ${tag} in a worker`)
      const Canvas = scope.OffscreenCanvas ?? OffscreenCanvas
      return new Canvas(1, 1)
    },
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
    documentElement: { style: {} },
  }
  if (typeof scope.Image !== 'function') scope.Image = ShimImage

  let fakeAudioContext = contexts.get(scope)
  if (!fakeAudioContext) {
    fakeAudioContext = new FakeAudioContext()
    contexts.set(scope, fakeAudioContext)
  }
  return { fakeAudioContext }
}

type TexturePatch = { readonly swaps: number; restore(): void }
const patches = new WeakMap<WebGLRenderingContext | WebGL2RenderingContext, TexturePatch>()

export function patchTexImage2D(gl: WebGLRenderingContext | WebGL2RenderingContext): TexturePatch {
  const existing = patches.get(gl)
  if (existing) return existing
  if ((self as ShimScope).Image !== ShimImage) return { swaps: 0, restore() {} }
  const original = gl.texImage2D
  let swaps = 0
  const wrapped: typeof original = (...args: unknown[]) => {
    const last = args[args.length - 1]
    if (last instanceof ShimImage && last.bitmap) {
      args[args.length - 1] = last.bitmap
      swaps += 1
    }
    Reflect.apply(original, gl, args)
  }
  const patch = {
    get swaps() { return swaps },
    restore() {
      if (gl.texImage2D === wrapped) gl.texImage2D = original
      if (patches.get(gl) === patch) patches.delete(gl)
    },
  }
  gl.texImage2D = wrapped
  patches.set(gl, patch)
  return patch
}
