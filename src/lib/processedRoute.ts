/**
 * The processed copy: which shape owns the element, and the one playhead it publishes.
 *
 * **Why this file exists.** The app has two shapes of the SAME processed copy:
 *
 * - the **file** route (`src/lib/bakedPlayback.ts`) — a grid of chunk files, each a `src` write. It is
 *   what makes iOS audible at slow Speed (the graph is a pass-through, the bytes carry the DSP), and
 *   its price is the seam: measured 0.035–0.467 s of playhead lag and at most one paused sample per
 *   seam, ~11 seams per 3-minute song at 0.6×.
 * - the **mesh** route (`src/lib/meshPlayback.ts`) — WebM/Opus clusters appended to one
 *   `SourceBuffer`: ONE `src` for the whole song, one timeline, no seam, and the mapping loses its
 *   per-chunk base (`media = element × rate`).
 *
 * `src/lib/bakedControl.ts` states the rule (`planMeshRoute`); this module is the piece that *runs*
 * it: it owns both instances, picks one per song, and publishes the mapping the app's single playhead
 * reads.
 *
 * **The one thing this must protect is the playhead.** `App.tsx` defines the playhead once
 * (`readMediaTime`), and every consumer — the two time labels, the scrubber, the lyric clock, the OS
 * position state, every end check — reads it. So the mapping dispatch lives HERE, module-level,
 * reading the two routes' own module-level facts:
 *
 *   mesh live   → `element × rate` (no base)
 *   file live   → `chunk base + element × rate`
 *   neither     → the element's own number
 *
 * At most one route is ever armed, because `prepare` releases the other. A stale mapping is the
 * defect this shape exists to avoid: a file route that kept its base after the mesh took the element
 * would put every consumer's clock `chunk base` seconds into the song.
 *
 * **The fallback is a route, not an error.** When the mesh refuses a song (its decode refused, its
 * encoder failed, the engine rejected the container mid-song), the facade hands THE SAME SONG to the
 * file route: the visitor keeps the effects they asked for, at the cost of the seam, and the status
 * the cards read is the route that is now making the sound. Silently ending the processed copy there
 * is how "pitch held at 50%" becomes "no pitch control at all".
 *
 * **Settings reach the render through `pump`, in both shapes.** The file route compares its own
 * settings key on every pump and re-plans from the playhead; the mesh compares its key and rebuilds
 * its timeline (`applySettings`). The facade therefore forwards no knob values from a React effect —
 * that is the closed-over-render-value defect this file documents over and over.
 */

import {
  BakedPlayback,
  bakedElementSeconds,
  bakedMediaSeconds,
  bakedRouteShape,
  bakedSongSeconds,
  isBakedRouteLive,
  type BakedStatus,
} from './bakedPlayback.ts'
import { planMeshRoute, type ProcessedMode } from './bakedControl.ts'
import {
  MeshPlayback,
  isMeshRouteLive,
  meshElementSeconds,
  meshMediaSeconds,
  meshRouteShape,
  meshSongSeconds,
  type MeshHost,
  type MeshStatus,
} from './meshPlayback.ts'
import type { MeshSupport } from './meshEncode.ts'
import type { SoftwareDspSettings } from './softwareDsp.ts'

export type ProcessedTrack = { id: string; durationSec: number }

export type ProcessedDeps = {
  getAudio: () => HTMLAudioElement | null
  getBytes: (trackId: string) => Promise<ArrayBuffer>
  getSettings: () => SoftwareDspSettings
  getContext: () => BaseAudioContext | null
  /**
   * The App's play-intent veto, reading the facade's ACTIVE route: a chunk that finishes rendering
   * after a pause press, a newer selection, a sign-out or the terminal end must not start the song.
   */
  canPlay: () => boolean
  onAdopt?: (url: string) => void
  onStatus?: (status: BakedStatus) => void
  /** The mesh's browser APIs, injected so the route contract is testable in Node. */
  getMeshHost?: () => MeshHost
  /** The capability answer (`probeMeshSupport` / `detectMeshSupport`), fed in when it resolves. */
  meshSupport?: MeshSupport | null
}

export type ProcessedPrepareResult = { mode: ProcessedMode; reason: string | null; armed: boolean }

