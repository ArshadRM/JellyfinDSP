/*
 * JellyfinDSP app-shell service worker.
 *
 * Its job is narrow: make the app start offline, and make the CDN butterchurn
 * scripts available on a LAN-only deploy. Everything audio-related stays out of
 * reach on purpose.
 *
 * Rules that must not be broken:
 *  - The Jellyfin server is a DIFFERENT origin, and playback is a progressive
 *    stream (`/Audio/{id}/universal`) that the browser serves to the media element
 *    with Range requests and buffered ranges. Responding to those from a fetch
 *    handler is the classic way to break iOS playback, so non-GET, cross-origin,
 *    non-CDN requests are left completely unhandled — `return` without
 *    `event.respondWith(...)` means the browser handles them natively.
 *  - The app is sometimes reverse-proxied onto the SAME origin as Jellyfin, where
 *    the media paths above are same-origin. That is why this worker answers ONLY the
 *    URLs it knows are app shell (`/assets/...`, the shell list, the CDN). Any other
 *    path — media, the REST API, anything added later — is deliberately untouched,
 *    so a new Jellyfin route can never be swallowed by a catch-all. The same origin
 *    can also host Jellyfin's own web UI, so its documents and its caches are not
 *    ours to answer or delete.
 *  - Blob URLs and `data:` URLs are never seen by a service worker, so cached
 *    track blobs (the buffering system) are unaffected by this file.
 *  - A cache is an optimisation. Every cache read and write is best-effort: a quota
 *    error, a private-mode storage failure or a corrupt cache must never turn a
 *    perfectly good network response into a 503.
 */

const VERSION = 'v3'
const SHELL_CACHE = `jellyfindsp-shell-${VERSION}`
const CDN_CACHE = `jellyfindsp-cdn-${VERSION}`
const KEEP = new Set([SHELL_CACHE, CDN_CACHE])
// Cache names this worker owns. Anything else on the origin belongs to another app.
const OWN_PREFIX = 'jellyfindsp-'

const SHELL_REQUESTS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/apple-touch-icon-ipad.png',
  '/icons/apple-touch-icon-ipad-152.png',
  '/icons/artwork-512.png',
]
const SHELL_PATHS = new Set(SHELL_REQUESTS)
// The documents an offline launch can answer. An icon is not a page.
const DOCUMENT_PATHS = new Set(['/', '/index.html'])

// Versioned CDN bundles: immutable, and the only cross-origin things we cache.
const CDN_HOSTS = ['unpkg.com', 'cdn.jsdelivr.net', 'esm.sh']

// The two scripts index.html loads. Caching them is the point of this worker on a
// LAN-only deploy; index.html must load them with `crossorigin="anonymous"`, because a
// plain <script> tag is a no-cors request whose opaque response cannot be read back
// (and therefore cannot be cached usefully).
const CDN_REQUESTS = [
  'https://unpkg.com/butterchurn@2.6.7/lib/butterchurn.min.js',
  'https://unpkg.com/butterchurn-presets@2.4.7/lib/butterchurnPresets.min.js',
]

// Content-hashed chunks accumulate on every deploy. Keep the newest ones and drop the
// rest, so the shell cache cannot grow without bound.
const MAX_ASSET_ENTRIES = 24
// A stalled CDN (captive portal, dead route) must not hold `install` open.
const PRECACHE_TIMEOUT_MS = 8000

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([precacheShell(), precacheDocumentAssets(), precacheCdn()])
      // A missing icon or an unreachable CDN must not block the install; the app works
      // without them, and the runtime paths fill the gaps.
      .catch((error) => {
        console.warn('[sw] install precache incomplete:', error)
      })
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        // Only our own generations. On a shared origin a blanket delete would wipe the
        // caches of every other app the browser has stored here.
        Promise.all(
          keys
            .filter((key) => key.startsWith(OWN_PREFIX) && !KEEP.has(key))
            .map((key) => caches.delete(key).catch(() => false)),
        ),
      )
      .then(pruneAssetCache)
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request

  if (request.method !== 'GET') {
    return
  }

  const url = new URL(request.url)

  if (url.protocol === 'blob:' || url.protocol === 'data:') {
    return
  }

  const isCdn = url.protocol === 'https:' && CDN_HOSTS.includes(url.hostname)
  const isOwnOrigin = url.origin === self.location.origin

  if (!isCdn && !isOwnOrigin) {
    return
  }

  // A Range request is a media/seek request. A cache hit answers it with a full 200,
  // which is exactly what breaks seeking on iOS, so anything carrying a Range header
  // goes straight to the browser.
  if (request.headers.has('range')) {
    return
  }

  if (isCdn) {
    event.respondWith(cacheFirst(request, CDN_CACHE).catch(() => offlineResponse()))
    return
  }

  const isShell = SHELL_PATHS.has(url.pathname)
  const isAsset = url.pathname.startsWith('/assets/')

  // The shell list and hashed chunks only. Everything else — Jellyfin
  // `/Audio/{id}/universal` streams, images, the REST API, Jellyfin's own web UI on a
  // shared origin — falls through to the browser untouched.
  if (!isShell && !isAsset) {
    return
  }

  // Navigations are network-first so a fresh deploy is picked up immediately; the
  // cached shell only answers when the network is gone. Only for our own documents:
  // answering a neighbouring app's navigation with this shell would be data loss.
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request).catch(() => offlineResponse()))
    return
  }

  event.respondWith(cacheFirst(request, SHELL_CACHE).catch(() => offlineResponse()))
})

