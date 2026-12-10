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
  App.tsx                   ~2800 lines, contains ALL app state, all UI, all effects
  index.css                 All styles (~1300 lines), CSS custom properties, responsive breakpoints
  App.css                   Unused (empty or minimal)

  lib/
    audioEngine.ts          Web Audio API graph: source → mono sum → low-pass → phaser → analyser → master gain → destination
                            Uses AudioWorklet for the phaser (inline code string, no external files)
                            Exposes getWaveformData/getFrequencyData/getAnalyserNode/getAudioContext for the visualizer
    jellyfin.ts             Jellyfin API client: auth, library fetch, stream/image URL builders
    visualizer.ts           Visualizer class managing both waveform canvas and ASCII Milkdrop rendering

  components/
    Knob.tsx                Virtual rotary knob (pointer/touch drag, SVG ring indicator)
    RangeSlider.tsx         Dual-thumb range slider for min/max values (phaser freq range)
    Transport.tsx           Play/pause/skip/seek buttons
    FullscreenButton.tsx    Toggle fullscreen icon button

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
  the whole visualizer.
- **WebGL context loss is handled, not tolerated.** `watchContextLoss()` calls `preventDefault()` on
  `webglcontextlost` (without it the browser never restores the context) and drops every GL-owned
  reference; `webglcontextrestored` re-acquires the context, rebuilds the atlas/program and re-lays
  out a card that was mid-reveal. Butterchurn draws on its own offscreen context, so it gets its own
  pair of listeners and a preset reload on restore. `glLost`/`sceneLost` gate `renderMilkdrop`, a
  missing display context counts as a failed init (same exponential backoff as a missing CDN, and the
  visualizer is disposed with the attempt), and `renderLoop` wraps the frame in try/catch — an
  exception thrown inside a frame would skip the `requestAnimationFrame` at the end and freeze the
  background for the rest of the session.

The **preset queue** is the visualizer's live list, surfaced through `setPresetListener` (auto-cycle,
auto-ban and manual picks all notify). `getPresetNames()`
returns a **copy** on purpose: `presetNames` is spliced in place by the FPS auto-ban, and handing that
array to React state never re-renders. `App.tsx` windows it with `buildPresetWindow(names, index, 5)`
(5 before / current / 5 after, wrapping at both ends so the list height is constant), and a search box
filters the whole list — clicking any row calls `selectPreset(name)`, which restarts the cycle so the
preset you picked gets its full window. `presetSearch` is deliberately NOT in the persisted settings blob.

The auto-cycle measures **visible** time (`advancePresetCycle` accumulates rAF deltas, capped so a frozen
tab's single huge delta does not count, and `handleVisibility` resets the frame clock on return). A
`setInterval` fires in a background tab, so a wall-clock cycle rotated the queue through visuals nobody
saw and spent a manually-picked preset's whole window offscreen. The preset cooldown and the three-sample
FPS auto-ban get the same treatment: `handleVisibility` shifts `lastPresetChangeTime` by the hidden
stretch and clears `lowFpsCounter`, because samples taken before a hidden gap and after it are not a
consecutive run.

### State and persistence (`App.tsx`)

All application state lives in `App.tsx` via `useState` hooks. There is no global store.

- **Session data** (token, userId, serverUrl): persisted in `localStorage` under `jellyfindsp.session`.
- **User settings** (all DSP params, viz mode, viz params, expanded states): persisted under `jellyfindsp.settings`.
- **Queue**: persisted under `jellyfindsp.queue` + `jellyfindsp.queueServerUrl` (invalidated on server change).
- **Lifetime stats** (bytes streamed, songs played): persisted under `jellyfindsp.stats`.

The settings persistence effect saves ALL settings on ANY change — be mindful when adding new `useState` hooks that should or shouldn't be persisted.

### Fullscreen mode

A custom fullscreen toggle (not the browser Fullscreen API). Sets `body.is-fullscreen` class which darkens the background. The `.shell` (left+right panels) fades out via `fullscreen-hidden` class. A separate fullscreen waveform canvas fills the viewport.

### Caching system

Tracks can be pre-fetched as blobs and stored as Object URLs. Four cache modes control what gets pre-buffered (queue-only, queue+nearby, queue+nearby+random, none). Cache is pruned against a configurable MB limit using an LRU-like strategy with protected tracks.

## Gotchas and things to watch out for

### butterchurn CJS interop

The `butterchurn` npm package is a UMD module that wraps itself with `})(window, ...)`. Vite pre-bundles it via esbuild into an ESM wrapper, but the default export shape can vary:

- Direct ESM: `import('butterchurn').default` is the API object with `createVisualizer`
- Webpack UMD interop: `import('butterchurn').default.default` (double-wrapped — the inner webpack module has `__esModule: true`)

The current code in `visualizer.ts` handles both via `bcMod.default?.default ?? bcMod.default`. If you change the import path or bundler config, test that `createVisualizer` is still reachable.

### AudioEngine must be ready before butterchurn

`ensureMilkdropReady()` requires both `getAudioContext()` and `getAnalyserNode()` to return non-null. These are only available after `AudioEngine.setupForElement()` has been called (which happens when a track is first selected). If you call `ensureMilkdropReady()` too early (before any track has played), it silently returns without initializing.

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

### `dist/` directory permissions

The `dist/` directory is sometimes owned by root (from Docker builds). This causes `npm run build` to fail with EACCES. Fix with `sudo rm -rf dist/` before rebuilding locally.

### Docker layer cache with new dependencies

When adding new npm dependencies, Docker's layer cache may reuse a stale `npm install` layer that predates the dependency. This causes `vite build` to fail with "Rolldown failed to resolve import". Fix with `docker compose build --no-cache`. If the container is already running, either recreate it (`docker compose up --build --force-recreate`) or exec `npm install` inside the running container.

### App.tsx is monolithic

Nearly all app state and logic lives in `App.tsx` (~2800 lines). This is intentional for now — the team prefers keeping everything in one place for a music player with tightly coupled state. If you split files, be careful about the circular dependency between state setters and effects.

### CSS body classes

Body classes are used to toggle visual states:
- `body.is-fullscreen` — darkened background for fullscreen mode
- `body.viz-milkdrop` — removes gradient background, shows milkdrop canvas at z-index 0, hides waveform canvas

These are managed by `useEffect` hooks in `App.tsx` keyed on the relevant state variables.

### Settings save ALL state

The localStorage settings effect (the big `useEffect` near the end of App.tsx) serializes ~35 state variables. When adding new persisted settings:
1. Add the `useState` hook
2. Add the variable to the `settings` object inside the effect
3. Add the variable to the dependency array
4. Add it to the `initialSettings` loader at the top

### No hot module replacement safety for audio nodes

The `AudioEngine` is created once via `useRef(new AudioEngine())`. If HMR fires, the old engine's nodes are orphaned. This is fine in dev since the page reloads cleanly, but be aware if you see stale audio graph errors during development.

## Common tasks

### Adding a new DSP effect

1. Add Web Audio node(s) in `AudioEngine` and wire them into the graph in `reconnectGraph()`
2. Add setter methods on `AudioEngine` (like `setLowPassFrequency`)
3. Add `useState` + `useEffect` in `App.tsx` to call the setter
4. Add UI controls in the left panel following the existing control card pattern
5. Add the state to the settings persistence effect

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

# Lint
npm run lint

# Build
npm run build

# Docker
docker compose up --build
```

`npm run build` runs `tsc -b && vite build`. The type check must pass for the build to succeed.
