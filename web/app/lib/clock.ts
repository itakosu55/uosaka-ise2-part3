export interface ClockSample {
  readonly id: number;
  readonly t0: number;
  readonly t1: number;
  readonly serverMs: number;
  readonly rttMs: number;
  readonly offsetMs: number;
}

export interface StartPlanParams {
  readonly startAtServerMs: number;
  readonly stopAtServerMs: number;
  readonly periodMs: number;
  readonly serverNowMs: number;
  readonly leadTimeMs?: number;
  /** true なら、次の周期の先頭を待たずに途中から鳴らす。周期の長い音で、長く無音にしないため */
  readonly joinMidPeriod?: boolean;
}

export interface StartPlan {
  readonly effectiveStartServerMs: number;
  readonly delayMs: number;
  readonly remainingDurationMs: number;
  readonly skippedPeriods: number;
  /** 鳴らし始める、周期の中の位置 */
  readonly offsetMs: number;
}

export interface OutputTimestampLike {
  readonly contextTime?: number;
  readonly performanceTime?: number;
}

export interface AudioClockPair {
  readonly contextTimeSec: number;
  readonly performanceTimeMs: number;
  readonly usedOutputTimestamp: boolean;
}

export interface PeriodDriftParams {
  readonly outputTimestamp: OutputTimestampLike | null | undefined;
  readonly currentTimeSec: number;
  readonly nowPerfMs: number;
  readonly offsetMs: number;
  readonly scheduledStartAudioSec: number;
  readonly originStartServerMs: number;
  readonly periodMs: number;
}

export interface PeriodDriftResult {
  readonly expectedPosMs: number;
  readonly actualPosMs: number;
  readonly driftMs: number;
  readonly serverTimeMs: number;
}

export interface DriftGuardState {
  readonly consecutiveOverThreshold: number;
  readonly lastReschedulePerfMs: number | null;
}

export interface DriftGuardOptions {
  readonly thresholdMs?: number;
  readonly consecutiveLimit?: number;
  readonly cooldownMs?: number;
}

export interface DriftGuardDecision {
  readonly shouldReschedule: boolean;
  readonly nextState: DriftGuardState;
}

export const DEFAULT_MAX_SAMPLE_AGE_MS = 120_000;
export const DEFAULT_LEAD_TIME_MS = 120;
export const DRIFT_RESCHEDULE_THRESHOLD_MS = 50;
export const DRIFT_CONSECUTIVE_LIMIT = 3;
export const DRIFT_RESCHEDULE_COOLDOWN_MS = 3_000;

export function createDriftGuardState(): DriftGuardState {
  return {
    consecutiveOverThreshold: 0,
    lastReschedulePerfMs: null,
  };
}

/**
 * Safari の "interrupted" を含む running 以外の状態はすべて非稼働として扱う。
 */
export function isAudioContextRunning(state: string | null | undefined): boolean {
  return state === "running";
}

/**
 * 周期のズレの絶対値が thresholdMs を超える状態が consecutiveLimit 回連続したら再予約を指示する。
 * cooldownMs 以内の連続再予約は抑制し、thresholdMs 以下では絶対に再予約しない。
 */
export function evaluateDriftGuard(
  state: DriftGuardState,
  driftMs: number,
  nowPerfMs: number,
  options?: DriftGuardOptions,
): DriftGuardDecision {
  const thresholdMs = options?.thresholdMs ?? DRIFT_RESCHEDULE_THRESHOLD_MS;
  const consecutiveLimit = options?.consecutiveLimit ?? DRIFT_CONSECUTIVE_LIMIT;
  const cooldownMs = options?.cooldownMs ?? DRIFT_RESCHEDULE_COOLDOWN_MS;

  if (!Number.isFinite(driftMs) || Math.abs(driftMs) <= thresholdMs) {
    return {
      shouldReschedule: false,
      nextState: {
        consecutiveOverThreshold: 0,
        lastReschedulePerfMs: state.lastReschedulePerfMs,
      },
    };
  }

  if (
    state.lastReschedulePerfMs !== null &&
    nowPerfMs - state.lastReschedulePerfMs < cooldownMs
  ) {
    return {
      shouldReschedule: false,
      nextState: {
        consecutiveOverThreshold: 0,
        lastReschedulePerfMs: state.lastReschedulePerfMs,
      },
    };
  }

  const nextCount = state.consecutiveOverThreshold + 1;
  if (nextCount >= consecutiveLimit) {
    return {
      shouldReschedule: true,
      nextState: {
        consecutiveOverThreshold: 0,
        lastReschedulePerfMs: nowPerfMs,
      },
    };
  }

  return {
    shouldReschedule: false,
    nextState: {
      consecutiveOverThreshold: nextCount,
      lastReschedulePerfMs: state.lastReschedulePerfMs,
    },
  };
}

