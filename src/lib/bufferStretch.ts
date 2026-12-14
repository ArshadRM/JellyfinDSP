/**
 * The app's slow-speed source choice on the engines whose element stretch granulates.
 *
 * Measured on iPhone 18.7.8 / Safari 18.7.8 (48 kHz context, 32-bit analyser tap, 45 frames per
 * window): the element's own pitch-preserving stretch at `rate < 1` is a **stepped** signal —
 * median slope 0 with 8,829 / 16,753 / 8,592 slope spikes per second at 0.7/0.6/0.5x,
 * zero-crossing period 4.55 ms collapsing to 2.81 / 1.29 / 0.60 ms with jitter up to 3.11, and
 * 6–14 of 45 frames silent. The app's WSOLA shifter fed from that output inherits the defect
 * (AM depth 0.196–0.812 where Blink reads 0.0000, pitch 399–537 Hz where 220 is the target),
 * because its period estimate locks onto the grain.
 *
 * A decoded `AudioBufferSourceNode` at `playbackRate = r` is the clean input: the same device
 * measures the resample alone at 132.0 Hz (0.6x) and 110.0 Hz (0.5x) with jitter 0.0012/0.0010,
 * 0 slope spikes and AM depth 0.0000 — and with the shifter on top, **219.9 Hz at 0.6x,
 * 220.1 Hz at 0.5x**, period 4.55/4.54 ms, jitter 0.0018/0.0009, AM depth 0.0000, peak 0.5000.
 *
 * So this module decides *which source the listener hears* and keeps the position math in one
 * place. The element stays the clock: its `currentTime` remains the app's single playhead (see
 * "The playhead is the element's clock" in AGENTS.md), and the buffer is re-anchored to it.
 */

/**
 * Drift the app tolerates before the buffer source is re-anchored to the element's clock.
 *
 * The element drives `timeupdate` ~4x/second, so at the rates the app allows (0.6–1.6x) the
 * correction lands within a quarter of a second of media, and the 0.5x case — the one that
 * doubles every media second — is the worst of them. Below this, an anchor restart is a
 * audible click for no accuracy the listener can hear.
 */
export const BUFFER_STRETCH_REANCHOR_SEC = 0.25

/** A buffer source started at or past its own length plays nothing. */
export const BUFFER_STRETCH_MIN_REMAINING_SEC = 0.05

/**
 * The longest decoded buffer the route will hold, in seconds of audio.
 *
 * A decoded stereo buffer is 2 x 48000 x 4 bytes = 384 KB per second of song: 23 MB per minute,
 * and it lives in the tab alongside the blob cache. One 15-minute mix would be ~350 MB on a
 * phone browser whose memory ceiling is not ours to push, so the route declines long material
 * and leaves it on the element (with the note saying why).
 */
export const BUFFER_STRETCH_MAX_BUFFER_SEC = 900

export type BufferStretchDecision = {
  /** The listener is hearing the decoded buffer through the shifter *right now*. */
  active: boolean
  /**
   * This engine, at this rate, needs the route: the element's own pitch-preserving stretch is
   * the granulating one and the Speed is slowing the song. This is the ONLY state the card needs
   * to speak up, and it is deliberately independent of the cache answer — a visitor with Cache
   * mode Off is exactly the reader the actionable note is for, and `eligible` is false there.
   */
  needsRoute: boolean
  /**
   * The route applies to this engine/rate/track and the copy can be fetched, so the app is
   * entitled to decode it. `active` is this plus a decoded copy in hand: the card says
   * "buffering, then stretched" on eligible-but-not-live and never claims a stretch it is not
   * doing, and the engine's stage is only wired when `active` is true.
   */
  eligible: boolean
  /** The reason, for the Speed card's note and for the app-level probes. */
  why: string
}

/**
 * Should the listener hear the decoded buffer (true) or the element (false)?
 *
 * `elementStretchIsClean` is the capability answer the app already computes for the Adjust Pitch
 * and Time Stretch rows (`pitchOffer.offered`): on those engines `playbackRate = r` with
 * `preservesPitch = false` hands the shifter a wave-continuous resample (measured in Blink:
 * 220.5 Hz held, period 4.55 ms, jitter 0.0025, 0 slope spikes), so the element route already
 * delivers pitch held with no extra latency and no decoded buffer in memory. On the engines that
 * ignore the write — iPhone/iPad Safari — the element's output is pitch-held and granulated, and
 * the only clean input is a decoded buffer.
 */
