import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  lyricRevealTime,
  normalizeAsciiFontFamily,
  orientLyricMask,
  orientTitleMask,
  titleColorForTheme,
  TITLE_DURATION_S,
  writeTitleEnvelope,
  VIZ_THEMES,
  type TitleEnvelope,
} from './core.ts'

/**
 * The helpers the render core exposes so their contracts can be tested outside a browser.
 *
 * Each number asserted here is the number `AGENTS.md` documents as load-bearing: the title
 * envelope's in/hold/out windows, the media-anchored lyric reveal, the two mask orientation
 * flips (the shader samples row 0 at the BOTTOM of the screen, so both masks must be written
 * reversed), the canvas font shorthand quoting rule, and the title colour fallback that keeps
 * the words visible on a theme whose UI colour is dark.
 */

const TITLE_IN_S = 1.1
const TITLE_HOLD_S = 2.8
const TITLE_OUT_S = 1.3
const TITLE_SETTLE = 0.15
const LYRIC_JOIN_JITTER = 0.35
const LYRIC_SETTLE = 0.22

const blankCard = (): TitleEnvelope => ({ reveal: 0, vanish: 0, dim: 0, opacity: 0, reducedMotion: false })

test('the title card lasts in + hold + out, and that is the whole envelope', () => {
  assert.equal(TITLE_DURATION_S, TITLE_IN_S + TITLE_HOLD_S + TITLE_OUT_S)
  assert.equal(TITLE_DURATION_S, 5.2)
})

test('the title fades in, holds at full opacity, then fades out', () => {
  const at = (s: number) => writeTitleEnvelope(s, false, blankCard())

  const start = at(0)
  assert.equal(start.opacity, 0, 'nothing on screen at 0 s')
  assert.equal(start.reveal, 0)

  const mid = at(TITLE_IN_S / 2)
  assert.ok(mid.opacity > 0 && mid.opacity < 1, `mid-reveal opacity ${mid.opacity}`)
  assert.equal(mid.vanish, 0, 'the fade-out has not started')

  const revealed = at(TITLE_IN_S)
  assert.equal(revealed.opacity, 1)
  assert.equal(Math.round(revealed.reveal * 100) / 100, 1 + TITLE_SETTLE,
    'the scramble runs past 1 so the last cells finish')

  const held = at(TITLE_IN_S + TITLE_HOLD_S)
  assert.equal(held.opacity, 1)
  assert.equal(held.vanish, 0)

  const half = at(TITLE_IN_S + TITLE_HOLD_S + TITLE_OUT_S / 2)
  assert.equal(Math.round(half.vanish * 100) / 100, 0.5)
  assert.equal(Math.round(half.opacity * 100) / 100, 0.5)
  assert.equal(Math.round(half.dim * 100) / 100, 0.5, 'the dim follows the same fade-out')

  const gone = at(TITLE_DURATION_S)
  assert.ok(Math.abs(gone.opacity) < 1e-9, `opacity settles to 0, got ${gone.opacity}`)
  assert.ok(Math.abs(gone.vanish - 1) < 1e-9, `the fade-out completes, got ${gone.vanish}`)
  assert.ok(Math.abs(gone.dim) < 1e-9, `the dim ends with it, got ${gone.dim}`)
})

test('reduced motion writes the card already revealed, and the shader has no scramble to run', () => {
  const card = writeTitleEnvelope(0, true, blankCard())
  // `reveal` is the ceiling on the per-cell rank, and `hash12` is below 1, so 1 admits every
  // covered cell on the first frame. The scramble is gated by `uTitleReducedMotion < 0.5` in
  // the shader, so the settle window that the animated path runs past 1 for is not needed here.
  assert.equal(card.reveal, 1, 'the whole card is on screen on the first frame')
  assert.equal(card.vanish, 0)
  assert.equal(card.opacity, 1)
  assert.equal(card.dim, 1)
  assert.equal(card.reducedMotion, true)

  const fading = writeTitleEnvelope(TITLE_IN_S + TITLE_HOLD_S + TITLE_OUT_S / 2, true, blankCard())
  assert.equal(Math.round(fading.opacity * 100) / 100, 0.5, 'the opacity fade still runs')
})

test('the envelope is written into the caller card, so one object survives the frame', () => {
  const card = blankCard()
  const result = writeTitleEnvelope(2, false, card)
  assert.equal(result, card)
})

