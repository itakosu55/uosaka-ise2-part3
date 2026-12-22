import type { SpeakerHearing } from "./field";
import type { SignalsConfig, SpeakerSignal } from "./signals";

/**
 * 録音に各スピーカーの音が入っているかを、その場で確かめるための簡単な検出。
 * 位置の計算に使う正確な到達時刻は、後で analysis/ のスクリプトで求める。
 */

// 予定時刻の前後で音を探す幅。後ろ側は、音が伝わる時間と端末の音声処理の遅れを含む。
const SEARCH_BEFORE_SEC = 0.1;
const SEARCH_AFTER_SEC = 0.275;
// ピークの直前で、雑音の大きさを測る範囲。逆向きのチャープが混ざったときは、長く続く
// なだらかな山になるので、直前と比べれば区別できる。
const NOISE_FROM_SEC = 0.03;
const NOISE_TO_SEC = 0.002;
// 雑音だけのときのピークは、中央値の 3.5 倍ほど。
const MIN_RATIO = 5;
// 続く 2 つの周期で、同じ時刻 (この幅の中) に、最大の音のこの比より大きい音があれば、
// 同じ音とみなす。話し声などを除く。直接音と反射の大きさが近いと、最大の音は入れ替わる。
const SAME_LAG_SEC = 0.001;
const SAME_HEIGHT_RATIO = 0.5;
const MAX_PERIODS = 10;

/** 長さが 2 のべき乗の複素 FFT。inverse では長さで割らない */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    const angle = ((inverse ? 2 : -2) * Math.PI) / size;
    const cos = new Float64Array(half);
    const sin = new Float64Array(half);
    for (let k = 0; k < half; k++) {
      cos[k] = Math.cos(angle * k);
      sin[k] = Math.sin(angle * k);
    }
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const x = re[b]! * cos[k]! - im[b]! * sin[k]!;
        const y = re[b]! * sin[k]! + im[b]! * cos[k]!;
        re[b] = re[a]! - x;
        im[b] = im[a]! - y;
        re[a] = re[a]! + x;
        im[a] = im[a]! + y;
      }
    }
  }
}

type Sweep = Pick<SpeakerSignal, "startHz" | "endHz">;
interface Peak {
  readonly lag: number;
  readonly height: number;
  readonly ratio: number;
  readonly envelope: Float64Array;
}

/**
 * @param samples マイク 1 つ分の録音
 * @param startSec 最初の周期が始まる予定の時刻 (録音の先頭からの秒数)
 */
