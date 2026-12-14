/**
 * The baked route: the app-side machinery behind "the media element plays the processed copy".
 *
 * Why (`AGENTS.md`, "The shifter's INPUT is the iOS problem"): on iPhone Safari the Web Audio graph
 * is pulled only while its `AudioContext` runs, and Safari suspends that context constantly — the
 * device probe logged 11 `suspend -> resume:ok->running -> playing` pairs in a single window. In
 * those windows the graph produces nothing, the element's own output is audible, and the OS controls
 * follow the element. That is the symptom the visitor described exactly: two copies at once, and a
 * media sheet that tracks audio nobody is hearing.
 *
 * So on iOS the effects are rendered into the bytes (`src/lib/softwareDsp.ts`) and the element plays
 * them at 1x: ONE audible source, the OS controls drive the audio you hear, and the effects survive
 * every suspension. This module owns what that costs:
 *
 * - **Chunked rendering with a fast start.** The first chunk (`BAKED_FIRST_CHUNK_SEC` of song) is
 *   rendered before playback; the rest renders ahead of the playhead.
 * - **One file when it fits.** When every chunk is rendered and the copy fits the memory cap, the
 *   route swaps to the whole processed file at the current position: gapless, seekable, and the seam
 *   budget is spent once mid-song instead of every chunk.
 * - **The playhead mapping.** While the route is live the element's clock is in PROCESSED seconds,
 *   and every consumer of the playhead needs SONG seconds: `media = processed x rate`. The mapping
 *   lives here and is consulted by `App.tsx`'s single definition of the playhead (`readMediaTime`),
 *   so the lyric clock, the scrubber, the labels, the OS position state and every end check keep
 *   working without growing a source branch.
 * - **The memory cap and the release.** Rendered chunks are Object URLs; eviction revokes only what
 *   is behind the playhead, and a selection / the terminal end / sign-out release everything.
 *
 * Rendering runs in slices (`BAKED_RENDER_SLICE_SEC` of source per step, yielding between them): on a
 * phone the render is the app's biggest single job, and a chunk rendered in one block is a frozen UI
 * for the length of that block. `SoftwareDspRenderer` is chunk-size invariant — its stretch is fed
 * fixed internal quanta, which `src/lib/softwareDsp.test.ts` pins — so slice and chunk boundaries are
 * both inaudible.
 */

import { encodeWavStereo } from './wav.ts'
import {
  planBakedSong,
  planBakedSwap,
  planChunksToRender,
  planEvictableChunks,
  planProcessedOfMedia,
  planSeekTarget,
  type BakedPlan,
} from './bakedSong.ts'
import { SoftwareDspRenderer, type SoftwareDspSettings } from './softwareDsp.ts'

/** Source seconds rendered per step. Keeps the main thread responsive on a phone. */
export const BAKED_RENDER_SLICE_SEC = 0.75

export type BakedTrack = { id: string; durationSec: number }

export type BakedStatus = {
  state: 'off' | 'arming' | 'live' | 'refused'
  trackId: string | null
  chunkIndex: number
  chunkCount: number
  wholeFile: boolean
  renderedIndices: number[]
  reason: string | null
}

export type BakedDeps = {
  /**
   * The element, asked for when the route needs it. A constructor holding the element is not
   * possible here: the app builds the route before the `<audio>` node exists (`audioRef.current`
   * is null on the first render), so a captured element would be null for the route's whole life.
   */
  getAudio: () => HTMLAudioElement | null
  /** The song's bytes, from the app's cache layer: it owns the fetch throttle and the blob gate. */
  getBytes: (trackId: string) => Promise<ArrayBuffer>
  /** The DSP to bake, read live: a knob move re-renders from the playhead on. */
  getSettings: () => SoftwareDspSettings
  /** The route needs an AudioContext to DECODE with — never to play through. */
  getContext: () => BaseAudioContext | null
  /**
   * May the route start audio *right now*? The App owns the play intent: an explicit pause, a
   * newer command, a sign-out and the terminal end all say no, and a chunk that finishes rendering
   * after one of those must not start the song by itself.
   */
  canPlay: () => boolean
  /**
   * The element's `src` now points at a chunk the route owns. The App records it, because its end
   * detection, its cache lease and every "does this report name the source we assigned" check read
   * the URL the app handed the element — a source the app never named is one it refuses to act on.
   */
  onAdopt?: (url: string) => void
  onStatus?: (status: BakedStatus) => void
}

