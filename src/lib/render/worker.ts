// The entry has no static imports so it can run as a classic worker and load CDN UMD scripts.
type Protocol = typeof import('./protocol.ts')
type Request = import('./protocol.ts').RenderRequest
type ResponseMessage = import('./protocol.ts').RenderResponse
type Settings = import('./protocol.ts').RenderSettings
type Mask = import('./protocol.ts').RenderMask
type Clock = import('./protocol.ts').RenderClock
type Lines = import('./protocol.ts').RenderLines
type Title = import('./protocol.ts').RenderTitle
type Size = import('./protocol.ts').RenderSize
type Handshake = import('./protocol.ts').RenderAudioHandshake
type AudioLevels = import('butterchurn').AudioLevels
type Renderer = import('butterchurn').Visualizer
type GL = WebGL2RenderingContext | WebGLRenderingContext

type CDNModule<T> = Partial<T> & { default?: T }
const scope = self as unknown as {
  importScripts(...urls: string[]): void
  postMessage(message: ResponseMessage): void
  onmessage: (event: MessageEvent<Request>) => void
  devicePixelRatio: number
  document: { hidden: boolean }
  butterchurn?: CDNModule<import('butterchurn').ButterchurnStatic>
  butterchurnPresets?: CDNModule<typeof import('butterchurn-presets').default>
}

const CHANNEL_SAMPLES = 1024
const LYRIC_IN_MS = 120
const LYRIC_OUT_MS = 450
const LYRIC_JOIN_JITTER = 0.35
const LYRIC_SETTLE = 0.22
const silence = () => new Uint8Array(CHANNEL_SAMPLES).fill(128)
const makeAudio = (): AudioLevels => ({
  timeByteArray: silence(), timeByteArrayL: silence(), timeByteArrayR: silence(),
})
const channels = ['timeByteArray', 'timeByteArrayL', 'timeByteArrayR'] as const
const masks = new Map<Mask['kind'], Mask>()

let protocol: Protocol
let settings: Settings
let size: Size
let presets: Record<string, unknown> = {}
let renderer: Renderer | undefined
let canvas: OffscreenCanvas | undefined
let gl: GL | null = null
let texturePatch: ReturnType<typeof import('./shims.ts').patchTexImage2D> | undefined
let audio = makeAudio()
let sharedScratch = makeAudio()
let audioPort: MessagePort | undefined
let sharedAudio: { header: Int32Array; samples: Float32Array; lastSeq?: number } | undefined
let clock: Clock | undefined
let lines: Lines | undefined
let title: Title | undefined
let lyricLine: Lines['lines'][number] | undefined
let lyricT = 0
let lastLyric: { t: number; opacity: number } | null = null
let lastMediaNow: number | null = null
let lyricFadeInAt = 0
let lyricFadeOutAt: number | undefined
let titleAt = 0
let presetAt = 0
let hiddenAt: number | undefined
let totalHiddenMs = 0
let lastDraw: number | undefined
let visibleCycleMs = 0
let frameMs = 33
let timer: ReturnType<typeof setTimeout> | undefined
let lastSeq = 0
let frameId = 0
let frames = 0
let lastFrames = 0
let lastStatsAt = 0
let frameCosts: number[] = []
let contextLost = false
let readyToDraw = false

function post(message: ResponseMessage) { scope.postMessage(message) }
function fatal(error: unknown, seq: number) {
  post({ kind: 'fatal', why: error instanceof Error ? error.message : String(error), seq })
}

function onContextLost(event: Event) {
  event.preventDefault()
  contextLost = true
  lastDraw = undefined
  post({ kind: 'contextLost' })
}

// This timeline freezes during hidden spans. The media clock stays on the real timeline.
function visibleNow(now = performance.now()) {
  return (hiddenAt ?? now) - totalHiddenMs
}

function setHidden(hidden: boolean) {
  if (scope.document) scope.document.hidden = hidden
  const now = performance.now()
  if (hidden) hiddenAt ??= now
  else if (hiddenAt !== undefined) {
    totalHiddenMs += now - hiddenAt
    hiddenAt = undefined
  }
  lastDraw = undefined
}

