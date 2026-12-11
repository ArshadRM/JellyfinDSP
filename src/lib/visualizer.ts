import type { AudioEngine } from './audioEngine'
import {
  LYRIC_BLANK_GLYPH, LYRIC_CASE_DEFAULT, LYRIC_GLYPHS, LYRIC_LEGACY_GLYPH_COUNT,
  findActiveLine, splatChars, type LyricCase, type LyricLine,
} from './lyrics'
import {
  layoutLyricSplat,
  splatSeed,
  LYRIC_DENSITY_DEFAULT,
  LYRIC_DENSITY_MAX,
  LYRIC_DENSITY_MIN,
} from './lyricSplat'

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

export interface VisualTheme {
  id: string
  name: string
  uiColor: string
  bgColor: string
  usePalette: number
  palette: [number, number, number][]
}

export const DEFAULT_CHARSET = ' .:-=+*#%@'

export const VIZ_THEMES: VisualTheme[] = [
  {
    id: 'none',
    name: 'none (raw)',
    uiColor: '#feffff',
    bgColor: '#000000',
    usePalette: 0.0,
    palette: [],
  },
  {
    id: 'white',
    name: 'white',
    uiColor: '#feffff',
    bgColor: '#000000',
    usePalette: 1.0,
    palette: [
      [0.0, 0.0, 0.0],
      [0.996, 1.0, 1.0],
    ],
  },
  {
    id: 'pink',
    name: 'pink ambiant',
    uiColor: '#ff66b2',
    bgColor: '#00001a',
    usePalette: 1.0,
    palette: [
      [0.0, 0.0, 0.1],
      [0.035, 0.047, 0.506],
      [1.0, 0.7, 0.8],
      [1.0, 0.294, 0.945],
      [1.0, 1.0, 1.0],
    ],
  },
  {
    id: 'amber',
    name: 'amber folk',
    uiColor: '#ff8300',
    bgColor: '#160d06',
    usePalette: 1.0,
    palette: [
      [0.086, 0.055, 0.024],
      [0.306, 0.192, 0.075],
      [0.180, 0.529, 0.255],
      [0.698, 0.365, 0.043],
    ],
  },
  {
    id: 'red',
    name: 'red rock',
    uiColor: '#ff0000',
    bgColor: '#200000',
    usePalette: 1.0,
    palette: [
      [0.0, 0.0, 0.0],
      [1.0, 0.0, 0.0],
      [0.949, 0.973, 1.0],
    ],
  },
  {
    id: 'purple-yellow',
    name: 'purple hiphop',
    uiColor: '#fedc04',
    bgColor: '#570085',
    usePalette: 1.0,
    palette: [
      [0.345, 0.0, 0.522],
      [0.847, 0.0, 1.0],
      [1.0, 0.867, 0.0],
      [1.0, 0.486, 0.0],
      [0.106, 0.0, 1.0],
    ],
  },
  {
    id: 'violet',
    name: 'violet pop',
    uiColor: '#ab00ff',
    bgColor: '#11001d',
    usePalette: 1.0,
    palette: [
      [0.067, 0.0, 0.118],
      [0.671, 0.0, 1.0],
      [1.0, 0.0, 0.0],
      [0.996, 1.0, 1.0],
    ],
  },
  {
    id: 'neon',
    name: 'neon club',
    uiColor: '#000000',
    bgColor: '#8afe00',
    usePalette: 1.0,
    palette: [
      [0.0, 0.0, 0.0],
      [0.0, 0.906, 1.0],
      [1.0, 0.0, 0.655],
      [0.545, 0.996, 0.0],
      [1.0, 1.0, 1.0],
    ],
  },
]

const BLACKLIST = new Set([
  'martin - The Bridge of Khazad-Dum',
  'martin - witchcraft reloaded',
  'flexi + amandio c - organic [random mashup]',
  'sawtooth grin roam',
  'Aderrasi - Songflower (Moss Posy)',
  'martin + flexi - diamond cutter [prismaticvortex.com] - camille - i wish i wish i wish i was constrained',
  'martin - extreme heat',
])