type ChunkRecord = { index: number; url: string | null; bytes: Blob | null }

type ActiveRoute = { plan: BakedPlan; baseMedia: number; span: number; whole: boolean }

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))

/**
 * The route that is currently audible. Module-level on purpose: `readMediaTime` is a module-level
 * function that mount-only listeners call, and a value published by a render would be that render's
 * snapshot, not the live route.
 */
let activeRoute: ActiveRoute | null = null

/** The element's clock, in song seconds: the chunk's song offset + the clock x rate. */
export function bakedMediaSeconds(elementSeconds: number): number {
  const raw = Number.isFinite(elementSeconds) ? Math.max(0, elementSeconds) : 0
  if (!activeRoute) return raw
  const within = clamp(raw, 0, activeRoute.span)
  return activeRoute.baseMedia + within * activeRoute.plan.rate
}

/** The inverse: a song position as the element understands it, inside what is playing. */
export function bakedElementSeconds(mediaSec: number): number {
  if (!activeRoute || !Number.isFinite(mediaSec)) {
    return Number.isFinite(mediaSec) ? Math.max(0, mediaSec) : 0
  }
  return clamp((mediaSec - activeRoute.baseMedia) / activeRoute.plan.rate, 0, activeRoute.span)
}

export function isBakedRouteLive(): boolean {
  return activeRoute !== null
}

/**
 * The song's own length in seconds while the route is live — the plan's, which comes from
 * Jellyfin's `RunTimeTicks`.
 *
 * The element's `duration` is NOT the song's length on this route: a 6 s chunk of a 0.6x render is
 * a 10 s file. Anything comparing positions against the song (`getAuthoritativeDuration`, every
 * end check, the scrubber, the OS position state) reads this instead of the element.
 */
export function bakedSongSeconds(): number | null {
  return activeRoute ? activeRoute.plan.sourceSec : null
}

/** The route's own shape, for the app's diagnostics (`window.__bakedRoute`). */
export function bakedRouteShape(): { whole: boolean; baseMedia: number; span: number; rate: number } | null {
  if (!activeRoute) return null
  return { whole: activeRoute.whole, baseMedia: activeRoute.baseMedia, span: activeRoute.span, rate: activeRoute.plan.rate }
}

function settingsKeyOf(s: SoftwareDspSettings): string {
  return [
    s.rate,
    s.filter.enabled,
    s.filter.mode,
    s.filter.cutoffHz,
    s.filter.lowHz,
    s.filter.highHz,
    s.filter.q,
    s.filter.resonate,
    s.filter.blend,
    s.filter.clipGuard,
    s.phaser.enabled,
    s.phaser.minFreq,
    s.phaser.maxFreq,
    s.phaser.rate,
    s.phaser.depth,
    s.phaser.feedback,
  ].join('/')
}

function mergeChannels(partsL: Float32Array[], partsR: Float32Array[], frames: number): Float32Array {
  const out = new Float32Array(frames * 2)
  let at = 0
  for (let p = 0; p < partsL.length; p++) {
    const l = partsL[p]
    const r = partsR[p]
    for (let i = 0; i < l.length; i++) {
      out[at++] = l[i]
      out[at++] = r[i]
    }
  }
  return out
}

/**
 * The route for one song. The app keeps one instance: `prepare` when the player owns a song,
 * `pump` from the media clock, `release` at selection / terminal end / sign-out.
 */
