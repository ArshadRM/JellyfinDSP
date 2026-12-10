import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// The app-shell service worker: offline launch plus the CDN butterchurn scripts.
//
// Dev is excluded on purpose — `index.html` and the asset graph change on every
// edit, and a shell cache would serve stale HTML to the dev server.
//
// `navigator.serviceWorker` is undefined in a non-secure context, so on a plain
// `http://<lan-ip>:26515` deploy this is a silent no-op: the app, the manifest and
// the iOS home-screen install all work without it. See the PWA section of AGENTS.md.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // Nothing depends on the worker being installed.
    })
  })
}
