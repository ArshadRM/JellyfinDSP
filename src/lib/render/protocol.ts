import { LYRIC_DENSITY_DEFAULT, LYRIC_DENSITY_MAX, LYRIC_DENSITY_MIN } from '../lyricSplat.ts'
import type { LyricLine } from '../lyrics.ts'

export const RENDER_PROTOCOL_VERSION = 1

export interface RenderSettings {
  mode: 'milkdrop' | 'lyrics' | 'waveform'
  themeId: string
  useAscii: boolean
  cellSize: number
  fullscreen: boolean
  lyricsEnabled: boolean
  lyricDensity: number
  lyricCase: 'normal' | 'upper'
  asciiFont: string
  lyricFlip: 'off' | 'cells' | 'all' | 'instant'
  titleEnabled: boolean
  reducedMotion: boolean
  pixelRatio: number
}

const defaults: RenderSettings = {
  mode: 'milkdrop',
  themeId: 'violet',
  useAscii: true,
  cellSize: 6,
  fullscreen: false,
  lyricsEnabled: true,
  lyricDensity: LYRIC_DENSITY_DEFAULT,
  lyricCase: 'upper',
  asciiFont: 'monospace',
  lyricFlip: 'off',
  titleEnabled: true,
  reducedMotion: false,
  pixelRatio: 1,
}

export const SETTINGS_KEYS: readonly (keyof RenderSettings)[] =
  Object.freeze(Object.keys(defaults) as (keyof RenderSettings)[])

export function buildSettingsSnapshot(
  partial: Partial<RenderSettings>,
  previous = defaults,
): RenderSettings {
  const { mode, lyricCase, lyricFlip, lyricDensity, cellSize, pixelRatio } = partial
  return {
    mode: mode === 'milkdrop' || mode === 'lyrics' || mode === 'waveform' ? mode : previous.mode,
    themeId: typeof partial.themeId === 'string' ? partial.themeId : previous.themeId,
    useAscii: typeof partial.useAscii === 'boolean' ? partial.useAscii : previous.useAscii,
    cellSize: typeof cellSize === 'number' && Number.isFinite(cellSize) && cellSize > 0 ? cellSize : previous.cellSize,
    fullscreen: typeof partial.fullscreen === 'boolean' ? partial.fullscreen : previous.fullscreen,
    lyricsEnabled: typeof partial.lyricsEnabled === 'boolean' ? partial.lyricsEnabled : previous.lyricsEnabled,
    lyricDensity: typeof lyricDensity !== 'number' ? previous.lyricDensity
      : Number.isNaN(lyricDensity) ? LYRIC_DENSITY_DEFAULT
      : Math.min(LYRIC_DENSITY_MAX, Math.max(LYRIC_DENSITY_MIN, lyricDensity)),
    lyricCase: lyricCase === 'normal' || lyricCase === 'upper' ? lyricCase : previous.lyricCase,
    asciiFont: typeof partial.asciiFont === 'string' ? partial.asciiFont : previous.asciiFont,
    lyricFlip: lyricFlip === 'off' || lyricFlip === 'cells' || lyricFlip === 'all' || lyricFlip === 'instant'
      ? lyricFlip : previous.lyricFlip,
    titleEnabled: typeof partial.titleEnabled === 'boolean' ? partial.titleEnabled : previous.titleEnabled,
    reducedMotion: typeof partial.reducedMotion === 'boolean' ? partial.reducedMotion : previous.reducedMotion,
    pixelRatio: typeof pixelRatio === 'number' && Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : previous.pixelRatio,
  }
}

export type RenderViewport = { width: number; height: number }
export type RenderSize = { w: number; h: number; viewport: RenderViewport }
export type RenderMaskKind = 'lyric' | 'title'
export type RenderMask = {
  kind: RenderMaskKind
  bitmap: ImageBitmap
  cols: number
  rows: number
  meta: Record<string, unknown>
}
export type RenderTitle = { key: string; main: string; sub: string }
/** atWall is a timestamp in milliseconds on the performance.timeOrigin timeline. */
export type RenderClock = { mediaSec: number; atWall: number; rate: number; tick?: number }
export type RenderLines = { key: string; lines: LyricLine[]; activeIndex: number }
export type RenderAudioBytes = {
  timeByteArray: Int8Array | Uint8Array
  timeByteArrayL: Int8Array | Uint8Array
  timeByteArrayR: Int8Array | Uint8Array
}
/** Port handshake: 1024 Int32 header words (word 0 is an odd/even write sequence),
 * followed by three 1024-sample Float32 planes in mono, left, right order.
 * The producer makes the sequence odd before writing and publishes an even value after. */
export type RenderAudioHandshake = { sab: SharedArrayBuffer }

export type RenderCommand =
  | ({ kind: 'init'; version: typeof RENDER_PROTOCOL_VERSION; canvas: OffscreenCanvas
      frameMs: number; bcUrl: string; presetsUrl: string; settings: RenderSettings; hidden: boolean } & RenderSize)
  | { kind: 'settings'; settings: RenderSettings }
  // The envelope owns its discriminator. The mask payload owns the lyric/title discriminator.
  | { kind: 'mask'; mask: RenderMask }
  | ({ kind: 'clock' } & RenderClock)
  | ({ kind: 'lines' } & RenderLines)
  | { kind: 'preset'; name: string }
  | ({ kind: 'title' } & RenderTitle)
  | { kind: 'ping' }
  | { kind: 'visibility'; hidden: boolean }
  | ({ kind: 'resize' } & RenderSize)
  | { kind: 'audioPort'; port: MessagePort }
  | { kind: 'audioRelay'; bytes: RenderAudioBytes }
  | { kind: 'stop' }

export type RenderRequest = RenderCommand & { seq: number }

export type RenderStats = {
  kind: 'stats'
  frames: number
  fps: number
  frameCostP50: number | null
  frameCostP95: number | null
  frameCostMax: number | null
  glErr: number | null
  /** Reveal diagnostics: what the last DRAWN frame used. Null on frames that drew nothing,
   * so a hidden tab or waveform mode cannot report a reveal that never happened. */
  lyricT: number | null
  lyricOpacity: number | null
  lyricLineStart: number | null
  mediaNow: number | null
  clockRate: number | null
  visibleCycleMs: number
  hiddenMs: number
  masks: number
}

export type RenderResponse =
  | { kind: 'ready'; seq: number; version: typeof RENDER_PROTOCOL_VERSION; presetNames: string[]; presetName: string }
  | RenderStats
  | { kind: 'fatal'; why: string; seq: number }
  | { kind: 'ack'; seq: number; command: RenderCommand['kind'] }
  | { kind: 'pong'; seq: number }
  | { kind: 'frame'; frameId: number; drawnAt: number | null }
  | { kind: 'maskAck'; seq: number; maskKind: RenderMaskKind }
  | { kind: 'presetAck'; seq: number; name: string; applied: boolean }
  | { kind: 'contextLost' }
