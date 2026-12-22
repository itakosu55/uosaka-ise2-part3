import { describe, expect, it } from "vitest";
import { generateLinearChirp } from "./dsp";
import { checkHearing, fft, isHeard } from "./hearing";
import type { SpeakerId } from "./signals";
import { HIGH_SIGNALS, SWEEP, buildLoop, getPositioningSignals } from "./sounds";

const RATE = 48000;

/** 音が startSec から始まる録音。delays は、スピーカーごとの音の遅れ (秒) */
function record(
  sound: "chirp" | "chirp-high",
  delays: Partial<Record<SpeakerId, number>>,
  { startSec = 2, durationSec = 15, amplitude = 0.02, noise = 0.002 } = {},
): Float32Array {
  const signals = getPositioningSignals(sound);
  const out = new Float32Array((startSec + durationSec + 1) * RATE);
  let seed = 1;
  for (let i = 0; i < out.length; i++) {
    seed = (seed * 48271) % 2147483647;
    out[i] = (seed / 2147483647 - 0.5) * 2 * noise;
  }
  for (const s of signals.speakers) {
    const delay = delays[s.id];
    if (delay === undefined) continue;
    const chirp = generateLinearChirp(s.startHz, s.endHz, signals.chirpSec, signals.fadeSec, amplitude, RATE);
    for (let k = 0; k * signals.periodSec < durationSec; k++) {
      const at = Math.round((startSec + k * signals.periodSec + s.slotSec + delay) * RATE);
      chirp.forEach((v, i) => (out[at + i]! += v));
    }
  }
  return out;
}

const heardIds = (samples: Float32Array, sound: "chirp" | "chirp-high" = "chirp", startSec = 2) =>
  checkHearing(samples, RATE, startSec, 15, getPositioningSignals(sound))
    .filter(isHeard)
    .map((h) => h.id);

describe("fft", () => {
  it("逆変換で元に戻る", () => {
    const re = Float64Array.from({ length: 16 }, (_, i) => Math.sin(i * i));
    const im = new Float64Array(16);
    const original = re.slice();
    fft(re, im);
    expect(re[0]).toBeCloseTo(original.reduce((a, b) => a + b, 0));
    fft(re, im, true);
    re.forEach((v, i) => expect(v / 16).toBeCloseTo(original[i]!));
  });
});

describe("checkHearing", () => {
  it("聞こえるスピーカーだけを見つける", () => {
    expect(heardIds(record("chirp", { 1: 0.01, 2: 0.03, 3: 0.05, 4: 0.06 }))).toEqual([1, 2, 3, 4]);
    expect(heardIds(record("chirp", { 1: 0.01, 2: 0.03, 4: 0.06 }))).toEqual([1, 2, 4]);
    expect(heardIds(record("chirp", { 3: 0.05 }))).toEqual([3]);
  });

  it("雑音だけなら、どれも聞こえないとする", () => {
    expect(heardIds(record("chirp", {}))).toEqual([]);
  });

  it("端末の遅れが大きく、隣の枠にずれても番号を間違えない", () => {
    const late = record("chirp", { 1: 0.33, 2: 0.33, 3: 0.34, 4: 0.35 });
    expect(heardIds(late)).toEqual([1, 2, 3, 4]);
  });

  it("高い音でも見つける", () => {
    const samples = record("chirp-high", { 1: 0.01, 2: 0.03, 3: 0.05, 4: 0.06 });
    expect(heardIds(samples, "chirp-high")).toEqual([1, 2, 3, 4]);
    expect(heardIds(samples, "chirp")).toEqual([]);
  });

  it("録音が短く、1 回も調べられないときは聞こえないとする", () => {
    expect(checkHearing(new Float32Array(100), RATE, 0, 15, HIGH_SIGNALS).filter(isHeard)).toEqual([]);
  });
});

describe("buildLoop", () => {
  it("試験音は、選んだスピーカーの片方のチャンネルだけで鳴らす", () => {
    expect(buildLoop("sweep", 2, 1, "left", RATE)).toBeNull();
    expect(buildLoop("silence", null, 1, "left", RATE)).toBeNull();
    const loop = buildLoop("sweep", 2, 2, "right", RATE)!;
    expect(loop.right.length).toBe(SWEEP.periodSec * RATE);
    expect(loop.left.every((v) => v === 0)).toBe(true);
    expect(Math.max(...loop.right.subarray(0, RATE))).toBeCloseTo(SWEEP.amplitude, 2);
    // 終わりは、雑音を測るための無音
    expect(loop.right.subarray(SWEEP.sweepSec * RATE).every((v) => v === 0)).toBe(true);
  });

  it("44.1 kHz の端末でも、試験音が折り返さない", () => {
    expect(SWEEP.endHz).toBeLessThan(44100 / 2);
  });
});
