import type { AudioEngine } from './audioEngine'
import {
  LYRIC_CASE_DEFAULT,
  findActiveLine, splatChars, type LyricCase, type LyricLine,
} from './lyrics'
import {
  layoutLyricSplat,
  splatSeed,
  LYRIC_DENSITY_DEFAULT,
  LYRIC_DENSITY_MAX,
  LYRIC_DENSITY_MIN,
} from './lyricSplat'
import {
  createRenderCore, DEFAULT_CHARSET, lyricRevealTime, normalizeAsciiFontFamily,
  orientLyricMask, orientTitleMask, titleColorForTheme, TITLE_DURATION_S, VIZ_THEMES,
  writeTitleEnvelope, type AsciiFont, type TitleEnvelope,
} from './render/core'

export { DEFAULT_CHARSET, VIZ_THEMES, type VisualTheme } from './render/core'

export type VizMode = 'waveform' | 'milkdrop' | 'lyrics'
export type WaveformStyle = 'line' | 'bars' | 'mirror'
export type VizLabelPosition = 'top' | 'middle' | 'bottom'

/**
 * Which way the lyric sweep runs. `cells` reverses only the lyric placement (rows
 * bottom-to-top, each row right-to-left), so the words run backwards over an
 * unchanged visual; `all` mirrors the whole ASCII grid vertically, lyrics included.
 * `instant` settles every lyric glyph at once in reading order.
 */
export type LyricFlip = 'off' | 'cells' | 'all' | 'instant'

const BLACKLIST = new Set([
  'martin - The Bridge of Khazad-Dum',
  'martin - witchcraft reloaded',
  'flexi + amandio c - organic [random mashup]',
  'sawtooth grin roam',
  'Aderrasi - Songflower (Moss Posy)',
  'martin + flexi - diamond cutter [prismaticvortex.com] - camille - i wish i wish i wish i was constrained',
  'martin - extreme heat',
])

// Main and secondary font-size floors in grid rows. The visible letters occupy
// fewer rows than the font's em square, so the main needs the larger floor.
const TITLE_MIN_ROWS = 10
const TITLE_SUB_MIN_ROWS = 5
// Preserve room for several capitals across and both lines vertically at coarse
// scene cell sizes. The title can take a finer grid than the scene to do so.
const TITLE_MIN_GRID_COLS = 64
const TITLE_MIN_GRID_ROWS = TITLE_MIN_ROWS * 3
const TITLE_MAX_WIDTH = 0.9
// Lyric opacity envelope, in seconds.
const LYRIC_IN_S = 0.12
const LYRIC_OUT_S = 0.45
/** Mixed into the splat seed so a charset/flip change re-shuffles the layout. */
const LYRIC_SPLAT_SALT = 0x5f12

const FPS_THRESHOLD = 15
const COOLDOWN_MS = 3000
const PRESET_CYCLE_MS = 60000

function truncateTitle(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  if (ctx.measureText('…').width > maxWidth) return ''

  const chars = [...text]
  let low = 0
  let high = chars.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (ctx.measureText(`${chars.slice(0, mid).join('')}…`).width <= maxWidth) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return `${chars.slice(0, low).join('')}…`
}

export interface VisualizerConfig {
  engine: AudioEngine
  displayCanvas: HTMLCanvasElement
  milkdropCanvas: HTMLCanvasElement
}

export class Visualizer {
  private engine: AudioEngine
  private displayCanvas: HTMLCanvasElement
  private milkdropCanvas: HTMLCanvasElement
  private displayCtx: CanvasRenderingContext2D | null = null

  private mode: VizMode = 'milkdrop'
  private running = false
  private animFrameId = 0

  private waveformColor = 'rgba(215, 235, 255, 0.45)'
  private waveformLineWidth = 1.35
  private waveformStyle: WaveformStyle = 'line'
  private isFullscreen = false

  private butterchurnReady = false
  private butterchurnInitializing = false
  private butterchurnInitFailures = 0
  private butterchurnNextInitAt = 0
  // Set by `webglcontextlost`. The render loop uses it to ask for a fresh context
  // instead of drawing into a compositor that is gone.
  private glLost = false
  // The same for butterchurn's own offscreen context: while it is gone, its canvas
  // has nothing to give us and feeding it every frame is pointless.
  private sceneLost = false
  private butterchurnViz: ReturnType<typeof import('butterchurn').default.createVisualizer> | null = null
  /**
   * The scene factory from the last successful init. Butterchurn builds its
   * framebuffers, textures and shaders in the constructor, so after the offscreen
   * canvas loses its WebGL context the old renderer is unusable: restoration has to
   * build a NEW one through this factory, not reload a preset into the dead instance.
   */
  private createScene: ((canvas: HTMLCanvasElement) => ReturnType<typeof import('butterchurn').default.createVisualizer>) | null = null
  private offscreenCanvas: HTMLCanvasElement | null = null
  private gl: WebGLRenderingContext | null = null
  private renderCore: ReturnType<typeof createRenderCore> | null = null
  private font: AsciiFont | null = null
  private charset = DEFAULT_CHARSET
  private asciiFont = 'monospace'
  private cellSize = 6
  private useAscii = 1.0
  private themeId: string | null = null
  private presets: Record<string, unknown> = {}
  private autoRamp = true

  private presetNames: string[] = []
  private currentPresetIndex = 0
  private lastPresetChangeTime = 0
  // Auto-cycle progress measured in VISIBLE milliseconds, and the last frame it was
  // accumulated against. See `advancePresetCycle`.
  private visibleCycleMs = 0
  private lastCycleFrame = 0
  private presetListener: ((currentName: string, names: string[]) => void) | null = null
  private lowFpsCounter = 0
  private framesThisSecond = 0
  private lastFpsTime = 0

  // Song-name title card: a mask canvas of one pixel per grid cell, uploaded as a
  // texture, with the envelope computed in the render loop (never from a timer —
  // background tabs clamp timers, which would freeze the card mid-reveal).
  private titleEnabled = true
  private titleMask: HTMLCanvasElement | null = null
  private titleMaskCtx: CanvasRenderingContext2D | null = null
  private titleMaskVersion = 0
  private titleCellSize = 6
  private titleStart: number | null = null
  private titleMain = ''
  private titleSub = ''
  // Identity of the song the current card describes. Two tracks can share a title and
  // an artist, so the words alone cannot say "this is the same song".
  private titleKey = ''
  private titlePending = false
  private titleMotionQuery: MediaQueryList | null | undefined
  private readonly titleEnvelope: TitleEnvelope = { reveal: 0, vanish: 0, dim: 0, opacity: 0, reducedMotion: false }
  private titleColor: [number, number, number] = [1, 1, 1]
  private titleFill = '#fff'
  private titleGlow = 'rgba(255, 255, 255, 0.75)'
  private waveformTitle: { main: string; sub: string; font: string; subFont: string; size: number } | null = null
  private hiddenAt: number | null = null