export function checkHearing(
  samples: ArrayLike<number>,
  sampleRate: number,
  startSec: number,
  durationSec: number,
  signals: SignalsConfig,
): SpeakerHearing[] {
  const { periodSec, chirpSec } = signals;
  const slotSec = periodSec / signals.speakers.length;
  const chirpLength = Math.round(chirpSec * sampleRate);
  const margin = Math.round(NOISE_FROM_SEC * sampleRate);
  const lags = margin + Math.round((SEARCH_BEFORE_SEC + SEARCH_AFTER_SEC) * sampleRate);
  let size = 1;
  while (size < lags + chirpLength) size *= 2;

  const directions: Sweep[] = [];
  for (const s of signals.speakers) {
    if (!directions.some((d) => d.startHz === s.startHz)) directions.push(s);
  }
  const templates = directions.map((d) => createTemplate(d, chirpSec, chirpLength, size, sampleRate));

  /** slot 番目の枠で、上昇・下降それぞれの最も大きい音を求める。録音の範囲外なら null */
  const cache = new Map<number, Peak[] | null>();
  const measure = (slot: number): Peak[] | null => {
    const known = cache.get(slot);
    if (known !== undefined) return known;
    const begin =
      Math.round((startSec + slot * slotSec - SEARCH_BEFORE_SEC) * sampleRate) - margin;
    let peaks: Peak[] | null = null;
    if (begin >= 0 && begin + lags + chirpLength <= samples.length) {
      const re = new Float64Array(size);
      const im = new Float64Array(size);
      for (let i = 0; i < lags + chirpLength; i++) re[i] = samples[begin + i]!;
      fft(re, im);
      peaks = templates.map((t) => findPeak(re, im, t, lags, sampleRate));
    }
    cache.set(slot, peaks);
    return peaks;
  };

  const count = signals.speakers.length;
  // 続く 2 つの周期を組にして調べる
  const periods = Math.floor(durationSec / periodSec) - 1;
  const step = Math.max(1, periods / MAX_PERIODS);
  const chosen: number[] = [];
  for (let k = 0; k < periods; k += step) chosen.push(Math.floor(k));

  let best: SpeakerHearing[] = [];
  let bestScore = -1;
  // 端末の音声処理の遅れが大きいと、音が 1 つ後ろの枠に入る。並び方が合うほうを選ぶ
  for (const shift of [0, 1, -1]) {
    const result = signals.speakers.map((speaker, index): SpeakerHearing => {
      const own = directions.findIndex((d) => d.startHz === speaker.startHz);
      const ratios: number[] = [];
      let heard = 0;
      for (const period of chosen) {
        const slot = period * count + index + shift;
        const first = measure(slot);
        const second = measure(slot + count);
        if (!first || !second) continue;
        const ratio = Math.min(first[own]!.ratio, second[own]!.ratio);
        ratios.push(ratio);
        const isSame =
          appearsIn(first[own]!, second[own]!, sampleRate) &&
          appearsIn(second[own]!, first[own]!, sampleRate);
        const isOwn = [first, second].every((peaks) =>
          peaks.every((p, d) => d === own || p.height < peaks[own]!.height),
        );
        if (ratio >= MIN_RATIO && isSame && isOwn) heard++;
      }
      ratios.sort((a, b) => a - b);
      const median = ratios[Math.floor(ratios.length / 2)] ?? 1;
      return {
        id: speaker.id,
        heard,
        total: ratios.length,
        ratioDb: Math.round(20 * Math.log10(Math.max(median, 1))),
      };
    });
    const score = result.reduce((sum, r) => sum + (r.total > 0 ? r.heard / r.total : 0), 0);
    if (score > bestScore + 0.5) {
      best = result;
      bestScore = score;
    }
  }
  return best;
}

export function isHeard(hearing: SpeakerHearing): boolean {
  return hearing.total > 0 && hearing.heard >= hearing.total * 0.5;
}

function createTemplate(
  { startHz, endHz }: Sweep,
  chirpSec: number,
  length: number,
  size: number,
  sampleRate: number,
): { re: Float64Array; im: Float64Array } {
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const phase = 2 * Math.PI * (startHz * t + ((endHz - startHz) / chirpSec) * t * t * 0.5);
    const window = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (length - 1)));
    re[i] = window * Math.cos(phase);
    im[i] = window * Math.sin(phase);
  }
  fft(re, im);
  return { re, im };
}

function findPeak(
  re: Float64Array,
  im: Float64Array,
  template: { re: Float64Array; im: Float64Array },
  lags: number,
  sampleRate: number,
): Peak {
  const outRe = new Float64Array(re.length);
  const outIm = new Float64Array(re.length);
  for (let i = 0; i < re.length; i++) {
    outRe[i] = re[i]! * template.re[i]! + im[i]! * template.im[i]!;
    outIm[i] = im[i]! * template.re[i]! - re[i]! * template.im[i]!;
  }
  fft(outRe, outIm, true);
  const envelope = new Float64Array(lags);
  for (let i = 0; i < lags; i++) envelope[i] = Math.hypot(outRe[i]!, outIm[i]!);
  const margin = Math.round(NOISE_FROM_SEC * sampleRate);
  let lag = margin;
  for (let i = margin; i < lags; i++) if (envelope[i]! > envelope[lag]!) lag = i;
  const before = envelope.slice(lag - margin, lag - Math.round(NOISE_TO_SEC * sampleRate)).sort();
  const height = envelope[lag]!;
  const ratio = height / Math.max(before[before.length >> 1]!, 1e-9);
  return { lag, height, ratio, envelope };
}

/** peak と同じ時刻に、other でも十分大きな音があるか */
function appearsIn(peak: Peak, other: Peak, sampleRate: number): boolean {
  const width = Math.round(SAME_LAG_SEC * sampleRate);
  return other.envelope
    .subarray(Math.max(0, peak.lag - width), peak.lag + width + 1)
    .some((v) => v >= other.height * SAME_HEIGHT_RATIO);
}
