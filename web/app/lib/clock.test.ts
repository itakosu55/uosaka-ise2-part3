import { describe, expect, it } from "vitest";
import {
  computeCircularDriftMs,
  computeNextStartPlan,
  computePeriodDrift,
  createDriftGuardState,
  evaluateDriftGuard,
  getPlaybackStatusLabel,
  isAudioContextRunning,
  makeClockSample,
  perfToAudioTime,
  resolveAudioClockPair,
  selectBestClockSample,
} from "./clock";

describe("clock sync", () => {
  it("往復時間 (RTT) が最小の標本を採用する", () => {
    const s1 = makeClockSample(1, 1000, 1080, 5040)!; // rtt 80, offset 4000
    const s2 = makeClockSample(2, 2000, 2010, 6008)!; // rtt 10, offset 4003
    const s3 = makeClockSample(3, 3000, 3040, 7025)!; // rtt 40, offset 4005

    expect(s1.rttMs).toBe(80);
    expect(s2.rttMs).toBe(10);
    expect(s2.offsetMs).toBe(4003);

    const best = selectBestClockSample([s1, s2, s3], 3100, 120_000);
    expect(best).toEqual(s2);
  });

  it("古すぎる標本は除外する", () => {
    const oldBest = makeClockSample(1, 1000, 1005, 5000)!; // rtt 5 (古すぎ)
    const fresh = makeClockSample(2, 130_000, 130_030, 134_015)!; // rtt 30

    const best = selectBestClockSample([oldBest, fresh], 131_000, 120_000);
    expect(best).toEqual(fresh);
  });

  it("逆転したタイムスタンプを拒否する", () => {
    expect(makeClockSample(1, 200, 100, 500)).toBeNull();
  });
});

describe("computeNextStartPlan", () => {
  const periodMs = 1500;

  it("未来の startAtServerMs はそのまま使う", () => {
    const plan = computeNextStartPlan({
      startAtServerMs: 10_000,
      stopAtServerMs: 40_000,
      periodMs,
      serverNowMs: 7_000,
      leadTimeMs: 120,
    });
    expect(plan).toEqual({
      effectiveStartServerMs: 10_000,
      delayMs: 3_000,
      remainingDurationMs: 30_000,
      skippedPeriods: 0,
      offsetMs: 0,
    });
  });

  it("過去の startAtServerMs は次の周期先頭へ進める", () => {
    const plan = computeNextStartPlan({
      startAtServerMs: 10_000,
      stopAtServerMs: 40_000,
      periodMs,
      serverNowMs: 12_200,
      leadTimeMs: 120,
    });
    // 10000 + 2 * 1500 = 13000 >= 12320
    expect(plan).toEqual({
      effectiveStartServerMs: 13_000,
      delayMs: 800,
      remainingDurationMs: 27_000,
      skippedPeriods: 2,
      offsetMs: 0,
    });
  });

  it("joinMidPeriod なら、次の周期を待たずに途中から始める", () => {
    const params = {
      startAtServerMs: 10_000,
      stopAtServerMs: 40_000,
      periodMs: 12_000,
      leadTimeMs: 120,
      joinMidPeriod: true,
    };
    expect(computeNextStartPlan({ ...params, serverNowMs: 11_300 })).toEqual({
      effectiveStartServerMs: 11_420,
      delayMs: 120,
      remainingDurationMs: 28_580,
      skippedPeriods: 0,
      offsetMs: 1_420,
    });
    expect(computeNextStartPlan({ ...params, serverNowMs: 23_000 })).toMatchObject({
      effectiveStartServerMs: 23_120,
      skippedPeriods: 1,
      offsetMs: 1_120,
    });
    // 始まる前なら、先頭から
    expect(computeNextStartPlan({ ...params, serverNowMs: 7_000 })).toMatchObject({
      effectiveStartServerMs: 10_000,
      offsetMs: 0,
    });
  });

  it("ちょうど境界の場合は leadTimeMs を考慮して次の周期にする", () => {
    const plan = computeNextStartPlan({
      startAtServerMs: 10_000,
      stopAtServerMs: 40_000,
      periodMs,
      serverNowMs: 10_000,
      leadTimeMs: 120,
    });
    expect(plan?.effectiveStartServerMs).toBe(11_500);
    expect(plan?.skippedPeriods).toBe(1);

    // leadTimeMs=0 なら境界そのまま
    const exactPlan = computeNextStartPlan({
      startAtServerMs: 10_000,
      stopAtServerMs: 40_000,
      periodMs,
      serverNowMs: 10_000,
      leadTimeMs: 0,
    });
    expect(exactPlan?.effectiveStartServerMs).toBe(10_000);
    expect(exactPlan?.skippedPeriods).toBe(0);
  });

  it("余裕時間が足りない場合はさらに次の周期にする", () => {
    const plan = computeNextStartPlan({
      startAtServerMs: 10_000,
      stopAtServerMs: 40_000,
      periodMs,
      serverNowMs: 11_450, // 11500 まで残り 50ms < leadTime 120ms
      leadTimeMs: 120,
    });
    expect(plan?.effectiveStartServerMs).toBe(13_000);
    expect(plan?.skippedPeriods).toBe(2);
  });

  it("次の周期先頭が stopAtServerMs 以降なら null を返す", () => {
    const plan = computeNextStartPlan({
      startAtServerMs: 10_000,
      stopAtServerMs: 12_500,
      periodMs,
      serverNowMs: 11_450,
      leadTimeMs: 120,
    });
    expect(plan).toBeNull();
  });
});