function updateLine(schedule: Lines) {
  const next = schedule.lines[schedule.activeIndex]
  if (next) {
    if (!lyricLine || lyricFadeOutAt !== undefined || schedule.key !== lines?.key || schedule.activeIndex !== lines.activeIndex) {
      lyricFadeInAt = visibleNow()
      lyricT = 0
    }
    lyricFadeOutAt = undefined
    lyricLine = next
  } else if (lyricLine) {
    lyricFadeOutAt ??= visibleNow()
  }
  lines = schedule
}

function lyricFrame(now: number, visualTime: number) {
  lastMediaNow = null
  if (!lyricLine) return { t: 0, opacity: 0 }
  const joinSpan = Number.isFinite(lyricLine.end - lyricLine.start)
    ? Math.max(0, lyricLine.end - lyricLine.start) : 0
  const limit = joinSpan + LYRIC_JOIN_JITTER + LYRIC_SETTLE
  if (!Number.isFinite(lyricLine.start)) lyricT = limit
  else if (clock) {
    const mediaNow = clock.mediaSec + ((performance.timeOrigin + now - clock.atWall) / 1000) * clock.rate
    if (Number.isFinite(mediaNow)) lyricT = Math.min(limit, Math.max(0, mediaNow - lyricLine.start))
    lastMediaNow = Number.isFinite(mediaNow) ? mediaNow : null
  }
  const opacity = lyricFadeOutAt === undefined
    ? Math.min(1, (visualTime - lyricFadeInAt) / LYRIC_IN_MS)
    : Math.max(0, 1 - (visualTime - lyricFadeOutAt) / LYRIC_OUT_MS)
  if (opacity === 0 && lyricFadeOutAt !== undefined) lyricLine = undefined
  return { t: lyricT, opacity }
}

function readSharedAudio() {
  if (!sharedAudio) return
  const { header, samples, lastSeq: previous } = sharedAudio
  const seq = Atomics.load(header, 0)
  if (seq === 0 || seq === previous || (seq & 1)) return
  channels.forEach((key, channel) => {
    const output = sharedScratch[key]
    for (let i = 0; i < CHANNEL_SAMPLES; i++) {
      const sample = samples[channel * CHANNEL_SAMPLES + i]
      output[i] = Number.isFinite(sample) ? Math.max(0, Math.min(255, Math.round(128 + sample * 128))) : 128
    }
  })
  if (Atomics.load(header, 0) !== seq) return
  const oldAudio = audio
  audio = sharedScratch
  sharedScratch = oldAudio
  sharedAudio.lastSeq = seq
}

// RENDER_CORE_HOOK — replace this raw scene pass with the extracted ASCII compositor.
// The pump supplies the current snapshot, masks, audio and both timing domains.
function renderCore(scene: Renderer, sample: {
  audioLevels: AudioLevels
  settings: Settings
  size: Size
  masks: ReadonlyMap<Mask['kind'], Mask>
  lyric: ReturnType<typeof lyricFrame>
  title?: Title
  titleAgeMs: number
  presetAgeMs: number
  visibleCycleMs: number
}) {
  scene.render({ audioLevels: sample.audioLevels })
}

