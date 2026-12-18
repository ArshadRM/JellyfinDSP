import { animate, motion, AnimatePresence } from 'framer-motion'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, MouseEvent as ReactMouseEvent } from 'react'
import { AudioEngine } from './lib/audioEngine'
import { FILTER_DEFAULTS, clampFilterEdges } from './lib/audioEngine'
import type { FilterMode } from './lib/audioEngine'
import { Knob } from './components/Knob'
import { RangeSlider } from './components/RangeSlider'
import { Transport } from './components/Transport'
import { FullscreenButton } from './components/FullscreenButton'
import { Visualizer, VIZ_THEMES, DEFAULT_CHARSET } from './lib/visualizer'
import type { VizMode, WaveformStyle, LyricFlip } from './lib/visualizer'
import { LyricsCard } from './components/LyricsCard'
import { fetchLyrics, LYRIC_CASE_DEFAULT } from './lib/lyrics'
import type { LyricCase, LyricsSource } from './lib/lyrics'
import { LYRIC_DENSITY_DEFAULT, LYRIC_DENSITY_MAX, LYRIC_DENSITY_MIN } from './lib/lyricSplat'
import { ASCII_FONT_DEFAULT_ID, detectAsciiFonts } from './lib/asciiFonts'
import { createAutoSignInBudget, isDefaultGuestCreds } from './lib/autoSignIn'
import {
  SILENT_GRAPH_SAMPLE_MS,
  createGraphHealthWatch,
} from './lib/graphHealth'
import {
  BUFFER_STRETCH_MAX_BUFFER_SEC,
  BUFFER_STRETCH_REANCHOR_SEC,
  bufferMediaSeconds,
  buildBufferStretchNote,
  clampBufferStart,
  needsReanchor,
  planBufferStretch,
} from './lib/bufferStretch'
import {
  ADJUST_PITCH_DEFAULT,
  PITCH_STRETCH_DEFAULT,
  PITCH_STRETCH_UNOFFERED_NOTE,
  buildPitchStretchNote,
  offersAdjustPitch,
  readPitchCaps,
} from './lib/pitchControl'
import {
  ProcessedRoute,
  processedElementSeconds,
  processedMediaSeconds,
  processedRouteLive,
  processedSongSeconds,
} from './lib/processedRoute'
import type { BakedStatus } from './lib/bakedPlayback'
import { probeMeshSupport, type MeshSupport } from './lib/meshEncode'
import { softwareDspSettings, type SoftwareDspSettings } from './lib/softwareDsp'
import { BAKED_FIRST_CHUNK_SEC } from './lib/bakedSong'
import { allowsBufferRoute, bakedCardNote, bakedElementRate, bakedPreparingStatus, bakedStatusLabel, buildBakedLatencyNote, needsBakedRoute, type ProcessedMode } from './lib/bakedControl'
import {
  authenticate,
  authenticateAsGuest,
  authenticateWithQuickConnect,
  authHeader,
  buildImageUrl,
  buildQuickConnectUrl,
  buildStreamUrl,
  buildWebUrl,
  fetchAudioLibrary,
  fetchCurrentUser,
  getQuickConnectState,
  initiateQuickConnect,
  isQuickConnectEnabled,
  JellyfinApiError,
  logoutSession,
  msFromTicks,
} from './lib/jellyfin'
import type { JellyfinAudioItem } from './lib/jellyfin'
import type { JellyfinTranscodingOptions } from './lib/jellyfin'

const DEFAULT_SERVER_URL = 'https://watch.prnt.ink'
const STORAGE_KEY = 'jellyfindsp.session'
const SETTINGS_KEY = 'jellyfindsp.settings'
const STATS_KEY = 'jellyfindsp.stats'

/** How close to the real track length counts as "finished". */
const END_OF_TRACK_TOLERANCE_SEC = 1.5
const MAX_END_RECONNECTS = 2
const RECONNECT_SEEK_TIMEOUT_MS = 15_000
const BUFFER_AHEAD_SEC = 0.75
const BUFFERING_STATUS = 'Buffering — paused until the stream catches up.'
const MIN_SPEED_RATE = 0.6
const MAX_SPEED_RATE = 1.6
const DEFAULT_SPEED_PERCENT = 80

/**
 * Frequency sliders are mapped by RATIO, not by hertz: a linear track from 10 to 10000 Hz puts
 * the app's 55 Hz default at 0.45% of the bar, so the useful end of every frequency control
 * sits under the thumb's first step. Value = min * (max/min)^position is the inverse of the
 * logarithm, so equal thumb travel is equal musical distance.
 */
const CUTOFF_MIN_HZ = 10
const CUTOFF_MAX_HZ = 10000
const CUTOFF_LOG_RATIO = Math.log(CUTOFF_MAX_HZ / CUTOFF_MIN_HZ)

function cutoffToPercent(hz: number): number {
  const ratio = Math.log(Math.max(hz, CUTOFF_MIN_HZ) / CUTOFF_MIN_HZ) / CUTOFF_LOG_RATIO
  return Math.min(100, Math.max(0, ratio * 100))
}

function cutoffFromPercent(percent: number): number {
  return Math.round(CUTOFF_MIN_HZ * Math.exp((percent / 100) * CUTOFF_LOG_RATIO))
}
const AUDIO_RESUME_TIMEOUT_MS = 1500
const SILENT_GRAPH_STATUS = 'The browser may have paused the audio engine. DSP bypass is on. Tap Pause, then Play if audio is still silent.'
/** The username the sign-in form ships with, and the name the automatic sign-in uses. */
const GUEST_USERNAME = 'Guest'
/** Automatic Guest sign-ins allowed per server URL, per page. A success refills the budget. */
const AUTO_GUEST_MAX_TRIES = 2
/** Two "the song ended" reports closer than this are the same event. */
const END_HANDLING_COOLDOWN_MS = 3000
/**
 * A Jellyfin stream that stops delivering bytes holds one of the two buffer slots
 * for as long as we let it, and two stranded slots mean nothing gets cached for
 * the rest of the session. Five minutes covers a full transcode of a long track on
 * a busy server; past that the fetch is aborted and the slot moves on.
 */
const MAX_BUFFER_FETCH_MS = 300000
/** Idle time before the mouse is hidden in fullscreen. */
const CURSOR_IDLE_MS = 2500

type CacheMode = 'queue-nearby-random' | 'queue-nearby' | 'queue-only' | 'none'

type CachedTrackInfo = {
  id: string
  name: string
  bytes: number
  source?: 'buffered' | 'playback'
  isCurrent?: boolean
}

type PersistedStats = {
  totalDataBytes: number
  totalSongsPlayed: number
}

type Session = {
  serverUrl: string
  token: string
  userId: string
  username: string
}