const TITLE_IN_S = 1.1
const TITLE_HOLD_S = 2.8
const TITLE_OUT_S = 1.3
// The reveal runs this far past 1 so even the last cells finish scrambling.
const TITLE_SETTLE = 0.15
// Main and secondary font-size floors in grid rows. The visible letters occupy
// fewer rows than the font's em square, so the main needs the larger floor.
const TITLE_MIN_ROWS = 10
const TITLE_SUB_MIN_ROWS = 5
// Preserve room for several capitals across and both lines vertically at coarse
// scene cell sizes. The title can take a finer grid than the scene to do so.
const TITLE_MIN_GRID_COLS = 64
const TITLE_MIN_GRID_ROWS = TITLE_MIN_ROWS * 3
const TITLE_MAX_WIDTH = 0.9
// Appended to the glyph atlas after the user's charset. Index 0 is the settled glyph.
// Appended to the glyph atlas after the user's charset; index 0 is the glyph the
// title settles on. '#' first: '@' is nearly a solid square in the atlas and the
// letters merge into a band with it.
const TITLE_GLYPHS = '#%@&*'
// One glyph cell of the font atlas, in pixels: the atlas is a single row of these.
const ATLAS_GLYPH_PX = 32

// Lyric splat timings. Per-cell reveal comes from the mask's rank channel, so these
// shape the scramble window and the fade, not the order.
const LYRIC_SETTLE = 0.22
const LYRIC_IN_S = 0.12
const LYRIC_OUT_S = 0.45
const LYRIC_JOIN_JITTER = 0.35
/** How far the scene dims behind the splat: the words only read if the ASCII is quiet. */
const LYRIC_DIM = 0.45
/** A small lift to help the words read while keeping their scene colour. */
const LYRIC_BOOST = 1.18
/** Mixed into the splat seed so a charset/flip change re-shuffles the layout. */
const LYRIC_SPLAT_SALT = 0x5f12

const VERT_SHADER = `
attribute vec2 position;
#ifdef GL_FRAGMENT_PRECISION_HIGH
varying highp vec2 vUv;
#else
varying mediump vec2 vUv;
#endif
void main() {
  vUv = position * 0.5 + 0.5;
  gl_Position = vec4(position, 0, 1);
}`

const FRAG_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D uScene, uFont, uPaletteTex, uTitle, uLyric;
uniform vec2 uRes, uTitleGrid, uLyricGrid;
uniform float uChars, uAtlas, uCell, uUsePalette, uUseAscii, uPaletteSize;
uniform float uTitleOn, uTitleReveal, uTitleVanish, uTitleDim, uTitleCell, uTitleGlyph, uFrame;
uniform float uTitleReducedMotion, uTitleOpacity;
uniform vec3 uTitleColor;
uniform float uLyricOn, uLyricCell, uLyricT, uLyricJoinSpan, uLyricJoinJitter, uLyricSettle;
uniform float uLyricOpacity, uLyricDim, uLyricGlyphBase, uLyricReducedMotion, uFlipY;
uniform float uLyricBoost;
varying vec2 vUv;
float lum(vec3 c) { return dot(c, vec3(0.299,0.587,0.114)); }

float hash12(vec2 p) {
#ifdef GL_FRAGMENT_PRECISION_HIGH
  // Sin-free hash (Dave Hoskins).
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
#else
  // Keep the arithmetic within the exact integer range of mediump. The
  // highp hash can round away its fractional part on a mediump-only GPU.
  vec2 q = mod(floor(p), 31.0);
  float n = mod(q.x * 17.0 + q.y * 13.0, 31.0);
  return mod(n * n + q.y * 3.0, 31.0) / 31.0;
#endif
}