function pump() {
  if (!renderer) return
  const now = performance.now()
  let drawnAt: number | null = null
  try {
    if (!contextLost && readyToDraw && hiddenAt === undefined && settings.mode !== 'waveform') {
      const visualTime = visibleNow(now)
      readSharedAudio()
      const lyric = lyricFrame(now, visualTime)
      lastLyric = lyric
      renderCore(renderer, {
        audioLevels: audio, settings, size, masks, lyric, title,
        titleAgeMs: visualTime - titleAt, presetAgeMs: visualTime - presetAt, visibleCycleMs,
      })
      visibleCycleMs += lastDraw === undefined ? 0 : Math.min(frameMs * 2, now - lastDraw)
      lastDraw = now
      drawnAt = performance.timeOrigin + performance.now()
      frames += 1
      frameCosts.push(performance.now() - now)
    } else {
      lastDraw = undefined
      lastLyric = null
      lastMediaNow = null
    }
    const elapsed = now - lastStatsAt
    if (elapsed >= 500) {
      frameCosts.sort((a, b) => a - b)
      const percentile = (p: number) => frameCosts[Math.ceil(frameCosts.length * p) - 1] ?? null
      post({
        kind: 'stats', frames, fps: (frames - lastFrames) * 1000 / elapsed,
        frameCostP50: percentile(0.5), frameCostP95: percentile(0.95),
        frameCostMax: percentile(1), glErr: gl?.getError() ?? null,
        lyricT: lastLyric ? lyricT : null,
        lyricOpacity: lastLyric?.opacity ?? null,
        lyricLineStart: lyricLine?.start ?? null,
        mediaNow: lastMediaNow,
        clockRate: clock?.rate ?? null,
        visibleCycleMs, hiddenMs: totalHiddenMs, masks: masks.size,
      })
      lastStatsAt = now
      lastFrames = frames
      frameCosts = []
    }
  } catch (error) {
    lastDraw = undefined
    fatal(error, lastSeq)
  } finally {
    timer = setTimeout(pump, Math.max(1, frameMs - (performance.now() - now)))
    post({ kind: 'frame', frameId: ++frameId, drawnAt })
  }
}

function selectPreset(name: string) {
  if (!renderer || !Object.hasOwn(presets, name)) return false
  renderer.loadPreset(presets[name], 0)
  presetAt = visibleNow()
  visibleCycleMs = 0
  lastDraw = undefined
  // Drawing starts with the first preset: butterchurn renders on a preset, so the frames before
  // one is loaded are deliberately skipped (the App's watchdog treats "no frame yet" as boot).
  readyToDraw = true
  return true
}

function dispose() {
  clearTimeout(timer)
  timer = undefined
  renderer = undefined
  presets = {}
  audioPort?.close()
  audioPort = undefined
  sharedAudio = undefined
  for (const mask of masks.values()) mask.bitmap.close()
  masks.clear()
  canvas?.removeEventListener('webglcontextlost', onContextLost)
  texturePatch?.restore()
  texturePatch = undefined
  const context = gl
  gl = null
  canvas = undefined
  lines = undefined
  lyricLine = undefined
  title = undefined
  clock = undefined
  frameCosts = []
  // Butterchurn 2.6.7 has no dispose method. Losing its context frees its GL objects.
  context?.getExtension('WEBGL_lose_context')?.loseContext()
}

async function init(message: Extract<Request, { kind: 'init' }>) {
  const shims = await import('./shims.ts')
  protocol = await import('./protocol.ts')
  if (message.version !== protocol.RENDER_PROTOCOL_VERSION) throw new Error('Unsupported render protocol')
  const { fakeAudioContext } = shims.installWorkerShims()
  settings = protocol.buildSettingsSnapshot(message.settings)
  scope.devicePixelRatio = settings.pixelRatio
  setHidden(message.hidden)
  scope.importScripts(message.bcUrl, message.presetsUrl)
  const bc = scope.butterchurn
  const pr = scope.butterchurnPresets
  const createVisualizer = (bc?.default ?? bc)?.createVisualizer ?? bc?.createVisualizer
  const getPresets = (pr?.default ?? pr)?.getPresets ?? pr?.getPresets
  if (!createVisualizer || !getPresets) throw new Error('Butterchurn CDN globals are unavailable')
  presets = getPresets()
  const presetNames = Object.keys(presets)
  const presetName = presetNames[0] ?? ''
  size = { w: message.w, h: message.h, viewport: message.viewport }
  canvas = message.canvas
  canvas.width = size.w
  canvas.height = size.h
  gl = canvas.getContext('webgl2') || canvas.getContext('webgl')
  if (!gl) throw new Error('No WebGL context on the worker canvas')
  canvas.addEventListener('webglcontextlost', onContextLost)
  texturePatch = shims.patchTexImage2D(gl)
  // The CDN declarations describe the main-thread APIs. These shims supply the worker surface.
  renderer = createVisualizer(fakeAudioContext as unknown as AudioContext, canvas as unknown as HTMLCanvasElement, {
    width: size.w, height: size.h, pixelRatio: settings.pixelRatio,
  })
  // `ready` BEFORE the first preset: on software GL the butterchurn constructor plus the first
  // preset compile measured ~8.7 s in the headless probe (importScripts 50 ms when cached, GL
  // context 545 ms, construction ~8.2 s, preset ~250 ms). Answering `ready` first keeps the
  // App's boot phase short and puts the slow compile in the phase that tolerates it.
  if (Number.isFinite(message.frameMs)) frameMs = Math.max(1, message.frameMs)
  lastStatsAt = performance.now()
  post({ kind: 'ready', seq: message.seq, version: protocol.RENDER_PROTOCOL_VERSION, presetNames, presetName })
  if (presetName) selectPreset(presetName)
  timer = setTimeout(pump, frameMs)
}

