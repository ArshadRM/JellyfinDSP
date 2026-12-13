import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      // Multi-page: the app plus the DSP probe. A page that is not an input is
      // never emitted into dist/, so the probe 404s on the deployed app even
      // though `npm run dev` serves it straight from the repo root.
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        probe: resolve(import.meta.dirname, 'dsp-probe.html'),
        stretchProbe: resolve(import.meta.dirname, 'dsp-stretch-probe.html'),
      },
      external: ['butterchurn', 'butterchurn-presets'],
    },
  },
  optimizeDeps: {
    exclude: ['butterchurn', 'butterchurn-presets'],
  },
})
