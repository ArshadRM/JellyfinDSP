# JellyfinDSP — Agent Guide

## What this is

A browser-based music player that connects to a Jellyfin server, streams audio with real-time DSP effects (speed, low-pass filter, phaser), and renders live visualizations (waveform + ASCII Milkdrop). Built as a single-page React app served via nginx in Docker.

## Tech stack

- **React 19** + **TypeScript** (strict) + **Vite 8**
- **framer-motion** for UI animations (expand/collapse panels, track card hovers)
- **butterchurn** + **butterchurn-presets** for WebGL Milkdrop visualizations — loaded at runtime from CDN `<script>` tags in `index.html` (see Gotchas); the npm packages are installed only for their TypeScript types
- No state management library — all state lives in `App.tsx` via `useState`/`useRef`. `zustand` is installed but unused.
- Deployed via **Docker** (node:22-alpine + nginx)

## Project structure

```
src/
  main.tsx                  Entry point, renders <App />
  App.tsx                   ~3500 lines, contains ALL app state, all UI, all effects
  index.css                 All styles (~1500 lines), CSS custom properties, responsive breakpoints
  App.css                   Unused (empty or minimal)

  lib/
    audioEngine.ts          Web Audio API graph: source → master gain → phaser → analyser → destination, with the
                            mono sum → low-pass → dry/wet mix path feeding the master gain in parallel
                            Uses AudioWorklet for the phaser (inline code string, no external files)
                            Exposes getWaveformData/getFrequencyData/getAnalyserNode/getAudioContext/ensureContext for the visualizer
    jellyfin.ts             Jellyfin API client: auth (password, Quick Connect, guest), library fetch, stream/image URL builders
    lyrics.ts               Jellyfin lyrics fetch + LRC parsing (all 4 payload shapes) + per-character reveal timings — no DOM
    lyricSplat.ts           The lyric-splat layout math: which grid cells carry a lyric character, at what density, in what
                            order. Pure and DOM-free so density/order/determinism are testable in Node
    visualizer.ts           Visualizer class managing the waveform canvas, ASCII Milkdrop rendering, and the lyric splat

  components/
    Knob.tsx                Virtual rotary knob (pointer/touch drag, SVG ring indicator)
    RangeSlider.tsx         Dual-thumb range slider for min/max values (phaser freq range)
    Transport.tsx           Play/pause/skip/seek buttons
    FullscreenButton.tsx    Toggle fullscreen icon button
    LyricsCard.tsx          Left-panel control card for the lyrics mode (density, sweep order, On/Off, live line + progress)

  types/
    butterchurn.d.ts        Type declarations for butterchurn/butterchurn-presets (UMD packages lack ESM types)

public/
  manifest.webmanifest      PWA manifest (standalone, theme/background colours, 192/512 + maskable icons)
  sw.js                     App-shell service worker: offline launch + CDN butterchurn caching. Never touches media.
  icons/                    icon-192/512.png, icon-maskable-192/512.png, apple-touch-icon (180/167/152), artwork-512

scripts/
  gen-icons.py              Regenerates public/icons/*.png from scratch (needs Pillow): `python3 scripts/gen-icons.py`
```

## Key architectural decisions

### AudioEngine (`lib/audioEngine.ts`)

The engine builds a Web Audio graph: `HTMLAudioElement → MediaElementSource → MasterGainNode → [Phaser AudioWorkletNode] → AnalyserNode → destination`, with the filtered path feeding the master gain in parallel: `MediaElementSource → ChannelSplitter → MonoSum (Gain) → LowPass IIRFilterNode → ChannelMerger → LowPassMix Gain → MasterGainNode`.

- The phaser is implemented as an inline AudioWorklet processor (string blob, no external file).
- The low-pass node is rebuilt whenever cutoff or Q change; toggling the filter (and the clip guard) only ramps the `LowPassMix` gain — 0.82 with the clip guard on, 1 without it, 0 when the filter is off.
- `setupForElement(audio, options)` wires the graph for a given `<audio>` element. For transcoded audio on iOS it deliberately skips every filter and wires `source → analyser → destination`, reusing the existing `MediaElementAudioSourceNode` rather than calling `createMediaElementSource` again — that call is only legal once per element per context for the life of the page.
- `ensureContext()` creates the `AudioContext` without a media element so the visualizers can render before the first track is selected; `setupForElement()` reuses it.
- `attachStateWatch()` is installed from both `setupForElement()` paths as well as from `ensureContext()`, so the resume watch exists in waveform mode too (`ensureContext()` is only reached through the milkdrop visualizer). `setResumeIntent()` plus `context.onstatechange` then re-resume an AudioContext a mobile browser suspended while the page was backgrounded, and `resume()` catches a blocked-autoplay rejection so it cannot escape as an unhandled rejection. The intent comes from `App.tsx`'s `playIntentRef` (set by the play paths, cleared by an explicit pause/logout/terminal end) and NOT from `isPlaying`: the element fires `pause` for OS interruptions too, and an intent that followed that would leave the context suspended after the call/Siri/alarm ends — the song continues, silently. `needsResume()` accepts both `suspended` and WebKit's `interrupted`; `closed` is terminal.
- Speed and pitch are **not** Web Audio nodes: `App.tsx` sets `audio.playbackRate = speedPercent / 100` and `applyPreservePitch(audio, !adjustPitch)` — "Adjust Pitch" checked means the pitch is allowed to follow that rate, unchecked holds it steady.
- Exposes `getAnalyserNode()`, `getAudioContext()`, `getWaveformData()` and `getFrequencyData()` — these are consumed by the Visualizer.

### Visualizer (`lib/visualizer.ts`)

A single `Visualizer` class manages both waveform and milkdrop rendering via one `requestAnimationFrame` loop.

- **Waveform mode**: draws to a 2D `<canvas>` (line, bars, or mirror style).
- **Milkdrop mode** (the default): butterchurn renders to an offscreen canvas at **half viewport resolution**, then a custom WebGL shader converts to ASCII characters (or raw pixels) with palette coloring. Uses a font texture atlas and cell-based downsampling. `Visualizer.mode` starts as `'milkdrop'`, matching `App.tsx`'s `vizMode` default, so the ASCII background is live before the user touches anything.
- Butterchurn is not bundled: `ensureMilkdropReady()` reads the `window.butterchurn` / `window.butterchurnPresets` globals that `index.html` loads from unpkg, and initializes on the first milkdrop frame. It only needs `engine.ensureContext()`, so it runs before any track is selected. A failed init backs off (`butterchurnInitFailures` / `butterchurnNextInitAt`, exponential up to 30s) because the render loop asks for initialization every frame; both counters reset in `dispose()`.
- **Audio feeding**: does NOT use butterchurn's `connectAudio()` (which creates 5 extra Web Audio nodes and causes main-thread↔audio-thread sync contention). Instead, we read from the AudioEngine's single analyser via `getWaveformData()` and pass the data to `butterchurn.render({ audioLevels })` manually each frame.
- The offscreen canvas renders at half resolution (`innerWidth/2 × innerHeight/2`). The scene texture is uploaded via `texImage2D` (not `texSubImage2D`) so it resizes to match the smaller source, and the shader's UV coordinates stretch it to fill the viewport.
- WebGL uniform locations are cached in a `Map` (cleared on program rebuild). Palette texture data is cached per theme ID.
- Auto-cycles presets every 60s. Auto-blacklists presets that run below 15 FPS for 3+ seconds.
- `App.tsx` also calls `triggerRandomPreset()` when a selection changes song, so the background moves with the music. It compares against `lastPlayedTrackIdRef`, not `playerTrackRef.current`, because `finishPlayback()` nulls the latter — and it does not fire on a stream-reconnect of the same song.
- The render loop skips work when `document.hidden` is true.

