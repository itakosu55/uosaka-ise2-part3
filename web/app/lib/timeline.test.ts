import { describe, expect, it } from "vitest";
import { TimelineWatch } from "./timeline";

const RATE = 48000;
const FRAMES = 4096;

/** seconds 秒の録音。lostMs を途中で失い、知らせは delay(i) ms 遅れて届く */
function count(
  { lostMs = 0, ppm = 0, delay = (i: number) => (i * 7) % 5 }: {
    lostMs?: number;
    ppm?: number;
    delay?: (i: number) => number;
  } = {},
  seconds = 120,
): number {
  const watch = new TimelineWatch(RATE);
  const chunks = Math.floor((seconds * RATE) / FRAMES);
  for (let i = 0; i < chunks; i++) {
    const recorded = (((i + 1) * FRAMES) / RATE) * 1000 * (1 + ppm * 1e-6);
    watch.add(FRAMES, 5000 + recorded + (i > chunks / 2 ? lostMs : 0) + delay(i));
  }
  return watch.jumps;
}

describe("TimelineWatch", () => {
  it("欠けがなければ、時計のズレや知らせの遅れを数えない", () => {
    expect(count()).toBe(0);
    expect(count({ ppm: 200 })).toBe(0);
    expect(count({ ppm: -200 })).toBe(0);
    // 画面の処理が 3 秒止まり、その間の知らせがまとめて届いた
    expect(count({ delay: (i) => (i >= 400 && i < 435 ? (435 - i) * 85 : 0) })).toBe(0);
  });

  it("10 ms の欠けや、余分な音を 1 回と数える", () => {
    expect(count({ lostMs: 10 })).toBe(1);
    expect(count({ lostMs: 200 })).toBe(1);
    expect(count({ lostMs: -20 })).toBe(1);
  });
});