export function planBufferStretch(input: {
  elementStretchIsClean: boolean
  speedActive: boolean
  rate: number
  /**
   * Is this route allowed to take the element at all? `false` means a better route owns it (see
   * `allowsBufferRoute` in `src/lib/bakedControl.ts`); omitting it means nobody has an opinion,
   * which is every desktop caller and every existing test.
   */
  routeAllowed?: boolean
  trackCacheable: boolean
  bufferReady: boolean
}): BufferStretchDecision {
  if (!input.speedActive) {
    return {
      active: false,
      eligible: false,
      needsRoute: false,
      why: 'Speed is off: the song plays at 1x, there is nothing to stretch.',
    }
  }
  if (input.rate >= 1) {
    return {
      active: false,
      eligible: false,
      needsRoute: false,
      why: 'Speed is not slowing the song, so no stretch is in circuit.',
    }
  }
  if (input.elementStretchIsClean) {
    return {
      active: false,
      eligible: false,
      needsRoute: false,
      why: 'This browser stretches the element cleanly (pitch held, waves continuous), so the song plays from the stream.',
    }
  }
  // A better route owns the element on this device. The processed copy (`src/lib/bakedControl.ts`,
  // `src/lib/bakedPlayback.ts`) carries the filter, the phaser and the stretch in the bytes the media
  // element plays, and it is what iPhone/iPad Safari gets — so the decode must not arm beside it.
  // The suppression lives HERE because `active` drives the graph's stretch stage and `needsRoute`
  // drives the Speed card: a gate applied only to the App's listeners would leave the stage wired
  // under the processed copy, which is the two-copies defect arriving from the other direction.
  if (input.routeAllowed === false) {
    return {
      active: false,
      eligible: false,
      needsRoute: true,
      why: 'This browser plays the song grain by grain at this speed, so the effect is rendered ' +
        'into the audio the player plays; the decoded-copy route stays out of its way.',
    }
  }
  if (!input.trackCacheable) {
    return {
      active: false,
      eligible: false,
      needsRoute: true,
      why: 'This browser plays the song grain by grain at this speed, and the app is not caching tracks, so there is no clean copy to play. Set Cache mode above "Off".',
    }
  }
  if (!input.bufferReady) {
    return {
      active: false,
      eligible: true,
      needsRoute: true,
      why: 'Buffering this song, then playing it through the time stretch: pitch held, no warp. The stream plays until the copy is ready.',
    }
  }
  return {
    active: true,
    eligible: true,
    needsRoute: true,
    why: 'Playing the cached copy through the time stretch: pitch held, no warp.',
  }
}

/**
 * The media position of a running buffer source.
 *
 * A buffer source has no clock of its own: it consumes `rate` seconds of buffer per wall second,
 * starting from `startOffsetSec` at `startedAtSec` on the AudioContext timeline.
 */
export function bufferMediaSeconds(input: {
  startOffsetSec: number
  startedAtSec: number
  nowSec: number
  rate: number
}): number {
  const elapsed = input.nowSec - input.startedAtSec
  if (!Number.isFinite(elapsed) || elapsed <= 0) {
    return Math.max(0, input.startOffsetSec)
  }
  return Math.max(0, input.startOffsetSec + elapsed * input.rate)
}

/**
 * Is the buffer far enough behind the element to be worth re-anchoring?
 *
 * Both sides are media seconds on the same song, so a difference is drift, not a seek. Non-finite
 * input counts as drift: an unusable number must re-anchor, not silently desync forever.
 */
export function needsReanchor(bufferSec: number, elementSec: number, toleranceSec = BUFFER_STRETCH_REANCHOR_SEC): boolean {
  if (!Number.isFinite(bufferSec) || !Number.isFinite(elementSec)) {
    return true
  }
  return Math.abs(bufferSec - elementSec) > toleranceSec
}

/**
 * The offset a buffer source may legally start at, or null when the buffer has nothing left to
 * play from there. Starting past the end is how a stretch route plays silence while the transport
 * says the song is playing.
 */
export function clampBufferStart(offsetSec: number, bufferDurationSec: number): number | null {
  if (!Number.isFinite(offsetSec) || !Number.isFinite(bufferDurationSec) || bufferDurationSec <= 0) {
    return null
  }
  const offset = Math.max(0, offsetSec)
  if (offset >= bufferDurationSec - BUFFER_STRETCH_MIN_REMAINING_SEC) {
    return null
  }
  return offset
}
/**
 * The Speed card's line for this decision: the reason, plus the latency the ENGINE reports.
 *
 * Never a latency constant from a comment — the app hands in `getPitchStretchLatencyMs()`, so a
 * change to the frame/hop geometry shows up in the card without a second edit here.
 */
export function buildBufferStretchNote(decision: BufferStretchDecision, latencyMs: number): string {
  if (!decision.active) {
    return decision.why
  }
  const latency = Number.isFinite(latencyMs) && latencyMs > 0
    ? ` It adds about ${Math.round(latencyMs)} ms of delay.`
    : ''
  return `${decision.why}${latency}`
}