/** Everything a probe reads. `window.__bakedRoute` is built from this. */
export type ProcessedFacts = {
  mode: ProcessedMode
  /** Why THIS shape: the mesh's named refusal, when the shape is the file. */
  modeReason: string | null
  supported: boolean
  supportReason: string | null
  /** The mesh's per-song refusals: the card can say why THIS song has a seam. */
  refusedTracks: string[]
  live: boolean
  status: BakedStatus | null
  state: BakedStatus['state']
  trackId: string | null
  sourceSec: number
  processedSec: number
  rate: number
  rendered: number[]
  chunkIndex: number
  chunkCount: number
  /**
   * `whole`: one file/timeline carries the whole song; `wholeActive`: the element is on it. The
   * file route's two facts, kept under the same names for the probes — on the mesh the timeline IS
   * the one file, so both follow `complete`.
   */
  whole: boolean
  wholeActive: boolean
  complete: boolean
  appended: number
  encodedMs: number
  padMs: number
  shape: ReturnType<typeof meshRouteShape> | ReturnType<typeof bakedRouteShape>
}

// ---------------------------------------------------------------------------
// The mapping the app's single playhead reads. Module-level, like both routes': a value published by
// a React render is that render's snapshot, and `readMediaTime` is called from mount-only listeners.
// ---------------------------------------------------------------------------

/** The element's clock, in song seconds. */
export function processedMediaSeconds(elementSeconds: number): number {
  if (isMeshRouteLive()) return meshMediaSeconds(elementSeconds)
  if (isBakedRouteLive()) return bakedMediaSeconds(elementSeconds)
  return Number.isFinite(elementSeconds) ? Math.max(0, elementSeconds) : 0
}

/** A song position as the element understands it. */
export function processedElementSeconds(mediaSec: number): number {
  if (isMeshRouteLive()) return meshElementSeconds(mediaSec)
  if (isBakedRouteLive()) return bakedElementSeconds(mediaSec)
  return Number.isFinite(mediaSec) ? Math.max(0, mediaSec) : 0
}

/** The song's own length: what every end check, the scrubber and the OS duration compare against. */
export function processedSongSeconds(): number | null {
  return isMeshRouteLive() ? meshSongSeconds() : bakedSongSeconds()
}

/** Is the processed copy what the element is playing right now? */
export function processedRouteLive(): boolean {
  return isMeshRouteLive() || isBakedRouteLive()
}

// ---------------------------------------------------------------------------
// The facade.
// ---------------------------------------------------------------------------

/**
 * One instance per app. The App calls it from the same places it calls the file route today:
 * selection (`prepare`), the media clock (`pump`), the scrubber (`seekTo`), Play (`requestPlay`), an
 * `ended` report (`boundary`), a command change (`adoptCommand`), and every ownership boundary
 * (`release`).
 */
export class ProcessedRoute {
  private deps: ProcessedDeps
  private baked: BakedPlayback | null = null
  private mesh: MeshPlayback | null = null
  private mode: ProcessedMode = 'none'
  private modeReason: string | null = null
  private support: MeshSupport | null = null
  private refusedTracks = new Set<string>()
  private status: BakedStatus | null = null
  /** The song + command the current prepare is for: the mesh's fallback re-arms the file with them. */
  private armedTrack: ProcessedTrack | null = null
  private armedCommand: number | null = null
  /** Guards against a refusal re-entering prepare while the fallback is being armed. */
  private fallingBack = false

  constructor(deps: ProcessedDeps) {
    this.deps = deps
    this.support = deps.meshSupport ?? null
  }

  get live(): boolean { return processedRouteLive() }
  get currentMode(): ProcessedMode { return this.mode }
  get currentStatus(): BakedStatus | null { return this.status }

  /**
   * The route that owns the element. The App's `canPlay` reads its `ownedTrackId` / `ownedCommand`,
   * so the play-intent veto names whichever route is making the sound, not the one that started first.
   */
  get active(): BakedPlayback | MeshPlayback | null {
    if (this.mode === 'mse') return this.mesh
    if (this.mode === 'file') return this.baked
    return null
  }

  /** The capability answer, when the probe has resolved. Until then the file route is the shape. */
  setSupport(support: MeshSupport): void {
    this.support = support
  }

  adoptCommand(command: number): void {
    this.armedCommand = command
    this.active?.adoptCommand(command)
  }

