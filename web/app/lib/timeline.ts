// 10 ms の欠けは、距離にすると約 3.4 m の誤差になる。
const MIN_JUMP_MS = 8;
// 時計の進み方の違いは、ゆっくりした変化として追いかける (1 区間あたり)。
const MAX_DRIFT_MS = 1;
const WINDOW_CHUNKS = 24;

/**
 * 録音した長さを実時間と比べて、音が欠けた (または余分に入った) ことを見つける。
 *
 * 録った時刻が分からず、届いた時刻で代えるときは遅れが混ざるので、区間ごとに最も早く届いたものを使い、
 * 2 区間続けてずれたときだけ、欠けたとみなす。
 */
export class TimelineWatch {
  private startMs: number | null = null;
  private frames = 0;
  private count = 0;
  private earliest = Infinity;
  private baseline: number | null = null;
  private suspected = false;
  jumps = 0;

  constructor(private readonly sampleRate: number) {}

  add(frames: number, nowMs: number): void {
    this.startMs ??= nowMs - (frames / this.sampleRate) * 1000;
    this.frames += frames;
    const lag = nowMs - this.startMs - (this.frames / this.sampleRate) * 1000;
    this.earliest = Math.min(this.earliest, lag);
    if (++this.count < WINDOW_CHUNKS) return;

    const { earliest } = this;
    this.count = 0;
    this.earliest = Infinity;
    if (this.baseline === null) {
      this.baseline = earliest;
      return;
    }
    const change = earliest - this.baseline;
    if (Math.abs(change) < MIN_JUMP_MS) {
      this.baseline += Math.max(-MAX_DRIFT_MS, Math.min(MAX_DRIFT_MS, change));
      this.suspected = false;
    } else if (this.suspected) {
      this.jumps++;
      this.baseline = earliest;
      this.suspected = false;
    } else {
      this.suspected = true;
    }
  }
}