function handle(message: Request) {
  lastSeq = message.seq
  switch (message.kind) {
    case 'settings': {
      const snapshot: Partial<Settings> = {}
      for (const key of protocol.SETTINGS_KEYS) Object.assign(snapshot, { [key]: message.settings[key] })
      const next = protocol.buildSettingsSnapshot(snapshot, settings)
      if (next.mode !== settings.mode) lastDraw = undefined
      settings = next
      scope.devicePixelRatio = settings.pixelRatio
      break
    }
    case 'mask': {
      const { mask } = message
      masks.get(mask.kind)?.bitmap.close()
      masks.set(mask.kind, mask)
      post({ kind: 'maskAck', seq: message.seq, maskKind: mask.kind })
      break
    }
    case 'clock': clock = message; break
    case 'lines': updateLine(message); break
    case 'preset':
      post({ kind: 'presetAck', seq: message.seq, name: message.name, applied: selectPreset(message.name) })
      break
    case 'title':
      if (title?.key !== message.key) {
        title = message
        titleAt = visibleNow()
      }
      break
    case 'ping': post({ kind: 'pong', seq: message.seq }); break
    case 'visibility': setHidden(message.hidden); break
    case 'resize':
      size = { w: message.w, h: message.h, viewport: message.viewport }
      if (canvas) {
        canvas.width = size.w
        canvas.height = size.h
      }
      renderer?.setRendererSize(size.w, size.h)
      lastDraw = undefined
      break
    case 'audioPort': {
      audioPort?.close()
      sharedAudio = undefined
      const port = message.port
      audioPort = port
      port.onmessage = ({ data }: MessageEvent<Handshake>) => {
        if (audioPort !== port || typeof SharedArrayBuffer === 'undefined'
          || !(data?.sab instanceof SharedArrayBuffer) || data.sab.byteLength < CHANNEL_SAMPLES * 16) return
        sharedAudio = {
          header: new Int32Array(data.sab, 0, 1),
          samples: new Float32Array(data.sab, CHANNEL_SAMPLES * 4, CHANNEL_SAMPLES * 3),
        }
      }
      break
    }
    case 'audioRelay': {
      for (const key of channels) {
        const input = message.bytes[key]
        const output = audio[key].fill(128)
        if (input instanceof Uint8Array) output.set(input.subarray(0, CHANNEL_SAMPLES))
        else for (let i = 0; i < Math.min(input.length, CHANNEL_SAMPLES); i++) output[i] = input[i] + 128
      }
      break
    }
    case 'stop': dispose(); break
  }
  post({ kind: 'ack', seq: message.seq, command: message.kind })
}

let inbox = Promise.resolve()
scope.onmessage = ({ data }) => {
  inbox = inbox.then(async () => {
    if (data.kind === 'init') await init(data)
    else handle(data)
  }).catch((error: unknown) => {
    if (data.kind === 'init') dispose()
    fatal(error, data.seq)
  })
}