  pump(mediaSec: number): 'advanced' | 'swapped' | 'none' {
    return this.active?.pump(mediaSec) ?? 'none'
  }

  seekTo(mediaSec: number): boolean {
    return this.active?.seekTo(mediaSec) ?? false
  }

  requestPlay(mediaSec: number): boolean {
    return this.active?.requestPlay(mediaSec) ?? false
  }

  boundary(mediaSec: number): 'advanced' | 'waiting' | 'none' {
    return this.active?.boundary(mediaSec) ?? 'none'
  }

  /**
   * Arm the processed copy for the song the player owns, in the shape this engine can run.
   *
   * Returns `armed: false` when this device needs no processed copy (the graph renders), when the
   * song's length is unknown, or when the app has no `<audio>` element yet — in every one of those
   * the stream keeps the song and nothing is released that is currently making sound.
   */
  prepare(
    track: ProcessedTrack,
    command: number,
    settings: SoftwareDspSettings,
    opts: { bakedNeeded: boolean; startAtSec?: number },
  ): ProcessedPrepareResult {
    if (!opts.bakedNeeded || !(track.durationSec > 0)) {
      // Nothing to bake: release both, so no stale plan describes the next song's playhead.
      this.release()
      return { mode: 'none', reason: null, armed: false }
    }

    const plan = planMeshRoute({
      bakedNeeded: opts.bakedNeeded,
      meshSupported: this.support?.supported === true,
      meshReason: this.support?.reason ?? null,
      meshRefusedTrack: this.refusedTracks.has(track.id),
    })
    this.mode = plan.mode
    this.modeReason = plan.reason
    this.armedTrack = track
    this.armedCommand = command

    // Exactly one route may own the element: the other is released, which clears its sources AND its
    // mapping. Leaving a released-in-name-only route armed is how two sources end up in one element.
    if (plan.mode === 'mse') this.baked?.release()
    else this.mesh?.release()

    const route = plan.mode === 'mse' ? this.getMesh() : this.getBaked()
    if (!route) {
      // The App builds this facade before the `<audio>` node exists; before that, the stream plays.
      this.mode = 'none'
      this.modeReason = 'the app has no media element to drive yet'
      return { mode: 'none', reason: this.modeReason, armed: false }
    }

    route.prepare({ id: track.id, durationSec: track.durationSec }, command, settings)
    this.publishStatus(route)
    // A selection IS a request to play, at position 0 when nothing says otherwise. Without this the
    // route renders parts nothing ever asks the element to play, and the song sits paused.
    route.requestPlay(opts.startAtSec && opts.startAtSec > 0 ? opts.startAtSec : 0)
    return { mode: plan.mode, reason: plan.reason, armed: true }
  }

  /** The file-route instance, built on the App's deps (its cache lease, play intent and decoder). */
  private getBaked(): BakedPlayback | null {
    if (this.baked) return this.baked
    if (!this.deps.getAudio()) return null
    this.baked = new BakedPlayback({
      getAudio: () => this.deps.getAudio(),
      getBytes: (trackId) => this.deps.getBytes(trackId),
      getSettings: () => this.deps.getSettings(),
      getContext: () => this.deps.getContext(),
      canPlay: () => this.deps.canPlay(),
      onAdopt: (url) => this.deps.onAdopt?.(url),
      onStatus: (status) => {
        // A file-route status is only the app's status while the file route owns the element.
        if (this.mode === 'file') this.publishStatus(this.baked, status)
      },
    })
    return this.baked
  }

  private getMesh(): MeshPlayback | null {
    if (this.mesh) return this.mesh
    if (!this.deps.getAudio()) return null
    this.mesh = new MeshPlayback({
      getAudio: () => this.deps.getAudio(),
      getBytes: (trackId) => this.deps.getBytes(trackId),
      getSettings: () => this.deps.getSettings(),
      getContext: () => this.deps.getContext(),
      canPlay: () => this.deps.canPlay(),
      onAdopt: (url) => this.deps.onAdopt?.(url),
      onStatus: (status) => this.onMeshStatus(status),
      // The config the engine said yes to. The capability gate asked twice for a reason: encoding
      // with a refused config is an encoder that never outputs.
      ...(this.support?.config ? { encoderConfig: this.support.config } : {}),
      ...(this.deps.getMeshHost ? { host: this.deps.getMeshHost() } : {}),
    })
    return this.mesh
  }

