export interface MicChunk {
  /** チャンネルを交互に並べた 16 ビットの音声 */
  readonly data: Int16Array<ArrayBuffer>;
  readonly channels: number;
  readonly sampleRate: number;
  readonly peak: number;
  readonly clipped: number;
  /** 最後のサンプルを録った時刻 (ミリ秒)。起点は任意 */
  readonly endMs: number;
}

/** worklet (public/recorder-worklet.js) から届く音声 */
type WorkletChunk = Pick<MicChunk, "data" | "channels" | "peak" | "clipped">;

// Chrome だけにあり、TypeScript の標準の型にはない
interface TrackProcessor {
  readonly readable: ReadableStream<AudioData>;
}
type TrackProcessorConstructor = new (options: {
  track: MediaStreamTrack;
  maxBufferSize: number;
}) => TrackProcessor;

const DEFAULT_RATE = 48000;
const CHUNK_SEC = 0.085;
// 画面の処理が数秒止まっても、音を捨てずに待つ数 (1 つは約 10 ms)
const MAX_WAITING_BUFFERS = 1000;

/** マイクの音を、ブラウザーの音声加工を切って取り出す */
export class Mic {
  onChunk: ((chunk: MicChunk) => void) | null = null;
  onLost: (() => void) | null = null;
  private stopCapture: () => void = () => undefined;

  private constructor(
    private readonly track: MediaStreamTrack,
    readonly warnings: readonly string[],
  ) {}

  static async open(): Promise<Mic> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 2 },
        sampleRate: { ideal: DEFAULT_RATE },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error("マイクの音声がありません");
    const mic = new Mic(track, findWarnings(track));
    try {
      const { MediaStreamTrackProcessor: Processor } = window as {
        MediaStreamTrackProcessor?: TrackProcessorConstructor;
      };
      if (Processor) mic.captureDirectly(Processor);
      else await mic.captureWithWorklet(stream);
    } catch (error) {
      mic.close();
      throw error;
    }
    track.addEventListener("ended", () => mic.onLost?.());
    return mic;
  }

  close(): void {
    this.onChunk = null;
    this.onLost = null;
    this.stopCapture();
    this.track.stop();
  }

  /**
   * マイクから直接受け取る。録った時刻が付いているので、音の欠けが正確に分かる。
   * 再生側の音声処理を通らず、その遅れや停止の影響も受けない。
   */
  private captureDirectly(Processor: TrackProcessorConstructor): void {
    const processor = new Processor({ track: this.track, maxBufferSize: MAX_WAITING_BUFFERS });
    const reader = processor.readable.getReader();
    this.stopCapture = () => void reader.cancel().catch(() => undefined);
    const collector = new Collector((chunk) => this.onChunk?.(chunk));
    const read = async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        collector.add(value);
        value.close();
      }
    };
    read().catch(() => this.onLost?.());
  }

  private async captureWithWorklet(stream: MediaStream): Promise<void> {
    const context = new AudioContext({ sampleRate: DEFAULT_RATE });
    this.stopCapture = () => void context.close();
    await context.audioWorklet.addModule("/recorder-worklet.js");
    await context.resume();
    const node = new AudioWorkletNode(context, "recorder", { channelCountMode: "max" });
    node.port.onmessage = (event: MessageEvent<WorkletChunk>) =>
      this.onChunk?.({
        ...event.data,
        sampleRate: context.sampleRate,
        endMs: performance.now(),
      });
    // 出力は常に無音。出力先につながないと、処理が動かないブラウザーがある
    context.createMediaStreamSource(stream).connect(node).connect(context.destination);
  }
}

/** 約 10 ms ずつ届く音声を、まとめて 16 ビットの整数にする */
class Collector {
  private parts: Float32Array[][] = [];
  private frames = 0;

  constructor(private readonly emit: (chunk: MicChunk) => void) {}

  add(audio: AudioData): void {
    const { numberOfFrames, sampleRate, timestamp } = audio;
    const channels = Math.min(2, audio.numberOfChannels);
    this.parts.push(
      Array.from({ length: channels }, (_, planeIndex) => {
        const plane = new Float32Array(numberOfFrames);
        audio.copyTo(plane, { planeIndex, format: "f32-planar" });
        return plane;
      }),
    );
    this.frames += numberOfFrames;
    if (this.frames < CHUNK_SEC * sampleRate) return;

    const data = new Int16Array(this.frames * channels);
    let peak = 0;
    let clipped = 0;
    let at = 0;
    for (const planes of this.parts) {
      const length = planes[0]!.length;
      for (let i = 0; i < length; i++) {
        for (let c = 0; c < channels; c++) {
          const value = planes[Math.min(c, planes.length - 1)]![i]!;
          const size = Math.abs(value);
          if (size > peak) peak = size;
          if (size >= 0.999) clipped++;
          data[at++] = Math.max(-32768, Math.min(32767, Math.round(value * 32768)));
        }
      }
    }
    this.parts = [];
    this.frames = 0;
    const endMs = timestamp / 1000 + (numberOfFrames / sampleRate) * 1000;
    this.emit({ data, channels, sampleRate, peak, clipped, endMs });
  }
}

function findWarnings(track: MediaStreamTrack): string[] {
  const { echoCancellation, noiseSuppression, autoGainControl, sampleRate } = track.getSettings();
  const processed = [
    echoCancellation && "エコー除去",
    noiseSuppression && "雑音除去",
    autoGainControl && "音量の自動調整",
  ].filter((v) => typeof v === "string");
  const warnings: string[] = [];
  if (processed.length > 0) {
    warnings.push(`${processed.join("・")}を切れませんでした。別の端末かブラウザーを使ってください`);
  }
  if (sampleRate !== undefined && sampleRate < 44100) {
    warnings.push(`マイクが ${sampleRate} Hz で動いています。高い音は録れません`);
  }
  return warnings;
}
