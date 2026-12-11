/**
 * The worklet passes audio through at unity and needs a route to the destination
 * to be pulled. Never transfer the analyser's buffers. Posting every render
 * quantum floods the main thread, so the processor throttles before posting.
 */
import type { RenderAudioBytes } from './render/protocol.ts'

export type AudioBridgeCounts = {
  frames: number
  dropped: number
  idleFrames: number
  mode: 'worklet' | 'poll' | 'idle'
  attachedAt: number | null
  stalenessMsP50: number | null
  stalenessMsMax: number | null
}

export type AudioBridge = {
  attach(): void
  detach(): void
  dispose(): void
  setThrottle(quantumEvery: number): void
  getBridgeCounts(): AudioBridgeCounts
}

const SAMPLES = 1024
const POLL_MS = 33
const STALENESS_WINDOW = 256
const DEFAULT_THROTTLE = 4
let nextProcessorId = 0

// A SAB variant would use the capabilities.ts gate for SharedArrayBuffer and crossOriginIsolated.
const WORKLET_CODE = `
const size = ${SAMPLES};
const mono = [1];
const stereo = [0.5, 0.5];
const quad = [0.25, 0.25, 0.25, 0.25];
const surround = [Math.SQRT1_2, Math.SQRT1_2, 1, 0, 0.5, 0.5];

class AudioBridgeProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.every = processorOptions.quantumEvery;
    this.elapsed = 0;
    this.dropped = 0;
    this.cursor = 0;
    this.ring = new Uint8Array(size).fill(128);
    this.bytes = {
      timeByteArray: new Uint8Array(size),
      timeByteArrayL: new Uint8Array(size),
      timeByteArrayR: new Uint8Array(size),
    };
    this.port.onmessage = ({ data }) => { this.every = data.quantumEvery; };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    // Same guard the app's phaser worklet uses: an unwired or channel-less node must not throw,
    // because a processorerror kills the audio route this node is carrying to the destination.
    if (!input || input.length === 0 || !output || !output[0]) return true;
    const length = output[0].length;
    for (let channel = 0; channel < input.length; channel++) {
      output[channel].set(input[channel]);
    }

    // Use the analyser's speaker downmix for the visualization planes.
    const weights = input.length === 2 ? stereo : input.length === 4 ? quad
      : input.length === 6 ? surround : mono;
    for (let i = 0; i < length; i++) {
      let sample = 0;
      for (let channel = 0; channel < Math.min(input.length, weights.length); channel++) {
        sample += weights[channel] * input[channel][i];
      }
      this.ring[this.cursor] = Math.max(0, Math.min(255, Math.floor((1 + sample) * 128)));
      this.cursor = (this.cursor + 1) % size;
    }

    if (++this.elapsed < this.every) {
      this.dropped++;
      return true;
    }

    this.elapsed = 0;
    const { timeByteArray, timeByteArrayL, timeByteArrayR } = this.bytes;
    timeByteArray.set(this.ring.subarray(this.cursor));
    timeByteArray.set(this.ring.subarray(0, this.cursor), size - this.cursor);
    timeByteArrayL.set(timeByteArray);
    timeByteArrayR.set(timeByteArray);
    this.port.postMessage({ bytes: this.bytes, frame: currentFrame + length, dropped: this.dropped });
    return true;
  }
}
`

type WorkletRegistration = {
  name: string
  status: 'loading' | 'ready' | 'failed'
  url?: string
}

function revokeModuleUrl(registration: WorkletRegistration): void {
  if (registration.url === undefined) return
  URL.revokeObjectURL(registration.url)
  registration.url = undefined
}

function loadModule(worklet: AudioWorklet, registration: WorkletRegistration): void {
  function finish(status: 'ready' | 'failed'): void {
    registration.status = status
    revokeModuleUrl(registration)
  }
  try {
    const source = `${WORKLET_CODE}\nregisterProcessor('${registration.name}', AudioBridgeProcessor);`
    registration.url = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }))
    void worklet.addModule(registration.url).then(() => finish('ready'), () => finish('failed'))
  } catch {
    finish('failed')
  }
}

function clampThrottle(value: number): number {
  return Number.isNaN(value) ? DEFAULT_THROTTLE : Math.min(64, Math.max(1, Math.round(value)))
}

function createPlanes() {
  return {
    timeByteArray: new Uint8Array(SAMPLES).fill(128),
    timeByteArrayL: new Uint8Array(SAMPLES).fill(128),
    timeByteArrayR: new Uint8Array(SAMPLES).fill(128),
  }
}

type Source = {
  context: AudioContext
  analyser: AnalyserNode
  pollBytes: ReturnType<typeof createPlanes>
  sink: AudioWorkletNode | null
  directDisconnected: boolean
  workletFailed: boolean
}

