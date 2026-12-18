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
  App.tsx                   ~5600 lines, contains ALL app state, all UI, all effects
  index.css                 All styles (~2000 lines), CSS custom properties, responsive breakpoints
  App.css                   Unused (empty or minimal)

  lib/
    asciiFonts.ts           Families the device resolves (`document.fonts.check` + two `measureText` baselines); the
                            chosen id persists, an unresolvable saved id falls back to System monospace
    audioEngine.ts          Web Audio API graph: source → master gain → phaser → analyser → destination, with the
                            mono sum → low-pass → dry/wet mix path feeding the master gain in parallel
                            Uses AudioWorklet for the phaser (inline code string, no external files)
                            Exposes getWaveformData/getFrequencyData (8-bit, for the visualizer) + getFloatWaveformData/
                            getFloatFrequencyData (32-bit, for every level/spectrum measurement) + getAnalyserNode/
                            getAudioContext/isContextParked/ensureContext
                             adoptPlaybackSource/releasePlaybackSource/getPlaybackSourceKind route a decoded
                             AudioBufferSourceNode through the same chain (the iOS slow-speed route)
    audioBridge.ts          Worklet tap on the engine's analyser → three 1024-sample planes for the render worker,
                            batched on the audio thread; degrades worklet → poll → idle
    graphHealth.ts          The pure rule behind the app's DSP-bypass escape hatch: parked-context + 32-bit zeros +
                            advancing media clock for 3 s = bypass; a quiet song on a running context = never
    pitchStretch.ts         The WSOLA time-stretch: two-stage pitch shifter (class) + the AudioWorklet module source built
                            from that same class's toString() — the DSP has exactly one implementation
    pitchControl.ts         Which engines can act on `preservesPitch`, the pitch/stretch defaults, and the card notes
    bufferStretch.ts        The slow-speed source decision: which engine/rate/cache shape needs the decoded copy, the
                            buffer source's media position, the re-anchor tolerance, the memory cap, the card note
                            (the latency it prints is the engine's report, never a constant)
    bufferStretch.test.ts   Node contract for that gate: the three-state decision, the position math, the re-anchor
                            tolerance, the refusal and cap boundaries, and the processed-copy suppression (`routeAllowed`)
    biquad.ts               The RBJ biquad coefficients, in ONE place for the graph's `IIRFilterNode` and the software
                            render (low-pass, high-pass, Q, the clip guard) — the filter has exactly one definition
    phaserCore.ts           The phaser's two classes (`AllPassDelay`, `Phaser`) plus BOTH worklet-module builders:
                            the graph's AudioWorklet source and the software-render module source, each reading the
                            name its spliced source DECLARES (see the worklet gotcha)
    wav.ts                  16-bit stereo WAV encoder/decoder: the container the processed chunks are handed to the
                            media element in (and its Node-side round-trip test)
    softwareDsp.ts          The DSP as a function of samples: the same biquads, the same phaser, the same mono sum,
                            the same dry/wet blend, the same rate-stretch — rendering the graph's sound in JS
    bakedSong.ts            The processed-copy plan: chunk ranges in SONG seconds and where they land in the processed
                            stream, the media↔file mapping, the seek target, the lookahead/cap window, the swap
    bakedControl.ts         Who gets the route (`needsBakedRoute`), which route may own the element (`allowsBufferRoute`),
                            the element rate (`bakedElementRate`), and every sentence the cards print about it
    bakedPlayback.ts        The route itself: renders chunks, adopts them into the `<audio>` element at 1x, follows the
                            chunk grid, swaps to one whole file, publishes `window.__bakedRoute`
    bakedPlayback.test.ts   Route↔element contract on a fake element that PAUSES on a `src` write: the seam, the swap,
                            the discharged scrub, the play-intent veto, the published mapping
    processedRoute.ts       The façade over BOTH shapes of the processed copy (file / mesh): the mode decision, the one
                            playhead dispatch (`processedMediaSeconds` / `processedElementSeconds` / `processedSongSeconds`),
                            the mesh→file fallback, and the `__bakedRoute` facts
    processedRoute.test.ts  Which shape owns the element, and that the playhead never reads a stale mapping: mode, fallback,
                            mapping dispatch, the play-intent veto routed to the ACTIVE route
    ebml.ts                 EBML primitives (vint, the ECM float64, the never-empty `u*` payload) + Opus TOC packet accounting
    ebml.test.ts            Byte-level rows for those primitives, including the zero-payload refusal
    webm.ts                 The WebM writer: the init segment (Blink's id vocabulary) and clusters of Opus packets, with
                            contiguous cluster timecodes and the pre-skip pad
    webm.test.ts            A byte-walk of what the writer emits, against the ids Blink's own writer uses
    meshEncode.ts           The encoder config + the capability probe (`probeMeshSupport`): `isTypeSupported`,
                            `isConfigSupported`, `MediaSource`/`ManagedMediaSource`, the packet-duration rule, cluster packing
    meshEncode.test.ts      Node rows for that config/probe contract, the packet accounting, and the cluster timecode lattice
    meshPlayback.ts         The mesh route: ONE MediaSource timeline, clusters appended on `updateend`, `remove()` behind the
                            playhead, the tail-gated `endOfStream()`, the grow-only duration, the pad-aware mapping
                            (`media = (elementSeconds − padSec) × rate`) with the held playhead across a forward scrub,
                            the mesh↔element contract, `window.__bakedRoute`
    meshPlayback.test.ts    Route↔MediaSource contract on the injected fake engine (append serialization, the duration order,
                            the tail gate, the seek with NO `src` write, expressible-only position writes + the readback,
                            the clamp, the named refusals)
    testing/fakeMesh.ts     The engine-shape fakes those rows drive: MediaSource/SourceBuffer (the `closed`/`ended` duration
                            refusals, buffered ranges read out of the appended cluster bytes), AudioEncoder (`copyTo` vs
                            `copyToBuffer`, flush-driven delivery, a silent encoder), AudioData, a fake element that PAUSES
                            on a `src` write and CLAMPS a position write to its seekable ranges
    jellyfin.ts             Jellyfin API client: auth (password, Quick Connect, guest), library fetch, stream/image URL builders
    lyrics.ts               Jellyfin lyrics fetch + LRC parsing (all 4 payload shapes) + per-character reveal timings — no DOM
    lyricSplat.ts           The lyric-splat layout math: which grid cells carry a lyric character, at what density, in what
                            order. Pure and DOM-free so density/order/determinism are testable in Node
    render/                 Worker render scaffold (App.tsx does not use it yet): protocol.ts (message contract +
                            settings snapshot), shims.ts (worker window/document/Image/FakeAudioContext + texImage2D swap),
                            worker.ts (classic entry + timer pump), workerClient.ts (App-side façade, liveness watchdog,
                            restart budget, relay slot ring), capabilities.ts (the OffscreenCanvas/GL/SAB gate)
    visualizer.ts           Visualizer class managing the waveform canvas, ASCII Milkdrop rendering, and the lyric splat
    stretch.test.ts         Node contract for the WSOLA shifter: pitch, duration, level, texture, warble, the worklet
                            module's own bindings
    testing/fakeWebAudio.ts The graph harness the engine tests drive (connections, gains, lazy worklet params, the
                            browser-strict `disconnect(destination)` that throws)

  components/
    Knob.tsx                Virtual rotary knob (pointer/touch drag, SVG ring indicator)
    RangeSlider.tsx         Dual-thumb range slider for min/max values (phaser freq range, band pass edges).
                            `scale="log"` maps the track by ratio (value = min·(max/min)^position) — the
                            frequency sliders use it so 1 Hz and 25 kHz share a bar.
    Transport.tsx           Play/pause/skip/seek buttons
    FullscreenButton.tsx    Toggle fullscreen icon button
    LyricsCard.tsx          Left-panel control card for the lyrics mode (density, sweep order, On/Off, live line + progress)

  types/
    butterchurn.d.ts        Type declarations for butterchurn/butterchurn-presets (UMD packages lack ESM types)
    diagnostics.d.ts        `window.__bufferRoute`: the decoded-buffer route's live facts, published by App.tsx for
                            the app-level probes (the Speed card's claims come from the same render)

public/
  manifest.webmanifest      PWA manifest (standalone, theme/background colours, 192/512 + maskable icons)
  sw.js                     App-shell service worker: offline launch + CDN butterchurn caching. Never touches media.
  icons/                    icon-192/512.png, icon-maskable-192/512.png, apple-touch-icon (180/167/152), artwork-512

dsp-stretch-probe.html      Device + browser rig for the time stretch: element stretch vs worklet stretch vs the
                            decoded-buffer source, plus the 10 `software …` rows that measure the software render's
                            OWN bytes (no graph, no audio device — they run on a phone), measured at the engine's
                            analyser (build input, see Gotchas)

scripts/
  gen-icons.py              Regenerates public/icons/*.png from scratch (needs Pillow): `python3 scripts/gen-icons.py`
```

## Key architectural decisions

### AudioEngine (`lib/audioEngine.ts`)

The engine builds a Web Audio graph: `HTMLAudioElement → MediaElementSource → [DryGain] → MasterGainNode → [pitch-stretch stage: StretchBypass | StretchNode → StretchWet] → StretchOut → [Phaser AudioWorkletNode] → AnalyserNode → destination`, with the filtered path feeding the master gain in parallel: `MediaElementSource → ChannelSplitter → MonoSum (Gain 0.5) → [BandPass low edge: HighPass IIRFilterNode] → LowPass IIRFilterNode → ChannelMerger → LowPassMix Gain → MasterGainNode`. Every optional stage is a dry/wet crossfade pair, never an addition.

- The phaser is implemented as an inline AudioWorklet processor (string blob, no external file).
- The low-pass node is rebuilt whenever cutoff, band edges or Q change. Toggling the filter (and the clip guard) is a **dry/wet crossfade** (the Resonate-off state; see the Resonate bullet below): `reconnectGraph()` ramps the dry gain and the `LowPassMix` gain against each other at **one context time with one rate constant** — filter off = dry 1 / wet 0, filter on unguarded = 0 / 1, filter on with the clip guard = 0 / 0.82, bypass engaged = 1 / 0. Ramping only the wet gain is what made the filter inaudible: `MediaElementSource → MasterGain` at unity is the whole unfiltered song, so enabling the filter *added* a band-limited copy to it (measured: >2 kHz energy share 0.914 with the filter off and 0.914 at 55 Hz in Chromium, 0.910 → 0.910 on iPhone Safari; summed level 1.82, 2.64 peak on coherent bass). After the crossfade the same measurement reads **0.914 → 0.035**. The dry branch is therefore a `GainNode`, never a direct `MediaElementSource → MasterGain` edge — a bare edge cannot be ramped to silence.
- The mono sum is **0.5**, not unity: `ChannelSplitter → MonoSum` adds L+R, so coherent (identical) channels double, and the doubling sits *before* the filter's attenuation. Unity summing put 0 dBFS coherent bass at 2.64 at the destination with the app defaults; halved it arrives at 0.82 (measured peak 0.367 for a 0.5-amplitude 40 Hz tone with the guard on, 0.5 with the filter off).
- The filter stage has **two shapes** (`filterMode`): `lowpass` is the single cutoff; `bandpass` wires the low edge as a **high-pass in series in front of** the low-pass (which is then the high edge). `rebuildLowPassNode()` owns both shapes and always drops the biquads it is replacing, so an edge change cannot leave a stale filter feeding the merger.
- **Resonate is a third state of the same dry/wet pair, not a third gain node.** Off = the crossfade above (the filtered copy replaces the song). On = the filtered copy mixed ON TOP of it: dry 0.5 / wet 0.5 (wet 0.41 with the clip guard). The pair is normalized because dry 1 + wet 1 is the 1.82 level / 2.64 coherent peak this file documents as the original defect — the blend reaches 0.91 coherent guarded, 1.0 unguarded, filter off 1.0, bypass 1.0. `getFilterConfig()` reports what the graph carries after every clamp, so the card's numbers are the graph's numbers.
- **The band edges are clamped 1 Hz – 25 kHz and under Nyquist** (`clampFilterEdges`, exported and used by the card, like the lyric-density rule). The floor is 1 Hz, not 0: the RBJ biquad at `f0 = 0` has `alpha = 0`, so its denominator is `(1 - z^-1)²` — a **double pole on the unit circle** — with a numerator of all zeros. A 0 Hz edge is not a wide band, it is silence riding on a marginally unstable pole. The low edge is also kept under the high edge (a band whose edges cross is silence).
- **Every number the filter consumes is checked at the door** (`finite()`), and a biquad whose coefficients are not finite is replaced by the pass-through. `clamp(undefined)` and `clamp(NaN)` are NaN, and `createIIRFilter` with a NaN coefficient **throws in the browser** — which the App prints as "Playback failed" on every selection. That is why `setupForElement` normalizes its options (`filterMode`/edges/Q/cutoff) instead of trusting the caller.
- `setupForElement(audio, options)` wires the graph for a given `<audio>` element, reusing the existing
  `MediaElementAudioSourceNode` rather than calling `createMediaElementSource` again — that call is only legal
  once per element per context for the life of the page. **There is no iOS-shaped wiring any more:** the old
  "transcoded on iOS skips every filter" branch is gone (it is what made the DSP inaudible there), and the
  `EngineOptions.isIOS` / `isTranscoded` fields the App still passes are unused by the engine. What the graph
  does on iOS is decided by `setDspBakedInPlace(true)` (below) and by `forceBypass`, nothing else.
- **`setDspBakedInPlace(true)` — the graph is a pass-through, the bytes carry the DSP.** When the app is
  playing a software-rendered copy (`src/lib/bakedPlayback.ts`), the graph keeps exactly two jobs: the master
  gain (the volume, which the element's own `volume` handles — see the baked-route section) and the analyser the
  visualizer reads. `reconnectGraph()` treats `bakedInPlace` like `bypassEngaged` in **every** stage predicate
  (filter, stretch, phaser), `applyDspRoute` routes the master gain straight to the analyser, and
  `setDspBakedInPlace` **releases an adopted decoded source on its way in** (an adopted decode next to the
  element's processed copy is two songs at once). `getFilterConfig()` reports `baked: true` so the cards'
  numbers are still the graph's numbers.
- `ensureContext()` creates the `AudioContext` without a media element so the visualizers can render before the first track is selected; `setupForElement()` reuses it.
- `attachStateWatch()` is installed from both `setupForElement()` paths as well as from `ensureContext()`, so the resume watch exists in waveform mode too (`ensureContext()` is only reached through the milkdrop visualizer). `setResumeIntent()` plus `context.onstatechange` then re-resume an AudioContext a mobile browser suspended while the page was backgrounded, and `resume()` catches a blocked-autoplay rejection so it cannot escape as an unhandled rejection. The intent comes from `App.tsx`'s `playIntentRef` (set by the play paths, cleared by an explicit pause/logout/terminal end) and NOT from `isPlaying`: the element fires `pause` for OS interruptions too, and an intent that followed that would leave the context suspended after the call/Siri/alarm ends — the song continues, silently. `needsResume()` accepts both `suspended` and WebKit's `interrupted`; `closed` is terminal.
- Speed and pitch are **not** Web Audio nodes: `App.tsx` sets `audio.playbackRate` through
  `applyPlaybackRateAndPitch(audio, bakedElementRate(bakedLive, effectiveRate), preservePitch)`, where
  `bakedElementRate` is **1x while the processed copy is in the element** (the slowdown is in the bytes) and
  `effectiveRate` everywhere else, and `preservePitch = stretchActive ? false : !adjustPitch` — "Adjust Pitch"
  checked means the pitch is allowed to follow that rate, unchecked holds it steady, and while the worklet stretch
  is in circuit the element *must* resample (see "Time stretch"). The master gain is the volume, except while the
  processed copy is in place: then the level rides on `audio.volume` (see the processed-copy section).
- Targeted disconnects are defensive: `safeDisconnect(from, to)` wraps every `AudioNode.disconnect(destination)` request (see the Gotcha about the browser throwing).

**`preservesPitch` is a no-op on iOS, so the switch is not offered there.** Measured on iPhone 18.7.8 / Safari 18.7.8 (five probe runs): with `preservesPitch = false` written on the element — the probe's `elementPitchProps` reports `{preservesPitch:false, webkitPreservesPitch:false, mozPreservesPitch:false}` — the 220 Hz fixture stays at **220.2 Hz** with autocorrelation clarity 0.94 at 0.6×, where the rate implies 132 Hz. That build's element has **no** `webkitPreservesPitch` at all, and that is the property its pitch-preserving playback acts on. Blink honours the write (220.5 → 132.4 Hz at 0.6×), so the control lives only where a browser can act on it: `src/lib/pitchControl.ts` decides (`offersAdjustPitch(readPitchCaps())`, computed once per session), and the Speed card renders the checkbox **or** the `.control-note` explanation in the same slot. The `adjustPitch` setting stays persisted, so a visit from a capable device keeps its choice. `isAppleTouchDevice` carries the iPad trap: iPadOS 13+ asks for the desktop site, so its UA says `Macintosh` and `navigator.platform` stays `MacIntel` — `maxTouchPoints > 1` is the tell, and a Windows touch screen (`platform: 'Win32'`, 5 points) keeps the checkbox. Proved in Chromium with the device's answers overridden (`/tmp/opencode/pw/probe-pitch-toggle.cjs`, 5 cases green; on the build without the rule the iPhone and iPadOS cases show a checkbox and no explanation) and on the device by the rows `PITCH is held at …x (Adjust Pitch OFF)` (passes at 1/0.9/0.7/0.6/0.5×) and `PITCH follows the rate at 0.6x (Adjust Pitch ON)` (fails by construction on iOS, and the row text says so).

- Exposes `getAnalyserNode()`, `getAudioContext()`, `getWaveformData()` and `getFrequencyData()` — the
  8-bit windows the Visualizer draws with — plus `getFloatWaveformData()` / `getFloatFrequencyData()`
  (the 32-bit taps, `getFloatTimeDomainData`/`getFloatFrequencyData`) and `isContextParked()`. Every
  judgement about *whether audio is flowing* uses the float taps: the byte window quantizes to
  1/127 (see "The analyser's 8-bit window is a quantizer").

### Time stretch — the WSOLA worklet (`src/lib/pitchStretch.ts`, the engine's stretch stage, the Speed card)

Slowing the song below 1x asks the *browser* for a pitch-preserving stretch, and iPhone 18.7.8 / Safari 18.7.8
granulates it (awake-screen device run on a 220 Hz tone at 0.6x: pitch held 220.2 Hz, **median slope 0**, ~21k
slope spikes per second, mean zero-crossing period 4.55 → 0.89 ms, jitter 1.76, 6–12 of 45 frames silent). A zero
median slope beside 20k spikes a second is a stepped signal — flat plateaus with hard edges — and that is the
texture the ear hears as granulation. Blink has no such defect (period 4.55 ms, jitter 0.0025, 0 spikes at every
rate). The worklet shifter reaches Blink's result on both engines **without asking the browser for a stretch at
all**: the element runs at `rate` with `preservesPitch = false` (the cheap, wave-continuous, pitch-following
resample) and the shifter applies `alpha = 1 / rate`, which puts the pitch back with the duration untouched.
Switch: "Time Stretch" in the Speed card, persisted as `pitchStretchEnabled`, default **off**
(`PITCH_STRETCH_DEFAULT` in `src/lib/pitchControl.ts`) — Blink is already clean, so the cost (pipeline latency,
~93 ms) is the user's call.

- **Two stages, individually rate-unequal and exactly rate-neutral in composition.** A worklet consumes exactly
  what the graph hands it (128 samples in, 128 out), and a duration-preserving pitch shift by `alpha` needs
  `alpha` input samples per output sample, so a **single-stage** shifter starves: an 8192-sample lookahead empties
  in 0.26 s of play at 0.6x (`/tmp/opencode/rate-budget.mjs`). Stage A (WSOLA stretch by `alpha`) produces
  `128 * alpha` mid samples per quantum; stage B (linear resample of the mid buffer at stride `alpha`) consumes
  exactly that. Net: one raw sample in per output sample out — the graph contract holds, duration unchanged,
  pitch × `alpha`.
- **The analysis hop is a counter; the period snap is a read offset.** `analysisPos` advances by exactly
  `synthHop / alpha`, and the frame is read from the lattice near it. Taking the hop *from the snapped position*
  makes the material each frame spends depend on the pitch period, and the pitch factor becomes that lattice:
  165.5 Hz at 0.6x where 220 is the target, 22 mid-buffer underruns, rms wandering 0.22–0.31 against the
  fixture's 0.354.
- **Frames live on `start(k) ≡ start(k−1) + synthHop (mod period)`.** The Hann crossfade blends
  `raw[start(k−1) + synthHop + i]` with `raw[start(k) + i]`, so continuity needs the hop to be the synthesis hop
  **plus a whole number of periods**. Quantizing the frame START to a plain period grid — the obvious reading of
  "snap to the period" — does not satisfy that: with `synthHop` 1024 on a 363.6-sample period the hops land on
  1024/2048/3072 while the ratio asks for 614, and the output pitch drifts to 235 Hz at 0.6x, 205 at 0.7x, 187
  at 0.5x. Anchoring the quantization on the previous frame's real start
  (`frameStart + synthHop + round((ideal − that) / period) * period`) gives hops 660/296 averaging 614: the hop
  jitters by whole periods, the pitch does not move. Geometry (`STRETCH_GEOMETRY`): frame 2048, synthHop 1024
  (50% overlap, so the Hann crossfade is constant-power), ring 32768, latencyFrames 2 ⇒ ~93 ms nominal, which
  `getPitchStretchLatencyMs()` reports and the card's note prints (never a constant from a comment).
- **A weak period estimate means no snap.** `estimatePeriod` accepts a normalized autocorrelation above 0.4 over
  the 48 Hz–1 kHz fundamental range; below that `period` is 0 and `fillFrames` uses the plain analysis hop, which
  keeps the rate budget true. Snapping to a period the signal does not have is what produces the warble. Unity
  (`|alpha − 1| < 0.001`) is a **bit-exact pass-through**, and a ratio change needs no re-priming: stage A's
  consumption and stage B's consumption of its product move together, so the buffers keep their level across a
  mid-song knob move (dropping the mid buffer to "clean the geometry" is what made the sweep drop out).
- **The engine's stage is the same crossfade shape as the filter pair.** `masterGain → stretchBypass →
  stretchOut` carries the song; `masterGain → stretchNode → stretchWet → stretchOut` carries the stretched copy;
  `stretchOut` feeds the phaser, and `reconnectGraph()` ramps the pair (off: bypass 1 / wet 0; on: 0 / 1) at the
  same context time and rate constant as the dry/wet filter pair. Two consequences the engine tests pin: the
  bypass wiring's `masterGain → analyser` edge must be dropped **only once a stage route to the analyser
  exists** — left in place it feeds the analyser (and the speakers) an unprocessed copy in parallel with the
  processed one, which is the low-pass defect in a new place — and `forceBypass` walks over the *whole stage*,
  not just the worklet inside it. `processorerror` on the stretch node drops the node, opens the bypass and
  reconnects the master gain to the analyser: a dead worklet in the middle of the graph is silence forever with
  the transport, the visualizer and the OS all reporting music playing.
- **The App gates the stage on `pitchOffer.offered`.** iPhone/iPad Safari ignores every `preservesPitch` write,
  so its element output is *already* pitch-held; feeding that to the shifter would sharpen the pitch by `1 / rate`
  instead of restoring it. `stretchActive = isPitchStretchEnabled && pitchOffer.offered` drives the engine
  setters, the `setupForElement` options and the card row, so a stored `pitchStretchEnabled: true` carried over
  from a desktop visit never reaches the element on iOS (case D of `/tmp/opencode/pw/probe-stretch-app.cjs`).
- While the stretch is active the element runs `preservesPitch = false`: **one** computation
  (`preservePitch = stretchActive ? false : !adjustPitch`) feeds all four element sites (`applyPlaybackRateAndPitch`
  in the element effect, `handleSelectTrack`, `startPlayback`, `resumeBufferedPlayback`), and the element effect's
  deps are `[effectiveRate, preservePitch]`. Asking the browser to hold the pitch while the shifter restores it
  stacks two stretches.

Measured in Node (`src/lib/stretch.test.ts`, 18 rows) and in **real Chromium** (`/tmp/opencode/pw/probe-stretch-page.mjs`
against `dist/dsp-stretch-probe.html`, 35 rows green — the 31 DSP rows plus the 4 `mse …` rows — warnings captured): DFT peak 220 Hz at 0.9/0.7/0.6/0.5x,
zero-crossing period 4.53–4.55 ms, jitter 0.0013–0.0017 (Blink's own pitch-preserving stretch measures 0.0025 on
the same fixture), median slope 0.00781, **0** slope spikes, AM depth 0.0000, rms 0.353 on the fixture's own
level, peak 0.5000 (no clipping), 1.5x back down to 218.6 Hz, unity bit-exact, 0 mid-buffer underruns, and
`hasPitchStretchNode()` true with the ratio tracking the Speed. App-level proof
(`/tmp/opencode/pw/probe-stretch-app.cjs`, 4 cases green, 3 of them red on the pre-stretch build): at 60% with
Time Stretch on the element reports `playbackRate 0.6` + `preservesPitch false` on all three properties,
unchecking hands the pitch back and persists, Speed off runs at 1x, and the iPhone shape keeps
`preservesPitch true` with the row absent.

### The shifter's INPUT is the iOS problem — the decoded-buffer route (`adoptPlaybackSource`)

Two device runs on iPhone 18.7.8 / Safari 18.7.8 (48 kHz context, 32-bit tap, 45 frames per window, pump health
green) settle the question of what the app can do about slow Speed on iOS:

- **The element's own output at `rate < 1` is stepped.** Pure 220 Hz tone, Adjust Pitch OFF: median slope **0**
  with **8,829 / 16,753 / 8,592** slope spikes per second at 0.7/0.6/0.5x, zero-crossing period 4.55 ms →
  **2.81 / 1.29 / 0.60 ms** with jitter 3.11 / 1.44 / 2.42, and 6–14 of 45 frames silent. Autocorrelation still
  reports 220.2 Hz (clarity 0.92–0.945) and the click train stretches 252 → 360 / 432 / 527 ms, so the pitch and
  the duration are held — the *texture* is plateaus with hard edges. Peak 0.75 with the level **falling**
  (rms 0.214 → 0.168 → 0.154), and coherent 40 Hz bass at the app defaults peaks 0.359 at 1/0.6/0.5x: granulation,
  not clipping. `preservesPitch = false` stays inert (pitch 220.2 where 132 is implied, all three properties
  written false).
- **WSOLA fed from that signal inherits the defect.** Same device, the probe's worklet rows: AM depth
  **0.1962 / 0.6042 / 0.8119 / 0.7366** at 0.9/0.7/0.6/0.5x (Blink's shifter on the same fixture: **0.0000**),
  zero-crossing jitter 0.27–0.52, slope spikes 58–2,034/s, pitch 399 / 458 / 537 / 517 Hz where 220 is the target.
  The shifter's period estimate locks onto the **grain**, because that is the periodicity the input actually has.
- **A decoded buffer source is the input the shifter needs.** `AudioBufferSourceNode` at `playbackRate = r`
  resamples linearly: Chromium measures pitch 132.0 Hz at 0.6x and 110.0 at 0.5x (= 220 × r, exactly the resample),
  jitter **0.0005 / 0.0003**, **0** slope spikes, AM depth **0.0000**, peak 0.5000. With the stage on top of it:
  **220.6 Hz at 0.6x and 220.3 at 0.5x**, period 4.53/4.54 ms, jitter 0.0012/0.0018, AM 0.0002/0.0000, peak 0.4999.
  That is Blink's clean result, obtained **without asking any browser for a stretch**.

So the engine accepts any source node at the graph entry: `adoptPlaybackSource(node)` moves **both** entry points
(the dry-branch `GainNode` and the channel splitter) to the new node, and the element's own edges are **muted, never
unplugged**: `element → elementMuteNode (gain 0) → {dry, splitter}`. Two rules, both measured:
`liveRoutesFrom(element, destination) === 0` — an audible element edge is the two-songs-sum defect — and the element
must keep a **path** to the graph, because a media element routed into Web Audio is pulled by the audio renderer and
an element whose source node feeds nothing is not pulled. Measured in Chromium with the app's own graph
(`/tmp/opencode/pw/probe-buffer-app.cjs`): unplugging the element left it `paused: false, readyState: 4` with its
**media clock frozen at the adoption instant** — 0.00 s advanced in 2.00 s wall at 0.6x — which freezes every
consumer of the playhead (labels, scrubber, lyric clock, OS position state, the buffering pause, every end check).
With the silent branch in place the same row measures 0.602, and the row asserting "the element reaches BOTH entry
points, at audible level 0.0" is green in every DSP state (filter on/off, phaser on/off, stretch on/off, bypass
engaged). `releasePlaybackSource()` hands the graph back;
`getPlaybackSourceKind()` says which one is live. `setupForElement()` releases (a selection owns the element
route — a stale decode must not sing under the new song) and `disconnect()` clears the reference. Because the
adoption moves the *entry* edges, the adopted source inherits everything downstream: the dry/wet filter crossfade,
the stretch stage, the phaser, the analyser, the mono-sum 0.5 ceiling. 12 rows in `src/lib/audioEngine.test.ts`
assert exactly that: the buffer reaches analyser/filter/destination, **zero audible** element level while adopted with
the element's paths intact, no route around the filter, coherent 0 dBFS bass under 1.0, the route passes the
`pitch-stretch` node when Time Stretch is on, release restores the element (and tears the mute down with it, so the
graph does not grow a silent branch per adopted song), adoption is idempotent, a superseded decode leaves the graph,
and a `setupForElement` kills a stale adoption. Rig rows: the probe's `buffer …` rows
(`/tmp/opencode/pw/probe-stretch-page.mjs`, 39/39 green in Chromium, incl. the 10 `software …` rows, the 4 `mse …` rows and the 4 `mesh opus/webm …` rows) — and on iOS they are the go/no-go for the
App-side buffered playback.

**Open device question — CLOSED by the 2026-12-14 device run (see "The processed copy on the device,
measured"):** the element path read **231.6 Hz** at 1x with the stage engaged in unity (+5.3%), and the buffer
path on the same device read **220.0 Hz, drift −0.00%**. So the stage is exact on WebKit and **WebKit's element
path is the sharp one**. Every iOS pitch claim therefore comes from the rendered bytes or from a decoded buffer,
never from the element with the stage in circuit.

### The processed copy — the route that bakes the DSP into the bytes the element plays

`src/lib/softwareDsp.ts`, `src/lib/bakedSong.ts`, `src/lib/bakedControl.ts`, `src/lib/bakedPlayback.ts` — and the
mesh shape of the same copy (`src/lib/meshPlayback.ts` + `src/lib/webm.ts` + `src/lib/ebml.ts`) behind the façade
`src/lib/processedRoute.ts`, which decides the shape and owns the one playhead dispatch. Measured
app-level proof: `/tmp/opencode/pw/probe-baked-app.cjs` (6 cases, all green) on the iPhone shape.

**Why it exists.** Three device measurements, all in this file: iPhone Safari renders the Web Audio graph only
while its `AudioContext` runs (the awake-screen device run below logged 8 `suspend → resume → playing` pairs in
one probe window), it ignores every `preservesPitch` write, and below 1x its own pitch-preserving stretch
**granulates** (median slope 0 beside ~21k slope spikes a second). The WSOLA stage cannot fix that: fed from the
granulated element it locks onto the grain (pitch 399–537 Hz where 220 is the target, AM depth 0.19–0.81). So on
Apple-touch devices the app **renders the DSP into bytes** and the media element plays the result at 1x.
Consequences the visitor gets: one audible source, the OS controls follow the element that is making the sound,
the filter/phaser/stretch survive every context suspension, and locked-screen playback is the browser's normal
media-element playback — not a graph the OS is free to stop serving.

- **The render is the graph's own DSP, not a second implementation.** `biquad.ts` is the single source of the RBJ
  coefficients for the `IIRFilterNode` *and* the software filter; `phaserCore.ts` holds the phaser's two classes and
  builds BOTH module sources (the graph's AudioWorklet module and the software render's), so the phaser you hear in
  the graph and the phaser in the bytes are the same code; `softwareDsp.ts` runs the mono sum 0.5, the dry/wet
  blend, the clip guard and the WSOLA shifter over samples. `src/lib/testing/dspMeasure.ts` is the instrument the
  Node tests and the probe pages share. Rig rows: 10 `software …` rows in `dsp-stretch-probe.html`
  (`probe-stretch-page.mjs`, 39/39 green in Chromium): pitch 220.5 Hz at 0.6x/0.5x, unity **bit-exact**
  (maxAbsDiff 0 over 17 640 samples), chunked == whole over 75 775 samples, peak 0.5000, AM depth ≤ 0.0001,
  phaser band spread ×2.75, render cost finite.
- **One mapping, in `bakedSong.ts`:** `media = chunk base + element seconds × rate`. The processed file is
  `1 / rate` longer than the song, so every consumer of the playhead has to convert: `App.tsx` keeps
  `readMediaTime` (the app's playhead), `readElementTime` (the element's own file position) and
  `writeMediaTime` (delegates to the route's `seekTo`), `getAuthoritativeDuration()` uses the baked song's length,
  and the element's rate is `bakedElementRate(processedRouteLive(), effectiveRate)` at **all four** element sites.
  A closed-over rate in a mount-only listener is the first render's rate, so liveness is read from
  `processedRouteLive()` — the façade's own fact, covering BOTH shapes (the file route's `isBakedRouteLive()`
  and the mesh's `isMeshRouteLive()`) — never from a render's snapshot.
- **The element runs at 1x, always, on this route** (measured: every playhead sample reads
  `elementRate 1`, on the chunk grid and on the whole file), and the **volume rides on `audio.volume`**: the
  render is built with `volume: 1`, and the graph's master gain is pinned to unity while the route is live.
  Baking the volume and then scaling the file is the square of the setting; a master gain inside a graph Safari
  has suspended applies nothing at all.
- **Chunk plan:** first chunk 1.5 s of song (fast start — the cold-start queue is that chunk ALONE, so the
  visitor hears audio before the lookahead exists), then 6 s chunks, a 12 s lookahead, and a 900 s processed
  memory cap. When the whole song fits the cap, the route builds **one** processed file and swaps to it: gapless
  for the rest of the song, and the only seam the listener pays is the first one.
- **A `src` write PAUSES the element. Every adoption on this route is one** (the seam, a scrub onto a chunk that
  is not loaded, the whole-file swap). On this route the media clock is the only thing that calls `pump`, and the
  seek path never calls `play()`, so an adoption that silences a playing element stops the clock, stops the pump
  and leaves the song silent with the transport showing "playing". The rule: **read the play state BEFORE the
  write** and hand a playing element its play back; a visitor-paused player stays paused (`canPlay` is the App's
  veto — a pause press, a new selection, a sign-out — and the route never overrides it). `seekTo` records the
  seek **and the play state it was asked from** (`owedSeekPlays`), and the render that lands the chunk discharges
  both. The scrub symptom this exists for: a scrub onto un-rendered song seconds left the element **paused**, the
  playhead frozen, the media ratio 0 (`probe-buffer-app` case D). `src/lib/bakedPlayback.test.ts` drives a fake
  element that pauses on a `src` write and pins all of it (red on the build without the seek discharge).
- **The seam, measured (not assumed):** 12 playhead samples crossing chunk 0's end read
  `m1.37 e2.28 b0c → m1.50 e2.53 b0c → m1.64 e0.23 b1.5c` — the element's file position resets, the playhead does
  not. Median per-step rate 0.594–0.996 at the asked Speed, 0 backwards steps, 0 jumps, at most one paused sample
  per seam, lag 0.035–0.467 s per window, and 0.014–0.05 s across the whole-file swap. **The measurement rule this
  forced:** measure every ratio over the page's own `performance.now()` delta (`page.evaluate` is queued behind
  rendering, so a nominal 250 ms step is a 320 ms step and a naive ratio invents a 28% speed error); take the
  **median** per-step rate, not the window average, so a seam's frozen step is not charged against the Speed; and
  report the lag and the paused sample count next to it, so the seam's cost is named and bounded instead of
  smeared into the Speed.
- **The route owns the element on the device it applies to, in every state of its build**
  (`allowsBufferRoute` in `bakedControl.ts`, fed to `planBufferStretch` as `routeAllowed`): the decoded-buffer
  route returns only when the render **refused** this song. Both routes take the graph's entry and drive the
  element, and `watchBufferStretch` runs on `timeupdate` — so while the render is arming, a decode adopted for the
  same song plays the song *under* the processed copy that is about to take the element. Measured on the pre-gate
  build: the Speed card read `data-playback-source="baked"` with `data-buffer-stretch="arming"` at the same time
  (`probe-buffer-app` case A, red there, green now: `source "baked"`, `stretch "off"`, plan
  `active:false, eligible:false, needsRoute:true` with the reason naming the rendered route). Cache mode Off is
  **not** a refusal on this route — the render builds from the bytes the app streams — so the decoded copy's
  "Set Cache mode above Off" note is suppressed there (case C): telling a visitor to change a switch the app no
  longer needs is a false instruction.
- **What the cards say.** `data-baked` is the ROUTE's status and every DSP card carries it; the `.control-note`
  is per-effect and is printed only for an effect that is on (`bakedCardNote(status, bakedNeeded && isPhaserEnabled)`)
  — a card for an effect that is off must not claim the route for it. The Speed card's note names the price with
  the route's own latency, never a constant.
- **Diagnostics for the probes:** `window.__bakedRoute` (`src/types/diagnostics.d.ts`) publishes the plan, the
  chunk grid, the rendered indices, the swap state, the play intent, the shape the mapping uses, and
  `liveMedia()` — the playhead at this instant, which is what a probe must sample (a `mediaSeconds` snapshot
  series measures React's cadence, and an adoption that publishes a new base on the next render reads as a jump
  the listener never heard).
- **Proof (this build).** `npm test` 316 rows. App-level Chromium: `probe-baked-app.cjs` 6/6 (A one processed copy
  at element 1x with the playhead in song seconds and the OS told `duration 20`; B the desktop shape sees none of
  this machinery; C Speed off with only the filter on bakes the filter too; D the seam and the swap hand over with
  no reconnect, no end and no extra stream request; E a scrub to 60% lands on 12 s of SONG on the LIVE shape's
  mapping — on the mesh that means the playhead holds 11.98 s while the element sits at 1.03 s, the timeline fills in
  ~0.3 s, the element lands at 20.05 s, and the scrub writes no `src` at all; F
  pause parks the copy and Play resumes the same bytes with 0 extra requests), `probe-buffer-app.cjs` 7/7,
  `probe-stretch-app.cjs` 4/4, `probe-filter-app.cjs` 6/6, `probe-silentwatch-app.cjs` row A,
  `audit-playback/run.cjs` 6/6, `probe-page.mjs` 29/29, `probe-stretch-page.mjs` 39/39, `probe-mesh-scrub.cjs`.
- **Device-only, still unmeasured:** the listening A/B (Speed 50–60% with the filter and the phaser on), and
  locked-screen behaviour. The device rig is `dsp-stretch-probe.html`; its `software …` rows measure the
  material this route plays, and they ran on iPhone 18.7.8 / Safari 18.7.8 (see the section below).

### The processed copy on the device, measured (iPhone 18.7.8 / Safari 18.7.8, `dsp-stretch-probe.html`)

The rig's 10 `software …` rows measure the bytes the route hands the element (`tap rendered-bytes`, the
definitions in `src/lib/testing/dspMeasure.ts`, no graph and no audio device — which is why they run first on a
phone). Device run on the deployed bundle: context 44100 Hz, `AudioWorkletNode` present, `topology dsp`.

- **10/10 software rows pass on the phone.** 0.6x / 0.5x / 1.5x on a clickless 220 Hz tone: pitch **220.5 Hz**
  (clarity 0.902–0.903), period **4.54 ms**, jitter **0.0018–0.0021**, median slope **> 0**, slope spikes
  **0/s**, AM depth **≤ 0.0001**, rms 0.3536, peak **0.5000**. Unity is **bit-exact** (maxAbsDiff 0 over 17 640
  samples), and the chunked render equals the whole-file render **exactly** (max diff 0, length diff 0 over
  75 775 samples). Band 200–1000 Hz on rendered noise: rumble **×0.0078**, middle **×0.707** (amplitude 0.841),
  top **×0.0018**. Resonate blend on 0 dBFS coherent 40 Hz bass: peaks **0.8009 / 0.7711 / 1.0000** at blend
  0 / 0.5 / 1 with the guard on — never above full scale. Phaser band spread **×2.75**, peaks 0.268 → 0.7033.
  So on WebKit, the material the element plays has Blink's numbers: pitch held, waves continuous, no grain,
  no clipping.
- **The render cost on the phone is 63.8 ms per audio second** (5 s of stereo through the app's own DSP shape at
  0.6x — low-pass + guard + blend 0.5 + phaser + WSOLA — rendered in 319 ms). The route asks for that work
  **ahead of the playhead**: the first chunk is 1.5 s of song (≈ 96 ms of render, which is the price of the
  "processing delay is acceptable" trade), a 6 s chunk is ≈ 0.4 s, and the lookahead window is 12 s. On this
  device the renderer outruns playback by a wide margin.
- **The decoded-buffer rows pass on the device** (`buffer 0.6x resample alone` 132.0 Hz, jitter 0.0005, 0 spikes,
  AM 0.0000; `buffer + worklet 0.6x` 220.6 Hz, period 4.53 ms, jitter 0.0013, AM 0.0002, peak 0.4999; same at
  0.5x) — the route the plan suppresses is itself healthy, which is why the suppression is about ONE source and
  not about the buffer being bad.
- **The element path fails in exactly the way this route exists to avoid**, and the rows say why the stage stays
  out of it: `element 0.6x` AM depth **0.5444** (the granulation); `worklet stretch 0.6x` fed from that element
  reads pitch **358.8 Hz** with period 2.81 ms, 1526 slope spikes/s and AM depth **0.7538** — the shifter locks
  onto the grain, because that is the periodicity the input has; 0.5x reads 435.7 Hz / AM 0.6324; 1.5x reads
  153.4 Hz.
- **The open question in "The shifter's INPUT is the iOS problem" is closed by this run.** `worklet at 1x
  passes the signal through` on the element path reads **231.6 Hz** (+5.3%), while `buffer at 1x through the
  stage at unity` reads **220.0 Hz, drift −0.00%**. The stage is exact on WebKit; **WebKit's element path is the
  sharp one**. That is the measurement behind two shipped rules: the stage is never wired into the iOS element
  route (`stretchActive` is false there), and on this route the element plays a file the app rendered at 1x, so
  the element's pitch-preserving resample is not in circuit at all.
- **Frame counts, read honestly:** the element windows collected 41/48 and 35/48 frames at 0.6x/0.5x with 7 and
  13 dropped as silent (context suspensions inside the run — the engine's own watch reports them), and several
  `element …` rows collected 2–11 frames, so they are UNMEASURED, not failures. The `software …` rows need no
  media clock, and they all collected a full settled window.
- **The context rate is a device fact, not a constant:** this run reports **44100 Hz** where the earlier
  `dsp-probe` device run measured 48 kHz on the same phone (the output route decides it). Everything that
  converts samples to seconds reads it from the live context (`getAudioContext().sampleRate`) or from the decoded
  buffer's own `sampleRate`, which is why the render's plan and the probe's period bars stay true at either rate.

### The chunk seam and a DASH-style mesh: what the engines accept (measured 2026-12-17, Chromium)

**The seam is a `src` write, and it is audible.** Every chunk is a `blob:` URL assigned to `audio.src`, and
a `src` write *is* a load — header, decoder reset, `play()` restart. Measured on the shipped route: 0.035–0.467 s
of playhead lag and at most one paused sample per seam, and the whole-file swap 0.014–0.05 s. A 3-minute song at
0.6× is ~31 chunks and the swap only arrives after the whole song has rendered (~11.5 s at the phone's 63.8 ms per
audio second), so the listener pays ~11 seams. Scheduling cannot fix that: the element is being handed a new file,
not a continuation.

**MSE is the mechanism that removes the boundary** — one `src`, `addSourceBuffer(mime)`, `appendBuffer(fragment)`
with monotonic `tfdt` decode times, `remove()` behind the playhead. That is what a DASH player does, and it also
simplifies the mapping (no per-chunk base: `media = elementSeconds × rate` for the whole session). It accepts
MP4/WebM, never WAV, so the mesh lives or dies on **codec support**. Measured in real Chromium 149 with an element
and real appends (`dsp-stretch-probe.html`'s `mse …` group, harness `probe-stretch-page.mjs` 39/39 green — the 4 `mse …`
rows plus the 4 `mesh opus/webm …` rows the app's own writer produces):

- `MediaSource.isTypeSupported` **refuses every PCM-in-MP4 codec the app can write without an encoder**:
  `f321`, `ipcm`, `s16le`, `s16be`, `s241` all **false**. Accepted: `mp4a.40.2`, `mp4a.40.02`, `mp4a.40.5`,
  `flac`, `audio/webm; codecs="opus"`, `audio/webm; codecs="vorbis"`.
- `AudioEncoder.isConfigSupported`: **`opus` 48000×2 = true**; `mp4a.40.2` at 44100×2 and 48000×2 = **false** on
  this build (no sound device). `MediaSource` present, `ManagedMediaSource` absent in Chromium.
- **Consequence: the "no encoder, reuse the s16 bytes" plan is a Blink dead end, measured.** In Blink the mesh is
  reachable as **Opus in WebM via WebCodecs `AudioEncoder`** (accepted codec string + accepted encoder config).
  An AAC path is not provable here (the encoder says no) and a pure-JS encoder is a dependency, not a feature.

**What the rig contains** (so a device run is the same measurement, not a claim): `fmp4InitSegment` /
`fmp4Fragment` — a hand-written muxer (`ftyp` + `moov(mvhd, trak(mdia(minf(stbl(stsd(pcmC entry))))), mvex(trex))`,
`tfhd` carrying the sample defaults so a 2 s fragment costs 8 `trun` bytes, `tfdt` = the frame index, `mdhd`
timescale = the sample rate so **one PCM frame = one sample**, `data_offset` measured from the start of the
`moof`, which is why `fmp4Fragment` builds the `moof` twice); `sbUpdate` serializing every append on `updateend`;
`mseOpened` — `addSourceBuffer` and `duration` **throw in the `closed` state**, so the attempt creates the object
URL first and waits for `sourceopen` (this is also what `ManagedMediaSource` needs `startStreaming()` for).
`meshAttempt` appends 4 fragments of a phase-continuous 220 Hz stereo tone (absolute frame index — a meshed
boundary is in phase, a spliced one moves pitch/jitter/spikes), attaches the element **once**, appends fragment 3
**mid-playback**, then `remove(0, playhead)`, and samples the analyser for the window straddling the boundary
(1.7–2.3 s) separately from the interior.

**Row semantics, and why the harness allows some UNMEASURED rows.** An engine that refuses the container is
UNMEASURED **with the refusal named**, never a quiet pass; a codec that plays and breaks a bar is FAIL; the
background/lock row is UNMEASURED in headless Chromium **by construction** (nothing hides the page) and its bars
FAIL on a device that hid and lost the clock. `probe-stretch-page.mjs` re-checks the numbers when a row plays and
re-checks that a refusal is named when it does not.

**Device question, unanswered (run `https://jellyfindsp.prnt.ink/dsp-stretch-probe.html` and paste the JSON):**
Safari's `isTypeSupported` for `ipcm`/`f321` **and for `audio/webm; codecs="opus"`**, whether `ManagedMediaSource`
exists, `AudioEncoder.isConfigSupported` for opus/mp4a, and whether a meshed append keeps the media clock advancing
with the screen locked. If Safari refuses PCM in a container **and** has no WebCodecs audio encoder, iOS has no mesh
path at all, and the seam answer becomes "make the chunks big": grow the schedule (1.5 s first chunk → 30–45 s → whole
file) for ~2 seams per song instead of ~11 — a `bakedSong.ts` plan change, Node-testable, Chromium-provable, no
device dependency.

**Answered for Blink, and shipped: see "The mesh route: Opus in WebM on ONE MediaSource" below.**

### The mesh route: Opus in WebM on ONE MediaSource — the seam, removed (built and measured 2026-12-18, Chromium)

`src/lib/ebml.ts`, `src/lib/webm.ts`, `src/lib/meshEncode.ts`, `src/lib/meshPlayback.ts`, `src/lib/processedRoute.ts`,
`src/lib/testing/fakeMesh.ts`. End-to-end proof in real Chromium: `/tmp/opencode/pw/mse-mesh-play.cjs`.

**What it is.** The file route's cost is the seam (section above). The mesh replaces it with the shape a DASH
player uses: the app renders the SAME software DSP, encodes it with WebCodecs `AudioEncoder` (`opus`, 48 kHz stereo,
128 kbps, `bitrateMode: 'constant'`), muxes the packets into WebM clusters by hand, and appends them to one
`SourceBuffer` on one `MediaSource` object URL. The element is handed that URL **once** for the whole song:

- **One `src`, no seam.** No chunk file, no load, no decoder reset mid-song. The mapping loses its per-chunk base:
  `media = (elementSeconds − padSec) × rate` for the whole session (the pad is the pre-skip the player drops), so the
  app's single playhead is a simpler expression, not a second definition (`processedMediaSeconds` dispatches on which
  route is live; the file route's base form is unchanged).
- **The element runs at 1×** and the volume rides on `audio.volume` — the same two rules as the file route.
- **`remove()` behind the playhead** keeps the buffer small (20 s behind at 128 kbps ≈ 320 KB).
- The graph stays the pass-through the processed copy documents: the mesh needs an AudioContext to **decode** the
  source song with, and never plays through it.

**The route hierarchy: mesh, then file, never the stream.** `planMeshRoute` (`src/lib/bakedControl.ts`) decides the
shape; `ProcessedRoute` (`src/lib/processedRoute.ts`) runs both instances. When the mesh refuses a song — its decode
refused, its encoder silent, the SourceBuffer rejecting an append — the façade re-arms **the same song** on the file
route, keeping the play intent and the command, so "pitch held at 50%" never degrades into "no pitch control at all".
Every refusal is named (the capability answer, the refused song, the refused write) and reaches the cards through
`data-baked-mode="mse|file|none"` + the mode reason.

**Capability gate (`probeMeshSupport`).** `MediaSource` (or `ManagedMediaSource`) present, `isTypeSupported` accepting
`audio/webm; codecs="opus"`, `AudioEncoder.isConfigSupported` accepting opus 48000×2. It is async, so App starts on the
file shape and the mesh takes the element on the next selection; an engine that never answers keeps the file route.
`bitrateMode` must be the **real enum** (`'constant'`): `'cbr'` makes `isConfigSupported` **throw** (measured, Chromium 149).

**The MediaSource open, measured.** A plain `MediaSource` has **no `start()`** and no `startStreaming()` —
`addSourceBuffer` and `duration` throw in the `closed` state, so the route creates the object URL, writes it to the
element, and **the `src` write IS the open**; `startStreaming()` is feature-detected for `ManagedMediaSource`. A 4 s
watchdog (`MESH_SOURCE_OPEN_MS`) turns a source that never fires `sourceopen` into a named refusal → the file route.
`meshPlayback.ts` writes `audio.src` **only when it differs from the URL it already holds**: a redundant `src` write is
a load, i.e. a manufactured seam, on the route whose whole point is the absence of one.

**`EncodedAudioChunk` bytes: feature-detect the copy method.** Chromium 149 hands out chunks with `copyTo` and **no**
`copyToBuffer` (measured: `hasCopy: "undefined"`). Calling the method the build lacks throws **inside the encoder's own
output callback**, and that is the exact failure the app shipped once: init segment appended, zero clusters, element
paused at 0 with `ended` on it, `e.copyToBuffer is not a function` as a pageerror. `OpusEncodeStream.onChunk` therefore
tries `copyTo`, then `copyToBuffer`, and records a named `readFailure` thrown at the next await (a throw in the callback
is uncatchable). **Never call `chunk.close()`** — Chromium 149 does not expose it (`chunk.close?.()`).

**Packet duration is the encoder's own number.** The block placement on the timeline uses `chunk.duration`
(microseconds — 20000 for a 20 ms packet), with the RFC 6716 **TOC parse** (`opusFrameCount`, `ebml.ts`) as the fallback
when the engine reports 0. The app's own 20 ms constant is not the timeline.

**The encoder's packets arrive between `flush()` and its promise — and there is no `queueSize` to watch.**
Measured in Chromium 149 (`/tmp/opencode/pw/mse-encode-order.cjs`): `typeof encoder.queueSize === 'undefined'`, a `dequeue`
event fires before any output, and all 5 outputs of a 100 ms input are delivered **between `flush()` and the resolution of
its promise**. So `OpusEncodeStream.flushed()` awaits the flush promise and reads the packets it collected during that
window; polling `queueSize` (the shape the WebCodecs examples show) reads `undefined` and the route encodes forever with
zero packets. `src/lib/testing/fakeMesh.ts` models both engine shapes (`outputOnFlush` true = Chromium, false = an
encoder that outputs as it goes) and `reportQueueSize` for the engine that does expose it, so a route written against the
documented API and one written against this build are told apart in Node.

**The init segment's vocabulary is Blink's, not the Matroska table's** (`/tmp/opencode/pw/mse-init-matrix.cjs`, 13 rows;
`/tmp/opencode/pw/mse-tracks-bisect.cjs`, 16 rows). Both refusals below answer with a SourceBuffer `error`, the buffer
removed from its MediaSource, element `readyState 0`, `error.code 4`:

- **A `u*` element with a zero-length payload is refused.** `FlagLacing 0` spelled `9c 80` is a parse error; `9c 81 00`
  parses (`9c 82 00 00` and omitting FlagLacing also parse). A cluster's `Timecode 0` is the same shape — `e7 81 00` —
  and that is the **first append of every song**. `ebmlUintPayload(0)` returns one zero byte for that reason.
- **The codec's private data goes under `63 a2`, not the table's `CodecPrivate` `40 64`.** The table names `0x64`
  CodecPrivate and `63 A2` CodecDelay; Blink accepts the OpusHead under `63 a2` and refuses it under `40 64` in every
  other spelling tested (pre-skip 0 and 3840, sample rate as a Matroska ECM double and as a plain IEEE float32, with
  BitDepth, with CodecDelay + SeekPreRoll, with Info/Duration). Ground truth: Chromium's own `MediaRecorder` writer
  spells its TrackEntry `d7 81 01 · 73 c5(7-byte UID) · 83 81 02 · 86 86 "A_OPUS" · 63 a2 93 "OpusHead…" ·
  e1{ b5 84 47 3b 80 00 · 9f 81 02 · 62 64 81 20 }` — head under `63 a2`, IEEE float32 sampling frequency, BitDepth 32,
  no FlagLacing.
- Float spelling (ECM64 vs IEEE32), pre-skip 0 vs 3840, BitDepth, and FlagLacing presence are **irrelevant to the parse**
  — measured. Only the id and the payload width matter.

**The OpusHead and the pre-skip pad.** The head the player reads is the encoder's own when its chunk metadata provides
one (Chromium 149 reports `chunk.metadata === null` for this config, so the app's own `OpusHead` with the libopus 3840-sample
delay is what ships), and it goes in **verbatim**. The pad is padded in **whole 20 ms frames** (`padFramesForPreSkip`) and
rides in the **FIRST cluster**: the pre-skip is the player's instruction to drop decoded samples, so the drop must eat
silence. `meshClustersForPackets(…, { startMs })` keeps cluster timecodes contiguous across chunks, so the timeline never
rewinds. `padMs` is in the facts, and any "does the timeline carry this song second?" question subtracts it.

**The pad is in the playhead, the duration, the seek and the trim — all four.** The player DROPS the pre-skip samples, so
the element's clock counts a head the listener never hears: **`media = (elementSeconds − padSec) × rate`**. Publish it
without the pad and every consumer of the playhead — both labels, the scrubber, the lyric reveal, the OS position, every
end check — leads the listener by `padSec × rate` (80 ms at 48 kHz with the libopus 3840-sample delay at 0.6×: the words
arrive early). The same subtraction decides "does the timeline carry this song second?" (`renderedUpTo`, on the AUDIBLE
ms), what a seek writes (`encodeElementSeconds(media, rate) + padSec`), what `remove()` trims, and the timeline length
itself: **`duration = max(plan.processedSec + padSec, encodedMs / 1000)` — grow-only**. Grow-only because Blink reports
`ms.duration` as `max(written, buffered end)` and a `duration` shorter than the appended bytes throws
(`IndexSizeError`), and because the song's own length rides in the init segment: measured on the app
(`/tmp/opencode/pw/diag-mesh.cjs`), a full 20 s song plays with **zero `ms.duration` writes** — the init segment's
declaration is enough, and the 20 identical duration writes the first build emitted are gone.

**A MediaSource CLAMPS a `currentTime` write to its seekable ranges, so a forward scrub holds the playhead.** Measured in
Chromium (`probe-baked-app.cjs` case E): ask for element second 20 on a timeline carrying 1.5 s and the element answers
1.5 — it does not land, it does not throw. The app's playhead is a READBACK of that element, so a naive seek makes a
scrub to 60% of a 20 s bar read "the song is at 0:51". Three rules, all pinned in Node (`src/lib/meshPlayback.test.ts`,
31 rows incl. the clamp row that drives the fake element's ranges off the appended clusters):

- **Write only a position the timeline can EXPRESS** (`renderedUpTo`), and `writePosition` reports the **readback**
  (`|element.currentTime − target| < 0.05`), not "the write was issued". Claim success on an issued write and a clamped
  position is marked landed, the held playhead drops, and the scrub reads as undone.
- **While the route owes a position the timeline has not reached, the mapping reports the ASKED song second**
  (`ActiveMesh.held()` inside `meshMediaSeconds`) — the same rule the App applies across a reconnect gap, where the clock
  reports the checkpoint and not the replacement stream sitting at zero.
- **The fill is the append-only timeline growing toward the target IN INDEX ORDER** (`pump` owns the schedule;
  `renderTarget()` is a deliberate no-op, because rendering the chunk that contains the target out of order is the
  timeline gap the mesh exists to avoid), and `finishOwedPosition()` runs on **every** `updateend` — the append is the
  moment the timeline can express a position. Trying the write once at the end of a render left the app-level scrub
  stranded on the clamped position: the render said "done" while its clusters were still queued behind it. **The position
  write is not gated on the play intent; only the play start is** — `handleScrub` asks for a position while the element
  is PAUSED (pause, buffer, resume is how a scrub onto un-rendered song works), so a `canPlay()` veto on the whole
  discharge strands the seek with the element never moving and `timeupdate` stopped.

App-level measurement of that gap (`/tmp/opencode/pw/probe-mesh-scrub.cjs`): scrub to 60% of a 20 s bar at 0.6× →
playhead holds **11.98 s** while the element is at 1.03 s, the timeline grows (2 appends → 6), and **0.3 s later** the
element reads **20.05 s** (write trace `20.05>15.42` clamped, then `20.05>20.05` landed) with **one `src` for the whole
song** and no play-state change. The file route pays the same forward scrub as a seam (a `src` write, 0.035–0.467 s of
lag, a paused sample); the mesh pays it as render-ahead.

**`endOfStream()` is gated on the AUDIBLE tail, not on "render complete"** (`MESH_END_TAIL_SEC = 5`,
`canCloseSource()`). Two measured facts decide this:

- Without `endOfStream()` the element **never ends**: measured at 5.94 s of a 6.02 s timeline with `waiting`, every byte
  buffered, no `ended`. The source has to SAY it is finished.
- `endOfStream()` puts the object in the **`ended` state, which refuses `ms.duration` writes** (`InvalidStateError`).
  The mesh's Speed-change rebuild IS the documented reset `duration = 0`, so closing on "rendered" killed every mid-song
  Speed change. The route therefore writes the duration only in `readyState === 'open'` (wrapped, `writerFailure` named),
  closes only when the playhead is inside the tail, and **writes no duration after `endOfStream()`**. A DSP change
  arriving on a closed source is a named refusal (`state: 'refused'`), never a throw from a media-event handler.

**An empty timeline is never a "live" card.** A chunk of audio that produced no packets (the silent-encoder shape) is
refused with the encoder named; the route does not mark the chunk rendered, does not claim a length it cannot back, and
does not start the element (`ms.duration = 0` + `play()` on a live/infinite source **crashed the renderer** in Chromium
149 — that is the crash this rule is for).

**Measured end-to-end (`/tmp/opencode/pw/mse-mesh-play.cjs`, real Chromium 149, real WebCodecs, real appends):**

- init + 4 clusters of real Opus packets: ranges `[0, 6.02]`, `duration 6.02`, `readyState 4`, `ended` fired, 6 appends,
  0 SourceBuffer errors, **0 backwards steps, 0 stalls**; the playhead tracks wall at ratio 1.0 per sample.
- **Every cluster boundary window equals the interior of a cluster**: pitch 220.2 Hz, period 4.542 ms, jitter 0,
  0 slope spikes, AM depth ≤ 0.0013, peak 0.4013 — i.e. the meshed seam is measured, not asserted, and it is the
  file route's seam (0.035–0.467 s of lag, a paused sample) that is absent.
- `remove(0, playhead − 0.2)` → ranges `[5.74, 6.02]` with the clock unaffected.
- Cadence control (all clusters appended before play, nothing scheduled mid-play): 6.02 s advanced, 0 backwards,
  0 stalls, `ended` fired. Blob-WAV control on the same rig: ratio 0.981 — so the headless sink's own deficit is
  attributed, and the mesh's ratio sits on it.

**The seam bar in the app's own rig is SELF-CALIBRATED, not a constant** (`dsp-stretch-probe.html`'s
`mesh opus/webm seam …` row, harness `probe-stretch-page.mjs` → **39/39 rows, 0 new warnings**: 21 graph + 10 software +
4 mse + 4 mesh rows). A lossy codec reads the fixture's own pitch slightly off, so "the boundary equals the interior"
cannot be a fixed 3 Hz: the row measures the **interior** windows' own half-split spread (the instrument's noise floor on
this fixture in this run — 6.9 Hz measured) and sets the tolerance to `max(3 Hz, 1.5 × that)`. Measured run: 456 packets
→ 5 clusters over 9120 ms, pad 5 packets, OpusHead channels 2 / pre-skip 3840, 6/6 appends accepted, `duration 9.12`,
media 9.03 s in 13.13 s wall at 1×, 0 backwards steps, `ended` fired, boundary pitch **221.1 Hz** vs interior
**224.0 Hz** — inside the 10.4 Hz bar the instrument earned. A constant bar passes on a fixture the codec cannot render
and fails on one it can; the self-calibrated bar says what the instrument can resolve.

**`window.__bakedRoute`** is `Partial<ProcessedFacts>` plus the route's own `liveMedia()` (the mesh facts: `appended`,
`encodedMs`, `padMs`, `writerFailure`, `playheadSec`, `mode`, `durationSec`, `shape` incl. `padSec`). Probes sample the
playhead through `liveMedia()`, never a snapshot field. Harness: `/tmp/opencode/pw/diag-mesh.cjs` instruments
`MediaSource`/`SourceBuffer` construction, `sourceopen`, appends, `updateend`, `error`, the ranges, the duration writes
and the element clock. On this build it reads: `mode "mse"`, `state "live"`, **8 appends** (init 164 B + 7 clusters,
`1f 43 b6 75 …`), `padMs 80`, ranges `[0, 20.64]` for a 20 s song at 0.6×, `readyState 4`, element on `blob:` at 1×,
**`durations = []`** (the grow-only policy plus the init-segment declaration), `removed = []` before the trim window.

**Proven in Node (`npm test`, 316 rows):** `ebml` 14, `webm` 16, `meshEncode` 17, `meshPlayback` 31, `processedRoute` 13,
`bakedControl` 18 — the append serialization (`appendBuffer` while `updating` throws, so every append is one per
`updateend`), the duration-before-`endOfStream` order, the tail gate, the closed-timeline refusal, `remove()` never
touching the playhead, a seek with **no `src` write** and no play-state change, the play-intent veto (on the PLAY, not on
the position write), the named refusals (no encoder, no copy method, refused duration, silent encoder, source that never
opens), the pad in the mapping/duration/seek/coverage math, the grow-only duration, and **the fake element clamping a
position write to the appended ranges** — read out of the appended bytes with an EBML walk (`clusterSpansOf`: cluster
`1f 43 b6 75`, its `Timecode` `e7`, its `SimpleBlock`s `a3`), because a fake that reports a buffered window the app
invented itself cannot catch the app looping on a `duration` write or writing a position the engine clamps.

**UNVERIFIED, device-only (no sound device here):** that Opus-in-WebM is accepted by **Safari's** `SourceBuffer`
(`isTypeSupported('audio/webm; codecs="opus"')`, `ManagedMediaSource`, `AudioEncoder.isConfigSupported` for opus —
`dsp-stretch-probe.html`'s `mesh …` rows are the rig), the **listening** comparison against the file route, and whether
a meshed append keeps the media clock advancing with the screen locked. If Safari refuses the container and has no
WebCodecs audio encoder, iOS keeps the file route, and the seam answer becomes the chunk schedule
(grow 1.5 s first chunk → 30–45 s → whole file, ~2 seams per song instead of ~11).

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
  the atlas U coordinate divides by `uAtlas`. Changing the charset rebuilds the atlas and keeps the title index valid.
  The atlas is ONE row of 32px cells. `maxAtlasGlyphs(cells)` reserves the five title glyphs and
  the lyric block **before** capping the user's charset, and the lyric block it reserves is the
  **full 79-glyph set only when it fits, otherwise the legacy 53** (`LYRIC_LEGACY_GLYPH_COUNT`),
  with a minimum charset budget of one glyph. `rebuildAsciiTexture()` — used by `setCharset()`
  **and** `setAsciiFont()` — swaps only after the replacement passes `gl.getError()`, deletes
  only the superseded texture, and marks the lyric layout dirty when the lyric block's **length**
  changed (only the length: the mask stores base-relative indices the shader expands with
  `uLyricGlyphBase` from the live font, so a charset-length change that moves the base needs no
  re-layout). Measured through the real rebuild path with `gl.getParameter(MAX_TEXTURE_SIZE)`
  stubbed to 4096/2048/1024/512: 94 cells with the lowercase block (79), then 64 cells with the
  legacy 53 and the mask folding lowercase to caps, then 32, then 16 — the mask's maximum glyph
  index stays inside the atlas at every step (`pastAtlas 0`), `gl.getError()` is clean, and the
  live atlas is restored afterwards. `setCharset()` swaps only after the new texture exists:
  `texImage2D` reports an over-long atlas as a GL error, not an exception, and deleting the
  working texture first is how a pasted string blanked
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

"ASCII Milkdrop + Lyrics" uses the same milkdrop canvas, scene and preset cycle, with a
second mask pass that replaces a share of the scene's ASCII cells with the lyric line at
the playhead. The lyrics controls are **settings of that mode**, so they live INSIDE the
Visualization card's `menu-content`, rendered only when the Mode select is `lyrics` — the same
shape as the card's `vizMode === 'waveform'` and milkdrop blocks. A standalone card sat next to
the card whose Mode switch had already switched the feature out, so its controls described a mode
that was not active. `components/LyricsCard.tsx` is the sub-section: its heading is an `h3`
wrapping a real `<button>` (`aria-expanded` + `aria-controls` pointing at the animated container's
STABLE id, not `useId()` — the container unmounts on collapse, so a tree-position id would point at
nothing) because a second `h2` would give the card two headings and a nested button the card's own
`h2` click handler. The disclosure state is the existing `isLyricsExpanded` setting, and the
content carries `inert` while closed so its controls leave the tab order. The card's Reset button
resets visualization params and the sub-section's Reset resets density only: two scopes, one card.

`lib/lyrics.ts` accepts four payload shapes from Jellyfin's `GET /Audio/{itemId}/Lyrics`:
`{Metadata.Offset, Lyrics:[{Text, Start, Cues}]}`, `{LyricList:[{Text, Start}]}`,
`{Lyrics: "<raw LRC text>"}`, and plain LRC. `Start` is in 100 ns ticks and can be null.
`ticksToSec` guards null, undefined and the empty string before conversion because
`Number(null)` is 0, a legal timestamp that would put untimed words at the start of the
track. Both parsers filter metadata tags so a header like `[ar:Artist]` never gets sung.
The LRC parser collects the file-wide `[offset:±ms]` before reading timestamps so the
directive can appear anywhere. A bare LRC timestamp stays in the schedule as an empty-line
rest. It ends the previous line's window, and the empty layout drops its splat through the
silence. Cue times stay absolute in seconds. `sanitizeCues` clamps them to the line's
window and sorts by character index, because `charRevealTimes` walks the code points in
that order and would skip cues if they were sorted by time alone.

Words stay readable because `layoutLyricSplat()` lays each copy of the line out as one
**contiguous section in one row**. Its single character cursor starts at zero for each
section and walks the line in reading order, with no wrap or holes. A section can be
clipped only at the far edge of the row in sweep order. The layout is DOM-free and
repeatable from the seed derived from the track key, line index and salt. `splatSeed()`
finishes with the Murmur3 `fmix32` avalanche. Per-row free
intervals keep sections disjoint. Reserving `SECTION_GAP = 1` plain ASCII cell between
neighbours keeps copies from fusing into `SINGINGWORDS`. When the `SECTION_ATTEMPTS`
(48) seeded random row and column starts fail, a systematic scan checks each remaining
interval and start from a seeded starting row. Only that scan uses `finalFill`. A random
start can take a clipped tail only if it reaches the target, because taking a one-cell
sliver early can spend the row's remaining room on a separator and leave the fill well
short of the slider setting.

The slider asks for `target = Math.max(1, Math.round(cols * rows * density))` after density
is clamped — and the slider's own default is `LYRIC_DENSITY_DEFAULT = 0.12`, i.e. **12% of the
grid**. App derives both its initial state and the sub-section's Reset value from that constant
(`LYRIC_DENSITY_PCT = Math.round(LYRIC_DENSITY_DEFAULT * 100)`, `src/App.tsx`), so the default is a
one-line change in `lyricSplat.ts` and there is no second default to keep in sync. Measured on a
fresh profile (no `jellyfindsp.settings`): card number and range both 12, `viz.lyricDensity` 0.12,
and the live mask claims 1008 of 112×75 cells = 12.0%. The last whole section cannot be split to hit
that number, so `DENSITY_OVERSHOOT = 0.2` allows up to 20% above the target, rounded down to whole
cells and capped by the grid size. `capacity()` counts whole-section multiples in each free
interval and counts its leftover sliver only when the interval reaches the far edge, the
only place a section can run offscreen. Each clipped tail counts by the cells it actually
claims. The loop can still fall short when its remaining intervals admit no legal placement
within the limit.

**Density floor (`LYRIC_DENSITY_MIN = 0.01`, the card's 1%).** A section is **atomic** — one
contiguous copy of the line, `glyphs.length` cells — so `trySection`'s `accepted + size > limit`
test means a target below one section admits NO legal placement: the loop breaks at
`accepted === 0` and the function returns `null`, i.e. the words disappear completely. Measured
on the pre-floor function, a 12×3 grid with a 14-cell line claimed 1 cell and a 20×40 grid with
a 40-cell line claimed a 16-cell sliver. So the limit floors at one whole copy,
`limit = min(cellCount, max(target + floor(target * DENSITY_OVERSHOOT), min(length, cellCount)))`,
and the **first** section additionally refuses a size below `minFirstSection = min(length, cols)`
when `target` is below it — without that guard a clipped tail reaches the tiny target, ends the
fill, and the minimum position draws a sliver instead of a line. Both rules are a **no-op in the
usual regime**, proved cell-by-cell against the previous build over 8 grids × 4 line lengths × 5
densities: byte-identical claimed bitmaps wherever `target + 20% >= min(length, cellCount)` and
`target >= min(length, cols)`, which covers 12% on 112×75 and every density from 2% up on normal
grids. Measured at 1% on 112×75: 84 of 8400 cells for a 6-cell line, 84 for 14, 92 for 40 and 90
for 90 — inside the documented overshoot. In the browser the card claims 154 of 15000 = 1.03% at
1%, 308 = 2.05%, 1804 = 12.03% and 9004 = 60.03%, and every grid from 1×1 up claims at least
`min(length, cols)` cells: 1% is words, not silence.

The percent bounds come from those library constants in **one** place each: `LyricsCard`'s
slider/number bounds are `Math.round(LYRIC_DENSITY_MIN * 100)` … `Math.round(LYRIC_DENSITY_MAX *
100)` (no local literals), `App` derives `LYRIC_DENSITY_PCT` (the Reset value) from the default
the same way, and a **persisted** density is clamped into that percent range on load — a stale
`jellyfindsp.settings` with `lyricsDensity: 0` used to display `0` in the card while the engine
drew the clamped floor, so the number and the splat disagreed.

**Letter Case (`LyricCase = 'normal' | 'upper'`, default `'upper'`).** The splat was permanently
ALL CAPS: `LYRIC_GLYPHS` carried `A-Z` only and `splatChars()` called `toUpperCase()` on every
code point. Lowercase is appended at the **END** of `LYRIC_GLYPHS` (index 53), so every legacy
index keeps its meaning — `A` = 0, `' '` = 36, `uChars` = the first title glyph, `uLyricGlyphBase`
= charset + 5 — and the mask still stores a **lyric-relative** byte the shader expands with
`uLyricGlyphBase + floor(splat.r * 255.0 + 0.5)`. `splatChars(line, lyricCase, glyphCount)` takes
the **available** lyric count (`font.atlasCount - font.lyricBase`) and clamps to it, so the case
setting can never emit an index the atlas does not contain: when the lowercase block does not fit,
`normal` folds lowercase to its uppercase glyph (measured: mask max index 72 with 760 lowercase
indices at `MAX_TEXTURE_SIZE` 4096, max index 36 with zero at 2048), and an undrawable code point
takes the available blank slot — `min(LYRIC_BLANK_GLYPH, glyphCount - 1)`, which is why the blank
index comes from the available count and not from `LYRIC_BLANK_GLYPH` alone: the builder overwrites
the block's last glyph with a real blank when the row is too short to carry index 36. Case changes
glyph indices only, never layout: claimed-cell sets are identical in both modes (1800/1805 of
15000 = 12% for five probe lines, caps and normal), and the drawn pixels differ.
`setLyricCase()` marks the lyric layout dirty (same mechanism as density and sweep order) so the
live line re-lays out on the next drawn frame, including mid-fade via `lyricMaskLine`.

**Shared ASCII font (`setAsciiFont(cssFamily)`).** One atlas row serves the ASCII **scene**, the
**title card** and the **lyric splat**, so the picker in the Lyrics sub-section restyles all three
and the card says so. Two traps. The family goes into a **canvas font shorthand**, so a bare
multi-word name must be quoted (`'"Courier New"'`) with `monospace` kept as the trailing generic
fallback — `setAsciiFont` quotes bare multi-word names, preserves quoted names and CSS generics,
and maps whitespace-only input to `monospace`; and the atlas must be built with the stored family
on **every** rebuild path — `initMilkdrop`, `initWebGL`, the `gl.getError()` retry with the stock
charset, and the display-context `webglcontextrestored` rebuild (its "failed atlas ⇒ clear
`butterchurnReady` and hand it to the init backoff" rule is unchanged). Glyphs are sized with
`measureText` (`fontBoundingBox…` plus `actualBoundingBox…`, with `0.75/0.25 × size` fallbacks
where a browser reports `undefined`), shrink-to-fit against a 30px inner height, and a single
**alphabetic** baseline centered in the cell with a per-glyph left-overhang offset. That is not
cosmetics: the atlas used to draw at `textBaseline = 'top'` with a 32px font, which clips the
descenders of `g j p q y`, and a clipped glyph reads as a letter with its tail missing. Measured on
the atlas canvas itself (the app's own 32px row, captured through `Document.prototype.createElement`):
94 cells with 92 inked, the only empty cells the charset space and the lyric blank, zero ink
bleeding past a cell edge, zero ink on the cell's first/last row (the shrink-to-fit margins), all
26 lowercase glyphs inked and descender ink in the bottom band. App owns the picker;
`src/lib/asciiFonts.ts` lists only families the device resolves (`document.fonts.check` **and** a
`measureText` width distinct from both the `monospace` and the bogus-family baselines; a family
matching the bogus baseline on both probes is dropped), the chosen **id** is persisted, and a saved
id that is not installed here falls back to `System monospace` before state initializes, so an
unresolvable family can never reach the canvas.

**Luminance boost (`LYRIC_BOOST = 1.18`, uniform `uLyricBoost`).** A claimed cell is
`mix(col, col * glyphCoverage, uUseAscii)`: the scene's palette colour and luminance supply the
ink, so before the boost the words sat at the scene's own brightness and read as texture, not as
words. The boost multiplies `lyric`'s three channels by **one scalar** with per-cell headroom —
`min(uLyricBoost, 1 / lum(lyric))`, then `1 / max(r,g,b)` when that would push a channel past 1 —
so hue is preserved exactly, a cell already near white gets factor ≈ 1 (no white patches, no
clipping), a mid-dark cell gets the full 1.18, and `Math.max(1, LYRIC_BOOST)` on the write means a
bad value can never darken the ink. It is applied to the scrambling glyph and the settled glyph
alike, works in ASCII and in raw-pixel mode (`uUseAscii = 0`, where `lyric == col`), and touches
nothing else: `LYRIC_DIM`, the `background * (1.0 - LYRIC_DIM * uLyricDim)` unclaimed path, the
`ink` envelope, the join/settle math and the media-anchored reveal are unchanged — the contrast
comes from lifting **only** claimed cells, which is why the frame's overall brightness barely
moves. `uLyricBoost` is written every frame **outside** the active-splat guard (like `uLyricOn`),
so a mode change cannot leave a stale value; that write is the single line a future slider rides
on. Measured as a paired same-frame comparison (the same frozen scene and the same claimed cells,
the production uniform vs that one uniform forced to 1.0, plus a third draw with it forced off
that must be bit-identical to the baseline): inked pixels lift ×1.167–1.179 with 98–99% of the
changed pixels inside 0.98–1.20, the black glyph-background pixels stay black (`0 × 1.18 = 0`),
the whole-frame mean moves +2–3%, pure-white clipping stays at 0–0.1% of claimed pixels, and the
build without the uniform measures zero changed pixels. Do NOT isolate a shader-side look change by
toggling `setLyricsEnabled(false)`: `uLyricOn = 0` routes the WHOLE frame through the
`LYRIC_DIM * uLyricDim` dimming, which swamps a boost (measured ON/OFF frame means of 0.59–1.37).

`splatChars()` keeps spaces and maps any undrawable code point to the same blank glyph,
`' '` at index 36 in `LYRIC_GLYPHS`. A whole section therefore has the line's code-point
length and its glyphs stay aligned with the reveal times. In ASCII rendering a settled
blank has zero glyph coverage, so `col * coverage` contributes black. The fade still blends
that contribution with the background, and raw-pixel rendering retains the scene colour.

The mask is one byte array with four channels per cell. `R` is the lyric glyph index,
`G` the reveal rank, and `B` is 255 for a claimed cell and 0 otherwise. `A` is **always
255**, even on unclaimed cells. The 2D canvas stores premultiplied pixels, so low alpha
quantizes the index in `R` on the way through the canvas and makes a cell draw the wrong
character. Reveal ranks follow cues where present and reading-order timing elsewhere.
Finite ranks clamp to 0–224 and non-finite reveals take 224. This leaves room for the
shader's per-cell join jitter. NaN would store as 0 and a negative rank could wrap to a
late reveal.

The atlas order is **`[charset][TITLE_GLYPHS][LYRIC_GLYPHS]`**. Putting lyrics before the
title glyphs would move the first title glyph away from `uChars`. Both appended sets come
out of the `maxAtlasGlyphs()` budget. The shader reconstructs the settled lyric glyph index
as `uLyricGlyphBase + floor(splat.r * 255.0 + 0.5)`. Adding the normalized red channel
directly only offsets the UV within an atlas cell, collapsing distinct indices onto the
same glyph slot. The green channel already arrives normalized to 0–224/255, so the join
time uses `splat.g * uLyricJoinSpan` plus the cell's jitter. Dividing by 255 again collapses
the reveal into the first frames. A claimed cell uses
`mix(col, col * texture2D(uFont, lyricUv).r, uUseAscii)` so the scene's luminance and palette
colour still supply the ink and only the glyph is forced in ASCII rendering. The separate
`uLyricColor` uniform is gone. Unclaimed
cells keep the `LYRIC_DIM * uLyricDim` dimming that makes the words readable.

Glyph orientation and mask placement are two separate operations. The scene, title and
lyric passes sample the atlas vertically at `1.0 - fract(px.y / cell)`, using each pass's
cell size. `texImage2D` uploads the canvas top row at `v = 0`, while `px.y = 0` is the
bottom of the screen. The stock charset's near-symmetric marks make upside-down glyphs
easy to miss, while lyric letters expose the inversion. Keep the title mask's
`setTransform(1, 0, 0, -1, 0, rows)` and `layoutLyricMask()`'s row reversal as well. These
map **which screen cell** a mask row covers. Mixing up the flips can put a glyph upright
in the wrong screen cell or leave it upside down in the right one.

`LyricFlip = 'off' | 'cells' | 'all' | 'instant'` is the Sweep Order control. `cells` reverses the
layout's sweep bottom-to-top and runs each section right-to-left. `all` keeps the layout's reading
order and mirrors the whole grid through `uFlipY`, including scene, glyphs and lyrics. `instant`
("Instant (no sweep)") draws the whole line on the first frame: it changes **only the frame's
uniform writes**, never the layout, so the claimed-cell set is identical to `off` at the same
density — `uLyricJoinSpan`, `uLyricJoinJitter` and `uLyricSettle` are all written 0, and the shader's
`settled` is `uLyricSettle > 0.0 ? clamp(…) : 1.0` (a divide-by-zero `settled` would leave the line
invisible forever, which is why the guard is a branch and not a small epsilon). Its layout keeps
`reverse: false` and `uFlipY` stays 0. The opacity fade-in still runs — instant means no glyph
scramble/crawl, not a hard cut. Reduced motion is a separate condition in the same writes
(`instant || reduced ? 0 : jitter`, `instant ? 0 : reduced ? 0.001 : settle`), so turning reduced
motion on never skips a write. The uniform is written each frame even with no live splat, so a mode
or option change cannot leave the scene mirrored.

`layoutLyricMask()` builds one mask pixel per cell of the current scene grid. The frame
updates resolution before laying out the mask and uses the same rounded cell size for
`uCell` in lyrics mode and for the mask's `uLyricCell`. Crossing a rounded cell-size step
rebuilds the mask even during a fade, using `lyricMaskLine` for the fading line. Entering
lyrics mode or resizing also marks the relevant layout dirty. At the viewport edge the
shader bounds-checks the lyric cell ID, so a partial row or column outside the mask
does not repeat the last row or column's lyric cells.

**App owns the playhead.** It hands the visualizer `setLyricClock(() => audio.currentTime || 0)`
to choose the live line without giving it the element. The card polls
`getLyricProgress()` at 4 Hz from that same schedule.

**The reveal is measured in MEDIA seconds; the fades in wall seconds. Do not merge them.** The
cue/join times the shader compares against are media seconds (`splat.g * uLyricJoinSpan`, where
`uLyricJoinSpan = line.end - line.start`), so the reveal must be anchored on the playhead:
`lyricT = clamp(mediaNow - line.start, 0, lyricJoinSpan + LYRIC_JOIN_JITTER + LYRIC_SETTLE)` in
`updateLyricState(t)`. Anchoring it on the rAF timestamp instead — the original shape,
`lyricT = (t - lyricStart) / 1000` — desyncs in exactly the cases the user named, and the sign of
the error flips with Speed (measured on HEAD `2df526d`, headless Chromium, SwiftShader at 3–10 FPS,
drift = `lyricT - (audio.currentTime - line.start)`): **+6.63 s after a 6 s pause** (the card said
15% while the splat was fully revealed), **−2.66 s at 160%**, **+2.42 s at 60%**, **−1.63 s** after a
scrub to 70% of a line, and the reveal kept advancing 1.83 → 4.58 s on a stopped player after the
song ended. The same run on the media-anchored build: pause ⇒ drift exactly 0 with `lyricT` frozen
while the media clock is frozen, resume ⇒ −0.03, scrub ⇒ worst −0.33, 160% ⇒ worst −0.97, 60% ⇒
worst −0.71, stopped player ⇒ 0. The residual negative drift is frame granularity (the reveal is
sampled once per frame at 3–10 FPS), so do not chase it with a timer. What stays wall-anchored
because it is a visual envelope, not the playhead: `lyricStart` (fade-in, `LYRIC_IN_S`),
`lyricFadeStart` (fade-out, `LYRIC_OUT_S`), and `handleVisibility`'s shifts of **those two** — a
hidden stretch must not spend a fade. There is nothing left to shift on the reveal side: on the tab's
return the media clock is already where the song is. Keep the guards: a missing/non-finite clock
leaves `lyricT` untouched (zeroing it re-scrambles a settled line), a backwards jump clamps to 0,
and a line with a non-finite `start` degrades to fully revealed (`revealLimit`), never to
"scrambling forever" — that is also why `lyricHasUntimedStart` exists, to place such a line in the
schedule from the preceding line's end when `findActiveLine` finds nothing. The scramble seed follows
suit: the lyric pass uses `lyricFrame = mod(floor(uLyricT * 20.0), 64.0)`, not the title card's
wall-clock `uFrame`, so a frozen player freezes the scramble too; the title card keeps its own
`uFrame` write. `getLyricProgress()` reads the same media position (falling back to `lyricT` when no
clock is installed), so the card's percentage and the splat cannot disagree.
`setMode()` rebases the preset cycle, which counts lyrics frames through the milkdrop path.

`handleSelectTrack()` starts the lyrics request behind `lyricsGenRef`. Selection and
sign-out bump the generation, so a late answer cannot put the old song's words on screen.
Results cache per `serverUrl|trackId`. The schedule key is the **track ID**, so a stream
reconnect reuses the schedule and reveal for that song. Lyrics are a garnish. A missing
sidecar, unreadable item or failed request gives the card a status and clears the splat
without surfacing a playback error.

The title branch returns before the lyric branch, so the title card has the grid to
itself while it is on screen. Waveform mode has no glyph grid and draws the title through
`drawTitleIn2d()`.

### State and persistence (`App.tsx`)

All application state lives in `App.tsx` via `useState` hooks. There is no global store.

- **Session data** (token, userId, serverUrl): persisted in `localStorage` under `jellyfindsp.session`.
- **User settings** (all DSP params, viz mode, viz params, expanded states): persisted under `jellyfindsp.settings`.
- **Queue**: persisted under `jellyfindsp.queue` + `jellyfindsp.queueServerUrl` (invalidated on server change).
- **Lifetime stats** (bytes streamed, songs played): persisted under `jellyfindsp.stats`.

On startup a stored token is verified with `fetchCurrentUser()` and dropped on `401`. When there is no stored session, App tries `authenticateAsGuest()` automatically (`fetchPublicUsers()` + a password-less `AuthenticateByName` in `lib/jellyfin.ts`) and falls back to the normal sign-in form when it returns `null`. `manualAuthRef` closes the race: `handleLogin()` and `handleQuickConnectStart()` set it, and `tryGuestLogin()` throws its result away if the visitor signed in manually while the guest round-trip was in flight. `authAttemptGenRef` is the matching generation counter, and it is captured **before any request is scheduled** — the startup guest timer checks it before starting its request, and the stored-session verification captures it before `fetchCurrentUser()`. Every outcome stands down on `cancelled || manualAuthRef.current || authGen !== authAttemptGenRef.current`: the guest publish, the stored-session success, its 401 teardown, and its network-failure status line. A late guest answer therefore cannot log the visitor into a server they have moved on from (it publishes `setServerUrl(baseUrl)` together with the token, so the pair can never disagree), cannot sign them back into a session they just ended, and cannot replace the identity a manual sign-in published while the check was running. Typing in the server-URL field bumps the generation too: the URL a guest round trip belongs to is the one it started with, so publishing its token would move the visitor back to the server they just edited away from, and the field leaves the sign-in prompt on screen instead.

`signInWith(baseUrl, user, pass, attempt)` is the sign-in form's own submit, factored out so the app can run it. `autoSignInWithGuestCreds()` **presses that button for the visitor**, and it is gated twice (`src/lib/autoSignIn.ts`): the form must be holding the credentials it ships with — `isDefaultGuestCreds` is the `Guest` username, trimmed and case-insensitive, with an **empty** password, so nothing a visitor typed is ever re-submitted by a background retry — and that server URL's attempt budget must have room. The reason it exists: `authenticateAsGuest()` reads `/Users/Public` and gives up on an empty list, while `AuthenticateByName` never looks at that list, so a server that hides its users was showing the sign-in form to a visitor whose form would have worked. The four triggers are `tryGuestLogin`'s `null` answer, a failed `handleLogin` whose creds are the defaults, the startup stored-token `401`, and `loadTracks`' `401` — all of them run the creds check, so a typed user's session always lands on the form. An explicit Sign out never triggers it: `endLocalSession()` bumps `authAttemptGenRef` and leaving is the visitor's own command. `credsRef` is published in the dependency-less `useLayoutEffect` because `username`/`password` are render state and the mount-only auth paths must read the current ones. The budget (`AUTO_GUEST_MAX_TRIES = 2` per server URL) is spent on every automatic attempt and refills **only in `loadTracks`' success path** — refilling on the auth reply's own `200` is what drove **13 `AuthenticateByName` requests in one page** against a server that issues a token and then refuses it, so "the session is real" is the only event that earns another attempt. Measured in Chromium (`/tmp/opencode/pw/probe-autosignin.cjs`, 6 scenarios, all with no typing, clicking or submitting except where the scenario says so): fresh launch on a server with hidden users signs itself in with ONE Guest request and loads the library; a stored Guest token revoked at startup re-signs in with one; a mid-session `401` re-signs in and the search the visitor had typed comes back on the new session; a server that refuses Guest spends 2 attempts and goes quiet with the form on screen; Sign out fires 0; a typed user's revoked session fires 0. Same harness against the build without this: 0 auth attempts and the sign-in form in all three of the first scenarios.

The settings persistence effect saves ALL settings on ANY change — be mindful when adding new `useState` hooks that should or shouldn't be persisted.

`vizMode` defaults to `'milkdrop'` and `cacheLimitMb` defaults to 256. The settings blob no longer contains `isPlaybackEcoMode` (the removed "Performance Saver" toggle); a stale key left over from an older build is simply never read.

### Playback state and the audio element

`isPlaying` is derived from the `<audio>` element's own `play`/`playing`/`pause`/`ended`/`error` listeners, not from what the UI requested, so the transport, the playbar and the OS media controls can never disagree with the element.

`playerTrackRef.current` is the authoritative "what is loaded in the player" value. It drives the now-playing card highlight (`loadTracks` keeps it highlighted even when a new library window no longer contains it), cache protection in `getProtectedCacheIds()` and `pruneBufferedCache()` (revoking a playing track's Object URL mid-stream truncates the song), the scrub resume path in `handleScrub()`, and the Media Session `playbackState`. `selectedTrack` is React state and can still hold the previous song while a new selection is in flight — never use it to decide what is playing.

**Every end report has to name the source it describes.** `playbackSourceRef.current`
(`{ trackId, url, command }`) records the source the app assigned to the element and the command that
owns it; `explicitSeekRef` records the position an accepted user seek (the scrubber, `handleSeek`,
both restart branches) put there; `reportTrackEnd(audio, tolerance)` is the single door both
`inspectPlayback()` and the `ended` listener walk through. It acts only when the report names
`playbackSourceRef.current` for the current command **and** the position it reports is not an accepted
explicit-seek position (`isExplicitSeekPosition`), and `pauseAtExplicitEnd()` holds a
visitor-sought endpoint paused instead of reading it as a song ending. Without that evidence the app
read a drag onto the endpoint of a stream with a short estimated length as a natural end: measured in
Chromium against the media fixture (a 6 s body filed under 24 s of `RunTimeTicks`,
`/tmp/opencode/pw/audit-playback/run.cjs` scenario P2), the build without the gate answered that drag
with **2 media requests, `ended` at 23.93 s and "Reached end of current list."** — the visitor touched
the scrub bar and the song ended. With the gate: 1 request, parked at 5.97 s where the visitor put it,
Play showing, no queue movement, no reconnect. The `ended` listener keeps its 0 s bail and its 3 s
cooldown, and both app-owned pauses stay exempt, so an interruption the app caused never advances the
queue.

**The transport's icon and its action come from one computation.** `getTransportAction()` returns
`play` while a reconnect confirmation is in flight or the element is holding a finished source, and
otherwise `play` unless `isPlaying && playIntentRef.current && !appOwnsPause`, where `appOwnsPause` is
`bufferingPauseRef.current || scrubPauseCommandRef.current === playCommandRef.current`.
`togglePlayback()` dispatches exactly what that function says, so a Play triangle can never run
`stopPlayback()`. The shape this replaces: the app owned a buffering pause (the element was paused by
`pauseForBuffering()`) and the button displayed **Pause** — measured P5: the tap did nothing at all
(`resumed false`, no element event fired, the position frozen at 2.02 s) with the app's own pause
sitting there. Same run with the shared computation: the button says Play, and the tap resumes the same
source with **no extra media request** and no `emptied`. During a reconnect (P3) the tap **joins** the
in-flight command — `seeked` + `play` + `playing` at 4.96 s, "Now playing", media count unchanged —
where the build without it produced `Reconnect paused.` and a frozen player. `startPlayback()` retires
the buffering owner (`bufferingPauseRef = false`, clearing the "Buffering" line only while it is still
the current status) and inherits the scrub owner before it bumps `playCommandRef`. The Media Session
split is unchanged and deliberately not routed through the transport: `play` → `startPlayback()`,
`pause` → `stopPlayback()`, no seek actions registered.

`finishPlayback(message)` is the single terminal path for "playback is over": it nulls `playerTrackRef.current`, bumps `playCommandRef` (see below), clears the buffering flag, aborts a reconnect seek that is still waiting to land, clears the end cooldown and the frozen-clock watch, clears the play intent, sets `isPlaying(false)`, reports the status, and writes `navigator.mediaSession.playbackState = 'none'`, `metadata = null` and `clearMediaPosition()` directly. Nulling the player track is what stops end detection (see the track-end gotcha). The direct Media Session writes clear the old OS track even when `isPlaying` is already false — React bails out on an unchanged `isPlaying`, so a state-driven effect would never re-run.

`playCommandRef` is the playback **command generation**: a counter bumped by every command that supersedes the play in flight — a fresh selection, an explicit pause, a logout, the terminal end of the list. Every async play path (`handleSelectTrack`'s graph setup, `startPlayback`'s context resume, `handleScrub`'s buffer-then-resume chain) captures the counter and re-checks it after each await, and stands down if it has moved. Without it, a Pause pressed while graph setup is running is overwritten by the play that was already queued, and a scrub whose buffer lands after the visitor stopped the song starts it again. The play promise is also created with its `catch` attached **immediately** in both play paths: awaiting `resume()` first leaves the promise unobserved, and an autoplay rejection landing in that window escapes as an unhandled rejection.

**A `play()` rejection the app itself caused is not a playback failure.** Both app-owned pauses —
the scrub pausing for its cache blob, and `pauseForBuffering()` on a starved stream — call
`audio.pause()` while the visitor's play intent is live, so the `play()` promise of the command in
flight rejects with `AbortError`. The old shape printed that as
`Playback failed: The play() request was interrupted by a call to pause().` **while the song played
on** — measured on `probe-ts.mjs` scenario C (cache `queue-only`, a body that arrives 3.5 s late): the
scrub paused the element, the selection's play promise rejected, and the status line — which has no
auto-clear — stayed on screen after the blob's self-resume started the music. `wasPlayAbortedByBufferPause(audio,
error, command, generation)` gates the three paths that report a play failure (`handleSelectTrack`,
`resumeBufferedPlayback`, `startPlayback`, and the Media Session `play` action through it): an
`AbortError` **with `audio.error === null`** plus evidence the app paused the element —
`scrubPauseCommandRef` naming this command, a live `bufferingPauseRef`, or `bufferPauseGenerationRef`
having moved since `play()` was issued. Key on the `DOMException` name and the pause-ownership refs,
**never on the English message alone**; the generation counter is what covers the ordering where a
restart or the buffering self-resume clears the owner ref before the rejection arrives. The visitor's
explicit pause, the terminal end and sign-out need nothing here: they bump `playCommandRef`, so the
existing "newest command wins" bail already silences them. Genuine rejections must still surface —
`handleSelectTrack` keeps `Playback failed:` through `withPersistentErrorHint` (and its `isReconnect`
branch keeps `Stream could not resume <name> at <checkpoint>.`), `startPlayback` keeps the unlock
hint, `resumeBufferedPlayback` keeps "Click Play to resume audio playback." — and the self-resume
clears the "Buffering — paused until the stream catches up." line only when no fresh buffering pause
has taken over. `resumeAfterScrub` swallows its rejection (`catch(() => {})`): the scrub path owns
that element and its outcome, so it has nothing to report.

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

`endLocalSession()` is the shared teardown behind an explicit sign-out and behind "the server rejected our token" (the 401 paths in `loadTracks` and in the stored-session verification). Stopping at `setToken('')` is what leaves a signed-out app playing a song the server can no longer serve; the shared teardown stops the element, drops the queue/library/cache, clears the resume intent and OS media state — `playbackState = 'none'`, `metadata = null` and `clearMediaPosition()` written directly, for the same "React bails out on unchanged state" reason as `finishPlayback()` — clears the per-track reconnect budget and the uncacheable set, drops the buffering flag and aborts a pending reconnect seek, bumps `playCommandRef`, and bumps `lastSearchIdRef` so a library request that is still in flight cannot repopulate the list after the visitor is back at the sign-in form. The stored-session check also bails out when `manualAuthRef.current` is set, so a slow verification of an old token cannot clear a session the visitor signed in with while it ran.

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

Background playback and the mobile transport use these code paths:

- `playsInline` on the `<audio>` element (mobile plays inline instead of in the browser's own player).
- The iOS media control surface takes Media Session metadata, playback state and position state as inputs, so the app publishes all three with the four transport handlers: metadata + `playbackState` from the media-session effect, and `setPositionState({ duration, position })` from a dedicated effect driven by media events (`timeupdate`, `loadedmetadata`, `durationchange`, `seeked`, `canplay`, `waiting`, `stalled`, `ratechange`, `pause`, `playing`, `ended`, `error`) plus the tab's return to the foreground — never by a new timer. No `seekto`/`seekbackward`/`seekforward` handler is registered — the OS sheet is transport-only by the user's request. `publishMediaPosition()` requires a source, a loaded track, `readyState >= 1` and **no pending reconnect**, and publishes the element's own clock: never the optimistic React value (there is none). `playbackRate` is only included when it is at most 1 (documented trap: a rate above 1 makes some browsers reject the WHOLE call, which is how the sheet loses the track — a "try the live rate first, retry without it" variant is a device-verification question, not a free improvement); the call is wrapped in `try/catch` so a rejection can never reach playback. The published `duration` is `Math.max(getAuthoritativeDuration(), position)` so the thumb is never asked to sit past the length it is told, and while the element cannot honestly express the metadata length (`readyState < 3`) the duration is capped to what the element can express, with the full `getAuthoritativeDuration()` value re-published on the recovery events. `finishPlayback()` and `endLocalSession()` clear it with `{ duration: 0, position: 0 }` (falling back to the no-argument form on engines that reject a zero duration).
- **A starved stream pauses itself and resumes itself.** `waiting`/`stalled` route to `pauseForBuffering()`, which acts only on a live, thin buffer — a track loaded, a play intent live, not seeking, `currentTime > 0`, `readyState < 3` and less than `BUFFER_AHEAD_SEC` (0.75s) of contiguous bytes left **in the range that contains the playhead** — and writes "Buffering — paused until the stream catches up." It is a PAUSE, not a stop: `playIntentRef`, `playCommandRef` and the scrub generations are untouched, so the AudioContext resume watch stays armed and the OS shows `paused` on a stalled stream instead of "playing" on a frozen clock. `canplay`/`loadeddata`/`progress`/`seeked` route to `resumeBufferedPlayback()` through `resumeBufferedRef` (the mount-only effect cannot close over component state), which re-applies `playbackRate` + `applyPreservePitch`, plays with its `catch` attached immediately, re-checks `playCommandRef` after the awaits, and only acts while `bufferingPauseRef` is set. Its play rejection goes through `wasPlayAbortedByBufferPause`, so the `AbortError` a scrub or a fresh buffering pause causes never prints "Click Play to resume audio playback.", and it clears the "Buffering" line only when no new buffering pause has taken over. An explicit pause, a selection, a sign-out and the terminal end all clear that flag, so a `canplay` landing on a visitor-paused player starts nothing. The 1s poll calls both helpers each tick — a stalled stream that never fires `waiting` again is still caught, and a background tab still resumes.
- The AudioContext resume watch — `attachStateWatch()` from both `setupForElement()` paths plus `ensureContext()`, driven by `setResumeIntent(playIntentRef.current)`, `context.onstatechange` and a `visibilitychange` handler. iOS suspends the AudioContext on background/lock; if it stays suspended the Web Audio graph outputs silence even though the element is "playing", which sounds exactly like the music cutting out.
- **End detection is driven by `timeupdate`, not only by the 1s poll.** iOS and Chrome throttle timers hard on a hidden page (Chrome clamps a `setInterval` to roughly one wake-up per minute after five minutes hidden, Safari likewise), so a stream that never fires `ended` would leave the queue stalled for up to a minute at every track boundary while the screen is locked. `timeupdate` is media-driven and keeps firing ~4x/second in the background, so `inspectPlayback()` runs from both `timeupdate` and the poll and the next song starts promptly.

### The playhead is one number, wherever it comes from (`App.tsx`)

The lyric splat, both time labels, the scrubber and the OS all read the same number, so `App.tsx`
owns exactly one definition of it. `readMediaTime(audio)` (finite, `>= 0`) is the only read;
`syncMediaTime(audio)` writes it into the `currentTime` state and returns 0 when the
element has no `src`; `writeMediaTime(audio, target)` is the only position setter — it reports a
throwing setter as `false` and snapshots the readback in `finally`. The UI clock is **a readback of
the element, never an optimistic request**: an earlier shape mirrored the requested seconds into React
before the element settled, which is why a label could lead, lag or stick while the words (media
seconds) moved with the song. A selection no longer pre-posts `startAtSec` either.

**On the processed-copy route the playhead is the route's mapping, not the raw element** —
`readMediaTime` dispatches through `processedMediaSeconds` on which shape owns the element: the file
route is `chunk base + element × rate`, the mesh is `(element − padSec) × rate` with the pad the
player drops, and the raw element everywhere else. `readElementTime(media)` is the inverse for the
places that must address the element's own file (the buffering check, the reconnect confirmations), and
`writeMediaTime` delegates to `processedRef.current.seekTo(media)` there, so a position write lands on
the chunk (or the timeline position) that carries that song second rather than on the raw number.
**A forward scrub on the mesh is the case where the element cannot answer at all** — the engine
clamps a write past the appended bytes — so the mapping reports the ASKED song second while `pump`
fills the timeline toward it (see "A MediaSource CLAMPS a `currentTime` write"). `mediaSeconds`/`shape`
on `window.__bakedRoute` are one render's snapshot: sample the playhead through `liveMedia()`.
The rule that stays true on both routes is that the app has **one** playhead — the buffer route
never redefines it either (the decoded copy is anchored to it, not the source of it).

`seeking`/`seeked` rebase `endWatchRef` **and** `pollWatchRef` to the settled position and snapshot
UI/duration — a seek is not six stalled seconds — and they never supply a poll observation (only the
poll advances the frozen-clock counter). `play`/`playing`/`pause`/`emptied`/`ended`/`error` snapshot
the clock and the playback state; `visibilitychange` re-samples duration, elapsed time, OS position
and schedules one lyric-card refresh. Every one of those listeners is mount-only, so it reads refs
and `readMediaTime`, never closed-over render state. `formatDuration(ms, zero)` takes the zero
label: with a duration known, position 0 shows `0:00`, and `--:--` is reserved for "no source".
`hasThinBuffer()` measures the buffered **range containing the playhead**, not the end of the last
range: after a seek, a far-future island made the starved playhead look comfortably buffered, so the
buffering pause never fired.

`finishedTrackRef` is the identity of the source the element is holding (`finishPlayback` records it,
`startPlayback` re-adopts it and re-loads its lyrics, `endLocalSession` drops it). Re-adopting
`selectedTrack` was the bug: `loadTracks` highlights `items[0]`, and adopting a track the element
never loaded reports a phantom paused track to the OS, cache-protects a blob that does not exist, and
disarms the null-track bail in `handleTrackEnded`.

**Two refs, two jobs — do not merge them.** `reconnectTargetRef` is the position an unconfirmed
replacement stream must still reach; `reconnectPositionRef` is the playhead the lyric clock reports
while the replacement sits at zero. While `reconnectTargetRef` is non-null, `inspectPlayback()`,
`handleTrackEnded()`, `resumeAfterScrub()`, `pauseForBuffering()`, `publishMediaPosition()` and the
play-activity stamp all stand down, `startPlayback()` refuses to play the unconfirmed source (a Play
press after a cancelled recovery re-enters recovery at the saved target with `isReconnect: true`,
which spends no extra automatic retry from `earlyStreamRecoveryRef`), and the OS position is cleared
for the gap. The lyric clock is `reconnectPositionRef ?? readMediaTime(audio)`, and returns 0 when
nothing is loaded, so the splat holds the song's real line during the gap instead of snapping to
line 1. The checkpoint is cleared by: a confirmed seek, any accepted user seek (scrub, relative seek,
both restart branches — which also advance `scrubSeqRef` and abort the pending confirmation, handing
the replacement the new target), an explicit pause, a fresh selection, terminal end, sign-out.
`seekReconnectedStream` confirms in a loop so a target superseded mid-wait is confirmed rather than
accepted as success, and a zero target requires settled readiness, not just `currentTime === 0`.

Lyrics are cleared at the **ownership boundaries** (fresh selection, terminal end, sign-out) through
`clearTrackLyrics()`, and `loadLyrics()` runs after the source and `playerTrackRef` are assigned, so
a new song never sings the previous song's schedule while the fetch is in flight. `setLyrics` dedupes
on the lyrics **cache key** (`serverUrl|trackId`), so a reconnect of the same song keeps its reveal
and a different server's same-ID item never reuses a schedule. A transient fetch failure stays
eligible for a retry; a definite "no lyrics" answer is cached.

**Pointer fraction and drawn geometry are the same mapping.** The scrubber draws
`barStride = contentWidth / barCount` with `barWidth = barStride - min(1, barStride / 2)`, so the bars
fill the canvas at every width, and `scrubFromPointer()` maps the pointer through the same content box
(`(clientX - rect.left) * offsetWidth / rect.width - clientLeft`, divided by `clientWidth`) onto
`getAuthoritativeDuration()`. Dividing by the bar geometry (`renderedWidth`) instead made the right
edge of a narrow waveform unseekable — it could never express 100% — and using the raw
`getBoundingClientRect()` width is wrong for the same reason whenever the CSS box differs from the
bitmap (the card's border, DPR scaling). The progress cursor reads the element inside the draw loop,
so it cannot trail the splat behind a React render.

`handleScrub()` writes the position once through `writeMediaTime` and only then decides the cache
pause, and a track in `uncacheableTracksRef` never takes the pause path at all (its fetch returns
immediately, so pausing for it stalls the song for nothing). Its blob continuation runs only for the
newest `scrubSeqRef` **and** the live command, re-seeks only a paused, non-seeking element more than
0.05 s from the target, and resumes only while `scrubPauseCommandRef` still names that command: the
download is for FUTURE selections, the active source is untouched, so the retry defers to what the
element can express. Direct restarts (`handleRestartOrPrev`, the restart branch of `handlePrevTrack`)
go through `restartMediaTime()` so a restart also bumps `scrubSeqRef`, aborts a pending reconnect
confirmation and inherits the scrub pause obligation — a late blob re-applying a superseded seek on
top of a restart is how a restart got undone. `resumeAfterScrub()` attaches the play rejection the
moment `play()` is called and mutates nothing after it: a scrub's pause interrupting an in-flight
`play()` is normal, and the old shape reported that rejection as "Playback failed: The play() request
was interrupted by a call to pause()." while the song played on.

### Track length and auto-advance

`getAuthoritativeDuration()` is the single source of truth for how long the current track is: `Math.max(Jellyfin RunTimeTicks, audio.duration)`. `RunTimeTicks` is exact; on the transcoded `/Audio/{id}/universal` endpoint the browser derives `audio.duration` from how much it has buffered so far, so the estimate can sit well short of the real length. Every end-of-track check, scrub clamp, pointer-fraction mapping and the UI `duration` state use it directly — the old `getPlaybackDuration()` alias is gone, and so is the tempting "a decoded blob's measured length is authoritative" override: for a cached blob the metadata maximum is still what end detection compares against, and a blob that decodes short is refused by the cache gate and marked uncacheable rather than redefining the track's length.

**On the processed-copy route the element's length is not the song's length at all** — a chunk of 6 s of
song at 0.6x is a 10 s file, and the whole file is `1 / rate` longer than the song. `getAuthoritativeDuration()`
therefore takes `Math.max(RunTimeTicks, bakedSongSeconds())` when the route is live and **never** `audio.duration`:
the max would make a 30 s song read 50 s, and every end check would read the song's real end as a truncated
stream and spend the reconnect budget on it. A chunk's `ended` is the end of a FILE, so `handleTrackEnded` asks
the route first (`boundary(media)` → `advanced` / `waiting`) and returns before the reconnect, the queue, the end
cooldown and the "Reached end of current list" line for any boundary the route owns — measured in
`probe-baked-app.cjs` case D (crossed chunk 0's end: 0 extra media requests, 0 reconnect, same song playing).

`handleTrackEnded()` is the only thing that advances playback. It ignores the event unless a track is loaded (`playerTrackRef.current`) and a **play intent is live** (`playIntentRef`) — a player the visitor stopped must never start a song on its own, whether the transfer dies mid-song or a scrub lands on the media endpoint and the browser fires `ended` on the loaded, stopped track. It treats two "the song ended" reports inside `END_HANDLING_COOLDOWN_MS` (3s) as one event via `lastEndHandledAtRef` — the `ended` listener and the 1s poll routinely report the same ending, and honouring both would skip a track and pop the queue twice. (The old `playbackRequestIdRef` compare is gone from here: nothing could change between capturing it and checking it, so it never rejected anything. That ref still guards the async selection path in `handleSelectTrack()`.)

Then, in order: if the stream stopped more than `getEndTolerance(audio)` before the metadata length it reconnects the same track (`earlyStreamRecoveryRef`, `bypassCache: true`, `startAtSec: playedSec`, `isReconnect: true`) instead of throwing the rest of the song away; otherwise it drains the queue, then advances to the next library index, then falls back to `randomTargetId`, and finally calls `finishPlayback('Reached end of current list.')`.

**The tolerance is measured in media seconds, so it scales with the rate the element is running at**
— `getEndTolerance()` divides `END_OF_TRACK_TOLERANCE_SEC` by `Math.max(0.25, audio.playbackRate)`:
at 200% the window is 0.75 media seconds, at 50% it is 3. Read the rate from **the element**, never
from the `effectiveRate` of the render that set the effect up: end detection lives in mount-only
(`[]` deps) effects, and AGENTS.md documents that trap repeatedly — a closed-over rate is the first
render's rate for the life of the page.

There is deliberately **no** attempt to tell "the stream was truncated" apart from "the metadata is longer than the real audio". On a progressive stream `audio.duration` is an estimate that tracks what the element has buffered, so a song cut at 220s of 300 and a complete 190s song filed under 200s of `RunTimeTicks` both look like `currentTime ≈ audio.duration < RunTimeTicks`. Any test that suppressed the reconnect in the second case would suppress it in the first too — which is the bug this path exists to fix. Recovering when the song really was over costs one extra transcode and a short pause before advancing; not recovering costs the rest of the song.

**Entering the near-end window is necessary, not sufficient.** `inspectPlayback()`'s near-end branch
runs from **`timeupdate` and from the 1 s poll**: `timeupdate` is the media-driven clock that keeps
firing ~4×/second on a locked screen while Chrome and Safari clamp the interval to roughly one wake-up
per minute, so gating that branch on the poll alone makes every background track boundary take a minute.
Position inside the rate-scaled window must be corroborated by the stream being genuinely finished:
`elementKnowsItsLength` false (the usual case on `/Audio/{id}/universal`), the buffered **range
containing the playhead** out of bytes (`getBufferedAhead(audio) < BUFFER_AHEAD_SEC`), and no accepted
explicit-seek position (Fix 1's evidence). The stalled-clock branch stays the poll's own, counting the
poll's own samples, and an untrusted duration needs terminal evidence there too —
`getBufferedAhead() === 0`, or `NETWORK_IDLE`, or `audio.error`. The activity stamp
(`lastPlaybackActivityRef`) is stamped by an **advancing** clock, not by "unpaused". A rate change
rebases both watches: `ratechange` and every accepted seek route through
`rebasePlaybackWatches(audio)`, and the poll refuses to evaluate a sample whose rate differs from the
watch's, so a 1× → 0.6× change mid-song cannot spend a reconnect on the sample taken while the rate was
changing. There is still exactly **one** tolerance, read from the element. Residual, documented: a long
stall that happens to sit near the metadata end can still read as terminal — the per-track reconnect
budget is what bounds it, measured at 2 media requests, paused, `Stream could not resume audit-a at
0:01.` (`run.cjs` scenario P1b).

Stream recovery is **budgeted per track, for the whole session**: `earlyStreamRecoveryRef` maps track ID → reconnects used, and `handleTrackEnded` refuses a third one (`MAX_END_RECONNECTS = 2`) with `finishPlayback('Stream ended early: <name>.')`. The budget is deliberately NOT reset by a fresh selection: with a per-playback reset, a track whose transfer is reliably short (a 30-second `RunTimeTicks` filed over a 3-second body) restarted its own prefix on every pick, which is the "a segment of music loops" symptom — measured on a streaming fixture: 3 plays of that song cost 6–7 `/Audio/` requests with the old per-playback allowance, and 2 reconnects with the cap. Only `endLocalSession()` clears the map. The gate is still the caller's `isReconnect` flag, never `startAtSec` — a stream that dies at `currentTime 0` resumes from `0`, and a truthiness test on `startAtSec` would delete the guard and spawn a fresh ffmpeg job every few seconds forever. A fresh (non-reconnect) selection does clear `lastEndHandledAtRef`, so a deliberate pick starts a new end cooldown and a song that ends right after it is not swallowed by the previous end's cooldown.

**A reconnect confirms its position before it plays.** The replacement stream is a brand-new request with no time offset, so `handleSelectTrack` runs `seekReconnectedStream()` first: it waits for a `seekable` range that contains `startAtSec`, writes the position once, and reports success only when `!audio.seeking && readyState >= 2 && |currentTime - target| < 0.05`. It gives up on `RECONNECT_SEEK_TIMEOUT_MS` (15s), on `audio.error`, on `NETWORK_IDLE` with the target unseekable, and — via `scrubSeqRef` — the moment a newer in-app seek owns the playhead, because that seek's target outranks the reconnect's resume point. If the confirmation fails, playback is NOT started blind: `finishPlayback('Stream could not resume <name> at 0:02.')` reports it, because a `play()` that lands at 0 plays the song's prefix from the top, which is exactly the early-replay shape. On success it clears `lastEndHandledAtRef` — the new source is allowed to report its own end — and `reconnectSeekRef` lets `endLocalSession()`/`stopPlayback()`/a new selection abort a pending confirmation.

`handlePrevTrack()` / `handleNextTrack()` use the same fallbacks instead of silently doing nothing when the playing song is outside the current library window (`getSelectedIndex() < 0`): prev restarts the loaded track from 0, next plays `randomTargetId`.

### OS media controls

Media Session is transport-only. The registration effect installs exactly four handlers
(`play`, `pause`, `previoustrack`, `nexttrack`) and clears those four in cleanup.
`mediaActionsRef` holds `play`, `pause`, `prev` and `next`, refreshed by a
`useLayoutEffect` on every render. The callbacks read that ref when invoked, so they
act on the current playback and queue without re-registering on position updates.
The registration effect depends on `selectedTrack`, `isPlaying`, `serverUrl` and `token`.
`play` calls `startPlayback()` and `pause` calls `stopPlayback()`, so a device Pause
cannot start playback through a toggle. No seek action is registered — the user asked for
skip/back only, so `seekto`, `seekbackward` and `seekforward` stay unregistered (an
unregistered action is what keeps the OS from drawing a scrubber the app cannot serve).
The in-app scrubber is unaffected. Its waveform input still calls `handleScrub()`, and the
transport's relative seek buttons call `handleSeek()`, which clamps the target and
delegates to `handleScrub()`.

**Position state is published, in its own effect, and it never re-registers a handler.**
`navigator.mediaSession.setPositionState()` is written from media events — `timeupdate`
(the ~4x/second media-driven clock, which keeps running in a background tab),
`loadedmetadata`, `canplay`, `waiting`, `stalled` and `ratechange` — never from a timer.
`duration` is `getAuthoritativeDuration()`, the same value every end check uses, so the OS
scrubber thumb and the app's own end detection agree; `position` is clamped into it. While
the element cannot honestly express that length (`readyState < 3`) the duration is capped to
`Math.min(length, Math.max(60, position))` — the clock plus a 60-second floor, so a stalled
long track is never advertised as a 6-second song, and `canplay` re-publishes the metadata
length immediately — the OS must not sit on a capped window after the element recovered, and
`waiting`/`stalled` publish the capped state at the stall so the sheet does not keep
advertising a position the element cannot reach. `playbackRate` is omitted above 1: some
browsers reject a rate > 1 and the WHOLE call is lost, which takes the duration with it.
Every call is wrapped in `try/catch` — a rejected position state must never interrupt
playback. Measured on a streaming fixture (dev build, headless Chromium): position states
carried `duration: 18` for an 18-second track and `30` for the 30-second one,
`above1WithRate: 0` at 160%, and the last state after a terminal end was
`{duration: 0, position: 0}`.

Metadata (title, artist, album and artwork) comes from `playerTrackRef.current`, because
the library can highlight a track before the player has a source for it. The effect
reports `playbackState = 'playing'` while the element is playing, `'paused'` for a
loaded track at rest and `'none'` when nothing is loaded, so the OS does not keep a
paused track that no longer exists. `finishPlayback()` and `endLocalSession()` write
`playbackState = 'none'` and clear `metadata` **directly**. `isPlaying` may already be
`false`, and React bails out on an unchanged state value, so relying on that update
alone could leave the old track in Media Session.

### Caching system

Tracks can be pre-fetched as blobs and stored as Object URLs. Four cache modes control what gets pre-buffered (queue-only, queue+nearby, queue+nearby+random, none). Cache is pruned against a configurable MB limit (`cacheLimitMb`, default 256) using an LRU-like strategy with protected tracks: `getProtectedCacheIds()` keeps the selected track, `playerTrackRef.current`, queued tracks, the nearby track and the random target, and `pruneBufferedCache()` also spares `playerTrackRef.current?.Id` in its `cachingMode === 'none'` branch.

`cachingMode === 'none'` really means none: `ensureTrackBuffered()` returns before fetching anything, so no blob is kept and no Object URLs accumulate. The scrubber waveform still needs one decode pass, which `getTrackAudioBlob()` does with a direct stream fetch instead of a cached blob.

Buffer fetches are throttled to `MAX_CONCURRENT_BUFFER_FETCHES = 2` through `acquireBufferSlot()`/`releaseBufferSlot()`. Each uncached track is a full Jellyfin stream, and a transcoded stream spins up an ffmpeg job on the server: firing the current track, its waveform copy and a handful of preloads at once makes the server fall behind, which shows up as the playing track stalling and being cut short. `ensureWaveformCached()` therefore buffers the track first and decodes the scrubber peaks from that same blob instead of pulling a second copy of the song, and preload `<audio>` elements are warmed from cached blob URLs rather than fresh stream URLs. `ensureTrackBuffered()` awaits an already in-flight task instead of returning immediately, because callers such as `ensureWaveformCached()` must see the blob before they decide whether to fetch a second copy. `getTrackAudioBlob()`'s direct stream fetch (the only remaining path that pulls a song outside `ensureTrackBuffered`) queues against the same semaphore; reading a cached Object URL is local and deliberately not counted.

`releaseBufferSlot()` **transfers** the slot: when a waiter is queued it resolves that waiter and leaves the count alone, and `acquireBufferSlot()` does not increment after its await. Decrement-then-wake is the shape that let a third fetch in — a new arrival could take the freed slot in the gap before the waking waiter incremented. Both network paths also run under `MAX_BUFFER_FETCH_MS` with an `AbortController` covering the body read: a Jellyfin stream that stops delivering bytes holds its slot indefinitely, and two stranded slots mean nothing gets cached for the rest of the session.

**The Object URL the element is holding is a lease, not a cache entry.** `playbackSourceRef.current.url`
is that lease. `evictCacheEntry()` returns without revoking when the entry's URL is the held one;
`pruneBufferedCache()`'s `cachingMode === 'none'` branch spares `playbackSourceRef.current?.trackId`
alongside the selected, playing and queued tracks; the cache-mode-change effect calls
`clearBufferedTrackCache(playbackSourceRef.current?.trackId ?? playerTrackRef.current?.Id ?? null)`;
and `handleSelectTrack()` assigns the new `audio.src` (and the new lease) **before** evicting the blob
it just replaced, so there is never a moment with a live Object URL in the element and nothing
protecting it. Measured (P4): play a cached song, pause it by hand, switch the cache mode to `none` —
the held URL is never passed to `URL.revokeObjectURL` (the harness wraps `createObjectURL`/
`revokeObjectURL` to count exactly that), and the next Play tap resumes the same `blob:` with **zero**
media requests. The lease is released once, promptly, on a source change and at sign-out.

`getTrackAudioBlob()`'s direct stream fetch — the only path that pulls a song outside
`ensureTrackBuffered()` — rechecks session identity (server URL + token + the cache-map instance it
started in) **after** `acquireBufferSlot()` and again before publishing "bytes streamed", and aborts the
body of a non-OK response before releasing the slot. A fetch started for an old server or an old session
must not occupy one of the two slots, publish stats, or hand back bytes for a signed-out app.

**A blob is only published after it has been decoded and measured.** `decodeBlobToWaveformPeaks()` returns `{ duration, peaks }`, and `ensureTrackBuffered()` uses that one decode for two jobs: it fills `scrubberPeakCacheRef` (so the scrubber needs no second copy of the song) and it validates the body. If the decode fails, has no duration, or lands more than `END_OF_TRACK_TOLERANCE_SEC` short of `RunTimeTicks`, the track goes into `uncacheableTracksRef` and NO Object URL is published. A cleanly framed short HTTP response is exactly that: a 30-second song filed from a 3-second body decodes to a valid 3-second WAV/MP3 buffer, its `ended` is real, and playing it from cache means the song stops a tenth of the way through with nothing to reconnect (measured: the pre-gate app played such a song from `blob:` three times on ONE `/Audio/` request and stopped at 1.8–2.8 s). `uncacheableTracksRef` is then honoured everywhere the source is chosen — `ensureTrackBuffered()` returns before fetching, `handleSelectTrack()` ignores the cached URL and picks the stream, `bypassCache` adds the entry and evicts any blob already there (the truncated blob would cut the song short again), and `buildSongIntensityPeaks()` falls back to synthetic peaks instead of decoding a body it has already refused. It is cleared by `endLocalSession()`.

A buffer or peak task owns **the map instance it started in**. Signing out and a cache-mode change both replace `bufferingTasksRef` / `scrubberPeakTasksRef` / the peak cache, so after every await the task compares `bufferMapAtStart === bufferingTasksRef.current` (and the peaks task the same way) before publishing a blob, an Object URL, peaks, or deleting its own task entry. Writing into the replacement map is how an old decode resurrects a URL the visitor just threw away — and how it deletes a newer task for the same track ID. For the same reason `clearBufferedTrackCache(keepTrackId)` **carries** the protected entry (URL, info, cache order) into the replacement maps: dropping its only cache reference leaves the Object URL live in the element with nothing left to evict it.

Async results that land in React state check they are still current before publishing: `ensureWaveformCached()` also awaits an in-flight peak task (returning immediately left the scrubber flat for a song whose decode was already running), the peaks `.then()` only paints when `playerTrackRef.current` is still that track, `handleScrub()` captures `scrubSeqRef` so a blob that lands late cannot re-apply an older seek target on top of a newer one, and the library cards dispatch through `selectTrackRef` — they are memoized on `[tracks, selectedTrack?.Id, serverUrl, token, search]`, so a card built before a DSP/transcode/cache-mode change would otherwise select the track with the old settings. Inside an async IIFE the code up to the first `await` runs synchronously, so `ensureWaveformCached()` resolves the "not in this library window" case **before** registering the task: doing it inside would let the `finally` delete a map entry that has not been assigned yet, leaving a settled task parked there and that song permanently without a waveform.

The buffer and waveform tasks both `catch` internally and resolve rather than reject. That matters because every waiter awaits the same task object and the call sites are `void ensureTrackBuffered(...)` / `void ensureWaveformCached(...)` — a rejection would surface as an unhandled promise rejection at each one, skip `buildSongIntensityPeaks()` so the scrubber stayed flat instead of falling back to synthetic peaks, and skip the `.then()` that resumes playback after a scrub-induced pause.

### Worker rendering (`src/lib/render/`) — the OffscreenCanvas render core

The scaffold in `src/lib/render/` moves butterchurn + the ASCII shader into a **classic web worker**
that owns an `OffscreenCanvas`, so the render cost leaves the main thread and a hung renderer can be
**terminated, rebuilt and resynced** instead of freezing the app. `protocol.ts` is the message
contract (`RENDER_PROTOCOL_VERSION`, `buildSettingsSnapshot`), `shims.ts` the worker DOM shims,
`worker.ts` the worker entry and pump, `capabilities.ts` the `detectRenderWorkerSupport()` gate,
`workerClient.ts` the App-side façade (same control surface as `Visualizer`, plus the watchdog).
**`App.tsx` does not use it yet** — `Visualizer` remains the renderer, and the client is opt-in.
Every rule below was measured, and the probe paths are named.

- **Classic worker, not a module.** `new Worker(url)` with no `{ type: 'module' }`: the worker must
  `importScripts()` the same unpkg UMD bundles `index.html` loads, and `importScripts` does not exist
  in a module worker. `worker.ts` therefore has **no static imports** — `protocol.ts`/`shims.ts` are
  reached with dynamic `import()` from inside the entry. Keep the client's literal
  `new Worker(new URL('./worker.ts', import.meta.url))` intact so Vite emits a classic worker chunk;
  `/tmp/opencode/classic-entry-check.mjs` asserts the served entry has no top-level `import`.
- **No `AudioContext`, `Image` or `requestAnimationFrame` in a worker.** butterchurn 2.6.7 writes 21
  math helpers onto `window`, reads `window.devicePixelRatio`, calls `document.createElement('canvas')`,
  loads preset samplers through `new Image`, and constructs `createAnalyser`/`createDelay`/
  `createChannelSplitter` on the AudioContext it is handed. `installWorkerShims()` supplies the whole
  set: `window = self`, a `devicePixelRatio`, a `document` whose `createElement('canvas')` returns an
  `OffscreenCanvas`, an `Image` shim that runs `fetch → blob → createImageBitmap` and then fires
  `onload` **and the global `onload`** (butterchurn's sampler loader waits on the window event, and a
  sampler that never loads renders a black scene), and a `FakeAudioContext`. The fake context is safe
  only because the app never calls `connectAudio` (see "Butterchurn does NOT use connectAudio") — those
  nodes are never used for sound. `patchTexImage2D()` wraps `gl.texImage2D` to swap the shim `Image`
  for its `bitmap`, the only form WebGL accepts. The pump is a `setTimeout` loop: workers have no rAF.
- **`transferControlToOffscreen` is one-way.** After an element's control is transferred the element is
  dead to the main thread for the life of the page, so a restart cannot re-transfer the same node:
  `workerClient.ts` tracks a `transferred` set and `cloneCanvas()`s a fresh element, published through
  `canvas.replaceWith()` (the same DOM slot) only once the fresh worker reports a DRAWN frame — so the
  visitor keeps looking at the last painted frame during a rebuild. The replacement is a
  `cloneNode(false)`, which starts blank: a fallback therefore shows one blank frame before the
  main-thread renderer paints.
- **Load-bearing order: transfer the canvas, THEN construct the worker.** Measured in the browser with
  one worker file and identical messages (`/tmp/opencode/pw/probe-order.mjs`): transfer-then-
  `new Worker` delivers `ready`/`frame`/`stats`/`pong`; constructing the worker first and transferring
  afterwards delivers **nothing at all** — worker→main messages die silently and the watchdog can only
  ever time out. That is why `boot()` calls `transferControlToOffscreen()` before the constructor.
  Delivery under exhausted software GL is *flaky* (`probe-bisect.mjs`: a baseline run delivered 0
  messages once), so treat "the worker is alive" as evidenced by its messages, never by the worker's
  own console.
- **Watchdog: a hang is silence, not slowness.** Cold boot measured in headless Chromium + SwiftShader
  (`/tmp/opencode/pw/probe-minimal.mjs`): `importScripts` 50 ms with a cached CDN, GL context 545 ms,
  the butterchurn constructor **~8.2 s**, first preset ~250 ms ⇒ `ready` ~9 s, with the worker posting
  NOTHING for most of that. A fixed 8 s boot stopwatch killed every healthy software-GL worker and each
  restart paid the compile again, ending in `fallback` on a machine with nothing wrong. The budgets are
  therefore phase-based: boot and pre-first-draw tolerate `BOOT_SILENCE_MS` (12 s of silence) under a
  `BOOT_MAX_MS` (25 s) wall ceiling; only after `firstDrawAt` does the session face `SILENCE_MS` (3 s),
  the ping deadline `ACK_MS` (1.5 s) and the control-ack ceiling `ACK_MAX_MS` (12 s) — the ack ceiling
  is checked **while the worker keeps talking**, so a slow control on a live worker is not a hang.
  Waveform mode and a hidden tab are exempt from the drawing rule. `/tmp/opencode/watchdog-check.mjs`
  simulates all of it with fake timers: a 9 s silent boot survives, 3 s of nothing terminates and
  replays, a dropped `settings` ack restarts at 12 s (not 1.5 s), a ping dies at 1500 ms, 3 restarts
  per 60 s then `fallback`, `start()` starts no more workers, `dispose()` leaves 0 live intervals with
  peak 1.
- **`ready` before the first preset; `readyToDraw` gates the pump.** `worker.ts` posts `ready` right
  after the visualizer is constructed and before loading the first preset, and skips the render branch
  until `readyToDraw` is set in `selectPreset` — butterchurn renders on a preset, so frames before one
  exists are deliberately not drawn. Answering `ready` first keeps the App's boot phase short and puts
  the multi-second compile in the phase that tolerates it.
- **Replay on restart: `init → settings → mask* → preset → audioPort`.** The client keeps the last
  settings, both masks, the preset, title, lyric schedule, media clock and the audio-port factory, and
  re-sends them in that order after a rebuild. Masks are re-encoded per post (`createImageBitmap`
  every time: a transferred bitmap is consumed by the transfer) and a superseded bitmap is closed; a
  restart hands the `MessagePort` again because the worker's died with it.
- **Audio relay: best-effort, client-owned slot ring.** `relayAudio()` copies the caller's three planes
  into one of 6 client-owned `Uint8Array(1024)` slots and transfers **the slot**, never the caller's
  buffers: transferring a caller array detaches it, and the analyser target is shared with the waveform
  canvas — detaching it silences the waveform. A failed post is counted in `getRelayCounts()` and never
  escalates to a restart: a caller-side bug must not restart-loop the worker. `Uint8Array` and
  `Int8Array` are both accepted (`set` wraps, which is exactly the centred-at-128 conversion), a short
  plane is padded with silence, and nothing is posted before `ready`. Proven by
  `/tmp/opencode/relay-check.mjs` (caller buffers intact across 20 relays, 3 distinct transfer buffers
  per post, Int8 −56 → 200, 2 refused posts ⇒ 0 restarts).
- **Media seconds vs wall seconds, in the worker too.** The reveal is media-anchored exactly like
  `Visualizer` (`lyricT = clamp(mediaNow − line.start, 0, joinSpan + jitter + settle)`), where
  `mediaNow` is extrapolated from the last `clock` message as
  `mediaSec + (performance.timeOrigin + now − atWall) / 1000 * rate`; fades, the preset cycle and the
  title card use **visible wall time** rebased over hidden spans. Never subtract an App
  `performance.now()` inside a worker: the worker reports `performance.timeOrigin + performance.now()`
  and `tick(atWall)` sends `atWall` in the same shared wall clock (measured worker−main offset
  ≈ −94…−323 ms, origins shared ⇒ valid for extrapolation). `RenderStats` carries the reveal
  diagnostics (`lyricT`, `lyricOpacity`, `lyricLineStart`, `mediaNow`, `clockRate`, `visibleCycleMs`,
  `hiddenMs`, `masks`) so a real browser can measure the drift instead of inferring it.
- **The relay is throttled to the render rate, and SharedArrayBuffer is not available here.** The
  AudioWorklet tap fires ~128×/s per 128-sample quantum (≈345 messages/s of 3 KB payloads — enough to
  flood the main thread's message handling); relaying every 4th quantum measures 86 arrivals/s with
  3 ms p50 / 76 ms max staleness (`/tmp/opencode/probe-audiobridge.mjs`), which is far under one frame.
  A zero-copy `SharedArrayBuffer` ring needs `crossOriginIsolated`, i.e. COOP/COEP headers on the
  nginx deploy — `capabilities.ts` gates the SAB path on `crossOriginIsolated && typeof
  SharedArrayBuffer === 'function'`, so a plain LAN deploy stays on the relay.
- **`src/lib/audioBridge.ts` is the only module that touches the audio graph, and it does so
  reversibly.** `createAudioBridge()` taps the app's existing analyser (`analyser.connect(sink)`, where
  the sink is a unity-gain **pass-through** AudioWorkletNode wired to `destination` — an unconnected
  worklet is never pulled) and temporarily moves the analyser's own `→ destination` route through that
  sink, so the destination gets ONE copy of the audio, not two. `detach()`, a `processorerror`, a
  closed context and `dispose()` all restore the direct route. Because the sink carries the audio,
  `process()` must never throw: it carries the same `if (!input || input.length === 0 || !output[0])
  return true` guard the phaser worklet uses, and the tap is wired only when `audioWorklet.addModule`
  exists.
- **The bridge's ladder is `worklet → poll → idle`, and only the top rung survives backgrounding.**
  `poll` (no `audioWorklet`: the plain `http://<lan-ip>:26515` deploy) reads `getByteTimeDomainData` on
  a ~33 ms interval — a timer a background tab clamps hard — so it is a fallback, not the design.
  `idle` (no analyser yet, i.e. before the first track is picked) posts silence planes so the render
  worker's feed never starves between tracks, and `attach()` is polled-safe: the analyser appears only
  after a selection, and the tap is picked up on a later tick without re-creating the bridge.
- **The processor batches quanta into a 1024-sample ring and posts every 4th quantum** (`setThrottle`,
  clamped 1..64). Measured in the Node harness (`/tmp/opencode/bridge-check.mjs` — it captures the real
  processor source from the Blob the bridge builds, instantiates the class, and drives `process()` with
  cloning port messages): 200 quanta ⇒ 52 deliveries + 150 dropped, so every quantum is accounted for;
  Float32 → Uint8 is `clamp(floor((1 + sample) * 128), 0, 255)`, i.e. 0 → 128, 1.0 → 255, −1.0 → 0;
  L and R carry the same mono downmix; `dispose()` closes the port, disconnects the node, clears the
  timer, revokes the Blob URL, and a closed port stops deliveries.
- **Bridge planes are bridge-owned and reused** (`silence` and `pollBytes` are single objects; the port
  clone hands fresh bytes for each worklet delivery). Safe *only* because `relayAudio` copies into its
  slot ring — a consumer that transferred what it was handed would detach `pollBytes` and post
  zero-length planes for the rest of the session.
- **Verified in Node, NOT yet in a browser:** audible continuity through attach/detach/processorerror,
  real `importScripts`-free Blob module loading on a plain-HTTP LAN deploy, background/lock-screen
  liveness, and the real staleness numbers. The harness measures the processor and the ladder, not
  sound.

## Tests (`npm test`)

The repo has a real test suite now: **Node 22's built-in runner on TypeScript** (`node --test
"src/**/*.test.ts"`), so there is no test dependency, no runner config, and it works in the same
container as the build. Test files live next to the module (`src/lib/audioEngine.test.ts`), and the
Node test files plus `src/lib/testing/` are **excluded from `tsconfig.app.json`** — the app build
never bundles them, and the app type-check never needs `@types/node`. Keep new test files matching
`src/**/*.test.ts` and keep Node-only imports (`node:test`, `node:assert/strict`) out of app code.

`src/lib/testing/fakeWebAudio.ts` is the harness the engine tests use: a Web Audio graph that
records every connection, so a test asks **which nodes sit between the media source and the
destination**, and records `setTargetAtTime` targets, so a test asks **whether a control reached a
gain the audio flows through**. It also enforces the rule WebKit enforces: a second
`createMediaElementSource` for the same element throws `InvalidStateError`. The engine test is the
shape to copy — DSP tests assert the audible path, never the UI state. That is how the
"volume does nothing on iOS" bug was pinned: the path read `media-source -> analyser -> destination`.

`src/lib/testing/dspMeasure.ts` is the other shared harness: the instrument the DSP tests and the probe pages
use (pitch by normalized autocorrelation, zero-crossing period and jitter, slope-spike counts, AM depth, power
bands, spectrum tilt, chunk-vs-whole equality). It exists so a Node row and a browser row can be given the same
fixture and be expected to agree — `softwareDsp.test.ts` and the 10 `software …` probe rows are the same claims
measured twice.

`src/lib/bakedPlayback.test.ts` drives the processed-copy route on a **fake element that pauses on a `src`
write**, the way the browser does: a route that adopts a chunk and forgets to hand the play back fails here
instead of on a phone.

`src/lib/testing/fakeMesh.ts` is the third harness: the **MediaSource side of the browser** — a `MediaSource` whose
`addSourceBuffer` and `duration` writes **throw in the `closed` state and in the `ended` state** (both measured in
Chromium 149), a `SourceBuffer` that is `updating` for a tick after every `appendBuffer` (so an append while updating
throws, exactly as it does in the engine), an `AudioEncoder` that ships the Chromium 149 chunk shape (`copyTo`, no
`copyToBuffer`, `duration` in microseconds, **no `close`**), an option for the engine with only `copyToBuffer`, an
option for the encoder that accepts every frame and **never emits a packet**, and a fake element that logs every `src`
write. `src/lib/meshPlayback.test.ts` is where "the route appended nothing but the card says live" fails.

**Current count: 316 rows, 0 failing** — 72 engine, 29 route gates (`bufferStretch` 11 + `bakedControl` 18),
13 façade mode/fallback rows, 7 file-route↔element, **31 mesh-route↔MediaSource**, 16 baked-song plan,
26 software-DSP, 18 WAV, 18 WSOLA, 6 phaser-core/worklet-builder, 7 graph-health, 8 pitch-control,
6 auto-sign-in, 12 render-core, **47 mesh byte/encode rows** (`ebml` 14 + `webm` 16 + `meshEncode` 17).
App-level Playwright proofs on this build:
`probe-page.mjs` 29/29, `probe-stretch-page.mjs` **39/39** (21 graph + 10 software + 4 mse + 4 mesh rows),
`probe-baked-app.cjs` 6/6, `probe-buffer-app.cjs` 7/7, `probe-filter-app.cjs` 6/6, `probe-stretch-app.cjs` 4/4,
`probe-silentwatch-app.cjs` row A, `audit-playback/run.cjs` 6/6, `probe-mesh-scrub.cjs` (the app's forward scrub on the
mesh: held playhead, 0.3 s fill, one `src`). Mesh proofs: `mse-init-matrix.cjs` (13 init accept/refuse rows + Chromium's
own writer as ground truth), `mse-tracks-bisect.cjs`, `mse-splice.cjs`, `mse-known-good.cjs`, `mse-play-crash.cjs`
(what crashes the renderer), `mse-encode.cjs` (the chunk API), `mse-encode-order.cjs` (no `queueSize`; output arrives
between `flush()` and its promise), `mse-mesh-play.cjs` (the route end to end: appends, clock, cluster-boundary DSP,
`remove`, `endOfStream`/`ended`), `diag-mesh.cjs` (the app's own MediaSource wiring).

Browser tests are Playwright and are **not** in the repo (Playwright is not a dependency; the
harnesses live in `/tmp/opencode/pw/`, launched with `/tmp/opencode/wk-env.sh`). Chromium runs the
app. WebKit runs here too — see the next section before trusting a WebKit result.

## WebKit: what this machine can and cannot prove

Playwright's WebKit (`~/.cache/ms-playwright/webkit-2405`, Safari UA 605.1.15) launches on this box
with **no root**, using a local library prefix — `/tmp/opencode/wkprefix` of extracted `.deb`s
(`apt-get download` + `dpkg -x`), Mesa EGL matching the system gallium (`libegl-mesa0` +
`mesa-libgallium` + `libgl1-mesa-dri` **at the system's version** — a 26.2.4 EGL against 26.0.8
gallium fails), `__EGL_VENDOR_LIBRARY_FILENAMES` pointing at the prefix's `50_mesa.json`,
`LIBGL_ALWAYS_SOFTWARE=1`, and `xvfb-run`. `minibrowser-wpe/MiniBrowser` was patched to append
`LD_LIBRARY_PATH` (`export LD_LIBRARY_PATH="${MYDIR}/lib:${MYDIR}/sys/lib${LD_LIBRARY_PATH:+:…}"`):
the stock wrapper **wipes** the inherited path, so every system library the bundle needs disappears.

**It cannot test audio.** With no sound device, WebKit does not degrade — it aborts:
`new AudioContext` + `resume()` throws `InvalidStateError: Failed to start the audio device`,
`getByteTimeDomainData` after `createMediaElementSource` **kills the web process** (Playwright
reports `PAGE CRASH`), and plain `<audio>` playback crashes it as well. `GST_AUDIOSINK=fakesink`
and a userspace `pulseaudio` do not fix it (its library chain is unbounded to fetch). So:
WebKit here proves the **JS/API surface** — `AudioWorkletNode` is `undefined` in this build,
`webkitPreservesPitch` is absent, `preservesPitch` is present, `OffscreenCanvas` and
`transferControlToOffscreen` are functions, `navigator.audioSession` is absent. Audio and media
behaviour are proven in **Chromium** and on **the device** via `dsp-probe.html`.

`dsp-probe.html` (repo root, dev-only, served by `npm run dev` and copyable into `dist/`) is the
device rig: open `http://<server>:26515/dsp-probe.html` on the iPhone/Mac, tap **Run probe** (a
gesture is required to start audio on mobile), and it measures each DSP effect at the engine's own
analyser — volume as an RMS ratio, low-pass as the >2 kHz energy ratio, phaser as band spread over
time, speed as media-time advance plus `ended`/`error` watching — and prints JSON to paste back.
It is the only way the iOS symptoms get a real measurement, and `isIOS` there is derived from the
device (including the iPad `maxTouchPoints` case), so it exercises the engine's real branch.

The probe is a **build entry** (`vite.config.ts` → `rollupOptions.input.main` + `.probe`), which is
load-bearing: a page that is not an input is never emitted into `dist/`, so it 404s on the deployed
app while `npm run dev` happily serves it from the repo root. Its engine import is relative
(`./src/lib/audioEngine.ts`) for the same reason — production has no `/src` path. Verify a probe
change with `npm run build && ls dist/dsp-probe.html`, and run it in Chromium through
`/tmp/opencode/pw/probe-page.mjs` against `vite preview`.

**Fixed: the low-pass now removes the top end (dry/wet crossfade).** The defect was the graph shape:
`source -> masterGain` (dry, unfiltered, always full level) ran in parallel with
`source -> splitter -> monoSum -> lowpass -> merger -> lowPassMix -> masterGain` (wet, filtered), and
`reconnectGraph()` ramped only `lowPassMix` (0.82 clip-guard on / 1 off / 0 filter-off). The dry path
was never attenuated, so switching the filter on **added** a band-limited copy to the full-band
original instead of filtering it: white noise measured the >2 kHz share at 0.914 with the filter off
and 0.914 at 55 Hz in Chromium (0.910 → 0.910 on iPhone Safari).

The fix (measured, `npm test` 15/15): the dry branch is a `GainNode` between the source and the master
gain, and `reconnectGraph()` ramps dry and wet against each other at one context time and one rate
constant (off 1/0, on unguarded 0/1, on guarded 0/0.82, bypass 1/0). The mono sum is 0.5 so the L+R
addition is unity for coherent channels instead of 2×. Same probe, same fixture, Chromium: **>2 kHz
share 0.914 → 0.035**, peaks 0.211 → 0.008; coherent 40 Hz bass at the app defaults peaks **0.367**
(2.64 predicted for the old shape, which clips). The engine tests assert this on the audible path:
no live route may bypass the filter when it is on, the dry/wet pair must sum near unity in every
state, and 0 dBFS coherent bass must stay under the ceiling.

### Band Pass + Resonate: the measured shape (Low Pass card, `filterMode` / `resonateEnabled`)

The card now offers **Low Pass** (the shipped single cutoff) and **Band Pass** (a high-pass at the
low edge feeding the low-pass at the high edge), plus **Resonate**, which mixes the filtered copy on
top of the song instead of handing the song to it. Shipped defaults: mode `lowpass` (so an existing
visitor's card is unchanged), band **1–110 Hz**, **Q 0.8**, **Resonate on**, and the shared Q
default is 0.8 — which is also what the card's Reset button had always said.

**Resonate is a blend, not a switch: `resonateBlend` (0..1, default 0.5) is the dry (unfiltered) share**,
the card's "Resonate Blend" slider, `data-filter-blend` on the card, persisted in the settings blob. The pair
is normalized at every position — `dry = blend`, `wet = (1 - blend) × (clip guard ? 0.82 : 1)` — so the slider
can never reach the dry 1 + wet 1 shape this file documents as the original defect, and the endpoints are the
two states it replaces: blend 1 = the unfiltered song, blend 0 = the filter replacing the song. The graph
(`setResonateBlend` → `reconnectGraph`) and the software render (`SoftwareDspRenderer`'s pair) compute it from
the same numbers, and the card's own wet share is `(1 - resonateBlend) × guard`, so what the card prints is what
the graph ramps (`probe-filter-app.cjs`: on at the default writes **0.5 / 0.5 / 0.41**, Resonate off writes
**0.5 / 0 / 0.82**). Measured: blend at the default on coherent 40 Hz bass through the 55 Hz filter peaks
**0.363** at 1x and 0.5x (0.359 with Resonate off) against the 0.99 ceiling, and the software row on rendered
noise keeps every peak ≤ **1.001**.

Measured in real Chromium (`/tmp/opencode/pw/probe-page.mjs` against `dist/dsp-probe.html`, **29
rows, 0 failing**; the band rows use `bands()`, which sums the dB bins as linear power per range):

- **Both edges do their job.** Band 200–1000 Hz on white noise: rumble 20–90 Hz power ×**0.039**,
  top 3–12 kHz ×**0.037**, peaks 0.208 → 0.023. The middle 300–800 Hz measures amplitude **0.533**
  against a predicted **0.387** — the prediction being the biquad product ×(1/√2), because with
  Resonate off the band sits behind the 0.5 mono sum, which is −3 dB for *uncorrelated* noise and
  unity for coherent. The row compares against that prediction, not against 1.0: a band pass is not
  supposed to leave the middle at the level of the unfiltered dry branch.
- **Energy shares cannot show an edge working.** With the filter on, the total shrinks by the same
  factor as the removed band, so every share stands still (measured: rumble share 0.0036 → 0.0031
  with a 200 Hz edge, peaks down 9×). The row prints shares in the JSON and asserts on **absolute
  power per range**.
- **Resonate brings the top end back and stays bounded.** Band 200–1000 guarded: rms
  0.0079 → 0.0596 with the 3–12 kHz share ×24, peak 0.019 → 0.109. The rms rise is far bigger than
  the 0.82 → 0.91 gain pair because a dry copy of white noise carries the whole spectrum while the
  wet copy is an 800 Hz slice — **the level rise of a band blend is not the pair's gain sum**, and
  the ceiling claim is measured on the level-critical material instead: 40 Hz coherent bass through
  the 55 Hz filter with Resonate ON peaks **0.363** at 1× and 0.5× (0.359 with Resonate off),
  against 0.99. With the filter off the switch is inert: rms ratio **1.000**.
- **The filter-authority row runs with Resonate off, on purpose.** The "LOW-PASS removes the top
  end" row measures the crossfade (0.933 → 0.002 share, 43.5× peak drop); with Resonate on the
  unfiltered copy is deliberately mixed back in, so measuring authority through it measures the
  blend. The probe's `opts` set `resonateEnabled: false` and the Resonate rows drive the switch.
- **Frequency sliders are mapped by ratio** (`RangeSlider scale="log"`, and the cutoff slider uses
  the same mapping): value = min·(max/min)^position, so half the 10–10000 Hz track is the geometric
  middle **316 Hz** (measured in the real UI, graph filter at 316 Hz) — a linear track puts the
  app's 55 Hz default at 0.45% of the bar and a 1–25000 Hz band cannot be expressed at all.
- **App-level proof** (`/tmp/opencode/pw/probe-filter-app.cjs`, 6/6 green): the card's
  `data-filter-*` attributes match the coefficients `createIIRFilter` was handed (1–110 → high-pass
  1.0 Hz + low-pass 110.0 Hz, Q 0.8, pole radii < 1, all coefficients finite); a profile written
  before the band existed lands on the shipped Low Pass shape with a finite biquad; the edges follow
  the card (400/1100 → 400.0/1100.0, **one** live low-pass — the superseded biquad is not feeding
  the mix); the app's own gain automations read **0.5/0.41** with Resonate on and **0/0.82** with it
  off; and mode/edges/Q/Resonate round-trip through `jellyfindsp.settings`.
- **The card refuses an inverted band**: typing 400 into the low edge while the high edge is 110
  lands on 109 (`maxVal - 1`), and the engine's `clampFilterEdges` keeps low < high as well. The
  card's card-level probe case sets the high edge first for that reason.

### The analyser's 8-bit window is a quantizer: measure on the 32-bit taps

`AnalyserNode` has two windows and they are not the same instrument.
`getByteTimeDomainData`/`getByteFrequencyData` return **8-bit** values: time samples quantize to
`1/127` (centre 128), and the frequency bins saturate at the ceiling. `getFloatTimeDomainData` and
`getFloatFrequencyData` are the same FFT with no quantization step and dB values. Every measurement
the app and the probes make about *level*, *spectrum* and *whether audio is flowing* now uses the
float taps, and the probes print `tap=32-bit|8-bit` in every row. What the 8-bit window cost:

- **A quiet song reads as exact silence.** The LSB is 1/127 = 0.00787, so any sample under
  **0.5/127 = 0.00394** rounds to 128 and the whole 2048-sample window reads `128` everywhere.
  Measured in Chromium with the app's own defaults (55 Hz low-pass + clip guard, master 0.5) on a
  music-like fixture (`/tmp/opencode/pw/probe-silentwatch.cjs`): **at 0.5x, 17 of 17 windows read
  EXACT 128s**, context `running`, media clock advancing, `audio.error` null; at 1x with master 1.0
  **5 of 11** windows read exact 128s; at 1x with the app's defaults the >2 kHz energy share reads
  **0.88** on bytes (true value 0.035, measured on the same page with the 32-bit spectrum). That is
  the app defaults at the app's own slowest Speed: the byte window reports "the graph is dead" for
  a graph that is playing the song.
- **A spectrum ratio computed on 8-bit bins sits on the floor.** The iOS low-pass row read
  0.910 → 0.417 while the level collapsed 35x — the bins cannot fall proportionally, their bottom
  is quantized noise. Sum the dB bins as linear power (`10^(db/10)`) and the ratio means what it says.
- **Phaser variance on 8-bit bins measures saturation.** The old row reported "off 29 → on 4251" at
  a level that saturated the bins; on the dB bins the same dry/wet comparison is comparable in the
  same units.
- **Saturating the tap is the opposite failure, and it is detectable.** A full-scale fixture
  (tone peak 1.0, coherent bass peak 1.16 at the app's defaults) pins the byte window at 0/255:
  Chromium reports 73% of samples in the outer 10/255 bands, rms 1.032, and an "all-128" rate of 0%.
  So a low all-128 rate is *not* evidence of a healthy signal — check the peak. The probes' fixtures
  peak 0.5–0.85; the stretch probe's 0.5x + guard row measures peak 0.346.
- **The 8-bit view is derivable, so prove the floor by comparison, not by faith.** Writing
  `128 + round(v * 127)` into a `Uint8Array` reproduces the window exactly, which is how
  `/tmp/opencode/pw/probe-silentwatch.cjs` and `src/lib/audioEngine.test.ts` measure "the byte tap
  sees nothing where the float tap sees the song". `src/lib/testing/fakeWebAudio.ts`'s analyser now
  carries a `level` and reports it through **both** taps (byte = quantized, float = exact), so a
  Node test can assert the floor itself: the 32 rows there include "the float peak IS the graph
  level", "half the master gain halves the float peak", and "the byte window reads centre on a graph
  that is delivering signal".

### Probe measurement rules (each one is load-bearing)

- **A clock ratio is measured over the PAGE's own wall clock, never over the harness's nominal step.**
  `page.evaluate` is queued behind rendering, so a nominal 2000 ms step is a ~2400 ms step and a ratio
  built from the nominal number invents a 20% speed error: `probe-buffer-app.cjs` case E read **1.245**
  for an element the app is running at exactly 1×. Sample `{wall: performance.now(), media}` in the
  page, in one call, at both ends of the window. Take the **median** per-step rate for a multi-sample
  window (so a seam's frozen step is not charged against the Speed) and report the lag and the paused
  sample count next to it.
- **A "one `src`" claim counts writes on the element that makes the sound.** The app's player is
  `.native-player`; the cache warms bare `new Audio()` preload elements from the same blob URLs, and
  the selection legitimately writes the stream URL before the route adopts its own. Counting every
  `src` write in the page charged the mesh 3 writes for a scrub that wrote none. Attribute the write
  to the element (`this.className` in the prototype setter) and count writes **from the action under
  test** — snapshot the count before the scrub, require zero new player writes across the fill.
- **A gate built from a published field reads the field the LIVE shape publishes.** The processed copy
  has two shapes and their mappings differ: the file route's shape carries `baseMedia` (the element's
  file starts at the chunk's base), the mesh's carries `base: 0` + `padSec` (one timeline, plus the
  pre-skip pad the player drops). Reading only `baseMedia` made case E compute `NaN` — and a NaN gate
  is a red row about the harness, not about the app. State the expectation per shape
  (`element = (media − baseMedia) / rate` vs `element = media / rate + padSec`) and print the mode.
- **A row must never pass on a silent measurement.** Every level/spectrum row requires signal
  (`peak > 0` / `rms > 0` / `pitchHz > 0`) before its comparison. The bass row passed with five peaks
  of 0; the two PITCH rows passed with `base 0 Hz -> 0.5x 0 Hz`; the clipping row passed on peak 0.
  A silent measurement is a FAIL that says "no signal", not a green row.
- **Fixtures must have a valid `fmt` chunk.** In a RIFF WAV header, offset 20 is **wFormatTag**
  (1 = PCM), 22 is **channels**, 28 byte rate, 32 block align, 34 bits-per-sample. The probe's
  generators wrote channels at 20 and bits at 22, so stereo was announced as format tag 2 (ADPCM)
  and every stereo fixture died with `MEDIA_ERR_SRC_NOT_SUPPORTED` (`NotSupportedError` on `play()`),
  while mono worked only because both swapped values were 1. A 16-bit stereo fixture with the fields
  in the right places decodes at the right length in Chromium (`/tmp/opencode/pw/wav-matrix.mjs`).
  A fixture that decodes short is invisible in a row that only compares two states of the same
  fixture, and is fatal in one that needs N seconds of media.
- **Spectrum rows must settle.** The gains ramp with a 0.04 s time constant and the analyser smooths
  frequency data at 0.76, so at 250 ms after a toggle the probe reads 0.910 where the settled value is
  0.035. The low-pass row samples both and reports the lag in its detail; the pass uses the settled one.
- **Record the peak with every spectrum reading.** The analyser's bins are 8-bit, so a signal at the
  ceiling saturates them and the spectrum reads flat. The old phaser row (max−min of a summed band at
  a 1.82-summed level) reported "off 29 → on 4251", i.e. it measured saturation, not the phaser; at
  the honest unity level the same metric read 7952 → 4220 and failed. A phaser **sweeps**, so the
  measurement is per-bin variance over time (measured 83 → 199, peaks 0.211 → 0.484, all below the
  ceiling).
- **Gecko's 4/25 is the suspended-context signature, not twenty new bugs.** Headless Firefox 162
  starts the context `suspended` and `resume()` never settles, so the graph is built and the element
  plays while the analyser is silent; every row that needs signal reports "no signal" and fails, and
  the rows that pass are the API/media-clock ones (platform report, mid-song rate change, pump health,
  topology). That is the evidence for the two App-side rules
  above (never gate on `await resume()`, and detect a silent graph and use `forceBypass`).
- **Judge smoothness on the tone, not on the fixture's click.** The pitch fixture's 6 ms 2.4 kHz click
  is a slope discontinuity by design (~24x the tone's median slope), so a frame containing one reads
  as "grains": the SMOOTH rows failed at 0.7x in Chromium while pitch, jitter and the click gap were
  all perfect. Take the quietest 40% of frames by high-band energy (spread over the window) and
  measure jitter/spikes/pitch on those; a fixed multiplier on the median fails at slow rates, where
  the burst stretches and the analyser smears it below the threshold.
- **The click-fixture SMOOTH row cannot run at 0.5x.** The analyser frame is 46 ms of media, so the
  fixture's click is 10 ms of it at 0.6x and 12 ms at 0.5x: at 0.5x a quarter of every frame IS the
  click and no frame filter excludes it, so that row measures the fixture's own designed
  discontinuity. It runs at 0.9/0.7/0.6 only, and the `SMOOTH (pure tone, no clicks)` rows at every
  rate are the answer (measured in Blink: period 4.55 ms exact, jitter 0.0025, 0 spikes, 220.5 Hz at
  1/0.9/0.7/0.6/0.5x).
- **Measure the click train by autocorrelating the burst envelope, not by threshold-and-merge peak
  counting.** Merging lobes within 150 ms did not stop it: at 0.5x the detector reported a 292 ms gap
  (11 peaks) because a stretched click develops side lobes ~290 ms apart and a train counted twice
  has half the true period. Correlate the median-subtracted envelope over
  `[want x 0.55, want x 1.7]` and take the strongest lag — a periodic train peaks at multiples of its
  own period, so there is no threshold to tune, and the search window keeps the unstretched 252 ms
  train from winning at 0.5x. Measured in Blink: 277/360/419/504 ms at 0.9/0.7/0.6/0.5x.
- **A loudness click detector must use a SHORT window.** Whole-frame rms is a 46 ms average, and a
  6 ms burst riding on a 0.3-amplitude tone moves it ~3% — indistinguishable from the tone at any
  threshold (the first version found 0 peaks everywhere). Scan 128-sample (2.9 ms) windows and take
  the loudest: the click's attack reads ~1.6x the tone, and the two detectors now agree within a few
  ms on every rate in Blink (loudness 277/352/419/504, high-band 277/360/419/504). Report **both**
  gaps and their correlation strengths, so a disagreement is visible in the row.
- **State the frame count and refuse to pass on a thin window.** iOS throttles `setTimeout` hard when
  the screen locks: the same 1.5 s wall-time window collected 75 frames with the screen awake and
  **2-3 frames** locked, and the statistics from 2 frames (period 1.16 ms, 9840 spikes/s) looked like
  a DSP failure. Collection is now by frame count (45 frames, capped at 2.2 s wall), every row prints
  `N of M sampled (need 20)`, and the `probe pump health` row lists every window's frame count so a
  throttled run reads as UNMEASURED instead of failed.
- **`clickIntervals` is for the click fixture only.** A clickless fixture has no bursts to find, and
  sampling it for them reports phantoms (measured: 6 "clicks" and a 517 ms gap on the pure tone), so
  `measure(rate, preserve, withClicks)` skips the detector entirely for it.

### Stretch-probe measurement rules (`dsp-stretch-probe.html`)

The worklet rows compare a DSP effect against a *reference measured in the same run*, so the fixture rules
above apply twice over, and these three are specific to the stretch:

- **Pitch and texture are judged on the clickless tone, duration on the click fixture.** The click
  fixture's 6 ms 2.4 kHz burst is a designed slope discontinuity ~24x the tone's median slope: the first
  sweep reported "unity pass-through, 992 spikes/s", which is the **fixture**, not the DSP. So
  `pitch/period/jitter/median-slope/spikes/AM depth/rms/peak` come from a clickless 220 Hz tone and the
  click train is used only for the duration row.
- **AM depth is the warble metric; a zero-crossing count cannot see it.** WSOLA's failure mode is
  per-cycle amplitude modulation (the crossfade seams), and a quiet cycle still crosses zero. Measure the
  peak of every cycle (walking the frame by the mean period) and report its standard deviation over its
  mean. The clean shifter reads 0.0000; this is the number that separates "warble" from "smooth".
- **Report media advance with every row, and let a row with no advance FAIL as UNMEASURED.** A stalled
  low-rate stream makes every DSP statistic meaningless (and looping a stalled fixture is how a sweep
  silently measures silence): each row prints `media advanced X s in Y s wall at Zx, N/M frames (D
  dropped as silent), readyState R`, and the pump gate is `frames >= 12 && mediaDelta >= 0.5 * wall * rate`.
- **Prove the node is in the graph before believing any stretch row, and capture console *warnings*.**
  A worklet that never loaded, or a processor that died on the audio thread, fails silently: the app plays
  the un-stretched song with the switch on. `hasPitchStretchNode()` is therefore its own row, and the
  harness (`/tmp/opencode/pw/probe-stretch-page.mjs`) collects `console.warn` as well as errors, because
  the engine's worklet-load failures are warnings.
- **Read past the warm-up and past the ramp.** The worklet needs ~4096 samples (~85 ms) before it emits,
  the engine's crossfades ramp with a 0.04 s time constant and the analyser smooths at 0.76, so the probe
  settles 900 ms after every setting change before sampling — a reading taken 250 ms after a toggle
  reports the transition.
- **The instrument row runs on the app's material, not on the tone.** `instrument: the 8-bit window calls
  the filtered song silence, the 32-bit window does not` plays a music-like fixture (80 Hz bass, a 6-harmonic
  330 Hz mid band, noise hats, a kick — broadband energy that the 55 Hz default cutoff throws away) at the
  app's own defaults, and asserts engine facts: the 32-bit tap carries signal in every frame it keeps, the
  filter is what attenuates it (rms on vs off), the context reports `running` while the byte window sits on
  its centre value, and the stretch stage is audible at that floor with Time Stretch on. The byte-window
  percentages are **printed, not asserted** — how much of a window sits at the centre is a property of the
  fixture, the rate and the GPU (this Chromium run: rms 0.0218 at 0.5x through the filter, 0.188 with the
  filter off, 8% of bytes at centre, 0 of 48 whole frames the byte tap calls silent), and the app-level
  conclusion from it is proved by `/tmp/opencode/pw/probe-silentwatch-app.cjs`. A single tone is the wrong
  fixture for this row: a 220 Hz sine behind the filter keeps enough slope to move bytes (measured
  50.1% at centre at both 1x and 0.5x), so it cannot show a song disappearing under the LSB.
- **Every row prints which tap it read** (`tap 32-bit`, plus the byte window's share at centre in the same
  frames), and falls back to bytes with the row saying `tap 8-bit` on an engine without the float taps.

### Blink vs iOS at slow speed, measured side by side (device run 3)

**Blink is the clean engine, and the pure-tone rows are the evidence.** At 0.9/0.7/0.6/0.5x with
pitch held, Blink reads period 4.55 ms (exact), jitter 0.0025, **0 slope spikes**, pitch 220.5 Hz and
flat rms, and the click train stretches 252 → 277/360/419/504 ms — waves elongate, pitch holds,
nothing is chopped. The iPhone run (26 rows, `topology=dsp`, dry/wet build) adds:

- **iOS granulates on a healthy window at 0.9x, and the pump row is what proves it.** The pure-tone
  row at 0.9x measured 76 frames, 0 gap frames: pitch held at 220.2 Hz, slope spikes 64.6/s (well
  under the 200 bar), rms 0.2122 → 0.2017 — but zero-crossing period 4.55 → **2.05 ms** with jitter
  1.43. So WebKit's pitch-preserving stretch modulates the waveform enough to scramble zero-crossing
  spacing while producing few hard splice edges. The period/jitter half of the SMOOTH bar is the
  sensitive one on iOS; the slope-spike half is not.
- **The same run's 0.7x/0.6x/0.5x pure windows collected 3, 2 and 2 frames** (1.5 s of wall each,
  75 frames earlier in the same run) — the screen locked mid-run. Those rows are UNMEASURED, not
  failures, which is exactly why the pump-health row and the `N of M sampled (need 20)` requirement
  exist. The one usable number from them: rms falls 0.2122 → 0.1814 → 0.1494 → 0.1708 with peaks
  steady at 0.31-0.34, i.e. **attenuation, never clipping**.
- **`preservesPitch = false` is a no-op on iOS** (see above): the PITCH-follows row cannot pass there
  by construction, and the row detail says so.
- **The filter and the guard measure right on the device.** 40 Hz coherent bass at the app defaults
  peaks 0.367 / 0.375 / 0.367 (1x / 0.6x / 0.5x), 0.508 with the filter off, 0.188 at master 0.5 —
  identical to Blink, and far from the ceiling. Low-pass share 0.910 → 0.795 with peaks collapsing
  0.289 → 0.008 (**37x**), phaser variance 219 → 336, volume rms ratio 0.256, and a mid-song change
  to 0.6x advanced 1.00 s of media in 2.2 s of wall with no `ended` and no `error`.

### Slow speed on iOS is granulation, measured (iPhone 18.7.8 / Safari 18.7.8)

The device numbers the last probe run produced (`topology=dsp`, dry/wet build): volume ratio 0.256,
low-pass **0.909 → 0.437** share with peaks collapsing **0.281 → 0.008** (35x — the fix works on
WebKit; the share ratio reads high because the analyser is left on its 8-bit floor), phaser variance
206 → 332, mid-song 0.6x advanced 1.00 s media in 2.2 s wall, no clipping at 0.5x (peak 0.25, rms
0.0649), coherent 40 Hz bass 0.375 / 0.375 / 0.367 (1x / 0.6x / 0.5x with filter + guard), 0.516 with
the filter off, 0.188 at master 0.5.

### Slow speed on iOS: 48 kHz, suspensions, and what "granulation" really was

The probe's iOS numbers need four facts to be read correctly, all measured on the device:

- **iOS renders the graph at 48 kHz.** With the 44.1 kHz constant the probe read a 220 Hz fixture as
  202.3 Hz, and every period comparison was off by 9%. Every frequency/period reading uses
  `engine.getAudioContext().sampleRate` (the row detail prints `context at … Hz`).
- **iPhone Safari suspends the AudioContext repeatedly inside one run** (measured: 7 suspend/resume
  pairs). The probe now arms the engine's own watch (`engine.setResumeIntent(true)`) and every
  measurement drops frames whose level is under 15% of the window median, reporting them as
  `silentFrames` in the row detail. The scary numbers from the first per-rate run — 18884 and 21834
  slope spikes/s at 0.7x/0.6x — were silence-to-signal edges, i.e. measurements of the suspension.
- **`preservesPitch = false` has no effect on iOS — confirmed three runs in a row.** With Adjust Pitch
  ON at 0.6x the pitch stayed at the base value (202.3 Hz on the 44.1 kHz-scaled reading, 220.2 Hz
  once the probe used the live 48 kHz rate) where the rate implies 121/132 Hz
  (`webkitPreservesPitch` is absent in Safari 18.7.8's element, and writing `preservesPitch = false`
  does not make the pitch follow the rate). The "Adjust Pitch" checkbox is therefore a no-op on iOS,
  and any App-side answer must not assume it works. Blink does honour it: 220.5 → 132.4 Hz at 0.6x.
- **Judge smoothness on a clickless fixture.** A 6 ms 2.4 kHz click is a designed discontinuity and a
  phase vocoder's own artifacts land in the same statistic, so the click fixture's SMOOTH row failed
  at 0.9x in Chromium while the pure tone at the same rate measured period 4.55 ms, jitter 0.0025 and
  0 spikes. `SMOOTH (pure tone, no clicks) at 1/0.9/0.7/0.6/0.5x` rows are the clean answer, and they
  pass on Blink at every rate with the pitch held at 220.5 Hz.

**At 0.5x with Adjust Pitch OFF, WebKit granulates:** pitch 202 → **1102 Hz** with clarity 0.945
→ 0.42, zero-crossing mean period 218 → **17 samples**, jitter 0.0015 → **1.92**, slope spikes 0 →
**2885/s**, rms 0.2147 → 0.15. With Adjust Pitch ON it is worse: 11542 spikes/s, jitter 1.38, and the
pitch reads 205 Hz (not the 101 Hz the rate implies). The high-band burst rate collapses to ~97 ms,
i.e. the detector is firing on grain edges. At 1.5x the same device is clean (213 Hz, 0 spikes, gap
240 ms), so this is specific to rate < 1 — and the peak (0.25) says plainly it is not clipping.
Chromium at 0.9/0.7/0.6/0.5x is clean at every rate: pitch held exactly (220.5 Hz), click gap
252 → 266/359/409/494 ms, 0 spikes on tone frames. The probe measures 0.9/0.7/0.6/0.x per rate
because the app's Speed floor is 0.6, so the device run says where WebKit's stretch breaks.

### Awake-screen device run (iPhone 18.7.8 / Safari 18.7.8, deployed bundle, `topology=dsp`)

Every window collected 45 frames (`probe pump health` green across all twelve windows), so these are
measurements rather than throttled samples. The probe ran against
`https://jellyfindsp.prnt.ink/dsp-probe.html` with the screen awake, context at 48 kHz, and eight
suspend/resume pairs (the engine's own watch reported `resume:ok->running` each time).

- **The DSP is audible on WebKit and does what the app says.** Volume rms ratio **0.256** for
  1.0 → 0.25; low-pass >2 kHz share 0.910 → 0.417 with peaks collapsing **0.281 → 0.008 (36×)**;
  phaser per-bin variance 90 → 177 with peaks 0.281 / 0.547; a mid-song change to 0.6× advanced
  1.00 s of media in 2.2 s of wall with no `ended` and no `error`.
- **Pitch is held at every speed and nothing clips.** Adjust Pitch OFF: 220.2 Hz → 220.2 Hz at
  0.9/0.7/0.6/0.5× (clarity 0.90–0.945), and the click train stretches 252 → **276 / 372 / 432 /
  528 ms**, i.e. the waves elongate instead of being chopped. Peaks: 0.34 pure tone, 0.75 on the click
  fixture, and **0.367 for 40 Hz coherent bass at the app defaults at 1×/0.6×/0.5×** with the filter
  and guard on (0.5 with the filter off, 0.188 at master 0.5) — the 0.99 ceiling is never approached.
  The level *falls* with the rate (rms 0.215 → 0.168 → 0.155) rather than riding on it.
- **What WebKit charges for the stretch is grain, and the pure-tone rows now show its shape.**
  Autocorrelation keeps reporting 220.2 Hz at every rate, while the zero-crossing statistics collapse:
  median slope **0** (0.00781 at 1×), slope spikes ~**21k/s**, mean zero-crossing period 4.55 ms →
  1.94 / 1.56 / 0.89 / 1.19 ms with jitter 1.5–1.9, and the probe's own silence filter dropping
  **6/45 frames at 0.6× and 12/45 at 0.5×**. A zero median slope beside 20k spikes per second is a
  **stepped** signal — flat plateaus with hard edges — which is the texture the ear hears as
  granulation/warble. So those rows fail the *period/jitter* half while the pitch, level and clipping
  bars pass: the defect is texture. Not pitch, not level, not clipping, not the graph.
- Adjust Pitch ON still cannot make the pitch follow the rate (220.2 Hz at 0.6× with all three element
  properties written `false`), matching the four earlier runs. That is why the switch is hidden on
  iPhone/iPad with the explanation in its place (`src/lib/pitchControl.ts`).

The same probe passes: volume (rms ratio 0.255 for 1.0 → 0.25, i.e. the master gain is in circuit —
the iOS bypass fix, measured on real audio), phaser (band spread 31 off → 4217 on), mid-song speed
change (1.30 s of media time in 2.2 s of wall at 0.6x with no `ended`/`error`), and no clipping at
0.5x in Chromium (peak 0.461). Those are Chromium numbers; the iOS/iPad side of speed clipping,
`preservesPitch` and the restart symptom still need the device.

### The probe is a three-engine comparison rig

`/tmp/opencode/pw/probe-page.mjs --engine=chromium|firefox` runs the built probe in Blink and
Gecko; Safari's numbers come from the device (iPhone 18.7.8 results are quoted below). Firefox 162
downloads and runs here with `PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=true`. The pitch/elongation
section is a **220 Hz tone carrying a 6 ms 2.4 kHz click every 250 ms of media time**: pitch is read
per analyser frame by normalised autocorrelation, choppiness by zero-crossing-interval jitter plus
sample-slope spikes, and the stretch factor by the click interval measured in **wall** time (a
broadband loudness detector cannot see a 6 ms transient inside a 46 ms frame — the 1 kHz+ energy
share can, which is why `clickIntervals` reads the spectrum). Blink at 0.5x: pitch 220.5 → 220.5 Hz
preserved, 110.5 Hz with `preservesPitch=false` (pitch follows the rate, as "Adjust Pitch" means),
jitter 0.0025 → 0.0025, slope spikes 0 → 0 per second, rms 0.2155 → 0.2149, click gap 246 → 504 ms.
That is a clean time-stretch: waves elongate, pitch holds, nothing is chopped.

**Gecko is the engine that shows the failure mode.** Measured side by side:

| | Blink (Chromium 149) | Gecko (Firefox 162, headless) |
|---|---|---|
| AudioContext state at creation | `running` | **`suspended`** |
| `setupForElement` | 77 ms, topology `dsp` | 16 ms, topology `dsp` |
| `await context.resume()` | resolves in 0 ms | **never settles (`resume:TIMEOUT->suspended`)** |
| element playback | plays | plays (`readyState 4`, media time advances at the set rate) |
| analyser | live | **silent (rms 0) → every DSP measurement reads "no effect"** |

So "the DSP does nothing" has a second, engine-independent mechanism: **the graph is built and
correct, the element plays, and the AudioContext never leaves `suspended`, so the whole Web Audio
chain is inert** — volume reads ratio 1.000, the spectrum is all zeros. Two rules follow, and both
are App-side:

1. **Never `await resume()` as a gate.** `startPlayback()` awaits the context resume before it
   plays; on an engine whose `resume()` never settles, that await never returns and the play never
   happens. Race it with a timeout (the probe's `resumeGuarded` is the shape:
   `Promise.race([ctx.resume().then(ok).catch(...), sleep(1500)])`) and create the play promise
   with its `catch` attached immediately, as AGENTS.md already requires.
2. **Detect a *parked context* — never a quiet song — and use the escape hatch.** The engine
   exposes `getGraphTopology()`/`forceBypass(reason)`/`isContextParked()`, and the rule itself lives
   in `src/lib/graphHealth.ts`. The App's watch asks for **three** pieces of evidence together:
   the **32-bit** tap (`getFloatWaveformData`) reports **exact zeros**, `AudioContext.state` is not
   `running` (`isContextParked()`: `suspended`, WebKit's `interrupted`, a `resume()` that never
   settles), **and** the media clock advanced on the same playback command, for 3 s. Only then
   `forceBypass`. Quiet-with-a-running-context is a silent *source*, not a parked graph: bypassing
   it removes the filter, the phaser and the stretch, changes nothing audible, and prints
   "DSP bypass is on" over a song that is playing. The iOS `isIOS && isTranscoded` branch is *not*
   that detection, and must not come back.

iPhone 18.7.8 / Safari 18.7.8 (device, `topology=dsp` after `fd29d3d`): volume rms ratio 0.256,
phaser band spread 507 → 4253, mid-song 0.6x advanced 1.00 s media in 2.2 s wall with no
`ended`/`error`, low-pass FAILING 0.910 → 0.910, and at 0.5x **rms 0.1073 peak 0.055** against rms
0.1920 at 1.0x. The device's slow-speed complaint is therefore **not** digital clipping at the
master: the peak sits far below the ceiling and the level *falls*. What is left to explain it is
the stretch's texture (grain/jitter), which the pitch section now measures — the device's
`PITCH`/`SLOW SPEED` rows plus the `__pitchProbe` JSON are the measurement to collect next.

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

### `disconnect(destination)` THROWS, and the fake graph is as strict as the browser

`AudioNode.disconnect(destination)` is not a polite request: when the edge is not there, Chromium throws
`Failed to execute 'disconnect' on 'AudioNode': the given destination is not connected.` Every targeted
disconnect in `audioEngine.ts` is exactly that kind of request — "make sure this edge is gone" — asked
against a graph whose shape depends on which stages wired successfully. The pitch-stretch stage is what
walked into it: `connectPhaser` kept its "drop the direct route" line from the pre-stretch graph and asked
its upstream (now the stretch stage's output node) to drop an `-> analyser` edge the stage never makes,
`setupForElement` rejected, and **every selection printed "Playback failed"**. The Node harness had a
lenient fake `disconnect` that spliced nothing, so 30 engine tests stayed green while the browser was
broken.

Two rules follow. `safeDisconnect(from, to)` wraps every targeted disconnect in the engine, and
`src/lib/testing/fakeWebAudio.ts` **throws** on a missing edge — a test that wires a graph the browser
would reject has to fail here, in Node, not in a browser probe. When a stage's wiring is conditional,
make it report whether it routed (`connectPhaser` returns a boolean) and gate the teardown on that answer
instead of asking for edges optimistically.

### The generated worklet module must construct the name the spliced source declares

The pitch-stretch worklet is assembled at runtime from `WsolaPitchShifter.toString()`. **Rolldown renames
identifiers in the production chunk**, so the app's own `toString()` hands back a class under a short
mangled name — and a module template that hardcodes the *source file's* name emits a processor whose
constructor references a binding the module never defines. That is a `ReferenceError` on the audio thread:
the engine swallows it as "continuing without it", so the app plays the un-stretched song with Time
Stretch on, `hasPitchStretchNode()` is false, and the only symptom is measurements that refuse to move.
`buildPitchStretchWorkletCode` reads the declared name out of the source it splices (and takes the source
as a parameter so `src/lib/stretch.test.ts` can hand it a deliberately renamed class and assert the module
declares and constructs the same name). The lesson generalises: **anything built from a class's string
form must use the name that string declares**, and the check belongs in a Node test, because
`npm run build` is where the rename happens (`grep -c WsolaPitchShifter dist/assets/main-*.js` is 0).

**The phaser is spliced the same way (`src/lib/phaserCore.ts`), and it hit both shapes of this defect on the
production build** — measured, with the browser's own module bytes as the evidence (`/tmp/opencode/pw/probe-worklet-blobs.mjs`
dumps the Blobs the app hands `addModule`):

1. A **nameless class as a statement** (`class{ … }` at statement position) is a `SyntaxError: Unexpected token
   '{'`: the module never compiles, `addModule` rejects, the engine wires `masterGain → analyser` directly, and
   only the phaser dies (`probe-page.mjs` 28/29, every other row healthy).
2. Splicing VERBATIM makes the reference and the declaration the bundler's names — and the builder's probe for
   the binding the body constructs must be **paren-optional**: `new AllPassDelay()` minifies to **`new e`** with
   no parens at a zero-argument construction. The first probe (`/new\s+([A-Za-z0-9_$]+)\s*\(/`) missed it, fell
   back to the source name, and emitted a module that declares `AllPassDelay` while the `Phaser` body constructs
   `e` — a `ReferenceError` on the audio thread at processor construction. In the probe graph the phaser node is
   the **only** path `masterGain → stretchOut → phaser → analyser → destination`, so the analyser reads zeros and
   every signal-dependent row fails as "no signal" (4/29, with `resume:ok->running` and a healthy element). Use
   `/new\s+([A-Za-z0-9_$]+)/`, and gate the "constructs only declared names" guard with the same pattern.

Both shapes have a Node row in `src/lib/phaserCore.test.ts` (each verified red on the builder it replaced), and the
engine's `processorerror` recovery is what makes the second one silent rather than loud: the phaser is off, the
app plays, and nothing prints. Read the row's `events` before blaming the environment: a silent analyser with a
`running` context and a live media clock is a dead processor, not a machine without a sound device.

### A probe page is only reachable if it is a build input

`dsp-probe.html` and `dsp-stretch-probe.html` must be listed in `vite.config.ts` →
`build.rollupOptions.input`. A page that is not an input is never emitted into `dist/`, so it 404s on the
deployed app (where the iPhone runs it) while `npm run dev` happily serves it straight from the repo root.
Their engine imports are relative (`./src/lib/audioEngine.ts`) for the same reason — production has no
`/src` path. Verify with `npm run build && ls dist/dsp-stretch-probe.html`.

### A quiet song is not a parked context: the DSP bypass must not fire on it

The App's escape hatch (`forceBypass`, wired for the parked-AudioContext failure this file documents
repeatedly) used to test the analyser's **8-bit** window: "every 500 ms, is any byte off 128 for 3 s
while the media clock advances?" At the app's own defaults at 0.5x Speed the answer is yes on a
context that is **running** — 17 of 17 windows read exact 128s (see "The analyser's 8-bit window is a
quantizer") — so the app engaged the bypass, dropped the low-pass, the phaser and the time stretch,
and printed "The browser may have paused the audio engine. DSP bypass is on." over a song the visitor
was hearing. Measured in Chromium against the pre-fix build: the bypass line appears ~4 s into
playback with the media clock at 3.55 s (`APP=http://127.0.0.1:4196 node /tmp/opencode/pw/probe-silentwatch-app.cjs`).

The rule now lives in `src/lib/graphHealth.ts` (pure, 7 Node rows in `graphHealth.test.ts`) and the App
effect only gathers evidence: the float tap, `engine.isContextParked()`, and the media clock. Any
non-zero float peak clears an engaged bypass; exact zeros on a **running** context are a silent source
and never accumulate; zeros + parked + advancing clock for 3 s fire it. Proved in real browsers
(`/tmp/opencode/pw/probe-silentwatch-app.cjs`): Chromium row A — 50% Speed through the 55 Hz filter,
the song plays and **no** bypass engages (green on the fix, red on the build before it);
Firefox row B — Gecko's never-resuming context, the bypass fires and says why, media clock advanced
(`--engine=firefox` uses the installed firefox-1586 binary by name).

### Track-end detection is deliberately defensive

Songs used to cut out at roughly three quarters through. The cause was comparing `currentTime >= audio.duration`: on Jellyfin's transcoded `/Audio/{id}/universal` endpoint `audio.duration` is only the browser's estimate of what has been buffered, not the track length. Every end check now goes through `getAuthoritativeDuration()` (`Math.max(RunTimeTicks, audio.duration)`).

- `ended` is handled in exactly ONE place: the mount-only (`[]` deps) effect that registers `audio.addEventListener('ended', ...)` and calls `handleTrackEndedRef.current()`. The `<audio>` element has no `onPlay`/`onPause`/`onEnded` React props — adding them would double-fire auto-advance.
- A stream that dies with an `error` event (`MEDIA_ERR_NETWORK` / `MEDIA_ERR_SRC_NOT_SUPPORTED`) rather than `ended` goes through the same recovery path, gated on `currentTime > 0` **and** the element having been nominally playing within the last 30s (`lastPlaybackActivityRef`, stamped by `timeupdate` while unpaused, by `play`/`playing`, and by the 1s poll whenever the element is unpaused — the poll stamp is what keeps a stalled or backgrounded stream recoverable after `timeupdate` stops). An error at 0s means the selection itself failed (expired token, 404, unsupported container), and reconnecting that would walk the whole library one failing track at a time. The clock test is what stops a server restart while the visitor is paused from reconnecting the track and starting to play on its own — `audio.paused` cannot be used for this, because a stream death pauses the element exactly the way the user does.
- `handleError` bails first on `audio.error === null`, which identifies a late `error` from a source that has already been superseded: `load()` clears the `MediaError` while the spec's network-error steps set the code *before* queuing the event, so a live failure is always non-null inside the listener. Without that bail, the `ended`/`error` pair describing one ending makes the late `error` read `playerTrackRef.current` — which is by then the NEXT track — and print "Playback stopped: <the song now playing>" over "Now playing: …", permanently, since the status line has no auto-clear. The bail also sits **before** `setIsPlaying(false)`: the element that is really playing is the new one, so clearing the flag there would leave the transport and the OS controls showing "paused" while audio continues. When `handleError` does act, it writes its status BEFORE routing, so a recovery swallowed by the end cooldown still leaves an explanation.
- `handleTrackEnded` bails when `playerTrackRef.current` is null, and treats two "the song ended" reports within `END_HANDLING_COOLDOWN_MS` (3s) as the same event (`lastEndHandledAtRef`). The `ended` listener and the poll routinely report one ending; honouring both would pop the queue twice and skip a track.
- `finishPlayback()` is what closes the loop: it nulls `playerTrackRef.current`. Nulling matters because `audio.ended` stays true until `src` changes, so the 1s poll would otherwise re-fire the end handler every second and could auto-start playback with no user action.
- The near-end branch runs from `timeupdate` **and** from the 1 s poll (see "Track length and auto-advance": a background tab clamps the interval to about one wake-up per minute, so a stream that never fires `ended` is only advanced promptly from `timeupdate`). `elementKnowsItsLength` (`elementDuration > 0 && elementDuration >= totalDuration - getEndTolerance(audio)`) suppresses it: an element that knows its own length will fire `ended` at the right moment, and the app must not end the song first and shave a second off the tail. It only steps in when there is no usable duration to work from, which is the usual case for a progressive transcoded stream, and only with the corroborating evidence — the playhead's buffer exhausted and no accepted user seek at that position. A frozen clock counts as finished only when the element itself believes it is at the end (`currentTime >= audio.duration - 0.75`), the transfer is terminal (`getBufferedAhead() === 0`, `NETWORK_IDLE` or `audio.error`), and 6 consecutive polls show no movement — a mid-song buffer stall must never end a song. **The stalled-clock count is advanced by the poll alone and measures against the poll's own sample (`pollWatchRef`)**: `timeupdate` runs ~4x/second, and letting it move the sample the poll compares against turns a creeping clock into six "stalled" seconds and ends a song inside a buffer stall. The interval never clears itself; only the effect cleanup does.
- **A buffering pause is exempt from every end branch.** `inspectPlayback()` returns before the near-end and frozen-clock branches when `bufferingPauseRef` is set, the element is paused/seeking, `readyState < 2`, or `hasThinBuffer(audio)` — and it rebases `endWatchRef`/`pollWatchRef` on the current clock on the way out, so the six samples after the resume measure from the resume, not from the stall. A stall is not an ending: the same branch that advances a background queue is the one that would have consumed a starved song, and the tolerance the near-end branch compares against is rate-scaled, so it must never be read as the constant (see "Track length and auto-advance"). The gate is on the buffer state, not on `audio.paused` alone — a paused element is also the state a stream death leaves, and that path needs its own recovery.
- The `ended` listener ignores a report whose clock is at 0s. The media end task that queues `ended` can still be running after auto-advance has assigned the next track, so that late event describes the song that just finished and lands on a track that has only just loaded — acting on it restarts it (spending a reconnect from the track's budget) or skips it.
- Mount-only effects must reach current state through a ref reassigned in a dependency-less `useLayoutEffect` (`handleTrackEndedRef`, `selectTrackRef`, `mediaActionsRef`, `resumeBufferedRef`). Otherwise they close over the first render's `queue`/`tracks`/`selectedTrack` and either do nothing or jump to a stale track. `useLayoutEffect` and not `useEffect`: React lets a committed render paint — and answer a click — before a passive effect runs, so a ref published in a passive effect can still hand the mount-only listeners the previous render's state. `resumeBufferedRef` is on that list for the same reason: the buffering resume needs `effectiveRate`/`adjustPitch` from the current render, and the listeners that call it live in the `[]`-deps effect.
- When a stream ends well before the metadata length, `handleTrackEnded` reconnects the same track (`bypassCache: true`, `startAtSec`, `isReconnect: true`) instead of skipping to the next song, from a **per-track budget** (`earlyStreamRecoveryRef` counts reconnects per track ID, `MAX_END_RECONNECTS = 2`, cleared only by `endLocalSession()`). A per-playback allowance is what made a reliably-truncating track loop its own prefix: every fresh pick reset the counter, so a 30-second song filed from a 3-second body restarted on every end, forever. `bypassCache` also marks the track uncacheable and evicts its blob, because the truncated blob would cut the song short again.
- The reconnect gate keys on the caller's `isReconnect` flag, never on `startAtSec` — a stream that dies at `currentTime 0` would otherwise delete its own guard and spawn a new ffmpeg job every few seconds forever.
- **A reconnect does not `play()` before its position lands.** `seekReconnectedStream()` waits for the replacement stream to expose a `seekable` range containing `startAtSec`, seeks, and only reports success when the element is settled there (`!seeking`, `readyState >= 2`, within 0.05 s), with a 15 s deadline, `audio.error`, `NETWORK_IDLE` and a newer `scrubSeqRef` all ending it. On failure the app reports "Stream could not resume <name> at 0:02." and stops, because a `play()` issued blind starts the prefix from 0 — the early-replay symptom. `reconnectSeekRef` lets a sign-out, a pause press and a new selection abort a pending confirmation, and `startPlayback()` refuses to run while one is outstanding.

### Background playback on mobile

The `<audio>` element carries `playsInline` (also re-applied with `audio.setAttribute('playsinline', 'true')` in `handleSelectTrack`) so mobile browsers play inline instead of switching to their own fullscreen player. The play intent (`playIntentRef`) is handed to `AudioEngine.setResumeIntent()` by the play/pause paths themselves, and the engine's `context.onstatechange` handler re-resumes the AudioContext whenever a mobile browser suspends it in the background or when the screen locks — `attachStateWatch()` runs from both `setupForElement()` paths and from `ensureContext()`, so waveform-only sessions get the same coverage. A `visibilitychange` handler resumes it again when the tab comes back, gated on the play intent. **A buffering pause deliberately keeps that intent live** — it is a pause caused by the network, not by the visitor, so the locked-screen resume watch stays armed and the app restarts the song when bytes arrive. The Media Session path supplies metadata, playback state, position state and the four transport actions (see "OS media controls").

Two things on this path still need a real Apple device, and cannot be proven here: **which parts of the iOS media sheet come back** from metadata + `playbackState` + position state with no seek actions registered (the missing position state is the audit's leading explanation for the sheet going blank, and a headless Chromium probe only sees the API calls, not the sheet), and **WebKit's behaviour with the buffering pause in the background** — whether `waiting`/`stalled` fire on a locked screen at all, and whether the self-resume survives. The platform hint `navigator.audioSession.type = 'playback'` is set once from a mount-only effect behind `'audioSession' in navigator` **and** `try/catch`: iOS treats an unset audio session as an interruption candidate, and the two guards are not decoration — measured on the headless Chromium used for these probes, `'audioSession' in navigator` is `false`, so the feature-detect is what keeps that engine inert, and the `catch` is there for engines that expose the API and reject a `type` this app asks for.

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

Nearly all app state and logic lives in `App.tsx` (~5600 lines). This is intentional for now — the team prefers keeping everything in one place for a music player with tightly coupled state. If you split files, be careful about the circular dependency between state setters and effects.

### CSS body classes

Body classes are used to toggle visual states:
- `body.is-fullscreen` — darkened background for fullscreen mode
- `body.viz-milkdrop` — removes gradient background, shows milkdrop canvas at z-index 0, hides waveform canvas
- `body.cursor-idle` — hides the cursor (`cursor: none !important` on the body, its descendants and the range-slider thumbs). Only meaningful while `body.is-fullscreen` is also present, so nothing outside fullscreen is affected.

`is-fullscreen` and `viz-milkdrop` are managed by `useEffect` hooks in `App.tsx` keyed on the relevant state variables. `cursor-idle` is toggled by a timer inside the fullscreen effect: any `mousemove`/`mousedown`/`keydown` clears it and re-arms it, and it is set again after `CURSOR_IDLE_MS` (2.5s) of no activity.

### Settings save ALL state

The localStorage settings effect rewrites the whole `settings` object when any of its
dependencies changes. Add a persisted setting to the `settings` object and the effect's
dependency array, and initialize its `useState` hook from `initialSettings` with a default.
The loader parses the whole JSON blob, so the hook is where the saved value is read.
Removing a setting means removing its read, serialized value and effect dependency. An old
`jellyfindsp.settings` blob may still contain `isPlaybackEcoMode`, which the current hooks
ignore. The audio element gets `effectiveRate` (1 with Speed off, `speedPercent / 100` with
Speed on) and `applyPreservePitch(audio, !adjustPitch)`, so checking Adjust Pitch lets the
pitch follow the rate.

### No hot module replacement safety for audio nodes

The `AudioEngine` is created once via `useRef(new AudioEngine())`. If HMR fires, the old engine's nodes are orphaned. This is fine in dev since the page reloads cleanly, but be aware if you see stale audio graph errors during development.

### Track cards nest a `<button>` inside a `<button>` (known defect)

`track-card` is a `motion.button` (App.tsx ~3698) that contains `.track-actions > button.add-queue-btn`
(~3726). React builds DOM with `createElement`, so the inner button exists, its click works behind
`e.stopPropagation()`, and clicks on the card still select the track — but the nesting is invalid HTML:
React logs "In HTML, `<button>` cannot be a descendant of `<button>`" on every library render, a real
HTML parser closes the outer button at the inner one (so the markup is not portable to any
`innerHTML`/template path), and the accessibility tree folds the queue control into the card's own
accessible name. Fix shape (not done yet): the card becomes a `div` with a real `<button>` for the
title/artist row and a sibling button for the queue action — same as the playbar tab rule in
"Fullscreen mode" (a control that must sit beside a control is a sibling, never a descendant).

### Worker probes: what headless software GL can and cannot prove

The render-worker probes (`/tmp/opencode/pw/probe-*.mjs`) run headless Chromium on SwiftShader, so
read their numbers with the platform in mind:

- **Software GL is latency-pessimistic for the worker, and it is the fairness trap.** Worker paint
  p50 345 ms vs main-thread milkdrop 235–260 ms vs 162 ms idle, while the app's own render cost is
  1.5–2.7 ms p50 (9.9 ms max): under software GL the worker does **not** improve control latency, so
  the responsiveness win is a device-verification item. The properties that ARE provable here are the
  resilience ones: hang ⇒ terminate ⇒ rebuild ⇒ resync, mask/preset acks, media-clock anchoring, pixels.
- **A worker pump on `setTimeout(0)` saturates the cores and starves the page** — always pass a
  `frameMs` budget (33 ms in the probes). The same saturation is what makes worker→main delivery
  flaky, so a "the worker never answered" result is a measurement of the harness first.
- **`drawImage(ImageBitmap)` onto a main-thread 2D context is rejected by this build.** Prove pixels
  from inside the worker (`readPixels`, plus a worker-encoded PNG decoded on the main thread) or by
  `captureStream` + `MediaRecorder` on the on-screen canvas and reading the decoded video frames.
- **Fixture audio markers must survive the app's own DSP.** The default 55 Hz low-pass destroys
  amplitude/edge markers (square pulses read ~0 edges, a 120 Hz amplitude ramp saturates into a phantom
  "content = second 12"): a content-vs-clock marker has to be low-frequency FM-style.
- **Codex sandboxes cannot run browsers.** Their implementation claims about worker behaviour, pixels
  and timing are unverified until a probe of ours says otherwise.

## Common tasks

### Adding a new DSP effect

1. Add Web Audio node(s) in `AudioEngine` and wire them into the graph in `reconnectGraph()`
2. Add setter methods on `AudioEngine` (like `setLowPassFrequency`)
3. Add `useState` + `useEffect` in `App.tsx` to call the setter
4. Add UI controls in the left panel following the existing control card pattern
5. Add the state to the settings persistence effect
6. **Add the stage to the software render too** (`src/lib/softwareDsp.ts`, in the same chain position: mono sum →
   filter pair → master → stretch → phaser), add its field to `SoftwareDspSettings` and to `currentDspSettings()`
   in `App.tsx`, and add it to `settingsKeyOf()` in `src/lib/bakedPlayback.ts`. On iPhone/iPad the graph is a
   pass-through, so an effect that exists only in the graph is **inaudible there**; and a settings field the key
   does not carry means the route never learns the sound changed. Keep the render's dry/wet pair identical to
   `reconnectGraph()`'s (`dry = blend`, `wet = (1 - blend) × guard`) — the pair's normalization is the level
   ceiling.

A mid-song change reaches the route through `updateSettings`: a **rate** change re-plans the grid (the file is a
different length) and re-arms from the playhead's chunk; any other change drops only what has not been heard, so
the chunk under the visitor keeps playing under the old numbers until its end and the new ones take over at the
next seam. `softwareDsp.test.ts` (26 rows) and the `software …` probe rows are where a new stage gets proven
twice — once in Node, once in a browser.

Speed and pitch are the exception: they are element-level (`audio.playbackRate` plus `preservesPitch` through
`applyPlaybackRateAndPitch(audio, bakedElementRate(bakedLive, effectiveRate), preservePitch)`, where
`preservePitch = stretchActive ? false : !adjustPitch` — checked lets the pitch follow the rate, unchecked holds
it steady, and the worklet stretch takes the pitch over entirely), not Web Audio nodes; and on the processed-copy
route the rate the element gets is **1x**, because the slowdown is in the bytes. There is no separate eco-mode
flag — do not reintroduce one.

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

### Slow speed on iOS: the decoded-buffer route (superseded on Apple-touch by the processed copy, `src/lib/bufferStretch.ts`)

**Status first:** on iPhone/iPad Safari this route is now suppressed by the processed copy in every state of the
render's build (`allowsBufferRoute`, see the section above): it is in circuit only where the render **refused** the
song, and on the engines that keep the graph as their renderer it is unchanged. Its measurements are the reason the
processed copy exists, and its Node contract (`planBufferStretch`) is where the suppression is expressed.

The measurements in "The shifter's INPUT is the iOS problem" say what iOS needs and what it cannot get from the
element: WebKit's pitch-preserving stretch granulates at `rate < 1`, `preservesPitch` is inert, and the app's WSOLA
stage cannot fix an input that has no periodicity. The route is the buffer the app already owns for the cache and the
scrubber waveform: `getTrackAudioBlob()` → `context.decodeAudioData()` → `AudioBufferSourceNode` at
`playbackRate = r` → `engine.adoptPlaybackSource(node)`, with the stage applying `alpha = 1 / r`. Pitch held,
duration true, no browser stretch in circuit. Device (iPhone 18.7.8 / Safari 18.7.8, 32-bit tap, 48 kHz context):
the resample alone reads **132.0 Hz at 0.6x / 110.0 Hz at 0.5x** with jitter 0.0012/0.0010, 0 slope spikes, AM depth
0.0000, and with the stage on top **219.9 Hz at 0.6x / 220.1 Hz at 0.5x**, period 4.55/4.54 ms, jitter 0.0018/0.0009,
AM depth 0.0000, peak 0.5000, unity drift **-0.01%**. The element rows in the same run read pitch 335-983 Hz with AM
depth 0.20-0.77, and the stage fed from the element reads 399-537 Hz with AM depth 0.19-0.81.

- **The gate is a three-state decision** (`planBufferStretch`): `active` (the buffer is the source),
  `eligible` (this engine/rate/cache shape entitles the app to decode this song), `needsRoute` (this engine at this
  rate needs the route, independent of the cache). Speed off, `rate >= 1`, and a clean element stretch each turn the
  route off. 11 rows in `src/lib/bufferStretch.test.ts` pin the gate, the position math, the 0.25 s re-anchor
  tolerance, and the refusal/cap boundaries.
- **`needsRoute` is what the Speed card speaks on, not `eligible`** — and only when the route is
  **allowed** (`bufferPlan.needsRoute && bufferRouteAllowed` in `App.tsx`): on the device the processed copy owns,
  the decoded copy's note is not printed at all, and the Cache-mode-above-Off instruction is gone with it (the
  render does not need a cached song). The card carries `data-card="speed"` +
  `data-playback-source="baked|buffer|element"` + `data-buffer-stretch="live|arming|off"` + `data-baked`, and the
  latency inside a note is `getPitchStretchLatencyMs()` / the route's own report, never a constant.
- **Suppression is expressed in the plan** (`planBufferStretch({ …, routeAllowed: false })` →
  `active: false, eligible: false, needsRoute: true`, with a `why` naming the route that took the element), and
  the App's watch gates on the same `bufferRouteAllowed` — a gate applied only to the App's listeners would leave
  the graph's stretch stage wired under the processed copy, which is the two-copies defect arriving from the other
  direction. One row in `src/lib/bufferStretch.test.ts` pins the plan's side, and 3 in
  `src/lib/bakedControl.test.ts` pin the rule itself: exactly one state of the render (`refused`) may run the
  buffer on a device that needs a route.
- **The element owns the clock; the buffer is the follower.** This is the opposite of the shape the design notes
  first proposed, and the measurement that decided it is in the adoption section above: a media element routed into
  Web Audio is pulled by the audio renderer, so with its edges muted (gain 0, path intact) it keeps advancing and the
  app's entire playhead architecture stays single-valued — `readMediaTime`, the labels, the scrubber, the lyric clock,
  `publishMediaPosition`, the buffering pause, `ended`, and every end check keep working unchanged. The buffer is
  re-anchored to it: `watchBufferStretch` runs from `timeupdate` (and `force`-runs from `seeked`,
  `play`/`playing`/`pause`/`emptied`, `ratechange`, and `handleScrub` after its position write), starts the source at
  the element's position, parks it when the element is paused/seeking, and restarts it when the drift
  (`bufferMediaSeconds` vs the element) passes `BUFFER_STRETCH_REANCHOR_SEC`.
- **The trigger is the watch, not a React effect.** `selectedTrack` is a *highlighted* song (`loadTracks` highlights
  `items[0]`), while `playerTrackRef` is the song the player owns. A decode asked for the highlight is refused by the
  ownership guard, and a re-pick of the SAME song leaves every dependency of such an effect unchanged — measured: the
  card sat on "Buffering this song…" for the whole visit. `watchBufferStretch` reads `playerTrackRef` +
  `playCommandRef`, dedupes through `bufferPrepareRef` (one decode in flight per song, `timeupdate` fires ~4x/s), and
  owns the memory: a new song's selection releases, a pause parks the source and keeps the decode for the next Play,
  `finishPlayback` and `endLocalSession` release.
- **A refusal is a fact the card is allowed to print, a superseded guard is not.** Only track-level refusals
  (cache mode Off, the track is in `uncacheableTracksRef`, the decode lands more than `END_OF_TRACK_TOLERANCE_SEC`
  short of `RunTimeTicks`, the decode is longer than `BUFFER_STRETCH_MAX_BUFFER_SEC = 900` s of audio (~350 MB of
  stereo float at 48 kHz), the decode threw) publish `bufferRefusedTrackId`. Guard rejections caused by a newer
  command publish nothing, so the watch is free to re-arm. Publishing a refusal for a *command* strands the route:
  `trackCacheable` goes false, `eligible` goes false, and nothing re-kicks the decode.
- **Gate inversion.** The engine's stage runs on `stretchStageEnabled = stretchActive || bufferPlan.active`. On iOS
  `stretchActive` is false (the element cannot hand its pitch over, and the element path with the stage in unity
  measured **+5.3%** — 231.6 Hz where 220.0 is base — so the stage stays out of the iOS element route), and the
  buffer route turns it on at `alpha = 1 / r`. The element route on a clean engine is unchanged.
- **The buffer never redefines the playhead.** `readMediaTime` has one definition; the buffer is kept inside the
  element's number by the re-anchor, so nothing downstream grows a source branch.
- **Proof.** `npm test` 316 rows (11 gate incl. the suppression, 18 baked-control rules, 7 baked route↔element,
  16 baked-song plan, 26 software-DSP, 72 engine incl. the band/Resonate rows, 7 graph-health, rest as before). Chromium app-level: `/tmp/opencode/pw/probe-buffer-app.cjs`,
  7 cases green on the shipped hierarchy — A the processed copy owns the element with nothing decoded beside it
  (`source "baked"`, `stretch "off"`, `bufferSources 0`, plan `active:false / needsRoute:true`); B a clean engine
  never decodes for it; C Cache mode Off renders from the streamed bytes and asks for nothing; D a scrub lands on
  the asked **song** second (playhead 20.02 for a 40 s bar at 50%), the pause freezes the playhead (ratio 0), Play
  resumes it at 0.60 on the same blob, with 0 decoded sources throughout; E 100% and F Speed off stay on the
  stream with no route note; G the song ends on the element clock, the queue advances, and nothing is decoded. The
  graph facts are read from `window.__bufferRoute` + `window.__bakedRoute` (`src/types/diagnostics.d.ts`) and from
  AudioContext factory wrappers installed by an init script, so the rows read the app's own wiring, not its DOM
  claims. **Playhead claims on this route read `__bakedRoute.liveMedia()`, never the element's `currentTime`:** the
  element's number is a position in a chunk of processed audio and its base depends on the loaded chunk (measured:
  a scrub to 50% of a 40 s bar landed on media 20.0 while the element read 21.6). Regression proofs re-run green
  on this build: stretch rig 39/39, `dsp-probe` 29/29, `probe-baked-app.cjs` 6/6, `probe-stretch-app.cjs` 4/4,
  `probe-filter-app.cjs` 6/6, `probe-silentwatch-app.cjs` row A, `audit-playback/run.cjs` 6/6.
- **Still device-only:** the listening A/B (Speed 50-60% on a cached song, Cache mode above Off) and whether WebKit
  mutes the element branch the same way Blink does — WebKit here aborts on audio (see "WebKit: what this machine can
  and cannot prove"), and the media fixture is digital silence, so the audible comparison is the device rig
  (`dsp-stretch-probe.html`'s `buffer …` rows) plus the visitor's ears.

### Wiring the render worker into `App.tsx` (next stage, not done)

The scaffold is complete and measured; the App integration is deliberately not shipped. The shape:

1. Gate it on `detectRenderWorkerSupport()` **and** a new persisted setting (default `off`, so a stale
   `jellyfindsp.settings` blob keeps today's behaviour). Add it to the `settings` object, its effect
   dependency array, and `initialSettings` — see "Settings save ALL state".
2. Keep `mode === 'waveform'` on `Visualizer`: the worker has no glyph grid and `drawTitleIn2d` lives
   in `Visualizer`. Only milkdrop/lyrics route to the client.
3. The client wants a canvas in a slot it can replace (`replaceWith` on a drawn frame), so give it the
   existing milkdrop canvas slot and hand the worker the same size/`pixelRatio` the App computes today
   (`resize({ w, h, viewport }, pixelRatio)` on the same resize effect).
4. Drive it from the same rAF the lyric clock uses: `client.tick()` (the media clock, from
   `readMediaTime(audio)` + `audio.playbackRate`) and `client.relayAudio(planes)` from
   `createAudioBridge`'s `onFrames`. `App.tsx` keeps owning the playhead, the play intent and every
   generation counter; the worker never touches audio (`setLyricClock` hands it a getter, not the element).
5. Masks stay main-thread: call `setMask('lyric'|'title', sourceCanvas, cols, rows, meta)` with the
   canvases `layoutTitleMask` / `layoutLyricSplat` already produce, on the same dirty flags.
6. Preset list/queue/windowing stay in App: `setPresetListener` feeds the same
   `buildPresetNames/window` path, `selectPreset(name)` sends the pick, `triggerRandomPreset()` picks
   from the client's list. Do not move the auto-cycle into the worker (the "drawn, visible time" rules
   are documented under "Song-name title card and preset queue").
7. On `onStatus === 'fallback'` fall back to `Visualizer` rendering on the canvas the client handed back
   (it is main-thread drawable) and keep the controls working — the fallback is inert by design, so do
   not retry from a React effect, or the restart budget restarts the storm.
8. Deploy: the worker chunk needs `no-cache` in `nginx.conf` (same shape as `location = /sw.js`), and
   the worker file must be in the sw.js shell answer list, never intercepting the CDN `importScripts`.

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
