/**
 * The app-level probes read the route's facts off `window` instead of inferring them from the DOM
 * (`/tmp/opencode/pw/probe-buffer-app.cjs`). `App.tsx` publishes this in its dependency-less
 * layout effect, so it is the same facts the Speed card renders from, on the same render.
 */
import type { BakedStatus } from '../lib/bakedPlayback'
import type { ProcessedFacts } from '../lib/processedRoute'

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
    /**
     * The processed-copy route (`src/lib/processedRoute.ts`): the route's own report, published from
     * the same layout effect as the card's claims, so a probe reads the wiring and not the DOM's
     * approximation of it. `elementSeconds`/`mediaSeconds` are the mapping in the act: the element's
     * clock, and the playhead every consumer of the app sees.
     *
     * `mode` says which SHAPE owns the element — `mse` (one appended timeline, no seam), `file` (the
     * grid of chunk files) or `none` — and `modeReason` / `supportReason` name the refusal that chose
     * it. `whole`/`wholeActive` keep their file-route meaning ("one file carries the song, and the
     * element is on it"); on the mesh the timeline is that one file, so both follow `complete`.
     */
    __bakedRoute?: Partial<ProcessedFacts> & {
      status?: BakedStatus | null
      /** Does the route apply to this device, this Speed and these switches? */
      needed?: boolean
      playIntent?: boolean
      command?: number
      player?: string | null
      elementRate?: number | null
      elementVolume?: number | null
      elementSeconds?: number | null
      mediaSeconds?: number | null
      /**
       * The same mapping as `mediaSeconds`, evaluated at the call: the playhead as every consumer of
       * the app sees it right now, with no React render in the way.
       */
      liveMedia?: () => number
    }
  }
}

export {}