export function makeClockSample(
  id: number,
  t0: number,
  t1: number,
  serverMs: number,
): ClockSample | null {
  if (
    !Number.isFinite(id) ||
    !Number.isFinite(t0) ||
    !Number.isFinite(t1) ||
    !Number.isFinite(serverMs) ||
    t1 < t0
  ) {
    return null;
  }
  const rttMs = t1 - t0;
  const offsetMs = serverMs - (t0 + t1) / 2;
  return { id, t0, t1, serverMs, rttMs, offsetMs };
}

/**
 * maxAgeMs より古い標本を除外し、往復時間 (RTT) が最小の標本を返す。
 * 同じ RTT なら新しい標本を優先する。
 */
export function selectBestClockSample(
  samples: readonly ClockSample[],
  nowPerfMs: number,
  maxAgeMs: number = DEFAULT_MAX_SAMPLE_AGE_MS,
): ClockSample | null {
  let best: ClockSample | null = null;
  for (const sample of samples) {
    const age = nowPerfMs - sample.t1;
    if (age > maxAgeMs || age < -1) {
      continue;
    }
    if (
      best === null ||
      sample.rttMs < best.rttMs ||
      (sample.rttMs === best.rttMs && sample.t1 > best.t1)
    ) {
      best = sample;
    }
  }
  return best;
}

export function estimateServerNowMs(perfNowMs: number, offsetMs: number): number {
  return perfNowMs + offsetMs;
}

/**
 * startAtServerMs を周期先頭とし、serverNowMs + leadTimeMs 以降で最初の周期先頭を求める。
 * joinMidPeriod なら、周期の途中でも serverNowMs + leadTimeMs から始める。
 * stopAtServerMs を超えてしまう場合は null を返す。
 */
export function computeNextStartPlan(params: StartPlanParams): StartPlan | null {
  const { startAtServerMs, stopAtServerMs, periodMs, serverNowMs } = params;
  const leadTimeMs = params.leadTimeMs ?? DEFAULT_LEAD_TIME_MS;

  if (
    !Number.isFinite(startAtServerMs) ||
    !Number.isFinite(stopAtServerMs) ||
    !Number.isFinite(periodMs) ||
    !Number.isFinite(serverNowMs) ||
    !Number.isFinite(leadTimeMs) ||
    periodMs <= 0 ||
    leadTimeMs < 0
  ) {
    return null;
  }

  const minStart = serverNowMs + leadTimeMs;
  const late = Math.max(0, minStart - startAtServerMs);
  const skippedPeriods = params.joinMidPeriod
    ? Math.floor(late / periodMs)
    : Math.ceil(late / periodMs);
  const offsetMs = params.joinMidPeriod ? late % periodMs : 0;
  const effectiveStartServerMs = startAtServerMs + skippedPeriods * periodMs + offsetMs;
  const remainingDurationMs = stopAtServerMs - effectiveStartServerMs;

  if (remainingDurationMs <= 0) {
    return null;
  }

  return {
    effectiveStartServerMs,
    delayMs: effectiveStartServerMs - serverNowMs,
    remainingDurationMs,
    skippedPeriods,
    offsetMs,
  };
}

/**
 * getOutputTimestamp() が有効ならその (contextTime, performanceTime) の組を返し、
 * 未対応・0 以下などの場合は (currentTimeSec, nowPerfMs) の組で代用する。
 */