describe("perfToAudioTime", () => {
  it("有効な getOutputTimestamp がある場合はそちらを優先する", () => {
    const t = perfToAudioTime(
      5500,
      { contextTime: 10.5, performanceTime: 5000 },
      99,
      9999,
    );
    expect(t).toBeCloseTo(11.0, 6);
  });

  it("getOutputTimestamp が 0 または未対応の場合は currentTime と nowPerfMs で代用する", () => {
    const tZero = perfToAudioTime(
      5500,
      { contextTime: 0, performanceTime: 0 },
      2.0,
      5000,
    );
    expect(tZero).toBeCloseTo(2.5, 6);

    const tNull = perfToAudioTime(5500, null, 2.0, 5000);
    expect(tNull).toBeCloseTo(2.5, 6);
  });
});

describe("computeCircularDriftMs", () => {
  it("周期境界をまたいでも最短の符号付きズレを返す", () => {
    expect(computeCircularDriftMs(1490, 10, 1500)).toBe(20);
    expect(computeCircularDriftMs(10, 1490, 1500)).toBe(-20);
  });
});

describe("isAudioContextRunning", () => {
  it("running のみ true とし、suspended / interrupted / closed は false にする", () => {
    expect(isAudioContextRunning("running")).toBe(true);
    expect(isAudioContextRunning("suspended")).toBe(false);
    expect(isAudioContextRunning("interrupted")).toBe(false);
    expect(isAudioContextRunning("closed")).toBe(false);
    expect(isAudioContextRunning(undefined)).toBe(false);
  });
});

