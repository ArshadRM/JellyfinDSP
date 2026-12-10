declare module 'butterchurn' {
  export interface VisualizerOptions {
    width: number
    height: number
    pixelRatio: number
  }

  export interface AudioLevels {
    timeByteArray: Uint8Array
    timeByteArrayL: Uint8Array
    timeByteArrayR: Uint8Array
  }

  export interface RenderOpts {
    audioLevels?: AudioLevels
    elapsedTime?: number
  }

  export interface Visualizer {
    connectAudio(node: AudioNode): void
    disconnectAudio(node: AudioNode): void
    loadPreset(preset: unknown, blend: number): void
    render(opts?: RenderOpts): void
    setRendererSize(width: number, height: number): void
    /**
     * butterchurn 2.6.7 has NO dispose method — its WebGL resources are built in the
     * constructor and only released by losing the context. Declaring it optional here
     * invites a call that silently does nothing; `Visualizer.releaseScene()` does the
     * job by hand.
     */
  }

  export interface ButterchurnStatic {
    createVisualizer(
      audioContext: AudioContext,
      canvas: HTMLCanvasElement,
      options: VisualizerOptions,
    ): Visualizer
  }

  const butterchurn: ButterchurnStatic
  export default butterchurn
}

declare module 'butterchurn-presets' {
  interface ButterchurnPresetsStatic {
    getPresets(): Record<string, unknown>
  }

  const butterchurnPresets: ButterchurnPresetsStatic
  export default butterchurnPresets
}