  // Lyric splat (the `lyrics` mode). The mask follows the title card's mechanism —
  // one texture pixel per grid cell, uploaded from a canvas, envelope driven by frames
  // — with the layout math in `lyricSplat.ts` and the parsing in `lyrics.ts`.
  private lyricEnabled = true
  private lyricDensity = LYRIC_DENSITY_DEFAULT
  private lyricFlip: LyricFlip = 'off'
  private lyricCase: LyricCase = LYRIC_CASE_DEFAULT
  private lyricLines: LyricLine[] = []
  private lyricHasUntimedStart = false
  private lyricKey = ''
  private lyricIndex = -1
  // rAF timestamp at the start of the line's opacity fade-in.
  private lyricStart: number | null = null
  private lyricLayoutNeeded = false
  private lyricMask: HTMLCanvasElement | null = null
  private lyricMaskCtx: CanvasRenderingContext2D | null = null
  private lyricMaskLine = -1
  /**
   * The line index whose layout was declined because the line has nothing drawable. It is
   * a rest, and `updateLyricState` treats it as "no line" — a live index here and a cleared
   * `lyricIndex` down there disagree on every frame and re-run the layout forever.
   */
  private lyricLayoutDeclined = -1
  private lyricMaskVersion = 0
  private lyricCell = 6
  private lyricPending = false
  private lyricFadeStart: number | null = null
  private lyricJoinSpan = 1
  private lyricOpacity = 0
  // Media seconds since the start of the current line.
  private lyricT = 0
  // Playback position in seconds, supplied by App. The visualizer has no business
  // reaching for the `<audio>` element: the element, its clock and its generation
  // races all belong to App.
  private lyricClock: (() => number) | null = null

  private lastRampTime = 0
  private baseCell = 6
  private targetCell = 6

  private butterchurnTimeData: Uint8Array<ArrayBuffer> | null = null
  private butterchurnTimeDataL: Uint8Array<ArrayBuffer> | null = null
  private butterchurnTimeDataR: Uint8Array<ArrayBuffer> | null = null

  constructor(config: VisualizerConfig) {
    this.engine = config.engine
    this.displayCanvas = config.displayCanvas
    this.milkdropCanvas = config.milkdropCanvas
    this.displayCtx = config.displayCanvas.getContext('2d')
  }

  setMode(mode: VizMode): void {
    if (mode === this.mode) return
    this.mode = mode
    this.syncCanvasVisibility()
    // A frame clock left running across a mode switch lets a short waveform visit
    // count toward the FIRST milkdrop frame after the switch, cycling a preset the
    // visitor has only just seen.
    this.lastCycleFrame = performance.now()
    // The splat's grid is the scene's cell size, which keeps ramping while the mode is
    // away; entering `lyrics` re-lays it out for the cell size it will draw at.
    if (mode === 'lyrics') this.lyricLayoutNeeded = true
    if (mode === 'waveform') {
      if (this.titlePending && this.titleStart === null) this.titleStart = performance.now()
      this.layoutWaveformTitle()
    }
  }

  private syncCanvasVisibility(): void {
    this.displayCanvas.style.display = this.mode === 'waveform' ? 'block' : 'none'
  }

  setWaveformColor(color: string): void { this.waveformColor = color }
  setWaveformLineWidth(width: number): void { this.waveformLineWidth = width }
  setWaveformStyle(style: WaveformStyle): void { this.waveformStyle = style }
  setFullscreen(isFs: boolean): void {
    if (isFs === this.isFullscreen) return
    this.isFullscreen = isFs
    if (this.mode === 'waveform') this.layoutWaveformTitle()
  }

  setCharset(charset: string): void {
    const next = charset || DEFAULT_CHARSET
    if (next === this.charset) return
    this.charset = next
    this.rebuildAsciiTexture()
  }

  setAsciiFont(family: string): void {
    const next = normalizeAsciiFontFamily(family)
    if (next === this.asciiFont) return
    this.asciiFont = next
    this.rebuildAsciiTexture()
  }

  private rebuildAsciiTexture(): void {
    if (!this.renderCore || this.glLost) return

    const previous = this.font
    const built = this.renderCore.buildAsciiTexture(this.asciiFont, this.charset)
    if (!built) return

    this.font = built
    if (previous) {
      if (built.atlasCount - built.lyricBase !== previous.atlasCount - previous.lyricBase) {
        this.lyricLayoutNeeded = true
      }
    }
  }

  setCellSize(size: number): void {
    this.cellSize = size
    this.baseCell = size
    this.targetCell = size
    if (this.gl && this.titleStart !== null) this.layoutTitleMask()
  }

  setUseAscii(use: boolean): void { this.useAscii = use ? 1.0 : 0.0 }

  setTheme(themeId: string): void {
    const theme = VIZ_THEMES.find(t => t.id === themeId) || VIZ_THEMES[1]
    this.themeId = theme.id
    this.renderCore?.setPalette(theme.id)
    this.titleColor = titleColorForTheme(theme)
    const [r, g, b] = this.titleColor
    const rgb = `${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}`
    this.titleFill = `rgb(${rgb})`
    this.titleGlow = `rgba(${rgb}, 0.75)`
  }

  setAutoRamp(enabled: boolean): void { this.autoRamp = enabled }

  /**
   * Show the song name as a title card: the words are assembled out of the ASCII
   * cells themselves (see the `uTitle` pass in FRAG_SHADER), scramble in, hold, then
   * dissolve back into the visual. Fired once per song, not per tick.
   */
  setTrackTitle(main: string, sub = '', key?: string): void {
    const nextMain = (main ?? '').trim()
    const nextSub = (sub ?? '').trim()
    // Dedupe on the caller's identity token, not on the words: two different tracks
    // can share a title and artist (a single and its alternate take, a live and a
    // studio version), and each of them has to get its own card.
    const nextKey = key ?? `${nextMain}\u0000${nextSub}`

    if (nextKey === this.titleKey) {
      return
    }

    this.clearTrackTitle()
    this.titleKey = nextKey
    this.titleMain = nextMain
    this.titleSub = nextSub
    if (!this.titleEnabled || (!nextMain && !nextSub)) return

    this.titlePending = !this.gl
    if (this.gl || this.mode === 'waveform') this.titleStart = performance.now()
    if (this.gl) this.layoutTitleMask()
    if (this.mode === 'waveform') this.layoutWaveformTitle()
  }

  clearTrackTitle(): void {
    this.titleMain = ''
    this.titleSub = ''
    this.titleKey = ''
    this.titleStart = null
    this.titlePending = false
    this.waveformTitle = null
  }

  setTrackTitleEnabled(enabled: boolean): void {
    this.titleEnabled = enabled
    if (!enabled) {
      this.titleStart = null
      this.titlePending = false
    }
  }

  /** Fraction of grid cells the lyric splat fills. Values are clamped by the layout. */
  setLyricsDensity(fraction: number): void {
    this.lyricDensity = Math.min(LYRIC_DENSITY_MAX, Math.max(LYRIC_DENSITY_MIN, fraction))
    // A new density changes how many cells the live line claims.
    this.lyricLayoutNeeded = true
  }

  setLyricsFlip(mode: LyricFlip): void {
    if (mode === this.lyricFlip) return
    this.lyricFlip = mode
    this.lyricLayoutNeeded = true
  }

  setLyricCase(mode: LyricCase): void {
    if (mode === this.lyricCase) return
    this.lyricCase = mode
    this.lyricLayoutNeeded = true
  }