export function resolveAudioClockPair(
  outputTimestamp: OutputTimestampLike | null | undefined,
  currentTimeSec: number,
  nowPerfMs: number,
): AudioClockPair {
  const ctxTime = outputTimestamp?.contextTime;
  const perfTime = outputTimestamp?.performanceTime;
  const useTimestamp =
    typeof ctxTime === "number" &&
    typeof perfTime === "number" &&
    Number.isFinite(ctxTime) &&
    Number.isFinite(perfTime) &&
    ctxTime > 0 &&
    perfTime > 0;

  if (useTimestamp) {
    return {
      contextTimeSec: ctxTime,
      performanceTimeMs: perfTime,
      usedOutputTimestamp: true,
    };
  }
  return {
    contextTimeSec: currentTimeSec,
    performanceTimeMs: nowPerfMs,
    usedOutputTimestamp: false,
  };
}

/**
 * performance 時刻を AudioContext 時刻へ変換する。
 * getOutputTimestamp() の値が使えない (未定義または 0 以下) 場合は currentTime と nowPerfMs で代用する。
 */
export function perfToAudioTime(
  targetPerfMs: number,
  outputTimestamp: OutputTimestampLike | null | undefined,
  currentTime: number,
  nowPerfMs: number,
): number {
  const pair = resolveAudioClockPair(outputTimestamp, currentTime, nowPerfMs);
  return pair.contextTimeSec + (targetPerfMs - pair.performanceTimeMs) / 1000;
}

/**
 * 予定位置と実際位置を同じ時点の (contextTime, performanceTime) 組で比較し、周期のズレを返す。
 */
export function computePeriodDrift(params: PeriodDriftParams): PeriodDriftResult | null {
  if (!Number.isFinite(params.periodMs) || params.periodMs <= 0) {
    return null;
  }
  const pair = resolveAudioClockPair(
    params.outputTimestamp,
    params.currentTimeSec,
    params.nowPerfMs,
  );
  const elapsedAudioMs = (pair.contextTimeSec - params.scheduledStartAudioSec) * 1000;
  if (!Number.isFinite(elapsedAudioMs) || elapsedAudioMs < 0) {
    return null;
  }
  const serverTimeMs = estimateServerNowMs(pair.performanceTimeMs, params.offsetMs);
  const actualPosMs = elapsedAudioMs % params.periodMs;
  const expectedPosMs = getPeriodPositionMs(
    serverTimeMs,
    params.originStartServerMs,
    params.periodMs,
  );
  const driftMs = computeCircularDriftMs(expectedPosMs, actualPosMs, params.periodMs);
  return { expectedPosMs, actualPosMs, driftMs, serverTimeMs };
}

/**
 * 停止時刻超過を含めて再生状態の表示ラベルを決める。
 */
export function getPlaybackStatusLabel(params: {
  readonly isWaitingStart: boolean;
  readonly countdownSec: number | null;
  readonly isPlayingAudio: boolean;
  readonly isPastStopTime: boolean;
  readonly serverPlaying: boolean;
}): string {
  if (params.isWaitingStart && params.countdownSec !== null) {
    return `開始待ち (${params.countdownSec.toFixed(1)}s)`;
  }
  if (params.isPlayingAudio) {
    return "再生中";
  }
  if (params.isPastStopTime) {
    return "停止中";
  }
  return params.serverPlaying ? "同期待ち" : "停止中";
}

/**
 * 周期内の予定位置 (ms) と実際位置 (ms) の最短符号付きズレ (ms) を返す。
 */
export function computeCircularDriftMs(
  expectedPosMs: number,
  actualPosMs: number,
  periodMs: number,
): number {
  let diff = (actualPosMs - expectedPosMs) % periodMs;
  if (diff > periodMs / 2) diff -= periodMs;
  if (diff < -periodMs / 2) diff += periodMs;
  return diff;
}

export function getPeriodPositionMs(
  timeMs: number,
  originMs: number,
  periodMs: number,
): number {
  return (((timeMs - originMs) % periodMs) + periodMs) % periodMs;
}