function formatDuration(ms: number, zero = '--:--'): string {
  if (!ms) {
    return zero
  }

  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${seconds.toString().padStart(2, '0')}`
}

function applyPreservePitch(audio: HTMLAudioElement, preservePitch: boolean): void {
  const elementWithPitch = audio as HTMLAudioElement & {
    preservesPitch?: boolean
    mozPreservesPitch?: boolean
    webkitPreservesPitch?: boolean
  }

  elementWithPitch.preservesPitch = preservePitch
  elementWithPitch.mozPreservesPitch = preservePitch
  elementWithPitch.webkitPreservesPitch = preservePitch
}

/**
 * The element's rate and pitch-handling, written in one place.
 *
 * Callers pass the rate the ELEMENT should run at, and on the processed-copy route that is 1x: the
 * render already stretched the song, and a 0.6x element on top of a 0.6x render plays at 0.36x. Three
 * of the four sites are async paths (`handleSelectTrack`, `startPlayback`, `resumeBufferedPlayback`)
 * and one is a mount-only listener, so they read the route's liveness from `processedRouteLive()` —
 * the module's own fact over BOTH shapes of the processed copy — not from a render's snapshot of it.
 * A closed-over `bakedLive` in a mount-only effect is the first render's value for the life of the
 * page, the trap this file documents over and over.
 */
function applyPlaybackRateAndPitch(audio: HTMLAudioElement, rate: number, preservePitch: boolean): void {
  const safeRate = Number.isFinite(rate) ? Math.min(MAX_SPEED_RATE, Math.max(MIN_SPEED_RATE, rate)) : 1
  try {
    audio.playbackRate = safeRate
  } catch {
    // Keep the element's current rate if the browser rejects this one.
  }
  try {
    applyPreservePitch(audio, preservePitch)
  } catch {
    // Pitch support varies by browser.
  }
}

function resumeAudioInBackground(engine: AudioEngine): void {
  let timeout: number | undefined
  void Promise.race([
    engine.resume().catch(() => {}),
    new Promise<void>((resolve) => {
      timeout = window.setTimeout(resolve, AUDIO_RESUME_TIMEOUT_MS)
    }),
  ]).then(() => window.clearTimeout(timeout))
}

/**
 * The element's clock in the element's own units.
 *
 * The buffered ranges, the graph-health watch and the OS position state speak the element's units,
 * so they read this. The playhead the app *sells* — the two time labels, the scrubber, the lyric
 * clock, every end check — goes through `readMediaTime`.
 */
function readElementTime(audio: HTMLAudioElement): number {
  const time = audio.currentTime
  return Number.isFinite(time) ? Math.max(0, time) : 0
}

/**
 * The playhead, in SONG seconds.
 *
 * These are the same number on every route except the processed-copy one (iPhone/iPad Safari):
 * there the element plays a rendered file, and the mapping depends on the SHAPE of that copy —
 * `media = element x rate` on the mesh (one appended timeline, `src/lib/meshPlayback.ts`),
 * `media = chunk base + element x rate` on the file route (a grid of chunk files,
 * `src/lib/bakedPlayback.ts`). `processedMediaSeconds` is the single dispatch over both, so the
 * labels, the scrubber, the lyric splat, the OS media sheet and every end check keep telling the
 * same story while the source underneath changes — and none of them learns which chunk is loaded.
 */
function readMediaTime(audio: HTMLAudioElement): number {
  return processedMediaSeconds(readElementTime(audio))
}

function getEndTolerance(audio: HTMLAudioElement): number {
  // The mount-only end observers see the first render's settings. Read the live
  // element rate so a Speed change also changes the end window.
  return END_OF_TRACK_TOLERANCE_SEC / Math.max(0.25, audio.playbackRate || 1)
}

function getBufferedAhead(audio: HTMLAudioElement): number {
  // Element units on both sides: `TimeRanges` is the element's own clock, so mapping the playhead
  // through the processed-copy route here would measure a position the element never had.
  const position = readElementTime(audio)
  const buffered = audio.buffered
  for (let index = 0; index < buffered.length; index += 1) {
    if (buffered.start(index) <= position && position < buffered.end(index)) {
      return buffered.end(index) - position
    }
  }
  return 0
}

function hasThinBuffer(audio: HTMLAudioElement): boolean {
  return audio.readyState < 3 && getBufferedAhead(audio) < BUFFER_AHEAD_SEC
}

type PlaybackSource = { trackId: string; url: string; command: number | null }
type EndEvidence = {
  source: PlaybackSource
  command: number
  seek: number
  position: number
  tolerance: number
}

function clearMediaPosition(): void {
  const session = navigator.mediaSession
  if (!session?.setPositionState) {
    return
  }

  try {
    session.setPositionState({ duration: 0, position: 0 })
  } catch {
    // Some implementations reject zero duration and clear on the no-argument call.
    try {
      session.setPositionState()
    } catch {
      // Position reporting is optional.
    }
  }
}

function clearMediaTrack(): void {
  const session = navigator.mediaSession
  if (!session) return

  try {
    session.playbackState = 'none'
  } catch {
    // Media Session state is optional.
  }
  try {
    session.metadata = null
  } catch {
    // Still clear position if this implementation rejects metadata.
  }
  clearMediaPosition()
}

function shuffleItems(items: JellyfinAudioItem[]): JellyfinAudioItem[] {
  const next = [...items]

  for (let i = next.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const temp = next[i]
    next[i] = next[j]
    next[j] = temp
  }

  return next
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) {
    return '0 B'
  }

  const units = ['B', 'KB', 'MB', 'GB']
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** exponent
  const decimals = exponent === 0 ? 0 : value < 10 ? 2 : 1
  return `${value.toFixed(decimals)} ${units[exponent]}`
}

function loadPersistedStats(): PersistedStats {
  const raw = localStorage.getItem(STATS_KEY)
  if (!raw) {
    return { totalDataBytes: 0, totalSongsPlayed: 0 }
  }

  try {
    const parsed = JSON.parse(raw) as Partial<PersistedStats>
    return {
      totalDataBytes: Math.max(0, Number(parsed.totalDataBytes ?? 0)),
      totalSongsPlayed: Math.max(0, Number(parsed.totalSongsPlayed ?? 0)),
    }
  } catch {
    return { totalDataBytes: 0, totalSongsPlayed: 0 }
  }
}

const asciiFontOptions = detectAsciiFonts()

const initialSettings = (() => {
  const saved = localStorage.getItem(SETTINGS_KEY)
  if (saved) {
    try {
      const parsed = JSON.parse(saved)
      const lyricCase = parsed?.lyricCase === 'normal' ? 'normal' : LYRIC_CASE_DEFAULT
      const asciiFont = asciiFontOptions.find((option) => option.id === parsed?.asciiFont)?.id
        ?? ASCII_FONT_DEFAULT_ID
      return { ...parsed, lyricCase, asciiFont }
    } catch {
      // Ignore parsing errors
    }
  }
  return {}
})()

const PERSISTENT_ERROR_HINT = '\n\nTry signing in again if this persists.'

function withPersistentErrorHint(message: string): string {
  return `${message}${PERSISTENT_ERROR_HINT}`
}

const PRESET_SEARCH_LIMIT = 40
// The card shows density as a percent; the visualizer takes the fraction of grid
// cells the splat fills.
const LYRIC_DENSITY_PCT = Math.round(LYRIC_DENSITY_DEFAULT * 100)
const LYRIC_DENSITY_MIN_PCT = Math.round(LYRIC_DENSITY_MIN * 100)
const LYRIC_DENSITY_MAX_PCT = Math.round(LYRIC_DENSITY_MAX * 100)

/** Show neighbors in catalog order, wrapping without repeating any preset. */
function buildPresetWindow(
  names: string[],
  currentIndex: number,
  span = 5,
): { name: string; label: string }[] {
  const total = names.length
  if (currentIndex < 0 || currentIndex >= total) {
    return []
  }

  const before = Math.min(span, Math.floor((total - 1) / 2))
  const after = Math.min(span, total - 1 - before)
  const items: { name: string; label: string }[] = []

  for (let offset = -before; offset <= after; offset += 1) {
    const idx = (currentIndex + offset + total) % total
    items.push({
      name: names[idx],
      label: offset === 0 ? 'now' : offset > 0 ? `+${offset}` : `${offset}`,
    })
  }

  return items
}

function readStoredSession(): Session | null {
  const raw = localStorage.getItem(STORAGE_KEY)

  if (!raw) {
    return null
  }

  try {
    return JSON.parse(raw) as Session
  } catch {
    localStorage.removeItem(STORAGE_KEY)
    return null
  }
}

function App() {
  const initialStats = loadPersistedStats()
  const [storedSession] = useState(readStoredSession)
  const [serverUrl, setServerUrl] = useState(storedSession?.serverUrl || DEFAULT_SERVER_URL)
  const [username, setUsername] = useState(storedSession?.username || 'Guest')
  const [password, setPassword] = useState('')
  const [token, setToken] = useState(storedSession?.token || '')
  const [userId, setUserId] = useState(storedSession?.userId || '')
  const [status, setStatus] = useState(
    storedSession?.token
      ? 'Verifying your saved Jellyfin session...'
      : 'Sign in to Jellyfin to load your music library.',
  )
  const [quickConnectCode, setQuickConnectCode] = useState('')
  const [quickConnectAvailable, setQuickConnectAvailable] = useState(false)
  const [isQuickConnectWaiting, setIsQuickConnectWaiting] = useState(false)
  const [search, setSearch] = useState('')
  const [isLoadingTracks, setIsLoadingTracks] = useState(false)
  const [tracks, setTracks] = useState<JellyfinAudioItem[]>([])
  const [totalTrackCount, setTotalTrackCount] = useState(0)
  const [selectedTrack, setSelectedTrack] = useState<JellyfinAudioItem | null>(null)
  const [masterVolume, setMasterVolume] = useState(initialSettings.masterVolume ?? 0.5)
  const masterVolumeRef = useRef(masterVolume)
  const [isSpeedEnabled, setIsSpeedEnabled] = useState(initialSettings.isSpeedEnabled ?? false)
  const [speedPercent, setSpeedPercent] = useState(() => {
    const saved = initialSettings.speedPercent
    return typeof saved === 'number' && Number.isFinite(saved) &&
      saved >= MIN_SPEED_RATE * 100 && saved <= MAX_SPEED_RATE * 100
      ? saved
      : DEFAULT_SPEED_PERCENT
  })
  const [adjustPitch, setAdjustPitch] = useState(initialSettings.adjustPitch ?? ADJUST_PITCH_DEFAULT)
  const [isPitchStretchEnabled, setIsPitchStretchEnabled] = useState(
    initialSettings.pitchStretchEnabled ?? PITCH_STRETCH_DEFAULT,
  )
  const [isLowPassEnabled, setIsLowPassEnabled] = useState(initialSettings.isLowPassEnabled ?? true)
  const [isReduceClippingEnabled, setIsReduceClippingEnabled] = useState(initialSettings.isReduceClippingEnabled ?? true)
  const [lowPassFrequency, setLowPassFrequency] = useState(initialSettings.lowPassFrequency ?? 55)
  const [lowPassQ, setLowPassQ] = useState(initialSettings.lowPassQ ?? FILTER_DEFAULTS.bandQ)
  // Band pass edges and the Resonate blend. A stale blob is clamped HERE, not only in the
  // engine: the card shows the number the graph carries, and a 0 Hz edge is not a filter.
  const [filterMode, setFilterMode] = useState<FilterMode>(
    initialSettings.filterMode === 'bandpass' ? 'bandpass' : FILTER_DEFAULTS.mode,
  )
  const [bandLowHz, setBandLowHz] = useState(
    Math.min(FILTER_DEFAULTS.bandMaxHz, Math.max(FILTER_DEFAULTS.bandLowMinHz, initialSettings.bandLowHz ?? FILTER_DEFAULTS.bandLowHz)),
  )
  const [bandHighHz, setBandHighHz] = useState(
    Math.min(FILTER_DEFAULTS.bandMaxHz, Math.max(10, initialSettings.bandHighHz ?? FILTER_DEFAULTS.bandHighHz)),
  )
  const [isResonateEnabled, setIsResonateEnabled] = useState(
    initialSettings.resonateEnabled ?? FILTER_DEFAULTS.resonateEnabled,
  )
  // Resonate is a MIX, so the card sells the mix: this is the dry (unfiltered) share, 0..1. The
  // pair stays normalized the way the graph's crossfade does — dry 1 + wet 1 is the 1.82 level /
  // 2.64 coherent-peak defect this app already measured and fixed.
  const [resonateBlend, setResonateBlend] = useState(
    Math.min(1, Math.max(0, initialSettings.resonateBlend ?? FILTER_DEFAULTS.resonateBlend)),
  )
  const [isPlaying, setIsPlaying] = useState(false)
  const [isPhaserEnabled, setIsPhaserEnabled] = useState(initialSettings.isPhaserEnabled ?? false)
  const [phaserMinFreq, setPhaserMinFreq] = useState(initialSettings.phaserMinFreq ?? 440)
  const [phaserMaxFreq, setPhaserMaxFreq] = useState(initialSettings.phaserMaxFreq ?? 1600)
  const [phaserRate, setPhaserRate] = useState(initialSettings.phaserRate ?? 0.5)
  const [phaserDepth, setPhaserDepth] = useState(initialSettings.phaserDepth ?? 1.0)
  const [phaserFeedback, setPhaserFeedback] = useState(initialSettings.phaserFeedback ?? 0.7)
  const [randomTargetId, setRandomTargetId] = useState<string | null>(null)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [scrubberPeaks, setScrubberPeaks] = useState<number[]>([])
  const [hasInitialShuffleLoaded, setHasInitialShuffleLoaded] = useState(false)
  const [isSpeedExpanded, setIsSpeedExpanded] = useState(initialSettings.isSpeedExpanded ?? true)
  const [isLowPassExpanded, setIsLowPassExpanded] = useState(initialSettings.isLowPassExpanded ?? true)
  const [isPhaserExpanded, setIsPhaserExpanded] = useState(false)
  const [isQueueExpanded, setIsQueueExpanded] = useState(initialSettings.isQueueExpanded ?? true)
  const [isTranscodingExpanded, setIsTranscodingExpanded] = useState(false)
  const [isTranscodingEnabled, setIsTranscodingEnabled] = useState(initialSettings.isTranscodingEnabled ?? true)
  const [transcodeBitrateKbps, setTranscodeBitrateKbps] = useState(initialSettings.transcodeBitrateKbps ?? 192)
  const [transcodeContainer, setTranscodeContainer] = useState<'mp3' | 'aac' | 'opus'>(initialSettings.transcodeContainer ?? 'mp3')
  const [transcodeProtocol, setTranscodeProtocol] = useState<'http' | 'hls'>(initialSettings.transcodeProtocol ?? 'http')
  const [transcodeChannels, setTranscodeChannels] = useState<1 | 2>(initialSettings.transcodeChannels ?? 2)
  const [isCachingExpanded, setIsCachingExpanded] = useState(false)
  const [cachingMode, setCachingMode] = useState<CacheMode>(initialSettings.cachingMode ?? 'queue-nearby-random')
  const [cacheLimitMb, setCacheLimitMb] = useState(initialSettings.cacheLimitMb ?? 256)
  const [isCacheLimitTextOnly, setIsCacheLimitTextOnly] = useState(initialSettings.isCacheLimitTextOnly ?? true)
  const [cachedTracks, setCachedTracks] = useState<CachedTrackInfo[]>([])
  const [isStatsExpanded, setIsStatsExpanded] = useState(initialSettings.isStatsExpanded ?? true)
  const [sessionDataBytes, setSessionDataBytes] = useState(0)
  const [totalDataBytes, setTotalDataBytes] = useState(initialStats.totalDataBytes)
  const [sessionSongsPlayed, setSessionSongsPlayed] = useState(0)
  const [totalSongsPlayed, setTotalSongsPlayed] = useState(initialStats.totalSongsPlayed)
  const [isFullscreenActive, setIsFullscreenActive] = useState(false)
  const [isPlaybarHidden, setIsPlaybarHidden] = useState(false)
  const [vizMode, setVizMode] = useState<VizMode>(initialSettings.vizMode ?? 'milkdrop')
  const [isVizExpanded, setIsVizExpanded] = useState(initialSettings.isVizExpanded ?? false)
  const [waveformColor, setWaveformColor] = useState(initialSettings.waveformColor ?? 'rgba(215, 235, 255, 0.45)')
  const [waveformLineWidth, setWaveformLineWidth] = useState(initialSettings.waveformLineWidth ?? 1.35)
  const [waveformStyle, setWaveformStyle] = useState<WaveformStyle>(initialSettings.waveformStyle ?? 'line')
  const [milkdropCharset, setMilkdropCharset] = useState(initialSettings.milkdropCharset ?? DEFAULT_CHARSET)
  const [milkdropCellSize, setMilkdropCellSize] = useState(initialSettings.milkdropCellSize ?? 6)
  const [milkdropUseAscii, setMilkdropUseAscii] = useState(initialSettings.milkdropUseAscii ?? true)
  const [milkdropAutoRamp, setMilkdropAutoRamp] = useState(initialSettings.milkdropAutoRamp ?? false)
  const [milkdropThemeId, setMilkdropThemeId] = useState(initialSettings.milkdropThemeId ?? 'violet')
  const [milkdropTitleCard, setMilkdropTitleCard] = useState(initialSettings.milkdropTitleCard ?? true)
  const [isLyricsExpanded, setIsLyricsExpanded] = useState(initialSettings.isLyricsExpanded ?? false)
  const [lyricsEnabled, setLyricsEnabled] = useState(initialSettings.lyricsEnabled ?? true)
  const [lyricsDensity, setLyricsDensity] = useState<number>(() => {
    const savedDensity = initialSettings.lyricsDensity ?? LYRIC_DENSITY_PCT
    return typeof savedDensity === 'number'
      ? Math.min(LYRIC_DENSITY_MAX_PCT, Math.max(LYRIC_DENSITY_MIN_PCT, savedDensity))
      : LYRIC_DENSITY_PCT
  })
  const [lyricFlip, setLyricFlip] = useState<LyricFlip>(initialSettings.lyricFlip ?? 'off')
  const [lyricCase, setLyricCase] = useState<LyricCase>(initialSettings.lyricCase ?? LYRIC_CASE_DEFAULT)
  const [asciiFontId, setAsciiFontId] = useState<string>(initialSettings.asciiFont ?? ASCII_FONT_DEFAULT_ID)
  // Not persisted: what the server said about the current track, and which line is up.
  const [lyricStatus, setLyricStatus] = useState('No track selected.')
  const [lyricLine, setLyricLine] = useState<{ index: number; total: number; text: string; progress: number }>({
    index: 0,
    total: 0,
    text: '',
    progress: 0,
  })

  const [presetState, setPresetState] = useState<{ names: string[]; currentName: string } | null>(null)
  const [presetSearch, setPresetSearch] = useState('')
  const presetSearchRef = useRef<HTMLInputElement>(null)
  const presetListRef = useRef<HTMLDivElement>(null)

  const [queue, setQueue] = useState<JellyfinAudioItem[]>(() => {
    const savedQueue = localStorage.getItem('jellyfindsp.queue')
    const savedServer = localStorage.getItem('jellyfindsp.queueServerUrl')
    
     // Determine the current expected server URL from session
     const currentServer = (() => {
       const saved = localStorage.getItem(STORAGE_KEY)
       if (saved) {
         try {
           return (JSON.parse(saved) as Session).serverUrl
         } catch {
           // Ignore parsing errors
         }
       }
       return DEFAULT_SERVER_URL
     })()

    if (savedQueue && savedServer === currentServer) {
      try {
        return JSON.parse(savedQueue) as JellyfinAudioItem[]
      } catch {
        return []
      }
    }
    return []
  })

  const audioRef = useRef<HTMLAudioElement>(null)
  const scrubberCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const backgroundWaveformRef = useRef<HTMLCanvasElement | null>(null)
  const milkdropCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const vizRef = useRef<Visualizer | null>(null)
  const expectedDurationRef = useRef(0)
  const leftPanelRef = useRef<HTMLElement | null>(null)
  const rightPanelRef = useRef<HTMLElement | null>(null)
  const activeCardRef = useRef<HTMLButtonElement | null>(null)
  const carouselWrapRef = useRef<HTMLDivElement | null>(null)
  const preloadAudioCacheRef = useRef<Record<string, HTMLAudioElement | undefined>>({})
  const bufferedTrackUrlCacheRef = useRef<Record<string, string | undefined>>({})
  const bufferingTasksRef = useRef<Record<string, Promise<void> | undefined>>({})
  const scrubberPeakCacheRef = useRef<Record<string, number[] | undefined>>({})
  const scrubberPeakTasksRef = useRef<Record<string, Promise<void> | undefined>>({})
  const cachedTrackInfoRef = useRef<Record<string, CachedTrackInfo | undefined>>({})
  const cacheOrderRef = useRef<string[]>([])
  const playedTrackIdsRef = useRef<Set<string>>(new Set())
  const totalDataBytesRef = useRef(initialStats.totalDataBytes)
  const totalSongsPlayedRef = useRef(initialStats.totalSongsPlayed)
  const engineRef = useRef(new AudioEngine())
  // Playback command generation. Bumped by every command that supersedes the play in
  // flight: a fresh selection, an explicit pause, a logout, the terminal end of the
  // list. An async play (graph setup, a blob fetch, a context resume) captures it and
  // checks it after each await, so a play the visitor has already undone cannot start
  // audio behind their back.
  const playCommandRef = useRef(0)
  const lastSearchIdRef = useRef(0)
  const quickConnectTimerRef = useRef(0)
  const quickConnectGenRef = useRef(0)
  const draggedItemRef = useRef<number | null>(null)
  const previousCachingModeRef = useRef<CacheMode>(cachingMode)
  const playerTrackRef = useRef<JellyfinAudioItem | null>(null)
  const finishedTrackRef = useRef<JellyfinAudioItem | null>(null)
  // `finishPlayback` clears playerTrackRef, but "which song was just playing" is
  // still what makes the milkdrop background move on to the next preset.
  const lastPlayedTrackIdRef = useRef<string | null>(null)
  // The title-card key the current playback used, so a stream reconnect reuses it
  // instead of re-running the words over the song that is already playing.
  const lastTitleKeyRef = useRef<string | null>(null)
  const playbackSourceRef = useRef<PlaybackSource | null>(null)
  const handleTrackEndedRef = useRef<(evidence: EndEvidence) => void>(() => {})
  const finishPlaybackRef = useRef<(message: string) => void>(() => {})
  // The library cards are memoized (rendering 200 of them on every DSP tweak is not
  // cheap), so their click handler must not close over the render it was built in:
  // a card built before the visitor changed the transcode, cache, low-pass or phaser
  // settings would select the track with the old stream URL and the old graph.
  const selectTrackRef = useRef<(track: JellyfinAudioItem) => void>(() => {})
  const earlyStreamRecoveryRef = useRef(new Map<string, number>())
  const uncacheableTracksRef = useRef(new Set<string>())
  const bufferingPauseRef = useRef(false)
  const bufferPauseGenerationRef = useRef(0)
  const resumeBufferedRef = useRef<(audio: HTMLAudioElement) => void>(() => {})
  const reconnectSeekRef = useRef<AbortController | null>(null)
  // The replacement source starts at zero until it can reach the last valid position.
  const reconnectPositionRef = useRef<number | null>(null)
  // An unconfirmed source still needs a target on Play after an explicit pause.
  const reconnectTargetRef = useRef<number | null>(null)
  const lastEndHandledAtRef = useRef(0)
  // Last moment the element's clock actually moved while it was playing. Used to
  // tell "this stream died under us" apart from "the user stopped it and something
  // errored later".
  const lastPlaybackActivityRef = useRef(0)
  // The frozen-clock counter is measured between polls only, so it needs its own
  // baseline that `timeupdate` never touches.
  const pollWatchRef = useRef<{ lastTime: number | null; rate: number }>({ lastTime: null, rate: 1 })
  // Lyrics for the `lyrics` mode. The cache is per server + track (one small JSON per
  // song, fetched once), and the generation retires an in-flight request the moment the
  // visitor picks another track or signs out — a late answer must never label the song
  // that is playing now with somebody else's words.
  const lyricsCacheRef = useRef<Record<string, LyricsSource | null>>({})
  const lyricsGenRef = useRef(0)
  // Scrub generation. Every seek bumps it, so a buffer that lands late can see that a
  // newer seek owns the element and must not re-apply its own old target.
  const scrubSeqRef = useRef(0)
  const explicitSeekRef = useRef<{
    command: number; sequence: number; requested: number; position: number; settling: boolean
  } | null>(null)
  // Which playback command paused the element to let a scrub's buffer catch up. The
  // newest seek of that command inherits the obligation to resume, and any newer
  // command — an explicit pause, a new selection, a logout — invalidates it by bumping
  // `playCommandRef`.
  const scrubPauseCommandRef = useRef<number | null>(null)
  // What the user (or the OS controls) last asked for: Play, or Pause. Deliberately
  // NOT the same as `isPlaying`, which the element's own `pause` event clears — an iOS
  // call/Siri/alarm interruption pauses the element, and if the resume intent followed
  // that, the AudioContext would stay suspended after the interruption ended and the
  // song would resume silently. Cleared only by an explicit pause, logout, or the
  // terminal end of playback.
  const playIntentRef = useRef(false)
  // Frozen-clock bookkeeping for the end-of-track checks (shared by the 1s poll and
  // by `timeupdate` — see `inspectPlayback`).
  const endWatchRef = useRef({ lastTime: 0, stallCount: 0 })
  const manualAuthRef = useRef(false)
  // Sign-in attempt generation. A guest round trip checks it before publishing, and
  // signing out bumps it, so an answer that arrives late cannot log the visitor into a
  // server they have moved on from (or back into a session they just ended).
  const authAttemptGenRef = useRef(0)
  /** The credentials the sign-in form is holding right now, for the mount-only auth paths. */
  const credsRef = useRef({ username: storedSession?.username || GUEST_USERNAME, password: '' })
  /** Automatic Guest sign-ins spent per server URL — see `src/lib/autoSignIn.ts`. */
  const autoSignInBudgetRef = useRef(createAutoSignInBudget(AUTO_GUEST_MAX_TRIES))
  const bufferWaitersRef = useRef<Array<() => void>>([])
  const activeBufferFetchesRef = useRef(0)
  const waveformSessionRef = useRef({ serverUrl, token, cachingMode, requests: new Set<AbortController>() })
  const mediaActionsRef = useRef<{
    play: () => void
    pause: () => void
    prev: () => void
    next: () => void
  }>({
    play: () => {},
    pause: () => {},
    prev: () => {},
    next: () => {},
  })

  function addStreamedBytes(bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return
    }

    setSessionDataBytes((prev) => prev + bytes)
    setTotalDataBytes((prev) => {
      const next = prev + bytes
      totalDataBytesRef.current = next
      return next
    })
  }

  function persistStats(totalBytes: number, songsPlayed: number): void {
    localStorage.setItem(
      STATS_KEY,
      JSON.stringify({
        totalDataBytes: totalBytes,
        totalSongsPlayed: songsPlayed,
      }),
    )
  }

  function getCachedBytesTotal(): number {
    return Object.values(cachedTrackInfoRef.current).reduce((sum, info) => sum + (info?.bytes ?? 0), 0)
  }

  function syncCachedTracksState(): void {
    const ordered = cacheOrderRef.current
      .map((id) => cachedTrackInfoRef.current[id])
      .filter((entry): entry is CachedTrackInfo => Boolean(entry))
    setCachedTracks(ordered)
  }

  /**
   * Length of the current track in seconds.
   *
   * Jellyfin's `RunTimeTicks` is the only trustworthy value: for progressive
   * transcoded streams (`/Audio/{id}/universal`) the browser estimates
   * `audio.duration` from the bytes it has buffered so far, so the estimate can
   * sit well short of the real length and make playback look "finished" at three
   * quarters of a song. Take the larger of the two whenever both are known.
   */
  const getAuthoritativeDuration = useCallback((): number => {
    const metadataDuration = expectedDurationRef.current || 0
    const audio = audioRef.current

    // The processed-copy route (iPhone/iPad Safari): the element is playing a RENDERED copy, so its
    // own length says nothing about the song — a chunk of 6 s of song at 0.6x is a 10 s file, and
    // the mesh's timeline is 1/rate longer than the song. The plan's song length is the fact, and it
    // comes from Jellyfin's `RunTimeTicks`. Taking the max here would make a 30 s song look 50 s
    // long, and the end checks would read the real end of the song as a truncated stream and spend
    // the reconnect budget on it.
    const baked = processedSongSeconds()
    if (baked !== null) {
      return Math.max(metadataDuration, baked)
    }

    const elementDuration = audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0

    if (metadataDuration > 0 && elementDuration > 0) {
      return Math.max(metadataDuration, elementDuration)
    }

    return metadataDuration || elementDuration
  }, [])

  const syncMediaTime = useCallback((audio: HTMLAudioElement): void => {
    setCurrentTime(audio.hasAttribute('src') ? readMediaTime(audio) : 0)
  }, [])

  function writeMediaTime(audio: HTMLAudioElement, target: number): boolean {
    // A song position, mapped into what the element is playing. On the processed-copy route the
    // mapping is not a plain multiply on the SHAPE that owns the element: the file route's song is a
    // GRID of files, and a position the loaded chunk does not contain belongs to a chunk that may not
    // exist yet — writing `currentTime` on the loaded file clamps it to that file's end, which is the
    // scrub landing on the wrong place. The mesh has one timeline and no grid. Both answers are the
    // route's, so the write goes through the facade: it owns the element's position.
    const facade = processedRef.current
    if (processedRouteLive() && facade?.seekTo(target)) {
      syncMediaTime(audio)
      return true
    }

    const elementTarget = processedElementSeconds(target)
    try {
      audio.currentTime = elementTarget
      return true
    } catch {
      return false
    } finally {
      syncMediaTime(audio)
    }
  }

  function getDisplayedCachedTracks(): CachedTrackInfo[] {
    if (!selectedTrack) {
      return cachedTracks
    }

    const withCurrentFlag = cachedTracks.map((entry) => (
      entry.id === selectedTrack.Id
        ? { ...entry, isCurrent: true }
        : entry
    ))

    if (withCurrentFlag.some((entry) => entry.id === selectedTrack.Id)) {
      return withCurrentFlag
    }

    const currentCached = cachedTrackInfoRef.current[selectedTrack.Id]
    if (!currentCached) {
      return withCurrentFlag
    }

    return [{ ...currentCached, isCurrent: true }, ...withCurrentFlag]
  }

  function normalizeWaveformSamples(input: number[]): number[] {
    if (!input.length) {
      return []
    }

    const amplitudes = input.map((sample) => Math.abs(Number(sample) || 0))
    const maxAmplitude = Math.max(...amplitudes)
    if (!Number.isFinite(maxAmplitude) || maxAmplitude <= 0) {
      return []
    }

    return amplitudes.map((amplitude) => {
      const normalized = amplitude / maxAmplitude
      return Math.min(1, Math.max(0.02, normalized))
    })
  }

  async function getTrackAudioBlob(trackId: string): Promise<Blob> {
    const bufferedObjectUrl = bufferedTrackUrlCacheRef.current[trackId]
    if (bufferedObjectUrl) {
      const bufferedResponse = await fetch(bufferedObjectUrl)
      if (!bufferedResponse.ok) {
        throw new Error(`Buffered audio read failed (${bufferedResponse.status})`)
      }
      return bufferedResponse.blob()
    }

    const session = waveformSessionRef.current
    const bufferMap = bufferingTasksRef.current
    const peakMap = scrubberPeakTasksRef.current
    const isCurrent = () => session === waveformSessionRef.current &&
      session.serverUrl === serverUrl && session.token === token && session.cachingMode === cachingMode &&
      bufferMap === bufferingTasksRef.current && peakMap === scrubberPeakTasksRef.current

    // This is the one path that pulls a whole song outside `ensureTrackBuffered`
    // (caching mode 'none', a failed buffer task, or a queued track that fell out
    // of the current library window), so it has to queue against the same limit:
    // each of these is an ffmpeg job on the server. Reading a cached Object URL
    // above is local and deliberately not counted.
    await acquireBufferSlot()

    // A slot is a scarce resource: a Jellyfin stream that never settles (a stalled
    // transcoding job, a half-open connection) would hold one forever, and two of
    // those strand the queue for the rest of the session. The deadline covers the
    // body read too, which is where a stalled stream actually hangs.
    const controller = new AbortController()
    const deadline = window.setTimeout(() => controller.abort(), MAX_BUFFER_FETCH_MS)

    try {
      if (!isCurrent()) throw new DOMException('Waveform session changed', 'AbortError')
      session.requests.add(controller)
      const sid = Math.random().toString(36).substring(2, 10)
      const streamUrl = buildStreamUrl(serverUrl, trackId, token, userId, transcodingOptions, sid)
      const response = await fetch(streamUrl, {
        headers: {
          Authorization: authHeader(token),
        },
        signal: controller.signal,
      })

      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`Audio fetch failed (${response.status})`)
      }

      const blob = await response.blob()
      if (!isCurrent() || controller.signal.aborted) {
        throw new DOMException('Waveform request expired', 'AbortError')
      }
      addStreamedBytes(blob.size)
      return blob
    } finally {
      session.requests.delete(controller)
      window.clearTimeout(deadline)
      releaseBufferSlot()
    }
  }

  async function decodeBlobToWaveformPeaks(
    blob: Blob,
    barCount = 260,
  ): Promise<{ duration: number; peaks: number[] }> {
    const arrayBuffer = await blob.arrayBuffer()
    const AudioContextCtor =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext

    if (!AudioContextCtor) {
      throw new Error('Web Audio API unavailable')
    }

    const context = new AudioContextCtor()

    try {
      const decoded = await context.decodeAudioData(arrayBuffer.slice(0))
      const totalSamples = decoded.length
      const channels = decoded.numberOfChannels
      if (!totalSamples || !channels) {
        return { duration: 0, peaks: [] }
      }

      const rawPeaks: number[] = []
      for (let i = 0; i < barCount; i += 1) {
        const start = Math.floor((i / barCount) * totalSamples)
        const end = Math.max(start + 1, Math.floor(((i + 1) / barCount) * totalSamples))

        let sumSquares = 0
        let sampleCount = 0
        let maxAbs = 0

        for (let channel = 0; channel < channels; channel += 1) {
          const channelData = decoded.getChannelData(channel)
          for (let sampleIndex = start; sampleIndex < end; sampleIndex += 1) {
            const value = channelData[sampleIndex] ?? 0
            const absValue = Math.abs(value)
            if (absValue > maxAbs) {
              maxAbs = absValue
            }
            sumSquares += value * value
            sampleCount += 1
          }
        }

        const rms = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0
        rawPeaks.push((rms * 0.7) + (maxAbs * 0.3))
      }

      const normalized = normalizeWaveformSamples(rawPeaks)
      return {
        duration: decoded.duration,
        peaks: normalized.map((value) => Math.max(0.03, Math.min(1, value ** 0.78))),
      }
    } finally {
      await context.close().catch(() => {})
    }
  }

  function getProtectedCacheIds(): Set<string> {
    const protectedIds = new Set<string>()

    if (selectedTrack?.Id) {
      protectedIds.add(selectedTrack.Id)
    }

    const source = playbackSourceRef.current
    if (source) {
      protectedIds.add(source.trackId)
    }
    if (playerTrackRef.current?.Id) {
      protectedIds.add(playerTrackRef.current.Id)
    }

    if (cachingMode === 'queue-only' || cachingMode === 'queue-nearby' || cachingMode === 'queue-nearby-random') {
      for (const queuedTrack of queue) {
        protectedIds.add(queuedTrack.Id)
      }
    }

    if (selectedTrack?.Id && (cachingMode === 'queue-nearby' || cachingMode === 'queue-nearby-random')) {
      const selectedIndex = tracks.findIndex((track) => track.Id === selectedTrack.Id)
      if (selectedIndex >= 0) {
        const nearby = tracks[selectedIndex + 1]
        if (nearby) {
          protectedIds.add(nearby.Id)
        }
      }
    }

    if (randomTargetId && cachingMode === 'queue-nearby-random') {
      protectedIds.add(randomTargetId)
    }

    return protectedIds
  }

  function evictCacheEntry(trackId: string): void {
    const objectUrl = bufferedTrackUrlCacheRef.current[trackId]
    if (objectUrl && objectUrl === playbackSourceRef.current?.url) return
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl)
      delete bufferedTrackUrlCacheRef.current[trackId]
    }

    const cachedAudio = preloadAudioCacheRef.current[trackId]
    if (cachedAudio) {
      cachedAudio.pause()
      cachedAudio.removeAttribute('src')
      delete preloadAudioCacheRef.current[trackId]
    }

    delete cachedTrackInfoRef.current[trackId]
    cacheOrderRef.current = cacheOrderRef.current.filter((id) => id !== trackId)
  }

  function pruneBufferedCache(limitOverrideMb?: number, keepTrackId?: string): void {
    if (cachingMode === 'none') {
      for (const trackId of [...cacheOrderRef.current]) {
        if (
          trackId === selectedTrack?.Id ||
          trackId === keepTrackId ||
          trackId === playerTrackRef.current?.Id ||
          trackId === playbackSourceRef.current?.trackId
        ) {
          continue
        }
        evictCacheEntry(trackId)
      }
      syncCachedTracksState()
      return
    }

    const hardLimitBytes = Math.max(1, Math.floor((limitOverrideMb ?? cacheLimitMb) * 1024 * 1024))
    let total = getCachedBytesTotal()
    if (total <= hardLimitBytes) {
      syncCachedTracksState()
      return
    }

    const protectedIds = getProtectedCacheIds()
    for (const trackId of [...cacheOrderRef.current]) {
      if (total <= hardLimitBytes) {
        break
      }
      if (protectedIds.has(trackId) || trackId === keepTrackId) {
        continue
      }

      const bytes = cachedTrackInfoRef.current[trackId]?.bytes ?? 0
      evictCacheEntry(trackId)
      total -= bytes
    }

    syncCachedTracksState()
  }

  async function buildSongIntensityPeaks(trackId: string): Promise<number[]> {
    try {
      if (uncacheableTracksRef.current.has(trackId)) {
        return fallbackWaveformPeaks(trackId)
      }
      const blob = await getTrackAudioBlob(trackId)
      const { peaks } = await decodeBlobToWaveformPeaks(blob)
      if (peaks.length > 0) {
        return peaks
      }

      throw new Error('Decoded waveform was empty')
    } catch (err) {
      console.warn('Failed to build blob-derived waveform, using fallback:', err)
      return fallbackWaveformPeaks(trackId)
    }
  }

  function fallbackWaveformPeaks(trackId: string): number[] {
    return new Array(260).fill(0).map((_, i) => {
      const hashBase = ((trackId.charCodeAt(i % trackId.length) || 17) % 11) / 100
      const wave = Math.sin((i / 260) * Math.PI * (4.5 + hashBase * 8)) * (0.08 + hashBase)
      const envelope = 0.2 + (i / 260) * (0.28 + hashBase * 0.4)
      return Math.max(0.06, Math.min(0.95, envelope + wave))
    })
  }

  function getTrackById(trackId: string): JellyfinAudioItem | undefined {
    return tracks.find((track) => track.Id === trackId)
  }

  /**
   * Every buffered track is a full Jellyfin stream, and a transcoded stream spins
   * up an ffmpeg job on the server. Firing the current track, its waveform copy
   * and a handful of preloads at once makes the server fall behind, which shows up
   * as the playing track stalling and being cut short. Keep the fetches queued.
   */
  const MAX_CONCURRENT_BUFFER_FETCHES = 2

  async function acquireBufferSlot(): Promise<void> {
    if (activeBufferFetchesRef.current < MAX_CONCURRENT_BUFFER_FETCHES) {
      activeBufferFetchesRef.current += 1
      return
    }

    // The released slot is handed directly to this promise (see `releaseBufferSlot`),
    // so there is no increment after the await: counting it twice is what let a third
    // fetch in, because a new arrival could take the slot in the gap between the
    // decrement and the waking waiter's increment.
    await new Promise<void>((resolve) => {
      bufferWaitersRef.current.push(resolve)
    })
  }

  function releaseBufferSlot(): void {
    const next = bufferWaitersRef.current.shift()

    if (next) {
      // Transfer, do not free: the count stays as it is and the waiter owns the slot
      // the moment it resumes, so nothing else can slip in between.
      next()
      return
    }

    activeBufferFetchesRef.current = Math.max(0, activeBufferFetchesRef.current - 1)
  }

  async function ensureTrackBuffered(trackId: string): Promise<void> {
    if (cachingMode === 'none' || uncacheableTracksRef.current.has(trackId)) {
      return
    }

    if (bufferedTrackUrlCacheRef.current[trackId]) {
      return
    }

    // Wait for a task that is already running instead of returning immediately.
    // Callers like `ensureWaveformCached` must see the blob before they decide
    // whether to pull a second copy of the song from Jellyfin.
    const inFlight = bufferingTasksRef.current[trackId]
    if (inFlight) {
      await inFlight
      return
    }

    const track = getTrackById(trackId)
    if (!track) {
      return
    }

    // Both cache maps can be replaced while the response or decoder is pending.
    const bufferMapAtStart = bufferingTasksRef.current
    const peakMapAtStart = scrubberPeakTasksRef.current
    const isCurrent = () => bufferMapAtStart === bufferingTasksRef.current &&
      peakMapAtStart === scrubberPeakTasksRef.current && !uncacheableTracksRef.current.has(trackId)
    const task = (async () => {
      try {
        pruneBufferedCache(cacheLimitMb, trackId)
        await acquireBufferSlot()

        let blob: Blob
        const controller = new AbortController()
        const deadline = window.setTimeout(() => controller.abort(), MAX_BUFFER_FETCH_MS)
        try {
          if (!isCurrent()) {
            return
          }
          const sid = Math.random().toString(36).substring(2, 10)
          const streamUrl = buildStreamUrl(serverUrl, trackId, token, userId, transcodingOptions, sid)
          const response = await fetch(streamUrl, {
            headers: { Authorization: authHeader(token) },
            signal: controller.signal,
          })
          if (!isCurrent()) {
            controller.abort()
            return
          }
          if (!response.ok) {
            const details = await response.text().catch(() => 'N/A')
            console.warn(`Buffer Fetch Failed for ${trackId}:`, details)
            return
          }
          blob = await response.blob()
        } finally {
          window.clearTimeout(deadline)
          releaseBufferSlot()
        }

        if (!isCurrent()) {
          return
        }

        addStreamedBytes(blob.size)
        // Validate the audio before publishing a playable URL. This same decode
        // supplies the waveform, including for a blob fetched ahead of selection.
        const decoded = await decodeBlobToWaveformPeaks(blob).catch(() => null)
        if (!isCurrent()) {
          return
        }
        const expected = msFromTicks(track.RunTimeTicks) / 1000
        if (!decoded || decoded.duration <= 0 || expected - decoded.duration > END_OF_TRACK_TOLERANCE_SEC) {
          uncacheableTracksRef.current.add(trackId)
          return
        }

        scrubberPeakCacheRef.current[trackId] = decoded.peaks.length
          ? decoded.peaks
          : fallbackWaveformPeaks(trackId)
        bufferedTrackUrlCacheRef.current[trackId] = URL.createObjectURL(blob)
        cachedTrackInfoRef.current[trackId] = {
          id: trackId,
          name: track.Name || `Track ${trackId}`,
          bytes: blob.size,
          source: 'buffered',
        }
        cacheOrderRef.current = [...cacheOrderRef.current.filter((id) => id !== trackId), trackId]
        pruneBufferedCache(cacheLimitMb, trackId)
      } catch (error) {
        // Resolve so the shared waiters can fall back to the stream or waveform.
        console.warn(`Buffering failed for ${trackId}:`, error)
      } finally {
        if (bufferMapAtStart === bufferingTasksRef.current) {
          delete bufferMapAtStart[trackId]
        }
      }
    })()

    bufferMapAtStart[trackId] = task
    await task
  }

  async function ensureWaveformCached(trackId: string): Promise<void> {
    if (scrubberPeakCacheRef.current[trackId]) {
      return
    }

    // Await the task that is already running rather than returning: a caller that
    // clicks a track while its peaks are being decoded must see the result, or the
    // scrubber stays flat for a song whose waveform was in fact built.
    const inFlight = scrubberPeakTasksRef.current[trackId]
    if (inFlight) {
      await inFlight
      return
    }

    // Resolved BEFORE the task is created. Inside an async IIFE the code up to the
    // first `await` runs synchronously, so a track that is not in the current library
    // window would complete its `finally` before the map assignment below — leaving a
    // settled task parked there forever and that song permanently without a waveform.
    const track = getTrackById(trackId)
    if (!track) {
      return
    }

    const task = (async () => {
      // The peak maps may be replaced while this decode runs (sign-out, a cache-mode
      // change): it owns only the map instances it started in, so an old decode cannot
      // write into the new cache or delete the newer task for the same track ID.
      const peakMapAtStart = scrubberPeakTasksRef.current
      const session = waveformSessionRef.current
      const isCurrent = () => peakMapAtStart === scrubberPeakTasksRef.current &&
        session === waveformSessionRef.current && session.serverUrl === serverUrl &&
        session.token === token && session.cachingMode === cachingMode
      try {
        // Buffer first so the waveform is decoded from the same blob instead of
        // pulling a second copy of the whole song from Jellyfin.
        await ensureTrackBuffered(trackId)
        if (!isCurrent() || scrubberPeakCacheRef.current[trackId]) {
          return
        }

        const peaks = await buildSongIntensityPeaks(trackId)

        if (isCurrent()) {
          scrubberPeakCacheRef.current[trackId] = peaks
        }
      } catch (error) {
        // Resolve rather than reject: callers do `void ensureWaveformCached(...)`
        // and would turn a decode failure into an unhandled rejection.
        console.warn(`Waveform build failed for ${trackId}:`, error)
      } finally {
        if (peakMapAtStart === scrubberPeakTasksRef.current) {
          delete peakMapAtStart[trackId]
        }
      }
    })()

    scrubberPeakTasksRef.current[trackId] = task
    await task
  }

  const playbackRate = speedPercent / 100
  // Speed is applied through the element's playback rate. "Adjust Pitch" checked
  // means the pitch is allowed to follow that rate; unchecked holds it steady.
  const effectiveRate = isSpeedEnabled ? playbackRate : 1
  // The device's answer about `preservesPitch` never changes for the life of the page, so the
  // card decides once: show the switch on the engines that honour it, explain on the ones that
  // accept the write and ignore it (measured on iPhone 18.7.8 / Safari 18.7.8).
  const pitchOffer = useMemo(() => offersAdjustPitch(readPitchCaps()), [])
  /**
   * The worklet time-stretch is only meaningful where the element can hand its pitch over to the
   * worklet. iPhone/iPad Safari ignores every `preservesPitch` write (five probe runs: the 220 Hz
   * fixture stays at 220.2 Hz at 0.6x with all three properties written false), so its output is
   * ALREADY pitch-held — feeding that to the shifter would sharpen the pitch by 1 / rate instead
   * of restoring it. The control is therefore gated on the same capability answer as Adjust Pitch.
   */
  const stretchActive = isPitchStretchEnabled && pitchOffer.offered
  // While the stretch is in circuit the element must resample: its pitch-following output is the
  // raw material the shifter retunes. Asking the browser to hold the pitch at the same time stacks
  // two stretches.
  const preservePitch = stretchActive ? false : !adjustPitch
  /**
   * The source the listener *hears* at Speed < 1 on the engines whose element stretch granulates
   * (iPhone/iPad Safari), while the element keeps owning the playhead, the transport and every
   * media event. See `src/lib/bufferStretch.ts` for the measurements that force this route and
   * `adoptPlaybackSource` in the engine for how the graph entry moves.
   *
   * The element is deliberately still playing: its `timeupdate` clock is what the app's end
   * detection, scrubber and OS position state read, and its `ended` is what advances the queue.
   * The buffer is re-anchored to it, never the other way round.
   */
  const [bufferReadyTrackId, setBufferReadyTrackId] = useState<string | null>(null)
  /**
   * A song the app asked to decode for this route and was refused (cache mode is Off, the body
   * decodes short, the file is longer than the memory cap, the decode threw). A ref is not a
   * dependency React can re-render on, so the refusal is published as state: without it the card
   * promises "buffering, then stretched" over a song that will never be stretched.
   */
  const [bufferRefusedTrackId, setBufferRefusedTrackId] = useState<string | null>(null)
  const [isBufferStretchLive, setIsBufferStretchLive] = useState(false)
  const bufferStretchRef = useRef<{
    source: AudioBufferSourceNode | null
    buffer: AudioBuffer | null
    startedAtSec: number
    offsetSec: number
    trackId: string | null
    command: number
  }>({ source: null, buffer: null, startedAtSec: 0, offsetSec: 0, trackId: null, command: 0 })
  const bufferStretchWatchRef = useRef<(audio: HTMLAudioElement, force?: boolean) => void>(
    () => {},
  )
  /**
   * One decode in flight per song. The watch fires `timeupdate` ~4x/second, so without this the
   * app would ask for the same blob and the same decode on every media tick.
   */
  const bufferPrepareRef = useRef<{ trackId: string | null; running: boolean }>({
    trackId: null,
    running: false,
  })
  /**
   * Is the decoded copy for `trackId` in memory *right now*? The ref answers it; the
   * `bufferReadyTrackId` state is what makes a change in the ref re-render the card, so the
   * plan and the prepare effect ask the ref and read the state for the dependency list.
   */
  function bufferHasDecodeFor(trackId: string | null): boolean {
    const state = bufferStretchRef.current
    return trackId !== null && state.trackId === trackId && state.buffer !== null
  }
  const bakedCaps = useMemo(() => readPitchCaps(), [])
  const [bakedStatus, setBakedStatus] = useState<BakedStatus | null>(null)
  const bakedNeeded = needsBakedRoute({
    caps: bakedCaps,
    rate: effectiveRate,
    filterEnabled: isLowPassEnabled,
    phaserEnabled: isPhaserEnabled,
  })
  /**
   * May the decoded-buffer route take the element? The processed-copy route owns it on every device
   * it applies to, and both routes drive the element and take the graph's entry, so a decode
   * adopted while the render is arming plays the song under the processed copy that is coming —
   * `allowsBufferRoute` is that rule. It is an input to `planBufferStretch` (not just to the App's
   * listeners) because `active` wires the graph's stretch stage and `needsRoute` prints the card.
   */
  const bufferRouteAllowed = allowsBufferRoute({
    bakedNeeded,
    bakedState: bakedStatus?.state ?? null,
  })
  const bufferPlanInput = {
    elementStretchIsClean: pitchOffer.offered,
    routeAllowed: bufferRouteAllowed,
    speedActive: isSpeedEnabled,
    rate: effectiveRate,
    trackCacheable: cachingMode !== 'none' &&
      bufferRefusedTrackId !== selectedTrack?.Id &&
      !uncacheableTracksRef.current.has(selectedTrack?.Id ?? ''),
    bufferReady: bufferHasDecodeFor(selectedTrack?.Id ?? null),
  }
  // `bufferReadyTrackId` is the reactive twin of the ref read inside `bufferHasDecodeFor`:
  // the rule cannot see a ref read, and without the dependency the card and the engine's stage
  // would not follow the decode as it lands.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const bufferPlan = useMemo(() => planBufferStretch(bufferPlanInput), [
    pitchOffer.offered,
    bufferRouteAllowed,
    isSpeedEnabled,
    effectiveRate,
    cachingMode,
    bufferReadyTrackId,
    bufferRefusedTrackId,
    selectedTrack?.Id,
  ])
  // -------------------------------------------------------------------------
  // The processed-copy route (iPhone / iPad Safari).
  //
  // Safari pulls the Web Audio graph only while its `AudioContext` runs, and it suspends that
  // context constantly — the device probe logged 11 `suspend -> resume -> playing` pairs in one
  // measurement window. In the suspended windows the graph produces nothing, the media element's own
  // output is all the listener hears, and the OS controls follow that element: two copies at once,
  // and a media sheet tracking audio nobody is hearing. Safari also ignores every `preservesPitch`
  // write and granulates its own pitch-preserving stretch below 1x, so no live graph can make slow
  // Speed sound right there.
  //
  // So on those devices the effects are RENDERED into the audio (`src/lib/softwareDsp.ts`) and the
  // element plays the result at 1x: one audible source, the source the media controls drive, effects
  // that survive every suspension. The cost is the mapping in `readMediaTime` and the render.
  // Two shapes of that copy exist, and `src/lib/processedRoute.ts` picks one per song: the MESH
  // (WebM/Opus clusters appended to one MediaSource — one `src`, one timeline, no seam) and the FILE
  // route (a grid of chunk files, each a `src` write, paying a measured 0.035-0.467 s of playhead lag
  // per seam). Everywhere else the graph stays the renderer — it is free and instant.
  // -------------------------------------------------------------------------

  const processedRef = useRef<ProcessedRoute | null>(null)
  /** The media listeners are mount-only, so they reach the route through this ref. */
  const bakedWatchRef = useRef<(audio: HTMLAudioElement) => void>(() => {})
  /**
   * The mesh's capability answer, published as state: `MediaSource` + `AudioEncoder` + the container
   * type are measured asynchronously, and the answer decides which shape owns the element. Until it
   * resolves the processed copy runs as a FILE (`planMeshRoute` names the missing answer as its
   * reason), so an engine that never answers keeps the effects it was already getting.
   */
  const [meshSupport, setMeshSupport] = useState<MeshSupport | null>(null)
  /**
   * The DSP the render bakes, published from a dependency-less `useLayoutEffect`: the route's pump
   * runs from `timeupdate`, and a closed-over knob value is the first render's value for the life of
   * the page — the trap this file documents over and over.
   */
  const dspSnapshotRef = useRef<SoftwareDspSettings | null>(null)
  /** True while the element is playing the processed copy (the mapping is live). */
  const bakedLive = processedRouteLive() && bakedStatus?.state === 'live'

  /** The settings for one render: the cards' numbers, with the volume left OUT (see below). */
  function currentDspSettings(): SoftwareDspSettings {
    return softwareDspSettings({
      sampleRate: engineRef.current.getAudioContext()?.sampleRate ?? 48000,
      rate: effectiveRate,
      // The volume does not go into the bytes, and the graph's master gain is pinned to unity while
      // the route is live: the level rides on the element's own `volume`, which the browser applies
      // natively. A master gain inside a graph Safari has suspended applies nothing, and baking the
      // volume into a file the element then scales again is the square of the setting.
      volume: 1,
      filter: {
        mode: filterMode,
        enabled: isLowPassEnabled,
        cutoffHz: lowPassFrequency,
        lowHz: bandLowHz,
        highHz: bandHighHz,
        q: lowPassQ,
        resonate: isResonateEnabled,
        blend: resonateBlend,
        clipGuard: isReduceClippingEnabled,
      },
      phaser: {
        enabled: isPhaserEnabled,
        minFreq: phaserMinFreq,
        maxFreq: phaserMaxFreq,
        rate: phaserRate,
        depth: phaserDepth,
        feedback: phaserFeedback,
      },
    })
  }

  /**
   * The route, built once. It is built here rather than in a `useRef(new ...)` initializer because
   * it needs the `<audio>` element, and that ref is null for the app's first render.
   */
function getProcessedRoute(): ProcessedRoute | null {
    if (processedRef.current) {
      return processedRef.current
    }
    if (!audioRef.current) {
      return null
    }

    processedRef.current = new ProcessedRoute({
      getAudio: () => audioRef.current,
      // The app's cache layer owns the fetch throttle, the blob length gate and the session check.
      getBytes: async (trackId) => (await getTrackAudioBlob(trackId)).arrayBuffer(),
      getSettings: () => dspSnapshotRef.current ?? softwareDspSettings({ sampleRate: 48000 }),
      // A decoder only: nothing plays through this context on this route.
      getContext: () => engineRef.current.getAudioContext(),
      canPlay: () => {
        const route = processedRef.current?.active
        if (!route) return false
        // A chunk that finishes rendering after a pause press, a newer selection, a sign-out or the
        // terminal end must not start the song by itself. The play intent and the command own that,
        // and they read the route that is MAKING THE SOUND — the facade swaps it when the mesh
        // refuses a song and the file route takes over.
        return playIntentRef.current &&
          playerTrackRef.current?.Id === route.ownedTrackId &&
          playCommandRef.current === route.ownedCommand
      },
      onAdopt: (url) => {
        // The element's source is now the copy the route owns — a chunk file, or the mesh's
        // MediaSource URL. The app's end detection, its cache lease and every "does this report name
        // the source we assigned" check read `playbackSourceRef`, so the adoption has to be recorded,
        // not merely performed.
        const source = playbackSourceRef.current
        if (source) {
          source.url = url
        }
        const audio = audioRef.current
        if (audio) {
          syncMediaTime(audio)
          publishMediaPosition(audio)
        }
      },
      onStatus: (status) => setBakedStatus(status),
      meshSupport,
    })

    return processedRef.current
  }

  /** Arm the route for the song the player owns. `null` when this device/engine shape is not it. */
  function prepareBakedRoute(
    track: JellyfinAudioItem,
    command: number,
    durationSec: number,
    opts: { startAtSec?: number } = {},
  ): boolean {
    // No length, no plan: the renderer cannot size a file for a song whose length is unknown, and a
    // route that arms without a plan never starts audio. The stream keeps the song in that case.
    if (!bakedNeeded || !(durationSec > 0)) {
      return false
    }
    const route = getProcessedRoute()
    if (!route) {
      return false
    }
    const armed = route.prepare({ id: track.Id, durationSec }, command, currentDspSettings(), {
      bakedNeeded,
      startAtSec: opts.startAtSec,
    })
    // A selection IS a request to play, at position 0 when nothing says otherwise. Without this the
    // route renders parts that nothing ever asks the element to play: the song sits paused at the
    // stream with 3 of 4 parts processed, and only a transport tap starts it. `prepare` makes that
    // request; the facade owns it so a mesh refusal re-arms the same song with the same intent.
    return armed.armed
  }

  function releaseBakedRoute(): void {
    // `release` is idempotent and cheap: it revokes the URLs the routes own, drops the plans, and
    // clears the mapping. Calling it when no route armed is what keeps a stale plan from describing
    // the next song's playhead.
    processedRef.current?.release()
  }

  // The mesh's capability question, asked once per visit: `MediaSource.isTypeSupported` and
  // `AudioEncoder.isConfigSupported` are the two answers that decide whether the processed copy can
  // be ONE appended stream (no seam) or the grid of chunk files. It is async, so the app starts on
  // the file shape and the mesh takes the element on the next selection — `planMeshRoute` names the
  // missing answer as the reason the card prints, and the file route is never dropped for it.
  useEffect(() => {
    let cancelled = false
    void probeMeshSupport()
      .then((support) => {
        if (cancelled) return
        processedRef.current?.setSupport(support)
        setMeshSupport(support)
      })
      .catch(() => {
        if (cancelled) return
        setMeshSupport({ supported: false, mime: null, reason: 'the mesh capability probe threw', config: null })
      })
    return () => { cancelled = true }
  }, [])

  const lowPassSliderPercent = cutoffToPercent(lowPassFrequency)
  // The card displays the edges the engine will build. `clampFilterEdges` is the engine's own
  // clamp, so a number on screen is the number in the graph.
  const cardBandEdges = clampFilterEdges(bandLowHz, bandHighHz, engineRef.current.getAudioContext()?.sampleRate ?? 48000)
  // The wet share the card prints is the share the graph and the render carry after every clamp:
  // 1 - blend, scaled by the clip guard. The pair is normalized at every position (dry 1 + wet 1 is
  // the 1.82 level / 2.64 coherent-peak defect), and `getFilterConfig()` reports the same numbers.
  const wetShareForCard = (1 - resonateBlend) * (
    isReduceClippingEnabled ? FILTER_DEFAULTS.crossfadeWetGuarded : FILTER_DEFAULTS.crossfadeWet
  )
  const bakedStatusLabelForCard = bakedStatusLabel(bakedStatus)
  // Which SHAPE of the processed copy owns the element, and the refusal that chose it. The cards
  // print it: a device with the mesh is told its copy is one continuous stream, and a device with the
  // file route is told WHY (the container answer, or the song the mesh refused) instead of being left
  // to wonder why the seam is there.
  const bakedMode: ProcessedMode = processedRef.current?.facts.mode ?? 'none'
  const bakedModeReason = processedRef.current?.facts.modeReason ?? null
  const bakedCardNoteForFilter = bakedCardNote(bakedStatus, bakedNeeded && isLowPassEnabled, bakedMode)
  const bakedCardNoteForPhaser = bakedCardNote(bakedStatus, bakedNeeded && isPhaserEnabled, bakedMode)
  const transcodingOptions = useMemo<JellyfinTranscodingOptions | undefined>(() => {
    if (!isTranscodingEnabled) {
      return undefined
    }

    return {
      maxStreamingBitrate: Math.max(16_000, Math.floor(transcodeBitrateKbps * 1000)),
      container: transcodeContainer,
      audioCodec: transcodeContainer,
      transcodingProtocol: transcodeProtocol,
      audioChannels: transcodeChannels,
    }
  }, [
    isTranscodingEnabled,
    transcodeBitrateKbps,
    transcodeContainer,
    transcodeProtocol,
    transcodeChannels,
  ])

  const isAuthenticated = token.length > 0 && userId.length > 0

  async function tryGuestLogin(baseUrl: string): Promise<void> {
    // The attempt belongs to the server URL it started with, and to the moment it
    // started. Both are checked before anything is published: the visitor can type a
    // different Jellyfin URL while the round trip is running, and a sign-in form
    // submission, a Quick Connect request, or a sign-out can happen mid-flight.
    const attempt = ++authAttemptGenRef.current

    setStatus('Trying the Jellyfin guest account...')

    const result = await authenticateAsGuest(baseUrl)

    if (manualAuthRef.current || attempt !== authAttemptGenRef.current) {
      return
    }

    if (!result) {
      // This server has no password-less account on its public user list. That is not the
      // same verdict as "the Guest sign-in does not work": `authenticateAsGuest` reads
      // `/Users/Public` and gives up when the list is empty, while the sign-in form's own
      // defaults (`Guest`, empty password) post straight to `/Users/AuthenticateByName` and
      // are accepted by servers that hide their users. Press that button for the visitor.
      if (autoSignInWithGuestCreds(baseUrl)) {
        return
      }
      // This server has no password-less account, so show the normal sign-in form.
      setStatus('Sign in to Jellyfin to load your music library.')
      return
    }

    // The token is only ever published together with the server that issued it.
    setServerUrl(baseUrl)
    setToken(result.AccessToken)
    setUserId(result.User.Id)
    setUsername(result.User.Name)
    setStatus(`Signed in as ${result.User.Name}.`)
  }

  useEffect(() => {
    const storedToken = storedSession?.token || ''
    const storedServerUrl = storedSession?.serverUrl || DEFAULT_SERVER_URL
    // Captured before any request is scheduled: a sign-out, a manual sign-in, or an
    // edit of the server URL bumps this, and every outcome below — the guest attempt,
    // the stored-token success, its 401, its network failure — has to stand down if it
    // no longer owns the screen.
    const authGen = authAttemptGenRef.current

    if (!storedToken) {
      // A brand-new visitor gets the Guest account tried automatically.
      const guestTimer = window.setTimeout(() => {
        if (manualAuthRef.current || authGen !== authAttemptGenRef.current) {
          return
        }
        void tryGuestLogin(storedServerUrl)
      }, 0)

      return () => window.clearTimeout(guestTimer)
    }

    let cancelled = false

    // Access tokens can be revoked server side, so verify before trusting storage.
    void fetchCurrentUser(storedServerUrl, storedToken)
      .then((user) => {
        if (cancelled || manualAuthRef.current || authGen !== authAttemptGenRef.current) {
          return
        }

        setUserId(user.Id)
        setUsername(user.Name)
        setStatus(`Signed in as ${user.Name}.`)
      })
      .catch((error: unknown) => {
        if (cancelled || manualAuthRef.current || authGen !== authAttemptGenRef.current) {
          return
        }

        if (error instanceof JellyfinApiError && error.isUnauthorized) {
          endLocalSession()
          // The saved token is dead. If the session that used it was the form's own Guest
          // sign-in, signing in again needs nothing from the visitor, so do it: this is the
          // path a phone hits after the server revokes the token and the app is reopened.
          if (!autoSignInWithGuestCreds(storedServerUrl)) {
            setStatus('The saved Jellyfin token was rejected by the server. Sign in again.')
          }
          return
        }

        setStatus(withPersistentErrorHint('Could not reach Jellyfin to verify the saved session.'))
      })

    return () => {
      cancelled = true
    }
    // Runs once: the saved session is already used to seed the state above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!token || !userId) {
      return
    }

    const session: Session = { serverUrl, token, userId, username }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session))
  }, [serverUrl, token, userId, username])

  useEffect(() => {
    if (!token || !userId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setHasInitialShuffleLoaded(false)
    }
  }, [token, userId])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) {
      return
    }

    // While the processed copy is what the element plays, the element runs at 1x: the render has
    // already stretched the song, and a 0.6x element on top of a 0.6x render is two stretches.
    applyPlaybackRateAndPitch(audio, bakedElementRate(bakedLive, effectiveRate), preservePitch)
  }, [effectiveRate, preservePitch, bakedLive])

  // The stretch stage is a dry/wet crossfade inside the engine's graph, so the App hands it the
  // same two numbers the element runs at: whether the stage carries the song, and the rate whose
  // inverse the shifter applies. The rate is re-sent on every Speed change, including the mid-song
  // knob moves, because that ratio is the pitch the listener hears.
  const stretchStageEnabled = stretchActive || bufferPlan.active
  useEffect(() => {
    engineRef.current.setPitchStretchEnabled(stretchStageEnabled)
    engineRef.current.setPitchStretchRate(effectiveRate)
  }, [stretchStageEnabled, effectiveRate])

  // -------------------------------------------------------------------------
  // The decoded-buffer slow-speed route. Every function here reads refs: the media
  // listeners that drive it are mount-only (`[]` deps), so a closed-over `effectiveRate`
  // would be the first render's rate for the life of the page.
  // -------------------------------------------------------------------------

  /**
   * Stop the stretch source, hand the graph's entry back to the element, and free the decoded
   * copy. Refs and the engine only: the eligibility effect below runs this on the render
   * commit, and a setState there cascades a render for a change the visitor cannot see.
   */
  function dropBufferStretchMemory(): void {
    const state = bufferStretchRef.current
    if (state.source) {
      try {
        state.source.stop()
      } catch {
        // A source that never started has nothing to stop.
      }
      state.source.disconnect()
      state.source = null
    }
    state.buffer = null
    state.trackId = null
    state.command = 0
    state.startedAtSec = 0
    state.offsetSec = 0
    engineRef.current.releasePlaybackSource()
  }

  /**
   * The full teardown, for the paths that own React state (a selection, a terminal end,
   * sign-out, a media event): the route's facts go with the route, so no card line and no
   * prepare effect can describe a decode that is no longer in memory. Every updater returns the
   * current value when there is nothing to clear — releasing an idle route re-renders nothing.
   */
  function releaseBufferStretch(): void {
    dropBufferStretchMemory()
    bufferPrepareRef.current = { trackId: null, running: false }
    setIsBufferStretchLive((previous) => (previous ? false : previous))
    setBufferReadyTrackId((previous) => (previous === null ? previous : null))
    setBufferRefusedTrackId((previous) => (previous === null ? previous : null))
  }

  /** Park the buffer at the element's position, handing the (paused) element's route back. */
  function stopBufferSource(): void {
    const state = bufferStretchRef.current
    if (!state.source) {
      return
    }
    try {
      state.source.stop()
    } catch {
      // Already stopped.
    }
    state.source.disconnect()
    state.source = null
    state.startedAtSec = 0
    engineRef.current.releasePlaybackSource()
    setIsBufferStretchLive((previous) => (previous ? false : previous))
  }

  /** (Re)start the buffer at `offsetSec` of the song, feeding the graph. */
  function startBufferSource(rate: number, offsetSec: number): boolean {
    const state = bufferStretchRef.current
    const context = engineRef.current.getAudioContext()
    if (!context || !state.buffer) {
      return false
    }
    const start = clampBufferStart(offsetSec, state.buffer.duration)
    if (start === null) {
      return false
    }
    if (state.source) {
      try {
        state.source.stop()
      } catch {
        // Replacing a live source: the stop below is the point.
      }
      state.source.disconnect()
    }
    try {
      const source = context.createBufferSource()
      source.buffer = state.buffer
      source.playbackRate.value = rate
      source.start(0, start)
      state.source = source
      state.offsetSec = start
      state.startedAtSec = context.currentTime
      // The adoption moves BOTH graph entry points, so the element cannot sum with the
      // buffer, and the buffer inherits the filter crossfade, the stage, the phaser and
      // the analyser exactly as the element does.
      if (!engineRef.current.adoptPlaybackSource(source)) {
        source.stop()
        source.disconnect()
        state.source = null
        state.startedAtSec = 0
        // `adoptPlaybackSource` restores the element on its own failure path; ask again so a
        // future adoption that reports failure without a restore cannot leave the graph silent.
        engineRef.current.releasePlaybackSource()
        return false
      }
      setIsBufferStretchLive(true)
      return true
    } catch (error) {
      console.warn('The cached copy could not start playing; the stream keeps the song.', error)
      state.source = null
      state.startedAtSec = 0
      // The previous source was stopped and unplugged above. Its edges were the graph's ONLY
      // entry (the element's were dropped at adoption), so handing the entry back to the
      // element here is what keeps the song audible: a re-anchor that throws otherwise means
      // silence with the transport, the visualizer and the OS all reporting music playing.
      engineRef.current.releasePlaybackSource()
      return false
    }
  }

  /**
   * Mirror the element onto the buffer: play, pause, seek, rate change, and the drift
   * check that keeps them in step. Called from the media listeners (`timeupdate`,
   * `seeked`, `play`/`playing`/`pause`, `ratechange`), where `force` marks the events
   * that *are* a new position and must be obeyed at once.
   */
  function watchBufferStretch(audio: HTMLAudioElement, force = false): void {
    const state = bufferStretchRef.current
    const track = playerTrackRef.current

    // The processed-copy route owns the element on this device, in every state of its build: an
    // adopted decode beside it is a second audible copy, and the arming window is where that happens
    // (the element's clock is running on the stream while the render runs). The route's own gate
    // releases the graph's entry (`setDspBakedInPlace` calls `releasePlaybackSource`), and
    // `planBufferStretch` reports the same suppression, so the graph's stage cannot be left wired
    // under the processed copy either.
    if (!bufferRouteAllowed) {
      if (state.source || state.buffer) {
        releaseBufferStretch()
      }
      return
    }

    if (!track || !bufferPlan.eligible) {
      // The route does not apply to this song, this rate, this engine, or this cache mode. The
      // decoded copy is the memory the app has no reason to hold in that case.
      if (state.source || state.buffer) {
        releaseBufferStretch()
      }
      return
    }
    if (!playIntentRef.current) {
      // The visitor stopped the song: park the source and hand the graph's entry back, and KEEP
      // the decoded copy — Play should resume the stretch, not pay for a fresh decode.
      stopBufferSource()
      return
    }
    if (state.trackId !== track.Id) {
      // The decode in hand belongs to a song that is gone. Command changes are NOT ownership
      // changes: a same-song reconnect is a new command with the same song, and dropping the
      // copy there would strand the route for the rest of the play.
      if (state.source || state.buffer) {
        releaseBufferStretch()
      }
    }

    if (!state.buffer) {
      // Eligible with nothing decoded: ask for the copy. The watch is the trigger, not a React
      // effect, because `selectedTrack` is a *highlighted* song (`loadTracks` highlights
      // `items[0]`) while `playerTrackRef` is the song the player owns — and a decode asked for
      // the highlight is rejected by the ownership guard, leaving the route arming forever.
      kickBufferPrepare(track, playCommandRef.current)
      return
    }

    // The rate is read from the element, never from the render that set the effect up.
    const rate = Math.max(0.25, audio.playbackRate || 1)
    const elementPos = readMediaTime(audio)

    if (audio.paused || audio.seeking) {
      stopBufferSource()
      return
    }
    if (!state.source) {
      startBufferSource(rate, elementPos)
      return
    }
    const context = engineRef.current.getAudioContext()
    const bufferPos = bufferMediaSeconds({
      startOffsetSec: state.offsetSec,
      startedAtSec: state.startedAtSec,
      nowSec: context?.currentTime ?? state.startedAtSec,
      rate,
    })
    const rateMoved = Math.abs(rate - (state.source.playbackRate?.value ?? rate)) > 1e-6
    if (rateMoved || needsReanchor(bufferPos, elementPos, force ? 0 : BUFFER_STRETCH_REANCHOR_SEC)) {
      startBufferSource(rate, elementPos)
    }
  }

  /** Ask for the decoded copy of the song the player owns, once per song. */
  function kickBufferPrepare(track: JellyfinAudioItem, command: number): void {
    const slot = bufferPrepareRef.current
    if (slot.running && slot.trackId === track.Id) {
      return
    }
    slot.running = true
    slot.trackId = track.Id
    const finish = () => {
      if (bufferPrepareRef.current.trackId === track.Id) {
        bufferPrepareRef.current.running = false
      }
    }
    prepareBufferStretch(track, command).then(finish, finish)
  }

  /**
   * Decode the cached copy for the route. The blob gate is what keeps this honest: a body
   * that decodes short than the metadata length ends the song early with nothing to
   * reconnect, so it is marked uncacheable and the route refuses it (see "Caching system").
   */
  async function prepareBufferStretch(track: JellyfinAudioItem, command: number): Promise<void> {
    const context = engineRef.current.getAudioContext()
    if (!context) {
      return
    }
    // `cachingMode === 'none'` really means none: fetching a song here to decode it would pull
    // a full copy of the stream for a route that has been declined (see "Caching system").
    if (cachingMode === 'none' || uncacheableTracksRef.current.has(track.Id)) {
      setBufferRefusedTrackId(track.Id)
      return
    }
    try {
      await ensureTrackBuffered(track.Id)
      const blob = await getTrackAudioBlob(track.Id)
      if (playCommandRef.current !== command || playerTrackRef.current?.Id !== track.Id) {
        return
      }
      const decoded = await context.decodeAudioData(await blob.arrayBuffer())
      const expectedSec = msFromTicks(track.RunTimeTicks) / 1000
      if (decoded.duration <= 0) {
        setBufferRefusedTrackId(track.Id)
        return
      }
      if (expectedSec > 0 && decoded.duration < expectedSec - END_OF_TRACK_TOLERANCE_SEC) {
        // A short body is a short song: never a playable cache, never a stretch source.
        uncacheableTracksRef.current.add(track.Id)
        setBufferRefusedTrackId(track.Id)
        return
      }
      if (decoded.duration > BUFFER_STRETCH_MAX_BUFFER_SEC) {
        setBufferRefusedTrackId(track.Id)
        return
      }
      if (playCommandRef.current !== command || playerTrackRef.current?.Id !== track.Id) {
        return
      }
      const state = bufferStretchRef.current
      state.buffer = decoded
      state.trackId = track.Id
      state.command = command
      setBufferRefusedTrackId((previous) => (previous === track.Id ? null : previous))
      setBufferReadyTrackId(track.Id)
    } catch (error) {
      // Not eligible: the stream keeps the song. Lyrics are a garnish, and so is this —
      // it must never surface as a playback error.
      console.warn('This track is not playable from the cached copy at this speed.', error)
      setBufferRefusedTrackId(track.Id)
    }
  }

  // The decode is triggered from `watchBufferStretch`, not from a React effect: the effect's
  // `selectedTrack` is the highlighted song, while the watch reads `playerTrackRef`, the song
  // the player owns. A decode asked for a highlight is refused by the ownership guard, and a
  // re-pick of the SAME song leaves every dependency of that effect unchanged — so the route
  // would sit in "buffering" for the rest of the visit.

  // Speed off, Speed >= 1x, a cache mode with no copy, a capable browser: every one of those
  // means the decoded buffer is a few hundred MB of memory with nothing playing it. A decoded
  // copy is released the moment the route stops applying, not kept for the next Speed move —
  // the prepare effect decodes again when the route comes back.
  useEffect(() => {
    if (bufferPlan.eligible) {
      return
    }
    dropBufferStretchMemory()
  }, [bufferPlan.eligible])

  useEffect(() => {
    const audio = audioRef.current
    if (bakedLive) {
      // The level rides on the element's own `volume`, which the browser scales natively: a master
      // gain inside a graph Safari has suspended applies nothing, and the processed copy is the song
      // at unity. The graph's gain goes to 1 so the same level cannot be applied twice.
      if (audio) {
        audio.volume = Math.min(1, Math.max(0, masterVolume))
      }
      engineRef.current.setMasterVolume(1)
    } else {
      if (audio) {
        audio.volume = 1
      }
      engineRef.current.setMasterVolume(masterVolume)
    }
  }, [masterVolume, bakedLive])

  // The stages the app has baked into the bytes go out of the audible route: the processed copy
  // already carries them, and running them again applies every effect twice.
  useEffect(() => {
    engineRef.current.setDspBakedInPlace(bakedLive)
  }, [bakedLive])

  useEffect(() => {
    engineRef.current.setResonateBlend(resonateBlend)
  }, [resonateBlend])

  useEffect(() => {
    engineRef.current.setLowPassEnabled(isLowPassEnabled)
  }, [isLowPassEnabled])

  useEffect(() => {
    engineRef.current.setLowPassClipGuard(isReduceClippingEnabled)
  }, [isReduceClippingEnabled])

  useEffect(() => {
    engineRef.current.setLowPassFrequency(lowPassFrequency)
  }, [lowPassFrequency])

  useEffect(() => {
    engineRef.current.setLowPassQ(lowPassQ)
  }, [lowPassQ])

  useEffect(() => {
    engineRef.current.setFilterMode(filterMode)
  }, [filterMode])

  useEffect(() => {
    engineRef.current.setBandLowHz(bandLowHz)
  }, [bandLowHz])

  useEffect(() => {
    engineRef.current.setBandHighHz(bandHighHz)
  }, [bandHighHz])

  useEffect(() => {
    engineRef.current.setResonateEnabled(isResonateEnabled)
  }, [isResonateEnabled])

  useEffect(() => {
    engineRef.current.setPhaserEnabled(isPhaserEnabled)
  }, [isPhaserEnabled])

  useEffect(() => {
    engineRef.current.setPhaserParams({
      phaserMinFreq,
      phaserMaxFreq,
      phaserRate,
      phaserDepth,
      phaserFeedback,
    })
  }, [phaserMinFreq, phaserMaxFreq, phaserRate, phaserDepth, phaserFeedback])

  function addToQueue(track: JellyfinAudioItem): void {
    setQueue((prev: JellyfinAudioItem[]) => [...prev, track])
    setStatus(`Added to queue: ${track.Name}`)
  }

  function removeFromQueue(index: number): void {
    setQueue((prev: JellyfinAudioItem[]) => prev.filter((_, i) => i !== index))
  }

  function handleSeek(delta: number): void {
    const audio = audioRef.current
    if (!audio) return
    handleScrub((reconnectPositionRef.current ?? readMediaTime(audio)) + delta)
  }

  async function handleRestartOrPrev(): Promise<void> {
    const audio = audioRef.current
    if (!audio) return

    if ((reconnectPositionRef.current ?? readMediaTime(audio)) > 3) {
      // A direct position write: it supersedes any seek whose blob is still
      // downloading, whose continuation must not land on top of this restart.
      restartMediaTime(audio)
    } else {
      await handlePrevTrack()
    }
  }

  async function playNextInQueue(): Promise<void> {
    if (queue.length === 0) {
      await handleNextTrack()
      return
    }

    const nextTrack = queue[0]
    setQueue((prev: JellyfinAudioItem[]) => prev.slice(1))
    await handleSelectTrack(nextTrack)
  }


  useEffect(() => {
    return () => {
      engineRef.current.disconnect()
      clearBufferedTrackCache()
    }
  }, [])

  function clearPreloadCache(): void {
    const entries = Object.entries(preloadAudioCacheRef.current)

    for (const [, cachedAudio] of entries) {
      if (!cachedAudio) {
        continue
      }
      cachedAudio.pause()
      cachedAudio.removeAttribute('src')
    }

    preloadAudioCacheRef.current = {}
  }

  function clearBufferedTrackCache(keepTrackId?: string | null): void {
    for (const controller of waveformSessionRef.current.requests) controller.abort()
    const entries = Object.entries(bufferedTrackUrlCacheRef.current)
    const kept: Record<string, string> = {}
    const keptInfo: Record<string, CachedTrackInfo> = {}
    for (const [trackId, objectUrl] of entries) {
      if (!objectUrl) {
        continue
      }
      // The element is streaming from this Object URL right now. Revoking it mid-play
      // truncates the song where it stands, so switching caching modes must not do it.
      // Dropping its only cache reference is the other wrong answer: the URL stays
      // alive in the element with nothing left to evict it, so carry the entry into
      // the replacement maps and let the normal prune revoke it later.
      if (keepTrackId && trackId === keepTrackId) {
        kept[trackId] = objectUrl
        const info = cachedTrackInfoRef.current[trackId]
        if (info) {
          keptInfo[trackId] = info
        }
        continue
      }
      URL.revokeObjectURL(objectUrl)
    }

    bufferedTrackUrlCacheRef.current = kept
    bufferingTasksRef.current = {}
    const keptPeaks = keepTrackId ? scrubberPeakCacheRef.current[keepTrackId] : undefined
    scrubberPeakCacheRef.current = keepTrackId && keptPeaks ? { [keepTrackId]: keptPeaks } : {}
    scrubberPeakTasksRef.current = {}
    cachedTrackInfoRef.current = keptInfo
    cacheOrderRef.current = Object.keys(kept)
    setCachedTracks(Object.values(keptInfo))
  }

  async function loadTracks(
    query = '',
    authOverride?: { token: string; userId: string },
    fetchOptions?: { startIndex?: number; limit?: number },
  ): Promise<void> {
    const activeToken = authOverride?.token ?? token
    const activeUserId = authOverride?.userId ?? userId

    if (!activeToken || !activeUserId) {
      return
    }

    const currentSearchId = ++lastSearchIdRef.current
    setIsLoadingTracks(true)

    try {
      const response = await fetchAudioLibrary(
        serverUrl,
        activeUserId,
        activeToken,
        query,
        fetchOptions,
      )

      if (currentSearchId !== lastSearchIdRef.current) {
        return
      }

      const items = query.trim() ? response.items : shuffleItems(response.items)
      setTracks(items)
      setTotalTrackCount(response.totalRecordCount)
      // The library came back on this token, so the session is real: the automatic Guest
      // sign-in allowance for this server is refilled. Refilling on the sign-in's own 200 is
      // what let a server that issues a token and then refuses it drive the app in circles —
      // measured: 13 `/Users/AuthenticateByName` requests in one page.
      autoSignInBudgetRef.current.reset(serverUrl)
      setStatus(
        query.trim()
          ? `Found ${items.length} matches for "${query}".`
          : `Loaded ${items.length} tracks from Jellyfin.`,
      )
      setSelectedTrack((prev: JellyfinAudioItem | null) => {
        // Whatever is loaded in the player stays highlighted, even if the new
        // page of results no longer contains it. Changing the selection here
        // would make the UI claim a song is playing that the audio element has
        // never loaded.
        const loadedTrack = playerTrackRef.current

        if (loadedTrack && prev && loadedTrack.Id === prev.Id) {
          return prev
        }

        if (!items.length) {
          return loadedTrack ?? null
        }

        if (!prev) {
          return items[0]
        }

        const stillVisible = items.find((item) => item.Id === prev.Id)
        return stillVisible ?? prev
      })
    } catch (error) {
      if (currentSearchId !== lastSearchIdRef.current) {
        return
      }

      // Jellyfin 12 revokes access tokens on logout and when legacy auth is
      // rejected, so a 401 means the stored session must be dropped instead of retried.
      if (error instanceof JellyfinApiError && error.isUnauthorized) {
        // The teardown bumps the search generation, so this request is dead to the
        // `finally` below: clear the spinner by hand.
        setIsLoadingTracks(false)
        // Dropping the token alone leaves a player holding a stream the server will
        // refuse: the shared teardown stops it, the queue, and the cached audio too.
        endLocalSession()
        // A Guest session can be signed straight back in; anything the visitor typed
        // cannot, and the form is where that answer has to come from.
        if (!autoSignInWithGuestCreds(serverUrl)) {
          setStatus(withPersistentErrorHint('This Jellyfin session is no longer valid. Please sign in again.'))
        }
        return
      }

      setStatus(withPersistentErrorHint(`Failed to load tracks: ${(error as Error).message}`))
    } finally {
      if (currentSearchId === lastSearchIdRef.current) {
        setIsLoadingTracks(false)
      }
    }
  }

  useEffect(() => {
    if (!isAuthenticated || !hasInitialShuffleLoaded) {
      return
    }

    const timer = window.setTimeout(() => {
      void loadTracks(search)
    }, 260)

    return () => window.clearTimeout(timer)
  }, [search, isAuthenticated, hasInitialShuffleLoaded])

  useEffect(() => {
    if (!isAuthenticated || hasInitialShuffleLoaded) {
      return
    }

    // eslint-disable-next-line react-hooks/set-state-in-effect
    setHasInitialShuffleLoaded(true)
    void handleShuffleView()
  }, [isAuthenticated, hasInitialShuffleLoaded])

  async function handleLogin(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    manualAuthRef.current = true
    const signedIn = await signInWith(serverUrl, username, password, ++authAttemptGenRef.current)
    if (!signedIn) {
      // The visitor's own submit failed, and the credentials in the form are the ones the
      // form ships with: pressing it again is the only thing left, so press it. The budget
      // is what stops a server that refuses Guest from being knocked on forever.
      autoSignInWithGuestCreds(serverUrl)
    }
  }

  /**
   * The sign-in the form's button performs, callable by the app itself.
   *
   * `attempt` is the caller's `authAttemptGenRef` value, captured before the request is
   * issued: a sign-in submission, an edit of the server URL, a Quick Connect request or a
   * sign-out all bump that counter, and nothing is published after it has moved. The token
   * is published together with the server that issued it and the user id that came back in
   * the same reply, so the pair can never disagree.
   */
  async function signInWith(
    baseUrl: string,
    user: string,
    pass: string,
    attempt: number,
  ): Promise<boolean> {
    setStatus('Authenticating against Jellyfin...')

    let result: Awaited<ReturnType<typeof authenticate>>
    try {
      result = await authenticate(baseUrl, user, pass)
    } catch (error) {
      if (attempt !== authAttemptGenRef.current) {
        return false
      }
      setStatus(withPersistentErrorHint(`Authentication failed: ${(error as Error).message}`))
      setToken('')
      setUserId('')
      return false
    }

    if (attempt !== authAttemptGenRef.current) {
      return false
    }

    setServerUrl(baseUrl)
    setToken(result.AccessToken)
    setUserId(result.User.Id)
    setUsername(result.User.Name)
    setStatus(`Welcome ${result.User.Name}. Loading tracks...`)
    // The budget refills only when the server has served the session this sign-in created
    // (see `loadTracks`): a server that signs the app in and then refuses the token it just
    // issued would otherwise loop — sign in, get a 401, sign in again, forever, because every
    // accepted `AuthenticateByName` refilled the allowance.
    await loadTracks(search, { token: result.AccessToken, userId: result.User.Id })
    return true
  }

  /**
   * Press the sign-in button for the visitor — but only with the credentials the form
   * ships with, and only with budget left.
   *
   * The form defaults to the username `Guest` with an empty password, and Jellyfin accepts
   * that for a password-less Guest account through `/Users/AuthenticateByName`. The
   * automatic path this app already had (`authenticateAsGuest`) asks `/Users/Public` first
   * and gives up when that list is empty, so a server that hides its users shows the sign-in
   * form to a visitor whose form would have worked. The budget is what keeps a server that
   * refuses Guest from being knocked on forever.
   */
  function autoSignInWithGuestCreds(baseUrl: string): boolean {
    const creds = credsRef.current
    if (!isDefaultGuestCreds(creds.username, creds.password)) {
      return false
    }
    const budget = autoSignInBudgetRef.current
    if (budget.exhausted(baseUrl)) {
      return false
    }
    budget.spend(baseUrl)
    // Bumping the generation is what makes this attempt the screen's owner: a guest round
    // trip that is still running, and a sign-in submitted while this one is in flight, both
    // check the counter and stand down. The visitor's own submit outranks this, always.
    void signInWith(baseUrl, GUEST_USERNAME, '', ++authAttemptGenRef.current)
    return true
  }

  useEffect(() => {
    let cancelled = false

    // Quick Connect is the auth path for SSO/password-less accounts.
    void isQuickConnectEnabled(serverUrl).then((enabled) => {
      if (!cancelled) {
        setQuickConnectAvailable(enabled)
      }
    })

    return () => {
      cancelled = true
    }
  }, [serverUrl])

  function stopQuickConnect(): void {
    quickConnectGenRef.current += 1

    if (quickConnectTimerRef.current) {
      window.clearTimeout(quickConnectTimerRef.current)
      quickConnectTimerRef.current = 0
    }
  }

  function endQuickConnect(message: string): void {
    stopQuickConnect()
    setQuickConnectCode('')
    setIsQuickConnectWaiting(false)
    setStatus(message)
  }

  async function waitForQuickConnect(
    baseUrl: string,
    secret: string,
    generation: number,
    deadline: number,
  ): Promise<void> {
    while (generation === quickConnectGenRef.current && Date.now() < deadline) {
      try {
        const state = await getQuickConnectState(baseUrl, secret)

        if (generation !== quickConnectGenRef.current) {
          return
        }

        if (state.Authenticated) {
          const result = await authenticateWithQuickConnect(baseUrl, secret)

          if (generation !== quickConnectGenRef.current) {
            return
          }

          stopQuickConnect()
          setQuickConnectCode('')
          setIsQuickConnectWaiting(false)
          setToken(result.AccessToken)
          setUserId(result.User.Id)
          setUsername(result.User.Name)
          setStatus(`Signed in as ${result.User.Name}. Loading tracks...`)
          await loadTracks(search, {
            token: result.AccessToken,
            userId: result.User.Id,
          })
          return
        }
      } catch (error) {
        if (generation !== quickConnectGenRef.current) {
          return
        }

        // 401/404 mean the code was denied or removed server side; anything else is transient.
        if (error instanceof JellyfinApiError && (error.status === 401 || error.status === 404)) {
          endQuickConnect('Quick Connect was declined, or the code expired.')
          return
        }
      }

      await new Promise<void>((resolve) => {
        quickConnectTimerRef.current = window.setTimeout(resolve, 3000)
      })
    }

    if (generation === quickConnectGenRef.current) {
      endQuickConnect('Quick Connect request expired. Start a new one for a fresh code.')
    }
  }

  async function handleQuickConnectStart(): Promise<void> {
    stopQuickConnect()
    manualAuthRef.current = true
    const generation = quickConnectGenRef.current
    // The code belongs to the server it was requested from, so pin it for the whole flow.
    const baseUrl = serverUrl

    setIsQuickConnectWaiting(true)
    setQuickConnectCode('')
    setStatus('Requesting a Quick Connect code...')

    try {
      const result = await initiateQuickConnect(baseUrl)

      if (generation !== quickConnectGenRef.current) {
        return
      }

      setQuickConnectCode(result.Code)
      setStatus(`Enter code ${result.Code} in the Jellyfin app you are signed into, then approve it.`)

      void waitForQuickConnect(baseUrl, result.Secret, generation, Date.now() + 4 * 60 * 1000)
    } catch (error) {
      if (generation === quickConnectGenRef.current) {
        endQuickConnect(`Quick Connect failed: ${(error as Error).message}`)
      }
    }
  }

  function handleQuickConnectCancel(): void {
    endQuickConnect('Quick Connect request cancelled.')
  }

  useEffect(() => stopQuickConnect, [])

  /**
   * Drop everything a signed-in session owns: playback, queue, library window, cached
   * audio, resume intent, OS media state, and the stored token. Shared by an explicit
   * sign-out and by the "the server rejected our token" paths — a revoked token leaves
   * a player that can only fail, and stopping at `setToken('')` is what makes a signed
   * out app keep playing a song the server can no longer serve.
   */
  function endLocalSession(): void {
    stopQuickConnect()
    // Any play that is still in flight (graph setup, a fetch, a resume) must stand
    // down: signing out is a newer command than starting audio.
    playCommandRef.current += 1
    // A library request that is still running belongs to the session being thrown
    // away. Publishing its result would repopulate the list, and the status line,
    // after the visitor is back at the sign-in form.
    lastSearchIdRef.current += 1
    // A guest sign-in that is still in flight belongs to the session being thrown
    // away; publishing its token would log the visitor straight back in.
    authAttemptGenRef.current += 1

    // The decoded stretch source and its copy belong to the session being thrown away.
    releaseBufferStretch()
    // So do the processed copy's Object URLs and its playhead mapping: a route left armed after
    // sign-out keeps a plan and a mapping that describe a song the app can no longer serve.
    releaseBakedRoute()
    setToken('')
    setUserId('')
    setTracks([])
    setQueue([])
    setSelectedTrack(null)
    setRandomTargetId(null)
    setIsPlaying(false)
    setCurrentTime(0)
    setDuration(0)
    setScrubberPeaks([])
    playerTrackRef.current = null
    finishedTrackRef.current = null
    lastPlayedTrackIdRef.current = null
    lastTitleKeyRef.current = null
    expectedDurationRef.current = 0
    earlyStreamRecoveryRef.current.clear()
    uncacheableTracksRef.current.clear()
    bufferingPauseRef.current = false
    reconnectSeekRef.current?.abort()
    reconnectPositionRef.current = null
    reconnectTargetRef.current = null
    lastEndHandledAtRef.current = 0
    endWatchRef.current = { lastTime: 0, stallCount: 0 }
    // Lyrics belong to the signed-in server and to the song, so they go with both.
    // The generation retires a fetch that is still on its way.
    lyricsGenRef.current += 1
    lyricsCacheRef.current = {}
    clearTrackLyrics()
    lastPlaybackActivityRef.current = 0
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem('jellyfindsp.queue')
    localStorage.removeItem('jellyfindsp.queueServerUrl')
    clearPreloadCache()

    const audio = audioRef.current
    if (audio) {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }
    playbackSourceRef.current = null
    clearBufferedTrackCache()

    // Same reason as in `finishPlayback`: `isPlaying` is often already false, so
    // the Media Session effect does not re-run and the OS would keep showing a
    // track from a session that no longer exists.
    playIntentRef.current = false
    engineRef.current.setResumeIntent(false)
    // The signed-out visualizer must not keep a finished session's song name on screen.
    vizRef.current?.clearTrackTitle()

    clearMediaTrack()
  }

  function handleLogout(): void {
    if (token) {
      // Revokes the access token so it cannot be replayed after signing out.
      void logoutSession(serverUrl, token)
    }

    endLocalSession()
    setStatus('Signed out from Jellyfin.')
  }

  function clearTrackLyrics(): void {
    vizRef.current?.clearLyrics()
    setLyricStatus('No track selected.')
    setLyricLine({ index: 0, total: 0, text: '', progress: 0 })
  }

  /**
   * Fetch a track's lyrics and hand them to the visualizer.
   *
   * `generation` is the calling selection's: the answer is published only while that
   * selection is still the newest one, so a slow reply for the song the visitor moved on
   * from cannot label the song that is playing now with somebody else's words. The same
   * generation is bumped by a sign-out, which is what stops a fetch outliving the session
   * it belongs to.
   *
   * Lyrics are a garnish: no sidecar, an unreadable item, a dead network — all of them
   * are a status line and no splat, never an error the visitor has to read. Results are
   * cached per server + track, because a `.lrc` read is one small request per song.
   */
  async function loadLyrics(track: JellyfinAudioItem, generation: number): Promise<void> {
    if (!token || !serverUrl) {
      return
    }

    const cacheKey = `${serverUrl}|${track.Id}`
    const cache = lyricsCacheRef.current
    let source = cache[cacheKey]

    if (source === undefined) {
      setLyricStatus(`Fetching lyrics: ${track.Name}…`)
      try {
        source = await fetchLyrics(serverUrl, track.Id, token, msFromTicks(track.RunTimeTicks) / 1000)
      } catch {
        // A transient failure stays eligible for a retry on the next selection.
      }
    }

    if (generation !== lyricsGenRef.current || playerTrackRef.current?.Id !== track.Id) {
      return
    }
    if (source !== undefined) {
      cache[cacheKey] = source
    }

    const lines = source?.lines ?? []

    if (!lines.length) {
      clearTrackLyrics()
      setLyricStatus(source
        ? 'The lyrics file for this track has nothing to sing.'
        : 'No lyrics on the server for this track.')
      return
    }

    // The schedule belongs to the TRACK, not to the playback command: a stream reconnect
    // of the same song reuses it, so the sing-along does not restart at the top of the
    // verse.
    vizRef.current?.setLyrics(lines, cacheKey)
    setLyricStatus(`${lines.length} ${lines.length === 1 ? 'line' : 'lines'} · ${
      source?.synthesized ? 'no timing in the file' : 'timed'}`)
  }

  async function seekReconnectedStream(
    audio: HTMLAudioElement,
    target: number,
    scrubAtSelection: number,
  ): Promise<boolean> {
    const controller = new AbortController()
    reconnectSeekRef.current = controller
    const events = ['loadedmetadata', 'durationchange', 'progress', 'loadeddata', 'canplay', 'seeked', 'error']
    let seekRequested = false
    try {
      return await new Promise<boolean>((resolve) => {
        const finish = (result: boolean) => {
          window.clearTimeout(deadline)
          controller.signal.removeEventListener('abort', cancel)
          for (const event of events) audio.removeEventListener(event, checkPosition)
          resolve(result)
        }
        const cancel = () => finish(false)
        const checkPosition = () => {
          if (controller.signal.aborted || audio.error || scrubSeqRef.current !== scrubAtSelection) {
            finish(false)
          } else if (target === 0 && !audio.seeking && audio.readyState >= 2 &&
            !audio.ended && readMediaTime(audio) < 0.05) {
            finish(true)
          } else if (seekRequested) {
            if (!audio.seeking && audio.readyState >= 2) {
              finish(!audio.ended && Math.abs(audio.currentTime - target) < 0.05)
            }
          } else if (audio.readyState >= 1 && !audio.seeking) {
            for (let i = 0; i < audio.seekable.length; i += 1) {
              if (audio.seekable.start(i) <= target && audio.seekable.end(i) > target) {
                if (!audio.ended && audio.readyState >= 2 && Math.abs(readMediaTime(audio) - target) < 0.05) {
                  finish(true)
                  return
                }
                seekRequested = writeMediaTime(audio, target)
                if (!seekRequested) {
                  finish(false)
                  return
                }
                break
              }
            }
            if (!seekRequested && audio.networkState === HTMLMediaElement.NETWORK_IDLE) {
              finish(false)
            }
          }
        }
        const deadline = window.setTimeout(cancel, RECONNECT_SEEK_TIMEOUT_MS)
        controller.signal.addEventListener('abort', cancel, { once: true })
        for (const event of events) audio.addEventListener(event, checkPosition)
        checkPosition()
      })
    } finally {
      if (reconnectSeekRef.current === controller) {
        reconnectSeekRef.current = null
      }
    }
  }

  function wasPlayAbortedByBufferPause(
    audio: HTMLAudioElement, error: unknown, command: number, pauseGeneration: number,
  ): boolean {
    // A restart or self-resume can clear the pause owner before the rejection arrives.
    return error instanceof DOMException && error.name === 'AbortError' && audio.error === null &&
      (scrubPauseCommandRef.current === command || bufferingPauseRef.current ||
        pauseGeneration !== bufferPauseGenerationRef.current)
  }

  async function handleSelectTrack(
    track: JellyfinAudioItem,
    options?: { startAtSec?: number; bypassCache?: boolean; isReconnect?: boolean },
  ): Promise<void> {
    const audio = audioRef.current
    if (!audio) {
      return
    }

    // This selection is now the newest playback command: everything the previous one
    // has queued up (a play after graph setup, a scrub resume) is stale from here on.
    const requestId = ++playCommandRef.current
    bufferingPauseRef.current = false
    reconnectSeekRef.current?.abort()
    setStatus((previous) => previous === BUFFERING_STATUS ? '' : previous)
    // A selection owns the element route, so a decoded copy belonging to another song is
    // dropped before the new source is wired (`setupForElement` hands the graph's entry back
    // to the element — a stale adoption must not sing under the new song). The SAME song
    // keeps its decode: a reconnect is a new command, not a new song.
    if (playerTrackRef.current?.Id !== track.Id) {
      releaseBufferStretch()
    }
    const startAtSec = options?.startAtSec ?? 0
    const bypassCache = options?.bypassCache ?? false
    const isReconnect = options?.isReconnect ?? false
    reconnectPositionRef.current = isReconnect ? startAtSec : null
    reconnectTargetRef.current = reconnectPositionRef.current
    if (isReconnect) {
      playIntentRef.current = true
      engineRef.current.setResumeIntent(true)
    }
    finishedTrackRef.current = null
    const previousTrackId = playerTrackRef.current?.Id ?? lastPlayedTrackIdRef.current
    lastPlayedTrackIdRef.current = track.Id
    // The title card's identity is decided here, synchronously: the key must belong to
    // THIS selection even if a reconnect of the same song, or a superseded play,
    // publishes it later. The identity token is the track ID plus the playback command,
    // so a single and its alternate take (same title and artist) each get a card, and
    // deliberately clicking the same song again re-runs the card — including "enable the
    // Title Card switch, then replay what is already playing", which a plain track-ID
    // dedupe swallowed forever. A reconnect of the same song is the same playback, so it
    // keeps the key the card already has and does not replay the words.
    const titleKey = isReconnect && previousTrackId === track.Id && lastTitleKeyRef.current
      ? lastTitleKeyRef.current
      : `${track.Id}#${requestId}`
    lastTitleKeyRef.current = titleKey

    // Lyrics travel with the track, so they are fetched here, next to the title card's
    // key. The generation is bumped for every selection: a late answer for the previous
    // song must never label the song that is playing now with somebody else's words.
    const lyricsGen = ++lyricsGenRef.current
    if (!isReconnect || previousTrackId !== track.Id) {
      clearTrackLyrics()
    }

    if (!isReconnect) {
      // A deliberate selection starts a fresh end cooldown. Recovery counts stay
      // with the track until sign-out, even if it is picked again or queued twice.
      lastEndHandledAtRef.current = 0
    }

    const sid = Math.random().toString(36).substring(2, 10)
    const streamUrl = buildStreamUrl(serverUrl, track.Id, token, userId, transcodingOptions, sid)
    setSelectedTrack(track)
    playerTrackRef.current = track
    expectedDurationRef.current = msFromTicks(track.RunTimeTicks) / 1000
    setDuration(expectedDurationRef.current)
    // The frozen-clock bookkeeping belongs to the previous playback.
    endWatchRef.current = { lastTime: 0, stallCount: 0 }
    pollWatchRef.current.lastTime = null
    lastPlaybackActivityRef.current = 0
    if (bypassCache) {
      // A truncated blob would cut the song short again.
      uncacheableTracksRef.current.add(track.Id)
    }

    const cachedPeaks = scrubberPeakCacheRef.current[track.Id]
    setScrubberPeaks(cachedPeaks ?? [])

    if (!cachedPeaks && !isReconnect) {
      void ensureWaveformCached(track.Id).then(() => {
        const refreshed = scrubberPeakCacheRef.current[track.Id]
        // A slow decode for the previous song can land after the visitor picked the
        // next one; publishing it then paints the new song's scrubber with the old
        // song's peaks.
        if (refreshed && playerTrackRef.current?.Id === track.Id) {
          setScrubberPeaks(refreshed)
        }
      })
    }

    if (cachingMode !== 'none' && !bufferedTrackUrlCacheRef.current[track.Id] &&
      !bypassCache && !uncacheableTracksRef.current.has(track.Id)) {
      setStatus(`Caching current track: ${track.Name}...`)
      void ensureTrackBuffered(track.Id)
    }

    const bufferedUrl = bypassCache || cachingMode === 'none' || uncacheableTracksRef.current.has(track.Id)
      ? undefined
      : bufferedTrackUrlCacheRef.current[track.Id]

    audio.crossOrigin = 'anonymous'
    audio.setAttribute('playsinline', 'true')
    const previousSource = playbackSourceRef.current
    audio.src = bufferedUrl ?? streamUrl
    playbackSourceRef.current = { trackId: track.Id, url: audio.src, command: null }
    audio.load()
    const replacedBlob = previousSource?.url.startsWith('blob:') && previousSource.url !== audio.src
      ? previousSource : null
    if (replacedBlob) evictCacheEntry(replacedBlob.trackId)
    if (bypassCache && replacedBlob?.trackId !== track.Id) evictCacheEntry(track.Id)
    if (replacedBlob || bypassCache) syncCachedTracksState()
    setIsPlaying(!audio.paused && !audio.ended && !audio.error)
    syncMediaTime(audio)
    clearMediaPosition()
    void loadLyrics(track, lyricsGen)
    applyPlaybackRateAndPitch(audio, bakedElementRate(processedRouteLive(), effectiveRate), preservePitch)

    if (requestId !== playCommandRef.current) {
      return
    }

    try {
      await engineRef.current.setupForElement(audio, {
        lowPassFrequency,
        lowPassQ,
        lowPassEnabled: isLowPassEnabled,
        lowPassClipGuardEnabled: isReduceClippingEnabled,
        filterMode,
        bandLowHz,
        bandHighHz,
        resonateEnabled: isResonateEnabled,
        resonateBlend,
        masterVolume,
        phaserEnabled: isPhaserEnabled,
        phaserMinFreq,
        phaserMaxFreq,
        phaserRate,
        phaserDepth,
        phaserFeedback,
        pitchStretchEnabled: stretchActive,
        pitchStretchRate: effectiveRate,
        isTranscoded: isTranscodingEnabled,
        isIOS: /iPad|iPhone|iPod/.test(navigator.userAgent),
      })
    } catch (error) {
      if (requestId !== playCommandRef.current) {
        return
      }
      // Without the graph there is no analyser and no output, so surface the
      // failure instead of leaving it as an unhandled rejection.
      const reason =
        error instanceof Error && error.message
          ? error.message
          : 'Unknown audio setup failure'
      setStatus(withPersistentErrorHint(`Audio setup failed: ${reason}`))
    }

    try {
      // Graph setup above is an await, so a Pause pressed while it ran lands here:
      // the newest command wins and this selection must not start audio.
      if (requestId !== playCommandRef.current) {
        return
      }

      while (isReconnect && reconnectTargetRef.current !== null) {
        const target = reconnectTargetRef.current
        const scrubAtSeek = scrubSeqRef.current
        const canResume = await seekReconnectedStream(audio, target, scrubAtSeek)
        if (requestId !== playCommandRef.current) {
          return
        }
        if (scrubAtSeek !== scrubSeqRef.current) {
          // The explicit seek took over while this confirmation was pending.
          continue
        }
        if (!canResume) {
          finishPlayback(`Stream could not resume ${track.Name} at ${formatDuration(target * 1000, '0:00')}.`)
          return
        }
        // The replacement owns its playhead and can now report its own end.
        reconnectPositionRef.current = null
        reconnectTargetRef.current = null
        lastEndHandledAtRef.current = 0
        syncMediaTime(audio)
        publishMediaPosition(audio)
      }

      // The tap that picked this track is the user activation iOS needs to allow
      // playback, and the graph setup above already spent time awaiting. Start the
      // element first and bring the AudioContext up alongside it, instead of awaiting
      // the resume and calling `play()` after the activation has aged out.
      playIntentRef.current = true
      engineRef.current.setResumeIntent(true)

      // The processed-copy route (iPhone/iPad Safari): the element plays the rendered copy, so
      // the app must NOT start the stream. Playing the stream while the first chunk renders is
      // precisely the second copy this route exists to remove. The route adopts the chunk that
      // carries this position and starts it, gated on the play intent and this command.
      if (prepareBakedRoute(track, requestId, msFromTicks(track.RunTimeTicks) / 1000, { startAtSec })) {
        // The source's command is stamped HERE, not after a play promise: the route owns the
        // element from this moment, and `reportTrackEnd` refuses any report whose source has no
        // command. Left null, every end of the song — the whole file's `ended`, a chunk seam, an
        // error — is silently dropped and the queue never advances.
        const bakedSource = playbackSourceRef.current
        if (bakedSource) bakedSource.command = requestId
        setStatus(bakedPreparingStatus(track.Name))
        publishSelectionStarted(track, titleKey, previousTrackId, requestId)
        return
      }

      // The rejection handler is attached the moment `play()` is called: awaiting the
      // context resume first leaves the play promise unobserved, and an autoplay
      // rejection landing in that window escapes as an unhandled rejection.
      const source = playbackSourceRef.current
      if (source) source.command = requestId
      if (pauseAtExplicitEnd(audio)) return
      const pauseGeneration = bufferPauseGenerationRef.current
      let playFailure: unknown = null
      const playRequest = audio.play().catch((error) => {
        playFailure = error
      })

      resumeAudioInBackground(engineRef.current)
      await playRequest

      // Selection, visitor pause, terminal end and sign-out all supersede this
      // command. Only the current command can publish the status and title card.
      if (requestId !== playCommandRef.current) {
        return
      }

      if (playFailure) {
        if (wasPlayAbortedByBufferPause(audio, playFailure, requestId, pauseGeneration)) {
          return
        }
        throw playFailure
      }
      if (!playedTrackIdsRef.current.has(track.Id)) {
        playedTrackIdsRef.current.add(track.Id)
        setSessionSongsPlayed((prev) => prev + 1)
        setTotalSongsPlayed((prev) => {
          const next = prev + 1
          totalSongsPlayedRef.current = next
          return next
        })
      }
      if (!bufferingPauseRef.current) {
        setStatus(`Now playing: ${track.Name}`)
      }

      // Write the song name onto the visualization with the key decided at selection
      // time. The visualizer ignores a repeat of the same key, so a stream reconnect of
      // the song that is already playing does not replay the words, while a deliberate
      // re-pick (a new command) runs the card again.
      vizRef.current?.setTrackTitle(track.Name ?? '', track.Artists?.join(', ') || track.Album || '', titleKey)

      // A new song is a good moment to move the milkdrop background on to the next
      // preset, so the visuals change with the music.
      if (previousTrackId && previousTrackId !== track.Id) {
        vizRef.current?.triggerRandomPreset()
      }
    } catch (error) {
      if (requestId !== playCommandRef.current) {
        return
      }
      if (isReconnect) {
        const checkpoint = reconnectTargetRef.current ?? readMediaTime(audio)
        finishPlayback(`Stream could not resume ${track.Name} at ${formatDuration(checkpoint * 1000, '0:00')}.`)
        return
      }
      const reason =
        error instanceof Error && error.message
          ? error.message
          : 'Unknown playback failure'
      setStatus(withPersistentErrorHint(`Playback failed: ${reason}`))
    }
  }

  /**
   * Publish the status, the title card and the stats for a selection that has started.
   *
   * The stream path runs this after the play promise resolves; the processed-copy route runs it at
   * selection, because the route owns the element from here and its first chunk can land at any
   * time (including after this function returns). Keeping it in one place is what stops the two
   * routes telling the song name, the preset and the play count differently.
   */
  function publishSelectionStarted(
    track: JellyfinAudioItem,
    titleKey: string,
    previousTrackId: string | null,
    command: number,
  ): void {
    if (command !== playCommandRef.current) {
      return
    }
    if (!playedTrackIdsRef.current.has(track.Id)) {
      playedTrackIdsRef.current.add(track.Id)
      setSessionSongsPlayed((prev) => prev + 1)
      setTotalSongsPlayed((prev) => {
        const next = prev + 1
        totalSongsPlayedRef.current = next
        return next
      })
    }
    if (!bufferingPauseRef.current) {
      setStatus(`Now playing: ${track.Name}`)
    }
    vizRef.current?.setTrackTitle(track.Name ?? '', track.Artists?.join(', ') || track.Album || '', titleKey)
    if (previousTrackId && previousTrackId !== track.Id) {
      vizRef.current?.triggerRandomPreset()
    }
  }

  function getSelectedIndex(): number {
    if (!selectedTrack) {
      return -1
    }

    return tracks.findIndex((track) => track.Id === selectedTrack.Id)
  }

  async function playTrackAtIndex(index: number): Promise<void> {
    if (index < 0 || index >= tracks.length) {
      return
    }

    await handleSelectTrack(tracks[index])
  }

  async function handlePrevTrack(): Promise<void> {
    const currentIndex = getSelectedIndex()

    if (currentIndex < 0) {
      // The playing song is outside the current library window, so there is no
      // index to step back from. Restart it rather than silently doing nothing.
      // A deliberate pause is preserved here, matching `handleRestartOrPrev`'s
      // own restart branch.
      const audio = audioRef.current
      if (audio && playerTrackRef.current) {
        restartMediaTime(audio)
      }
      return
    }

    if (currentIndex === 0) {
      return
    }

    await playTrackAtIndex(currentIndex - 1)
  }

  async function handleNextTrack(): Promise<void> {
    if (queue.length > 0) {
      await playNextInQueue()
      return
    }

    const currentIndex = getSelectedIndex()

    if (currentIndex < 0) {
      // Shuffle or search replaced the library window: fall back to the random
      // target so the transport keeps working.
      const fallbackTrack = randomTargetId
        ? tracks.find((item) => item.Id === randomTargetId)
        : undefined

      if (fallbackTrack) {
        await handleSelectTrack(fallbackTrack)
      }
      return
    }

    if (currentIndex >= tracks.length - 1) {
      // End of the visible window: the transport keeps working by jumping to the
      // random target, the same fallback the auto-advance uses. Returning here left
      // "next" dead at the last card while a random target was available.
      const fallbackTrack = randomTargetId
        ? tracks.find((item) => item.Id === randomTargetId)
        : undefined

      if (fallbackTrack && fallbackTrack.Id !== playerTrackRef.current?.Id) {
        await handleSelectTrack(fallbackTrack)
      }
      return
    }

    await playTrackAtIndex(currentIndex + 1)
  }

  async function handleRandomJump(): Promise<void> {
    if (!tracks.length) {
      return
    }

    const randomTrack =
      (randomTargetId && tracks.find((track) => track.Id === randomTargetId)) ||
      tracks[Math.floor(Math.random() * tracks.length)]

    if (!randomTrack) {
      return
    }

    await handleSelectTrack(randomTrack)
  }

  async function handleShuffleView(): Promise<void> {
    if (!isAuthenticated) {
      return
    }

    const windowSize = 220
    const maxStart = Math.max(0, totalTrackCount - windowSize)
    const randomStart = maxStart > 0 ? Math.floor(Math.random() * (maxStart + 1)) : 0

    await loadTracks(search, undefined, {
      startIndex: randomStart,
      limit: windowSize,
    })
  }

  const rebasePlaybackWatches = useCallback((audio: HTMLAudioElement): void => {
    endWatchRef.current = { lastTime: readMediaTime(audio), stallCount: 0 }
    pollWatchRef.current = { lastTime: null, rate: audio.playbackRate }
  }, [])

  const isExplicitSeekPosition = useCallback((position: number): boolean => {
    const seek = explicitSeekRef.current
    return seek !== null && seek.command === playCommandRef.current && seek.sequence === scrubSeqRef.current &&
      (position === seek.position || position === seek.requested)
  }, [])

  const pauseAtExplicitEnd = useCallback((audio: HTMLAudioElement): boolean => {
    const position = readMediaTime(audio)
    if (!isExplicitSeekPosition(position)) return false
    const endpoint = Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : getAuthoritativeDuration()
    if (!audio.ended && !(endpoint > 0 && position >= endpoint)) {
      return false
    }

    bufferingPauseRef.current = false
    scrubPauseCommandRef.current = null
    if (!audio.paused) {
      bufferPauseGenerationRef.current += 1
      audio.pause()
    }
    setIsPlaying(false)
    setStatus((previous) => previous === BUFFERING_STATUS ? '' : previous)
    return true
  }, [getAuthoritativeDuration, isExplicitSeekPosition])

  function acceptExplicitSeek(audio: HTMLAudioElement, target: number): number {
    const sequence = ++scrubSeqRef.current
    explicitSeekRef.current = {
      command: playCommandRef.current, sequence, requested: target, position: readMediaTime(audio),
      settling: audio.seeking,
    }
    rebasePlaybackWatches(audio)
    lastPlaybackActivityRef.current = 0
    if (reconnectTargetRef.current !== null) {
      reconnectPositionRef.current = null
      reconnectTargetRef.current = target
      reconnectSeekRef.current?.abort()
    }
    return sequence
  }

  function restartMediaTime(audio: HTMLAudioElement): void {
    if (!audio.hasAttribute('src') || !writeMediaTime(audio, 0)) return

    acceptExplicitSeek(audio, 0)
    const command = playCommandRef.current
    if (scrubPauseCommandRef.current === command) {
      scrubPauseCommandRef.current = null
      resumeAfterScrub(audio, command)
    }
  }

  function handleScrub(timeSec: number): void {
    const audio = audioRef.current
    if (!audio?.hasAttribute('src') || !Number.isFinite(timeSec)) {
      return
    }

    const maxTime = getAuthoritativeDuration()
    const clamped = Math.min(maxTime, Math.max(0, timeSec))
    if (!writeMediaTime(audio, clamped)) return

    const trackId = playerTrackRef.current?.Id
    const wasPlaying = !audio.paused
    const needsBufferedPause = Boolean(trackId && cachingMode !== 'none' &&
      !uncacheableTracksRef.current.has(trackId) && !bufferedTrackUrlCacheRef.current[trackId])
    // The command this scrub belongs to. Re-checked when the buffer arrives: the
    // resume below must not fire for a song the visitor paused, replaced, or signed
    // out of while the fetch was running.
    const command = playCommandRef.current
    // And its own place in the seek queue: several seeks on a paused, uncached song
    // all belong to the same playback command, so only the newest one may drive the
    // element once the blob shows up.
    const scrubSeq = acceptExplicitSeek(audio, clamped)
    if (pauseAtExplicitEnd(audio)) return
    // A scrub that paused the element for buffering hands its resume obligation to the
    // newest seek of the SAME command. Dragging the scrub bar over an uncached song
    // pauses it once and fires a seek per step: the first seek's continuation is
    // invalidated by the next one, and that next seek sees a paused element, so
    // without the hand-off the song ends up sitting paused at the last position.
    const inheritsBufferPause = scrubPauseCommandRef.current === command
    if (needsBufferedPause && wasPlaying) {
      scrubPauseCommandRef.current = command
      bufferPauseGenerationRef.current += 1
      audio.pause()
    }
    // The seek the element just accepted is the buffer's new anchor, at once: a `seeked`
    // event follows, but the scrubber's own pause decision above can land first, and a
    // mirror that lags the element by an event is a source playing from the old position.
    bufferStretchWatchRef.current(audio, true)

    if (!trackId) {
      return
    }

    if (!needsBufferedPause) {
      // Nothing to wait for. Only a seek inheriting a buffering pause has work left.
      if (inheritsBufferPause) {
        scrubPauseCommandRef.current = null
        resumeAfterScrub(audio, command)
      }
      return
    }

    void ensureTrackBuffered(trackId)
      .then(() => {
        if (audioRef.current !== audio || playerTrackRef.current?.Id !== trackId) {
          return
        }

        if (command !== playCommandRef.current) {
          return
        }

        if (scrubSeq !== scrubSeqRef.current) {
          return
        }

        // This download populates the cache for future selections. The active source
        // is still the original stream, so it can accept or clamp this retry itself.
        const target = Math.min(getAuthoritativeDuration(), clamped)
        if (audio.paused && !audio.seeking && Math.abs(readMediaTime(audio) - target) >= 0.05) {
          if (writeMediaTime(audio, target) && explicitSeekRef.current) {
            explicitSeekRef.current.position = readMediaTime(audio)
            explicitSeekRef.current.settling = audio.seeking
            rebasePlaybackWatches(audio)
          }
        }

        if (scrubPauseCommandRef.current === command) {
          scrubPauseCommandRef.current = null
          resumeAfterScrub(audio, command)
        }
      })
      .catch((error) => {
        console.warn('Scrub re-buffer failed:', error)
      })
  }

  /**
   * Finish a scrub that paused the element to let the buffer catch up: wake the
   * AudioContext and start the element together, and only if the visitor is still
   * asking for playback — a Pause pressed while the blob was downloading is a newer
   * command, and a play promise that lands after it must leave the song stopped.
   */
  function resumeAfterScrub(audio: HTMLAudioElement, command: number): void {
    if (!playIntentRef.current || command !== playCommandRef.current || reconnectTargetRef.current !== null ||
      pauseAtExplicitEnd(audio)) {
      return
    }

    // Play and pause events own isPlaying. A superseding command already controls
    // this shared element, including when the earlier play promise rejects.
    const source = playbackSourceRef.current
    if (source) source.command = command
    void audio.play().catch(() => {})
    void engineRef.current.resume()
  }

  const reportTrackEnd = useCallback((audio: HTMLAudioElement, tolerance = getEndTolerance(audio)): void => {
    const source = playbackSourceRef.current
    if (!source || source.command === null || source.url !== audio.currentSrc) return

    handleTrackEndedRef.current({
      source,
      command: source.command,
      seek: scrubSeqRef.current,
      position: readMediaTime(audio),
      tolerance,
    })
  }, [])

  // Media events can deliver a native end while background timers are throttled.
  // Only the poll compares its own samples to infer an end from a stopped clock.
  const inspectPlayback = useCallback((audio: HTMLAudioElement, fromPoll: boolean): void => {
    if (!playerTrackRef.current || reconnectTargetRef.current !== null) return

    const position = readMediaTime(audio)
    if (pauseAtExplicitEnd(audio)) return
    if (!bufferingPauseRef.current && audio.ended && position > 0) {
      reportTrackEnd(audio)
      return
    }

    const poll = pollWatchRef.current
    if (poll.rate !== audio.playbackRate) {
      if (fromPoll) rebasePlaybackWatches(audio)
      return
    }

    const watch = endWatchRef.current
    const advancing = position > watch.lastTime
    watch.lastTime = position
    if (bufferingPauseRef.current || audio.paused || audio.seeking || !playIntentRef.current) {
      watch.stallCount = 0
      if (fromPoll) poll.lastTime = null
      return
    }

    if (advancing) {
      lastPlaybackActivityRef.current = Date.now()
      const seek = explicitSeekRef.current
      if (seek && !seek.settling && !isExplicitSeekPosition(position)) explicitSeekRef.current = null
    }

    const totalDuration = getAuthoritativeDuration()
    if (totalDuration <= 0) return
    const elementDuration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0
    const endTolerance = getEndTolerance(audio)
    const elementKnowsItsLength = elementDuration > 0 && elementDuration >= totalDuration - endTolerance
    const bufferedAhead = getBufferedAhead(audio)

    // The near-end check runs from `timeupdate` AND from the poll. `timeupdate` is the
    // media-driven clock that keeps firing ~4x/second on a locked screen, while Chrome and
    // Safari clamp the interval to roughly one wake-up per minute — so a stream that never
    // fires `ended` is only ever advanced promptly from here. Entering the rate-scaled
    // window is necessary, not sufficient: the range containing the playhead must be out of
    // bytes too, and the position must not be one the app accepted from a user seek.
    if (!elementKnowsItsLength && totalDuration - position <= endTolerance &&
      bufferedAhead < BUFFER_AHEAD_SEC && !isExplicitSeekPosition(position)) {
      reportTrackEnd(audio, endTolerance)
      return
    }

    // The stalled-clock branch is the poll's alone: it counts the poll's own samples, and
    // `timeupdate` runs four times a second, which would turn a creeping clock into six
    // "stalled" seconds and end a song inside a buffer stall.
    if (!fromPoll) return
    const baseline = poll.lastTime
    poll.lastTime = position
    if (baseline === null || position !== baseline || audio.readyState < 2 || isExplicitSeekPosition(position)) {
      watch.stallCount = 0
      return
    }

    // A short duration estimate also needs evidence the transfer has stopped.
    const elementSaysFinished = elementDuration > 0 && position >= elementDuration - 0.75
    const terminal = bufferedAhead === 0 || audio.networkState === audio.NETWORK_IDLE || audio.error !== null
    if (elementSaysFinished && (elementKnowsItsLength ? !hasThinBuffer(audio) : terminal)) {
      watch.stallCount += 1
      if (watch.stallCount >= 6) reportTrackEnd(audio, endTolerance)
    } else {
      watch.stallCount = 0
    }
  }, [getAuthoritativeDuration, isExplicitSeekPosition, pauseAtExplicitEnd, rebasePlaybackWatches, reportTrackEnd])

  function finishPlayback(message: string): void {
    // Clearing the loaded track is what stops the fallback poll from re-firing
    // "ended" every second: `audio.ended` stays true until the src changes, and
    // without this the poll would auto-start playback again with no user action.
    finishedTrackRef.current = reconnectTargetRef.current === null ? playerTrackRef.current : null
    playerTrackRef.current = null
    // Terminal: a selection that is still in flight (a reconnect resolving late, a
    // play waiting on the context) is superseded, and must not start audio after
    // the list ran out.
    playCommandRef.current += 1
    bufferingPauseRef.current = false
    reconnectSeekRef.current?.abort()
    reconnectPositionRef.current = null
    reconnectTargetRef.current = null
    const audio = audioRef.current
    if (audio) {
      audio.pause()
      syncMediaTime(audio)
    }
    lyricsGenRef.current += 1
    clearTrackLyrics()
    lastEndHandledAtRef.current = 0
    endWatchRef.current = { lastTime: 0, stallCount: 0 }
    playIntentRef.current = false
    engineRef.current.setResumeIntent(false)
    // The stretch source belongs to the playback that just ended: stop it, hand the graph's
    // entry back to the element, and free the decoded copy.
    releaseBufferStretch()
    // Same for the processed copy: its Object URLs and its playhead mapping die with this playback.
    releaseBakedRoute()
    setIsPlaying(false)
    setStatus(message)

    // Reported directly because `isPlaying` is usually already false here, and
    // React bails out when state does not change — so the playbackState effect
    // would never re-run and the OS would keep showing a paused track that no
    // longer exists. Clear the track metadata at the same time.
    clearMediaTrack()
  }

  async function handleTrackEnded(evidence: EndEvidence): Promise<void> {
    const audio = audioRef.current
    if (!audio) {
      return
    }

    const track = playerTrackRef.current
    if (!track || reconnectTargetRef.current !== null || bufferingPauseRef.current || audio.seeking ||
      scrubPauseCommandRef.current === playCommandRef.current ||
      evidence.source !== playbackSourceRef.current || evidence.source.trackId !== track.Id ||
      evidence.source.url !== audio.currentSrc || evidence.source.url !== audio.src ||
      evidence.command !== playCommandRef.current || evidence.seek !== scrubSeqRef.current ||
      evidence.position <= 0 || isExplicitSeekPosition(evidence.position)) {
      return
    }

    // Automatic advance is for playback the visitor asked for. A pause, a logout and
    // the terminal end of the list all clear the play intent, and a player sitting
    // stopped must never start a song by itself — not when the transfer dies
    // mid-song, and not when a scrub lands on the media endpoint, where the browser
    // fires `ended` on the track that is loaded and stopped.
    if (!playIntentRef.current) {
      return
    }

    // A chunk is a file of its own, so the element fires `ended` at the end of every chunk. That is
    // the end of a FILE, not of the song: acting on it here would spend the track's reconnect budget
    // on every chunk boundary (and with a 6 s chunk, on a 3 s cooldown that is every second song).
    // `advanced` / `waiting` means the route has handed over to the next part, or is rendering it. On
    // the mesh there is one timeline, so an `ended` inside the song is the same question answered by
    // the route's own plan — and `boundary` is the only place that knows the difference.
    const baked = processedRef.current
    if (baked?.live) {
      if (baked.boundary(evidence.position) !== 'none') {
        return
      }
    }

    // The element event and the polling fallback can both report the same song
    // ending. Honouring both would skip a track and pop the queue twice, so one
    // song end is only acted on once per playback generation.
    const now = Date.now()
    if (now - lastEndHandledAtRef.current < END_HANDLING_COOLDOWN_MS) {
      return
    }
    lastEndHandledAtRef.current = now

    const playedSec = evidence.position
    const totalSec = getAuthoritativeDuration()

    // A progressive or transcoded stream can close long before the song is over.
    // Reconnect from the last playhead. The track's retry budget also covers
    // re-selections of that track during this session.
    //
    // Deliberately NO attempt to tell "the stream was truncated" apart from "the
    // metadata is longer than the real audio". On a progressive stream the
    // element's own `duration` is an estimate that tracks what it has buffered, so
    // a song cut at 220s of 300 and a complete 190s song inside a 200s metadata
    // entry both look like `currentTime ~= audio.duration < RunTimeTicks`. Any test
    // that suppressed the recovery in the second case would also suppress it in the
    // first — which is the exact bug this whole path exists to fix. Recovering when
    // the song really was over costs one extra transcode and a short pause before
    // advancing; not recovering costs the rest of the song.
    if (totalSec > 0 && totalSec - playedSec > evidence.tolerance) {
      const attempts = earlyStreamRecoveryRef.current.get(track.Id) ?? 0
      if (attempts >= MAX_END_RECONNECTS) {
        finishPlayback(`Stream ended early: ${track.Name}.`)
        return
      }
      earlyStreamRecoveryRef.current.set(track.Id, attempts + 1)
      setStatus(`Stream stopped at ${formatDuration(playedSec * 1000)} — resuming ${track.Name}...`)
      await handleSelectTrack(track, {
        startAtSec: playedSec,
        bypassCache: true,
        isReconnect: true,
      })
      return
    }

    if (queue.length > 0) {
      await playNextInQueue()
      return
    }

    const currentIndex = tracks.findIndex((item) => item.Id === track.Id)

    if (currentIndex >= 0) {
      const nextIndex = currentIndex + 1
      if (nextIndex < tracks.length) {
        await playTrackAtIndex(nextIndex)
        return
      }

      finishPlayback('Reached end of current list.')
      return
    }

    // Shuffle or search replaced the library window, so the song that was playing
    // has no "next" index. Continue to the random target instead of stopping dead.
    const fallbackTrack = randomTargetId
      ? tracks.find((item) => item.Id === randomTargetId)
      : undefined

    if (fallbackTrack) {
      await handleSelectTrack(fallbackTrack)
      return
    }

    finishPlayback('Reached end of current list.')
  }

  function scrubFromPointer(event: ReactMouseEvent<HTMLCanvasElement> | React.TouchEvent<HTMLCanvasElement>): void {
    const length = getAuthoritativeDuration()
    if (!audioRef.current?.hasAttribute('src') || length <= 0) {
      return
    }

    const canvas = event.currentTarget
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !canvas.offsetWidth || !canvas.clientWidth) {
      return
    }

    const clientX = 'touches' in event ? event.touches[0]?.clientX : event.clientX
    if (clientX === undefined) return

    // The canvas bitmap fills the content box inside the waveform border.
    const x = (clientX - rect.left) * canvas.offsetWidth / rect.width - canvas.clientLeft
    const ratio = Math.min(1, Math.max(0, x / canvas.clientWidth))
    handleScrub(ratio * length)
  }

  function centerSelectedCard(): void {
    const card = activeCardRef.current
    const wrap = carouselWrapRef.current

    if (!card || !wrap) {
      return
    }

    const cardRect = card.getBoundingClientRect()
    const wrapRect = wrap.getBoundingClientRect()
    const cardCenter = cardRect.top + cardRect.height / 2
    const wrapCenter = wrapRect.top + wrapRect.height / 2
    const delta = cardCenter - wrapCenter

    wrap.scrollTo({
      top: wrap.scrollTop + delta,
      behavior: 'smooth',
    })
  }

  useLayoutEffect(() => {
    const rafId = requestAnimationFrame(() => {
      centerSelectedCard()
    })

    return () => {
      cancelAnimationFrame(rafId)
    }
  }, [selectedTrack?.Id, tracks])

  useLayoutEffect(() => {
    const left = leftPanelRef.current
    const right = rightPanelRef.current
    if (!left || !right) {
      return
    }

    const syncRightMaxHeight = () => {
      const nextHeight = Math.ceil(left.getBoundingClientRect().height)
      if (nextHeight > 0) {
        right.style.maxHeight = `${nextHeight}px`
      }
    }

    syncRightMaxHeight()

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        syncRightMaxHeight()
      })
      observer.observe(left)
    }

    window.addEventListener('resize', syncRightMaxHeight)

    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', syncRightMaxHeight)
    }
  }, [])

  // Keep the audio-event listeners pointed at the current render's logic. Without
  // this the mount-only effect closes over the first render's `queue`, `tracks` and
  // `selectedTrack`, so auto-advance either did nothing or jumped to a stale track.
  // `useLayoutEffect`, not `useEffect`: React may paint (and answer a click) before a
  // passive effect runs, and a ref published there can still hand the mount-only
  // listeners the previous render's state.
  useLayoutEffect(() => {
    const session = waveformSessionRef.current
    if (session.serverUrl !== serverUrl || session.token !== token || session.cachingMode !== cachingMode) {
      for (const controller of session.requests) controller.abort()
      waveformSessionRef.current = { serverUrl, token, cachingMode, requests: new Set() }
    }
    handleTrackEndedRef.current = (evidence) => {
      void handleTrackEnded(evidence)
    }
    finishPlaybackRef.current = finishPlayback
    bufferStretchWatchRef.current = (audio, force) => {
      watchBufferStretch(audio, force)
    }
    // The knob values the render bakes, and the route's periodic job, both published per commit:
    // `timeupdate` runs from a mount-only effect, and the route outlives every render.
    dspSnapshotRef.current = currentDspSettings()
    bakedWatchRef.current = (audio) => {
      processedRef.current?.pump(readMediaTime(audio))
    }
    // The route's live facts, for the app-level probes and for the card's claims. Same rule as
    // `__bufferRoute`: the card says what the route reports, not what the DOM appears to show.
    window.__bakedRoute = {
      ...processedRef.current?.facts,
      status: bakedStatus,
      needed: bakedNeeded,
      playIntent: playIntentRef.current,
      command: playCommandRef.current,
      player: playerTrackRef.current?.Id ?? null,
      elementRate: audioRef.current?.playbackRate ?? null,
      elementVolume: audioRef.current?.volume ?? null,
      elementSeconds: audioRef.current ? readElementTime(audioRef.current) : null,
      mediaSeconds: audioRef.current ? readMediaTime(audioRef.current) : null,
      /**
       * The playhead, read NOW. `mediaSeconds` above is this render's value, and React renders are
       * not every sample: a probe that watches it measures React's cadence, and a chunk adoption
       * looks like a playhead jump. This function closes over the module-level mapping, which reads
       * the live route — the same call the labels, the scrubber, the lyric clock and the end checks
       * make, at the instant the caller asks.
       */
      liveMedia: () => (audioRef.current ? readMediaTime(audioRef.current) : 0),
    }
    // The route's facts, published for the app-level probes (`/tmp/opencode/pw/probe-buffer-app.cjs`).
    // Everything the card claims is derived from these, so a probe can tell a stale claim from a
    // live source instead of inferring it from the DOM.
    window.__bufferRoute = {
      live: isBufferStretchLive,
      active: bufferPlan.active,
      eligible: bufferPlan.eligible,
      needsRoute: bufferPlan.needsRoute,
      why: bufferPlan.why,
      trackId: bufferStretchRef.current.trackId,
      hasSource: bufferStretchRef.current.source !== null,
      hasBuffer: bufferStretchRef.current.buffer !== null,
      readyId: bufferReadyTrackId,
      refusedId: bufferRefusedTrackId,
      player: playerTrackRef.current?.Id ?? null,
      selected: selectedTrack?.Id ?? null,
      command: playCommandRef.current,
      playIntent: playIntentRef.current,
      rate: audioRef.current?.playbackRate ?? null,
      prepared: bufferPrepareRef.current,
    }
  })

  // Same ref trick for the memoized cards: always dispatch through the newest render's
  // `handleSelectTrack`, with the DSP, transcode and cache settings it sees.
  useLayoutEffect(() => {
    selectTrackRef.current = (track: JellyfinAudioItem) => {
      void handleSelectTrack(track)
    }
  })

  // The keyboard shortcuts live in a mount-only effect (they must not re-register on
  // every render), so the queue they drain is read through a ref: the queue changes
  // constantly and the effect's dependency list cannot follow it.
  const queueRef = useRef<JellyfinAudioItem[]>(queue)
  useEffect(() => {
    queueRef.current = queue
  })

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) {
      return
    }

    const updateCurrentTime = (): void => {
      syncMediaTime(audio)

      // Media-driven, so this is the end-detection path that survives background
      // timer throttling on iOS and Chrome. It never drives the frozen-clock counter
      // — that one is counted in one-second steps by the poll.
      inspectPlayback(audio, false)
      bufferStretchWatchRef.current(audio)
      // The processed-copy route follows the same media-driven clock the end detection uses: the
      // chunk boundary, the render-ahead, the whole-file swap and the memory eviction all hang off
      // `timeupdate`, which keeps firing ~4x/second on a locked screen.
      bakedWatchRef.current(audio)
    }

    const snapshot = () => syncMediaTime(audio)
    const updateDuration = (): void => {
      const length = audio.hasAttribute('src') ? getAuthoritativeDuration() : 0
      setDuration(length)
      snapshot()
    }
    const syncSeek = (event: Event): void => {
      rebasePlaybackWatches(audio)
      const seek = explicitSeekRef.current
      if (event.type === 'seeked' && seek?.settling && seek.command === playCommandRef.current &&
        seek.sequence === scrubSeqRef.current && !audio.seeking) {
        seek.position = readMediaTime(audio)
        seek.settling = false
        pauseAtExplicitEnd(audio)
      }
      snapshot()
      bufferStretchWatchRef.current(audio, event.type === 'seeked')
    }
    const syncRate = (): void => {
      rebasePlaybackWatches(audio)
      bufferStretchWatchRef.current(audio, true)
    }

    // Playback state is derived from what the element actually did, so the
    // transport, the playbar and the OS media keys can never disagree with it.
    const syncPlaybackState = (): void => {
      snapshot()
      setIsPlaying(audio.hasAttribute('src') && !audio.paused && !audio.ended && !audio.error)
      // play / playing / pause / emptied: the buffer mirrors the element, so every
      // transport transition is an anchor point.
      bufferStretchWatchRef.current(audio, true)
    }
    const handleVisibility = (): void => {
      if (!document.hidden) updateDuration()
    }
    const pauseForBuffering = (): void => {
      if (!playerTrackRef.current || !playIntentRef.current || reconnectTargetRef.current !== null ||
        audio.paused || audio.ended ||
        audio.currentTime <= 0 || audio.seeking || !hasThinBuffer(audio)) {
        return
      }
      // Keep the play command and intent alive. The element's pause event updates
      // both the transport indicator and the OS playback state.
      bufferingPauseRef.current = true
      bufferPauseGenerationRef.current += 1
      rebasePlaybackWatches(audio)
      audio.pause()
      setStatus(BUFFERING_STATUS)
    }
    const resumeWhenReady = (): void => resumeBufferedRef.current(audio)
    const handleEnded = (): void => {
      // `ended` is also delivered by a source the app has already moved on from: the
      // media end task that queues the event can still be running after auto-advance
      // has assigned the next track. A real end has the clock at the end of the song,
      // so a 0s report is that stale event — and acting on it restarts or skips the
      // track that has only just loaded.
      if (audio.ended && audio.currentTime > 0) {
        syncPlaybackState()
        if (!pauseAtExplicitEnd(audio) && !bufferingPauseRef.current) reportTrackEnd(audio)
      }
    }

    const handleError = (): void => {
      const track = playerTrackRef.current
      const source = playbackSourceRef.current
      if (!track || source?.trackId !== track.Id || source.url !== audio.src ||
        (audio.currentSrc && source.url !== audio.currentSrc)) {
        return
      }

      // A late `error` from a source that has already been superseded is routine:
      // the `ended`/`error` pair describing one ending arrives together, and by the
      // time the queued `error` runs, `playerTrackRef.current` is the NEXT track.
      // Reporting "Playback stopped: <the song that is now playing>" over the top of
      // "Now playing: …" is both wrong and permanent, because the status line has no
      // auto-clear. The element's own error state identifies the stale one: `load()`
      // clears the `MediaError`, while the spec's network-error steps set the code
      // BEFORE queuing the event — so a live failure is always non-null inside this
      // listener, and a superseded load has already nulled it.
      //
      // This bail also has to come BEFORE `setIsPlaying(false)`: the element that is
      // really playing is the new one, so clearing the flag here would leave the
      // transport and the OS media controls showing "paused" while audio continues.
      if (audio.error === null) {
        return
      }

      setIsPlaying(false)

      // Some truncated or unparseable progressive streams surface as an `error`
      // event (MEDIA_ERR_NETWORK / MEDIA_ERR_SRC_NOT_SUPPORTED) instead of `ended`.
      // Without this the player just sits paused on "Playback stopped" and the rest
      // of the song is lost, so route it through the same recovery path — the
      // per-track retry limit and end cooldown already bound it.
      //
      // Only for a stream that actually started. An error at 0s means the selection
      // itself failed (expired token, 404, unsupported container); reconnecting
      // that would walk the entire library one failing track at a time.
      const playedSec = readMediaTime(audio)

      // The element is paused by the time `error` arrives in EVERY case — a stream
      // death pauses it exactly the way the user does — so `audio.paused` cannot
      // tell the two apart. The playback clock can: a stream that died under us was
      // advancing seconds ago, while a song the visitor stopped has been still for
      // as long as they left it. Without this test, a server restart or a revoked
      // Object URL while paused would reconnect the track and start playing on its
      // own.
      const wasPlayingRecently = Date.now() - lastPlaybackActivityRef.current < 30_000

      // Reported before routing: if the routed call is swallowed by the end cooldown,
      // this is the only thing the visitor sees. When recovery does proceed,
      // `handleTrackEnded` overwrites it with the "resuming" line.
      setStatus(withPersistentErrorHint(`Playback stopped: ${track.Name}`))
      snapshot()
      const reconnectTarget = reconnectTargetRef.current
      if (reconnectTarget !== null) {
        // The source can fail before graph setup has reached the confirmation wait.
        if (playIntentRef.current) {
          const checkpoint = formatDuration(reconnectTarget * 1000, '0:00')
          finishPlaybackRef.current(`Stream could not resume ${track.Name} at ${checkpoint}.`)
        }
        return
      }

      if (!bufferingPauseRef.current && playedSec > 0 && wasPlayingRecently) {
        reportTrackEnd(audio)
        return
      }

      // Nothing is going to play from this source: an error at 0s is a failed
      // selection, and a stale error is not something to auto-resume. Drop the play
      // intent so the AudioContext is not kept armed for a dead stream.
      bufferingPauseRef.current = false
      playIntentRef.current = false
      engineRef.current.setResumeIntent(false)
    }

    audio.addEventListener('timeupdate', updateCurrentTime)
    audio.addEventListener('loadedmetadata', updateDuration)
    audio.addEventListener('durationchange', updateDuration)
    audio.addEventListener('seeking', syncSeek)
    audio.addEventListener('seeked', syncSeek)
    document.addEventListener('visibilitychange', handleVisibility)
    audio.addEventListener('ratechange', syncRate)
    audio.addEventListener('play', syncPlaybackState)
    audio.addEventListener('playing', syncPlaybackState)
    audio.addEventListener('pause', syncPlaybackState)
    audio.addEventListener('emptied', syncPlaybackState)
    audio.addEventListener('ended', handleEnded)
    audio.addEventListener('error', handleError)
    audio.addEventListener('waiting', pauseForBuffering)
    audio.addEventListener('stalled', pauseForBuffering)
    const recoveryEvents = ['canplay', 'loadeddata', 'progress', 'seeked']
    for (const event of recoveryEvents) audio.addEventListener(event, resumeWhenReady)

    // Fallback end detection for streams that never fire `ended` (iOS and
    // Jellyfin's progressive streams). `timeupdate` can also report a native
    // end, but only this interval supplies the stalled-clock samples.
    const endPoll = window.setInterval(() => {
      pauseForBuffering()
      resumeWhenReady()
      inspectPlayback(audio, true)
      // The fallback tick, for the background-tab case where `timeupdate` is clamped: a chunk that
      // has run out is followed here too.
      bakedWatchRef.current(audio)
    }, 1000)

    return () => {
      audio.removeEventListener('timeupdate', updateCurrentTime)
      audio.removeEventListener('loadedmetadata', updateDuration)
      audio.removeEventListener('durationchange', updateDuration)
      audio.removeEventListener('seeking', syncSeek)
      audio.removeEventListener('seeked', syncSeek)
      document.removeEventListener('visibilitychange', handleVisibility)
      audio.removeEventListener('ratechange', syncRate)
      audio.removeEventListener('play', syncPlaybackState)
      audio.removeEventListener('playing', syncPlaybackState)
      audio.removeEventListener('pause', syncPlaybackState)
      audio.removeEventListener('emptied', syncPlaybackState)
      audio.removeEventListener('ended', handleEnded)
      audio.removeEventListener('error', handleError)
      audio.removeEventListener('waiting', pauseForBuffering)
      audio.removeEventListener('stalled', pauseForBuffering)
      for (const event of recoveryEvents) audio.removeEventListener(event, resumeWhenReady)
      window.clearInterval(endPoll)
    }
  }, [getAuthoritativeDuration, inspectPlayback, pauseAtExplicitEnd, rebasePlaybackWatches, reportTrackEnd, syncMediaTime])

  useEffect(() => {
    const displayCanvas = backgroundWaveformRef.current
    const milkdropCanvas = milkdropCanvasRef.current
    if (!displayCanvas || !milkdropCanvas) return

    const viz = new Visualizer({
      engine: engineRef.current,
      displayCanvas,
      milkdropCanvas,
    })

    // Subscribe before the first frame so initialization and later changes arrive as snapshots.
    viz.setPresetListener((currentName, names) => setPresetState({ currentName, names }))
    viz.start()
    vizRef.current = viz

    if (import.meta.env.DEV) {
      // Dev-only handle: `__viz.setTrackTitle('Hotel California', 'Eagles')` from the
      // console drives the title card without a signed-in server, and
      // `__viz.selectPreset('...')` does the same for the queue.
      ;(window as unknown as Record<string, unknown>).__viz = viz
    }

    const onResize = () => viz.resize()
    window.addEventListener('resize', onResize)

    return () => {
      window.removeEventListener('resize', onResize)
      viz.dispose()
      vizRef.current = null
      if (import.meta.env.DEV) {
        delete (window as unknown as Record<string, unknown>).__viz
      }
    }
  }, [])

  useEffect(() => { vizRef.current?.setMode(vizMode) }, [vizMode])
  useEffect(() => { vizRef.current?.setWaveformColor(waveformColor) }, [waveformColor])
  useEffect(() => { vizRef.current?.setWaveformLineWidth(waveformLineWidth) }, [waveformLineWidth])
  useEffect(() => { vizRef.current?.setWaveformStyle(waveformStyle) }, [waveformStyle])
  useEffect(() => { vizRef.current?.setFullscreen(isFullscreenActive) }, [isFullscreenActive])
  useEffect(() => { vizRef.current?.setCharset(milkdropCharset) }, [milkdropCharset])
  useEffect(() => { vizRef.current?.setCellSize(milkdropCellSize) }, [milkdropCellSize])
  useEffect(() => { vizRef.current?.setUseAscii(milkdropUseAscii) }, [milkdropUseAscii])
  useEffect(() => { vizRef.current?.setAutoRamp(milkdropAutoRamp) }, [milkdropAutoRamp])
  useEffect(() => { vizRef.current?.setTheme(milkdropThemeId) }, [milkdropThemeId])
  useEffect(() => { vizRef.current?.setTrackTitleEnabled(milkdropTitleCard) }, [milkdropTitleCard])
  useEffect(() => { vizRef.current?.setLyricsEnabled(lyricsEnabled) }, [lyricsEnabled])
  useEffect(() => { vizRef.current?.setLyricsDensity(lyricsDensity / 100) }, [lyricsDensity])
  useEffect(() => { vizRef.current?.setLyricsFlip(lyricFlip) }, [lyricFlip])
  useEffect(() => { vizRef.current?.setLyricCase(lyricCase) }, [lyricCase])
  useEffect(() => {
    const cssFamily = asciiFontOptions.find((option) => option.id === asciiFontId)?.cssFamily ?? 'monospace'
    vizRef.current?.setAsciiFont(cssFamily)
  }, [asciiFontId])

  // The splat reveals against the playhead, and the `<audio>` element, its clock and
  // its generation races all belong to App — so the clock is handed over as a getter
  // once, and the visualizer never reaches for the element itself.
  useEffect(() => {
    const viz = vizRef.current
    viz?.setLyricClock(() => {
      const audio = audioRef.current
      if (!audio?.hasAttribute('src') || !playerTrackRef.current) return 0
      return reconnectPositionRef.current ?? readMediaTime(audio)
    })
    return () => viz?.setLyricClock(null)
  }, [])

  // Keep the ordinary card refresh modest and resample after the frame that sees
  // a seek or a return to the foreground.
  useEffect(() => {
    const audio = audioRef.current
    const refresh = (force: boolean) => {
      const progress = vizRef.current?.getLyricProgress()
      if (!progress) return
      setLyricLine((prev) => (
        !force && prev.index === progress.index
        && prev.total === progress.total
        && prev.text === progress.text
        && Math.abs(prev.progress - progress.progress) < 0.02
      ) ? prev : progress)
    }

    let frame = 0
    const refreshAfterFrame = () => {
      if (document.hidden) return
      window.cancelAnimationFrame(frame)
      // The visualizer and the event callback can be queued in either order.
      // Give the visualizer a frame before reading the line it rendered.
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          frame = 0
          if (!document.hidden) refresh(true)
        })
      })
    }
    const timer = window.setInterval(() => {
      if (!frame && !document.hidden) refresh(false)
    }, 250)
    audio?.addEventListener('seeked', refreshAfterFrame)
    document.addEventListener('visibilitychange', refreshAfterFrame)
    return () => {
      window.clearInterval(timer)
      window.cancelAnimationFrame(frame)
      audio?.removeEventListener('seeked', refreshAfterFrame)
      document.removeEventListener('visibilitychange', refreshAfterFrame)
    }
  }, [])

  const presetNames = presetState?.names
  const presetCount = presetNames?.length ?? 0
  const currentPresetName = presetState?.currentName ?? ''
  const presetQuery = presetSearch.trim().toLowerCase()
  const presetWindow = useMemo(
    () => presetNames ? buildPresetWindow(presetNames, presetNames.indexOf(currentPresetName)) : [],
    [presetNames, currentPresetName],
  )
  const presetMatches = useMemo(
    () => presetQuery && presetNames ? presetNames.filter((name) => name.toLowerCase().includes(presetQuery)) : [],
    [presetNames, presetQuery],
  )
  const presetRows = presetQuery
    ? presetMatches.slice(0, PRESET_SEARCH_LIMIT).map((name) => ({ name, label: '' }))
    : presetWindow

  useLayoutEffect(() => {
    if (presetQuery && presetListRef.current) {
      presetListRef.current.scrollTop = 0
    }
  }, [presetQuery])

  useLayoutEffect(() => {
    if (presetQuery || !isVizExpanded || (vizMode !== 'milkdrop' && vizMode !== 'lyrics') || !presetWindow.length) return

    const list = presetListRef.current
    const currentRow = list?.querySelector<HTMLButtonElement>('[aria-current="true"]')
    if (list && currentRow) {
      list.scrollTop = currentRow.offsetTop - (list.clientHeight - currentRow.offsetHeight) / 2
    }
  }, [isVizExpanded, vizMode, presetQuery, presetWindow])

  function clearPresetSearch(): void {
    setPresetSearch('')
    presetSearchRef.current?.focus()
  }

  function handlePickPreset(name: string): void {
    if (vizRef.current?.selectPreset(name)) {
      setPresetSearch('')
    }
  }

  useEffect(() => {
    if (isFullscreenActive) {
      document.body.classList.add('is-fullscreen')
    } else {
      document.body.classList.remove('is-fullscreen')
    }
    return () => document.body.classList.remove('is-fullscreen')
  }, [isFullscreenActive])

  useEffect(() => {
    // The lyrics mode draws the same butterchurn scene on the same canvas, so it owns
    // the same background rules.
    if (vizMode === 'milkdrop' || vizMode === 'lyrics') {
      document.body.classList.add('viz-milkdrop')
    } else {
      document.body.classList.remove('viz-milkdrop')
    }
    return () => document.body.classList.remove('viz-milkdrop')
  }, [vizMode])

  // Fullscreen hides the mouse once it has been still for a while; any movement
  // brings it straight back. See the `body.is-fullscreen.cursor-idle` rules in
  // index.css.
  useEffect(() => {
    if (!isFullscreenActive) {
      document.body.classList.remove('cursor-idle')
      return
    }

    let idleTimer = 0

    const wakeCursor = (): void => {
      document.body.classList.remove('cursor-idle')
      if (idleTimer) {
        window.clearTimeout(idleTimer)
      }
      idleTimer = window.setTimeout(() => {
        document.body.classList.add('cursor-idle')
      }, CURSOR_IDLE_MS)
    }

    wakeCursor()
    window.addEventListener('mousemove', wakeCursor)
    window.addEventListener('mousedown', wakeCursor)
    window.addEventListener('keydown', wakeCursor)

    return () => {
      if (idleTimer) {
        window.clearTimeout(idleTimer)
      }
      window.removeEventListener('mousemove', wakeCursor)
      window.removeEventListener('mousedown', wakeCursor)
      window.removeEventListener('keydown', wakeCursor)
      document.body.classList.remove('cursor-idle')
    }
  }, [isFullscreenActive])

  useEffect(() => {
    if (serverUrl) {
      localStorage.setItem('jellyfindsp.queue', JSON.stringify(queue))
      localStorage.setItem('jellyfindsp.queueServerUrl', serverUrl)
    }
  }, [queue, serverUrl])

  useEffect(() => {
    const settings = {
      masterVolume,
      isSpeedEnabled,
      speedPercent,
      adjustPitch,
      pitchStretchEnabled: isPitchStretchEnabled,
      isLowPassEnabled,
      isReduceClippingEnabled,
      lowPassFrequency,
      lowPassQ,
      filterMode,
      bandLowHz,
      bandHighHz,
      resonateEnabled: isResonateEnabled,
      resonateBlend,
      isPhaserEnabled,
      phaserMinFreq,
      phaserMaxFreq,
      phaserRate,
      phaserDepth,
      phaserFeedback,
      isSpeedExpanded,
      isLowPassExpanded,
      isQueueExpanded,
      isStatsExpanded,
      isTranscodingEnabled,
      transcodeBitrateKbps,
      transcodeContainer,
      transcodeProtocol,
      transcodeChannels,
      cachingMode,
      cacheLimitMb,
      isCacheLimitTextOnly,
      vizMode,
      isVizExpanded,
      waveformColor,
      waveformLineWidth,
      waveformStyle,
      milkdropCharset,
      milkdropCellSize,
      milkdropUseAscii,
      milkdropAutoRamp,
      milkdropThemeId,
      milkdropTitleCard,
      isLyricsExpanded,
      lyricsEnabled,
      lyricsDensity,
      lyricFlip,
      lyricCase,
      asciiFont: asciiFontId,
    }
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
  }, [
    masterVolume,
    isSpeedEnabled,
    speedPercent,
    adjustPitch,
    isPitchStretchEnabled,
    isLowPassEnabled,
    isReduceClippingEnabled,
    lowPassFrequency,
    lowPassQ,
    filterMode,
    bandLowHz,
    bandHighHz,
    isResonateEnabled,
    resonateBlend,
    isPhaserEnabled,
    phaserMinFreq,
    phaserMaxFreq,
    phaserRate,
    phaserDepth,
    phaserFeedback,
    isSpeedExpanded,
    isLowPassExpanded,
    isQueueExpanded,
    isStatsExpanded,
    isTranscodingEnabled,
    transcodeBitrateKbps,
    transcodeContainer,
    transcodeProtocol,
    transcodeChannels,
    cachingMode,
    cacheLimitMb,
    isCacheLimitTextOnly,
    vizMode,
    isVizExpanded,
    waveformColor,
    waveformLineWidth,
    waveformStyle,
    milkdropCharset,
    milkdropCellSize,
    milkdropUseAscii,
    milkdropAutoRamp,
    milkdropThemeId,
    milkdropTitleCard,
    isLyricsExpanded,
    lyricsEnabled,
    lyricsDensity,
    lyricFlip,
    lyricCase,
    asciiFontId,
  ])

  useEffect(() => {
    persistStats(totalDataBytes, totalSongsPlayed)
  }, [totalDataBytes, totalSongsPlayed])

  useEffect(() => {
    const previousMode = previousCachingModeRef.current
    if (previousMode === cachingMode) {
      return
    }

    previousCachingModeRef.current = cachingMode
    // The mode change is a settings change, not a reason to cut the song that is
    // playing: its Object URL stays alive until its source is replaced.
    clearPreloadCache()
    clearBufferedTrackCache(playbackSourceRef.current?.trackId ?? playerTrackRef.current?.Id ?? null)

    if (selectedTrack && token && userId) {
      void ensureTrackBuffered(selectedTrack.Id)
    }
  }, [cachingMode, selectedTrack, token, userId])

  useEffect(() => {
    pruneBufferedCache()
  }, [cacheLimitMb, cachingMode, queue, selectedTrack?.Id, randomTargetId])

  useEffect(() => {
    const scrubberCanvas = scrubberCanvasRef.current
    if (!scrubberCanvas) {
      return
    }

    const scrubberCtx = scrubberCanvas.getContext('2d')
    if (!scrubberCtx) {
      return
    }

    let rafId = 0

    const syncCanvasSize = (canvas: HTMLCanvasElement): { width: number; height: number } => {
      const width = canvas.clientWidth
      const height = canvas.clientHeight

      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width
        canvas.height = height
      }

      return { width, height }
    }

    const draw = (): void => {
      const size = syncCanvasSize(scrubberCanvas)
      if (!size.width || !size.height) {
        rafId = requestAnimationFrame(draw)
        return
      }

      scrubberCtx.fillStyle = 'rgba(8, 16, 31, 0.88)'
      scrubberCtx.fillRect(0, 0, size.width, size.height)

      const localDuration = getAuthoritativeDuration()
      const audio = audioRef.current
      const progress = audio?.hasAttribute('src') && localDuration > 0
        ? Math.min(1, readMediaTime(audio) / localDuration)
        : 0
      const peaks = scrubberPeaks.length ? scrubberPeaks : new Array(160).fill(0.18)
      const barCount = peaks.length
      const barStride = size.width / barCount
      const barGap = Math.min(1, barStride / 2)
      const progressX = progress * size.width

      for (let i = 0; i < barCount; i += 1) {
        const peak = peaks[i] ?? 0
        const barHeight = Math.max(2, peak * (size.height - 4))
        const x = i * barStride
        const y = (size.height - barHeight) / 2
        const barWidth = i === barCount - 1 ? size.width - x : barStride - barGap
        const playedWidth = Math.min(barWidth, Math.max(0, progressX - x))

        scrubberCtx.fillStyle = 'rgba(214, 223, 236, 0.72)'
        scrubberCtx.fillRect(x + playedWidth, y, barWidth - playedWidth, barHeight)
        if (playedWidth > 0) {
          scrubberCtx.fillStyle = 'rgba(255, 159, 47, 0.95)'
          scrubberCtx.fillRect(x, y, playedWidth, barHeight)
        }
      }

      rafId = requestAnimationFrame(draw)
    }

    rafId = requestAnimationFrame(draw)

    return () => {
      cancelAnimationFrame(rafId)
    }
  }, [getAuthoritativeDuration, scrubberPeaks])

  useEffect(() => {
    if (!tracks.length) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setRandomTargetId(null)
      return
    }

    const pool = tracks.filter((track) => track.Id !== selectedTrack?.Id)
    if (!pool.length) {
      setRandomTargetId(null)
      return
    }

    const candidate = pool[Math.floor(Math.random() * pool.length)]
    setRandomTargetId(candidate.Id)
  }, [selectedTrack?.Id, tracks])

  useEffect(() => {
    if (!token || !selectedTrack || !tracks.length) {
      return
    }

    if (cachingMode === 'none') {
      clearPreloadCache()
      return
    }

    const currentIndex = tracks.findIndex((track) => track.Id === selectedTrack.Id)
    if (currentIndex < 0) {
      return
    }

    const keepIds = new Set<string>()
    const preloadTimer = window.setTimeout(() => {
      const enqueuePreload = (trackId: string) => {
        keepIds.add(trackId)

        // Buffer first, then warm the element from the blob. Preloading straight
        // from the stream URL opened an extra Jellyfin transcode job for every
        // queued track, which starved the track that was actually playing and made
        // it stall and end early.
        void ensureTrackBuffered(trackId).then(() => {
          const objectUrl = bufferedTrackUrlCacheRef.current[trackId]
          if (!objectUrl || preloadAudioCacheRef.current[trackId]) {
            return
          }

          const preloadAudio = new Audio()
          preloadAudio.preload = 'auto'
          preloadAudio.src = objectUrl
          preloadAudio.load()
          preloadAudioCacheRef.current[trackId] = preloadAudio
        }).catch((error) => {
          // `ensureTrackBuffered` resolves on failure by design; this catches an
          // exception from the warm-up itself so it cannot escape unobserved.
          console.warn('Preload warm-up failed:', error)
        })

        void ensureWaveformCached(trackId)
      }

      if (cachingMode === 'queue-nearby' || cachingMode === 'queue-nearby-random') {
        const track = tracks[currentIndex + 1]
        if (track) {
          enqueuePreload(track.Id)
        }
      }

      if (cachingMode === 'queue-nearby-random' && randomTargetId) {
        enqueuePreload(randomTargetId)
      }

      for (const queuedTrack of queue.slice(0, 6)) {
        enqueuePreload(queuedTrack.Id)
      }

      if (randomTargetId && cachingMode === 'queue-nearby-random') {
        keepIds.add(randomTargetId)
      }

      for (const [id, cachedAudio] of Object.entries(preloadAudioCacheRef.current)) {
        if (keepIds.has(id) || !cachedAudio) {
          continue
        }
        cachedAudio.pause()
        cachedAudio.removeAttribute('src')
        delete preloadAudioCacheRef.current[id]
      }
    }, 1000)

    return () => window.clearTimeout(preloadTimer)
  }, [selectedTrack?.Id, randomTargetId, tracks, queue, serverUrl, token, userId, transcodingOptions, cachingMode])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      const target = event.target as HTMLElement | null
      const isTypingTarget =
        target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable

      if (isTypingTarget) {
        return
      }

      if (event.defaultPrevented) {
        // A focused Knob handles ArrowUp/ArrowDown itself; without this guard an
        // arrow key on the Speed knob also skipped to the next track.
        return
      }

      if (event.key === 'F11') {
        event.preventDefault()
        return
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault()
        // Through the actions ref: this effect is mount-only, so calling the handler
        // directly would use the queue/tracks from the render that first installed it.
        void mediaActionsRef.current.prev()
      }

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        void mediaActionsRef.current.next()
      }
    }

    window.addEventListener('keydown', onKeyDown)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
    // The actions ref is reassigned by a dependency-less effect on every render, so
    // the shortcuts always act on the current queue, library window and selection.
  }, [])

  // The OS transport handlers read the latest actions from a ref. Position
  // updates leave the registrations alone, and play and pause are separate actions.
  useLayoutEffect(() => {
    resumeBufferedRef.current = (audio) => {
      void resumeBufferedPlayback(audio)
    }
    mediaActionsRef.current = {
      play: () => {
        void startPlayback()
      },
      pause: () => {
        stopPlayback()
      },
      prev: () => {
        void handleRestartOrPrev()
      },
      next: () => {
        void handleNextTrack()
      },
    }
  })

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
      return
    }

    const mediaSession = navigator.mediaSession
    const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => mediaActionsRef.current.play()],
      ['pause', () => mediaActionsRef.current.pause()],
      ['previoustrack', () => mediaActionsRef.current.prev()],
      ['nexttrack', () => mediaActionsRef.current.next()],
    ]
    // The library may highlight a track before the player has received a source.
    // Use the track assigned to the player for Media Session metadata.
    const mediaTrack = playerTrackRef.current

    try {
      mediaSession.metadata = mediaTrack ? new MediaMetadata({
        title: mediaTrack.Name,
        artist: mediaTrack.Artists?.join(', ') || 'Unknown artist',
        album: mediaTrack.Album || 'Jellyfin Library',
        artwork: [
          {
            // The URL builder asks Jellyfin for 280x280; advertising 512x512 for it is
            // a lie the OS believes, so the sizes match what the endpoint returns.
            src: buildImageUrl(serverUrl, mediaTrack.Id, token),
            sizes: '280x280',
            type: 'image/jpeg',
          },
          {
            // Shipped fallback: Jellyfin has no Primary image for a lot of items, and
            // a lock screen with no artwork looks broken.
            src: `${window.location.origin}/icons/artwork-512.png`,
            sizes: '512x512',
            type: 'image/png',
          },
        ],
      }) : null
    } catch {
      // Some implementations expose only part of the Media Session API.
    }

    try {
      mediaSession.playbackState = mediaTrack ? (isPlaying ? 'playing' : 'paused') : 'none'
    } catch {
      // An unsupported state must not prevent registering the actions.
    }
    const setAction = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        mediaSession.setActionHandler(action, handler)
      } catch {
        // An unsupported action must not prevent the other actions.
      }
    }
    for (const [action, handler] of actions) setAction(action, handler)

    return () => {
      for (const [action] of actions) setAction(action, null)
    }
  }, [selectedTrack, isPlaying, serverUrl, token])

  const publishMediaPosition = useCallback((audio: HTMLAudioElement): void => {
    const session = navigator.mediaSession
    if (!session?.setPositionState || !audio.hasAttribute('src') || !playerTrackRef.current ||
      audio.readyState < 1 || reconnectTargetRef.current !== null) {
      return
    }
    const position = readMediaTime(audio)
    const length = Math.max(getAuthoritativeDuration(), position)
    if (length <= 0) return

    const duration = audio.readyState < 3 ? Math.min(length, Math.max(60, position)) : length
    const playbackRate = audio.playbackRate
    try {
      session.setPositionState({
        duration,
        position,
        ...(playbackRate > 0 && playbackRate <= 1 ? { playbackRate } : {}),
      })
    } catch {
      // A rejected position state must never interrupt playback.
    }
  }, [getAuthoritativeDuration])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !navigator.mediaSession?.setPositionState) return

    const publishPosition = () => publishMediaPosition(audio)
    const handleVisibility = () => {
      if (!document.hidden) publishPosition()
    }
    const events = ['timeupdate', 'loadedmetadata', 'durationchange', 'seeked', 'canplay',
      'waiting', 'stalled', 'ratechange', 'pause', 'playing', 'ended', 'error']
    for (const event of events) audio.addEventListener(event, publishPosition)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      for (const event of events) audio.removeEventListener(event, publishPosition)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [publishMediaPosition])

  useEffect(() => {
    // iOS can interrupt an unset audio session. Playback is the platform hint
    // that this app intends to keep audible media running in the background.
    if ('audioSession' in navigator) {
      try {
        const audioSession = navigator.audioSession as { type: string } | undefined
        if (audioSession) {
          audioSession.type = 'playback'
        }
      } catch {
        // Audio Session is optional and its implementation varies by browser.
      }
    }

    const handleVisibilityChange = () => {
      if (!document.hidden && playIntentRef.current) {
        void engineRef.current.resume()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [])

  useLayoutEffect(() => {
    masterVolumeRef.current = masterVolume
    credsRef.current = { username, password }
  })

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    // The 32-bit window, never the 8-bit one: `getByteTimeDomainData` rounds to 1/127, so a
    // 55 Hz low-pass at 0.5x reads as exact 128s on a RUNNING context (measured: 17 of 17
    // windows in Chromium with the app's own defaults). The rule lives in `lib/graphHealth.ts`
    // where it is testable; this effect owns the clock, the gates and the graph.
    let samples = new Float32Array(0)
    let lastPosition: number | null = null
    let lastCommand = playCommandRef.current
    const watch = createGraphHealthWatch()
    const resetObservation = () => {
      lastPosition = null
      watch.reset()
    }

    const timer = window.setInterval(() => {
      if (document.hidden || !playIntentRef.current || !playerTrackRef.current ||
        reconnectTargetRef.current !== null || bufferingPauseRef.current ||
        audio.paused || audio.ended || audio.error || audio.seeking ||
        audio.readyState < 2 || hasThinBuffer(audio) ||
        masterVolumeRef.current <= 0 || audio.muted || audio.volume === 0) {
        resetObservation()
        return
      }

      const engine = engineRef.current
      const analyser = engine.getAnalyserNode()
      if (!analyser) {
        resetObservation()
        return
      }

      const command = playCommandRef.current
      const position = readMediaTime(audio)
      const advancing = command === lastCommand && lastPosition !== null && position > lastPosition
      lastCommand = command
      lastPosition = position
      if (samples.length !== analyser.fftSize) samples = new Float32Array(analyser.fftSize)
      if (!advancing || !engine.getFloatWaveformData(samples)) {
        // No clock movement, or no analyser to ask: nothing to conclude, and the run is stale.
        watch.reset()
        return
      }

      const verdict = watch.observe({
        samples,
        // The context's OWN answer is what separates the failure from a quiet song. A suspended,
        // interrupted (WebKit) or never-resumed (Gecko) context is the case `forceBypass` fixes.
        contextRunning: !engine.isContextParked(),
        advancing,
      })

      if (verdict.action === 'clear' && engine.isBypassEngaged()) {
        engine.clearBypass()
        setStatus((previous) => previous === SILENT_GRAPH_STATUS ? '' : previous)
      } else if (verdict.action === 'bypass' && !engine.isBypassEngaged()) {
        engine.forceBypass('The audio context stopped running while the media clock advanced.')
        setStatus(SILENT_GRAPH_STATUS)
      }
    }, SILENT_GRAPH_SAMPLE_MS)

    const resetEvents = ['pause', 'seeking', 'waiting', 'emptied']
    for (const event of resetEvents) audio.addEventListener(event, resetObservation)
    document.addEventListener('visibilitychange', resetObservation)
    return () => {
      window.clearInterval(timer)
      for (const event of resetEvents) audio.removeEventListener(event, resetObservation)
      document.removeEventListener('visibilitychange', resetObservation)
    }
  }, [])

  // The engine only resumes a suspended AudioContext while a play intent is live, so
  // the intent is stated by the play/pause paths themselves (see `playIntentRef`) and
  // not derived from `isPlaying`: the element's own `pause` event fires for OS
  // interruptions, which are exactly the cases that need resuming afterwards.

  async function resumeBufferedPlayback(audio: HTMLAudioElement): Promise<void> {
    if (!bufferingPauseRef.current || !playerTrackRef.current || !playIntentRef.current ||
      reconnectTargetRef.current !== null || audio.error || audio.ended || audio.seeking || audio.readyState < 2 ||
      hasThinBuffer(audio) || pauseAtExplicitEnd(audio)) {
      return
    }

    const command = playCommandRef.current
    bufferingPauseRef.current = false
    rebasePlaybackWatches(audio)
    try {
      applyPlaybackRateAndPitch(audio, bakedElementRate(processedRouteLive(), effectiveRate), preservePitch)
      const pauseGeneration = bufferPauseGenerationRef.current
      const playRequest = audio.play().catch((error: unknown) => error)
      resumeAudioInBackground(engineRef.current)
      const failure = await playRequest
      if (command !== playCommandRef.current) {
        return
      }
      if (failure) {
        if (wasPlayAbortedByBufferPause(audio, failure, command, pauseGeneration)) {
          return
        }
        throw failure
      }

      if (!bufferingPauseRef.current) {
        setStatus((previous) => previous === BUFFERING_STATUS ? '' : previous)
      }
    } catch {
      if (command === playCommandRef.current) {
        setStatus(withPersistentErrorHint('Click Play to resume audio playback.'))
      }
    }
  }

  async function startPlayback(): Promise<void> {
    const audio = audioRef.current
    const loadedTrack = playerTrackRef.current
    const finishedTrack = finishedTrackRef.current
    const track = loadedTrack ?? finishedTrack ?? selectedTrack
    if (!audio || !track) return

    const reconnectTarget = reconnectTargetRef.current
    if (reconnectTarget !== null && loadedTrack) {
      if (!playIntentRef.current) {
        setStatus(`Resuming ${loadedTrack.Name} at ${formatDuration(reconnectTarget * 1000, '0:00')}...`)
        await handleSelectTrack(loadedTrack, { startAtSec: reconnectTarget, bypassCache: true, isReconnect: true })
      }
      return
    }

    // A scrub already owns the pending resume for this command.
    if (playIntentRef.current && scrubPauseCommandRef.current === playCommandRef.current) return

    // A Play tap takes over from the buffering auto-resume before starting its
    // command. The old owner must never resume this newer play.
    if (bufferingPauseRef.current) {
      bufferingPauseRef.current = false
      setStatus((previous) => previous === BUFFERING_STATUS ? '' : previous)
    }

    // Nothing usable is loaded in the element. Two cases: `loadTracks` highlights
    // `items[0]` without the user ever pressing Play, and a selection that failed
    // outright (401, 404, unsupported container) leaves the element in `MEDIA_ERR`
    // with the poisoned src still in place. Select the track properly in both —
    // a fresh selection re-runs `load()`, which clears the `MediaError`, with a new
    // PlaySessionId. Calling `play()` on an empty or errored element only rejects,
    // and the catch below would blame it on the autoplay unlock.
    const source = playbackSourceRef.current
    if (!source || audio.currentSrc !== source.url || source.trackId !== track.Id || audio.error ||
      (!loadedTrack && !finishedTrack)) {
      await handleSelectTrack(track)
      return
    }

    // `finishPlayback` clears the loaded-track ref, yet the element still holds
    // this song and the playbar still offers Play. Re-adopt it: without this the
    // replay runs to the end and its `ended` is dropped by the null-track bail in
    // `handleTrackEnded`, so auto-advance stays dead until the user picks a track.
    //
    // Only when the element actually has a source. `loadTracks` can select
    // `items[0]` for a track that was never loaded, and adopting that would leave
    // `playerTrackRef` falsely populated — which reports a paused track to the OS,
    // protects a blob that does not exist, and disarms the null-track bail.
    if (!playerTrackRef.current && finishedTrack) {
      playerTrackRef.current = finishedTrack
      finishedTrackRef.current = null
      lastPlayedTrackIdRef.current = finishedTrack.Id
      void loadLyrics(finishedTrack, ++lyricsGenRef.current)
    }

    const command = ++playCommandRef.current
    source.command = command
    rebasePlaybackWatches(audio)

    // The processed-copy route: a Play press is a NEW command, and the route's own play gate
    // compares the command it was armed under against the live one. Re-stamp it, then hand the
    // position to the route — it adopts the chunk carrying that position and starts it (or keeps
    // rendering and starts it the moment the bytes land, which is what makes a Play press during
    // the fast start land on the song instead of doing nothing).
    const baked = processedRef.current?.active
    if (bakedNeeded && baked && baked.ownedTrackId === track.Id) {
      baked.adoptCommand(command)
      playIntentRef.current = true
      engineRef.current.setResumeIntent(true)
      if (baked.requestPlay(readMediaTime(audio))) {
        return
      }
      setStatus(bakedPreparingStatus(track.Name))
      return
    }
    if (!audio.paused && !audio.ended) {
      playIntentRef.current = true
      engineRef.current.setResumeIntent(true)
      return
    }

    // iOS ties the autoplay unlock to the user gesture, and this path runs inside a
    // tap. Awaiting the AudioContext resume *first* spends that activation on an async
    // hop, and the `play()` that follows can arrive after it expires. Start the resume
    // and the element together, then wait for the element's result.
    try {
      playIntentRef.current = true
      engineRef.current.setResumeIntent(true)
      applyPlaybackRateAndPitch(audio, bakedElementRate(processedRouteLive(), effectiveRate), preservePitch)
      const pauseGeneration = bufferPauseGenerationRef.current
      let playFailure: unknown = null
      const playRequest = audio.play().catch((error) => {
        playFailure = error
      })
      resumeAudioInBackground(engineRef.current)

      await playRequest
      if (command !== playCommandRef.current) {
        return
      }

      if (playFailure) {
        if (wasPlayAbortedByBufferPause(audio, playFailure, command, pauseGeneration)) {
          return
        }
        throw playFailure
      }
    } catch {
      if (command === playCommandRef.current) {
        setStatus(withPersistentErrorHint('Click the page once to unlock audio playback.'))
      }
    }
  }

  function stopPlayback(): void {
    const audio = audioRef.current
    if (!audio) {
      return
    }

    // The pause is a command, and it outranks whatever play is still in flight: a
    // selection awaiting graph setup, a scrub awaiting its buffer, a pending play
    // request. Each of those re-checks this counter and stands down.
    playCommandRef.current += 1
    bufferingPauseRef.current = false
    reconnectPositionRef.current = null
    reconnectSeekRef.current?.abort()
    if (reconnectTargetRef.current !== null) {
      setStatus('Reconnect paused.')
    } else {
      setStatus((previous) => previous === BUFFERING_STATUS ? '' : previous)
    }

    // An explicit pause is the only thing that cancels the resume intent (apart from
    // logout and the end of playback). Everything else that pauses the element — a
    // phone call, Siri, a stream death — keeps it, so the engine re-arms the
    // AudioContext as soon as the interruption clears.
    playIntentRef.current = false
    engineRef.current.setResumeIntent(false)

    audio.pause()
    syncMediaTime(audio)
  }

  function getTransportAction(): 'play' | 'pause' {
    if (reconnectTargetRef.current !== null || finishedTrackRef.current) return 'play'
    const appOwnsPause = bufferingPauseRef.current || scrubPauseCommandRef.current === playCommandRef.current
    return isPlaying && playIntentRef.current && !appOwnsPause ? 'pause' : 'play'
  }

  const transportAction = getTransportAction()

  async function toggleFullscreenMode(): Promise<void> {
    setIsFullscreenActive((prev) => !prev)
  }

  const trackCards = useMemo(() => {
    const filtered = tracks.filter((track) => {
      const term = search.toLowerCase().trim()
      if (!term) {
        return true
      }

      const matchName = track.Name.toLowerCase().includes(term)
      const matchAlbum = track.Album?.toLowerCase().includes(term)
      const matchArtist = track.Artists?.some((a) => a.toLowerCase().includes(term))

      return matchName || matchAlbum || matchArtist
    })

    return filtered.map((track) => {
      const isActive = selectedTrack?.Id === track.Id
      const duration = formatDuration(msFromTicks(track.RunTimeTicks))

      return (
        <motion.button
          type="button"
          key={track.Id}
          className={`track-card ${isActive ? 'active' : ''}`}
          ref={isActive ? activeCardRef : null}
          onClick={() => {
            selectTrackRef.current(track)
          }}
          whileHover={{ x: 8, scale: 1.01 }}
          whileTap={{ scale: 0.98 }}
          transition={{ type: 'spring', stiffness: 280, damping: 28 }}
        >
          <img
            src={buildImageUrl(serverUrl, track.Id, token)}
            alt=""
            className="album-art"
            loading="lazy"
            onError={(event) => {
              const target = event.currentTarget
              target.style.visibility = 'hidden'
            }}
          />
          <span className="track-main">
            <strong>{track.Name}</strong>
            <small>{track.Artists?.join(', ') || track.Album || 'Unknown artist'}</small>
          </span>
          <span className="track-time">{duration}</span>
          <div className="track-actions">
            <button
              type="button"
              className="add-queue-btn"
              onClick={(e) => {
                e.stopPropagation()
                addToQueue(track)
              }}
              title="Add to queue"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="12" y1="5" x2="12" y2="19"></line>
                <line x1="5" y1="12" x2="19" y2="12"></line>
              </svg>
            </button>
            <a
              href={buildWebUrl(serverUrl, track.Id, track.ServerId)}
              target="_blank"
              rel="noreferrer"
              className="jellyfin-link"
              onClick={(e) => e.stopPropagation()}
              title="Open in Jellyfin"
            >
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                stroke="currentColor"
                strokeWidth="2"
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                <polyline points="15 3 21 3 21 9" />
                <line x1="10" y1="14" x2="21" y2="3" />
              </svg>
            </a>
          </div>
        </motion.button>
      )
    })
  }, [tracks, selectedTrack?.Id, serverUrl, token, search])

  return (
    <>
      <canvas 
        ref={backgroundWaveformRef} 
        className={`global-background-waveform ${isFullscreenActive ? 'fullscreen-mode' : ''}`} 
      />
      <canvas 
        ref={milkdropCanvasRef} 
        className="milkdrop-canvas"
      />
      <main className={`shell ${isFullscreenActive ? 'fullscreen-hidden' : ''}`}>
        <section className="panel left-panel" ref={leftPanelRef}>
          <h1>JellyfinDSP</h1>

          <p className="status">{status}</p>

          <details className="auth-section">
            <summary>Jellyfin + Data Settings</summary>
            <div className="control-card login-mod">
              <form className="auth-form" onSubmit={handleLogin}>
                <label>
                  Jellyfin URL
                  <input
                    value={serverUrl}
                    onChange={(event) => {
                      // The URL a guest round trip belongs to is the one it started
                      // with. Typing a new one retires that attempt — publishing its
                      // token would move the visitor back to the server they just
                      // edited away from — and leaves the sign-in prompt on screen.
                      authAttemptGenRef.current += 1
                      setServerUrl(event.target.value)
                      if (!token && !manualAuthRef.current) {
                        setStatus('Sign in to Jellyfin to load your music library.')
                      }
                    }}
                    placeholder="https://watch.prnt.ink"
                    required
                  />
                </label>
                <label>
                  Username
                  <input
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    autoComplete="username"
                    required
                  />
                </label>
                <label>
                  Password
                  <input
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete="current-password"
                  />
                </label>
                <div className="auth-actions">
                  <button type="submit">Connect</button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={handleLogout}
                    disabled={!isAuthenticated}
                  >
                    Logout
                  </button>
                </div>
              </form>

              <div className="quick-connect">
                <div className="quick-connect-head">
                  <h3>Quick Connect</h3>
                  {quickConnectCode && (
                    <div className="quick-connect-code-actions">
                      <span className="quick-connect-code">{quickConnectCode}</span>
                      <button
                        type="button"
                        className="ghost reset-btn"
                        onClick={() => {
                          void navigator.clipboard?.writeText(quickConnectCode)
                        }}
                      >
                        Copy
                      </button>
                    </div>
                  )}
                </div>

                <p className="quick-connect-hint">
                  {!quickConnectAvailable
                    ? 'This server has Quick Connect disabled.'
                    : isQuickConnectWaiting
                      ? 'Waiting for approval. Enter the code in a Jellyfin session that is already signed in.'
                      : 'No password needed. Use this when the account is backed by SSO or Quick Connect.'}
                </p>

                <div className="auth-actions">
                  <button
                    type="button"
                    onClick={handleQuickConnectStart}
                    disabled={!quickConnectAvailable || isQuickConnectWaiting}
                  >
                    {isQuickConnectWaiting ? 'Waiting…' : 'Get code'}
                  </button>
                  {isQuickConnectWaiting && (
                    <button type="button" className="ghost" onClick={handleQuickConnectCancel}>
                      Cancel
                    </button>
                  )}
                </div>

                <a
                  className="quick-connect-link"
                  href={buildQuickConnectUrl(serverUrl)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open the Jellyfin Quick Connect page
                </a>
              </div>
            </div>

            <div className="connection-mods">
              <div className="control-card">
                <div className={`menu-head ${isTranscodingExpanded ? 'expanded' : ''}`}>
                  <h2 onClick={() => setIsTranscodingExpanded((prev: boolean) => !prev)}>Transcoding</h2>
                  <div className="menu-actions">
                    <button
                      type="button"
                      className="reset-btn"
                      onClick={() => {
                        setTranscodeBitrateKbps(192)
                        setTranscodeContainer('mp3')
                        setTranscodeProtocol('http')
                        setTranscodeChannels(2)
                      }}
                    >
                      Reset
                    </button>
                    <button
                      type="button"
                      className={isTranscodingEnabled ? '' : 'off-btn'}
                      onClick={() => setIsTranscodingEnabled((prev: boolean) => !prev)}
                    >
                      {isTranscodingEnabled ? 'On' : 'Off'}
                    </button>
                  </div>
                </div>

                <AnimatePresence>
                  {isTranscodingExpanded && (
                    <motion.div
                      className="menu-content"
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.2, ease: 'easeOut' }}
                    >
                      <label>
                        <div className="label-header">
                          <span>Max bitrate (kbps)</span>
                          <input
                            type="number"
                            className="param-input"
                            min="4"
                            max="320"
                            step="4"
                            value={transcodeBitrateKbps}
                            onChange={(event) => setTranscodeBitrateKbps(Math.max(4, Math.min(320, Number(event.target.value))))}
                          />
                        </div>
                        <input
                          type="range"
                          min={4}
                          max={320}
                          step={4}
                          value={transcodeBitrateKbps}
                          onChange={(event) => setTranscodeBitrateKbps(Number(event.target.value))}
                        />
                      </label>

                      <label>
                        Container
                        <select
                          value={transcodeContainer}
                          onChange={(event) => setTranscodeContainer(event.target.value as 'mp3' | 'aac' | 'opus')}
                        >
                          <option value="mp3">MP3</option>
                          <option value="aac">AAC</option>
                          <option value="opus">Opus</option>
                        </select>
                      </label>

                      <label>
                        Protocol
                        <select
                          value={transcodeProtocol}
                          onChange={(event) => setTranscodeProtocol(event.target.value as 'http' | 'hls')}
                        >
                          <option value="http">HTTP</option>
                          <option value="hls">HLS</option>
                        </select>
                      </label>

                      <label>
                        Channels
                        <select
                          value={transcodeChannels}
                          onChange={(event) => setTranscodeChannels(Number(event.target.value) as 1 | 2)}
                        >
                          <option value={1}>Mono</option>
                          <option value={2}>Stereo</option>
                        </select>
                      </label>

                      <p className="subhead" style={{ marginTop: 0 }}>
                        Session streamed data: {formatBytes(sessionDataBytes)}
                      </p>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              <div className="control-card">
                <div className={`menu-head ${isCachingExpanded ? 'expanded' : ''}`}>
                  <h2 onClick={() => setIsCachingExpanded((prev: boolean) => !prev)}>Caching</h2>
                </div>

                <AnimatePresence>
                  {isCachingExpanded && (
                    <motion.div
                      className="menu-content"
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.2, ease: 'easeOut' }}
                    >
                      <label>
                        Strategy
                        <select
                          value={cachingMode}
                          onChange={(event) => setCachingMode(event.target.value as CacheMode)}
                        >
                          <option value="queue-nearby-random">Queue + Nearby + Random</option>
                          <option value="queue-nearby">Queue + Nearby</option>
                          <option value="queue-only">Queue Only</option>
                          <option value="none">None</option>
                        </select>
                      </label>

                      <label className="inline-switch">
                        <input
                          type="checkbox"
                          checked={isCacheLimitTextOnly}
                          onChange={(event) => setIsCacheLimitTextOnly(event.target.checked)}
                        />
                        Text-only cache limit editor
                      </label>

                      <label>
                        Cache limit (MB)
                        <input
                          type="number"
                          className="param-input"
                          min={64}
                          max={128000}
                          step={64}
                          value={Math.round(cacheLimitMb)}
                          onChange={(event) => setCacheLimitMb(Math.max(64, Number(event.target.value) || 256))}
                        />
                      </label>

                      {!isCacheLimitTextOnly && (
                        <input
                          type="range"
                          min={64}
                          max={128000}
                          step={64}
                          value={cacheLimitMb}
                          onChange={(event) => setCacheLimitMb(Number(event.target.value))}
                        />
                      )}

                      <p className="subhead" style={{ marginTop: 0 }}>
                        Cached songs: {getDisplayedCachedTracks().length} ({formatBytes(getDisplayedCachedTracks().reduce((sum, item) => sum + item.bytes, 0))})
                      </p>

                      {getDisplayedCachedTracks().length === 0 ? (
                        <div className="empty-state">No tracks cached in this session.</div>
                      ) : (
                        <div className="queue-list">
                          {getDisplayedCachedTracks().map((cached) => (
                            <div key={cached.id} className="queue-item">
                              <div className="info">
                                <div className="name">
                                  {cached.name}
                                  {cached.isCurrent ? ' (current)' : ''}
                                </div>
                              </div>
                              <span className="track-time">{formatBytes(cached.bytes)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              <div className="control-card">
                <div className={`menu-head ${isStatsExpanded ? 'expanded' : ''}`}>
                  <h2 onClick={() => setIsStatsExpanded((prev: boolean) => !prev)}>Stats</h2>
                </div>

                <AnimatePresence>
                  {isStatsExpanded && (
                    <motion.div
                      className="menu-content"
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.2, ease: 'easeOut' }}
                    >
                      <p className="subhead">Data Streamed (Lifetime): {formatBytes(totalDataBytes)}</p>
                      <p className="subhead">Data Streamed (Session): {formatBytes(sessionDataBytes)} ({sessionSongsPlayed} songs)</p>
                      <p className="subhead">Songs Played: {totalSongsPlayed} total / {sessionSongsPlayed} session</p>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>
          </details>

          <div className="control-card">
            <div className="queue-panel" style={{ marginTop: 0, borderTop: 'none', paddingTop: 0 }}>
              <div className={`menu-head ${isQueueExpanded ? 'expanded' : ''}`}>
                <h2 onClick={() => setIsQueueExpanded((prev: boolean) => !prev)}>
                  Queue {queue.length > 0 ? `(${queue.length})` : ''}
                </h2>
              </div>

              <AnimatePresence>
                {isQueueExpanded && (
                  <motion.div
                    className="menu-content"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2, ease: 'easeOut' }}
                  >
                    {queue.length === 0 ? (
                      <div className="empty-state">Nothing in Queue</div>
                    ) : (
                      <div className="queue-list">
                        {queue.map((track, i) => (
                          <div
                            key={`${track.Id}-${i}`}
                            className="queue-item"
                            draggable
                            onDragStart={(e) => {
                              draggedItemRef.current = i
                              e.dataTransfer.effectAllowed = 'move'
                            }}
                            onDragOver={(e) => {
                              e.preventDefault()
                              e.dataTransfer.dropEffect = 'move'
                            }}
                            onDrop={(e) => {
                              e.preventDefault()
                              const draggedIndex = draggedItemRef.current
                              if (draggedIndex === null || draggedIndex === i) return
                              setQueue((prev: JellyfinAudioItem[]) => {
                                const newQueue = [...prev]
                                const draggedItem = newQueue[draggedIndex]
                                newQueue.splice(draggedIndex, 1)
                                newQueue.splice(i, 0, draggedItem)
                                return newQueue
                              })
                              draggedItemRef.current = null
                            }}
                          >
                            <div className="drag-handle" style={{ cursor: 'grab', opacity: 0.5, padding: '0 4px' }}>
                              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                                <circle cx="9" cy="6" r="1.5"></circle>
                                <circle cx="15" cy="6" r="1.5"></circle>
                                <circle cx="9" cy="12" r="1.5"></circle>
                                <circle cx="15" cy="12" r="1.5"></circle>
                                <circle cx="9" cy="18" r="1.5"></circle>
                                <circle cx="15" cy="18" r="1.5"></circle>
                              </svg>
                            </div>
                            <img src={buildImageUrl(serverUrl, track.Id, token)} alt="" />
                            <div className="info">
                              <div className="name">{track.Name}</div>
                            </div>
                            <button
                              type="button"
                              className="remove-btn"
                              onClick={() => removeFromQueue(i)}
                            >
                              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>

          <div
            className="control-card"
            data-card="speed"
            data-playback-source={processedRouteLive()
              ? 'baked'
              : isBufferStretchLive && bufferPlan.active ? 'buffer' : 'element'}
            data-buffer-stretch={bufferPlan.active ? 'live' : bufferPlan.eligible ? 'arming' : 'off'}
            data-baked={bakedStatusLabelForCard}
            data-baked-mode={bakedMode}
            data-baked-latency-sec={String(BAKED_FIRST_CHUNK_SEC)}
          >
            <div className={`menu-head ${isSpeedExpanded ? 'expanded' : ''}`}>
              <h2 onClick={() => setIsSpeedExpanded((prev: boolean) => !prev)}>Speed</h2>
              <div className="menu-actions">
                <button
                  type="button"
                  className="reset-btn"
                  onClick={() => {
                    setSpeedPercent(80)
                    setAdjustPitch(ADJUST_PITCH_DEFAULT)
                    setIsPitchStretchEnabled(PITCH_STRETCH_DEFAULT)
                  }}
                >
                  Reset
                </button>
                <button
                  type="button"
                  className={isSpeedEnabled ? '' : 'off-btn'}
                  onClick={() => setIsSpeedEnabled((prev: boolean) => !prev)}
                >
                  {isSpeedEnabled ? 'On' : 'Off'}
                </button>
              </div>
            </div>

            <AnimatePresence>
              {isSpeedExpanded && (
                <motion.div
                  className="menu-content"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.2, ease: 'easeOut' }}
                >
                  <div style={{ display: 'flex', alignItems: 'stretch', gap: '1rem', marginBottom: '0.5rem' }}>
                    <div style={{ flex: '0 0 33%', display: 'flex', alignItems: 'center' }}>
                      <Knob
                        label="Speed %"
                        value={speedPercent / 100}
                        min={MIN_SPEED_RATE}
                        max={MAX_SPEED_RATE}
                        step={0.01}
                        onChange={(val) => setSpeedPercent(val * 100)}
                        onReset={() => setSpeedPercent(100)}
                      />
                    </div>

                    <div style={{ flex: '1', display: 'flex', flexDirection: 'column', justifyContent: 'space-around' }}>
                      {pitchOffer.offered ? (
                        <>
                          <label className="inline-switch">
                            <input
                              type="checkbox"
                              checked={adjustPitch}
                              onChange={(event) => setAdjustPitch(event.target.checked)}
                            />
                            Adjust Pitch
                          </label>
                          <label className="inline-switch">
                            <input
                              type="checkbox"
                              checked={isPitchStretchEnabled}
                              onChange={(event) => setIsPitchStretchEnabled(event.target.checked)}
                            />
                            Time Stretch
                          </label>
                        </>
                      ) : (
                        <>
                          <p className="control-note">{pitchOffer.note}</p>
                          <p className="control-note">{PITCH_STRETCH_UNOFFERED_NOTE}</p>
                        </>
                      )}
                    </div>
                  </div>

                  {pitchOffer.offered && isPitchStretchEnabled ? (
                    <p className="control-note">
                      {buildPitchStretchNote(engineRef.current.getPitchStretchLatencyMs())}
                    </p>
                  ) : null}

                  {/*
                   * The slow-speed source, stated in the slot the pitch controls occupy on the
                   * engines that cannot act on `preservesPitch`. The latency inside it is the
                   * engine's own report, never a constant from a comment.
                   */}
                  {bufferPlan.needsRoute && bufferRouteAllowed ? (
                    <p className="control-note" data-buffer-stretch={bufferPlan.active ? 'live' : bufferPlan.eligible ? 'arming' : 'off'}>
                      {buildBufferStretchNote(bufferPlan, engineRef.current.getPitchStretchLatencyMs())}
                    </p>
                  ) : null}

                  {/*
                   * The processed-copy route, stated on the card whose switch drives it. The delay
                   * inside it is the same constant the plan builds its first chunk from, and the
                   * progress is the route's own report — the promise this route makes is "a little
                   * delay at the start, then a continuous stream", so the card names the price. The
                   * SHAPE is named too: on the mesh that promise is true, on the file route the
                   * visitor pays a seam per part, and the reason the app chose the file shape (the
                   * container answer, or this song) is printed with it.
                   */}
                  {bakedNeeded ? (
                    <p className="control-note control-note--route" data-baked-note="speed" data-baked-state={bakedStatusLabelForCard} data-baked-mode={bakedMode}>
                      {`${bakedCardNote(bakedStatus, true, bakedMode)} ${buildBakedLatencyNote(
                        BAKED_FIRST_CHUNK_SEC,
                        bakedStatus?.renderedIndices.length ?? 0,
                        bakedStatus?.chunkCount ?? 0,
                      )} The player runs at 1x while this is on, and the time labels, the scrubber and
                      the media controls read the song, not the processed file.${bakedModeReason ? ` ${bakedModeReason}.` : ''}`}
                    </p>
                  ) : null}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <div
            className="control-card"
            data-card="filter"
            data-filter-mode={filterMode}
            data-filter-resonate={isResonateEnabled ? 'on' : 'off'}
            data-filter-low-hz={String(cardBandEdges.lowHz)}
            data-filter-high-hz={String(cardBandEdges.highHz)}
            data-filter-cutoff-hz={String(Math.round(lowPassFrequency))}
            data-filter-q={String(lowPassQ)}
            data-filter-blend={String(resonateBlend)}
            data-filter-enabled={isLowPassEnabled ? 'on' : 'off'}
            data-baked={bakedStatusLabelForCard}
          >
            <div className={`menu-head ${isLowPassExpanded ? 'expanded' : ''}`}>
              <h2 onClick={() => setIsLowPassExpanded((prev: boolean) => !prev)}>
                {filterMode === 'bandpass' ? 'Band Pass' : 'Low Pass'}
              </h2>
              <div className="menu-actions">
                <button
                  type="button"
                  className="reset-btn"
                  onClick={() => {
                    if (filterMode === 'bandpass') {
                      setBandLowHz(FILTER_DEFAULTS.bandLowHz)
                      setBandHighHz(FILTER_DEFAULTS.bandHighHz)
                    } else {
                      setLowPassFrequency(55)
                    }
                    setLowPassQ(FILTER_DEFAULTS.bandQ)
                    setIsResonateEnabled(FILTER_DEFAULTS.resonateEnabled)
                    setResonateBlend(FILTER_DEFAULTS.resonateBlend)
                  }}
                >
                  Reset
                </button>
                <button
                  type="button"
                  className={isLowPassEnabled ? '' : 'off-btn'}
                  onClick={() => setIsLowPassEnabled((prev: boolean) => !prev)}
                >
                  {isLowPassEnabled ? 'On' : 'Off'}
                </button>
              </div>
            </div>

            <AnimatePresence>
              {isLowPassExpanded && (
                <motion.div
                  className="menu-content"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.2, ease: 'easeOut' }}
                >
                  <label>
                    <div className="label-header">
                      <span>Mode</span>
                    </div>
                    <select
                      value={filterMode}
                      onChange={(event) => setFilterMode(event.target.value as FilterMode)}
                    >
                      <option value="lowpass">Low Pass</option>
                      <option value="bandpass">Band Pass</option>
                    </select>
                  </label>

                  {filterMode === 'bandpass' ? (
                    <RangeSlider
                      label="Band Range (Hz)"
                      min={FILTER_DEFAULTS.bandLowMinHz}
                      max={FILTER_DEFAULTS.bandMaxHz}
                      minVal={bandLowHz}
                      maxVal={bandHighHz}
                      scale="log"
                      onChange={(vals) => {
                        setBandLowHz(vals.min);
                        setBandHighHz(vals.max);
                      }}
                    />
                  ) : (
                    <div className="range-slider-container low-pass-cutoff-slider">
                      <div className="range-slider-header">
                        <span className="range-slider-label">Low-pass Cutoff (Hz)</span>
                        <div className="range-slider-values">
                          <input
                            type="number"
                            className="param-input"
                            min={CUTOFF_MIN_HZ}
                            max={CUTOFF_MAX_HZ}
                            value={Math.round(lowPassFrequency)}
                            onChange={(e) => setLowPassFrequency(Math.max(CUTOFF_MIN_HZ, Math.min(CUTOFF_MAX_HZ, Number(e.target.value))))}
                          />
                        </div>
                      </div>
                      <div className="range-slider-wrap">
                        {/* The thumb rides the log position; the Hz value is what it maps to. */}
                        <input
                          type="range"
                          min={0}
                          max={1000}
                          step={1}
                          value={Math.round(cutoffToPercent(lowPassFrequency) * 10)}
                          onChange={(event) => setLowPassFrequency(cutoffFromPercent(Number(event.target.value) / 10))}
                          className="thumb thumb--single"
                        />
                        <div className="slider">
                          <div className="slider__track" />
                          <div
                            className="slider__range"
                            style={{ left: 0, width: `${lowPassSliderPercent}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                    <div style={{ flex: '0 0 33%', display: 'flex', alignItems: 'center' }}>
                      <Knob
                        label="Q / Resonance"
                        value={lowPassQ}
                        min={0.01}
                        max={5}
                        step={0.01}
                        onChange={(val) => setLowPassQ(val)}
                        onReset={() => setLowPassQ(FILTER_DEFAULTS.bandQ)}
                      />
                    </div>

                    <div style={{ flex: '1', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                      <label className="inline-switch">
                        <input
                          type="checkbox"
                          checked={isResonateEnabled}
                          onChange={(event) => setIsResonateEnabled(event.target.checked)}
                        />
                        Resonate
                      </label>
                      {isResonateEnabled ? (
                        <div className="range-slider-container resonate-blend-slider">
                          <div className="range-slider-header">
                            <span className="range-slider-label">Resonate Blend</span>
                            <div className="range-slider-values">
                              <span className="range-slider-value">{Math.round(resonateBlend * 100)}% song</span>
                            </div>
                          </div>
                          <div className="range-slider-wrap">
                            {/* The dry (unfiltered) share. The wet copy is what is left, scaled by
                                the clip guard: the pair is normalized at every position. */}
                            <input
                              type="range"
                              min={0}
                              max={100}
                              step={1}
                              value={Math.round(resonateBlend * 100)}
                              onChange={(event) => setResonateBlend(Number(event.target.value) / 100)}
                              className="thumb thumb--single"
                              aria-label="Resonate blend: the share of the unfiltered song"
                            />
                            <div className="slider">
                              <div className="slider__track" />
                              <div
                                className="slider__range"
                                style={{ left: 0, width: `${resonateBlend * 100}%` }}
                              />
                            </div>
                          </div>
                        </div>
                      ) : null}
                      <label className="inline-switch">
                        <input
                          type="checkbox"
                          checked={isReduceClippingEnabled}
                          onChange={(event) => setIsReduceClippingEnabled(event.target.checked)}
                        />
                        Reduce Clipping
                      </label>
                    </div>
                  </div>

                  <p className="control-note">
                    {isResonateEnabled
                      ? `Resonate mixes the filtered copy on top of the song. The Blend slider is the share of the song that stays unfiltered; the rest is the filtered copy, scaled by the clip guard, so the pair never sums past unity. At ${Math.round(resonateBlend * 100)}% the mix is ${resonateBlend.toFixed(2)} song + ${(wetShareForCard).toFixed(2)} filtered.`
                      : filterMode === 'bandpass'
                        ? 'Band Pass keeps only what sits between the two edges. The low edge at 1 Hz is a DC guard: it removes rumble, not bass.'
                        : 'Low Pass hands the whole song to the filter: everything above the cutoff is removed.'}
                  </p>
                  {bakedCardNoteForFilter ? (
                    <p className="control-note control-note--route" data-baked-note="filter">{bakedCardNoteForFilter}</p>
                  ) : null}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <div className="control-card" data-card="phaser" data-baked={bakedStatusLabelForCard}>
            <div className={`menu-head ${isPhaserExpanded ? 'expanded' : ''}`}>
              <h2 onClick={() => setIsPhaserExpanded((prev: boolean) => !prev)}>Phase Shifter</h2>
              <div className="menu-actions">
                <button
                  type="button"
                  className="reset-btn"
                  onClick={() => {
                    setPhaserMinFreq(440)
                    setPhaserMaxFreq(1600)
                    setPhaserRate(0.5)
                    setPhaserDepth(1.0)
                    setPhaserFeedback(0.7)
                  }}
                >
                  Reset
                </button>
                <button
                  type="button"
                  className={isPhaserEnabled ? '' : 'off-btn'}
                  onClick={() => setIsPhaserEnabled((prev: boolean) => !prev)}
                >
                  {isPhaserEnabled ? 'On' : 'Off'}
                </button>
              </div>
            </div>

            <AnimatePresence>
              {isPhaserExpanded && (
                <motion.div
                  className="menu-content"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.2, ease: 'easeOut' }}
                >
                  <RangeSlider
                    label="Frequency Range (Hz)"
                    min={10}
                    max={20000}
                    minVal={phaserMinFreq}
                    maxVal={phaserMaxFreq}
                    scale="log"
                    onChange={(vals) => {
                      setPhaserMinFreq(vals.min);
                      setPhaserMaxFreq(vals.max);
                    }}
                  />

                  <div style={{ display: 'flex', justifyContent: 'space-around', flexWrap: 'wrap', marginTop: '1rem' }}>
                    <Knob
                      label="Rate"
                      value={phaserRate}
                      min={0}
                      max={10}
                      step={0.1}
                      onChange={(val) => setPhaserRate(val)}
                      onReset={() => setPhaserRate(0.5)}
                    />
                    <Knob
                      label="Depth %"
                      value={phaserDepth}
                      min={0}
                      max={1}
                      step={0.01}
                      onChange={(val) => setPhaserDepth(val)}
                      onReset={() => setPhaserDepth(1.0)}
                    />
                    <Knob
                      label="Feedback %"
                      value={phaserFeedback}
                      min={0}
                      max={1}
                      step={0.01}
                      onChange={(val) => setPhaserFeedback(val)}
                      onReset={() => setPhaserFeedback(0.7)}
                    />
                  </div>

                  {bakedCardNoteForPhaser ? (
                    <p className="control-note control-note--route" data-baked-note="phaser">
                      {bakedCardNoteForPhaser}
                    </p>
                  ) : null}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <div className="control-card">
            <div className={`menu-head ${isVizExpanded ? 'expanded' : ''}`}>
              <h2 onClick={() => setIsVizExpanded((prev: boolean) => !prev)}>Visualization</h2>
              <div className="menu-actions">
                <button
                  type="button"
                  className="reset-btn"
                  onClick={() => {
                    setVizMode('milkdrop')
                    setWaveformColor('rgba(215, 235, 255, 0.45)')
                    setWaveformLineWidth(1.35)
                    setWaveformStyle('line')
                    setMilkdropCharset(DEFAULT_CHARSET)
                    setMilkdropCellSize(6)
                    setMilkdropUseAscii(true)
                    setMilkdropAutoRamp(false)
                    setMilkdropThemeId('violet')
                  }}
                >
                  Reset
                </button>
              </div>
            </div>

            <AnimatePresence>
              {isVizExpanded && (
                <motion.div
                  className="menu-content"
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: 0.2, ease: 'easeOut' }}
                >
                  <label>
                    Mode
                    <select
                      value={vizMode}
                      onChange={(event) => setVizMode(event.target.value as VizMode)}
                    >
                      <option value="waveform">Waveform</option>
                      <option value="milkdrop">ASCII Milkdrop</option>
                      <option value="lyrics">ASCII Milkdrop + Lyrics</option>
                    </select>
                  </label>

                  {vizMode === 'waveform' && (
                    <>
                      <label>
                        Color
                        <select
                          value={waveformColor}
                          onChange={(event) => setWaveformColor(event.target.value)}
                        >
                          <option value="rgba(215, 235, 255, 0.45)">Light Blue</option>
                          <option value="rgba(255, 159, 47, 0.8)">Orange</option>
                          <option value="rgba(157, 255, 207, 0.6)">Green</option>
                          <option value="rgba(128, 207, 255, 0.6)">Cyan</option>
                          <option value="rgba(255, 255, 255, 0.5)">White</option>
                          <option value="rgba(255, 100, 100, 0.6)">Red</option>
                        </select>
                      </label>
                      <label>
                        <div className="label-header">
                          <span>Line Width</span>
                          <input
                            type="number"
                            className="param-input"
                            min="0.5"
                            max="5"
                            step="0.1"
                            value={waveformLineWidth}
                            onChange={(event) => setWaveformLineWidth(Math.max(0.5, Math.min(5, Number(event.target.value))))}
                          />
                        </div>
                        <input
                          type="range"
                          min={0.5}
                          max={5}
                          step={0.1}
                          value={waveformLineWidth}
                          onChange={(event) => setWaveformLineWidth(Number(event.target.value))}
                        />
                      </label>
                      <label>
                        Style
                        <select
                          value={waveformStyle}
                          onChange={(event) => setWaveformStyle(event.target.value as WaveformStyle)}
                        >
                          <option value="line">Line</option>
                          <option value="bars">Bars</option>
                          <option value="mirror">Mirror</option>
                        </select>
                      </label>
                    </>
                  )}

                  {(vizMode === 'milkdrop' || vizMode === 'lyrics') && (
                    <>
                      <label>
                        Color Theme
                        <select
                          value={milkdropThemeId}
                          onChange={(event) => setMilkdropThemeId(event.target.value)}
                        >
                          {VIZ_THEMES.map((t) => (
                            <option key={t.id} value={t.id}>{t.name}</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        ASCII Characters
                        <input
                          type="text"
                          value={milkdropCharset}
                          onChange={(event) => setMilkdropCharset(event.target.value || DEFAULT_CHARSET)}
                        />
                      </label>
                      <label>
                        <div className="label-header">
                          <span>Cell Size</span>
                          <input
                            type="number"
                            className="param-input"
                          min="1"
                          max="32"
                            step="1"
                            value={milkdropCellSize}
                            onChange={(event) => setMilkdropCellSize(Math.max(1, Math.min(32, Number(event.target.value))))}
                          />
                        </div>
                        <input
                          type="range"
                          min={1}
                          max={32}
                          step={1}
                          value={milkdropCellSize}
                          onChange={(event) => setMilkdropCellSize(Number(event.target.value))}
                        />
                      </label>
                      <label className="inline-switch">
                        <input
                          type="checkbox"
                          checked={milkdropUseAscii}
                          onChange={(event) => setMilkdropUseAscii(event.target.checked)}
                        />
                        Use ASCII Characters
                      </label>
                      <label className="inline-switch">
                        <input
                          type="checkbox"
                          checked={milkdropAutoRamp}
                          onChange={(event) => setMilkdropAutoRamp(event.target.checked)}
                        />
                        Auto Resolution Ramp
                      </label>
                      <label className="inline-switch">
                        <input
                          type="checkbox"
                          checked={milkdropTitleCard}
                          onChange={(event) => setMilkdropTitleCard(event.target.checked)}
                        />
                        Song Name Title Card
                      </label>

                      <div
                        className="preset-queue"
                        role="group"
                        aria-label="Preset queue"
                        onKeyDown={(event) => {
                          if (event.key === 'Escape' && presetSearch && !event.nativeEvent.isComposing) {
                            event.preventDefault()
                            clearPresetSearch()
                          }
                          if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                            // Keep scroll keys in the queue instead of sending them to the transport.
                            event.stopPropagation()
                          }
                        }}
                      >
                        <div className="preset-queue-head">
                          <span className="preset-queue-label">Preset Queue</span>
                          <span className="preset-queue-current" title={currentPresetName || undefined}>
                            {currentPresetName || (presetState ? 'No current preset' : 'Loading presets…')}
                          </span>
                        </div>

                        <div className="preset-search-controls">
                          <input
                            ref={presetSearchRef}
                            className="preset-search"
                            type="search"
                            aria-label="Search presets"
                            placeholder="Search presets"
                            value={presetSearch}
                            onChange={(event) => setPresetSearch(event.target.value)}
                          />
                          {presetSearch && (
                            <button type="button" className="ghost preset-search-clear" onClick={clearPresetSearch}>
                              Clear
                            </button>
                          )}
                        </div>

                        <div className="preset-list" ref={presetListRef}>
                          {presetRows.map(({ name, label }) => {
                            const isCurrent = name === currentPresetName
                            return (
                              <button
                                key={name}
                                type="button"
                                className={`preset-item${isCurrent ? ' current' : ''}`}
                                aria-current={isCurrent || undefined}
                                onClick={() => handlePickPreset(name)}
                                title={name}
                              >
                                {label && <span className="preset-item-offset">{label}</span>}
                                <span className="preset-item-name">{name}</span>
                              </button>
                            )
                          })}
                          {!presetRows.length && (!presetQuery || !presetCount) && (
                            <div className="preset-empty">
                              {presetState
                                ? (presetCount ? 'Waiting for a current preset.' : 'No presets available.')
                                : 'Presets arrive with the butterchurn CDN scripts.'}
                            </div>
                          )}
                        </div>

                        <div className="preset-queue-note" role="status">
                          {presetQuery
                            ? (presetMatches.length > PRESET_SEARCH_LIMIT
                                ? `Showing ${PRESET_SEARCH_LIMIT} of ${presetMatches.length} matches`
                                : `${presetMatches.length} ${presetMatches.length === 1 ? 'match' : 'matches'}`)
                            : !!presetCount && `${presetCount} ${presetCount === 1 ? 'preset' : 'presets'} · auto-cycle 60s`}
                        </div>
                      </div>
                    </>
                  )}

                  {/* The lyrics controls are SETTINGS OF THIS MODE, not a feature of their own:
                      the splat only exists in "ASCII Milkdrop + Lyrics", so they live inside this
                      card's content and go away with the mode, the same way the waveform block and
                      the milkdrop block come and go. A standalone card put controls for a mode the
                      Mode select had already switched out of the user's face.
                      The card's Reset stays here (visualization params) and the lyrics Reset stays
                      inside the sub-section (density only): one card, two scopes. */}
                  {vizMode === 'lyrics' && (
                    <LyricsCard
                      isExpanded={isLyricsExpanded}
                      onToggleExpanded={() => setIsLyricsExpanded((prev: boolean) => !prev)}
                      enabled={lyricsEnabled}
                      onToggleEnabled={setLyricsEnabled}
                      density={lyricsDensity}
                      onDensity={setLyricsDensity}
                      onResetDensity={() => setLyricsDensity(LYRIC_DENSITY_PCT)}
                      flip={lyricFlip}
                      onFlip={setLyricFlip}
                      letterCase={lyricCase}
                      onLetterCase={setLyricCase}
                      fontId={asciiFontId}
                      fontOptions={asciiFontOptions}
                      onFont={setAsciiFontId}
                      statusLine={lyricStatus}
                      currentLine={lyricsEnabled ? lyricLine.text : ''}
                      lineProgress={lyricLine.progress}
                    />
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </section>

        <section className="panel right-panel" ref={rightPanelRef}>
          <div className="playback-strip">
            <div className="playback-meta">
              <strong>{selectedTrack?.Name ?? 'No track selected'}</strong>
              <span>
                {formatDuration(currentTime * 1000, duration > 0 ? '0:00' : '--:--')} / {formatDuration(duration * 1000)}
              </span>
            </div>
            <canvas
              ref={scrubberCanvasRef}
              className="waveform-canvas"
              onMouseDown={scrubFromPointer}
              onTouchStart={(event) => {
                event.preventDefault()
                scrubFromPointer(event)
              }}
              onTouchMove={(event) => {
                event.preventDefault()
                scrubFromPointer(event)
              }}
              onMouseMove={(event) => {
                if (event.buttons === 1) {
                  scrubFromPointer(event)
                }
              }}
            />
          </div>

          <header className="library-head">
            <h2>Library</h2>
            <div className="library-actions">
              <button
                type="button"
                className="ghost nav-btn"
                onClick={() => {
                  void handleShuffleView()
                }}
                disabled={!isAuthenticated || totalTrackCount === 0}
              >
                Shuffle
              </button>
              <button
                type="button"
                className="ghost nav-btn"
                onClick={() => {
                  void handleRandomJump()
                }}
                disabled={!selectedTrack || tracks.length < 2}
              >
                Random
              </button>
              <input
                placeholder="Search tracks"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                disabled={!isAuthenticated}
              />
            </div>
          </header>

          <div className="carousel-wrap">
            {isLoadingTracks ? (
              <div className="empty-state">Loading tracks...</div>
            ) : tracks.length === 0 ? (
              <div className="empty-state">No tracks loaded yet.</div>
            ) : (
              <motion.div
                className="carousel"
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3 }}
                ref={(node) => {
                  if (!node) {
                    return
                  }

                  animate(node, { opacity: 1 }, { duration: 0.2 })
                }}
              >
                {trackCards}
              </motion.div>
            )}
          </div>

          <audio
            ref={audioRef}
            className="native-player"
            playsInline
            preload="auto"
          />
        </section>
      </main>

      {/* A real button: keyboard-operable, with a name the OS can read out and a
          target a thumb can hit. It toggles, so the bar can come back without the
          invisible hover zone, and it is never inside the bar it controls. */}
      <button
        type="button"
        className={`playbar-hide-tab ${isPlaybarHidden ? 'is-hidden' : ''}`}
        onClick={() => setIsPlaybarHidden((hidden) => !hidden)}
        aria-label={isPlaybarHidden ? 'Show the play bar' : 'Hide the play bar'}
        aria-controls="bottom-player-bar"
        title={isPlaybarHidden ? 'Show playbar' : 'Hide playbar'}
      />

      {isPlaybarHidden && (
        <div 
          className="playbar-reveal-zone"
          onClick={() => setIsPlaybarHidden(false)}
        />
      )}

      <aside
        id="bottom-player-bar"
        className={`bottom-player-bar ${isPlaybarHidden ? 'playbar-hidden' : ''} ${!isPlaybarHidden ? 'playbar-visible' : ''}`}
        /* A collapsed bar is off-screen, and "off-screen" is exactly the definition of a
         * keyboard trap: without `inert` its play/skip buttons stay tabbable, so Tab
         * walks into controls the visitor cannot see. */
        inert={isPlaybarHidden || undefined}
      >
        <div className="player-bar-content">
          <div className="player-left">
            {selectedTrack && (
              <>
                <img 
                  src={buildImageUrl(serverUrl, selectedTrack.Id, token)} 
                  alt="" 
                  className="player-album-art"
                />
                <div className="player-meta">
                  <div className="player-track-name">{selectedTrack.Name}</div>
                  <div className="player-artist-name">{selectedTrack.Artists?.join(', ') || selectedTrack.Album || 'Unknown artist'}</div>
                  <div className="time-display">
                    {formatDuration(currentTime * 1000, duration > 0 ? '0:00' : '--:--')} / {formatDuration(duration * 1000)}
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="player-center">
            <Transport 
              isPlaying={transportAction === 'pause'}
              onTogglePlay={transportAction === 'pause' ? stopPlayback : () => { void startPlayback() }}
              onSeek={handleSeek}
              onNext={() => { void handleNextTrack() }}
              onPrev={() => { void handleRestartOrPrev() }}
              disabled={!selectedTrack}
            />
          </div>

          <div className="player-right">
            <div className="player-volume">
              <Knob
                label="Volume"
                value={masterVolume}
                min={0}
                max={1}
                step={0.01}
                onChange={(val) => setMasterVolume(val)}
              />
            </div>
            <FullscreenButton
              isActive={isFullscreenActive}
              onToggle={() => { void toggleFullscreenMode() }}
              className="playbar-fullscreen-btn"
            />
          </div>
        </div>
      </aside>
    </>
  )
}

export default App