### Song-name title card and preset queue (`lib/visualizer.ts`)

The song name is written **into the ASCII grid**, not pasted over it (this is radio.braquage.fun's
mechanism, which the app's visualization is modelled on):

- `layoutTitleMask()` draws the words into a canvas of **one pixel per grid cell** — red channel = fill,
  blue = a one-cell drop shadow — with shrink-to-fit, ellipsis, a one-cell stroke, and
  `setTransform(1, 0, 0, -1, 0, rows)`. The flip is not optional: the shader samples the mask at
  `floor(px / uTitleCell)` where `px.y = 0` is the bottom of the screen, and `texImage2D` uploads the
  canvas top row into `v = 0`, so canvas row 0 lands at the screen BOTTOM. Draw the text upright and it
  renders upside down. With the flip, a baseline measured from the canvas top is a height measured from
  the bottom of the screen, the title line stays above the subtitle (`subBaseline = mainBaseline +
  mainSize * 0.95`), and the shadow's `+1` offset lands down-and-right. Verified headless by reading the
  framebuffer back and correlating the per-cell ink against the mask grid: identity mapping scores 0.99,
  each axis reversed collapses to ~0.
- The shader's `uTitle` pass gives every covered cell a fixed `hash12` rank: it joins the reveal when its
  rank is reached, scrambles through random charset glyphs for `TITLE_SETTLE`, then locks onto the title
  glyph, while the rest of the scene dims by `0.5 * uTitleDim`. The words get their own grid
  (`uTitleCell = baseCell`), so they stay put while the scene's cells ramp.
- Timings come from the rAF timestamp in `titleFrame(t)` — never a timer: a backgrounded tab clamps
  timers, and a card driven by `setInterval` freezes mid-reveal. `handleVisibility` hands hidden time back
  to the card so it does not surface half-revealed after the tab returns.
- `App.tsx` calls `setTrackTitle()` on every selection with a key of `track.Id` + the playback command
  (`lastTitleKeyRef` lets a stream reconnect reuse the key it already had). The visualizer ignores a
  repeat of the same key, so the card re-runs when the visitor deliberately clicks the song again —
  including "flip the Title Card switch on, then replay what is already playing", which a plain
  track-ID dedupe swallowed forever — and does not replay over a reconnect of the same song. A title
  set before GL exists is remembered via `titlePending` and laid out by `initWebGL()`. Waveform mode
  has no glyph grid, so `drawTitleIn2d()` draws the same in/hold/out envelope as real text.
- Atlas arithmetic is the thing to get right: the scene maps luminance to glyph indices
  `0..uChars-1` and the title uses `uChars` (the first of `TITLE_GLYPHS` appended by
  `createAsciiTexture`). `uChars` is the user charset length, `uAtlas` is the full atlas width, and
  `fuv` divides by `uAtlas`. Changing the charset rebuilds the atlas and keeps the title index valid.
  The atlas is ONE row of 32px cells, so `maxAtlasGlyphs()` clamps the charset to
  `floor(MAX_TEXTURE_SIZE / 32) - TITLE_GLYPHS.length` (123 characters on a 4096px limit) and
  `setCharset()` swaps only after the new texture exists: `texImage2D` reports an over-long atlas as
  a GL error, not an exception, and deleting the working texture first is how a pasted string blanked
  the whole visualizer. `createAsciiTexture()` therefore checks `gl.getError()` after the upload and
  falls back to the stock charset before handing back `null` — "a texture object exists" is not
  evidence the atlas is in it.
- **WebGL context loss is handled, not tolerated.** `watchContextLoss()` calls `preventDefault()` on
  `webglcontextlost` (without it the browser never restores the context) and drops every GL-owned
  reference; `webglcontextrestored` re-acquires the context, rebuilds the atlas/program and re-lays
  out a card that was mid-reveal (`titlePending ||= titleStart !== null`, so a card armed while `gl`
  was null is not wiped). Butterchurn draws on its own offscreen context, so it gets its own pair of
  listeners — and its restore handler **rebuilds the renderer** through the stored `createScene`
  factory and loads the preset into the new instance: butterchurn 2.6.7 creates its framebuffers,
  textures and shaders in the constructor, so reloading a preset into the dead renderer leaves the
  scene blank, and that release has no `dispose()` at all (the type declaration says so). `releaseScene()`
  drops renderer + listeners + canvas + factory (losing the context by hand) on a failed init and on
  disposal, so a retry allocates exactly one of each. If the atlas upload fails on the restore path —
  a restoring context is not always ready for a `texImage2D` the instant the event fires — the restore
  clears `butterchurnReady` and hands the whole setup to the init backoff: a null `font` with
  `butterchurnReady` true means every frame fails the render guard and the background stays blank
  forever. `glLost`/`sceneLost` gate `renderMilkdrop`, a missing display context counts as a failed
  init (same exponential backoff as a missing CDN), and `renderLoop` wraps the frame in try/catch — an
  exception thrown inside a frame would skip the `requestAnimationFrame` at the end and freeze the
  background for the rest of the session.

The **preset queue** is the visualizer's live list, surfaced through `setPresetListener` (auto-cycle,
auto-ban and manual picks all notify). `getPresetNames()`
returns a **copy** on purpose: `presetNames` is spliced in place by the FPS auto-ban, and handing that
array to React state never re-renders. `App.tsx` windows it with `buildPresetWindow(names, index, 5)`
(5 before / current / 5 after, wrapping at both ends so the list height is constant), and a search box
filters the whole list — clicking any row calls `selectPreset(name)`, which restarts the cycle so the
preset you picked gets its full window. `presetSearch` is deliberately NOT in the persisted settings blob.

The auto-cycle measures **drawn, visible** time: `renderLoop` calls `advancePresetCycle(t)`
inside the frame boundary and only after `renderMilkdrop` has run, and every path that draws
nothing rebases `lastCycleFrame` to the current frame — the waveform branch, the init-pending
branch, the frame catch, `renderMilkdrop`'s own missing-resource/context guards, `setMode`, and
`handleVisibility` on the tab's return. The delta is capped so a frozen tab's single huge sample
does not count. A call outside the try means an exception from a preset skips the
`requestAnimationFrame` at the bottom; a clock that keeps running while nothing is drawn spends a
preset's window on frames nobody sees, which is also why a short waveform visit used to cycle the
FIRST milkdrop frame after switching back. A
`setInterval` fires in a background tab, so a wall-clock cycle rotated the queue through visuals nobody
saw and spent a manually-picked preset's whole window offscreen. The preset cooldown and the three-sample
FPS auto-ban get the same treatment: `handleVisibility` shifts `lastPresetChangeTime` by the hidden
stretch and clears `lowFpsCounter`, because samples taken before a hidden gap and after it are not a
consecutive run.

### Lyric splat — the `lyrics` mode (`lib/lyrics.ts`, `lib/lyricSplat.ts`, `lib/visualizer.ts`)

The third visualization mode ("ASCII Milkdrop + Lyrics") is the milkdrop scene with a share of
its own ASCII cells replaced by the lyric line that is live at the playhead. It is a **fork** of
the milkdrop mode: same canvas, same butterchurn scene, same preset queue and cycle rules, plus a
second mask pass. Three files, and the split is the point:

- **`lib/lyrics.ts`** — fetching and parsing, no DOM. Jellyfin's `GET /Audio/{itemId}/Lyrics`
  answers in three historical shapes (`{Metadata.Offset, Lyrics:[{Text, Start, Cues}]}`,
  `{LyricList:[{Text, Start}]}`, `{Lyrics: "<raw LRC text>"}`) and some servers answer plain LRC
  text, so all four are accepted. `Start` is in 100 ns ticks and **nullable — and `Number(null)`
  is 0**, which is a legal timestamp: reading a null `Start` as "at 0 s" plays the whole song's
  words at the top of the track, so `ticksToSec` returns `null` for null/undefined/''. LRC
  metadata (`[ar:]`, `[ti:]`, `[length:]`, …) is never sung, in the LRC path *and* in the JSON
  path (`metadataTag()` gates both) — a server that hands the `.lrc` header lines back verbatim
  otherwise splats `[ar:Artist]` across the screen. `[offset:±ms]` is a property of the whole
  file, so it is collected in a first pass and applied to every line no matter where the
  directive sits. A **timed line with an empty body is kept as a rest**: files mark the end of a
  phrase with a bare timestamp, and dropping it leaves the previous line on screen through the
  silence. Cue times stay **absolute** seconds (the unit Jellyfin sends) and are clamped into the
  line's window by `sanitizeCues`, sorted by **character** — `charRevealTimes` walks the line's
  code points and consumes cues in character order, so sorting them by time makes a line whose
  cues arrive out of character order skip the cue it does have.
- **`lib/lyricSplat.ts`** — the layout math, pure and DOM-free, so density, order and
  determinism are provable in Node (a screenshot cannot prove them). Output is one byte array,
  4 channels per cell: `R` glyph index, `G` reveal rank, `B` 255 when the cell carries a lyric
  character, `A` 255 everywhere. **Alpha is always 255, including on unclaimed cells**: the mask
  travels through a 2D canvas, a canvas stores premultiplied pixels, and a low alpha quantizes
  the glyph index in `R` on the way in and back out — the cell draws the wrong character. The
  per-cell reveal jitter the shader wants is hashed from the cell id, so nothing needs `A`.
  Density is delivered by **per-row quotas** (a Gaussian focus band over a uniform floor, plus
  row dropout) split by largest remainder with a per-row cap, and `target` is clamped to the cell
  count, so the delivered density is the requested one exactly. When the dropout starves the
  target (rows with weight 0, a 1-column grid at 60%, a 1-row grid — a 6% coin flip) the quota
  is re-run with every row weighted: a line with characters and nothing on screen looks dead, and
  a splat quietly landing at a quarter of the slider's number is a setting that lies.
  `splatSeed` ends with a murmur3 `fmix32` avalanche — without it `lineIndex 0` and `salt 0`
  both XOR in zero and the two parameters bleed into each other.
- **`lib/visualizer.ts`** — the mask, the shader pass, and the clock. `layoutLyricMask()` builds
  a canvas of **one pixel per grid cell at the scene's own current cell size**, so a lyric cell
  *is* an ASCII cell — that is what "some of the ASCII is replaced by lyrics" means here, and
  why the pass shares `uCell`. Rows go in **reversed** (the shader samples the mask with row 0 at
  the screen bottom, the layout writes row 0 as the top — the same inversion the title mask
  documents, and the reason the title card reads upside down if you skip it). Because the scene's
  cell size ramps, the splat is rebuilt whenever the rounded cell size changes; `setMode` and
  `resize` mark it needed for the same reason.

Load-bearing details of the pass:

- **Atlas order is `[charset][TITLE_GLYPHS][LYRIC_GLYPHS]`.** The title pass indexes glyphs at
  `uChars` (the first title glyph), so the lyric set is appended **last** — inserting it before
  the title glyphs silently shifts every title character. `maxAtlasGlyphs()` subtracts both
  appended sets from the texture-width budget.
- **Reading order is preserved by one cursor** for the whole grid: row N+1 continues where row N
  stopped, so a wall of repeated lyric lines reads as words, not as a bag of letters. Per-row
  random phase and random column sampling make the splatter; `reverse` reverses the sweep (rows
  bottom-to-top, each row right-to-left) and is the `cells` setting.
- `LyricFlip = 'off' | 'cells' | 'all'`: `cells` reverses the **layout**; `all` mirrors the
  **whole grid** in the shader via `uFlipY` (scene, glyphs and lyrics together) and leaves the
  reading order alone. `uFlipY` is written every frame, not only when the splat is up — leaving
  a uniform at its previous value is how a mode switch keeps the scene mirrored after the option
  is turned off.
- Reveal timing per character comes from the mask's `G` rank: cues when the file has them
  (karaoke), otherwise a reading-order fraction of the line's window. Ranks cap at **224**, not
  255, to leave the per-cell join jitter room to land inside the line's window; non-finite
  reveals clamp there too, because a NaN rank stores as 0 (the cell appears before the line
  starts) and a negative one wraps to 255 (it appears after it ends).
- The envelope is **frame-driven** (`updateLyricState(t)` inside `renderMilkdrop`, before the
  draw), never a timer — same reason as the title card: a backgrounded tab clamps timers and
  would leave a line frozen half-revealed. `handleVisibility` hands `lyricStart`/`lyricFadeStart`
  the hidden stretch, and `advancePresetCycle` counts lyrics frames too (`setMode('lyrics')`
  rebases the cycle and re-arms the layout).
- **App owns the playhead.** The visualizer gets `setLyricClock(() => audio.currentTime)`; it
  never touches the element, whose clock and generation races belong to `App`. The control card
  reads `getLyricProgress()` (4 Hz poll), so it can never disagree with what is on screen.
- **The schedule key is the track ID, not the playback command** (the title card's key *is* the
  command, deliberately): a stream reconnect of the same song reuses the schedule, so the
  sing-along does not restart at the top of the verse.
- `App` fetches lyrics inside `handleSelectTrack` behind `lyricsGenRef` — a late answer for the
  song the visitor moved on from must never label the song that is playing now, and a sign-out
  bumps the same generation. Results cache per `serverUrl|trackId`. Lyrics are a garnish: no
  sidecar, unreadable item, dead network — all are a status line and no splat, never an error.
- A line with nothing drawable (`…!? ()`, non-Latin text, an emoji-only line) drops the splat for
  that line (`layoutLyricMask` returns with `lyricIndex = -1`) rather than painting empty cells,
  which read as holes in the words.
- The pass is skipped when the title card is on screen: the title branch in the fragment shader
  `return`s first. Waveform mode has no glyph grid, so the title card falls back to
  `drawTitleIn2d()`; the splat has no waveform equivalent.

### State and persistence (`App.tsx`)

All application state lives in `App.tsx` via `useState` hooks. There is no global store.

- **Session data** (token, userId, serverUrl): persisted in `localStorage` under `jellyfindsp.session`.
- **User settings** (all DSP params, viz mode, viz params, expanded states): persisted under `jellyfindsp.settings`.
- **Queue**: persisted under `jellyfindsp.queue` + `jellyfindsp.queueServerUrl` (invalidated on server change).
- **Lifetime stats** (bytes streamed, songs played): persisted under `jellyfindsp.stats`.

On startup a stored token is verified with `fetchCurrentUser()` and dropped on `401`. When there is no stored session, App tries `authenticateAsGuest()` automatically (`fetchPublicUsers()` + a password-less `AuthenticateByName` in `lib/jellyfin.ts`) and falls back to the normal sign-in form when it returns `null`. `manualAuthRef` closes the race: `handleLogin()` and `handleQuickConnectStart()` set it, and `tryGuestLogin()` throws its result away if the visitor signed in manually while the guest round-trip was in flight. `authAttemptGenRef` is the matching generation counter, and it is captured **before any request is scheduled** — the startup guest timer checks it before starting its request, and the stored-session verification captures it before `fetchCurrentUser()`. Every outcome stands down on `cancelled || manualAuthRef.current || authGen !== authAttemptGenRef.current`: the guest publish, the stored-session success, its 401 teardown, and its network-failure status line. A late guest answer therefore cannot log the visitor into a server they have moved on from (it publishes `setServerUrl(baseUrl)` together with the token, so the pair can never disagree), cannot sign them back into a session they just ended, and cannot replace the identity a manual sign-in published while the check was running. Typing in the server-URL field bumps the generation too: the URL a guest round trip belongs to is the one it started with, so publishing its token would move the visitor back to the server they just edited away from, and the field leaves the sign-in prompt on screen instead.

