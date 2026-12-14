/**
 * The baked route's rules — what the cards say, and when the route applies.
 *
 * Why the route exists is written up in `AGENTS.md` ("The shifter's INPUT is the iOS problem" and
 * the software-render sections) and in `src/lib/softwareDsp.ts` / `src/lib/bakedPlayback.ts`. This
 * module keeps the two things the App must decide on its own, in one place and testable in Node:
 *
 * - **Which devices get the route.** iPhone/iPad Safari pulls the Web Audio graph only while its
 *   `AudioContext` runs (the device probe: 11 suspend/resume pairs in one window), ignores every
 *   `preservesPitch` write, and granulates its own pitch-preserving stretch below 1x. On those
 *   devices the app renders the effects into the bytes and the media element plays them at 1x.
 *   Everywhere else the graph stays the renderer: it is free, instant, and live.
 * - **What the cards print.** A control that changes what the visitor hears must say so while the
 *   route is arming, live, refused, and off — the same reason the Speed card prints the buffer
 *   route's latency instead of nothing.
 */

import type { PitchCaps } from './pitchControl.ts'
import { isAppleTouchDevice } from './pitchControl.ts'
import type { BakedStatus } from './bakedPlayback.ts'
import { STRETCH_GEOMETRY } from './pitchStretch.ts'

/** The status line the app shows while the first chunk of the processed copy is being built. */
export const BAKED_PREPARING_STATUS = 'Preparing the processed copy…'

/** What the card says when the route is in circuit. */
export const BAKED_LIVE_NOTE =
  'On iPhone and iPad Safari this effect is rendered into the audio the player plays, so it stays ' +
  'audible when Safari pauses its audio engine, and the sound the media controls follow is the ' +
  'sound you hear.'

/** What the card says while the processed copy is being built for the current song. */
export const BAKED_ARMING_NOTE =
  'Building the processed copy of this song. Playback starts as soon as the first part is ready.'

/** What the card says when the app could not build the processed copy for this song. */
export const BAKED_REFUSED_NOTE =
  'This song could not be processed, so it plays from the stream. The effects apply through the ' +
  'audio engine, which Safari pauses while the page is in the background.'

export type BakedNeedInput = {
  caps: PitchCaps
  /** The Speed the element is being asked to run at (1 means Speed is doing nothing). */
  rate: number
  filterEnabled: boolean
  phaserEnabled: boolean
}

/**
 * Does the route apply to this device, this rate and these switches?
 *
 * Any effect the visitor has asked for is enough: the render is one pass over the song, so baking
 * the filter and the phaser costs nothing extra once the app is on this route, and leaving them in
 * the graph on iOS is what makes them vanish mid-song. At 1x with every effect off there is nothing
 * to bake, and the app must not pay a render for a song it can stream.
 */
export function needsBakedRoute(input: BakedNeedInput): boolean {
  if (!isAppleTouchDevice(input.caps)) return false
  // The same bounds the Speed control sells (and the same normalization the render applies): a junk
  // rate normalizes to 1x — nothing asked for, so no route — and a rate under the floor is the
  // floor, which IS slowed, which is exactly what the route exists for.
  const raw = Number.isFinite(input.rate) ? input.rate : 1
  const rate = Math.min(STRETCH_GEOMETRY.maxRatio, Math.max(STRETCH_GEOMETRY.minRatio, raw))
  return Math.abs(rate - 1) >= 0.001 || input.filterEnabled === true || input.phaserEnabled === true
}

/**
 * Which route may own the element.
 *
 * The app has two slow-Speed routes, and both take the graph's entry and drive the element: the
 * decoded-buffer copy (`src/lib/bufferStretch.ts`) and the processed copy this module governs. On
 * the class of device where both apply — iPhone/iPad Safari below 1x, the same answer
 * `needsBakedRoute` gives — exactly one of them may be audible. The processed copy is the better
 * answer (it carries the filter, the phaser and the stretch, and it survives a parked AudioContext),
 * so it owns the element for as long as it is in circuit.
 *
 * `off` is included on purpose: `prepareBakedRoute` returns before arming only when the song's
 * length is unknown, and letting the buffer adopt in that gap is how the app ends up with a decoded
 * source playing under the processed copy it is about to hand the element. `refused` is the one
 * state that releases the buffer: the render failed for this song, and on a granulating element a
 * clean decoded copy through the shifter is strictly better than the element alone.
 */
export function allowsBufferRoute(input: {
  bakedNeeded: boolean
  bakedState: BakedStatus['state'] | null
}): boolean {
  if (!input.bakedNeeded) return true
  return input.bakedState === 'refused'
}

/**
 * The rate the element runs at.
 *
 * 1x while the processed copy is what the element is playing: the render already stretched it.
 * Leaving the element at 0.6x on top of a 0.6x render is the two-stretches defect — measured on the
 * app probe: after the whole-file swap the element sat at 0.6x and the song advanced at 0.36x.
 *
 * `live` is therefore `isBakedRouteLive()`, the route's own module-level fact, at every call site:
 * three of them are async paths and one is a mount-only listener, and a render's `bakedLive` is the
 * first render's value for the life of a mount-only effect.
 */
export function bakedElementRate(live: boolean, effectiveRate: number): number {
  return live ? 1 : (Number.isFinite(effectiveRate) ? effectiveRate : 1)
}

/** The status the cards and the diagnostics print, from the route's own state. */
export function bakedStatusLabel(status: BakedStatus | null): string {
  switch (status?.state) {
    case 'arming':
      return 'arming'
    case 'live':
      return 'live'
    case 'refused':
      return 'refused'
    default:
      return 'off'
  }
}

/**
 * The note a DSP card shows, chosen by the route's live state.
 *
 * `null` means "say nothing": on the engines where the graph is the renderer, the card is the same
 * card it always was.
 */
export function bakedCardNote(status: BakedStatus | null, routeApplies: boolean): string | null {
  if (!routeApplies) return null
  switch (status?.state) {
    case 'arming':
      return BAKED_ARMING_NOTE
    case 'refused':
      return BAKED_REFUSED_NOTE
    case 'live':
      return BAKED_LIVE_NOTE
    default:
      return BAKED_LIVE_NOTE
  }
}

/**
 * The first chunk's worth of delay, in song seconds, for the card's note.
 *
 * The app's promise is "a bit of processing delay before audio starts, as long as the stream is
 * continuous" — so the card names the delay it charges, from the same constant the plan uses.
 */
export function buildBakedLatencyNote(firstChunkSec: number, renderedChunks: number, chunkCount: number): string {
  const parts = Number.isFinite(renderedChunks) && Number.isFinite(chunkCount) && chunkCount > 0
    ? `${Math.min(renderedChunks, chunkCount)} of ${chunkCount} parts of this song are processed`
    : 'the first part of this song is being processed'
  return `Playback starts after about ${firstChunkSec.toFixed(1)} s of the song is processed; ${parts}.`
}

/**
 * The status line for a selection that is arming the route.
 *
 * The app must NOT play the stream while the processed copy is being built: that is the second
 * copy the visitor heard. The line is what tells them the song is coming.
 */
export function bakedPreparingStatus(trackName: string): string {
  return `${BAKED_PREPARING_STATUS} ${trackName}`
}
