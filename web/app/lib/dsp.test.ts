import { describe, expect, it } from "vitest";
import {
  buildPeriodBuffer,
  generateLinearChirp,
  hasNoOverlappingSlots,
} from "./dsp";
import { SIGNALS, SPEAKER_IDS } from "./signals";

/**
 * 正方向のゼロ交差回数から区間内の平均周波数を概算する。
 */
function estimateZeroCrossingHz(
  samples: Float32Array,
  start: number,
  end: number,
  sampleRate: number,
): number {
  let crossings = 0;
  for (let i = start + 1; i < end; i++) {
    const prev = samples[i - 1] ?? 0;
    const cur = samples[i] ?? 0;
    if (prev <= 0 && cur > 0) {
      crossings++;
    }
  }
  const durationSec = (end - start) / sampleRate;
  return crossings / durationSec;
}

describe("generateLinearChirp", () => {
  it("指定した長さと振幅上限を満たし、両端がほぼ 0 になる", () => {
    const sampleRate = 48000;
    const chirp = generateLinearChirp(2000, 8000, 0.1, 0.005, 0.8, sampleRate);

    expect(chirp.length).toBe(4800);
    let maxAbs = 0;
    for (let i = 0; i < chirp.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(chirp[i] ?? 0));
    }
    expect(maxAbs).toBeLessThanOrEqual(0.8 + 1e-6);
    expect(maxAbs).toBeGreaterThan(0.75);
    expect(Math.abs(chirp[0] ?? 1)).toBeLessThan(1e-6);
    expect(Math.abs(chirp[chirp.length - 1] ?? 1)).toBeLessThan(1e-6);
  });

  it("上昇チャープと下降チャープで周波数の変化方向が正しい", () => {
    const sampleRate = 48000;
    const up = generateLinearChirp(2000, 8000, 0.1, 0.005, 0.8, sampleRate);
    const down = generateLinearChirp(8000, 2000, 0.1, 0.005, 0.8, sampleRate);

    const upEarlyHz = estimateZeroCrossingHz(up, 300, 1500, sampleRate);
    const upLateHz = estimateZeroCrossingHz(up, 3300, 4500, sampleRate);
    expect(upLateHz).toBeGreaterThan(upEarlyHz + 3000);

    const downEarlyHz = estimateZeroCrossingHz(down, 300, 1500, sampleRate);
    const downLateHz = estimateZeroCrossingHz(down, 3300, 4500, sampleRate);
    expect(downEarlyHz).toBeGreaterThan(downLateHz + 3000);
  });
});

describe("buildPeriodBuffer", () => {
  it.each([44100, 48000])(
    "sampleRate=%i で長さ・開始位置・無音区間・非選択チャンネルが正しい",
    (sampleRate) => {
      for (const speakerId of SPEAKER_IDS) {
        const spec = SIGNALS.speakers.find((s) => s.id === speakerId)!;
        const expectedPeriodLen = Math.round(SIGNALS.periodSec * sampleRate);
        const expectedStart = Math.round(spec.slotSec * sampleRate);
        const expectedChirpLen = Math.round(SIGNALS.chirpSec * sampleRate);

        for (const channel of ["left", "right"] as const) {
          const buf = buildPeriodBuffer(SIGNALS, speakerId, channel, sampleRate);
          expect(buf.length).toBe(expectedPeriodLen);
          expect(buf.left.length).toBe(expectedPeriodLen);
          expect(buf.right.length).toBe(expectedPeriodLen);
          expect(buf.chirpStartSample).toBe(expectedStart);
          expect(buf.chirpLength).toBe(expectedChirpLen);

          const active = channel === "left" ? buf.left : buf.right;
          const silent = channel === "left" ? buf.right : buf.left;

          // 非選択チャンネルはすべて 0
          expect(silent.every((v) => v === 0)).toBe(true);

          // チャープ区間外はすべて 0
          expect(active.subarray(0, expectedStart).every((v) => v === 0)).toBe(true);
          expect(
            active.subarray(expectedStart + expectedChirpLen).every((v) => v === 0),
          ).toBe(true);

          // チャープ区間内に非ゼロのサンプルが存在する
          let energy = 0;
          for (let i = expectedStart; i < expectedStart + expectedChirpLen; i++) {
            const v = active[i] ?? 0;
            energy += v * v;
          }
          expect(energy).toBeGreaterThan(10);
        }
      }
    },
  );

  it("4 台分のチャープが時間的に重ならない", () => {
    expect(hasNoOverlappingSlots(SIGNALS)).toBe(true);
    expect(SIGNALS.speakers.map((s) => (s.endHz > s.startHz ? "up" : "down"))).toEqual([
      "up",
      "up",
      "down",
      "down",
    ]);
  });
});
