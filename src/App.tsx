import { animate, motion, AnimatePresence } from 'framer-motion'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, MouseEvent as ReactMouseEvent } from 'react'
import { AudioEngine } from './lib/audioEngine'
import { Knob } from './components/Knob'
import { RangeSlider } from './components/RangeSlider'
import { Transport } from './components/Transport'
import { FullscreenButton } from './components/FullscreenButton'
import { Visualizer, VIZ_THEMES, DEFAULT_CHARSET } from './lib/visualizer'
import type { VizMode, WaveformStyle } from './lib/visualizer'
import {
  authenticate,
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

function formatDuration(ms: number): string {
  if (!ms) {
    return '--:--'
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

const initialSettings = (() => {
  const saved = localStorage.getItem(SETTINGS_KEY)
  if (saved) {
    try {
      return JSON.parse(saved)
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
  const [isSpeedEnabled, setIsSpeedEnabled] = useState(initialSettings.isSpeedEnabled ?? false)
  const [speedPercent, setSpeedPercent] = useState(initialSettings.speedPercent ?? 80)
  const [adjustPitch, setAdjustPitch] = useState(initialSettings.adjustPitch ?? true)
  const [isLowPassEnabled, setIsLowPassEnabled] = useState(initialSettings.isLowPassEnabled ?? true)
  const [isReduceClippingEnabled, setIsReduceClippingEnabled] = useState(initialSettings.isReduceClippingEnabled ?? true)
  const [lowPassFrequency, setLowPassFrequency] = useState(initialSettings.lowPassFrequency ?? 55)
  const [lowPassQ, setLowPassQ] = useState(initialSettings.lowPassQ ?? 0.4)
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
  const [cacheLimitMb, setCacheLimitMb] = useState(initialSettings.cacheLimitMb ?? 1024)
  const [isCacheLimitTextOnly, setIsCacheLimitTextOnly] = useState(initialSettings.isCacheLimitTextOnly ?? true)
  const [cachedTracks, setCachedTracks] = useState<CachedTrackInfo[]>([])
  const [isStatsExpanded, setIsStatsExpanded] = useState(initialSettings.isStatsExpanded ?? true)
  const [sessionDataBytes, setSessionDataBytes] = useState(0)
  const [totalDataBytes, setTotalDataBytes] = useState(initialStats.totalDataBytes)
  const [sessionSongsPlayed, setSessionSongsPlayed] = useState(0)
  const [totalSongsPlayed, setTotalSongsPlayed] = useState(initialStats.totalSongsPlayed)
  const [isPlaybackEcoMode, setIsPlaybackEcoMode] = useState(initialSettings.isPlaybackEcoMode ?? false)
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
  const currentTimeRef = useRef(0)
  const durationRef = useRef(0)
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
  const playbackRequestIdRef = useRef(0)
  const lastSearchIdRef = useRef(0)
  const quickConnectTimerRef = useRef(0)
  const quickConnectGenRef = useRef(0)
  const draggedItemRef = useRef<number | null>(null)
  const previousCachingModeRef = useRef<CacheMode>(cachingMode)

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

  function getPlaybackDuration(): number {
    return expectedDurationRef.current || durationRef.current || 0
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

    const sid = Math.random().toString(36).substring(2, 10)
    const streamUrl = buildStreamUrl(serverUrl, trackId, token, userId, transcodingOptions, sid)
    const response = await fetch(streamUrl, {
      headers: {
        Authorization: authHeader(token),
      },
    })

    if (!response.ok) {
      throw new Error(`Audio fetch failed (${response.status})`)
    }

    const blob = await response.blob()
    addStreamedBytes(blob.size)
    return blob
  }

  async function decodeBlobToWaveformPeaks(blob: Blob, barCount = 260): Promise<number[]> {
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
        return []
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
      if (!normalized.length) {
        return []
      }

      return normalized.map((value) => Math.max(0.03, Math.min(1, value ** 0.78)))
    } finally {
      await context.close().catch(() => {})
    }
  }

  function getProtectedCacheIds(): Set<string> {
    const protectedIds = new Set<string>()

    if (selectedTrack?.Id) {
      protectedIds.add(selectedTrack.Id)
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
        if (trackId === selectedTrack?.Id || trackId === keepTrackId) {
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
      if (protectedIds.has(trackId)) {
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
      const blob = await getTrackAudioBlob(trackId)
      const peaks = await decodeBlobToWaveformPeaks(blob)
      if (peaks.length > 0) {
        return peaks
      }

      throw new Error('Decoded waveform was empty')
    } catch (err) {
      console.warn('Failed to build blob-derived waveform, using fallback:', err)
      return new Array(260).fill(0).map((_, i) => {
        const hashBase = ((trackId.charCodeAt(i % trackId.length) || 17) % 11) / 100
        const wave = Math.sin((i / 260) * Math.PI * (4.5 + hashBase * 8)) * (0.08 + hashBase)
        const envelope = 0.2 + (i / 260) * (0.28 + hashBase * 0.4)
        return Math.max(0.06, Math.min(0.95, envelope + wave))
      })
    }
  }

  function getTrackById(trackId: string): JellyfinAudioItem | undefined {
    return tracks.find((track) => track.Id === trackId)
  }

  async function ensureTrackBuffered(trackId: string): Promise<void> {
    if (bufferedTrackUrlCacheRef.current[trackId] || bufferingTasksRef.current[trackId]) {
      return
    }

    const track = getTrackById(trackId)
    if (!track) {
      return
    }

    const task = (async () => {
      try {
        pruneBufferedCache(cacheLimitMb, trackId)

        const sid = Math.random().toString(36).substring(2, 10)
        const streamUrl = buildStreamUrl(serverUrl, trackId, token, userId, transcodingOptions, sid)
        const response = await fetch(streamUrl, {
          headers: {
            Authorization: authHeader(token),
          }
        })
        if (!response.ok) {
          const details = await response.text().catch(() => 'N/A')
          console.warn(`Buffer Fetch Failed for ${trackId}:`, details)
          return
        }

        const blob = await response.blob()
        const bytes = blob.size
        addStreamedBytes(bytes)

        const objectUrl = URL.createObjectURL(blob)
        bufferedTrackUrlCacheRef.current[trackId] = objectUrl
        const trackName = track.Name || `Track ${trackId}`
        cachedTrackInfoRef.current[trackId] = {
          id: trackId,
          name: trackName,
          bytes,
          source: 'buffered',
        }
        cacheOrderRef.current = [...cacheOrderRef.current.filter((id) => id !== trackId), trackId]
        pruneBufferedCache(cacheLimitMb, trackId)
      } finally {
        delete bufferingTasksRef.current[trackId]
      }
    })()

    bufferingTasksRef.current[trackId] = task
    await task
  }

  async function ensureWaveformCached(trackId: string): Promise<void> {
    if (scrubberPeakCacheRef.current[trackId] || scrubberPeakTasksRef.current[trackId]) {
      return
    }

    const task = (async () => {
      try {
        const track = getTrackById(trackId)
        if (!track) {
          return
        }

        const peaks = await buildSongIntensityPeaks(trackId)
        scrubberPeakCacheRef.current[trackId] = peaks
      } finally {
        delete scrubberPeakTasksRef.current[trackId]
      }
    })()

    scrubberPeakTasksRef.current[trackId] = task
    await task
  }

  const playbackRate = speedPercent / 100
  const frequencyMultiplier = isSpeedEnabled && adjustPitch && !isPlaybackEcoMode ? playbackRate : 1
  const tempoMultiplier = isSpeedEnabled && !adjustPitch ? playbackRate : 1
  const effectiveRate = isSpeedEnabled ? frequencyMultiplier * tempoMultiplier : 1
  const lowPassSliderPercent = Math.min(
    100,
    Math.max(0, ((lowPassFrequency - 10) / (10000 - 10)) * 100),
  )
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

  useEffect(() => {
    currentTimeRef.current = currentTime
  }, [currentTime])

  useEffect(() => {
    durationRef.current = duration
  }, [duration])

  const isAuthenticated = token.length > 0 && userId.length > 0

  useEffect(() => {
    const storedToken = storedSession?.token || ''
    const storedServerUrl = storedSession?.serverUrl || DEFAULT_SERVER_URL

    if (!storedToken) {
      return
    }

    let cancelled = false

    // Access tokens can be revoked server side, so verify before trusting storage.
    void fetchCurrentUser(storedServerUrl, storedToken)
      .then((user) => {
        if (cancelled) {
          return
        }

        setUserId(user.Id)
        setUsername(user.Name)
        setStatus(`Signed in as ${user.Name}.`)
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return
        }

        if (error instanceof JellyfinApiError && error.isUnauthorized) {
          localStorage.removeItem(STORAGE_KEY)
          setToken('')
          setUserId('')
          setStatus('The saved Jellyfin token was rejected by the server. Sign in again.')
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

    if (isPlaybackEcoMode && isSpeedEnabled) {
      audio.playbackRate = playbackRate
      applyPreservePitch(audio, false)
      return
    }

    audio.playbackRate = effectiveRate
    applyPreservePitch(audio, tempoMultiplier !== 1 && !isPlaybackEcoMode)
  }, [effectiveRate, tempoMultiplier, isPlaybackEcoMode, isSpeedEnabled, playbackRate])

  useEffect(() => {
    engineRef.current.setMasterVolume(masterVolume)
  }, [masterVolume])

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
    const baseTime = Number.isFinite(audio.currentTime) ? audio.currentTime : currentTimeRef.current
    const maxTime = getPlaybackDuration() || (Number.isFinite(audio.duration) ? audio.duration : 0)
    handleScrub(Math.min(maxTime, Math.max(0, baseTime + delta)))
  }

  async function handleRestartOrPrev(): Promise<void> {
    const audio = audioRef.current
    if (!audio) return

    if (audio.currentTime > 3) {
      audio.currentTime = 0
      setCurrentTime(0)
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

  function clearBufferedTrackCache(): void {
    const entries = Object.entries(bufferedTrackUrlCacheRef.current)
    for (const [, objectUrl] of entries) {
      if (!objectUrl) {
        continue
      }
      URL.revokeObjectURL(objectUrl)
    }

    bufferedTrackUrlCacheRef.current = {}
    bufferingTasksRef.current = {}
    scrubberPeakCacheRef.current = {}
    scrubberPeakTasksRef.current = {}
    cachedTrackInfoRef.current = {}
    cacheOrderRef.current = []
    setCachedTracks([])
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
      setStatus(
        query.trim()
          ? `Found ${items.length} matches for "${query}".`
          : `Loaded ${items.length} tracks from Jellyfin.`,
      )
       setSelectedTrack((prev: JellyfinAudioItem | null) => {
         if (!items.length) {
           return null
         }

         // If we're currently playing, preserve the current track regardless of search results
         if (isPlaying && prev) {
           const stillVisible = items.find((item) => item.Id === prev.Id)
           return stillVisible ?? prev
         }

         if (!prev) {
           return items[0]
         }

         const stillVisible = items.find((item) => item.Id === prev.Id)
         return stillVisible ?? items[0]
       })
    } catch (error) {
      if (currentSearchId !== lastSearchIdRef.current) {
        return
      }

      // Jellyfin 12 revokes access tokens on logout and when legacy auth is
      // rejected, so a 401 means the stored session must be dropped instead of retried.
      if (error instanceof JellyfinApiError && error.isUnauthorized) {
        stopQuickConnect()
        localStorage.removeItem(STORAGE_KEY)
        setToken('')
        setUserId('')
        setStatus(withPersistentErrorHint('This Jellyfin session is no longer valid. Please sign in again.'))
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
    setStatus('Authenticating against Jellyfin...')

    try {
      const result = await authenticate(serverUrl, username, password)
      setToken(result.AccessToken)
      setUserId(result.User.Id)
      setUsername(result.User.Name)
      setStatus(`Welcome ${result.User.Name}. Loading tracks...`)
      await loadTracks(search, {
        token: result.AccessToken,
        userId: result.User.Id,
      })
    } catch (error) {
      setStatus(withPersistentErrorHint(`Authentication failed: ${(error as Error).message}`))
      setToken('')
      setUserId('')
    }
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

  function handleLogout(): void {
    playbackRequestIdRef.current += 1
    stopQuickConnect()

    if (token) {
      // Revokes the access token so it cannot be replayed after signing out.
      void logoutSession(serverUrl, token)
    }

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
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem('jellyfindsp.queue')
    localStorage.removeItem('jellyfindsp.queueServerUrl')
    clearPreloadCache()
    clearBufferedTrackCache()

    const audio = audioRef.current
    if (audio) {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
    }

    setStatus('Signed out from Jellyfin.')
  }

  async function handleSelectTrack(track: JellyfinAudioItem): Promise<void> {
    const audio = audioRef.current
    if (!audio) {
      return
    }

    const requestId = ++playbackRequestIdRef.current

    const sid = Math.random().toString(36).substring(2, 10)
    const streamUrl = buildStreamUrl(serverUrl, track.Id, token, userId, transcodingOptions, sid)
    setSelectedTrack(track)
    expectedDurationRef.current = msFromTicks(track.RunTimeTicks) / 1000
    setDuration(expectedDurationRef.current)

    const cachedPeaks = scrubberPeakCacheRef.current[track.Id]
    setScrubberPeaks(cachedPeaks ?? [])

    if (!cachedPeaks) {
      void ensureWaveformCached(track.Id).then(() => {
        const refreshed = scrubberPeakCacheRef.current[track.Id]
        if (refreshed) {
          setScrubberPeaks(refreshed)
        }
      })
    }

    if (!bufferedTrackUrlCacheRef.current[track.Id]) {
      setStatus(`Caching current track: ${track.Name}...`)
      void ensureTrackBuffered(track.Id)
    }

    const bufferedUrl = bufferedTrackUrlCacheRef.current[track.Id]

    audio.crossOrigin = 'anonymous'
    audio.setAttribute('playsinline', 'true')
    audio.src = bufferedUrl ?? streamUrl
    audio.load()
    if (isPlaybackEcoMode && isSpeedEnabled) {
      audio.playbackRate = playbackRate
      applyPreservePitch(audio, false)
    } else {
      audio.playbackRate = effectiveRate
      applyPreservePitch(audio, tempoMultiplier !== 1 && !isPlaybackEcoMode)
    }

    if (requestId !== playbackRequestIdRef.current) {
      return
    }

    try {
      await engineRef.current.setupForElement(audio, {
        lowPassFrequency,
        lowPassQ,
        lowPassEnabled: isLowPassEnabled,
        lowPassClipGuardEnabled: isReduceClippingEnabled,
        masterVolume,
        phaserEnabled: isPhaserEnabled,
        phaserMinFreq,
        phaserMaxFreq,
        phaserRate,
        phaserDepth,
        phaserFeedback,
        isTranscoded: isTranscodingEnabled,
        isIOS: /iPad|iPhone|iPod/.test(navigator.userAgent),
      })
    } catch (error) {
      // Without the graph there is no analyser and no output, so surface the
      // failure instead of leaving it as an unhandled rejection.
      const reason =
        error instanceof Error && error.message
          ? error.message
          : 'Unknown audio setup failure'
      setStatus(withPersistentErrorHint(`Audio setup failed: ${reason}`))
    }


    try {
      if (requestId !== playbackRequestIdRef.current) {
        return
      }

      await engineRef.current.resume()
      await audio.play()
      setIsPlaying(true)
      if (!playedTrackIdsRef.current.has(track.Id)) {
        playedTrackIdsRef.current.add(track.Id)
        setSessionSongsPlayed((prev) => prev + 1)
        setTotalSongsPlayed((prev) => {
          const next = prev + 1
          totalSongsPlayedRef.current = next
          return next
        })
      }
      setStatus(`Now playing: ${track.Name}`)
    } catch (error) {
      const reason =
        error instanceof Error && error.message
          ? error.message
          : 'Unknown playback failure'
      setStatus(withPersistentErrorHint(`Playback failed: ${reason}`))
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
    if (currentIndex <= 0) {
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
    if (currentIndex < 0 || currentIndex >= tracks.length - 1) {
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

  function handleScrub(timeSec: number): void {
    const audio = audioRef.current
    if (!audio || Number.isNaN(timeSec)) {
      return
    }

    const maxTime = getPlaybackDuration() || (Number.isFinite(audio.duration) ? audio.duration : 0)
    const clamped = Math.min(maxTime, Math.max(0, timeSec))
    const trackId = selectedTrack?.Id
    const wasPlaying = !audio.paused
    const needsBufferedPause = Boolean(trackId && cachingMode !== 'none' && !bufferedTrackUrlCacheRef.current[trackId])

    if (needsBufferedPause && wasPlaying) {
      audio.pause()
      setIsPlaying(false)
    }

    audio.currentTime = clamped
    setCurrentTime(clamped)

    if (!needsBufferedPause || !trackId) {
      return
    }

    void ensureTrackBuffered(trackId).then(() => {
      if (audioRef.current !== audio || selectedTrack?.Id !== trackId) {
        return
      }

      const bufferedDuration = getPlaybackDuration() || audio.duration || clamped
      audio.currentTime = Math.min(bufferedDuration, clamped)
    })
  }

  async function handleTrackEnded(): Promise<void> {
    if (queue.length > 0) {
      await playNextInQueue()
      return
    }

    const currentIndex = getSelectedIndex()
    if (currentIndex < 0) {
      return
    }

    const nextIndex = currentIndex + 1
    if (nextIndex >= tracks.length) {
      setIsPlaying(false)
      setStatus('Reached end of current list.')
      return
    }

    await playTrackAtIndex(nextIndex)
  }

  function scrubFromPointer(event: ReactMouseEvent<HTMLCanvasElement> | React.TouchEvent<HTMLCanvasElement>): void {
    if (!selectedTrack || duration <= 0) {
      return
    }

    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width) {
      return
    }

    const clientX = 'touches' in event
      ? event.touches[0].clientX
      : (event as ReactMouseEvent).clientX

    const offsetX = clientX - rect.left
    const peaks = scrubberPeaks.length ? scrubberPeaks : new Array(160).fill(0.18)
    const barCount = peaks.length
    const barGap = 1
    const barWidth = Math.max(1, rect.width / barCount - barGap)
    const renderedWidth = barCount * (barWidth + barGap) - barGap
    const ratio = Math.min(1, Math.max(0, offsetX / Math.max(1, renderedWidth)))
    handleScrub(ratio * duration)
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

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) {
      return
    }

    const updateCurrentTime = (): void => {
      setCurrentTime(audio.currentTime || 0)
    }

    const updateDuration = (): void => {
       const metadataDuration = Number.isFinite(audio.duration) ? audio.duration : 0
       const stableDuration = expectedDurationRef.current || metadataDuration
       setDuration(stableDuration)
     }

    const handleEnded = async () => {
       await handleTrackEnded()
     }

     audio.addEventListener('timeupdate', updateCurrentTime)
     audio.addEventListener('loadedmetadata', updateDuration)
     audio.addEventListener('durationchange', updateDuration)
     audio.addEventListener('ended', handleEnded)

     // iOS backup: Poll for track end since 'ended' event may not fire reliably on iOS
     let lastTime = audio.currentTime
     let stallCount = 0
     const iOSPollingInterval = setInterval(() => {
       if (audio.ended || (audio.currentTime >= audio.duration && audio.duration > 0)) {
         clearInterval(iOSPollingInterval)
         void handleTrackEnded()
       }
       // Detect stalling near end (iOS HLS issue)
       if (Math.abs(audio.currentTime - lastTime) < 0.1 && audio.currentTime > 0 && audio.duration > 0 && audio.currentTime >= audio.duration - 0.5) {
         stallCount++
         if (stallCount > 5) {
           clearInterval(iOSPollingInterval)
           void handleTrackEnded()
         }
       } else {
         stallCount = 0
       }
       lastTime = audio.currentTime
     }, 500)

     return () => {
       audio.removeEventListener('timeupdate', updateCurrentTime)
       audio.removeEventListener('loadedmetadata', updateDuration)
       audio.removeEventListener('durationchange', updateDuration)
       audio.removeEventListener('ended', handleEnded)
       clearInterval(iOSPollingInterval)
     }
  }, [])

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
    if (presetQuery || !isVizExpanded || vizMode !== 'milkdrop' || !presetWindow.length) return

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
    if (vizMode === 'milkdrop') {
      document.body.classList.add('viz-milkdrop')
    } else {
      document.body.classList.remove('viz-milkdrop')
    }
    return () => document.body.classList.remove('viz-milkdrop')
  }, [vizMode])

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
      isPlaybackEcoMode,
      adjustPitch,
      isLowPassEnabled,
      isReduceClippingEnabled,
      lowPassFrequency,
      lowPassQ,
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
    }
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
  }, [
    masterVolume,
    isSpeedEnabled,
    speedPercent,
    adjustPitch,
    isLowPassEnabled,
    isReduceClippingEnabled,
    lowPassFrequency,
    lowPassQ,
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
    clearPreloadCache()
    clearBufferedTrackCache()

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

      const localDuration = durationRef.current
      const progress = localDuration > 0 ? currentTimeRef.current / localDuration : 0
      const peaks = scrubberPeaks.length ? scrubberPeaks : new Array(160).fill(0.18)
      const barCount = peaks.length
      const barGap = 1
      const barWidth = Math.max(1, size.width / barCount - barGap)

      for (let i = 0; i < barCount; i += 1) {
        const peak = peaks[i] ?? 0
        const barHeight = Math.max(2, peak * (size.height - 4))
        const x = i * (barWidth + barGap)
        const y = (size.height - barHeight) / 2
        const barProgress = i / barCount

        scrubberCtx.fillStyle =
          barProgress <= progress
            ? 'rgba(255, 159, 47, 0.95)'
            : 'rgba(214, 223, 236, 0.72)'
        scrubberCtx.fillRect(x, y, barWidth, barHeight)
      }

      rafId = requestAnimationFrame(draw)
    }

    rafId = requestAnimationFrame(draw)

    return () => {
      cancelAnimationFrame(rafId)
    }
  }, [scrubberPeaks])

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
        if (!preloadAudioCacheRef.current[trackId]) {
          const preloadAudio = new Audio()
          preloadAudio.preload = 'auto'
          preloadAudio.src =
            bufferedTrackUrlCacheRef.current[trackId] ??
            buildStreamUrl(serverUrl, trackId, token, userId, transcodingOptions)
          preloadAudio.load()
          preloadAudioCacheRef.current[trackId] = preloadAudio
        }

        void ensureTrackBuffered(trackId)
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

      if (event.key === 'F11') {
        event.preventDefault()
        return
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault()
        void handlePrevTrack()
      }

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        void handleNextTrack()
      }
    }

    window.addEventListener('keydown', onKeyDown)

    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [selectedTrack, tracks])

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
      return
    }

    const mediaSession = navigator.mediaSession

    if (selectedTrack) {
      mediaSession.metadata = new MediaMetadata({
        title: selectedTrack.Name,
        artist: selectedTrack.Artists?.join(', ') || 'Unknown artist',
        album: selectedTrack.Album || 'Jellyfin Library',
        artwork: [
          {
            src: buildImageUrl(serverUrl, selectedTrack.Id, token),
            sizes: '512x512',
            type: 'image/jpeg',
          },
        ],
      })
    }

    mediaSession.playbackState = isPlaying ? 'playing' : 'paused'
    mediaSession.setActionHandler('play', () => {
      void togglePlayback()
    })
    mediaSession.setActionHandler('pause', () => {
      void togglePlayback()
    })
    mediaSession.setActionHandler('previoustrack', () => {
      void handleRestartOrPrev()
    })
    mediaSession.setActionHandler('nexttrack', () => {
      void handleNextTrack()
    })
    mediaSession.setActionHandler('seekbackward', () => handleSeek(-10))
    mediaSession.setActionHandler('seekforward', () => handleSeek(10))
    mediaSession.setActionHandler('seekto', (details) => {
      if (details.seekTime !== undefined) {
        handleScrub(details.seekTime)
      }
    })

    return () => {
      mediaSession.setActionHandler('play', null)
      mediaSession.setActionHandler('pause', null)
      mediaSession.setActionHandler('previoustrack', null)
      mediaSession.setActionHandler('nexttrack', null)
      mediaSession.setActionHandler('seekbackward', null)
      mediaSession.setActionHandler('seekforward', null)
      mediaSession.setActionHandler('seekto', null)
    }
  }, [selectedTrack, isPlaying, currentTime, duration, serverUrl, token])

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (!document.hidden && isPlaying) {
        void engineRef.current.resume()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [isPlaying])

  async function togglePlayback(): Promise<void> {
    const audio = audioRef.current
    if (!audio || !selectedTrack) {
      return
    }

    if (audio.paused) {
      try {
        await engineRef.current.resume()
        await audio.play()
        setIsPlaying(true)
      } catch {
        setStatus(withPersistentErrorHint('Click the page once to unlock audio playback.'))
      }
      return
    }

    audio.pause()
    setIsPlaying(false)
  }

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
            void handleSelectTrack(track)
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
                    onChange={(event) => setServerUrl(event.target.value)}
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
                          onChange={(event) => setCacheLimitMb(Math.max(64, Number(event.target.value) || 4096))}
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

          <div className="control-card">
            <div className={`menu-head ${isSpeedExpanded ? 'expanded' : ''}`}>
              <h2 onClick={() => setIsSpeedExpanded((prev: boolean) => !prev)}>Speed</h2>
              <div className="menu-actions">
                <button
                  type="button"
                  className="reset-btn"
                  onClick={() => {
                    setSpeedPercent(80)
                    setAdjustPitch(true)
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
                        min={0.6}
                        max={1.6}
                        step={0.01}
                        onChange={(val) => setSpeedPercent(val * 100)}
                        onReset={() => setSpeedPercent(100)}
                      />
                    </div>

                    <div style={{ flex: '1', display: 'flex', flexDirection: 'column', justifyContent: 'space-around' }}>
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
                          checked={isPlaybackEcoMode}
                          onChange={(event) => setIsPlaybackEcoMode(event.target.checked)}
                        />
                        Performance Saver
                      </label>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <div className="control-card">
            <div className={`menu-head ${isLowPassExpanded ? 'expanded' : ''}`}>
              <h2 onClick={() => setIsLowPassExpanded((prev: boolean) => !prev)}>Low Pass</h2>
              <div className="menu-actions">
                <button
                  type="button"
                  className="reset-btn"
                  onClick={() => {
                    setLowPassFrequency(55)
                    setLowPassQ(0.80)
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
                  <div className="range-slider-container low-pass-cutoff-slider">
                    <div className="range-slider-header">
                      <span className="range-slider-label">Low-pass Cutoff (Hz)</span>
                      <div className="range-slider-values">
                        <input
                          type="number"
                          className="param-input"
                          min="10"
                          max="10000"
                          value={Math.round(lowPassFrequency)}
                          onChange={(e) => setLowPassFrequency(Math.max(10, Math.min(10000, Number(e.target.value))))}
                        />
                      </div>
                    </div>
                    <div className="range-slider-wrap">
                      <input
                        type="range"
                        min={10}
                        max={10000}
                        step={1}
                        value={lowPassFrequency}
                        onChange={(event) => setLowPassFrequency(Number(event.target.value))}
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

                  <div style={{ display: 'flex', alignItems: 'center', gap: '1rem' }}>
                    <div style={{ flex: '0 0 33%', display: 'flex', alignItems: 'center' }}>
                      <Knob
                        label="Q / Resonance"
                        value={lowPassQ}
                        min={0.01}
                        max={5}
                        step={0.01}
                        onChange={(val) => setLowPassQ(val)}
                        onReset={() => setLowPassQ(0.80)}
                      />
                    </div>

                    <div style={{ flex: '1', display: 'flex', alignItems: 'center' }}>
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
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <div className="control-card">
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

                  {vizMode === 'milkdrop' && (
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
                {formatDuration(currentTime * 1000)} / {formatDuration(duration * 1000)}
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
            onPause={() => setIsPlaying(false)}
            onPlay={() => setIsPlaying(true)}
            onEnded={() => {
              void handleTrackEnded()
            }}
          />
        </section>
      </main>

      <div 
        className="playbar-hide-tab"
        onClick={() => setIsPlaybarHidden(true)}
        title="Hide playbar"
      />

      {isPlaybarHidden && (
        <div 
          className="playbar-reveal-zone"
          onClick={() => setIsPlaybarHidden(false)}
        />
      )}

      <aside className={`bottom-player-bar ${isPlaybarHidden ? 'playbar-hidden' : ''} ${!isPlaybarHidden ? 'playbar-visible' : ''}`}>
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
                    {formatDuration(currentTime * 1000)} / {formatDuration(duration * 1000)}
                  </div>
                </div>
              </>
            )}
          </div>

          <div className="player-center">
            <Transport 
              isPlaying={isPlaying}
              onTogglePlay={() => { void togglePlayback() }}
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
