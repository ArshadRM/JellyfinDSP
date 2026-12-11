export interface RenderWorkerSupport {
  supported: boolean
  offscreenCanvas: boolean
  transferControl: boolean
  workerConstructor: boolean
  glOnOffscreen: boolean
  sab: boolean
}

function probe(test: () => boolean): boolean {
  try {
    return test()
  } catch {
    return false
  }
}

export function detectRenderWorkerSupport(): RenderWorkerSupport {
  const offscreenCanvas = probe(() => typeof OffscreenCanvas === 'function')
  const transferControl = probe(() => typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function')
  const workerConstructor = probe(() => typeof Worker === 'function')
  const sab = probe(() => typeof SharedArrayBuffer === 'function' && globalThis.crossOriginIsolated === true)
  if (!offscreenCanvas) return { supported: false, offscreenCanvas, transferControl, workerConstructor, glOnOffscreen: false, sab }

  const glOnOffscreen = probe(() => {
    const canvas = new OffscreenCanvas(1, 1)
    let gl: WebGL2RenderingContext | WebGLRenderingContext | null = null
    try { gl = canvas.getContext('webgl2') } catch { /* Try the WebGL fallback. */ }
    gl ??= canvas.getContext('webgl')
    if (!gl) return false
    probe(() => {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      return true
    })
    return true
  })
  const bitmapSupport = probe(() => typeof createImageBitmap === 'function')
  const supported = offscreenCanvas && transferControl && workerConstructor && glOnOffscreen && bitmapSupport
  return { supported, offscreenCanvas, transferControl, workerConstructor, glOnOffscreen, sab }
}
