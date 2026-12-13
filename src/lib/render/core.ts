import type { AudioLevels } from 'butterchurn'
// The `.ts` extension is what lets `npm test` (Node's own runner) resolve this file: Node's ESM
// resolver needs the full specifier, and `src/lib/render/core.test.ts` tests these helpers.
import { LYRIC_BLANK_GLYPH, LYRIC_GLYPHS, LYRIC_LEGACY_GLYPH_COUNT } from '../lyrics.ts'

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

const TITLE_IN_S = 1.1
const TITLE_HOLD_S = 2.8
const TITLE_OUT_S = 1.3
export const TITLE_DURATION_S = TITLE_IN_S + TITLE_HOLD_S + TITLE_OUT_S
// The reveal runs this far past 1 so even the last cells finish scrambling.
const TITLE_SETTLE = 0.15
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
const LYRIC_JOIN_JITTER = 0.35
/** How far the scene dims behind the splat: the words only read if the ASCII is quiet. */
const LYRIC_DIM = 0.45
/** A small lift to help the words read while keeping their scene colour. */
const LYRIC_BOOST = 1.18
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

/**
 * Words must be readable over a moving visual, so the colour follows the theme's UI
 * colour, falling back to the theme background and then to white when the UI colour is
 * too dark to see (the `neon club` theme is black on lime).
 */