void main() {
  vec2 px = vUv * uRes;
  if (uFlipY > 0.5) {
    // "Reverse the flipping order for the entire ASCII": scene, glyphs and lyrics all
    // mirror about the horizontal centre together. The cell row is measured from the
    // flipped position, so the grid stays aligned with the scene under it.
    px.y = uRes.y - px.y;
  }
  vec2 cell = floor(px / uCell) * uCell;
  vec3 scene = texture2D(uScene, cell / uRes).rgb;
  float l = clamp(lum(scene), 0.0, 1.0);
  float u = (0.5 + l * (uPaletteSize - 1.0)) / uPaletteSize;
  vec3 mapped = texture2D(uPaletteTex, vec2(u, 0.5)).rgb;
  vec3 col = mix(scene, mapped, uUsePalette);
  float idxChar = floor((1.0 - l) * (uChars - 1.0));
  // Canvas atlas row zero is the glyph top, while screen Y increases upwards.
  vec2 sceneUv = vec2((idxChar + fract(px.x / uCell)) / uAtlas, 1.0 - fract(px.y / uCell));
  vec3 background = mix(col, col * texture2D(uFont, sceneUv).r, uUseAscii);

  if (uTitleOn > 0.5) {
    // The words keep a grid of their own (uTitleCell), so they stay put while the
    // scene's cells ramp underneath them.
    vec2 tId = min(floor(px / uTitleCell), uTitleGrid - 1.0);
    vec3 mask = texture2D(uTitle, (tId + 0.5) / uTitleGrid).rgb;
    bool fill = mask.r > 0.4;
    bool shadow = !fill && mask.b > 0.4;
    float rank = hash12(tId * 0.37 + 11.0);

    if ((fill || shadow) && rank < uTitleReveal && rank >= uTitleVanish) {
      // Each cell joins the card at its own rank, scrambles through charset glyphs
      // for the settle window, then locks onto the title glyph.
      float settled = clamp((uTitleReveal - rank) / ${TITLE_SETTLE}, 0.0, 1.0);
      float glyph = (uTitleReducedMotion < 0.5 && settled < 1.0)
        ? floor(hash12(tId + uFrame * 5.3) * uChars)
        : uTitleGlyph;

      // Letters are glyph-filled in the title colour over a dimmed scene. The settled
      // glyph is '#' rather than '@': '@' is almost a solid square in the atlas, and at
      // the two-cell stroke width the mask produces, solid cells merge the strokes into
      // one flat band. '#' keeps its holes, so the strokes stay separated.
      vec3 title = fill ? uTitleColor : uTitleColor * 0.45;
      vec2 titleUv = vec2((glyph + fract(px.x / uTitleCell)) / uAtlas, 1.0 - fract(px.y / uTitleCell));
      title *= texture2D(uFont, titleUv).r;

      gl_FragColor = vec4(mix(background, title, uTitleOpacity), 1.0);
      return;
    }

    // The letters only read if the visual behind them is quieted.
    gl_FragColor = vec4(background * (1.0 - 0.5 * uTitleDim), 1.0);
    return;
  }

  if (uLyricOn > 0.5) {
    // The splat lives on the scene's own grid: a lyric cell IS an ASCII cell whose
    // glyph has been replaced, which is why the words and the visual share the cell.
    vec2 lId = floor(px / uLyricCell);
    vec4 splat = texture2D(uLyric, (lId + 0.5) / uLyricGrid);

    if (splat.b > 0.4 && all(lessThan(lId, uLyricGrid))) {
      // Each cell joins when the line has sung its way to its character: the mask
      // carries that moment in G, as a fraction of the line's window. The per-cell
      // offset is hashed from the cell id, so a hundred cells carrying the same word
      // do not all surface on one frame.
      // The texture returns normalized bytes; G is already a fraction.
      float joinAt = splat.g * uLyricJoinSpan + hash12(lId * 2.31 + 17.0) * uLyricJoinJitter;
      float settled = uLyricSettle > 0.0
        ? clamp((uLyricT - joinAt) / uLyricSettle, 0.0, 1.0)
        : 1.0;

      if (settled > 0.0) {
        // Scramble through the user's charset, then lock onto the lyric glyph: a new
        // line arrives the way the ASCII on screen already moves.
        float lyricFrame = mod(floor(uLyricT * 20.0), 64.0);
        float glyph = (uLyricReducedMotion < 0.5 && settled < 1.0)
          ? floor(hash12(lId * 1.17 + lyricFrame * 5.3) * uChars)
          : uLyricGlyphBase + floor(splat.r * 255.0 + 0.5);

        vec2 lyricUv = vec2((glyph + fract(px.x / uLyricCell)) / uAtlas, 1.0 - fract(px.y / uLyricCell));
        vec3 lyric = mix(col, col * texture2D(uFont, lyricUv).r, uUseAscii);
        // Give dark ink the full lift and limit the gain near white.
        // Cap the gain at the brightest channel too so all RGB ratios are preserved.
        float cellLum = clamp(lum(lyric), 0.0, 1.0);
        float factor = min(uLyricBoost, cellLum > 0.001 ? 1.0 / cellLum : uLyricBoost);
        float peak = max(lyric.r, max(lyric.g, lyric.b));
        if (peak * factor > 1.0) {
          factor = 1.0 / peak;
        }
        lyric = clamp(lyric * factor, 0.0, 1.0);

        float ink = uLyricOpacity * (uLyricReducedMotion > 0.5 ? 1.0 : smoothstep(0.0, 0.55, settled));
        gl_FragColor = vec4(mix(background * (1.0 - ${LYRIC_DIM} * uLyricDim), lyric, ink), 1.0);
        return;
      }
    }

    // Cells the line did not claim stay plain ASCII, just quieted — that is the
    // "mixed in with the lyrics" half of the effect.
    gl_FragColor = vec4(background * (1.0 - ${LYRIC_DIM} * uLyricDim), 1.0);
    return;
  }

  gl_FragColor = vec4(background, 1.0);
}`

const FPS_THRESHOLD = 15
const COOLDOWN_MS = 3000
const PRESET_CYCLE_MS = 60000

/**
 * Words must be readable over a moving visual, so the colour follows the theme's UI
 * colour, falling back to the theme background and then to white when the UI colour is
 * too dark to see (the `neon club` theme is black on lime).
 */
function titleColorForTheme(theme: VisualTheme | null): [number, number, number] {
  const toRgb = (hex: string): [number, number, number] | null => {
    const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
    if (!match) {
      return null
    }
    const n = Number.parseInt(match[1], 16)
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
  }

  const bright = (c: [number, number, number]): boolean => c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114 > 0.25

  const ui = toRgb(theme?.uiColor ?? '')
  const bg = toRgb(theme?.bgColor ?? '')

  if (ui && bright(ui)) return ui
  if (bg && bright(bg)) return bg
  return [1, 1, 1]
}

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
  private font: { tex: WebGLTexture; count: number; atlasCount: number; lyricBase: number } | null = null
  private sceneTex: WebGLTexture | null = null
  private paletteTex: WebGLTexture | null = null
  private prog: WebGLProgram | null = null
  private charset = DEFAULT_CHARSET
  private asciiFont = 'monospace'
  private cellSize = 6
  private useAscii = 1.0
  private theme: VisualTheme | null = null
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
  private titleTex: WebGLTexture | null = null
  private titleMaskVersion = 0
  private titleUploadedVersion = -1
  private titleCellSize = 6
  private titleStart: number | null = null
  private titleMain = ''
  private titleSub = ''
  // Identity of the song the current card describes. Two tracks can share a title and
  // an artist, so the words alone cannot say "this is the same song".
  private titleKey = ''
  private titlePending = false
  private titleMotionQuery: MediaQueryList | null | undefined
  private readonly titleEnvelope = { reveal: 0, vanish: 0, dim: 0, opacity: 0, reducedMotion: false }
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
  private lyricTex: WebGLTexture | null = null
  private lyricMaskLine = -1
  /**
   * The line index whose layout was declined because the line has nothing drawable. It is
   * a rest, and `updateLyricState` treats it as "no line" — a live index here and a cleared
   * `lyricIndex` down there disagree on every frame and re-run the layout forever.
   */
  private lyricLayoutDeclined = -1
  private lyricMaskVersion = 0
  private lyricUploadedVersion = -1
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
  private uniformCache = new Map<string, WebGLUniformLocation | null>()
  private lastPaletteThemeId: string | null = null
  private cachedPaletteData: Uint8Array | null = null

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
    // Preserve quoted names and generic families. Quote bare multi-word names for
    // the canvas shorthand, including when the picker supplies a family list.
    const next = (family.trim() || 'monospace').replace(
      /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,"']+/g,
      (part) => {
        const name = part.trim()
        return /\s/.test(name) && !/^["']/.test(name) ? JSON.stringify(name) : part
      },
    )
    if (next === this.asciiFont) return
    this.asciiFont = next
    this.rebuildAsciiTexture()
  }

  private rebuildAsciiTexture(): void {
    if (!this.gl || this.glLost) return

    const previous = this.font
    // Keep the working texture until the replacement has passed the GL upload check.
    const built = this.createAsciiTexture(this.charset)
    if (!built) return

    this.font = built
    if (previous) {
      if (built.atlasCount - built.lyricBase !== previous.atlasCount - previous.lyricBase) {
        this.lyricLayoutNeeded = true
      }
      this.gl.deleteTexture(previous.tex)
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
    this.theme = VIZ_THEMES.find(t => t.id === themeId) || VIZ_THEMES[1]
    this.titleColor = titleColorForTheme(this.theme)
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
    // The shader samples this texture with row 0 at the BOTTOM of the screen (the same
    // mapping the title mask documents), and `layoutLyricSplat` writes row 0 as the TOP
    // of the screen, so the rows go in reversed.
    const stride = cols * 4
    for (let r = 0; r < rows; r += 1) {
      image.data.set(splat.data.subarray(r * stride, (r + 1) * stride), (rows - 1 - r) * stride)
    }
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
      const revealLimit = this.lyricJoinSpan + LYRIC_JOIN_JITTER + LYRIC_SETTLE
      this.lyricT = Number.isFinite(line.start)
        ? Math.max(0, Math.min(revealLimit, mediaNow - line.start))
        : revealLimit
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
    if (s >= TITLE_IN_S + TITLE_HOLD_S + TITLE_OUT_S) {
      this.titleStart = null
      this.titlePending = false
      return null
    }

    const reducedMotion = this.prefersReducedMotion()
    const fadeOut = Math.max(0, (s - TITLE_IN_S - TITLE_HOLD_S) / TITLE_OUT_S)
    const card = this.titleEnvelope
    card.reducedMotion = reducedMotion
    card.reveal = reducedMotion ? 1 : Math.min(1, s / TITLE_IN_S) * (1 + TITLE_SETTLE)
    card.vanish = reducedMotion ? 0 : fadeOut
    card.dim = (reducedMotion ? 1 : Math.min(1, s / 0.6)) * (1 - fadeOut)
    card.opacity = Math.min(1, card.reveal) * (1 - fadeOut)
    return card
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

    // The shader samples this canvas with row 0 at the BOTTOM of the screen
    // (`floor(px / uTitleCell)` where px.y = 0 is the bottom), so the words must be
    // written upside down here: the two flips cancel, the text reads upright, the main
    // line stays above the subtitle, and a baseline measured from the canvas top
    // becomes a height measured from the bottom of the screen.
    ctx.setTransform(1, 0, 0, -1, 0, rows)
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
    if (this.gl) {
      this.gl.getExtension('WEBGL_lose_context')?.loseContext()
      this.gl = null
    }
    this.releaseScene()
    this.butterchurnReady = false
    this.butterchurnInitializing = false
    this.butterchurnInitFailures = 0
    this.butterchurnNextInitAt = 0
    this.font = null
    this.sceneTex = null
    this.paletteTex = null
    this.prog = null
    this.presets = {}
    this.butterchurnTimeData = null
    this.butterchurnTimeDataL = null
    this.butterchurnTimeDataR = null
    this.uniformCache.clear()
    this.lastPaletteThemeId = null
    this.cachedPaletteData = null
    this.titleMask = null
    this.titleMaskCtx = null
    this.titleTex = null
    this.clearTrackTitle()
    this.titleMotionQuery = undefined
    this.titleMaskVersion = 0
    this.titleUploadedVersion = -1
    this.lyricMask = null
    this.lyricMaskCtx = null
    this.lyricTex = null
    this.clearLyrics()
    this.lyricMaskVersion = 0
    this.lyricUploadedVersion = -1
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
    return this.butterchurnReady && !this.glLost && !!this.gl && !!this.font && !!this.prog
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
      this.font = this.createAsciiTexture(this.charset)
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

  /** Reserve the title and lyric blocks before capping the user's charset. */
  private maxAtlasGlyphs(cells: number): number {
    const available = cells - TITLE_GLYPHS.length
    const lyricCount = available > LYRIC_GLYPHS.length ? LYRIC_GLYPHS.length : LYRIC_LEGACY_GLYPH_COUNT
    return Math.max(1, available - lyricCount)
  }

  private createAsciiTexture(chars: string): { tex: WebGLTexture; count: number; atlasCount: number; lyricBase: number } | null {
    const gl = this.gl!
    const size = ATLAS_GLYPH_PX
    const cells = Math.floor((Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || size) / size)
    const charset = [...(chars || DEFAULT_CHARSET)]
    const userChars = charset.slice(0, this.maxAtlasGlyphs(cells))
    if (userChars.length === 1 && !userChars[0].trim()) {
      // The stock charset starts with a space. Keep a visible scene glyph when the
      // budget drops to one cell and the charset has visible characters.
      userChars[0] = charset.find((ch) => ch.trim()) ?? userChars[0]
    }
    const lyricBase = userChars.length + TITLE_GLYPHS.length
    const lyricCapacity = cells - lyricBase
    if (lyricCapacity < 1) return null

    const lyricGlyphs = lyricCapacity >= LYRIC_GLYPHS.length
      ? LYRIC_GLYPHS
      : LYRIC_GLYPHS.slice(0, Math.min(lyricCapacity, LYRIC_LEGACY_GLYPH_COUNT))
    if (lyricCapacity <= LYRIC_BLANK_GLYPH) {
      // Keep a real blank in the atlas even when its usual index cannot fit.
      lyricGlyphs[lyricGlyphs.length - 1] = ' '
    }
    // The title pass indexes glyphs past the user's charset and the lyric pass indexes
    // past the title's, so the atlas is [charset][title glyphs][lyric glyphs]. That
    // order is load-bearing: the title's glyph index is `uChars` — the first title
    // glyph — and appending the lyric set at the END is what keeps that index valid.
    const glyphChars = [...userChars, ...TITLE_GLYPHS, ...lyricGlyphs]
    const c = document.createElement('canvas')
    c.width = glyphChars.length * size
    c.height = size
    const ctx2d = c.getContext('2d')
    if (!ctx2d) return null

    ctx2d.fillStyle = 'black'
    ctx2d.fillRect(0, 0, c.width, c.height)
    ctx2d.fillStyle = 'white'
    ctx2d.textBaseline = 'alphabetic'
    const innerHeight = size - 2
    for (let fontSize = size; fontSize >= 1;) {
      ctx2d.font = `${fontSize}px ${this.asciiFont}, monospace`
      const metrics = glyphChars.map((ch) => ctx2d.measureText(ch))
      const ascent = Math.max(...metrics.map((m) => Math.max(
        m.fontBoundingBoxAscent ?? fontSize * 0.75, m.actualBoundingBoxAscent ?? 0,
      )))
      const descent = Math.max(...metrics.map((m) => Math.max(
        m.fontBoundingBoxDescent ?? fontSize * 0.25, m.actualBoundingBoxDescent ?? 0,
      )))
      const glyphHeight = ascent + descent
      if (glyphHeight > innerHeight && fontSize > 1) {
        fontSize = Math.max(1, Math.min(fontSize - 1, Math.floor(fontSize * innerHeight / glyphHeight)))
        continue
      }

      // Fit the tallest measured ascent plus descent inside a one-pixel margin.
      // Center that box, then add its ascent to reach the shared alphabetic baseline.
      const baseline = (size - glyphHeight) / 2 + ascent
      glyphChars.forEach((ch, i) => {
        const left = Math.max(0, metrics[i].actualBoundingBoxLeft ?? 0)
        ctx2d.fillText(ch, i * size + left, baseline)
      })
      break
    }

    const tex = gl.createTexture()
    if (!tex) {
      return null
    }

    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c)
    // An atlas wider than the device's maximum texture size reports a GL ERROR, not an
    // exception, and a caller that swaps on "a texture object exists" would replace the
    // working font with an empty one. Check the upload, retry with the stock charset
    // under the same budget, and only then give up.
    if (gl.getError() !== gl.NO_ERROR) {
      gl.deleteTexture(tex)
      if (chars !== DEFAULT_CHARSET) {
        return this.createAsciiTexture(DEFAULT_CHARSET)
      }
      return null
    }
    return {
      tex,
      count: userChars.length,
      atlasCount: glyphChars.length,
      lyricBase,
    }
  }

  private initWebGL(): void {
    const gl = this.gl!
    if (!gl) return

    this.uniformCache.clear()

    const compileShader = (type: number, source: string): WebGLShader => {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      return shader
    }

    this.prog = gl.createProgram()!
    gl.attachShader(this.prog, compileShader(gl.VERTEX_SHADER, VERT_SHADER))
    gl.attachShader(this.prog, compileShader(gl.FRAGMENT_SHADER, FRAG_SHADER))
    gl.linkProgram(this.prog)
    gl.useProgram(this.prog)

    const quad = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, quad)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW)
    const posLoc = gl.getAttribLocation(this.prog, 'position')
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)

    this.sceneTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.sceneTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, this.milkdropCanvas.width, this.milkdropCanvas.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)

    this.paletteTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)

    // Keep the texture complete until the first mask upload. WebGL clears it to zero.
    this.titleTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.titleTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    this.titleUploadedVersion = -1

    // Same for the lyric splat: an incomplete texture that the shader samples makes the
    // draw incomplete, so it starts as a 1x1 and stays bound to TEXTURE4.
    this.lyricTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.lyricTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    this.lyricUploadedVersion = -1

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
    // Everything the context owned is gone. Drop the references so the restore
    // rebuilds them instead of drawing against dead textures.
    this.font = null
    this.sceneTex = null
    this.paletteTex = null
    this.titleTex = null
    this.lyricTex = null
    this.prog = null
    this.uniformCache.clear()
    this.titleUploadedVersion = -1
    this.lyricUploadedVersion = -1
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
    this.font = this.createAsciiTexture(this.charset)

    if (!this.font) {
      // A context that is being restored is not always ready for a texture upload the
      // instant the event fires. Leaving `font` null with `butterchurnReady` true means
      // every frame fails the render guard and the background stays blank forever, so
      // hand it back to the init path: clear readiness, let the same exponential
      // backoff retry the whole setup on a later frame.
      this.butterchurnReady = false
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

  private U(name: string): WebGLUniformLocation | null {
    const cached = this.uniformCache.get(name)
    if (cached !== undefined) return cached
    if (!this.prog || !this.gl) return null
    const loc = this.gl.getUniformLocation(this.prog, name)
    this.uniformCache.set(name, loc)
    return loc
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
    if (!this.butterchurnViz || !this.gl || this.glLost || this.sceneLost || !this.offscreenCanvas || !this.font || !this.prog) {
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

    this.butterchurnViz.render({
      audioLevels: {
        timeByteArray: this.butterchurnTimeData,
        timeByteArrayL: this.butterchurnTimeDataL,
        timeByteArrayR: this.butterchurnTimeDataR,
      },
    })

    const gl = this.gl
    gl.viewport(0, 0, this.milkdropCanvas.width, this.milkdropCanvas.height)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.sceneTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.offscreenCanvas)

    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.font.tex)

    gl.uniform2f(this.U('uRes')!, this.milkdropCanvas.width, this.milkdropCanvas.height)
    gl.uniform1f(this.U('uChars')!, this.font.count)
    gl.uniform1f(this.U('uCell')!, this.mode === 'lyrics'
      ? this.lyricGridCellSize()
      : this.cellSize)
    gl.uniform1f(this.U('uUseAscii')!, this.useAscii)

    gl.uniform1i(this.U('uScene')!, 0)
    gl.uniform1i(this.U('uFont')!, 1)
    gl.uniform1i(this.U('uPaletteTex')!, 2)
    gl.uniform1f(this.U('uAtlas')!, this.font.atlasCount)

    const card = this.titleFrame(t)
    const mask = this.titleMask
    gl.activeTexture(gl.TEXTURE3)
    gl.bindTexture(gl.TEXTURE_2D, this.titleTex)
    gl.uniform1i(this.U('uTitle')!, 3)
    gl.uniform1f(this.U('uTitleOn')!, card && mask ? 1 : 0)
    if (card && mask) {
      if (this.titleMaskVersion !== this.titleUploadedVersion) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mask)
        this.titleUploadedVersion = this.titleMaskVersion
      }
      gl.uniform2f(this.U('uTitleGrid')!, mask.width, mask.height)
      gl.uniform1f(this.U('uTitleReveal')!, card.reveal)
      gl.uniform1f(this.U('uTitleVanish')!, card.vanish)
      gl.uniform1f(this.U('uTitleDim')!, card.dim)
      gl.uniform1f(this.U('uTitleCell')!, this.titleCellSize)
      gl.uniform1f(this.U('uTitleGlyph')!, this.font.count)
      gl.uniform1f(this.U('uTitleReducedMotion')!, card.reducedMotion ? 1 : 0)
      gl.uniform1f(this.U('uTitleOpacity')!, card.reducedMotion ? card.opacity : 1)
      // Wrap the glyph seed so it stays small on mediump-only GPUs.
      gl.uniform1f(this.U('uFrame')!, card.reducedMotion ? 0 : Math.floor(t / 50) % 64)
      const color = this.titleColor
      gl.uniform3f(this.U('uTitleColor')!, color[0], color[1], color[2])
    }

    // The lyric splat. `uFlipY` is written every frame, not only when the splat is up:
    // the "reverse the whole grid" option mirrors the plain ASCII visual too, and a
    // uniform left at its previous value is how a mode switch used to leave the scene
    // mirrored after the option was turned off.
    gl.uniform1f(this.U('uFlipY')!, this.mode === 'lyrics' && this.lyricFlip === 'all' ? 1 : 0)

    const splatMask = this.lyricMask
    const splatActive = this.mode === 'lyrics'
      && this.lyricEnabled
      && !!splatMask
      && (this.lyricIndex >= 0 || (this.lyricFadeStart !== null && this.lyricOpacity > 0.01))

    gl.activeTexture(gl.TEXTURE4)
    gl.bindTexture(gl.TEXTURE_2D, this.lyricTex)
    gl.uniform1i(this.U('uLyric')!, 4)
    gl.uniform1f(this.U('uLyricOn')!, splatActive ? 1 : 0)
    gl.uniform1f(this.U('uLyricBoost')!, Math.max(1, LYRIC_BOOST))

    if (splatActive && splatMask) {
      if (this.lyricMaskVersion !== this.lyricUploadedVersion) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, splatMask)
        this.lyricUploadedVersion = this.lyricMaskVersion
      }

      const reduced = this.prefersReducedMotion()
      const instant = this.lyricFlip === 'instant'

      gl.uniform2f(this.U('uLyricGrid')!, splatMask.width, splatMask.height)
      gl.uniform1f(this.U('uLyricCell')!, this.lyricCell)
      gl.uniform1f(this.U('uLyricT')!, this.lyricT)
      gl.uniform1f(this.U('uLyricJoinSpan')!, instant ? 0 : this.lyricJoinSpan)
      gl.uniform1f(this.U('uLyricJoinJitter')!, instant || reduced ? 0 : LYRIC_JOIN_JITTER)
      gl.uniform1f(this.U('uLyricSettle')!, instant ? 0 : reduced ? 0.001 : LYRIC_SETTLE)
      gl.uniform1f(this.U('uLyricOpacity')!, this.lyricOpacity)
      // The scene dims by the same envelope the splat fades by, so the gap between two
      // lines closes up again as the words dissolve.
      gl.uniform1f(this.U('uLyricDim')!, this.lyricOpacity)
      gl.uniform1f(this.U('uLyricGlyphBase')!, this.font.lyricBase)
      gl.uniform1f(this.U('uLyricReducedMotion')!, reduced ? 1 : 0)
    }

    if (this.theme) {
      gl.uniform1f(this.U('uUsePalette')!, this.theme.usePalette)
      if (this.theme.palette.length > 0) {
        const pSize = this.theme.palette.length
        gl.uniform1f(this.U('uPaletteSize')!, pSize)
        if (this.lastPaletteThemeId !== this.theme.id) {
          this.lastPaletteThemeId = this.theme.id
          this.cachedPaletteData = new Uint8Array(pSize * 4)
          this.theme.palette.forEach((col, i) => {
            this.cachedPaletteData![i * 4 + 0] = col[0] * 255
            this.cachedPaletteData![i * 4 + 1] = col[1] * 255
            this.cachedPaletteData![i * 4 + 2] = col[2] * 255
            this.cachedPaletteData![i * 4 + 3] = 255
          })
        }
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, this.paletteTex)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, pSize, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.cachedPaletteData)
      }
    }

    gl.drawArrays(gl.TRIANGLES, 0, 6)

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