async function precacheShell() {
  const cache = await caches.open(SHELL_CACHE)

  for (const path of SHELL_REQUESTS) {
    try {
      await cache.add(path)
    } catch (error) {
      console.warn(`[sw] shell precache failed for ${path}:`, error)
    }
  }
}

/**
 * The HTML alone is not a shell: the document's hashed JS/CSS are what make it run, and
 * on a first launch they can load before this worker is even registered. Read them out
 * of the deployed index.html and cache them with it, so an offline relaunch gets a
 * working app rather than an empty page.
 */
async function precacheDocumentAssets() {
  try {
    const response = await fetch('/index.html', { cache: 'reload' })

    if (!response.ok) {
      return
    }

    const html = await response.text()
    const assetPaths = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)]
      .map((match) => match[1])
      .slice(0, 16)

    const cache = await caches.open(SHELL_CACHE)

    for (const path of assetPaths) {
      try {
        await cache.add(path)
      } catch (error) {
        console.warn(`[sw] asset precache failed for ${path}:`, error)
      }
    }
  } catch (error) {
    console.warn('[sw] document asset precache failed:', error)
  }
}

async function precacheCdn() {
  const cache = await caches.open(CDN_CACHE)

  for (const href of CDN_REQUESTS) {
    try {
      const response = await withTimeout(fetch(href, { mode: 'cors', cache: 'reload' }))

      if (response.ok && cacheable(response)) {
        await cache.put(href, response)
      }
    } catch (error) {
      // Offline install, a LAN-only deploy, or a stalled CDN: the runtime paths handle
      // it later, and `install` must not wait on it.
      console.warn(`[sw] CDN precache failed for ${href}:`, error)
    }
  }
}

function withTimeout(promise, ms = PRECACHE_TIMEOUT_MS) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error('precache timed out')), ms)
    }),
  ])
}

/**
 * `caches` entries are returned in insertion order, so the newest chunks are the tail
 * of the list. Delete everything before that tail.
 */
async function pruneAssetCache() {
  try {
    const cache = await caches.open(SHELL_CACHE)
    const keys = await cache.keys()
    const assets = keys.filter((request) => {
      try {
        return new URL(request.url).pathname.startsWith('/assets/')
      } catch {
        return false
      }
    })

    const surplus = assets.length - MAX_ASSET_ENTRIES

    if (surplus <= 0) {
      return
    }

    await Promise.all(assets.slice(0, surplus).map((request) => cache.delete(request)))
  } catch (error) {
    console.warn('[sw] asset prune failed:', error)
  }
}

async function networkFirst(request) {
  let response

  try {
    response = await fetch(request)
  } catch (error) {
    // The network is gone: fall back to what we cached, then to the shell document.
    const cached = await matchCached(request)

    if (cached) {
      return cached
    }

    if (DOCUMENT_PATHS.has(new URL(request.url).pathname)) {
      const shell = await matchCached('/index.html')

      if (shell) {
        return shell
      }
    }

    return offlineResponse()
  }

  // The write is fire-and-forget and catches on its own: a storage failure here must
  // not discard the response the network just gave us.
  if (response.ok && cacheable(response)) {
    store(request, response.clone(), SHELL_CACHE)
  }

  return response
}

async function cacheFirst(request, cacheName) {
  const cached = await matchCached(request)

  if (cached) {
    // Serve the cached copy and quietly refresh it for the next visit.
    refresh(request, cacheName)
    return cached
  }

  const response = await fetch(request)

  if (response.ok && cacheable(response)) {
    store(request, response.clone(), cacheName)
  }

  return response
}

/**
 * Best-effort cache write. Never awaited by a response path, never allowed to reject.
 */
function store(request, response, cacheName) {
  return caches
    .open(cacheName)
    .then((cache) => cache.put(request, response))
    .then(() => (cacheName === SHELL_CACHE && new URL(request.url).pathname.startsWith('/assets/') ? pruneAssetCache() : undefined))
    .catch((error) => {
      console.warn('[sw] cache write failed:', error)
    })
}

/**
 * Every cache read is wrapped: a rejected promise handed to `respondWith` fails the
 * navigation with ERR_FAILED even while the app is online, which is much worse than a
 * cache miss. Quota errors and corrupt caches are real on mobile.
 *
 * Matching is exact (query included): `ignoreSearch` would let a cached `/index.html`
 * answer `/index.html?x=1`, and a hashed chunk under a different query.
 */
async function matchCached(request) {
  try {
    return await caches.match(request)
  } catch (error) {
    console.warn('[sw] cache lookup failed:', error)
    return undefined
  }
}

function refresh(request, cacheName) {
  Promise.resolve()
    .then(async () => {
      const response = await fetch(request)

      if (!response.ok || !cacheable(response)) {
        return
      }

      await store(request, response.clone(), cacheName)
    })
    .catch(() => undefined)
}

function offlineResponse() {
  return new Response('Offline', {
    status: 503,
    statusText: 'Offline',
    // A body with no Content-Type handed to a media element becomes
    // MEDIA_ERR_SRC_NOT_SUPPORTED; say what it is.
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  })
}

// `basic` = same origin, `cors` = a cross-origin response the server allowed with
// CORS. `opaque` (no-cors requests) is deliberately not cached: it cannot be read
// back, and opaque entries are what eat the cache quota.
function cacheable(response) {
  return response.type === 'basic' || response.type === 'cors'
}
