import { buildPeriodBuffer, generateLinearChirp } from "./dsp";
import type { SoundKind } from "./field";
import { SIGNALS, type Channel, type SignalsConfig, type SpeakerId } from "./signals";

/** 聞こえにくい高い音での測位用。並びと長さは signals.json と同じで、周波数だけが違う */
export const HIGH_SIGNALS: SignalsConfig = {
  ...SIGNALS,
  speakers: SIGNALS.speakers.map((s) => {
    const rising = s.endHz > s.startHz;
    return { ...s, startHz: rising ? 17_000 : 20_000, endHz: rising ? 20_000 : 17_000 };
  }),
};

/** 何 Hz まで届くかを調べる音。終わりの 2 秒は、雑音の大きさを測るための無音 */
export const SWEEP = {
  startHz: 1_000,
  endHz: 22_000,
  sweepSec: 10,
  periodSec: 12,
  fadeSec: 0.05,
  amplitude: SIGNALS.amplitude,
} as const;

export interface LoopData {
  readonly left: Float32Array;
  readonly right: Float32Array;
  readonly periodSec: number;
}

/** スピーカーが繰り返し鳴らす 1 周期分の音。この端末が鳴らさないときは null */
export function buildLoop(
  sound: SoundKind,
  sweepSpeakerId: SpeakerId | null,
  speakerId: SpeakerId,
  channel: Channel,
  sampleRate: number,
): LoopData | null {
  switch (sound) {
    case "silence":
      return null;
    case "chirp":
    case "chirp-high": {
      const signals = getPositioningSignals(sound);
      const { left, right } = buildPeriodBuffer(signals, speakerId, channel, sampleRate);
      return { left, right, periodSec: signals.periodSec };
    }
    case "sweep": {
      if (sweepSpeakerId !== speakerId) return null;
      const length = Math.round(SWEEP.periodSec * sampleRate);
      const left = new Float32Array(length);
      const right = new Float32Array(length);
      const sweep = generateLinearChirp(
        SWEEP.startHz,
        SWEEP.endHz,
        SWEEP.sweepSec,
        SWEEP.fadeSec,
        SWEEP.amplitude,
        sampleRate,
      );
      (channel === "left" ? left : right).set(sweep);
      return { left, right, periodSec: SWEEP.periodSec };
    }
  }
}

export function getPositioningSignals(sound: "chirp" | "chirp-high"): SignalsConfig {
  return sound === "chirp" ? SIGNALS : HIGH_SIGNALS;
}