export class BakedPlayback {
  private deps: BakedDeps
  private plan: BakedPlan | null = null
  private trackId: string | null = null
  private command: number | null = null
  private chunkIndex = 0
  private chunks: ChunkRecord[] = []
  private whole: { url: string } | null = null
  private wholeActive = false
  private settingsKey: string | null = null
  private state: BakedStatus['state'] = 'off'
  private refused: string | null = null
  /** The renders in flight, keyed by chunk index: a pump must not stack up decodes of one chunk. */
  private running = new Set<number>()
  private buildingWhole = false
  /**
   * The play the route owes, in song seconds: a request whose chunk has not rendered yet, or a
   * chunk boundary the render has to hand over. Discharged the moment the chunk carrying it exists,
   * and dropped by `release`.
   */
  private owedPlay: number | null = null
  /**
   * A seek the route owes, in song seconds. A song position the visitor asked for may point at a
   * chunk that has not been rendered yet; the seek is discharged by the render that lands it, and
   * it NEVER starts audio — a seek onto a paused player stays paused.
   */
  private owedSeek: number | null = null
  /** Was the element PLAYING when that seek was asked for? The discharge owes it a restart. */
  private owedSeekPlays = false

  constructor(deps: BakedDeps) {
    this.deps = deps
  }

  get status(): BakedStatus {
    return {
      state: this.state,
      trackId: this.trackId,
      chunkIndex: this.chunkIndex,
      chunkCount: this.chunks.length,
      wholeFile: this.plan?.wholeFile === true,
      renderedIndices: this.renderedIndices,
      reason: this.refused,
    }
  }

  get renderedIndices(): number[] {
    return this.chunks.filter((c) => c.bytes).map((c) => c.index)
  }

  get live(): boolean {
    return isBakedRouteLive() && this.state === 'live'
  }

  /** The song the route owns, for the App's "may this start audio?" gate. */
  get ownedTrackId(): string | null {
    return this.trackId
  }

  /** The play-command generation the route was armed under. */
  get ownedCommand(): number | null {
    return this.command
  }

  /**
   * Re-stamp the route's command.
   *
   * `startPlayback` bumps the app's play-command generation for a Play press, and the route's
   * play gate compares the command it was armed under against the live one. A route that keeps
   * yesterday's command can never start audio again: its gate is shut for the rest of the song.
   */
  adoptCommand(command: number): void {
    this.command = command
  }

  get mediaSeconds(): number {
    const audio = this.deps.getAudio()
    return bakedMediaSeconds(audio ? audio.currentTime : 0)
  }

  /** The element the route drives, when it exists. */
  private element(): HTMLAudioElement | null {
    return this.deps.getAudio()
  }

  /** The song seconds the currently-playing chunk ends at (the chunk's own boundary check). */
  get currentChunkEndMedia(): number {
    const plan = this.plan
    if (!plan) return 0
    if (this.wholeActive) return plan.sourceSec
    const chunk = plan.chunks[this.chunkIndex]
    return chunk ? chunk.sourceEnd : plan.sourceSec
  }

  private publish(): void {
    this.deps.onStatus?.(this.status)
  }

  private isCurrent(trackId: string, command: number): boolean {
    return this.trackId === trackId && this.command === command && this.plan !== null
  }

  /**
   * Arm the route for the song the player owns.
   *
   * `command` is the app's play-command generation: every async step re-checks it (together with
   * the track id), so a chunk that finishes rendering after the visitor picked a new song cannot
   * steal the element.
   */
  prepare(track: BakedTrack, command: number, settings: SoftwareDspSettings): void {
    if (this.trackId !== track.id) this.release()
    if (!(track.durationSec > 0)) return

    const plan = planBakedSong({ sourceSec: track.durationSec, rate: settings.rate })
    if (plan.chunks.length === 0) return

    // Re-arming the SAME song (a reconnect, a Play press) keeps the chunks that are already
    // rendered — dropping them here would leak their Object URLs and pay for the render twice.
    const samePlan = this.plan !== null &&
      Math.abs(this.plan.sourceSec - plan.sourceSec) < 1e-9 &&
      Math.abs(this.plan.rate - plan.rate) < 1e-9 &&
      this.chunks.length === plan.chunks.length

    this.trackId = track.id
    this.command = command
    this.plan = plan
    if (!samePlan) {
      this.chunks = plan.chunks.map((c) => ({ index: c.index, url: null, bytes: null }))
    }
    this.settingsKey = settingsKeyOf(settings)
    this.chunkIndex = 0
    this.refused = null
    this.state = 'arming'
    if (!samePlan) {
      this.wholeActive = false
      this.chunkIndex = 0
    }
    this.publish()
    void this.renderChunk(track.id, command, samePlan ? this.chunkIndex : 0, settings)
  }