  setLyricsEnabled(enabled: boolean): void {
    this.lyricEnabled = enabled
    if (!enabled) {
      this.lyricIndex = -1
      this.lyricStart = null
      this.lyricFadeStart = null
      this.lyricOpacity = 0
    }
  }

  /**
   * The lines for the loaded track, plus the identity they belong to. A repeat of the
   * same key is ignored, so a stream reconnect of the same song does not restart the
   * splat from the top of the verse.
   */
  setLyrics(lines: LyricLine[], key: string): void {
    if (key === this.lyricKey) {
      return
    }

    this.lyricKey = key
    this.lyricLines = lines
    this.lyricHasUntimedStart = lines.some((line) => !Number.isFinite(line.start))
    this.lyricIndex = -1
    this.lyricLayoutDeclined = -1
    this.lyricStart = null
    this.lyricFadeStart = null
    this.lyricOpacity = 0
    this.lyricT = 0
    // No compositor yet: `initWebGL` arms the splat on the way in, exactly like a title
    // card set before GL exists.
    this.lyricPending = !this.gl && lines.length > 0
  }

  clearLyrics(): void {
    this.lyricKey = ''
    this.lyricLines = []
    this.lyricHasUntimedStart = false
    this.lyricIndex = -1
    this.lyricStart = null
    this.lyricFadeStart = null
    this.lyricOpacity = 0
    this.lyricPending = false
  }

  /** Where the playhead is, in seconds. App owns the element; this is the hand-off. */
  setLyricClock(getter: (() => number) | null): void {
    this.lyricClock = getter
  }

  /**
   * What the splat is showing right now, for the control card. The UI reads this
   * instead of keeping its own copy of the schedule, so the card can never disagree
   * with what is on screen.
   */
  getLyricProgress(): { index: number; total: number; text: string; progress: number } {
    const line = this.lyricIndex >= 0 ? this.lyricLines[this.lyricIndex] : null
    const now = this.lyricClock?.()
    let progress = 0
    if (line) {
      const elapsed = now !== undefined && Number.isFinite(now) ? now - line.start : this.lyricT
      progress = Number.isFinite(line.start)
        ? Math.min(1, Math.max(0, elapsed / this.lyricJoinSpan))
        : 1
    }

    return {
      index: this.lyricIndex >= 0 ? this.lyricIndex + 1 : 0,
      total: this.lyricLines.length,
      text: line?.text ?? '',
      progress,
    }
  }

  private lyricGridCellSize(): number {
    return Math.max(2, Math.min(64, Math.round(this.cellSize)))
  }

  /** Build one mask pixel per cell of the current scene grid. */
  private layoutLyricMask(lineIndex: number): void {
    this.lyricLayoutNeeded = false

    const line = this.lyricLines[lineIndex]
    const { width, height } = this.milkdropCanvas

    if (!line || !width || !height) {
      return
    }

    if (!this.gl || !this.font) {
      // Lines arrived before the compositor did; `initWebGL` lays out on the way in.
      this.lyricPending = true
      return
    }

    // The mask grid is quantized to whole cells, and the scene's cell size ramps
    // continuously, so the splat is rebuilt whenever it crosses a whole cell.
    const cell = this.lyricGridCellSize()
    const cols = Math.max(1, Math.floor(width / cell))
    const rows = Math.max(1, Math.floor(height / cell))
    const span = line.end - line.start
    const duration = Number.isFinite(span) ? Math.max(0.35, span) : 0.35
    this.lyricCell = cell
    this.lyricJoinSpan = duration

    const lyricGlyphCount = this.font.atlasCount - this.font.lyricBase
    const { glyphs, reveals } = splatChars(line, this.lyricCase, lyricGlyphCount)

    if (!glyphs.length) {
      // An empty line marks a rest. Drop the previous line's splat.
      //
      // The rest is remembered so the clock stops asking for a layout the mask already
      // answered with nothing: without this, the clock's index (a real line) and
      // `lyricIndex` (cleared here) disagree on every frame, and the layout runs again
      // each frame for the whole rest.
      this.lyricLayoutDeclined = lineIndex
      this.lyricMaskLine = lineIndex
      this.lyricIndex = -1
      this.lyricOpacity = 0
      return
    }

    const splat = layoutLyricSplat({
      cols,
      rows,
      glyphs,
      reveals,
      lineDuration: duration,
      density: this.lyricDensity,
      seed: splatSeed(this.lyricKey, lineIndex, LYRIC_SPLAT_SALT),
      // `cells` reverses the lyric sweep; `all` reverses the whole grid in the shader
      // and leaves the reading order alone.
      reverse: this.lyricFlip === 'cells',
    })

    if (!splat) {
      this.lyricIndex = -1
      this.lyricOpacity = 0
      return
    }

    if (!this.lyricMask) {
      this.lyricMask = document.createElement('canvas')
      this.lyricMaskCtx = this.lyricMask.getContext('2d')
    }

    const canvas = this.lyricMask
    const ctx = this.lyricMaskCtx

    if (!canvas || !ctx) {
      return
    }

    canvas.width = cols
    canvas.height = rows

    const image = ctx.createImageData(cols, rows)
    orientLyricMask(image.data, splat.data, cols, rows)
    ctx.putImageData(image, 0, 0)

    this.lyricMaskLine = lineIndex
    this.lyricMaskVersion += 1
  }

  /**
   * Update the splat on the frame that draws it. Opacity timings come from the rAF
   * timestamp, never a timer. Reveal follows the media position within the line.
   */
  private updateLyricState(t: number): void {
    if (!this.lyricEnabled) {
      this.lyricOpacity = 0
      this.lyricIndex = -1
      return
    }

    const mediaNow = this.lyricClock?.()
    const hasMediaTime = mediaNow !== undefined && Number.isFinite(mediaNow)
    let rawIndex = this.lyricIndex
    if (hasMediaTime) {
      rawIndex = findActiveLine(this.lyricLines, mediaNow)
      if (rawIndex < 0 && this.lyricHasUntimedStart) {
        // A malformed start has no reveal anchor. Use the preceding line's end
        // to place it in the schedule when its own end still defines a window.
        rawIndex = this.lyricLines.findIndex((line, i) => {
          const start = Number.isFinite(line.start) ? line.start : (this.lyricLines[i - 1]?.end ?? 0)
          return mediaNow >= start && mediaNow < line.end
        })
      }
    }
    // A line the mask declined (nothing drawable) is a rest, so the splat treats it as
    // "no line". Leaving it as a live index would fight the cleared `lyricIndex` on every
    // frame — a re-arm, a layout, a clear, forever.
    const index = rawIndex === this.lyricLayoutDeclined ? -1 : rawIndex

    if (index !== this.lyricIndex) {
      this.lyricIndex = index

      if (index >= 0) {
        // A new line starts a fresh layout and opacity fade.
        this.lyricStart = t
        this.lyricOpacity = 0
        this.lyricFadeStart = null
        this.lyricLayoutNeeded = true
      } else if (this.lyricOpacity > 0.01) {
        // The line finished, or the song ran out of lyrics. Dissolve, do not snap.
        this.lyricFadeStart = t
      }
    }

    // A fading line still occupies the current scene grid.
    const layoutLine = this.lyricFadeStart !== null ? this.lyricMaskLine : this.lyricIndex
    const cellQuantum = this.lyricGridCellSize()
    if (layoutLine >= 0 && (this.lyricLayoutNeeded || cellQuantum !== this.lyricCell || !this.lyricMask)) {
      this.layoutLyricMask(layoutLine)
    }

    if (this.lyricIndex < 0) {
      if (this.lyricFadeStart !== null) {
        this.lyricOpacity = Math.max(0, 1 - (t - this.lyricFadeStart) / (LYRIC_OUT_S * 1000))
        if (this.lyricOpacity <= 0.01) {
          this.lyricFadeStart = null
          this.lyricStart = null
        }
      }
      return
    }

    if (hasMediaTime) {
      const line = this.lyricLines[this.lyricIndex]
      this.lyricT = lyricRevealTime(mediaNow, line.start, this.lyricJoinSpan)
    }
    const fadeInElapsed = Math.max(0, t - (this.lyricStart ?? t))
    this.lyricOpacity = Math.min(1, fadeInElapsed / (LYRIC_IN_S * 1000))
  }