describe("resolveAudioClockPair / computePeriodDrift", () => {
  it("getOutputTimestamp が有効な場合は同じ timestamp の組で予定位置と実際位置を比べる", () => {
    // nowPerfMs は timestamp.performanceTime より 6ms 進んでいる想定 (出力レイテンシ)
    const pair = resolveAudioClockPair(
      { contextTime: 11.502, performanceTime: 5000 },
      11.508,
      5006,
    );
    expect(pair).toEqual({
      contextTimeSec: 11.502,
      performanceTimeMs: 5000,
      usedOutputTimestamp: true,
    });

    const drift = computePeriodDrift({
      outputTimestamp: { contextTime: 11.502, performanceTime: 5000 },
      currentTimeSec: 11.508,
      nowPerfMs: 5006,
      offsetMs: 1000, // serverTimeAtTs = 6000
      scheduledStartAudioSec: 10.0, // actual = 1502ms -> 2ms
      originStartServerMs: 4500, // expected = (6000 - 4500) % 1500 = 0ms
      periodMs: 1500,
    });
    expect(drift).not.toBeNull();
    expect(drift!.expectedPosMs).toBeCloseTo(0, 6);
    expect(drift!.actualPosMs).toBeCloseTo(2, 6);
    expect(drift!.driftMs).toBeCloseTo(2, 6);
  });

  it("getOutputTimestamp が使えない場合は (currentTime, nowPerfMs) の組を使う", () => {
    const pair = resolveAudioClockPair({ contextTime: 0, performanceTime: 0 }, 12.25, 6250);
    expect(pair).toEqual({
      contextTimeSec: 12.25,
      performanceTimeMs: 6250,
      usedOutputTimestamp: false,
    });

    const drift = computePeriodDrift({
      outputTimestamp: null,
      currentTimeSec: 11.5,
      nowPerfMs: 5002,
      offsetMs: 1000, // serverTime = 6002
      scheduledStartAudioSec: 10.0, // actual = 1500ms -> 0ms
      originStartServerMs: 4500, // expected = 1502 % 1500 = 2ms
      periodMs: 1500,
    });
    expect(drift).not.toBeNull();
    expect(drift!.driftMs).toBeCloseTo(-2, 6);
  });
});

describe("evaluateDriftGuard", () => {
  it("50ms 以下のズレでは再予約せず連続カウントをリセットする", () => {
    let state = createDriftGuardState();
    let res = evaluateDriftGuard(state, 50, 1000);
    expect(res.shouldReschedule).toBe(false);
    expect(res.nextState.consecutiveOverThreshold).toBe(0);

    res = evaluateDriftGuard(res.nextState, -60, 1200);
    expect(res.shouldReschedule).toBe(false);
    expect(res.nextState.consecutiveOverThreshold).toBe(1);

    res = evaluateDriftGuard(res.nextState, 49.9, 1400);
    expect(res.shouldReschedule).toBe(false);
    expect(res.nextState.consecutiveOverThreshold).toBe(0);
  });

  it("50ms 超が 3 回連続で再予約を指示し、その後 3 秒間は再予約しない", () => {
    let state = createDriftGuardState();

    let res = evaluateDriftGuard(state, -700, 1000);
    expect(res.shouldReschedule).toBe(false);
    state = res.nextState;

    res = evaluateDriftGuard(state, -700, 1200);
    expect(res.shouldReschedule).toBe(false);
    state = res.nextState;

    res = evaluateDriftGuard(state, -700, 1400);
    expect(res.shouldReschedule).toBe(true);
    state = res.nextState;

    // クールダウン中 (3000ms 未満) は何度超過しても再予約しない
    for (const t of [1600, 1800, 2000, 4399]) {
      res = evaluateDriftGuard(state, -700, t);
      expect(res.shouldReschedule).toBe(false);
      state = res.nextState;
    }

    // クールダウン経過後は新たに 3 回連続で再予約する
    res = evaluateDriftGuard(state, -700, 4400);
    expect(res.shouldReschedule).toBe(false);
    res = evaluateDriftGuard(res.nextState, -700, 4600);
    expect(res.shouldReschedule).toBe(false);
    res = evaluateDriftGuard(res.nextState, -700, 4800);
    expect(res.shouldReschedule).toBe(true);
  });
});

describe("getPlaybackStatusLabel", () => {
  it("停止時刻を過ぎていればサーバー状態が playing でも停止中を返す", () => {
    expect(
      getPlaybackStatusLabel({
        isWaitingStart: false,
        countdownSec: null,
        isPlayingAudio: false,
        isPastStopTime: true,
        serverPlaying: true,
      }),
    ).toBe("停止中");

    expect(
      getPlaybackStatusLabel({
        isWaitingStart: false,
        countdownSec: null,
        isPlayingAudio: false,
        isPastStopTime: false,
        serverPlaying: true,
      }),
    ).toBe("同期待ち");
  });
});