export function createAudioBridge(options: {
  getAudioContext: () => AudioContext | null
  getAnalyser: () => AnalyserNode | null
  onFrames: (bytes: RenderAudioBytes, meta: { atAudioSec: number; atWall: number }) => void
  quantumEvery?: number
}): AudioBridge {
  let quantumEvery = clampThrottle(options.quantumEvery ?? DEFAULT_THROTTLE)
  let timer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  let source: Source | null = null
  const registrations = new WeakMap<AudioContext, WorkletRegistration>()
  const silence = createPlanes()
  const counts: Omit<AudioBridgeCounts, 'stalenessMsP50'> = {
    frames: 0, dropped: 0, idleFrames: 0, mode: 'idle', attachedAt: null,
    stalenessMsMax: null,
  }
  // Keep the median window bounded. The maximum covers the bridge's lifetime.
  const staleness: number[] = []
  let stalenessCursor = 0

  // The planes handed to `onFrames` are bridge-owned and REUSED (the port clone gives a fresh copy
  // per message; `silence` and `pollBytes` are single objects). That is safe only because the
  // consumer copies: `workerClient.relayAudio` copies into its own slot ring before it transfers
  // anything. A consumer that transfers what it is handed would detach `silence`/`pollBytes` and
  // every later frame in that mode would post zero-length planes.
  function deliver(bytes: RenderAudioBytes, atAudioSec: number): void {
    counts.frames++
    options.onFrames(bytes, { atAudioSec, atWall: performance.timeOrigin + performance.now() })
  }

  function disconnectSink(current: Source): void {
    const { context, analyser, sink } = current
    if (!sink) return
    current.sink = null
    if (current.directDisconnected && context.state !== 'closed' && options.getAnalyser() === analyser) {
      analyser.connect(context.destination)
    }
    current.directDisconnected = false
    try { analyser.disconnect(sink) } catch { /* The engine may have disconnected the analyser. */ }
    sink.disconnect()
    sink.onprocessorerror = null
    sink.port.onmessage = null
    sink.port.close()
  }

  function clearSource(): void {
    if (!source) return
    const { context } = source
    disconnectSink(source)
    source = null
    const registration = registrations.get(context)
    if (registration?.status === 'loading') {
      revokeModuleUrl(registration)
      registrations.delete(context)
    }
  }

  function tryWorklet(current: Source): void {
    const { context, analyser } = current
    const worklet = context.audioWorklet
    if (current.sink || current.workletFailed || typeof worklet?.addModule !== 'function'
      || typeof AudioWorkletNode !== 'function') return

    let registration = registrations.get(context)
    if (!registration) {
      registration = { name: `jellyfin-audio-bridge-${++nextProcessorId}`, status: 'loading' }
      registrations.set(context, registration)
      loadModule(worklet, registration)
    }
    if (registration.status !== 'ready') return

    try {
      const sink = new AudioWorkletNode(context, registration.name, { processorOptions: { quantumEvery } })
      current.sink = sink
      analyser.connect(sink)
      sink.connect(context.destination)
      // Route through the unity sink once so the original and tapped signals do not sum.
      analyser.disconnect(context.destination)
      current.directDisconnected = true

      let lastDropped = 0
      sink.port.onmessage = ({ data }: MessageEvent<{
        bytes: RenderAudioBytes; frame: number; dropped: number
      }>) => {
        if (current.sink !== sink) return
        // Pick up a replacement graph from the next message even if the timer is clamped.
        if (options.getAudioContext() !== context || options.getAnalyser() !== analyser) {
          update()
          return
        }
        const { bytes, frame, dropped } = data
        const atAudioSec = frame / context.sampleRate
        const delay = Math.max(0, (context.currentTime - atAudioSec) * 1000)
        staleness[stalenessCursor] = delay
        stalenessCursor = (stalenessCursor + 1) % STALENESS_WINDOW
        counts.stalenessMsMax = Math.max(counts.stalenessMsMax ?? 0, delay)
        counts.dropped += dropped - lastDropped
        lastDropped = dropped
        deliver(bytes, atAudioSec)
      }
      sink.onprocessorerror = () => {
        if (current.sink !== sink) return
        current.workletFailed = true
        disconnectSink(current)
        counts.mode = 'poll'
      }
    } catch {
      current.workletFailed = true
      disconnectSink(current)
    }
  }

  function update(): void {
    const context = options.getAudioContext()
    const analyser = options.getAnalyser()
    if (source && (source.context !== context || source.analyser !== analyser || context.state === 'closed')) {
      clearSource()
    }
    if (!context || !analyser || analyser.context !== context || context.state === 'closed') {
      counts.mode = 'idle'
      counts.idleFrames++
      deliver(silence, context?.currentTime ?? 0)
      return
    }

    source ??= { context, analyser, pollBytes: createPlanes(), sink: null, directDisconnected: false, workletFailed: false }
    tryWorklet(source)
    if (source.sink) {
      counts.mode = 'worklet'
      return
    }

    // Polling is a fallback subject to background timer clamping. The worklet
    // delivers directly from the audio thread while the audio context is running.
    counts.mode = 'poll'
    const bytes = source.pollBytes
    // `getByteTimeDomainData` fills `min(fftSize, array.length)` samples — 1024 of 2048 here — so
    // pre-fill with silence and let the read overwrite what the analyser can report.
    bytes.timeByteArray.fill(128)
    analyser.getByteTimeDomainData(bytes.timeByteArray)
    bytes.timeByteArrayL.set(bytes.timeByteArray)
    bytes.timeByteArrayR.set(bytes.timeByteArray)
    deliver(bytes, context.currentTime)
  }

  function detach(): void {
    if (timer !== null) clearInterval(timer)
    timer = null
    counts.mode = 'idle'
    counts.attachedAt = null
    clearSource()
  }

  return {
    attach() {
      if (disposed || timer !== null) return
      counts.attachedAt = performance.timeOrigin + performance.now()
      timer = setInterval(update, POLL_MS)
      update()
    },
    detach,
    dispose() {
      disposed = true
      detach()
    },
    setThrottle(value) {
      quantumEvery = clampThrottle(value)
      source?.sink?.port.postMessage({ quantumEvery })
    },
    getBridgeCounts() {
      const sorted = [...staleness].sort((a, b) => a - b)
      const middle = Math.floor(sorted.length / 2)
      const p50 = sorted.length === 0 ? null : (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2
      return { ...counts, stalenessMsP50: p50 }
    },
  }
}
