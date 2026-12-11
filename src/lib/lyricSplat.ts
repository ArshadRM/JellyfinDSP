/**
 * The lyric splat: the layout math behind "ASCII Milkdrop + Lyrics".
 *
 * A grid cell is the unit everything is measured in, because the visualization is a
 * grid of ASCII cells. The splat decides WHICH cells carry a lyric character and WHICH
 * character each of them carries, and packs the answer into one byte per channel per
 * cell for the shader (`uLyric` in `visualizer.ts`):
 *
 *   R  glyph index inside the lyric glyph set
 *   G  reveal rank — the character's reveal time as a fraction of the line's window
 *   B  255 when the cell carries a lyric character, 0 when it stays plain ASCII
 *   A  255 everywhere (see the alpha note below)
 *
 * Kept free of canvas, WebGL and the DOM on purpose: density, order and the
 * per-line re-randomization are all measurable from this alone, and they are the
 * parts of the feature a shader screenshot cannot prove.
 *
 * ALPHA IS ALWAYS 255, including on cells the line did not claim. The mask travels
 * through a 2D canvas, and a canvas stores premultiplied pixels: a low alpha would
 * quantize the glyph index in R on the way in and back out, and the cell would draw the
 * wrong character. The per-cell reveal jitter is hashed from the cell id in the shader,
 * so nothing needs this channel.
 */

/** Target fraction of grid cells carrying lyric characters, and its bounds. */
export const LYRIC_DENSITY_DEFAULT = 0.25
export const LYRIC_DENSITY_MIN = 0.02
export const LYRIC_DENSITY_MAX = 0.6

export type SplatOptions = {
  cols: number
  rows: number
  /** Reveal-ordered glyph indices (spaces and undrawable characters already removed). */
  glyphs: number[]
  /** Reveal time in seconds from the line's start, aligned with `glyphs`. */
  reveals: number[]
  /** Length of the line's window in seconds; ranks are normalized against it. */
  lineDuration: number
  /** Fraction of cells the lyric characters should fill. */
  density: number
  seed: number
  /** Reverse the sweep: rows bottom-to-top and each row right-to-left. */
  reverse: boolean
}

export type SplatResult = {
  /** `cols * rows * 4` bytes in the channel order documented above. */
  data: Uint8Array<ArrayBuffer>
  cols: number
  rows: number
  accepted: number
  target: number
  /** Longest character reveal time, so the caller can size the reveal window. */
  maxReveal: number
}

