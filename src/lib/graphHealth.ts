/**
 * The app's graph-health watch: when is "the audio is silent" evidence of the failure the DSP
 * bypass exists to escape?
 *
 * The hatch is for a **parked AudioContext**. iOS suspends it on background and lock, WebKit
 * leaves it `interrupted` after a phone call, and Gecko's `resume()` can never settle — in all of
 * them the graph is built correctly, the element plays, media time advances, and the Web Audio
 * chain outputs nothing. `forceBypass` (an element → analyser → destination route that skips the
 * DSP) is the honest answer, and the status line tells the visitor why the effects are off.
 *
 * Firing it on a healthy graph is its own defect, and that is what the previous shape did. Its
 * test was "is any byte of the analyser window off 128?", and the analyser's byte window is 8
 * bits: `getByteTimeDomainData` rounds to 1/127, so anything under 0.5/127 = 0.00394 reads as
 * exactly 128 everywhere. Measured in Chromium with the app's own defaults (55 Hz low-pass + clip
 * guard, master 0.5) on a music-like fixture: at 0.5x, **17 of 17 windows read exact 128s** with
 * the context `running`; at 1x with master 1.0, 5 of 11. The old rule read those as a parked
 * context, engaged the bypass, and threw the low-pass, the phaser and the time stretch away on a
 * graph that was playing the song the listener asked for.
 *
 * So the rule asks for evidence that separates the two states: the **float** tap (32-bit, no LSB
 * to sit under) and **the context's own state**. Quiet-but-running is never a bypass; true zeros
 * on a context that is not running, corroborated by an advancing media clock, are.
 */

/** The watch's sample period, and how long the parked-silence evidence must hold. */
export const SILENT_GRAPH_SAMPLE_MS = 500
export const SILENT_GRAPH_DURATION_MS = 3000

export type GraphObservation = {
  /** The analyser read from `getFloatWaveformData` — NOT the 8-bit byte window. */
  samples: Float32Array
  /** `AudioContext.state === 'running'`. A parked context is the only failure this hatch fixes. */
  contextRunning: boolean
  /** The media clock moved since the last sample, on the same playback command. */
  advancing: boolean
}

export type GraphVerdict = {
  /**
   * - `clear` — the graph is audible: an engaged bypass must be dropped.
   * - `silent-tick` — parked-silence evidence, not yet past the duration.
   * - `bypass` — parked AND silent AND the clock was advancing for the whole duration.
   * - `idle` — nothing to conclude: silent source on a running graph, or a clock that is not
   *   advancing. Never accumulates, never fires, and never clears an engaged bypass.
   */
  action: 'clear' | 'silent-tick' | 'bypass' | 'idle'
  silentMs: number
  peak: number
}

/** The largest magnitude in the window: the float tap's answer to "is anything there?". */
export function peakDeviation(samples: Float32Array): number {
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]
    const mag = v < 0 ? -v : v
    if (mag > peak) {
      peak = mag
    }
  }
  return peak
}

/**
 * One watch instance, driven by the app's interval. The state is the counter only — every piece of
 * evidence is handed to `observe`, so the rule is testable without a graph, a DOM or a timer.
 */
export function createGraphHealthWatch(): {
  observe(observation: GraphObservation): GraphVerdict
  reset(): void
} {
  let silentMs = 0

  const verdict = (action: GraphVerdict['action'], peak: number): GraphVerdict => ({
    action,
    silentMs,
    peak,
  })

  return {
    observe({ samples, contextRunning, advancing }) {
      const peak = peakDeviation(samples)

      // Any signal at all, at any level: the graph is audible. This is also the recovery path —
      // a resumed context has to clear the bypass it made necessary.
      if (peak > 0) {
        silentMs = 0
        return verdict('clear', peak)
      }

      // Exact zeros with the clock stopped is a pause, and a pause is not a failure.
      if (!advancing) {
        silentMs = 0
        return verdict('idle', peak)
      }

      // Exact zeros on a RUNNING context: a silent source (a gap, a muted element, a stream that
      // decoded nothing). The bypass changes nothing audible here and costs the whole DSP, so it
      // does not fire — and the counter stays down, because this is not the failure's signature.
      if (contextRunning) {
        silentMs = 0
        return verdict('idle', peak)
      }

      silentMs += SILENT_GRAPH_SAMPLE_MS
      if (silentMs >= SILENT_GRAPH_DURATION_MS) {
        return verdict('bypass', peak)
      }
      return verdict('silent-tick', peak)
    },

    reset() {
      silentMs = 0
    },
  }
}