The settings persistence effect saves ALL settings on ANY change — be mindful when adding new `useState` hooks that should or shouldn't be persisted.

`vizMode` defaults to `'milkdrop'` and `cacheLimitMb` defaults to 256. The settings blob no longer contains `isPlaybackEcoMode` (the removed "Performance Saver" toggle); a stale key left over from an older build is simply never read.

### Playback state and the audio element

`isPlaying` is derived from the `<audio>` element's own `play`/`playing`/`pause`/`ended`/`error` listeners, not from what the UI requested, so the transport, the playbar and the OS media controls can never disagree with the element.

`playerTrackRef.current` is the authoritative "what is loaded in the player" value. It drives the now-playing card highlight (`loadTracks` keeps it highlighted even when a new library window no longer contains it), cache protection in `getProtectedCacheIds()` and `pruneBufferedCache()` (revoking a playing track's Object URL mid-stream truncates the song), the scrub resume path in `handleScrub()`, and the Media Session `playbackState`. `selectedTrack` is React state and can still hold the previous song while a new selection is in flight — never use it to decide what is playing.

`finishPlayback(message)` is the single terminal path for "playback is over": it nulls `playerTrackRef.current`, bumps `playCommandRef` (see below), clears the reconnect allowance and end cooldown, sets `isPlaying(false)`, reports the status, and writes `navigator.mediaSession.playbackState = 'none'` plus `setPositionState({ duration: 0, position: 0 })` directly. Nulling is what actually stops the end detection — see the track-end gotcha; clearing the position state is what stops the lock screen offering a scrubber for a song that is no longer loaded.

`playCommandRef` is the playback **command generation**: a counter bumped by every command that supersedes the play in flight — a fresh selection, an explicit pause, a logout, the terminal end of the list. Every async play path (`handleSelectTrack`'s graph setup, `startPlayback`'s context resume, `handleScrub`'s buffer-then-resume chain) captures the counter and re-checks it after each await, and stands down if it has moved. Without it, a Pause pressed while graph setup is running is overwritten by the play that was already queued, and a scrub whose buffer lands after the visitor stopped the song starts it again. The play promise is also created with its `catch` attached **immediately** in both play paths: awaiting `resume()` first leaves the promise unobserved, and an autoplay rejection landing in that window escapes as an unhandled rejection.

`handleScrub()` owns two more generations. `scrubSeqRef` says which seek is newest, so a
blob that lands late cannot re-apply an older target. `scrubPauseCommandRef` records which
command paused the element to let that seek's buffer catch up, and the **resume obligation
belongs to that command, not to the seek that paused**: dragging the scrub bar over an
uncached song pauses it once and fires a seek per step, so the first seek's continuation is
invalidated by the next one, and that next seek sees a paused element — without the
hand-off, the song ends up sitting paused at the last position with the play icon showing.
`resumeAfterScrub()` is what discharges the obligation (`play()` and the context resume
together, gated on `playIntentRef` and the command), and any newer command drops it,
because a pause press, a selection and a logout all bump `playCommandRef`. Direct position
writes that do not go through `handleScrub` (the restart in `handleRestartOrPrev`, the
restart branch of `handlePrevTrack`) bump `scrubSeqRef` themselves, or a pending blob
overwrites them; the reconnect's `startAtSec` write is skipped when `scrubSeqRef` has moved
since the selection started, so a seek issued while a reconnect was starting survives it.

The title-card key is decided **synchronously at selection** (next to `previousTrackId`),
not after the play promise resolves: a reconnect reuses it only when it is the same track,
and a play that a newer command superseded returns before publishing a key, a resume
position, or a "Now playing" line.

`endLocalSession()` is the shared teardown behind an explicit sign-out and behind "the server rejected our token" (the 401 paths in `loadTracks` and in the stored-session verification). Stopping at `setToken('')` is what leaves a signed-out app playing a song the server can no longer serve; the shared teardown stops the element, drops the queue/library/cache, clears the resume intent and OS media state, bumps `playCommandRef`, and bumps `lastSearchIdRef` so a library request that is still in flight cannot repopulate the list after the visitor is back at the sign-in form. The stored-session check also bails out when `manualAuthRef.current` is set, so a slow verification of an old token cannot clear a session the visitor signed in with while it ran.

Because nulling leaves the song sitting in the element with `selectedTrack` still set, `startPlayback()` re-adopts it (`playerTrackRef.current = selectedTrack`) before `audio.play()` — but only when `audio.currentSrc` is non-empty. Without the re-adoption, pressing Play on a finished track replays it and the resulting `ended` is dropped by the null-track bail in `handleTrackEnded()`, so auto-advance stays dead until the user picks something. Without the `currentSrc` check it would instead adopt a track the element never loaded (`loadTracks` highlights `items[0]`), leaving `playerTrackRef` falsely populated: the OS would report a paused track that does not exist, a nonexistent blob would be cache-protected, and the null-track bail would be disarmed. When nothing usable is loaded — `audio.currentSrc` empty (`loadTracks` highlights `items[0]` without the user ever pressing Play) or `audio.error` set (a selection that failed outright: 401, 404, unsupported container, which leaves the element in `MEDIA_ERR` with the poisoned src) — `startPlayback()` calls `handleSelectTrack()` instead of `play()`. A fresh selection re-runs `load()`, which clears the `MediaError`, with a new PlaySessionId; calling `play()` on an empty or errored element only rejects, and the catch would blame it on the autoplay unlock.

### Fullscreen mode

A custom fullscreen toggle (not the browser Fullscreen API). Sets `body.is-fullscreen` class which darkens the background. The `.shell` (left+right panels) fades out via `fullscreen-hidden` class. The background waveform canvas takes the `fullscreen-mode` class and fills the viewport. While fullscreen is active, the mouse is hidden after `CURSOR_IDLE_MS` (2.5s) without movement — see the `cursor-idle` body class below.

The play bar is collapsed/expanded by `isPlaybarHidden`, and the control is a real `<button className="playbar-hide-tab">` rendered as a **sibling before** the `<aside>` (toggle, `aria-label`, `aria-controls`), with the invisible `.playbar-reveal-zone` kept for the touch reveal. Two rules are load-bearing:

- `.playbar-visible .playbar-hide-tab` can never match — the tab is not a child of the bar — so the tab's state comes from its own `.is-hidden` class. That broken descendant selector is why the tab was `opacity: 0; pointer-events: none` for keyboard and mouse users, with a `:has()` rule (the selector older touch browsers lack) as the only touch escape.
- The tab sits at `bottom: var(--player-bar-height)` (`--safe-area-player-height` on a notched phone), **above** the bar, and its hit box is 96×22 (120×44 on touch — the size rule is in `@media (pointer: coarse)`, not the `env()` block, because a desktop browser supports `env()` too). It is always hit-testable, so a center-bottom placement would sit on the play button.
- **The tab slides with the bar.** `.playbar-hide-tab` uses `transform: translate(-50%, 0)` with `transition: transform var(--playbar-slide)`, and `.playbar-hide-tab.is-hidden` adds `translateY(calc(var(--player-bar-height) - 1px))`. The bar and the tab share `--playbar-slide-duration`/`--playbar-slide`: two timings (the bar's transform, the tab's `bottom`) moving independently is exactly how the tab stayed put while the bar collapsed. The `- 1px` keeps the pill off the viewport edge, and on a notched phone the tab lands 1px above the home indicator (its `bottom` carries the inset) while the bar continues below — the tab stops at the inset on purpose.
- **A collapsed bar is completely off screen**: `transform: translateY(calc(100% + 1px))` with `box-shadow: none`. The old `calc(100% - 4px)` left a 4px strip, and the first row of that strip is the bar's `border-top` — a full-width hairline across the bottom of the screen; the bar's upward box-shadow reaches into the viewport from a bar that is only "mostly" gone. `100%` is the border-box height, which already includes `--safe-area-bottom`, so the `@supports` block needs **no** hidden-transform override.
- In fullscreen the bar's transition list keeps `transform` (`transition: transform var(--playbar-slide), opacity 0.4s ease`) — an opacity-only transition there snapped the bar while the tab slid. The hit-test bridge is scoped to `.bottom-player-bar.playbar-visible`, and the touch reveal zone answers a tap only after the slide-out finishes (`animation: playbar-reveal-zone-ready var(--playbar-slide-duration) step-end`), so a tap during the slide reaches the visualization.
- The collapsed bar carries `inert={isPlaybarHidden}`: off-screen is exactly the definition of a keyboard trap, and without it the play/skip buttons inside the collapsed bar stay tabbable.
- The fullscreen brighten rules are **one selector per rule** — a selector list containing `:has()` is discarded whole by engines that do not know it, which is how the plain `:hover` case stopped working. The dimmed collapsed tab uses `.is-hidden:not(:hover):not(:focus-visible)::after`, because the hover/focus rules have the same specificity and the dimmer rule came later.

### PWA, iOS home-screen install and background playback

The app is installable: `public/manifest.webmanifest` (`display: standalone`, theme/background `#0d0f1a`, 192 + 512 icons plus maskable variants), icons under `public/icons/`, and the iOS meta tags in `index.html` (`apple-mobile-web-app-capable`, `-status-bar-style`, `-title`, `mobile-web-app-capable`, `theme-color`, `viewport-fit=cover`, and `apple-touch-icon` at 180/167/152). `apple-touch-icon` wins for the iOS home-screen tile; Safari 15.4+ only falls back to manifest icons when no apple-touch-icon exists, and iOS 16.4+ is the version that reads `display: standalone` from the manifest — older iOS needs the `apple-mobile-web-app-capable` meta, so both are present. Icons are generated from the script note below, not hand-authored, and the maskable/apple variants are full-bleed (the OS applies its own mask; a corner we round ourselves shows through, and Safari fills transparency with white).

`src/main.tsx` registers `public/sw.js` only when `import.meta.env.PROD && 'serviceWorker' in navigator`. That means it is inert in `npm run dev` (a shell cache would serve stale HTML to a hot-reloading dev server) and inert on a plain `http://<lan-ip>:26515` deploy, where `navigator.serviceWorker` does not exist at all. The app, the manifest and the iOS "Add to Home Screen" install all work without the worker; only Chrome/Edge's install prompt additionally needs a secure context plus a worker.

The worker answers **only** URLs it knows are app shell: navigations (network-first), `/assets/*`, the CDN script URLs, and the fixed shell list. Everything else — every Jellyfin media path, Range request and API call — falls through untouched, which is what keeps playback on native buffering when the app is reverse-proxied onto the SAME origin as Jellyfin. Do not add a same-origin catch-all `respondWith` back: it caches whole `/Audio/{id}/universal` streams and answers Range requests with full 200s, which is the classic way to break iOS seeking.

`nginx.conf` carries several load-bearing lines. Alpine's `mime.types` has **no** `webmanifest` entry and `http{}` sets `default_type application/octet-stream`, so without `location = /manifest.webmanifest { default_type application/manifest+json; }` Chrome refuses the manifest ("Manifest MIME type ... is not supported") and the app is simply not installable; `location = /sw.js` is served `no-cache` so a deploy is not hidden behind a cached worker. The `/assets/` immutable header must **not** use `add_header ... always`: `add_header` without `always` is skipped on error responses, so a 404 from the window between two deploys keeps its one-year immutable cache and the app stays broken after the files arrive. `/favicon.svg` and `/icons/` are explicit `try_files $uri =404` locations, because the SPA fallback would answer a missing icon with 200 `index.html` and the worker would cache HTML under the icon's own name. `index.html` loads both butterchurn scripts with `crossorigin="anonymous"` — a plain `<script>` tag is a no-cors request, its response is opaque, and an opaque response cannot be cached, so the LAN-only/offline visualizer depends on that attribute.

`public/sw.js` is deliberately narrower than a normal app-shell worker, and each narrowing is load-bearing: it deletes only cache names starting with `jellyfindsp-` (a blanket delete wipes the caches of every other app on a shared origin), it answers a navigation only for its own document paths (a co-hosted Jellyfin web UI on the same origin is not ours to answer offline), it returns any request carrying a `Range` header untouched (a cache hit answers a Range request with a full 200, which is how seeking breaks on iOS), it matches cached URLs **exactly** (`ignoreSearch` lets a cached `/index.html` answer `/index.html?x=1`), every cache write is fire-and-forget with its own catch (a quota or private-mode storage failure must not turn a good network response into a 503), and the CDN precache has a timeout so a stalled CDN cannot hold `install` open.

Background playback depends on four things, and all four are load-bearing:

- `playsInline` on the `<audio>` element (mobile plays inline instead of in the browser's own player).
- Media Session metadata + `setPositionState` + the action handlers (lock-screen / notification controls, and the signal iOS uses to keep a page's audio alive).
- The AudioContext resume watch — `attachStateWatch()` from both `setupForElement()` paths plus `ensureContext()`, driven by `setResumeIntent(playIntentRef.current)`, `context.onstatechange` and a `visibilitychange` handler. iOS suspends the AudioContext on background/lock; if it stays suspended the Web Audio graph outputs silence even though the element is "playing", which sounds exactly like the music cutting out.
- **End detection is driven by `timeupdate`, not only by the 1s poll.** iOS and Chrome throttle timers hard on a hidden page (Chrome clamps a `setInterval` to roughly one wake-up per minute after five minutes hidden, Safari likewise), so a stream that never fires `ended` would leave the queue stalled for up to a minute at every track boundary while the screen is locked. `timeupdate` is media-driven and keeps firing ~4x/second in the background, so `inspectPlayback()` runs from both `timeupdate` and the poll and the next song starts promptly.

### Track length and auto-advance

`getAuthoritativeDuration()` is the single source of truth for how long the current track is: `Math.max(Jellyfin RunTimeTicks, audio.duration)`. `RunTimeTicks` is exact; on the transcoded `/Audio/{id}/universal` endpoint the browser derives `audio.duration` from how much it has buffered so far, so the estimate can sit well short of the real length. Every end-of-track check and scrub clamp uses it (`getPlaybackDuration()` is a thin alias used by the seek paths), and the `duration` state shown in the UI and fed to `setPositionState` is computed with the same max.

`handleTrackEnded()` is the only thing that advances playback. It ignores the event unless a track is loaded (`playerTrackRef.current`) and a **play intent is live** (`playIntentRef`) — a player the visitor stopped must never start a song on its own, whether the transfer dies mid-song or a scrub lands on the media endpoint and the browser fires `ended` on the loaded, stopped track. It treats two "the song ended" reports inside `END_HANDLING_COOLDOWN_MS` (3s) as one event via `lastEndHandledAtRef` — the `ended` listener and the 1s poll routinely report the same ending, and honouring both would skip a track and pop the queue twice. (The old `playbackRequestIdRef` compare is gone from here: nothing could change between capturing it and checking it, so it never rejected anything. That ref still guards the async selection path in `handleSelectTrack()`.)

Then, in order: if the stream stopped more than `END_OF_TRACK_TOLERANCE_SEC` (1.5s) before the metadata length it reconnects the same track (`earlyStreamRecoveryRef`, `bypassCache: true`, `startAtSec: playedSec`, `isReconnect: true`) instead of throwing the rest of the song away; otherwise it drains the queue, then advances to the next library index, then falls back to `randomTargetId`, and finally calls `finishPlayback('Reached end of current list.')`.

There is deliberately **no** attempt to tell "the stream was truncated" apart from "the metadata is longer than the real audio". On a progressive stream `audio.duration` is an estimate that tracks what the element has buffered, so a song cut at 220s of 300 and a complete 190s song filed under 200s of `RunTimeTicks` both look like `currentTime ≈ audio.duration < RunTimeTicks`. Any test that suppressed the reconnect in the second case would suppress it in the first too — which is the bug this path exists to fix. Recovering when the song really was over costs one extra transcode and a short pause before advancing; not recovering costs the rest of the song.

Stream recovery is per playback, not per session: `handleSelectTrack()` deletes the track from `earlyStreamRecoveryRef` whenever the selection is not a reconnect, and the gate is the caller's `isReconnect` flag rather than `startAtSec` — a stream that dies immediately resumes from `0`, and a truthiness test on `startAtSec` would delete the guard and spawn a fresh transcode every few seconds forever. The same block clears `lastEndHandledAtRef` so a deliberate selection starts a new playback generation and a song that ends right after it is not swallowed by the previous end's cooldown. `handleLogout()` clears the whole set.

`handlePrevTrack()` / `handleNextTrack()` use the same fallbacks instead of silently doing nothing when the playing song is outside the current library window (`getSelectedIndex() < 0`): prev restarts the loaded track from 0, next plays `randomTargetId`.

### OS media controls

`mediaActionsRef` holds the current render's actions (`play`, `pause`, `prev`, `next`, `seek`, `seekTo`) and is reassigned by a dependency-less effect. The `mediaSession.setActionHandler` registrations live in an effect that does not depend on `currentTime`, so handlers always act on live state. `play` and `pause` are separate handlers (`startPlayback()` / `stopPlayback()`), so a device "pause" press cannot be mistaken for a "play". Media Session metadata (title, artist, album, artwork) and `navigator.mediaSession.setPositionState()` are what make the Android/iOS notification scrubber work; progress is reported in its own effect so a `timeupdate` tick does not re-register every handler.

`playbackState` is `'playing'`, `'paused'`, or `'none'` — `'none'` when nothing is loaded in the player, so the OS does not show a paused track that no longer exists. `finishPlayback()` and `handleLogout()` also write `playbackState = 'none'` (and clear `metadata`) directly: `isPlaying` is usually already `false` at that moment, React bails out when state does not change, and the effect that reports `playbackState` would never re-run. `setPositionState` omits `playbackRate` when `effectiveRate > 1`: some browsers reject a rate above 1 and throw, which would drop the whole call and lose the lock-screen scrubber whenever speed was over 100%.

### Caching system

Tracks can be pre-fetched as blobs and stored as Object URLs. Four cache modes control what gets pre-buffered (queue-only, queue+nearby, queue+nearby+random, none). Cache is pruned against a configurable MB limit (`cacheLimitMb`, default 256) using an LRU-like strategy with protected tracks: `getProtectedCacheIds()` keeps the selected track, `playerTrackRef.current`, queued tracks, the nearby track and the random target, and `pruneBufferedCache()` also spares `playerTrackRef.current?.Id` in its `cachingMode === 'none'` branch.

`cachingMode === 'none'` really means none: `ensureTrackBuffered()` returns before fetching anything, so no blob is kept and no Object URLs accumulate. The scrubber waveform still needs one decode pass, which `getTrackAudioBlob()` does with a direct stream fetch instead of a cached blob.

Buffer fetches are throttled to `MAX_CONCURRENT_BUFFER_FETCHES = 2` through `acquireBufferSlot()`/`releaseBufferSlot()`. Each uncached track is a full Jellyfin stream, and a transcoded stream spins up an ffmpeg job on the server: firing the current track, its waveform copy and a handful of preloads at once makes the server fall behind, which shows up as the playing track stalling and being cut short. `ensureWaveformCached()` therefore buffers the track first and decodes the scrubber peaks from that same blob instead of pulling a second copy of the song, and preload `<audio>` elements are warmed from cached blob URLs rather than fresh stream URLs. `ensureTrackBuffered()` awaits an already in-flight task instead of returning immediately, because callers such as `ensureWaveformCached()` must see the blob before they decide whether to fetch a second copy. `getTrackAudioBlob()`'s direct stream fetch (the only remaining path that pulls a song outside `ensureTrackBuffered`) queues against the same semaphore; reading a cached Object URL is local and deliberately not counted.

`releaseBufferSlot()` **transfers** the slot: when a waiter is queued it resolves that waiter and leaves the count alone, and `acquireBufferSlot()` does not increment after its await. Decrement-then-wake is the shape that let a third fetch in — a new arrival could take the freed slot in the gap before the waking waiter incremented. Both network paths also run under `MAX_BUFFER_FETCH_MS` with an `AbortController` covering the body read: a Jellyfin stream that stops delivering bytes holds its slot indefinitely, and two stranded slots mean nothing gets cached for the rest of the session.

A buffer or peak task owns **the map instance it started in**. Signing out and a cache-mode change both replace `bufferingTasksRef` / `scrubberPeakTasksRef` / the peak cache, so after every await the task compares `bufferMapAtStart === bufferingTasksRef.current` (and the peaks task the same way) before publishing a blob, an Object URL, peaks, or deleting its own task entry. Writing into the replacement map is how an old decode resurrects a URL the visitor just threw away — and how it deletes a newer task for the same track ID. For the same reason `clearBufferedTrackCache(keepTrackId)` **carries** the protected entry (URL, info, cache order) into the replacement maps: dropping its only cache reference leaves the Object URL live in the element with nothing left to evict it.

Async results that land in React state check they are still current before publishing: `ensureWaveformCached()` also awaits an in-flight peak task (returning immediately left the scrubber flat for a song whose decode was already running), the peaks `.then()` only paints when `playerTrackRef.current` is still that track, `handleScrub()` captures `scrubSeqRef` so a blob that lands late cannot re-apply an older seek target on top of a newer one, and the library cards dispatch through `selectTrackRef` — they are memoized on `[tracks, selectedTrack?.Id, serverUrl, token, search]`, so a card built before a DSP/transcode/cache-mode change would otherwise select the track with the old settings. Inside an async IIFE the code up to the first `await` runs synchronously, so `ensureWaveformCached()` resolves the "not in this library window" case **before** registering the task: doing it inside would let the `finally` delete a map entry that has not been assigned yet, leaving a settled task parked there and that song permanently without a waveform.

The buffer and waveform tasks both `catch` internally and resolve rather than reject. That matters because every waiter awaits the same task object and the call sites are `void ensureTrackBuffered(...)` / `void ensureWaveformCached(...)` — a rejection would surface as an unhandled promise rejection at each one, skip `buildSongIntensityPeaks()` so the scrubber stayed flat instead of falling back to synthetic peaks, and skip the `.then()` that resumes playback after a scrub-induced pause.

## Gotchas and things to watch out for

### butterchurn comes from CDN globals, not the bundle

`index.html` loads `butterchurn.min.js` and `butterchurnPresets.min.js` from unpkg, and `visualizer.ts` reaches them as `window['butterchurn']` / `window['butterchurnPresets']`. The npm packages are still installed, but only `src/types/butterchurn.d.ts` (their type declarations) is used, and only in type positions.

The CDN builds are UMD, so each global may be wrapped once more: the code accepts either shape via `bcRaw.default ?? bcRaw` and then looks for `createVisualizer` / `getPresets` on both the wrapper and the inner module. If you change the script tags, the CDN version, or switch to a bundled import, test that `createVisualizer` is still reachable.

When the globals are missing (offline, or a LAN-only deploy with no internet) the render loop still asks for initialization every frame, so `ensureMilkdropReady()` logs only the first failure and backs off exponentially — 2s, 4s, 8s … capped at 30s — instead of filling the console with 60 warnings a second. A CDN that loads late therefore still comes good; `dispose()` resets both counters.

### Milkdrop no longer needs the audio graph

`ensureMilkdropReady()` calls `AudioEngine.ensureContext()`, which creates an `AudioContext` on its own. The ASCII background therefore renders as soon as the app starts, before any track has been selected. The old requirement that `getAudioContext()` *and* `getAnalyserNode()` both be non-null is gone: butterchurn is fed manually from the analyser each frame instead of being connected to the graph, so the analyser is only needed once audio exists.

`ensureContext()` matters for a second reason: `setupForElement()` reuses that context, and a `MediaElementAudioSourceNode` can only be created once per element per context. Before a track is selected `getWaveformData()` returns `false` and butterchurn renders on idle data — expected, not a bug.

### Butterchurn does NOT use connectAudio

Butterchurn's `connectAudio()` creates 5 internal Web Audio nodes (gain, splitter, 3 analysers) that fight for audio-thread time with the main render thread. We avoid this entirely by reading from the AudioEngine's single analyser via `getWaveformData()` and passing 1024-sample `Uint8Array`s to `butterchurn.render({ audioLevels: { timeByteArray, timeByteArrayL, timeByteArrayR } })`. Both L and R receive the same mono downmix data — acceptable for visualization.

### AudioWorklet needs a secure context

`AudioContext.audioWorklet` is `undefined` outside a secure context. On the docker setup that means
`http://<lan-ip>:26515` (or any plain-http host other than localhost) has no `audioWorklet` at all, and
reading `this.context.audioWorklet.addModule` throws a `TypeError` from inside `setupForElement()`.
That rejection used to abort the whole call before the graph was built, so audio was silent *and* the
visualizers had no `AnalyserNode` to read — the classic "playback works but the viz is dead" symptom.

`AudioEngine.ensureWorklet()` therefore checks for `audioWorklet.addModule` first and treats the
worklet as optional; `createPhaserNode()` returns `null` when it is unavailable and
`setupForElement()` wires `masterGain -> analyser` directly in that case. The phaser is the only
feature that needs the worklet, so it degrades to a no-op instead of breaking the graph. Always test
audio changes over both `http://localhost:...` and `http://<lan-ip>:...`.

### Track-end detection is deliberately defensive

Songs used to cut out at roughly three quarters through. The cause was comparing `currentTime >= audio.duration`: on Jellyfin's transcoded `/Audio/{id}/universal` endpoint `audio.duration` is only the browser's estimate of what has been buffered, not the track length. Every end check now goes through `getAuthoritativeDuration()` (`Math.max(RunTimeTicks, audio.duration)`).

- `ended` is handled in exactly ONE place: the mount-only (`[]` deps) effect that registers `audio.addEventListener('ended', ...)` and calls `handleTrackEndedRef.current()`. The `<audio>` element has no `onPlay`/`onPause`/`onEnded` React props — adding them would double-fire auto-advance.
- A stream that dies with an `error` event (`MEDIA_ERR_NETWORK` / `MEDIA_ERR_SRC_NOT_SUPPORTED`) rather than `ended` goes through the same recovery path, gated on `currentTime > 0` **and** the element having been nominally playing within the last 30s (`lastPlaybackActivityRef`, stamped by `timeupdate` while unpaused, by `play`/`playing`, and by the 1s poll whenever the element is unpaused — the poll stamp is what keeps a stalled or backgrounded stream recoverable after `timeupdate` stops). An error at 0s means the selection itself failed (expired token, 404, unsupported container), and reconnecting that would walk the whole library one failing track at a time. The clock test is what stops a server restart while the visitor is paused from reconnecting the track and starting to play on its own — `audio.paused` cannot be used for this, because a stream death pauses the element exactly the way the user does.
- `handleError` bails first on `audio.error === null`, which identifies a late `error` from a source that has already been superseded: `load()` clears the `MediaError` while the spec's network-error steps set the code *before* queuing the event, so a live failure is always non-null inside the listener. Without that bail, the `ended`/`error` pair describing one ending makes the late `error` read `playerTrackRef.current` — which is by then the NEXT track — and print "Playback stopped: <the song now playing>" over "Now playing: …", permanently, since the status line has no auto-clear. The bail also sits **before** `setIsPlaying(false)`: the element that is really playing is the new one, so clearing the flag there would leave the transport and the OS controls showing "paused" while audio continues. When `handleError` does act, it writes its status BEFORE routing, so a recovery swallowed by the end cooldown still leaves an explanation.
- `handleTrackEnded` bails when `playerTrackRef.current` is null, and treats two "the song ended" reports within `END_HANDLING_COOLDOWN_MS` (3s) as the same event (`lastEndHandledAtRef`). The `ended` listener and the poll routinely report one ending; honouring both would pop the queue twice and skip a track.
- `finishPlayback()` is what closes the loop: it nulls `playerTrackRef.current`. Nulling matters because `audio.ended` stays true until `src` changes, so the 1s poll would otherwise re-fire the end handler every second and could auto-start playback with no user action.
- The poll only ends a track early when the element cannot be trusted. `elementKnowsItsLength` (`elementDuration > 0 && elementDuration >= totalDuration - END_OF_TRACK_TOLERANCE_SEC`) suppresses the near-end branch: an element that knows its own length will fire `ended` at the right moment, and the poll must not end the song first and shave a second off the tail. It only steps in when there is no usable duration to work from, which is the usual case for a progressive transcoded stream. A frozen clock counts as finished only when the element itself believes it is at the end (`currentTime >= audio.duration - 0.75`) and 6 consecutive polls show no movement — a mid-song buffer stall must never end a song. **The stall counter is advanced by the poll alone and measures against the poll's own sample (`pollWatchRef`)**: `timeupdate` runs ~4x/second, and letting it move the sample the poll compares against turns a creeping clock into six "stalled" seconds and ends the song inside a buffer stall. The interval never clears itself; only the effect cleanup does.
- The `ended` listener ignores a report whose clock is at 0s. The media end task that queues `ended` can still be running after auto-advance has assigned the next track, so that late event describes the song that just finished and lands on a track that has only just loaded — acting on it restarts it (burning its one reconnect allowance) or skips it.
- Mount-only effects must reach current state through a ref reassigned in a dependency-less `useLayoutEffect` (`handleTrackEndedRef`, `selectTrackRef`, `mediaActionsRef`). Otherwise they close over the first render's `queue`/`tracks`/`selectedTrack` and either do nothing or jump to a stale track. `useLayoutEffect` and not `useEffect`: React lets a committed render paint — and answer a click — before a passive effect runs, so a ref published in a passive effect can still hand the mount-only listeners the previous render's state.
- When a stream ends well before the metadata length, `handleTrackEnded` reconnects once per playback (`earlyStreamRecoveryRef`, `bypassCache: true`, `startAtSec`, `isReconnect: true`) instead of skipping to the next song, and `handleSelectTrack` clears that entry on any fresh selection so a later replay of the same song can recover too. `bypassCache` also evicts the track's cached blob, because the truncated blob would cut the song short again.
- The per-playback reconnect reset keys on the caller's `isReconnect` flag, never on `startAtSec` — a stream that dies at `currentTime 0` would otherwise delete its own guard and spawn a new ffmpeg job every few seconds forever.

### Background playback on mobile

The `<audio>` element carries `playsInline` (also re-applied with `audio.setAttribute('playsinline', 'true')` in `handleSelectTrack`) so mobile browsers play inline instead of switching to their own fullscreen player. The play intent (`playIntentRef`) is handed to `AudioEngine.setResumeIntent()` by the play/pause paths themselves, and the engine's `context.onstatechange` handler re-resumes the AudioContext whenever a mobile browser suspends it in the background or when the screen locks — `attachStateWatch()` runs from both `setupForElement()` paths and from `ensureContext()`, so waveform-only sessions get the same coverage. A `visibilitychange` handler resumes it again when the tab comes back, gated on the play intent. Media Session metadata plus `setPositionState` are what make the Android/iOS notification scrubber work (see "OS media controls").

### Rolldown parses a statement starting with `[` as indexing

The build is Rolldown, and it fails to **parse** a statement that begins with `[` when the
previous statement ends in `]` — it reads `[` as an index on the previous expression
(`a[b]`), so `const [a, b] = …` after a line ending in `]` breaks `npm run build` with a parse
error, not a type error. The same shape bites destructuring at the top level of a module and
inside a function. Start such a statement with `;`, or write it as `const x = [...][0]`-free
form, and prefer naming the value first (`const parts = s.match(…); const [a, b] = parts`).
Check `npm run build` after any edit that introduces a line beginning with `[`.

### Backticks inside `FRAG_SHADER` terminate the string

The fragment shader is a JS template literal (`const FRAG_SHADER = \`…\``). A backtick in a GLSL
comment — writing ``share `uCell` `` in prose — ends the template and `tsc` reports `TS1005`
at a line inside the shader. Same for `${…}`: shader-side text that looks like a JS
interpolation is one. Write GLSL identifiers in comments as plain words.

### `dist/` and `node_modules/.tmp/` directory permissions

The `dist/` directory is sometimes owned by root (from older Docker setups that ran `npm run build` in `CMD` while bind-mounting the repo). This causes `npm run build` to fail with EACCES. Fix with `sudo rm -rf dist/` before rebuilding locally. The Dockerfile now builds in a `RUN` layer and `docker-compose.yml` mounts nothing, so a container start can no longer re-create this — keep it that way: do not add a repo bind mount back.

`node_modules/.tmp/` gets root-owned the same way, and `tsc -b` writes its build info there (`node_modules/.tmp/tsconfig.*.tsbuildinfo`), so the type check fails with EACCES before `vite build` ever runs. Fix with `sudo rm -rf node_modules/.tmp`, or type-check without writing any build-info file: `npx tsc -p tsconfig.app.json --noEmit`.

### Docker layer cache with new dependencies

When adding new npm dependencies, Docker's layer cache may reuse a stale `npm install` layer that predates the dependency. This causes `vite build` to fail with "Rolldown failed to resolve import". Fix with `docker compose build --no-cache` and then `docker compose up --force-recreate`.

The Dockerfile installs with `npm install --include=dev` because `npm run build` (`tsc -b && vite build`) needs devDependencies. The build runs in a `RUN` layer, which copies the bundle into nginx's html root inside the image; `CMD` is only `nginx -g 'daemon off;'` on the port `docker-compose.yml` maps as `26515:80`. Nothing is bind-mounted and nothing is built at container start, so the container cannot write into the host checkout. It does not run the Vite dev server, and source changes need `docker compose up --build`.

### App.tsx is monolithic

Nearly all app state and logic lives in `App.tsx` (~3500 lines). This is intentional for now — the team prefers keeping everything in one place for a music player with tightly coupled state. If you split files, be careful about the circular dependency between state setters and effects.

### CSS body classes

Body classes are used to toggle visual states:
- `body.is-fullscreen` — darkened background for fullscreen mode
- `body.viz-milkdrop` — removes gradient background, shows milkdrop canvas at z-index 0, hides waveform canvas
- `body.cursor-idle` — hides the cursor (`cursor: none !important` on the body, its descendants and the range-slider thumbs). Only meaningful while `body.is-fullscreen` is also present, so nothing outside fullscreen is affected.

`is-fullscreen` and `viz-milkdrop` are managed by `useEffect` hooks in `App.tsx` keyed on the relevant state variables. `cursor-idle` is toggled by a timer inside the fullscreen effect: any `mousemove`/`mousedown`/`keydown` clears it and re-arms it, and it is set again after `CURSOR_IDLE_MS` (2.5s) of no activity.

### Settings save ALL state

The localStorage settings effect (the big `useEffect` near the end of App.tsx) serializes ~36 state variables. When adding new persisted settings:
1. Add the `useState` hook
2. Add the variable to the `settings` object inside the effect
3. Add the variable to the dependency array
4. Add it to the `initialSettings` loader at the top

Removing a setting means doing all four in reverse. The "Performance Saver" (`isPlaybackEcoMode`) toggle was deleted this way: it was a no-op duplicate of "Adjust Pitch", because speed is applied via `audio.playbackRate = speedPercent / 100` and `applyPreservePitch(audio, !adjustPitch)` — checked lets the pitch follow the rate, unchecked holds it steady. An old browser's `jellyfindsp.settings` blob may still contain an `isPlaybackEcoMode` key — nothing reads it, so it is harmless.

### No hot module replacement safety for audio nodes

The `AudioEngine` is created once via `useRef(new AudioEngine())`. If HMR fires, the old engine's nodes are orphaned. This is fine in dev since the page reloads cleanly, but be aware if you see stale audio graph errors during development.

## Common tasks

### Adding a new DSP effect

1. Add Web Audio node(s) in `AudioEngine` and wire them into the graph in `reconnectGraph()`
2. Add setter methods on `AudioEngine` (like `setLowPassFrequency`)
3. Add `useState` + `useEffect` in `App.tsx` to call the setter
4. Add UI controls in the left panel following the existing control card pattern
5. Add the state to the settings persistence effect

Speed and pitch are the exception: they are element-level (`audio.playbackRate` plus `preservesPitch` through `applyPreservePitch(audio, !adjustPitch)` — checked lets the pitch follow the rate, unchecked holds it steady), not Web Audio nodes, and there is no separate eco-mode flag — do not reintroduce one.

### Adding a new visualization mode

1. Add the mode to the `VizMode` type in `visualizer.ts`
2. Add a render method in the `Visualizer` class
3. Add a branch in `renderLoop()`
4. Add the option to the Mode `<select>` in the Visualization control card
5. Add any new settings to the milkdrop settings block

### Adding a new left-panel control card

Follow the existing pattern in `App.tsx`:
```tsx
<div className="control-card">
  <div className={`menu-head ${isExpanded ? 'expanded' : ''}`}>
    <h2 onClick={() => setIsExpanded(p => !p)}>Title</h2>
    <div className="menu-actions">
      <button type="button" className="reset-btn" onClick={handleReset}>Reset</button>
      <button type="button" className={isEnabled ? '' : 'off-btn'} onClick={toggle}>{isEnabled ? 'On' : 'Off'}</button>
    </div>
  </div>
  <AnimatePresence>
    {isExpanded && (
      <motion.div className="menu-content" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2, ease: 'easeOut' }}>
        {/* controls here */}
      </motion.div>
    )}
  </AnimatePresence>
</div>
```

## Build and run

```bash
# Development
npm install
npm run dev

# Type check (no emit)
npx tsc -b

# Type check without writing node_modules/.tmp build info
npx tsc -p tsconfig.app.json --noEmit

# Lint
npm run lint

# Build
npm run build

# Docker
docker compose up --build
```

`npm run build` runs `tsc -b && vite build`. The type check must pass for the build to succeed.
