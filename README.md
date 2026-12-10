# JellyfinDSP

Web app prototype for Jellyfin music playback with an osu!-inspired browser and realtime DSP controls.

## Implemented so far

- Jellyfin login flow from the app UI (password and Quick Connect), plus automatic guest sign-in
- Session restore in local storage, verified against the server on load
- Audio library fetch with search, a shuffled library window and a drag-to-reorder queue
- Track carousel with slanted osu-style cards
- Playback controls with selectable track, queue auto-advance, and OS media keys / lock-screen controls
- Speed control from 0.60x to 1.60x, applied through the media element's `playbackRate`
- "Adjust Pitch" toggle: checked lets the pitch follow the playback rate, unchecked holds it steady (browser media pitch preservation flags)
- JamesDSP-like low-pass filter controls (cutoff + Q) through Web Audio API
- Phase shifter (frequency range, rate, depth, feedback) implemented as an AudioWorklet processor
- Transcoding controls: bitrate, container, HTTP/HLS protocol, channel count
- Track caching as blobs with a configurable size limit (default 256 MB)
- Live visualizations: background waveform and ASCII Milkdrop (butterchurn plus a WebGL shader)
- Song name written onto the visualization as a title card: the words assemble out of the ASCII cells themselves
  (scramble in, hold, dissolve), fire once per song, and are drawn as real text in waveform mode
- Milkdrop preset queue in the Visualization panel: the live preset list with names, 5 before / current / 5 after,
  click any row to switch presets, plus a search box over all ~90 presets
- Scrubber waveform peaks decoded from the track audio (from the cached blob when caching is on)
- Custom fullscreen mode that fades the panels out and hides the mouse cursor when it is idle
- Installable as a PWA: home-screen app on Android/Chrome and iOS (Add to Home Screen), standalone layout with
  iOS safe-area insets, offline launch of the app shell plus the butterchurn CDN scripts

## Run locally

1. Install dependencies:

   npm install

2. Start dev server:

   npm run dev

3. Build production bundle:

   npm run build

## Jellyfin authentication

The app targets the current (Jellyfin 10.9+/12.x) authorization scheme, so it works against servers
that keep the legacy `X-Emby-*` authorization disabled, which is the default on new installs:

- API calls send `Authorization: MediaBrowser Client="...", Device="...", DeviceId="...", Version="...", Token="..."`.
  Legacy-only sources (`X-Emby-Authorization`, `X-Emby-Token`, `X-MediaBrowser-Token`, `?api_key=`) are not used.
- Media and image URLs, and the `<audio>`/`fetch` stream URLs, authenticate with the `?ApiKey=` query parameter,
  which stays supported because it is also needed by players that cannot set headers.
- Device identity (`DeviceId`) is generated once per browser and kept in local storage
  (`jellyfindsp.deviceId`), so Jellyfin sees one stable device instead of a new one per reload.
- Library reads use `GET /Items?userId=...` and `GET /Search/Hints`; the deprecated
  `/emby/**`, `/mediabrowser/**` and `/API/**` prefixes are not used since they now return `404`.
- The saved token is checked with `GET /Users/Me` on startup and dropped on `401`, and logout calls
  `POST /Sessions/Logout` so the token is revoked server side.

### Quick Connect

Accounts backed by SSO or without a password cannot use `POST /Users/AuthenticateByName` (it returns
`401` with "User passwords must be non-empty to authenticate"). Use the Quick Connect section in
*Jellyfin + Data Settings*: press **Get code**, then enter the six digit code in a Jellyfin session
that is already signed in — either the link to `<server>/web/#/quickconnect` or any other Jellyfin
client. The app polls for approval and signs in automatically. Quick Connect has to be enabled in the
server settings; the UI checks `GET /QuickConnect/Enabled` and hides the button when it is off.

### Guest sign-in

When there is no stored session the app tries the server's password-less account before showing the
sign-in form: `GET /Users/Public` lists the accounts that have no password, and the preferred one
(case-insensitive "guest", otherwise the first listed user) is signed in through the normal
`POST /Users/AuthenticateByName` with an empty `Pw` — Jellyfin accepts that for accounts created with
password login disabled, unlike SSO-backed accounts, which still need Quick Connect above. Servers with
no public users, servers that reject the request, and unreachable servers all just fall back to the
regular sign-in form; guest sign-in never blocks the page or shows an error. If you sign in manually
while that guest attempt is still in flight, your own credentials win and the guest result is discarded.

## Notes

- Default server field is prefilled with https://watch.prnt.ink
- No CORS proxy is needed: Jellyfin answers preflight requests with `Access-Control-Allow-Origin: *`
  and allows the `Authorization` header, so the app talks to the server directly from the browser
- Current preserve-pitch is browser-native behavior; higher quality WASM time-stretch is planned next
- Track length comes from Jellyfin's `RunTimeTicks`, not `audio.duration`: on the transcoded `/Audio/{id}/universal`
  endpoint the browser only estimates the duration from what it has buffered, which used to cut songs short at
  roughly three quarters through. When a stream stops well before that length the player reconnects once and resumes
  from where it stopped instead of skipping to the next song
- The cache limit defaults to 256 MB and at most two **background** Jellyfin stream fetches run at a time (the track
  the `<audio>` element is streaming is not counted), because every uncached stream starts a transcode job on the
  server and too many at once starve the track that is actually playing
- `docker compose up --build` builds the bundle into the image and serves it through nginx on port 26515; the container
  runs no dev server and mounts nothing, so it never writes into your working tree. Source changes need `--build`
- `nginx.conf` is not cosmetic: Alpine's nginx has no `webmanifest` MIME mapping and defaults to `application/octet-stream`,
  which makes Chrome refuse the manifest, so the manifest and `sw.js` are typed and given cache policies explicitly there
- On plain `http://<lan-ip>:26515` the app, the manifest and the iOS home-screen install all work, but a service worker
  cannot exist in a non-secure context: no offline launch, no Chrome install prompt, and no AudioWorklet phaser (the phaser
  is skipped and audio keeps working). A secure LAN origin (HTTPS reverse proxy with a private CA, Tailscale Serve) is what
  unlocks those
- On iOS expect a **fresh app per install**: home-screen apps keep their own storage, so a new install signs in again and
  starts with default settings. Expect the track cache to be tighter than on desktop too — WebKit evicts app data under
  storage pressure, so 256 MB is an aggressive default on a phone (start around 64 MB there)
- The visualization presets arrive from the unpkg CDN. On a LAN-only machine without internet the player, queue and
  waveform all work; the ASCII Milkdrop needs the CDN once, after which the service worker serves it offline (HTTPS deploys only)
