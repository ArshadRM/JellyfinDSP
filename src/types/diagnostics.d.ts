/**
 * The app-level probes read the route's facts off `window` instead of inferring them from the DOM
 * (`/tmp/opencode/pw/probe-buffer-app.cjs`). `App.tsx` publishes this in its dependency-less
 * layout effect, so it is the same facts the Speed card renders from, on the same render.
 */
declare global {
  interface Window {
    __bufferRoute?: {
      /** The decoded source is in the graph and playing. */
      live: boolean
      /** The plan wants the decoded source for this song, rate and engine. */
      active: boolean
      /** The route applies and a copy can be fetched. */
      eligible: boolean
      /** This engine at this rate needs the route — the card speaks up on this, not on `eligible`. */
      needsRoute: boolean
      why: string
      /** The song the decoded copy belongs to. */
      trackId: string | null
      hasSource: boolean
      hasBuffer: boolean
      readyId: string | null
      refusedId: string | null
      player: string | null
      selected: string | null
      command: number
      playIntent: boolean
      rate: number | null
      prepared: { trackId: string | null; running: boolean }
    }
  }
}

export {}
