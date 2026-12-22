import {
  getSpeakerSignal,
  type Channel,
  type SignalsConfig,
  type SpeakerId,
} from "./signals";

export interface PeriodBufferData {
  readonly length: number;
  readonly left: Float32Array;
  readonly right: Float32Array;
  readonly chirpStartSample: number;
  readonly chirpLength: number;
}

/**
 * 周波数が直線的に変化するチャープ信号を合成する。
 * 両端 fadeSec に raised-cosine フェードを掛けてクリック雑音を防ぎ、端点振幅を 0 にする。
 */
export function generateLinearChirp(
  startHz: number,
  endHz: number,
  durationSec: number,
  fadeSec: number,
  amplitude: number,
  sampleRate: number,
): Float32Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error("sampleRate は正の有限数である必要があります");
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error("durationSec は正の有限数である必要があります");
  }
  if (!Number.isFinite(amplitude) || amplitude < 0 || amplitude > 1) {
    throw new Error("amplitude は 0 以上 1 以下である必要があります");
  }

  const length = Math.round(durationSec * sampleRate);
  if (length <= 0) {
    throw new Error("チャープ長が 0 サンプルになります");
  }

  const samples = new Float32Array(length);
  const fadeSamples = Math.max(
    0,
    Math.min(Math.round(fadeSec * sampleRate), Math.floor(length / 2)),
  );
  const slope = (endHz - startHz) / durationSec;

  for (let n = 0; n < length; n++) {
    const t = n / sampleRate;
    const phase = 2 * Math.PI * (startHz * t + 0.5 * slope * t * t);

    let env = 1;
    if (fadeSamples === 1 && (n === 0 || n === length - 1)) {
      env = 0;
    } else if (fadeSamples > 1) {
      if (n < fadeSamples) {
        env = 0.5 * (1 - Math.cos((Math.PI * n) / (fadeSamples - 1)));
      } else if (n >= length - fadeSamples) {
        const distFromEnd = length - 1 - n;
        env = 0.5 * (1 - Math.cos((Math.PI * distFromEnd) / (fadeSamples - 1)));
      }
    }

    samples[n] = amplitude * env * Math.sin(phase);
  }

  return samples;
}

/**
 * 1 周期分のステレオ PCM バッファーを生成する。
 * 指定された片チャンネルの slotSec 位置にだけチャープを入れ、もう片方は完全な無音とする。
 */
export function buildPeriodBuffer(
  signals: SignalsConfig,
  speakerId: SpeakerId,
  channel: Channel,
  sampleRate: number,
): PeriodBufferData {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error("sampleRate は正の有限数である必要があります");
  }

  const speaker = getSpeakerSignal(speakerId, signals);
  const periodLength = Math.round(signals.periodSec * sampleRate);
  const chirpStartSample = Math.round(speaker.slotSec * sampleRate);
  const chirp = generateLinearChirp(
    speaker.startHz,
    speaker.endHz,
    signals.chirpSec,
    signals.fadeSec,
    signals.amplitude,
    sampleRate,
  );

  if (chirpStartSample < 0 || chirpStartSample + chirp.length > periodLength) {
    throw new Error(
      `スピーカー ${speakerId} のチャープが 1 周期 (${periodLength} サンプル) の範囲外です`,
    );
  }

  const left = new Float32Array(periodLength);
  const right = new Float32Array(periodLength);
  const target = channel === "left" ? left : right;
  target.set(chirp, chirpStartSample);

  return {
    length: periodLength,
    left,
    right,
    chirpStartSample,
    chirpLength: chirp.length,
  };
}

/**
 * 全スピーカーのチャープ区間が 1 周期内で重ならないかを検証する。
 */
export function hasNoOverlappingSlots(signals: SignalsConfig): boolean {
  const intervals = signals.speakers
    .map((s) => ({ start: s.slotSec, end: s.slotSec + signals.chirpSec }))
    .sort((a, b) => a.start - b.start);

  for (let i = 0; i < intervals.length; i++) {
    const cur = intervals[i];
    if (!cur || cur.start < 0 || cur.end > signals.periodSec) {
      return false;
    }
    const next = intervals[i + 1];
    if (next && cur.end > next.start) {
      return false;
    }
  }
  return true;
}
