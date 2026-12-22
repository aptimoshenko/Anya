/** AudioWorklet tap: mixes input to mono and ships 512-frame PCM chunks. */
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;
class PcmTap extends AudioWorkletProcessor {
  private buf = new Float32Array(512);
  private fill = 0;

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || input.length === 0)
      return true;
    const l = input[0];
    const r = input[1] ?? input[0];
    for (let i = 0; i < l.length; i++) {
      this.buf[this.fill++] = (l[i] + r[i]) * 0.5;
      if (this.fill === 512) {
        this.port.postMessage(this.buf, [this.buf.buffer]);
        this.buf = new Float32Array(512);
        this.fill = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);
