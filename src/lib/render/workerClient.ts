import { buildSettingsSnapshot, RENDER_PROTOCOL_VERSION, SETTINGS_KEYS } from './protocol.ts'
import type {
  RenderAudioBytes, RenderClock, RenderCommand, RenderLines, RenderMask, RenderMaskKind,
  RenderRequest, RenderResponse, RenderSettings, RenderSize, RenderStats, RenderTitle,
} from './protocol.ts'

// Watchdog budgets. The rule that makes them work: **a hang is silence, not slowness.**
// Measured in the browser (`/tmp/opencode/pw/probe-minimal.mjs`, headless Chromium + SwiftShader):
// `importScripts` 50 ms (cached CDN), GL context 545 ms, the butterchurn constructor ~8.2 s and
// the first preset ~250 ms — so a healthy worker answers `ready` ~9 s after boot, and its thread
// is blocked with NOTHING posted for most of that. A fixed 8 s stopwatch killed every healthy
// software-GL worker and the restarts made it worse (each new worker pays the compile again).
const SILENCE_MS = 3000
const ACK_MS = 1500
const ACK_MAX_MS = 12000
const BOOT_SILENCE_MS = 12000
const BOOT_MAX_MS = 25000
const RESTART_WINDOW_MS = 60_000
const MAX_RESTARTS = 3
const WATCHDOG_MS = 100

export type RenderWorkerStatus = 'booting' | 'ready' | 'restarting' | 'fallback' | 'stopped'
export type RenderWorkerClientOptions = {
  canvas: HTMLCanvasElement
  frameMs: number
  bcUrl: string
  presetsUrl: string
  workerUrl?: string | URL
  onStatus?: (status: RenderWorkerStatus, reason?: string) => void
  onStats?: (stats: RenderStats) => void
  onCanvasChange?: (canvas: HTMLCanvasElement) => void
}

type Pending = {
  command: RenderCommand['kind']
  sentAt: number
  resolve?: () => void
  reject?: (error: Error) => void
}

type Session = {
  worker: Worker
  canvas: HTMLCanvasElement
  bootAt: number
  initSeq?: number
  readyAt?: number
  lastHeartbeat: number
  /** Wall time of the last message the worker posted. The watchdog's evidence of life. */
  lastMessageAt: number
  /** First frame that actually drew: the boot phase ends here, and the strict budgets start. */
  firstDrawAt?: number
  pending: Map<number, Pending>
  queue: Promise<void>
  waitingSince?: number
  clockQueued: boolean
  replayQueued: boolean
  stopAt?: number
}

type MaskSnapshot = Omit<RenderMask, 'bitmap'> & { bitmap: Promise<ImageBitmap> }
type PresetListener = (name: string, names: string[]) => void
const wallNow = () => performance.timeOrigin + performance.now()
const describe = (error: unknown) => error instanceof Error ? error.message : String(error)