/** Small deterministic PRNG (mulberry32). A line's splat is reproducible from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Stable seed for one line of one track: same file, same splat, every replay. */
export function splatSeed(trackKey: string, lineIndex: number, salt: number): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < trackKey.length; i += 1) {
    h ^= trackKey.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  h = (h ^ (Math.imul(lineIndex + 1, 0x9e3779b1))) >>> 0
  h = (h ^ Math.imul(salt + 1, 0x85ebca6b)) >>> 0
  // Final avalanche (murmur3's `fmix32`). Without it the identity cases are visible:
  // `lineIndex 0` and `salt 0` both XOR in zero, so a track's first line seeded with
  // salt 0 hashed to the bare track key, and the two parameters bled into each other.
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

/**
 * Share `target` cells across rows, weighted, never giving a row more cells than it
 * has. Rows that hit the cap leave the pool and their share is re-split, so the
 * total lands on the target instead of quietly coming up short.
 */
function rowQuotas(weights: number[], target: number, cols: number): number[] {
  const rows = weights.length
  const quotas = new Array<number>(rows).fill(0)
  let active: number[] = []
  for (let r = 0; r < rows; r += 1) {
    if (weights[r] > 0) {
      active.push(r)
    }
  }

  let assigned = 0
  const goal = Math.min(target, cols * rows)

  // Bounded: each pass caps at least one row (or finishes), so this cannot spin.
  for (let pass = 0; pass < rows + 2 && assigned < goal && active.length; pass += 1) {
    const remaining = goal - assigned
    let weightSum = 0
    for (const r of active) {
      weightSum += weights[r]
    }
    if (weightSum <= 0) {
      break
    }

    const fractions: { row: number; frac: number }[] = []
    let round = 0

    for (const r of active) {
      const exact = (remaining * weights[r]) / weightSum
      const whole = Math.min(Math.floor(exact), cols - quotas[r])
      quotas[r] += whole
      round += whole
      fractions.push({ row: r, frac: exact - Math.floor(exact) })
    }

    // Hand the rounding crumbs out one cell at a time, capped rows included.
    fractions.sort((a, b) => b.frac - a.frac)
    let left = remaining - round
    for (const { row } of fractions) {
      if (left <= 0) {
        break
      }
      if (quotas[row] < cols) {
        quotas[row] += 1
        left -= 1
        round += 1
      }
    }

    assigned += round
    active = active.filter((r) => quotas[r] < cols)
  }

  return quotas
}

/**
 * Lay out one line's splat. `null` when nothing can be drawn (no characters, no cells).
 *
 * The order rule is the readable part: characters are assigned in reveal order while
 * the sweep walks the grid in reading order, so the words run across each row and
 * continue on the next one, and the ASCII cells between them are the gaps.
 */
export function layoutLyricSplat(options: SplatOptions): SplatResult | null {
  // Non-finite geometry is a real input here: the mask grid is derived from the
  // viewport divided by the cell size, and a 0-height canvas or a ramp that has not
  // settled produces exactly that. `Math.floor(Infinity)` is Infinity, and
  // `new Uint8Array(Infinity)` throws — inside the render loop, where an exception
  // costs the whole session its animation frame.
  const cols = Number.isFinite(options.cols) ? Math.max(0, Math.floor(options.cols)) : 0
  const rows = Number.isFinite(options.rows) ? Math.max(0, Math.floor(options.rows)) : 0
  const glyphs = options.glyphs
  const cellCount = cols * rows

  if (!cols || !rows || !glyphs.length || !cellCount) {
    return null
  }

  const density = Number.isFinite(options.density)
    ? Math.min(LYRIC_DENSITY_MAX, Math.max(LYRIC_DENSITY_MIN, options.density))
    : LYRIC_DENSITY_DEFAULT
  const target = Math.max(1, Math.min(cellCount, Math.round(cellCount * density)))
  const data = new Uint8Array(cellCount * 4)
  const random = rng(options.seed)

  // A horizontal focus band per line, over a uniform floor: the lyric cloud clusters
  // somewhere on the screen instead of painting a flat stripe, and a few rows stay
  // plain ASCII so the splat has holes to breathe through.
  const focus = 0.12 + random() * 0.66
  const spread = 0.16 + random() * 0.42
  const floorWeight = 0.35
  const weights = new Array<number>(rows)
  for (let r = 0; r < rows; r += 1) {
    const d = (r / rows - focus) / spread
    const bump = floorWeight + (1 - floorWeight) * Math.exp(-d * d * 3)
    weights[r] = random() < ROW_DROPOUT ? 0 : bump
  }

  let quotas = rowQuotas(weights, target, cols)
  let capacity = 0
  for (const quota of quotas) {
    capacity += quota
  }

  // The dropout can starve the target: rows with weight 0 have no say, and on a narrow
  // grid the surviving rows hit the per-row cap before the target is reached (a
  // 1-column grid asking for 60% of 4 cells wants 3 cells and gets 1). Two failures,
  // one loud and one quiet: a line with characters and nothing on screen looks dead,
  // and a splat that quietly lands at a quarter of the density the slider promises is a
  // setting that does not do what it says. Both go away by spreading over every row.
  if (capacity < target) {
    quotas = rowQuotas(new Array<number>(rows).fill(1), target, cols)
  }
  const duration = Math.max(0.35, options.lineDuration)
  const reveals = options.reveals
  const totalChars = glyphs.length

  let accepted = 0
  let maxReveal = 0
  // One cursor for the whole grid: row N+1 continues the line where row N stopped,
  // which is what keeps a wall of repeated lyrics reading in order.
  let cursor = 0

  const rowOrder = new Array<number>(rows)
  for (let i = 0; i < rows; i += 1) {
    rowOrder[i] = options.reverse ? rows - 1 - i : i
  }

  const positions = new Array<number>(cols)

  for (const row of rowOrder) {
    const quota = quotas[row]
    if (quota <= 0) {
      continue
    }

    // Sample `quota` distinct columns by shuffling the front of an index array:
    // partial Fisher-Yates, so the gaps are random without clustering two cells in
    // the same column.
    for (let i = 0; i < cols; i += 1) {
      positions[i] = i
    }
    const take = Math.min(quota, cols)
    for (let k = 0; k < take; k += 1) {
      const j = k + Math.floor(random() * (cols - k))
      const swap = positions[k]
      positions[k] = positions[j]
      positions[j] = swap
    }

    // A random phase per row: the same line starts mid-word on each row, so the
    // repeated text does not stack into vertical columns.
    const shift = Math.floor(random() * cols)
    const picked = new Array<number>(take)
    for (let k = 0; k < take; k += 1) {
      picked[k] = (positions[k] + shift) % cols
    }
    picked.sort((a, b) => (options.reverse ? b - a : a - b))

    for (const col of picked) {
      const slot = cursor % totalChars
      const reveal = reveals[slot] ?? 0
      // A cue whose time is missing, negative, or past the window must not become a
      // rank of NaN (which stores as 0, so the cell appears before the line starts) or
      // a negative one (which wraps to 255, so it appears after it ends). The cap
      // leaves the join jitter room to land inside the line's window.
      const rank = Number.isFinite(reveal)
        ? Math.min(224, Math.max(0, Math.round((reveal / duration) * 255)))
        : 224

      const at = (row * cols + col) * 4
      data[at] = glyphs[slot]
      data[at + 1] = rank
      data[at + 2] = 255

      accepted += 1
      cursor += 1
      if (reveal > maxReveal) {
        maxReveal = reveal
      }
    }
  }

  // Alpha 255 for every cell, claimed or not: the canvas the mask travels through
  // stores premultiplied pixels, and a transparent cell loses its R/G precision.
  for (let i = 3; i < data.length; i += 4) {
    data[i] = 255
  }

  if (!accepted) {
    return null
  }

  return { data, cols, rows, accepted, target, maxReveal }
}

/** Share of rows a line leaves as plain ASCII. */
const ROW_DROPOUT = 0.06