  /** Reuse a single envelope for both renderers. */
  /**
   * The reduced-motion preference from ONE cached MediaQueryList — no listener, and no
   * new query per frame. The title card and the lyric splat both read it.
   */
  private prefersReducedMotion(): boolean {
    if (this.titleMotionQuery === undefined) {
      this.titleMotionQuery = typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    }
    return this.titleMotionQuery?.matches ?? false
  }

  private titleFrame(t: number): typeof this.titleEnvelope | null {
    if (!this.titleEnabled || this.titleStart === null || t < this.titleStart) {
      return null
    }

    const s = (t - this.titleStart) / 1000
    if (s >= TITLE_DURATION_S) {
      this.titleStart = null
      this.titlePending = false
      return null
    }

    return writeTitleEnvelope(s, this.prefersReducedMotion(), this.titleEnvelope)
  }

  /** Lay out one mask pixel per title cell at the current scene cell size. */
  private layoutTitleMask(): void {
    const main = (this.titleMain || this.titleSub).toUpperCase()
    const sub = this.titleMain ? this.titleSub : ''
    const { width, height } = this.milkdropCanvas
    if (!main || !width || !height) return

    // Coarse scene cells (the auto-ramp) leave too few grid squares to spell words in,
    // so the title keeps a finer grid than the scene below that floor.
    const maxLegibleCell = Math.max(1, Math.floor(Math.min(width / TITLE_MIN_GRID_COLS, height / TITLE_MIN_GRID_ROWS)))
    const cell = Math.min(Math.max(4, Math.round(this.cellSize)), maxLegibleCell)
    const cols = Math.ceil(width / cell)
    const rows = Math.ceil(height / cell)

    if (!this.titleMask) {
      this.titleMask = document.createElement('canvas')
      this.titleMaskCtx = this.titleMask.getContext('2d')
    }

    const canvas = this.titleMask
    const ctx = this.titleMaskCtx

    if (!canvas || !ctx) {
      return
    }

    canvas.width = cols
    canvas.height = rows
    this.titleCellSize = cell

    orientTitleMask(ctx, rows)
    ctx.globalCompositeOperation = 'source-over'
    ctx.fillStyle = 'black'
    ctx.fillRect(0, 0, cols, rows)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    ctx.globalCompositeOperation = 'lighter'

    const maxWidth = cols * TITLE_MAX_WIDTH
    const font = (size: number): string => `700 ${Math.round(size)}px 'Rajdhani', 'Space Grotesk', monospace`

    const fit = (text: string, startSize: number, minSize: number): number => {
      let size = Math.max(minSize, startSize)
      while (size > minSize) {
        ctx.font = font(size)
        if (ctx.measureText(text).width <= maxWidth) {
          return size
        }
        size -= Math.max(1, Math.floor(size * 0.08))
      }
      ctx.font = font(minSize)
      return minSize
    }

    const mainSize = fit(main, Math.max(TITLE_MIN_ROWS, Math.floor(rows * 0.16)), TITLE_MIN_ROWS)
    const mainText = truncateTitle(ctx, main, maxWidth)
    const subSize = sub ? fit(sub, Math.floor(mainSize * 0.5), TITLE_SUB_MIN_ROWS) : 0
    const subText = sub ? truncateTitle(ctx, sub, maxWidth) : ''

    const cx = cols / 2
    const blockHeight = subText ? mainSize * 1.45 : mainSize
    const mainBaseline = rows * 0.18 + blockHeight
    // Flipped space: y counts from the BOTTOM of the screen, so the subtitle sits at a
    // larger baseline than the title (it renders underneath it), and the shadow offset
    // is +1, which lands down-and-right on screen.
    const subBaseline = mainBaseline + mainSize * 0.95

    // Blue is the shadow channel (a dimmer glyph in the shader), red is the fill.
    const drawLine = (text: string, size: number, baseline: number): void => {
      ctx.font = font(size)
      // One mask pixel is one cell, so the stroke is deliberately one cell: at the
      // 2-cell width a size/9 rule gives, adjacent strokes inside a letter merge and
      // the words turn into a solid band.
      ctx.lineWidth = 1

      ctx.fillStyle = '#0000ff'
      ctx.strokeStyle = '#0000ff'
      ctx.fillText(text, cx + 1, baseline - 1)
      ctx.strokeText(text, cx + 1, baseline - 1)

      ctx.fillStyle = '#ff0000'
      ctx.strokeStyle = '#ff0000'
      ctx.fillText(text, cx, baseline)
      ctx.strokeText(text, cx, baseline)
    }

    drawLine(mainText, mainSize, mainBaseline)
    if (subText) {
      drawLine(subText, subSize, subBaseline)
    }

    ctx.globalCompositeOperation = 'source-over'
    this.titleMaskVersion += 1
  }

  private layoutWaveformTitle(): void {
    const ctx = this.displayCtx
    const { width, height } = this.displayCanvas
    if (!ctx || this.titleStart === null || !width || !height) return

    const main = (this.titleMain || this.titleSub).toUpperCase()
    const sub = this.titleMain ? this.titleSub : ''
    const size = Math.max(18, Math.round(height * (this.isFullscreen ? 0.055 : 0.04)))
    const font = `700 ${size}px 'Rajdhani', 'Space Grotesk', sans-serif`
    const subFont = `500 ${Math.round(size * 0.55)}px 'Rajdhani', 'Space Grotesk', sans-serif`
    const maxWidth = width * TITLE_MAX_WIDTH
    ctx.font = font
    const fittedMain = truncateTitle(ctx, main, maxWidth)
    ctx.font = subFont
    const fittedSub = sub ? truncateTitle(ctx, sub, maxWidth) : ''
    this.waveformTitle = { main: fittedMain, sub: fittedSub, font, subFont, size }
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.syncCanvasVisibility()
    this.resizeCanvases()
    const now = performance.now()
    this.lastFpsTime = now
    this.lastRampTime = now
    this.lastPresetChangeTime = now
    this.hiddenAt = document.hidden ? now : null
    document.addEventListener('visibilitychange', this.handleVisibility)
    this.animFrameId = requestAnimationFrame((t) => this.renderLoop(t))
    this.restartPresetCycle()
  }

  stop(): void {
    this.running = false
    cancelAnimationFrame(this.animFrameId)
    document.removeEventListener('visibilitychange', this.handleVisibility)
  }

