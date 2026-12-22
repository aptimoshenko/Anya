/**
 * Tab audio capture: getDisplayMedia with audio (the user picks the tab that
 * plays music — works with any service, DRM included, because we tap the
 * audible output rather than the protected stream). Chrome requires a video
 * track for tab audio; it is kept alive but never rendered.
 */
export class TabCapture {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private node: AudioWorkletNode | null = null;

  async start(onPcm: (samples: Float32Array) => void): Promise<void> {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      // @ts-expect-error Chromium hint: prefer the tab picker
      preferCurrentTab: false,
      displaySurface: 'browser',
    });
    if (stream.getAudioTracks().length === 0) {
      stream.getTracks().forEach(t => t.stop());
      throw new Error('В захвате нет аудио — выбери вкладку со звуком и включи «Share tab audio»');
    }
    this.stream = stream;
    const ctx = new AudioContext({sampleRate: 48000});
    this.ctx = ctx;
    await ctx.audioWorklet.addModule(new URL('./worklet.ts', import.meta.url));
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'pcm-tap');
    node.port.onmessage = ev => onPcm(ev.data as Float32Array);
    src.connect(node);
    // worklet output must reach the destination to stay pulled; silence it
    const gain = ctx.createGain();
    gain.gain.value = 0;
    node.connect(gain).connect(ctx.destination);
    this.node = node;
    stream.getVideoTracks().forEach(t => {
      t.onended = () => this.stop();
    });
  }

  stop(): void {
    this.node?.disconnect();
    this.node = null;
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
    void this.ctx?.close();
    this.ctx = null;
  }
}
