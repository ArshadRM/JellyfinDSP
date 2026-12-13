/**
 * The "Adjust Pitch" checkbox: which devices can act on it.
 *
 * The app changes speed on the media element (`audio.playbackRate`) and asks the element to hold
 * the pitch with `preservesPitch` / `webkitPreservesPitch`. WebKit on iOS accepts the write and
 * ignores it: measured on iPhone 18.7.8 / Safari 18.7.8 across four probe runs, the pitch of a
 * 220 Hz fixture stayed at 220.2 Hz with autocorrelation clarity ~0.94 at 0.9/0.7/0.6/0.5× with
 * `preservesPitch = false` on the element, where the rate implies 198/154/132/110 Hz. The property
 * that build's playback honours, `webkitPreservesPitch`, is absent there. Chromium honours it
 * (measured 220.5 → 132.4 Hz at 0.6×), so the switch stays on the engines that act on it.
 *
 * Keeping the row is not neutral: it promises "let the pitch follow the speed", and the device
 * cannot deliver it. So the row is hidden on iOS/iPadOS and the card says why, in the same place.
 */

export type PitchCaps = {
  userAgent: string
  platform: string
  maxTouchPoints: number
  preservesPitch: boolean
  webkitPreservesPitch: boolean
}

export type PitchControlOffer = {
  offered: boolean
  /** What the card shows instead of the checkbox, when it is hidden. */
  note: string | null
}

export const ADJUST_PITCH_HIDDEN_NOTE =
  'Safari on iPhone and iPad holds the pitch steady at every Speed, and it ignores the ' +
  '"let the pitch follow the speed" setting — so this switch is hidden here. Slower Speed ' +
  'stretches the music without changing its key.'

/**
 * What a fresh profile gets: **pitch held** (`adjustPitch` unchecked, so the element runs with
 * `preservesPitch = true`).
 *
 * Slowing down should stretch the music, not retune it. With the old default (checked) Blink
 * dropped the key — the probe measured the 220.2 Hz fixture at **132.4 Hz at 0.6x** — while iOS
 * held it at 220.2 Hz because it ignores the write, so the same app behaved opposite ways on the
 * two engines. A saved `adjustPitch` is read first, so only a fresh profile changes.
 *
 * This is the single source of the default: `App.tsx` reads it in the `useState` and in the Speed
 * card's Reset, and `pitchControl.test.ts` refuses a literal second default.
 */
export const ADJUST_PITCH_DEFAULT = false

/**
 * iPadOS 13+ asks for the desktop site by default, so its UA says `Macintosh` and
 * `navigator.platform` stays `MacIntel`. The touch points are what separate it from a Mac; a
 * desktop Mac reports 0.
 */
export function isAppleTouchDevice(caps: PitchCaps): boolean {
  if (/iPhone|iPod|iPad/.test(caps.userAgent)) {
    return true
  }

  return caps.platform === 'MacIntel' && caps.maxTouchPoints > 1
}

export function offersAdjustPitch(caps: PitchCaps): PitchControlOffer {
  const pitchFollowsRateUnsupported =
    isAppleTouchDevice(caps) ||
    (/iPhone|iPod|iPad/.test(caps.userAgent) && caps.webkitPreservesPitch === false)

  return pitchFollowsRateUnsupported
    ? { offered: false, note: ADJUST_PITCH_HIDDEN_NOTE }
    : { offered: true, note: null }
}

/** The device's own answer, for the App to hand to `offersAdjustPitch`. */
export function readPitchCaps(): PitchCaps {
  const probe = document.createElement('audio')

  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform ?? '',
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    preservesPitch: 'preservesPitch' in probe,
    webkitPreservesPitch: 'webkitPreservesPitch' in probe,
  }
}

/**
 * The worklet time-stretch: what a fresh profile gets.
 *
 * Off. The browser's own stretch is clean on Blink at every Speed the app offers (measured
 * period 4.55 ms, jitter 0.0025, 0 slope spikes), so the worklet is for the engine that
 * granulates, and its cost is pipeline latency. An existing user's choice is read first.
 */
export const PITCH_STRETCH_DEFAULT = false

/**
 * Why the Time Stretch switch is absent on the devices that hide Adjust Pitch. The stretch works
 * by asking the element to resample (pitch follows the rate) and putting the pitch back in the
 * worklet, so on an engine that ignores the resample request it has nothing to correct — and
 * routing that engine's already-pitch-held output through the shifter would make the pitch sharp
 * by 1 / rate.
 */
export const PITCH_STRETCH_UNOFFERED_NOTE =
  'Time Stretch is hidden here for the same reason: it needs the player to hand its pitch over, ' +
  'and this Safari will not.'

/**
 * The row's own explanation. The latency is the engine's live number (the worklet buffers a
 * few frames of lookahead), so the card reports what the graph costs instead of quoting a
 * constant from a comment.
 */
export function buildPitchStretchNote(latencyMs: number): string {
  const latency = Number.isFinite(latencyMs) && latencyMs > 0
    ? ` It adds about ${Math.round(latencyMs)} ms of delay.`
    : ''
  return (
    'Time stretch runs the Speed as a wave stretch: the element resamples, and the app\'s ' +
    'WSOLA worklet returns the pitch to the song\'s key with the length untouched. ' +
    'Adjust Pitch is taken over while this is on.' + latency
  )
}