  /**
   * Re-render after a DSP change.
   *
   * A filter/Q/blend/phaser move does NOT change the mapping, so the chunks already heard stay as
   * they are and everything from the playhead's chunk onward is rebuilt — the change lands at the
   * next chunk boundary, which is the seam budget the design accepts. A Speed move changes the
   * processed length of everything, so the whole plan is rebuilt and the playhead is re-anchored.
   */
  private updateSettings(settings: SoftwareDspSettings, playhead: number): void {
    const plan = this.plan
    const trackId = this.trackId
    const command = this.command
    if (!plan || !trackId) {
      this.settingsKey = settingsKeyOf(settings)
      return
    }

    const rateChanged = Math.abs(settings.rate - plan.rate) >= 0.001
    this.settingsKey = settingsKeyOf(settings)

    if (rateChanged) {
      this.dropAllUrls()
      const next = planBakedSong({ sourceSec: plan.sourceSec, rate: settings.rate })
      this.plan = next
      this.chunks = next.chunks.map((c) => ({ index: c.index, url: null, bytes: null }))
      const target = planSeekTarget(next, playhead)
      this.chunkIndex = target ? target.chunkIndex : 0
      this.wholeActive = false
      this.state = 'arming'
      this.publish()
      void this.renderChunk(trackId, command ?? 0, this.chunkIndex, settings)
      return
    }

    // Drop what has not been heard yet; the playhead's chunk keeps playing under the old numbers
    // until its end, then the new ones take over.
    for (const record of this.chunks) {
      if (record.index > this.chunkIndex) {
        const active = this.chunks[this.chunkIndex]
        if (record !== active) this.revoke(record)
      }
    }
    this.publish()
  }

  /**
   * Render one chunk in slices. The song's bytes are fetched through the app's cache layer and
   * decoded with an AudioContext used as a decoder only — nothing plays through it.
   */
  private async renderChunk(
    trackId: string,
    command: number,
    chunkIndex: number,
    settings: SoftwareDspSettings,
  ): Promise<void> {
    const plan = this.plan
    const record = this.chunks[chunkIndex]
    if (!plan || !record || record.bytes || this.running.has(chunkIndex)) return

    this.running.add(chunkIndex)
    try {
      const bytes = await this.deps.getBytes(trackId)
      if (!this.isCurrent(trackId, command)) return

      const context = this.deps.getContext()
      if (!context) throw new Error('the app has no AudioContext to decode the song with')
      const decoded = await context.decodeAudioData(bytes.slice(0))
      if (!this.isCurrent(trackId, command)) return

      const sampleRate = decoded.sampleRate
      const sourceRate = sampleRate
      const chunk = plan.chunks[chunkIndex]
      const startSample = Math.floor(chunk.sourceStart * sourceRate)
      const endSample = Math.min(Math.round(plan.sourceSec * sourceRate), Math.floor(chunk.sourceEnd * sourceRate))
      const slice = Math.max(1, Math.round(BAKED_RENDER_SLICE_SEC * sourceRate))
      const channelCount = Math.max(1, decoded.numberOfChannels)

      const renderer = new SoftwareDspRenderer({ ...settings, sampleRate, volume: 1 })
      const partsL: Float32Array[] = []
      const partsR: Float32Array[] = []
      let frames = 0

      for (let at = startSample; at < endSample; at += slice) {
        const to = Math.min(endSample, at + slice)
        const out = renderer.push(
          decoded.getChannelData(0).subarray(at, to),
          channelCount > 1 ? decoded.getChannelData(1).subarray(at, to) : null,
        )
        if (out.left.length) {
          partsL.push(out.left)
          partsR.push(out.right.length === out.left.length ? out.right : out.left)
          frames += out.left.length
        }
        await this.yieldToUi()
        if (!this.isCurrent(trackId, command)) return
      }

      const tail = renderer.flush()
      if (tail.left.length) {
        partsL.push(tail.left)
        partsR.push(tail.right.length === tail.left.length ? tail.right : tail.left)
        frames += tail.left.length
      }

      const blob = new Blob([encodeWavStereo(mergeChannels(partsL, partsR, frames), sampleRate)], {
        type: 'audio/wav',
      })
      if (!this.isCurrent(trackId, command)) return

      record.bytes = blob
      record.url = URL.createObjectURL(blob)
      if (this.state === 'arming') {
        this.state = 'live'
      }
      this.publish()
      // The fast start and a chunk boundary look the same from here: somebody asked for audio at a
      // position that had no bytes yet. This is the moment it has them.
      this.dischargeOwedPlay()
      this.dischargeOwedSeek()
    } catch (error) {
      if (this.isCurrent(trackId, command)) {
        this.refused = error instanceof Error ? error.message : 'the processed copy could not be rendered'
        this.state = 'refused'
        this.publish()
        console.warn('The processed copy could not be prepared for this song.', error)
      }
    } finally {
      this.running.delete(chunkIndex)
    }
  }