export function titleColorForTheme(theme: VisualTheme | null): [number, number, number] {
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

export function normalizeAsciiFontFamily(family: string): string {
  // Preserve quoted names and generic families. Quote bare multi-word names for
  // the canvas shorthand, including when the picker supplies a family list.
  return (family.trim() || 'monospace').replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,"']+/g,
    (part) => {
      const name = part.trim()
      return /\s/.test(name) && !/^["']/.test(name) ? JSON.stringify(name) : part
    },
  )
}

export type TitleEnvelope = {
  reveal: number
  vanish: number
  dim: number
  opacity: number
  reducedMotion: boolean
}

export function writeTitleEnvelope(s: number, reducedMotion: boolean, card: TitleEnvelope): TitleEnvelope {
  const fadeOut = Math.max(0, (s - TITLE_IN_S - TITLE_HOLD_S) / TITLE_OUT_S)
  card.reducedMotion = reducedMotion
  card.reveal = reducedMotion ? 1 : Math.min(1, s / TITLE_IN_S) * (1 + TITLE_SETTLE)
  card.vanish = reducedMotion ? 0 : fadeOut
  card.dim = (reducedMotion ? 1 : Math.min(1, s / 0.6)) * (1 - fadeOut)
  card.opacity = Math.min(1, card.reveal) * (1 - fadeOut)
  return card
}

export function lyricRevealTime(mediaNow: number, start: number, joinSpan: number): number {
  const revealLimit = joinSpan + LYRIC_JOIN_JITTER + LYRIC_SETTLE
  return Number.isFinite(start)
    ? Math.max(0, Math.min(revealLimit, mediaNow - start))
    : revealLimit
}

export function orientTitleMask(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, rows: number): void {
  // The shader samples this canvas with row 0 at the BOTTOM of the screen
  // (`floor(px / uTitleCell)` where px.y = 0 is the bottom), so the words must be
  // written upside down here: the two flips cancel, the text reads upright, the main
  // line stays above the subtitle, and a baseline measured from the canvas top
  // becomes a height measured from the bottom of the screen.
  ctx.setTransform(1, 0, 0, -1, 0, rows)
}

export function orientLyricMask(destination: Uint8ClampedArray, source: Uint8Array | Uint8ClampedArray, cols: number, rows: number): void {
  // The shader samples this texture with row 0 at the BOTTOM of the screen (the same
  // mapping the title mask documents), and `layoutLyricSplat` writes row 0 as the TOP
  // of the screen, so the rows go in reversed.
  const stride = cols * 4
  for (let r = 0; r < rows; r += 1) {
    destination.set(source.subarray(r * stride, (r + 1) * stride), (rows - 1 - r) * stride)
  }
}

export type AsciiFont = {
  tex: WebGLTexture
  count: number
  atlasCount: number
  lyricBase: number
}

export type RenderCoreResources = {
  gl: WebGLRenderingContext | WebGL2RenderingContext
  canvasFactory: () => HTMLCanvasElement | OffscreenCanvas
  textureUnits: { scene: number; font: number; palette: number; title: number; lyric: number }
}

type RenderSize = { w: number; h: number }
type RenderMask = {
  source: TexImageSource
  width: number
  height: number
  version: number
}

export type RenderCoreFrame = {
  scene: TexImageSource
  // Scene rendering and preset scheduling use these parts of the caller's frame snapshot.
  audioLevels: AudioLevels
  titleAgeMs: number
  presetAgeMs: number
  visibleCycleMs: number
  settings: {
    mode: 'milkdrop' | 'lyrics'
    cellSize: number
    useAscii: number
    lyricsEnabled: boolean
    lyricFlip: 'off' | 'cells' | 'all' | 'instant'
    reducedMotion: boolean
  }
  size: RenderSize
  masks: { title: RenderMask | null; lyric: RenderMask | null }
  lyric: { active: boolean; cellSize: number; t: number; opacity: number; joinSpan: number }
  title: (TitleEnvelope & { cellSize: number; color: [number, number, number] }) | null
  timestampMs: number
}

/** The compositor owns the GL objects. Callers render the scene and supply laid-out masks. */
export function createRenderCore({ gl, canvasFactory, textureUnits }: RenderCoreResources) {
  let prog: WebGLProgram | null = null
  let quad: WebGLBuffer | null = null
  let font: AsciiFont | null = null
  let sceneTex: WebGLTexture | null = null
  let paletteTex: WebGLTexture | null = null
  let titleTex: WebGLTexture | null = null
  let lyricTex: WebGLTexture | null = null
  const uniformCache = new Map<string, WebGLUniformLocation | null>()
  let titleUploadedVersion = -1
  let lyricUploadedVersion = -1
  let theme: VisualTheme | null = null
  let lastPaletteThemeId: string | null = null
  let cachedPaletteData: Uint8Array | null = null

  function U(name: string): WebGLUniformLocation | null {
    const cached = uniformCache.get(name)
    if (cached !== undefined) return cached
    if (!prog) return null
    const loc = gl.getUniformLocation(prog, name)
    uniformCache.set(name, loc)
    return loc
  }

  /** Reserve the title and lyric blocks before capping the user's charset. */
  function maxAtlasGlyphs(cells: number): number {
    const available = cells - TITLE_GLYPHS.length
    const lyricCount = available > LYRIC_GLYPHS.length ? LYRIC_GLYPHS.length : LYRIC_LEGACY_GLYPH_COUNT
    return Math.max(1, available - lyricCount)
  }

  function createAsciiTexture(cssFamily: string, chars: string, cells: number): AsciiFont | null {
    const size = ATLAS_GLYPH_PX
    const charset = [...(chars || DEFAULT_CHARSET)]
    const userChars = charset.slice(0, maxAtlasGlyphs(cells))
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
    const c = canvasFactory()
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
      ctx2d.font = `${fontSize}px ${cssFamily}, monospace`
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
        return createAsciiTexture(cssFamily, DEFAULT_CHARSET, cells)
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

  function buildAsciiTexture(
    cssFamily: string,
    charset: string,
    maxCells = Math.floor((Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || ATLAS_GLYPH_PX) / ATLAS_GLYPH_PX),
  ): AsciiFont | null {
    // Keep the working texture until the replacement has passed the GL upload check.
    const built = createAsciiTexture(cssFamily, charset, maxCells)
    if (!built) return null

    if (font) gl.deleteTexture(font.tex)
    font = built
    return built
  }

  function releaseProgram(): void {
    if (!gl.isContextLost()) {
      if (prog) {
        gl.useProgram(null)
        gl.deleteProgram(prog)
      }
      if (quad) gl.deleteBuffer(quad)
      gl.deleteTexture(sceneTex)
      gl.deleteTexture(paletteTex)
      gl.deleteTexture(titleTex)
      gl.deleteTexture(lyricTex)
    }
    prog = null
    quad = null
    sceneTex = null
    paletteTex = null
    titleTex = null
    lyricTex = null
    uniformCache.clear()
  }

  function rebuildProgram(size: RenderSize): void {
    releaseProgram()

    const compileShader = (type: number, source: string): WebGLShader => {
      const shader = gl.createShader(type)!
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      return shader
    }

    prog = gl.createProgram()!
    const vertex = compileShader(gl.VERTEX_SHADER, VERT_SHADER)
    const fragment = compileShader(gl.FRAGMENT_SHADER, FRAG_SHADER)
    gl.attachShader(prog, vertex)
    gl.attachShader(prog, fragment)
    gl.linkProgram(prog)
    gl.deleteShader(vertex)
    gl.deleteShader(fragment)
    gl.useProgram(prog)

    quad = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, quad)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW)
    const posLoc = gl.getAttribLocation(prog, 'position')
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)

    sceneTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, sceneTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size.w, size.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)

    paletteTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, paletteTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)

    // Keep the texture complete until the first mask upload. WebGL clears it to zero.
    titleTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, titleTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    titleUploadedVersion = -1

    // Same for the lyric splat: an incomplete texture that the shader samples makes the
    // draw incomplete, so it starts as a 1x1 and stays bound to its texture unit.
    lyricTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, lyricTex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    lyricUploadedVersion = -1
  }

  function uploadScene(scene: TexImageSource): void {
    gl.activeTexture(gl.TEXTURE0 + textureUnits.scene)
    gl.bindTexture(gl.TEXTURE_2D, sceneTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, scene)
  }

  function uploadTitleMask(mask: TexImageSource | null, version?: number): void {
    if (mask && version !== undefined && version === titleUploadedVersion) return
    uploadMask(textureUnits.title, titleTex, mask)
    titleUploadedVersion = mask ? version ?? -1 : -1
  }

  function uploadLyricMask(mask: TexImageSource | null, version?: number): void {
    if (mask && version !== undefined && version === lyricUploadedVersion) return
    uploadMask(textureUnits.lyric, lyricTex, mask)
    lyricUploadedVersion = mask ? version ?? -1 : -1
  }

  function uploadMask(unit: number, texture: WebGLTexture | null, mask: TexImageSource | null): void {
    if (!texture) return
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    if (mask) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mask)
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    }
  }

  function setPalette(themeId: string): void {
    theme = VIZ_THEMES.find(t => t.id === themeId) || VIZ_THEMES[1]
  }

  function draw(frame: RenderCoreFrame): void {
    const { settings, size, masks, lyric, title: card } = frame
    if (!font || !prog) return

    gl.viewport(0, 0, size.w, size.h)

    uploadScene(frame.scene)

    gl.activeTexture(gl.TEXTURE0 + textureUnits.font)
    gl.bindTexture(gl.TEXTURE_2D, font.tex)

    gl.uniform2f(U('uRes')!, size.w, size.h)
    gl.uniform1f(U('uChars')!, font.count)
    gl.uniform1f(U('uCell')!, settings.cellSize)
    gl.uniform1f(U('uUseAscii')!, settings.useAscii)

    gl.uniform1i(U('uScene')!, textureUnits.scene)
    gl.uniform1i(U('uFont')!, textureUnits.font)
    gl.uniform1i(U('uPaletteTex')!, textureUnits.palette)
    gl.uniform1f(U('uAtlas')!, font.atlasCount)

    const mask = masks.title
    gl.activeTexture(gl.TEXTURE0 + textureUnits.title)
    gl.bindTexture(gl.TEXTURE_2D, titleTex)
    gl.uniform1i(U('uTitle')!, textureUnits.title)
    gl.uniform1f(U('uTitleOn')!, card && mask ? 1 : 0)
    if (card && mask) {
      uploadTitleMask(mask.source, mask.version)
      gl.uniform2f(U('uTitleGrid')!, mask.width, mask.height)
      gl.uniform1f(U('uTitleReveal')!, card.reveal)
      gl.uniform1f(U('uTitleVanish')!, card.vanish)
      gl.uniform1f(U('uTitleDim')!, card.dim)
      gl.uniform1f(U('uTitleCell')!, card.cellSize)
      gl.uniform1f(U('uTitleGlyph')!, font.count)
      gl.uniform1f(U('uTitleReducedMotion')!, card.reducedMotion ? 1 : 0)
      gl.uniform1f(U('uTitleOpacity')!, card.reducedMotion ? card.opacity : 1)
      // Wrap the glyph seed so it stays small on mediump-only GPUs.
      gl.uniform1f(U('uFrame')!, card.reducedMotion ? 0 : Math.floor(frame.timestampMs / 50) % 64)
      const color = card.color
      gl.uniform3f(U('uTitleColor')!, color[0], color[1], color[2])
    }

    // The lyric splat. `uFlipY` is written every frame, not only when the splat is up:
    // the "reverse the whole grid" option mirrors the plain ASCII visual too, and a
    // uniform left at its previous value is how a mode switch used to leave the scene
    // mirrored after the option was turned off.
    gl.uniform1f(U('uFlipY')!, settings.mode === 'lyrics' && settings.lyricFlip === 'all' ? 1 : 0)

    const splatMask = masks.lyric
    const splatActive = settings.mode === 'lyrics' && settings.lyricsEnabled && lyric.active && !!splatMask

    gl.activeTexture(gl.TEXTURE0 + textureUnits.lyric)
    gl.bindTexture(gl.TEXTURE_2D, lyricTex)
    gl.uniform1i(U('uLyric')!, textureUnits.lyric)
    gl.uniform1f(U('uLyricOn')!, splatActive ? 1 : 0)
    gl.uniform1f(U('uLyricBoost')!, Math.max(1, LYRIC_BOOST))

    if (splatActive && splatMask) {
      uploadLyricMask(splatMask.source, splatMask.version)

      const reduced = settings.reducedMotion
      const instant = settings.lyricFlip === 'instant'

      gl.uniform2f(U('uLyricGrid')!, splatMask.width, splatMask.height)
      gl.uniform1f(U('uLyricCell')!, lyric.cellSize)
      gl.uniform1f(U('uLyricT')!, lyric.t)
      gl.uniform1f(U('uLyricJoinSpan')!, instant ? 0 : lyric.joinSpan)
      gl.uniform1f(U('uLyricJoinJitter')!, instant || reduced ? 0 : LYRIC_JOIN_JITTER)
      gl.uniform1f(U('uLyricSettle')!, instant ? 0 : reduced ? 0.001 : LYRIC_SETTLE)
      gl.uniform1f(U('uLyricOpacity')!, lyric.opacity)
      // The scene dims by the same envelope the splat fades by, so the gap between two
      // lines closes up again as the words dissolve.
      gl.uniform1f(U('uLyricDim')!, lyric.opacity)
      gl.uniform1f(U('uLyricGlyphBase')!, font.lyricBase)
      gl.uniform1f(U('uLyricReducedMotion')!, reduced ? 1 : 0)
    }

    if (theme) {
      gl.uniform1f(U('uUsePalette')!, theme.usePalette)
      if (theme.palette.length > 0) {
        const pSize = theme.palette.length
        gl.uniform1f(U('uPaletteSize')!, pSize)
        if (lastPaletteThemeId !== theme.id) {
          lastPaletteThemeId = theme.id
          cachedPaletteData = new Uint8Array(pSize * 4)
          theme.palette.forEach((col, i) => {
            cachedPaletteData![i * 4 + 0] = col[0] * 255
            cachedPaletteData![i * 4 + 1] = col[1] * 255
            cachedPaletteData![i * 4 + 2] = col[2] * 255
            cachedPaletteData![i * 4 + 3] = 255
          })
        }
        gl.activeTexture(gl.TEXTURE0 + textureUnits.palette)
        gl.bindTexture(gl.TEXTURE_2D, paletteTex)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, pSize, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, cachedPaletteData)
      }
    }

    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  function dispose(): void {
    releaseProgram()
    if (font && !gl.isContextLost()) gl.deleteTexture(font.tex)
    font = null
    lastPaletteThemeId = null
    cachedPaletteData = null
  }

  return { rebuildProgram, buildAsciiTexture, uploadScene, uploadTitleMask, uploadLyricMask, setPalette, draw, dispose }
}
