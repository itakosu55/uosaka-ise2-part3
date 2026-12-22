// マイクから直接受け取れないブラウザー (Safari など) で、音を 16 ビットの整数で取り出す。
// main スレッドが詰まっても音が欠けないよう、音声スレッドの側でまとめてから渡す。
const CHUNK_FRAMES = 4096;

class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.channels = 0;
    this.reset();
  }

  reset() {
    this.data = new Int16Array(CHUNK_FRAMES * Math.max(1, this.channels));
    this.filled = 0;
    this.peak = 0;
    this.clipped = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (this.channels === 0) {
      // マイクの準備ができるまで、入力は 0 チャンネルになる
      if (input.length === 0) return true;
      this.channels = Math.min(2, input.length);
      this.reset();
    }
    const frames = input.length > 0 ? input[0].length : 128;

    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < this.channels; c++) {
        const source = input[Math.min(c, input.length - 1)];
        const value = source ? source[i] : 0;
        const size = Math.abs(value);
        if (size > this.peak) this.peak = size;
        if (size >= 0.999) this.clipped++;
        this.data[this.filled * this.channels + c] = Math.max(
          -32768,
          Math.min(32767, Math.round(value * 32768)),
        );
      }
      if (++this.filled === CHUNK_FRAMES) this.flush();
    }
    return true;
  }

  flush() {
    const { data, channels, peak, clipped } = this;
    this.port.postMessage({ data, channels, peak, clipped }, [data.buffer]);
    this.reset();
  }
}

registerProcessor("recorder", RecorderProcessor);