  /**
   * The render loop skips frames while the tab is hidden, and the title card's envelope
   * is wall-clock time — so a card armed on a backgrounded page would surface half
   * revealed, or expire entirely. Freeze the card's clock while hidden and hand the
   * hidden time back to it on return.
   */
  private handleVisibility = (): void => {
    const now = performance.now()
    if (document.hidden) {
      this.hiddenAt ??= now
      return
    }

    if (this.hiddenAt !== null) {
      if (this.titleStart !== null) {
        this.titleStart += now - Math.max(this.hiddenAt, this.titleStart)
      }
      // Lyric opacity fades also pause while hidden. The reveal reads the playhead.
      if (this.lyricStart !== null) {
        this.lyricStart += now - Math.max(this.hiddenAt, this.lyricStart)
      }
      if (this.lyricFadeStart !== null) {
        this.lyricFadeStart += now - Math.max(this.hiddenAt, this.lyricFadeStart)
      }
      // The preset's cooldown window is viewing time as well: a preset picked right
      // before the tab went away must not have spent it offscreen.
      this.lastPresetChangeTime += now - Math.max(this.hiddenAt, this.lastPresetChangeTime)
      this.hiddenAt = null
      this.lastFpsTime = now
      this.framesThisSecond = 0
      // A slow preset is only blacklisted after three consecutive low samples. Samples
      // taken before the gap and after it are not a consecutive run, so the counter
      // restarts with the tab.
      this.lowFpsCounter = 0
      // The cycle clock resumes from now, so the frame that wakes the tab does not
      // count the whole hidden stretch as viewing time.
      this.lastCycleFrame = now
    }
  }

  resize(): void {
    this.resizeCanvases()
    if (this.butterchurnViz && this.offscreenCanvas) {
      const w = Math.floor(window.innerWidth / 2)
      const h = Math.floor(window.innerHeight / 2)
      this.offscreenCanvas.width = w
      this.offscreenCanvas.height = h
      try {
        this.butterchurnViz.setRendererSize(w, h)
      } catch { /* ignore */ }
    }

    // The mask is laid out in cells, so a viewport change changes its grid.
    if (this.gl && this.titleStart !== null) this.layoutTitleMask()
    // Same for the splat: its grid is the viewport divided by the cell size.
    if (this.lyricIndex >= 0 || this.lyricFadeStart !== null) this.lyricLayoutNeeded = true
    if (this.mode === 'waveform') this.layoutWaveformTitle()
  }

  dispose(): void {
    this.stop()
    this.unwatchContextLoss()
    this.releaseCompositor()
    if (this.gl) {
      this.gl.getExtension('WEBGL_lose_context')?.loseContext()
      this.gl = null
    }
    this.releaseScene()
    this.butterchurnReady = false
    this.butterchurnInitializing = false
    this.butterchurnInitFailures = 0
    this.butterchurnNextInitAt = 0
    this.presets = {}
    this.butterchurnTimeData = null
    this.butterchurnTimeDataL = null
    this.butterchurnTimeDataR = null
    this.titleMask = null
    this.titleMaskCtx = null
    this.clearTrackTitle()
    this.titleMotionQuery = undefined
    this.titleMaskVersion = 0
    this.lyricMask = null
    this.lyricMaskCtx = null
    this.clearLyrics()
    this.lyricMaskVersion = 0
    this.presetListener = null
  }

  private resizeCanvases(): void {
    const w = window.innerWidth
    const h = window.innerHeight
    if (this.displayCanvas.width !== w || this.displayCanvas.height !== h) {
      this.displayCanvas.width = w
      this.displayCanvas.height = h
    }
    if (this.milkdropCanvas.width !== w || this.milkdropCanvas.height !== h) {
      this.milkdropCanvas.width = w
      this.milkdropCanvas.height = h
    }
  }

  private isMilkdropReady(): boolean {
    // The offscreen renderer can survive while the display compositor loses its resources.
    return this.butterchurnReady && !this.glLost && !!this.renderCore && !!this.font
  }