  /**
   * The mesh's refusal is a route change, not a dead end: the SAME song continues on the file route.
   *
   * The visitor asked for pitch held at slow Speed with a filter and a phaser. Ending the processed
   * copy here would hand them back the engine Safari suspends, with the effects inaudible; the file
   * route costs a seam per part and keeps every effect. The refusal is remembered per song, so the
   * next song gets the mesh again.
   */
  private onMeshStatus(status: MeshStatus): void {
    if (status.state !== 'refused') {
      if (this.mode === 'mse') this.publishStatus(this.mesh, status)
      return
    }

    const track = this.armedTrack
    const command = this.armedCommand
    if (this.mode !== 'mse' || !track || this.fallingBack) {
      if (this.mode === 'mse') this.publishStatus(this.mesh, status)
      return
    }

    this.refusedTracks.add(track.id)
    this.modeReason = status.reason ?? 'this song could not be appended to the mesh timeline'
    const settings = this.deps.getSettings()
    this.fallingBack = true
    try {
      this.mesh?.release()
      this.mode = 'file'
      const route = this.getBaked()
      if (!route) {
        this.mode = 'mse'
        this.publishStatus(this.mesh, status)
        return
      }
      route.prepare({ id: track.id, durationSec: track.durationSec }, command ?? 0, settings)
      // The refusal arrived while the song was playing (or arming for a Play press): the fallback
      // inherits the play intent, so a mid-song mesh failure does not leave the song silent.
      route.requestPlay(this.playheadForFallback())
      this.publishStatus(route)
    } finally {
      this.fallingBack = false
    }
  }

  /** Where the listener is, from the mesh's own mapping — the fallback must not restart the song. */
  private playheadForFallback(): number {
    const audio = this.deps.getAudio()
    const raw = audio && Number.isFinite(audio.currentTime) ? Math.max(0, audio.currentTime) : 0
    return isMeshRouteLive() ? meshMediaSeconds(raw) : 0
  }

  private publishStatus(route: BakedPlayback | MeshPlayback | null, given?: BakedStatus): void {
    const status = given ?? route?.status
    if (!status) return
    this.status = status
    this.deps.onStatus?.(status)
  }

  /** Hand the element back to the stream and let go of every byte both routes hold. */
  release(): void {
    this.baked?.release()
    this.mesh?.release()
    this.mode = 'none'
    this.modeReason = null
    this.status = null
    this.armedTrack = null
    this.armedCommand = null
  }

  get facts(): ProcessedFacts {
    const baked = this.mode === 'file' ? this.baked : null
    const mesh = this.mode === 'mse' ? this.mesh : null
    const status = this.status
    return {
      mode: this.mode,
      modeReason: this.modeReason,
      supported: this.support?.supported === true,
      supportReason: this.support?.reason ?? null,
      refusedTracks: [...this.refusedTracks],
      live: this.live,
      status,
      state: status?.state ?? 'off',
      trackId: status?.trackId ?? null,
      sourceSec: baked ? baked.facts.sourceSec : mesh ? mesh.facts.sourceSec : 0,
      processedSec: baked ? baked.facts.processedSec : mesh ? mesh.facts.processedSec : 0,
      rate: baked ? baked.facts.rate : mesh ? mesh.facts.rate : 1,
      rendered: baked ? [...baked.facts.rendered] : mesh ? [...mesh.facts.rendered] : [],
      chunkIndex: status?.chunkIndex ?? 0,
      chunkCount: status?.chunkCount ?? 0,
      whole: baked ? baked.facts.whole === true : mesh ? mesh.facts.complete : false,
      wholeActive: baked ? baked.facts.wholeActive === true : mesh ? mesh.facts.complete : false,
      complete: baked ? baked.facts.whole === true : mesh ? mesh.facts.complete : false,
      appended: mesh ? mesh.facts.appended : 0,
      encodedMs: mesh ? mesh.facts.encodedMs : 0,
      padMs: mesh ? mesh.facts.padMs : 0,
      shape: mesh ? meshRouteShape() : baked ? bakedRouteShape() : null,
    }
  }
}