export function createRenderWorkerClient(options: RenderWorkerClientOptions) {
  let canvas = options.canvas
  const transferred = new WeakSet<HTMLCanvasElement>()
  const doc = canvas.ownerDocument
  let hidden = doc?.hidden ?? false
  let settings = buildSettingsSnapshot({
    pixelRatio: doc?.defaultView?.devicePixelRatio ?? 1,
    reducedMotion: doc?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  })
  let size: RenderSize = {
    w: Math.max(1, canvas.width), h: Math.max(1, canvas.height),
    viewport: { width: canvas.clientWidth || canvas.width, height: canvas.clientHeight || canvas.height },
  }
  let session: Session | undefined
  let watchdog: ReturnType<typeof setInterval> | undefined
  let bootFailure: string | undefined
  let running = false
  let disposed = false
  let fallenBack = false
  let seq = 0
  const restarts: number[] = []
  const masks = new Map<RenderMaskKind, MaskSnapshot>()
  let preset: string | undefined
  let currentPreset = ''
  let presetNames: string[] = []
  let presetListener: PresetListener | null = null
  let statsListener = options.onStats
  let title: RenderTitle | undefined
  let lines: RenderLines | undefined
  let mediaClock: RenderClock | undefined
  let lyricClock: (() => number) | null = null
  let lyricRate: number | (() => number) = 0
  let clockTick = 0
  let openAudioPort: (() => MessagePort | undefined) | undefined
  let relaySent = 0
  let relayFailed = 0
  // The relay transfers its buffers, so the client owns a small slot ring and copies the
  // caller's bytes into it. A caller can then reuse its own arrays safely — the analyser's
  // buffers are never detached, and the worker always gets a complete plane set.
  const RELAY_SAMPLES = 1024
  const RELAY_SLOT_CAP = 6
  // The ring slots are Uint8Array-only: `RenderAudioBytes` allows Int8Array on purpose (the
  // worker converts it), the buffers the client owns are always the unsigned form.
  type RelaySlot = { timeByteArray: Uint8Array; timeByteArrayL: Uint8Array; timeByteArrayR: Uint8Array }
  const relaySlots: RelaySlot[] = []

  function takeRelaySlot(): RelaySlot {
    const live = relaySlots.find((slot) => slot.timeByteArray.byteLength > 0)
    if (live) return live
    if (relaySlots.length >= RELAY_SLOT_CAP) {
      const reused = relaySlots[0]
      reused.timeByteArray = new Uint8Array(RELAY_SAMPLES)
      reused.timeByteArrayL = new Uint8Array(RELAY_SAMPLES)
      reused.timeByteArrayR = new Uint8Array(RELAY_SAMPLES)
      return reused
    }
    const slot: RelaySlot = {
      timeByteArray: new Uint8Array(RELAY_SAMPLES),
      timeByteArrayL: new Uint8Array(RELAY_SAMPLES),
      timeByteArrayR: new Uint8Array(RELAY_SAMPLES),
    }
    relaySlots.push(slot)
    return slot
  }

  function copyPlane(out: Uint8Array, input: Int8Array | Uint8Array): void {
    out.fill(128)
    const len = Math.min(input.length, out.length)
    // `set` on typed arrays wraps, which is exactly the Int8 (-128..127) to Uint8 (0..255)
    // centred-at-128 conversion the worker's `audioRelay` handler expects.
    if (len > 0) out.set(input.subarray(0, len))
  }

  function publishCanvas(next: HTMLCanvasElement) {
    if (next === canvas) return
    canvas.replaceWith(next)
    canvas = next
    options.onCanvasChange?.(next)
  }

  function cloneCanvas() {
    // Transfer permanently binds the element to that offscreen surface. Keep the old
    // element in the slot until the fresh worker draws or the main-thread fallback takes over.
    const next = canvas.cloneNode(false) as HTMLCanvasElement
    next.width = size.w
    next.height = size.h
    return next
  }

  function closeSession(reason: string) {
    const old = session
    session = undefined
    if (!old) return
    old.worker.onmessage = null
    old.worker.onerror = null
    old.worker.onmessageerror = null
    old.worker.terminate()
    for (const pending of old.pending.values()) pending.reject?.(new Error(reason))
    old.pending.clear()
  }

  function clearWatchdog() {
    if (watchdog !== undefined) clearInterval(watchdog)
    watchdog = undefined
  }

  function releaseMasks() {
    for (const mask of masks.values()) void mask.bitmap.then((bitmap) => bitmap.close(), () => {})
    masks.clear()
  }

  function recover(reason: string) {
    if (!running || disposed || fallenBack) return
    closeSession(reason)
    bootFailure = undefined
    const now = performance.now()
    while (restarts.length && now - restarts[0] >= RESTART_WINDOW_MS) restarts.shift()
    if (restarts.length >= MAX_RESTARTS) {
      running = false
      fallenBack = true
      clearWatchdog()
      releaseMasks()
      if (transferred.has(canvas)) publishCanvas(cloneCanvas())
      options.onStatus?.('fallback', reason)
      return
    }
    restarts.push(now)
    options.onStatus?.('restarting', reason)
    boot()
  }

  function post(target: Session, command: RenderCommand, transfer: Transferable[] = [], ping?: Pick<Pending, 'resolve' | 'reject'>) {
    const message: RenderRequest = { ...command, seq: ++seq }
    if (command.kind !== 'clock' && command.kind !== 'audioRelay' && command.kind !== 'init') {
      target.pending.set(message.seq, { command: command.kind, sentAt: performance.now(), ...ping })
    }
    try {
      target.worker.postMessage(message, transfer)
      return message.seq
    } catch (error) {
      target.pending.delete(message.seq)
      ping?.reject?.(new Error(describe(error)))
      throw error
    }
  }

  function enqueue(target: Session, action: () => void | Promise<void>) {
    target.queue = target.queue.then(async () => {
      if (session !== target || target.stopAt !== undefined) return
      target.waitingSince = performance.now()
      try {
        await action()
      } finally {
        target.waitingSince = undefined
      }
    }).catch((error: unknown) => {
      if (session === target) recover(describe(error))
    })
  }

  function send(command: RenderCommand) {
    const target = session
    if (target && running) enqueue(target, () => { post(target, command) })
  }

  function enqueueMask(target: Session, mask: MaskSnapshot) {
    enqueue(target, async () => {
      if (masks.get(mask.kind) !== mask) return
      const source = await mask.bitmap
      if (session !== target || target.stopAt !== undefined || masks.get(mask.kind) !== mask) return
      const bitmap = await createImageBitmap(source)
      if (session !== target || target.stopAt !== undefined || masks.get(mask.kind) !== mask) {
        bitmap.close()
        return
      }
      try {
        post(target, { kind: 'mask', mask: { ...mask, bitmap } }, [bitmap])
      } catch (error) {
        bitmap.close()
        throw error
      }
    })
  }

  function handshake(target: Session, factory: typeof openAudioPort) {
    if (typeof SharedArrayBuffer !== 'function' || !globalThis.crossOriginIsolated) return
    const port = factory?.()
    if (!port) return
    try {
      post(target, { kind: 'audioPort', port }, [port])
    } catch (error) {
      port.close()
      throw error
    }
  }

  function resync(target: Session) {
    const snapshot = settings
    enqueue(target, () => { post(target, { kind: 'settings', settings: snapshot }) })
    for (const mask of masks.values()) enqueueMask(target, mask)
    if (preset) {
      const name = preset
      enqueue(target, () => { post(target, { kind: 'preset', name }) })
    }
    const factory = openAudioPort
    enqueue(target, () => handshake(target, factory))
    if (lines) send({ kind: 'lines', ...lines })
    if (title) send({ kind: 'title', ...title })
    if (mediaClock) send({ kind: 'clock', ...mediaClock })
    enqueue(target, () => { target.replayQueued = false })
  }

  function notifyPreset() { presetListener?.(currentPreset, [...presetNames]) }

  function receive(target: Session, message: RenderResponse) {
    if (session !== target) return
    // Every message from the worker is evidence it is alive — including during the seconds-long
    // preset compile that blocks its thread.
    target.lastMessageAt = performance.now()
    if (target.stopAt !== undefined) {
      if (message.kind === 'ack' && message.command === 'stop') finishStop()
      return
    }
    switch (message.kind) {
      case 'ready':
        if (message.seq !== target.initSeq || target.readyAt !== undefined) break
        if (message.version !== RENDER_PROTOCOL_VERSION) {
          recover('Unsupported render protocol')
          return
        }
        target.readyAt = target.lastHeartbeat = performance.now()
        presetNames = [...message.presetNames]
        currentPreset = message.presetName
        preset ??= currentPreset || undefined
        notifyPreset()
        options.onStatus?.('ready')
        break
      case 'stats': statsListener?.(message); break
      case 'frame':
        if (message.drawnAt !== null) {
          target.lastHeartbeat = performance.now()
          target.firstDrawAt ??= target.lastHeartbeat
          if (!target.replayQueued && target.pending.size === 0) publishCanvas(target.canvas)
        }
        break
      case 'ack':
        if (target.pending.get(message.seq)?.command === message.command && message.command !== 'ping') {
          target.pending.delete(message.seq)
        }
        break
      case 'pong': {
        const pending = target.pending.get(message.seq)
        if (pending?.command === 'ping') {
          target.pending.delete(message.seq)
          pending.resolve?.()
        }
        break
      }
      case 'presetAck':
        if (target.pending.get(message.seq)?.command !== 'preset') break
        target.pending.delete(message.seq)
        if (message.applied) {
          currentPreset = message.name
          notifyPreset()
        } else if (preset === message.name) {
          preset = currentPreset || undefined
        }
        break
      case 'maskAck':
        if (target.pending.get(message.seq)?.command === 'mask') target.pending.delete(message.seq)
        break
      case 'fatal': recover(message.why); break
      case 'contextLost': recover('Worker WebGL context lost'); break
    }
  }

  function boot() {
    if (!running || disposed) return
    try {
      const next = transferred.has(canvas) ? cloneCanvas() : canvas
      // LOAD-BEARING ORDER: transfer the canvas control BEFORE the worker is constructed.
      // Measured in the browser (`/tmp/opencode/pw/probe-order.mjs`): the same worker file, the
      // same messages — transfer-then-worker delivers `ready`/`frame`/`stats`/`pong`; constructing
      // the worker first and transferring afterwards delivers NOTHING at all (worker -> main
      // delivery dies silently, and the client can only ever time out).
      const offscreen = next.transferControlToOffscreen()
      // Vite recognizes the literal new Worker(new URL(..., import.meta.url)) pattern.
      // Keep the URL inline so Vite emits a classic worker chunk. A caller can pin its URL.
      const worker = options.workerUrl === undefined
        ? new Worker(new URL('./worker.ts', import.meta.url))
        : new Worker(options.workerUrl)
      const now = performance.now()
      const target: Session = {
        worker, canvas: next, bootAt: now, lastHeartbeat: now, lastMessageAt: now, pending: new Map(),
        queue: Promise.resolve(), clockQueued: false, replayQueued: true,
      }
      session = target
      worker.onmessage = ({ data }: MessageEvent<RenderResponse>) => receive(target, data)
      worker.onerror = (event) => {
        if (session === target) recover(event.message || 'Render worker error')
      }
      worker.onmessageerror = () => {
        if (session === target) recover('Render worker message could not be decoded')
      }
      transferred.add(next)
      target.initSeq = post(target, {
        kind: 'init', version: RENDER_PROTOCOL_VERSION, canvas: offscreen, ...size, hidden,
        frameMs: options.frameMs, bcUrl: options.bcUrl, presetsUrl: options.presetsUrl, settings,
      }, [offscreen])
      resync(target)
    } catch (error) {
      bootFailure = describe(error)
      closeSession(bootFailure)
    }
  }

  function checkWatchdog() {
    const now = performance.now()
    const target = session
    if (target?.stopAt !== undefined) {
      if (now - target.stopAt >= ACK_MS) finishStop()
      return
    }
    if (!running) return
    if (bootFailure !== undefined) { recover(bootFailure); return }
    if (!target) return
    const silence = now - target.lastMessageAt

    // Phase 1 — boot. `ready` arrives ~9 s after a software-GL cold start, and the worker posts
    // nothing while butterchurn constructs, so silence is not evidence of a hang here; only the
    // ceilings decide, and they are generous.
    if (target.readyAt === undefined) {
      if (silence >= BOOT_SILENCE_MS) recover('Render worker never answered')
      else if (now - target.bootAt >= BOOT_MAX_MS) recover('Render worker boot timed out')
      return
    }

    // Phase 2 — ready, nothing drawn yet: the first preset compile is the same blocking work.
    if (target.firstDrawAt === undefined) {
      if (silence >= BOOT_SILENCE_MS) recover('Render worker went silent before its first frame')
      else if (now - target.bootAt >= BOOT_MAX_MS) recover('Render worker never drew a frame')
      return
    }

    // Phase 3 — steady state. It has been drawing, so silence means hung: terminate + resync.
    if (silence >= SILENCE_MS) {
      recover('Render worker stopped answering')
      return
    }
    for (const pending of target.pending.values()) {
      if (pending.command === 'ping' && now - pending.sentAt >= ACK_MS) {
        recover('Render worker ping timed out')
        return
      }
      if (pending.command !== 'ping' && now - pending.sentAt >= ACK_MAX_MS) {
        recover(`Render worker ${pending.command} ack timed out`)
        return
      }
    }
    if (target.waitingSince !== undefined && now - target.waitingSince >= ACK_MAX_MS) {
      recover('Render worker control preparation timed out')
      return
    }
    if (!hidden && settings.mode !== 'waveform' && now - target.lastHeartbeat >= SILENCE_MS) {
      recover('Render worker stopped drawing')
    }
  }

  function changeSettings(partial: Partial<RenderSettings>) {
    const next = buildSettingsSnapshot(partial, settings)
    if (SETTINGS_KEYS.every((key) => Object.is(next[key], settings[key]))) return
    if (session && next.mode !== settings.mode) session.lastHeartbeat = performance.now()
    settings = next
    send({ kind: 'settings', settings })
  }

  function setVisibility(next: boolean) {
    if (next === hidden) return
    hidden = next
    if (session) session.lastHeartbeat = performance.now()
    send({ kind: 'visibility', hidden })
  }
  const readVisibility = () => setVisibility(doc.hidden)

  function start() {
    if (running || disposed || fallenBack) return
    closeSession('Render worker restarted')
    running = true
    bootFailure = undefined
    watchdog ??= setInterval(checkWatchdog, WATCHDOG_MS)
    options.onStatus?.('booting')
    boot()
  }

  function finishStop() {
    closeSession('Render worker stopped')
    clearWatchdog()
    options.onStatus?.('stopped')
  }

  function stop() {
    if (!running) return
    running = false
    if (!session) { finishStop(); return }
    session.stopAt = performance.now()
    try { post(session, { kind: 'stop' }) } catch { finishStop() }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    running = false
    clearWatchdog()
    doc?.removeEventListener('visibilitychange', readVisibility)
    closeSession('Render worker disposed')
    releaseMasks()
    presetListener = null
    statsListener = undefined
    openAudioPort = undefined
    lyricClock = null
    lines = undefined
    title = undefined
    mediaClock = undefined
  }

  function selectPreset(name: string) {
    if (name === preset) return
    preset = name
    send({ kind: 'preset', name })
  }
  function setTitleEnabled(value: boolean) { changeSettings({ titleEnabled: value }) }

  const client = {
    start, stop, dispose, selectPreset, setTitleEnabled,
    setMode: (mode: RenderSettings['mode']) => changeSettings({ mode }),
    setTheme: (themeId: string) => changeSettings({ themeId }),
    setUseAscii: (useAscii: boolean) => changeSettings({ useAscii }),
    setCellSize: (cellSize: number) => changeSettings({ cellSize }),
    setFullscreen: (fullscreen: boolean) => changeSettings({ fullscreen }),
    setLyricsEnabled: (lyricsEnabled: boolean) => changeSettings({ lyricsEnabled }),
    setLyricsDensity: (lyricDensity: number) => changeSettings({ lyricDensity }),
    setLyricCase: (lyricCase: RenderSettings['lyricCase']) => changeSettings({ lyricCase }),
    setAsciiFont: (asciiFont: string) => changeSettings({ asciiFont }),
    setLyricsFlip: (lyricFlip: RenderSettings['lyricFlip']) => changeSettings({ lyricFlip }),
    setTrackTitleEnabled: setTitleEnabled,
    setReducedMotion: (reducedMotion: boolean) => changeSettings({ reducedMotion }),
    setTrackTitle(main: string, sub = '', key = JSON.stringify([main, sub])) {
      if (title?.key === key) return
      title = { key, main, sub }
      send({ kind: 'title', ...title })
    },
    setPresetListener(listener: PresetListener | null) {
      presetListener = listener
      if (presetNames.length) notifyPreset()
    },
    setStatsListener(listener: typeof options.onStats) { statsListener = listener },
    getPresetNames: () => [...presetNames],
    triggerRandomPreset() {
      const choices = presetNames.filter((name) => name !== preset)
      if (choices.length) selectPreset(choices[Math.floor(Math.random() * choices.length)])
    },
    setLyricClock(getter: (() => number) | null, rate: number | (() => number) = 0) {
      lyricClock = getter
      lyricRate = rate
      if (!getter && mediaClock) {
        const atWall = wallNow()
        client.setMediaClock({
          mediaSec: mediaClock.mediaSec + (atWall - mediaClock.atWall) / 1000 * mediaClock.rate,
          atWall, rate: 0,
        })
      }
    },
    getLyricProgress() {
      const index = lines?.activeIndex ?? -1
      const total = lines?.lines.length ?? 0
      const line = lines?.lines[index]
      const media = lyricClock?.() ?? (mediaClock
        ? mediaClock.mediaSec + (wallNow() - mediaClock.atWall) / 1000 * mediaClock.rate : NaN)
      const duration = line ? line.end - line.start : 0
      const progress = line && Number.isFinite(media) && duration > 0
        ? Math.min(1, Math.max(0, (media - line.start) / duration)) : 0
      return { index, total, text: line?.text ?? '', progress }
    },
    setMediaClock(clock: RenderClock) {
      mediaClock = { ...clock }
      const target = session
      if (!target || !running || target.clockQueued) return
      target.clockQueued = true
      enqueue(target, () => {
        target.clockQueued = false
        if (mediaClock) post(target, { kind: 'clock', ...mediaClock })
      })
    },
    // Call from App's rAF. An explicit timestamp uses the shared clock origin, in milliseconds.
    tick(atWall = wallNow()) {
      if (!lyricClock) return
      client.setMediaClock({
        mediaSec: lyricClock(), atWall, rate: typeof lyricRate === 'function' ? lyricRate() : lyricRate,
        tick: ++clockTick,
      })
    },
    sendLyricSchedule(schedule: RenderLines) {
      lines = structuredClone(schedule)
      send({ kind: 'lines', ...lines })
    },
    setMask(kind: RenderMaskKind, source: HTMLCanvasElement | OffscreenCanvas, cols: number, rows: number, meta: RenderMask['meta'] = {}) {
      if (disposed || fallenBack) return
      const old = masks.get(kind)
      const mask: MaskSnapshot = { kind, cols, rows, meta: structuredClone(meta), bitmap: createImageBitmap(source) }
      // A stopped client can still receive a mask. Observe failures until the next replay.
      void mask.bitmap.catch(() => {})
      masks.set(kind, mask)
      if (old) void old.bitmap.then((bitmap) => bitmap.close(), () => {})
      if (session && running) enqueueMask(session, mask)
    },
    setAudioPortFactory(factory: typeof openAudioPort) {
      if (factory === openAudioPort) return
      openAudioPort = factory
      const target = session
      if (target && running) enqueue(target, () => handshake(target, factory))
    },
    relayAudio(bytes: RenderAudioBytes) {
      const target = session
      if (!running || target?.readyAt === undefined) return
      // Best-effort by design: the relay is a per-frame snapshot, newest wins. A failed post is
      // NEVER a worker fault — a caller that hands the same buffer twice detaches it (the
      // transfer takes ownership), and treating that as a worker failure would restart-loop the
      // worker and end in a fallback over an app-side bug.
      try {
        const slot = takeRelaySlot()
        copyPlane(slot.timeByteArray, bytes.timeByteArray)
        copyPlane(slot.timeByteArrayL, bytes.timeByteArrayL)
        copyPlane(slot.timeByteArrayR, bytes.timeByteArrayR)
        post(target, { kind: 'audioRelay', bytes: slot }, [
          slot.timeByteArray.buffer, slot.timeByteArrayL.buffer, slot.timeByteArrayR.buffer,
        ])
        relaySent += 1
      } catch (error) {
        relayFailed += 1
        void error
      }
    },
    getRelayCounts: () => ({ sent: relaySent, failed: relayFailed }),
    resize(next: RenderSize, pixelRatio = settings.pixelRatio) {
      const { w, h, viewport } = next
      changeSettings({ pixelRatio })
      if (w === size.w && h === size.h && viewport.width === size.viewport.width && viewport.height === size.viewport.height) return
      size = { w, h, viewport: { ...viewport } }
      send({ kind: 'resize', ...size })
    },
    setVisibility,
    ping() {
      const target = session
      if (!running || !target) return Promise.reject(new Error('Render worker is stopped'))
      return new Promise<void>((resolve, reject) => {
        try { post(target, { kind: 'ping' }, [], { resolve, reject }) } catch (error) { recover(describe(error)) }
      })
    },
  }

  doc?.addEventListener('visibilitychange', readVisibility)
  start()
  return client
}

export type RenderWorkerClient = ReturnType<typeof createRenderWorkerClient>