test('the lyric reveal is measured in media seconds and clamped at both ends', () => {
  const span = 4
  const limit = span + LYRIC_JOIN_JITTER + LYRIC_SETTLE

  assert.equal(lyricRevealTime(10, 10, span), 0, 'a line joins at its own start')
  assert.equal(lyricRevealTime(12, 10, span), 2, 'media seconds, not wall seconds')
  assert.equal(lyricRevealTime(8, 10, span), 0, 'a backwards jump clamps to 0')
  assert.equal(lyricRevealTime(10_000, 10, span), limit, 'the window ends at span + jitter + settle')
})

test('a line with no usable start is fully revealed, never scrambling forever', () => {
  const span = 4
  const limit = span + LYRIC_JOIN_JITTER + LYRIC_SETTLE

  for (const start of [NaN, Infinity, undefined, null]) {
    assert.equal(lyricRevealTime(1, start as number, span), limit, `start ${String(start)}`)
  }
})

test('the title mask is written flipped, because the shader samples row 0 at the bottom', () => {
  const calls: number[][] = []
  const ctx = { setTransform: (...a: number[]) => calls.push(a) } as unknown as CanvasRenderingContext2D

  orientTitleMask(ctx, 75)

  assert.deepEqual(calls, [[1, 0, 0, -1, 0, 75]])
})

test('the lyric mask rows go in reversed, one full row at a time', () => {
  const cols = 2
  const rows = 3
  const stride = cols * 4
  const source = new Uint8Array(stride * rows)
  // One claimed cell per row, distinguished by its blue channel.
  for (let r = 0; r < rows; r += 1) source[r * stride + 2] = 100 + r * 70
  const destination = new Uint8ClampedArray(stride * rows)

  orientLyricMask(destination, source, cols, rows)

  assert.equal(destination[(rows - 1) * stride + 2], 100, 'layout row 0 (the top of the screen) lands at the last texture row')
  assert.equal(destination[1 * stride + 2], 170)
  assert.equal(destination[0 * stride + 2], 240, 'the last layout row lands at texture row 0, the bottom of the screen')
  assert.equal(destination[(rows - 1) * stride + 6], 0, 'unclaimed cells stay unclaimed')
})

test('a bare multi-word font family is quoted for the canvas shorthand', () => {
  // The canvas `font` shorthand needs a quoted name for anything containing a space; the
  // separator spacing the normalizer emits is not part of the contract, so compare tokens.
  const tokens = (s: string) => s.split(',').map((p) => p.trim())

  assert.deepEqual(tokens(normalizeAsciiFontFamily('Courier New')), ['"Courier New"'])
  assert.deepEqual(tokens(normalizeAsciiFontFamily('Courier New, monospace')), ['"Courier New"', 'monospace'])
  assert.deepEqual(tokens(normalizeAsciiFontFamily('Lucida Console, Courier New, monospace')),
    ['"Lucida Console"', '"Courier New"', 'monospace'])
})

test('quoted names and CSS generics pass through untouched', () => {
  assert.equal(normalizeAsciiFontFamily('"Courier New"'), '"Courier New"')
  assert.equal(normalizeAsciiFontFamily('monospace'), 'monospace')
  assert.equal(normalizeAsciiFontFamily('ui-monospace, monospace'), 'ui-monospace, monospace')
})

test('an empty family is the generic monospace, never an empty canvas font', () => {
  assert.equal(normalizeAsciiFontFamily(''), 'monospace')
  assert.equal(normalizeAsciiFontFamily('   '), 'monospace')
  assert.equal(normalizeAsciiFontFamily('\t\n'), 'monospace')
})

test('the title colour follows the theme, and never picks a colour the scene cannot show', () => {
  const bright = VIZ_THEMES.find((t) => t.id === 'white')!
  assert.deepEqual(titleColorForTheme(bright), [0xfe / 255, 0xff / 255, 0xff / 255])

  const darkUi = VIZ_THEMES.find((t) => t.id === 'neon club')!
  const chosen = titleColorForTheme(darkUi)
  const luma = chosen[0] * 0.299 + chosen[1] * 0.587 + chosen[2] * 0.114
  assert.ok(luma > 0.25, `neon club must not draw black ink on a bright scene, luma ${luma}`)

  assert.deepEqual(titleColorForTheme(null), [1, 1, 1], 'no theme is white ink')
  assert.deepEqual(
    titleColorForTheme({ id: 'x', name: 'x', uiColor: '#000000', bgColor: '#000000', usePalette: 1, palette: [] }),
    [1, 1, 1],
    'a theme with no bright colour falls back to white',
  )
})