  private yieldToUi(): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, 0))
  }

  /**
   * Adopt the chunk (or the whole file) that carries `mediaSec`: point the element at it and return
   * the element-seconds to start at. Null when nothing is rendered for that position yet — the
   * caller keeps what is playing and lets `pump` render the target.
   */
  adopt(mediaSec: number): { url: string; startAt: number } | null {
    const plan = this.plan
    if (!plan) return null
    const target = planSeekTarget(plan, mediaSec)
    if (!target) return null

    if (this.whole && this.allRendered()) {
      this.wholeActive = true
      activeRoute = { plan, baseMedia: 0, span: plan.processedSec, whole: true }
      this.chunkIndex = target.chunkIndex
      this.deps.onAdopt?.(this.whole.url)
      return { url: this.whole.url, startAt: clamp(planProcessedOfMedia(plan, mediaSec), 0, plan.processedSec) }
    }

    const record = this.chunks[target.chunkIndex]
    if (!record?.url) return null

    this.wholeActive = false
    this.chunkIndex = target.chunkIndex
    activeRoute = {
      plan,
      baseMedia: plan.chunks[target.chunkIndex].sourceStart,
      span: plan.chunks[target.chunkIndex].processedEnd - plan.chunks[target.chunkIndex].processedStart,
      whole: false,
    }
    this.deps.onAdopt?.(record.url)
    return { url: record.url, startAt: target.processedInChunk }
  }

  /** Point the element at the position. False when the render has not reached it yet. */
  playAt(mediaSec: number): boolean {
    const audio = this.element()
    const adopted = this.adopt(mediaSec)
    if (!audio || !adopted) return false
    // **A `src` write PAUSES the element.** Every adoption on this route is one: the chunk seam, a
    // scrub onto a chunk that is not loaded, the whole-file swap. The media clock is the only thing
    // that calls `pump`, and the seek path never calls `play()`, so an adoption that silences a
    // playing element stops the clock, stops the pump, and leaves the song silent with the transport
    // showing "playing" — measured three times by the app probes (the seam, the swap, the scrub).
    // So: read the play state BEFORE the write, and give a playing element its play back. A paused
    // player stays paused, and `startElement` obeys the App's play-intent gate in either case.
    const wasPlaying = !audio.paused
    if (audio.src !== adopted.url) audio.src = adopted.url
    audio.playbackRate = 1
    try {
      audio.currentTime = adopted.startAt
    } catch {
      // A src that has not settled rejects the position; the next pump re-adopts.
    }
    if (this.state === 'arming') this.state = 'live'
    if (wasPlaying) this.startElement()
    this.publish()
    return true
  }

  /**
   * Move the playhead to a song position, without starting audio.
   *
   * A chunk is a file, so a song position is a (chunk, offset) pair: writing `currentTime` on the
   * chunk that happens to be loaded is how a scrub onto a not-yet-rendered part lands on the end of
   * the file that is loaded. The route owns the grid, so the position write goes through it.
   *
   * True when the route owns the target — adopted now, or recorded and discharged by the render that
   * lands it. False when there is no plan, in which case the caller writes the raw position.
   */
  seekTo(mediaSec: number): boolean {
    const plan = this.plan
    if (!plan) return false

    const target = planSeekTarget(plan, mediaSec)
    if (!target) return false

    const wasPlaying = !this.element()?.paused

    if (this.playAt(mediaSec)) {
      this.owedSeek = null
      this.owedSeekPlays = false
      return true
    }

    // The bytes for that song second do not exist yet. The obligation is recorded — and so is the
    // state the visitor was in: a scrub FROM a playing player must end playing, and the adoption
    // that lands the chunk happens on an element the `src` write has already paused.
    this.owedSeek = mediaSec
    this.owedSeekPlays = wasPlaying === true
    void this.renderChunk(this.trackId ?? '', this.command ?? 0, target.chunkIndex, this.deps.getSettings())
    return true
  }

  /**
   * Ask for audio at a song position. True when the route put the element there and started it;
   * false when the render has not reached that position yet, in which case the obligation is
   * recorded and discharged by the render that lands it — the visitor's Play press is never
   * swallowed by a chunk that is still being built.
   */
  requestPlay(mediaSec: number): boolean {
    if (!this.plan) return false
    const target = planSeekTarget(this.plan, mediaSec)
    if (!target) return false
    if (this.playAt(mediaSec)) {
      this.owedPlay = null
      this.startElement()
      return true
    }
    this.owedPlay = mediaSec
    void this.renderChunk(this.trackId ?? '', this.command ?? 0, target.chunkIndex, this.deps.getSettings())
    return false
  }

  /**
   * A chunk boundary the element reported as `ended`.
   *
   * A chunk is a file of its own, so the element fires `ended` at the end of every chunk. That is
   * not the end of the song, and the App must not spend its reconnect budget on it: `advanced`
   * means the route has the next chunk playing, `waiting` means the render is running to catch up,
   * and `none` means this really is the end of the playback (the whole file, or a position outside
   * the song).
   */
  boundary(mediaSec: number): 'advanced' | 'waiting' | 'none' {
    const plan = this.plan
    if (!plan || this.chunks.length === 0) return 'none'
    if (this.wholeActive) return 'none'

    const target = planSeekTarget(plan, mediaSec)
    if (!target) return 'none'

    if (this.playAt(mediaSec)) {
      this.owedPlay = null
      this.startElement()
      return 'advanced'
    }

    this.owedPlay = mediaSec
    void this.renderChunk(this.trackId ?? '', this.command ?? 0, target.chunkIndex, this.deps.getSettings())
    return 'waiting'
  }

  /** Start the element the route is holding. The rejection is observed immediately. */
  private startElement(): void {
    const audio = this.element()
    if (!audio || !this.deps.canPlay()) return
    audio.play().catch(() => {
      // An autoplay rejection here is the App's to report: the play intent, the unlock hint and
      // the command guard all live there. The route's job ends at "the bytes are in the element".
    })
  }

  private dischargeOwedPlay(): void {
    const owed = this.owedPlay
    if (owed === null) return
    if (this.playAt(owed)) {
      this.owedPlay = null
      this.owedSeek = null
      this.startElement()
    }
  }

  /** A discharged seek positions the element and leaves the play intent exactly as it was. */
  private dischargeOwedSeek(): void {
    const owed = this.owedSeek
    if (owed === null) return
    const mustPlay = this.owedSeekPlays
    if (this.playAt(owed)) {
      this.owedSeek = null
      this.owedSeekPlays = false
      if (mustPlay) this.startElement()
    }
  }

  /** The element's own length, in song seconds — what the OS and the end checks compare against. */
  get songSeconds(): number {
    return this.plan?.sourceSec ?? 0
  }

  /**
   * The periodic job, driven by `timeupdate` (and the 1 s poll): follow the chunk boundary, render
   * ahead of the playhead, swap to the whole file when the render is done, evict what is behind.
   *
   * `advanced` means a chunk boundary was crossed, which the App must NOT read as the end of the
   * song. `swapped` is the same statement about the whole-file swap.
   */
  pump(mediaSec: number): 'advanced' | 'swapped' | 'none' {
    const plan = this.plan
    if (!plan || this.state === 'refused' || this.chunks.length === 0) return 'none'

    const settings = this.deps.getSettings()
    if (settingsKeyOf(settings) !== this.settingsKey) {
      this.updateSettings(settings, mediaSec)
      return 'none'
    }

    // 1. A finished chunk must be followed at once: the visitor's next sound depends on this, not
    //    on the lookahead. The whole file has no boundaries, so it skips this rule.
    if (!this.wholeActive) {
      const target = planSeekTarget(plan, mediaSec)
      if (target && target.chunkIndex !== this.chunkIndex) {
        // Adopting a chunk is only half of following the playhead. A `src` change PAUSES the
        // element, and on this route the media clock is the only thing that calls `pump` — so an
        // adoption that does not restart the element stops the clock, stops `timeupdate`, stops the
        // pump, and the song sits silent at the seam with the UI showing it playing.
        if (this.playAt(mediaSec)) {
          this.startElement()
          return 'advanced'
        }
      }
    }

    // 2. Render ahead: the playhead's chunk first, then the lookahead window, bounded by the cap.
    const queue = planChunksToRender(plan, this.renderedIndices, mediaSec)
    if (queue.length > 0) {
      void this.renderChunk(this.trackId!, this.command ?? 0, queue[0], settings)
      return 'none'
    }

    // 3. The whole-file swap: gapless playback, once the seam budget has been paid.
    const swap = planBakedSwap(plan, this.renderedIndices, mediaSec)
    if (swap.kind === 'whole-file') {
      if (this.wholeActive) return 'none'
      if (!this.whole && !this.buildingWhole) {
        this.buildingWhole = true
        void this.buildWholeFile(settings)
        return 'none'
      }
      if (this.whole) {
        const audio = this.element()
        if (audio && audio.src !== this.whole.url) {
          // Read the play state BEFORE the `src` write: assigning a source pauses the element, so
          // measuring it afterwards says "paused" on a song that was playing a moment ago.
          const wasPlaying = !audio.paused
          audio.src = this.whole.url
          this.wholeActive = true
          activeRoute = { plan, baseMedia: 0, span: plan.processedSec, whole: true }
          this.deps.onAdopt?.(this.whole.url)
          audio.playbackRate = 1
          try {
            audio.currentTime = swap.processedInFile
          } catch {
            // Not settled yet: the next pump retries.
          }
          // Same rule as a chunk seam: the file swap pauses the element, and the swap is only a
          // win if the listener hears the seam disappear. A visitor-paused player stays paused
          // (`canPlay` is the app's play-intent gate, not this route's opinion).
          if (wasPlaying) this.startElement()
          return 'swapped'
        }
        this.wholeActive = true
        activeRoute = { plan, baseMedia: 0, span: plan.processedSec, whole: true }
      }
      return 'none'
    }

    // 4. Memory: only what is behind the playhead may go.
    for (const index of planEvictableChunks(plan, this.renderedIndices, mediaSec)) {
      const record = this.chunks[index]
      if (record && index !== this.chunkIndex) this.revoke(record)
    }
    return 'none'
  }

  /** The move to one seekable file: render the whole song (in slices) and hand over the URL. */
  private async buildWholeFile(settings: SoftwareDspSettings): Promise<void> {
    const plan = this.plan
    const trackId = this.trackId
    const command = this.command ?? 0
    if (!plan || !trackId) return

    try {
      const bytes = await this.deps.getBytes(trackId)
      if (!this.isCurrent(trackId, command)) return

      const context = this.deps.getContext()
      if (!context) return
      const decoded = await context.decodeAudioData(bytes.slice(0))
      if (!this.isCurrent(trackId, command)) return

      const sampleRate = decoded.sampleRate
      const left = decoded.getChannelData(0)
      const right = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null
      const slice = Math.max(1, Math.round(BAKED_RENDER_SLICE_SEC * sampleRate))
      const renderer = new SoftwareDspRenderer({ ...settings, sampleRate, volume: 1 })
      const partsL: Float32Array[] = []
      const partsR: Float32Array[] = []
      let frames = 0

      for (let at = 0; at < left.length; at += slice) {
        const to = Math.min(left.length, at + slice)
        const out = renderer.push(left.subarray(at, to), right ? right.subarray(at, to) : null)
        if (out.left.length) {
          partsL.push(out.left)
          partsR.push(out.right.length === out.left.length ? out.right : out.left)
          frames += out.left.length
        }
        await this.yieldToUi()
        if (!this.isCurrent(trackId, command)) return
      }

      const tail = renderer.flush()
      if (tail.left.length) {
        partsL.push(tail.left)
        partsR.push(tail.right.length === tail.left.length ? tail.right : tail.left)
        frames += tail.left.length
      }

      const blob = new Blob([encodeWavStereo(mergeChannels(partsL, partsR, frames), sampleRate)], {
        type: 'audio/wav',
      })
      if (!this.isCurrent(trackId, command)) return
      this.whole = { url: URL.createObjectURL(blob) }
      this.publish()
    } catch (error) {
      console.warn('The whole processed copy could not be built; the song stays on chunks.', error)
    } finally {
      this.buildingWhole = false
    }
  }

  private allRendered(): boolean {
    return this.chunks.length > 0 && this.chunks.every((c) => c.bytes)
  }

  private revoke(record: ChunkRecord): void {
    if (record.url) URL.revokeObjectURL(record.url)
    record.url = null
    record.bytes = null
  }

  private dropAllUrls(): void {
    for (const record of this.chunks) this.revoke(record)
    if (this.whole) URL.revokeObjectURL(this.whole.url)
    this.whole = null
    this.wholeActive = false
  }

  /** The route's live facts, for the app's diagnostics surface (`window.__bakedRoute`). */
  get facts(): {
    live: boolean
    state: BakedStatus['state']
    trackId: string | null
    chunkIndex: number
    chunkCount: number
    rendered: number[]
    whole: boolean
    wholeActive: boolean
    processedSec: number
    sourceSec: number
    rate: number
    shape: ReturnType<typeof bakedRouteShape>
  } {
    return {
      live: this.live,
      state: this.state,
      trackId: this.trackId,
      chunkIndex: this.chunkIndex,
      chunkCount: this.chunks.length,
      rendered: this.renderedIndices,
      whole: Boolean(this.whole),
      wholeActive: this.wholeActive,
      processedSec: this.plan?.processedSec ?? 0,
      sourceSec: this.plan?.sourceSec ?? 0,
      rate: this.plan?.rate ?? 1,
      shape: bakedRouteShape(),
    }
  }

  /** Give the element back to the stream and let go of every byte the route holds. */
  release(): void {
    this.dropAllUrls()
    this.plan = null
    this.chunks = []
    this.trackId = null
    this.command = null
    this.chunkIndex = 0
    this.settingsKey = null
    this.refused = null
    this.state = 'off'
    this.running.clear()
    this.buildingWhole = false
    this.owedPlay = null
    this.owedSeek = null
    this.owedSeekPlays = false
    activeRoute = null
    this.publish()
  }
}