  private ensureMilkdropReady(): void {
    if (this.isMilkdropReady() || this.butterchurnInitializing) return
    if (performance.now() < this.butterchurnNextInitAt) return

    // WebGL calls cannot rebuild a context that the browser still reports as lost.
    if (this.gl?.isContextLost()) return
    if (this.butterchurnReady) {
      this.handleContextRestored()
      return
    }

    // Butterchurn only needs an AudioContext: audio data is fed to it manually
    // from the engine's analyser each frame. Requiring the analyser here meant the
    // milkdrop background stayed black until a track had been selected.
    const ctx = this.engine.ensureContext()
    if (!ctx) return

    this.butterchurnInitializing = true

    try {
      type AnyRecord = Record<string, unknown>
      const bcRaw = (window as unknown as AnyRecord)['butterchurn'] as AnyRecord | undefined
      if (!bcRaw) {
        throw new Error('butterchurn global not found — ensure the CDN script is loaded')
      }
      const bc = (bcRaw.default ?? bcRaw) as AnyRecord
      const createVisualizerFn = (bc.createVisualizer ?? bcRaw.createVisualizer) as
        | ((ctx: AudioContext, canvas: HTMLCanvasElement, opts: Record<string, number>) => import('butterchurn').Visualizer)
        | undefined
      if (!createVisualizerFn) {
        throw new Error('Could not locate butterchurn.createVisualizer')
      }

      const prRaw = (window as unknown as AnyRecord)['butterchurnPresets'] as AnyRecord | undefined
      if (!prRaw) {
        throw new Error('butterchurnPresets global not found — ensure the CDN script is loaded')
      }
      const pr = (prRaw.default ?? prRaw) as AnyRecord
      const getPresetsFn = (pr.getPresets ?? prRaw.getPresets) as
        | (() => Record<string, unknown>)
        | undefined
      if (!getPresetsFn) {
        throw new Error('Could not locate butterchurn-presets.getPresets')
      }

      const halfW = Math.floor(window.innerWidth / 2)
      const halfH = Math.floor(window.innerHeight / 2)

      this.releaseScene()
      this.offscreenCanvas = document.createElement('canvas')
      this.offscreenCanvas.width = halfW
      this.offscreenCanvas.height = halfH

      // Kept for the scene-restore path: the same factory, the same sizes.
      this.createScene = (canvas) => createVisualizerFn(ctx, canvas, {
        width: canvas.width,
        height: canvas.height,
        pixelRatio: 1,
      })

      this.butterchurnViz = this.createScene(this.offscreenCanvas)

      this.butterchurnTimeData = new Uint8Array(1024)
      this.butterchurnTimeDataL = new Uint8Array(1024)
      this.butterchurnTimeDataR = new Uint8Array(1024)

      this.presets = getPresetsFn()
      this.presetNames = Object.keys(this.presets).filter(name => !BLACKLIST.has(name))
      this.currentPresetIndex = Math.floor(Math.random() * this.presetNames.length)

      this.butterchurnViz!.loadPreset(
        this.presets[this.presetNames[this.currentPresetIndex]],
        0,
      )

      this.gl = this.milkdropCanvas.getContext('webgl', {
        alpha: false,
        depth: false,
        stencil: false,
        antialias: false,
        preserveDrawingBuffer: false,
      })

      if (!this.gl) {
        // Butterchurn has drawn into the offscreen canvas, but with no compositor on
        // the display canvas nothing reaches the screen — and the render loop asks
        // for initialization every frame. Treat it as a failed attempt so the backoff
        // applies: browsers refuse a context at their tab limit, and a later frame
        // can succeed. Drop the visualizer with the attempt, so a retry does not
        // stack a fresh butterchurn (and its own WebGL context) on every pass.
        // Butterchurn 2.6.7 has no `dispose()`, so releasing the scene is done by hand:
        // drop the renderer, its listeners, and the canvas holding the WebGL context it
        // created. A retry must not stack a fresh butterchurn on every pass.
        this.releaseScene()
        throw new Error('WebGL context unavailable on the milkdrop canvas')
      }

      this.watchContextLoss()
      this.createCompositor(this.gl)
      if (!this.font) {
        // No glyph atlas means every frame would fail the render guard while
        // `butterchurnReady` says the visualizer works. Fail the attempt instead, so
        // the backoff below retries it.
        throw new Error('ASCII atlas upload failed')
      }
      this.initWebGL()

      this.glLost = false
      this.butterchurnReady = true
      // The queue UI can only be built once the preset names exist; tell it now.
      this.notifyPresetChange()
    } catch (err) {
      // The CDN scripts can be unreachable (offline, or a LAN-only deploy). The
      // render loop asks for initialization on every frame, so retrying straight
      // away would log 60 warnings a second forever — back off instead, while
      // still allowing a late-loading CDN to come good.
      this.butterchurnInitFailures += 1
      if (this.butterchurnInitFailures === 1) {
        console.warn('Failed to initialize butterchurn:', err)
      }
      // A half-built attempt must not be left referenced: the retry allocates exactly
      // one renderer and one display context, not one more of each per failed frame.
      this.releaseScene()
      this.releaseCompositor()
      if (this.gl) {
        this.gl.getExtension('WEBGL_lose_context')?.loseContext()
        this.gl = null
      }
      this.glLost = false
      this.butterchurnReady = false
      this.butterchurnNextInitAt = performance.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, this.butterchurnInitFailures))
    } finally {
      this.butterchurnInitializing = false
    }
  }

  private createCompositor(gl: WebGLRenderingContext): void {
    this.releaseCompositor()
    this.renderCore = createRenderCore({
      gl,
      canvasFactory: () => document.createElement('canvas'),
      textureUnits: { scene: 0, font: 1, palette: 2, title: 3, lyric: 4 },
    })
    this.font = this.renderCore.buildAsciiTexture(this.asciiFont, this.charset)
    if (this.themeId !== null) this.renderCore.setPalette(this.themeId)
  }

  private releaseCompositor(): void {
    this.renderCore?.dispose()
    this.renderCore = null
    this.font = null
  }

  private initWebGL(): void {
    this.renderCore?.rebuildProgram({ w: this.milkdropCanvas.width, h: this.milkdropCanvas.height })

    if (this.titlePending) {
      this.titlePending = false
      this.layoutTitleMask()
      this.titleStart ??= performance.now()
    }

    if (this.lyricPending) {
      // Lyrics arrived before the compositor did; the schedule is in hand now.
      this.lyricLayoutNeeded = true
      this.lyricStart ??= performance.now()
    }
  }

  /**
   * A page under GPU pressure loses its WebGL contexts, and a lost context never
   * comes back on its own: the browser only restores it if the page called
   * `preventDefault()` on `webglcontextlost`. Without this, a milkdrop canvas that
   * lost its compositor stayed blank for the rest of the session.
   */
  private watchContextLoss(): void {
    this.milkdropCanvas.addEventListener('webglcontextlost', this.handleContextLost)
    this.milkdropCanvas.addEventListener('webglcontextrestored', this.handleContextRestored)
    this.offscreenCanvas?.addEventListener('webglcontextlost', this.handleSceneContextLost)
    this.offscreenCanvas?.addEventListener('webglcontextrestored', this.handlePresetRestore)
  }

  /**
   * Drop the butterchurn renderer and everything it owns: its listeners, the canvas
   * carrying its WebGL context, and the scene factory. Used by a failed init (so a
   * retry allocates exactly one renderer) and by disposal.
   */
  private releaseScene(): void {
    if (this.offscreenCanvas) {
      this.offscreenCanvas.removeEventListener('webglcontextlost', this.handleSceneContextLost)
      this.offscreenCanvas.removeEventListener('webglcontextrestored', this.handlePresetRestore)
      const sceneGl = this.offscreenCanvas.getContext('webgl2') as
        | (WebGLRenderingContext & { getExtension(name: 'WEBGL_lose_context'): { loseContext(): void } | null })
        | null
      sceneGl?.getExtension('WEBGL_lose_context')?.loseContext()
    }
    this.butterchurnViz = null
    this.offscreenCanvas = null
    this.createScene = null
    this.sceneLost = false
  }

  private unwatchContextLoss(): void {
    this.milkdropCanvas.removeEventListener('webglcontextlost', this.handleContextLost)
    this.milkdropCanvas.removeEventListener('webglcontextrestored', this.handleContextRestored)
    this.offscreenCanvas?.removeEventListener('webglcontextlost', this.handleSceneContextLost)
    this.offscreenCanvas?.removeEventListener('webglcontextrestored', this.handlePresetRestore)
  }

  private handleContextLost = (event: Event): void => {
    // Without preventDefault the browser never offers a restore.
    event.preventDefault()
    this.glLost = true
    // Everything the context owned is gone. Recreate the compositor on restore.
    this.releaseCompositor()
  }

  private handleContextRestored = (): void => {
    // Stopping the render loop leaves the canvas alive. The browser can offer its
    // restored context before the next start, so rebuild it when the event arrives.
    const gl = this.milkdropCanvas.getContext('webgl', {
      alpha: false,
      depth: false,
      stencil: false,
      antialias: false,
      preserveDrawingBuffer: false,
    })

    if (!gl || gl.isContextLost()) {
      // Still no compositor: clear readiness so the render loop keeps asking, and
      // the same exponential backoff that covers a missing CDN covers this.
      this.butterchurnReady = false
      this.releaseCompositor()
      this.gl = null
      this.butterchurnInitFailures += 1
      this.butterchurnNextInitAt = performance.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, this.butterchurnInitFailures))
      return
    }

    this.gl = gl
    this.glLost = false
    // A card that was mid-reveal when the context went: re-layout it into the new
    // texture, keeping its envelope where it was. `||=` because a card armed while the
    // context was null (`initWebGL` queued it) must not be wiped by this line.
    this.titlePending ||= this.titleStart !== null
    // The splat is in the same position: a live line needs its mask in the new context,
    // and a schedule that arrived while `gl` was null was never laid out at all.
    this.lyricPending ||= this.lyricLines.length > 0
    this.createCompositor(gl)

    if (!this.font) {
      // A context that is being restored is not always ready for a texture upload the
      // instant the event fires. Leaving `font` null with `butterchurnReady` true means
      // every frame fails the render guard and the background stays blank forever, so
      // hand it back to the init path: clear readiness, let the same exponential
      // backoff retry the whole setup on a later frame.
      this.butterchurnReady = false
      this.releaseCompositor()
      this.gl = null
      this.butterchurnInitFailures += 1
      this.butterchurnNextInitAt = performance.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, this.butterchurnInitFailures))
      return
    }

    this.initWebGL()
  }

  /**
   * Butterchurn draws on the offscreen canvas with a context of its own. Its resources
   * are not ours to rebuild, so the most we can do is accept the loss (preventDefault
   * is what makes the browser restore it at all) and reload the current preset once the
   * context is back — its shader state went with the old one.
   */
  private handleSceneContextLost = (event: Event): void => {
    event.preventDefault()
    this.sceneLost = true
  }

  private handlePresetRestore = (): void => {
    // The renderer's own GL resources died with the context, so build a fresh one from
    // the stored factory and load the current preset into IT. Clearing `sceneLost`
    // with the old instance still in hand is how a restored canvas stayed blank.
    const name = this.presetNames[this.currentPresetIndex]
    if (!this.offscreenCanvas || !this.createScene || !name || !this.presets[name]) {
      return
    }

    try {
      const next = this.createScene(this.offscreenCanvas)
      next.loadPreset(this.presets[name], 0)
      this.butterchurnViz = next
      this.sceneLost = false
    } catch (err) {
      // A renderer we cannot rebuild must not be referenced by the render loop, and
      // the next attempt goes through the same init backoff as a missing CDN.
      console.warn('Failed to rebuild the milkdrop scene:', err)
      this.butterchurnViz = null
      this.butterchurnReady = false
      this.butterchurnInitFailures += 1
      this.butterchurnNextInitAt = performance.now() + Math.min(30_000, 1000 * 2 ** Math.min(5, this.butterchurnInitFailures))
    }
  }

  private renderLoop(t: number): void {
    if (!this.running) return

    if (document.hidden) {
      this.animFrameId = requestAnimationFrame((tt) => this.renderLoop(tt))
      return
    }

    try {
      if (this.mode === 'waveform') {
        // The cycle measures visible milkdrop time: frames spent in waveform mode
        // rebase the clock instead of spending a preset's window off-screen.
        this.lastCycleFrame = t
        this.renderWaveform(t)
      } else if (!this.isMilkdropReady()) {
        // Nothing was drawn (CDN pending, init backing off) — no viewing time accrues.
        this.lastCycleFrame = t
        this.ensureMilkdropReady()
      } else {
        this.renderMilkdrop(t)
        // Inside the frame boundary: a cycle call outside it means an exception from
        // a preset skips the `requestAnimationFrame` at the bottom and freezes the
        // background for the rest of the session.
        this.advancePresetCycle(t)
      }
    } catch (error) {
      // A driver/GL failure inside a frame must not take the loop down with it: an
      // exception thrown here would skip the `requestAnimationFrame` at the end of
      // this function, and the background would stay frozen for the rest of the
      // session with nothing in the console.
      this.lastCycleFrame = t
      console.warn('[viz] frame failed:', error)
    }

    this.animFrameId = requestAnimationFrame((tt) => this.renderLoop(tt))
  }

  private renderWaveform(t: number): void {
    const ctx = this.displayCtx
    const canvas = this.displayCanvas
    if (!ctx || !canvas.width || !canvas.height) return

    const w = canvas.width
    const h = canvas.height
    ctx.clearRect(0, 0, w, h)

    const timeData = new Uint8Array(1024)
    const freqData = new Uint8Array(1024)
    const hasTime = this.engine.getWaveformData(timeData)
    const hasFreq = this.engine.getFrequencyData(freqData)
    if (!hasTime && !hasFreq) {
      this.drawTitleIn2d(ctx, w, h, t)
      return
    }

    if (this.waveformStyle === 'bars' && hasFreq) {
      const barCount = 128
      const barGap = 1
      const barWidth = Math.max(1, w / barCount - barGap)

      for (let i = 0; i < barCount; i++) {
        const idx = Math.floor((i / barCount) * freqData.length)
        const value = freqData[idx] / 255
        const barHeight = Math.max(2, value * h * 0.9)
        const x = i * (barWidth + barGap)
        const y = (h - barHeight) / 2

        ctx.fillStyle = this.waveformColor
        ctx.fillRect(x, y, barWidth, barHeight)
      }
    } else if (this.waveformStyle === 'mirror' && hasTime) {
      ctx.strokeStyle = this.waveformColor
      ctx.lineWidth = this.isFullscreen ? 1.75 : this.waveformLineWidth

      ctx.beginPath()
      for (let i = 0; i < timeData.length; i++) {
        const x = (i / (timeData.length - 1)) * w
        const val = timeData[i] / 255 - 0.5
        const y = h / 2 + val * h * 0.8
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()

      ctx.beginPath()
      for (let i = 0; i < timeData.length; i++) {
        const x = (i / (timeData.length - 1)) * w
        const val = timeData[i] / 255 - 0.5
        const y = h / 2 - val * h * 0.8
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()
    } else if (hasTime) {
      ctx.strokeStyle = this.waveformColor
      ctx.lineWidth = this.isFullscreen ? 1.75 : this.waveformLineWidth
      ctx.beginPath()
      for (let i = 0; i < timeData.length; i++) {
        const x = (i / (timeData.length - 1)) * w
        const y = (timeData[i] / 255) * h
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()
    }

    this.drawTitleIn2d(ctx, w, h, t)
  }

  /**
   * Waveform mode has no glyph grid, so the song name is drawn as real text with the
   * same in/hold/out envelope as the milkdrop title card — the two modes show the same
   * thing at the same moments.
   */
  private drawTitleIn2d(ctx: CanvasRenderingContext2D, w: number, h: number, t: number): void {
    const card = this.titleFrame(t)
    const title = this.waveformTitle
    if (!card || !title || card.opacity <= 0.01) return

    ctx.save()
    ctx.globalAlpha = card.opacity
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    ctx.shadowColor = this.titleGlow
    ctx.shadowBlur = title.size * 0.45
    ctx.font = title.font
    ctx.fillStyle = this.titleFill
    ctx.fillText(title.main, w / 2, h * 0.2 + title.size)

    if (title.sub) {
      ctx.font = title.subFont
      ctx.globalAlpha = card.opacity * 0.8
      ctx.fillText(title.sub, w / 2, h * 0.2 + title.size * 1.7)
    }

    ctx.restore()
  }

  private renderMilkdrop(t: number): void {
    // `glLost` matters on its own: the context object survives a loss, so every call
    // below would run and silently fail until the browser restores it. Rebasing the
    // cycle clock here keeps a frame that draws nothing from spending preset time.
    if (!this.butterchurnViz || !this.renderCore || this.glLost || this.sceneLost || !this.offscreenCanvas || !this.font) {
      this.lastCycleFrame = t
      return
    }
    if (!this.butterchurnTimeData || !this.butterchurnTimeDataL || !this.butterchurnTimeDataR) {
      this.lastCycleFrame = t
      return
    }

    this.updateResolution(t)

    // Sample the lyric clocks inside the frame that draws the splat.
    if (this.mode === 'lyrics') {
      this.updateLyricState(t)
    }

    this.engine.getWaveformData(this.butterchurnTimeData)
    this.engine.getWaveformData(this.butterchurnTimeDataL)
    this.engine.getWaveformData(this.butterchurnTimeDataR)

    const audioLevels = {
      timeByteArray: this.butterchurnTimeData,
      timeByteArrayL: this.butterchurnTimeDataL,
      timeByteArrayR: this.butterchurnTimeDataR,
    }
    this.butterchurnViz.render({ audioLevels })

    const card = this.titleFrame(t)
    const titleMask = this.titleMask
    const lyricMask = this.lyricMask
    const lyricActive = this.mode === 'lyrics'
      && this.lyricEnabled
      && !!lyricMask
      && (this.lyricIndex >= 0 || (this.lyricFadeStart !== null && this.lyricOpacity > 0.01))

    this.renderCore.draw({
      scene: this.offscreenCanvas,
      audioLevels,
      settings: {
        mode: this.mode === 'lyrics' ? 'lyrics' : 'milkdrop',
        cellSize: this.mode === 'lyrics' ? this.lyricGridCellSize() : this.cellSize,
        useAscii: this.useAscii,
        lyricsEnabled: this.lyricEnabled,
        lyricFlip: this.lyricFlip,
        reducedMotion: lyricActive && this.prefersReducedMotion(),
      },
      size: { w: this.milkdropCanvas.width, h: this.milkdropCanvas.height },
      masks: {
        title: titleMask && {
          source: titleMask, width: titleMask.width, height: titleMask.height, version: this.titleMaskVersion,
        },
        lyric: lyricMask && {
          source: lyricMask, width: lyricMask.width, height: lyricMask.height, version: this.lyricMaskVersion,
        },
      },
      title: card && { ...card, cellSize: this.titleCellSize, color: this.titleColor },
      lyric: {
        active: lyricActive,
        cellSize: this.lyricCell,
        t: this.lyricT,
        opacity: this.lyricOpacity,
        joinSpan: this.lyricJoinSpan,
      },
      timestampMs: t,
      titleAgeMs: t - (this.titleStart ?? t),
      presetAgeMs: t - this.lastPresetChangeTime,
      visibleCycleMs: this.visibleCycleMs,
    })

    this.framesThisSecond++
    if (t - this.lastFpsTime > 2000) {
      this.lastFpsTime = t
      this.framesThisSecond = 0
      this.lowFpsCounter = 0
      return
    }

    if (t - this.lastFpsTime >= 1000) {
      const fps = this.framesThisSecond
      this.framesThisSecond = 0
      this.lastFpsTime = t

      const isCoolingDown = (t - this.lastPresetChangeTime) < COOLDOWN_MS
      const currentName = this.presetNames[this.currentPresetIndex]

      if (!isCoolingDown && fps < FPS_THRESHOLD && currentName !== undefined) {
        this.lowFpsCounter++
        if (this.lowFpsCounter >= 3) {
          console.warn(`[AUTO-BAN] blacklisted preset: "${currentName}" (${fps} FPS)`)
          this.presetNames.splice(this.currentPresetIndex, 1)
          if (this.presetNames.length > 0) {
            this.triggerRandomPreset(0.5)
          } else {
            // Nothing is left to cycle through. Say it once and stop counting: a
            // machine that renders every preset below the threshold would otherwise
            // keep "banning" the undefined entry at index 0 forever, logging every
            // few seconds and never converging.
            this.currentPresetIndex = 0
            console.warn('[AUTO-BAN] every preset was blacklisted on this machine; staying on the last visual.')
            this.notifyPresetChange()
          }
          this.lowFpsCounter = 0
        }
      } else if (!isCoolingDown) {
        this.lowFpsCounter = 0
      }
    }
  }

  private updateResolution(t: number): void {
    if (!this.autoRamp) {
      this.cellSize += (this.baseCell - this.cellSize) * 0.05
      return
    }

    if (t - this.lastRampTime > 15000 && Math.random() < 0.02) {
      this.targetCell = this.baseCell * (2 + Math.random() * 3)
      this.lastRampTime = t
    }
    this.targetCell += (this.baseCell - this.targetCell) * 0.002
    this.cellSize += (this.targetCell - this.cellSize) * 0.05
  }

  triggerRandomPreset(blend = 1.2): void {
    if (!this.presetNames.length || !this.butterchurnViz) return
    let next: number
    do {
      next = Math.floor(Math.random() * this.presetNames.length)
    } while (next === this.currentPresetIndex && this.presetNames.length > 1)
    this.currentPresetIndex = next
    this.butterchurnViz.loadPreset(this.presets[this.presetNames[this.currentPresetIndex]], blend)
    this.lastPresetChangeTime = performance.now()
    this.lowFpsCounter = 0
    this.notifyPresetChange()
  }

  /**
   * Live preset list (blacklist and auto-bans applied) and which entry is showing.
   * A copy is returned on purpose: `presetNames` is spliced in place by the auto-ban,
   * and a mutated array handed to React state never re-renders.
   */
  getPresetNames(): string[] {
    return [...this.presetNames]
  }

  getCurrentPresetIndex(): number {
    return this.currentPresetIndex
  }

  getCurrentPresetName(): string {
    return this.presetNames[this.currentPresetIndex] ?? ''
  }

  isPresetListReady(): boolean {
    return this.presetNames.length > 0
  }

  /**
   * Report every preset change — auto-cycle, auto-ban, manual pick — so the UI queue
   * follows the visualizer instead of guessing.
   */
  setPresetListener(listener: ((currentName: string, names: string[]) => void) | null): void {
    this.presetListener = listener
  }

  private notifyPresetChange(): void {
    this.presetListener?.(this.getCurrentPresetName(), this.getPresetNames())
  }

  /** Jump straight to a named preset (the clickable queue). */
  selectPreset(name: string, blend = 1.2): boolean {
    const index = this.presetNames.indexOf(name)
    if (index < 0 || !this.butterchurnViz) {
      return false
    }

    this.currentPresetIndex = index
    this.butterchurnViz.loadPreset(this.presets[name], blend)
    this.lastPresetChangeTime = performance.now()
    this.lowFpsCounter = 0

    // A manual pick is a fresh turn: restart the cycle so the chosen preset gets its
    // full window before the auto-cycle moves on.
    if (this.running) {
      this.restartPresetCycle()
    }

    this.notifyPresetChange()
    return true
  }

  /**
   * The auto-cycle measures **visible** time, not wall-clock time. A `setInterval`
   * keeps firing in a background tab, so a visitor who picked a preset and switched
   * away came back to a queue that had rotated through visuals they never saw, and a
   * preset switched in while hidden spent its entire window offscreen. rAF does not
   * run in a hidden tab, so accumulating frame deltas measures exactly the time the
   * scene was on screen — and a frozen tab reporting one enormous delta is not
   * viewing time, so it is discarded.
   */
  private advancePresetCycle(t: number): void {
    const delta = t - this.lastCycleFrame
    this.lastCycleFrame = t

    if (delta >= 0 && delta < 2000) {
      this.visibleCycleMs += delta
    }

    if ((this.mode === 'milkdrop' || this.mode === 'lyrics') && this.visibleCycleMs >= PRESET_CYCLE_MS) {
      this.visibleCycleMs = 0
      this.triggerRandomPreset(1.5)
    }
  }

  private restartPresetCycle(): void {
    this.visibleCycleMs = 0
    this.lastCycleFrame = performance.now()
  }
}
