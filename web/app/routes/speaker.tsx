import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_LEAD_TIME_MS,
  DEFAULT_MAX_SAMPLE_AGE_MS,
  computeNextStartPlan,
  computePeriodDrift,
  createDriftGuardState,
  estimateServerNowMs,
  evaluateDriftGuard,
  getPlaybackStatusLabel,
  isAudioContextRunning,
  makeClockSample,
  perfToAudioTime,
  selectBestClockSample,
  type ClockSample,
  type DriftGuardState,
} from "~/lib/clock";
import { buildLoop } from "~/lib/sounds";
import {
  ALLOWED_DURATIONS_SEC,
  DEFAULT_DURATION_SEC,
  findDuplicateSpeakerIds,
  parseServerMessage,
  type ClientMessage,
  type PlaybackState,
  type SpeakerInfo,
} from "~/lib/protocol";
import {
  SIGNALS,
  SPEAKER_IDS,
  getChirpDirectionLabel,
  getSpeakerSignal,
  type Channel,
  type SpeakerId,
} from "~/lib/signals";
import type { Route } from "./+types/speaker";

interface WindowWithWebkitAudio extends Window {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

type ConnectionStatus = "idle" | "connecting" | "connected" | "reconnecting" | "error";
type WakeLockStatus = "idle" | "active" | "unavailable" | "failed";

interface StatusSnapshot {
  readonly rttMs: number | null;
  readonly sampleCount: number;
  readonly sampleRate: number | null;
  readonly isPlayingAudio: boolean;
  readonly isWaitingStart: boolean;
  readonly isPastStopTime: boolean;
  readonly isSilentHere: boolean;
  readonly countdownSec: number | null;
  readonly expectedPosMs: number | null;
  readonly actualPosMs: number | null;
  readonly driftMs: number | null;
}

const INITIAL_STATUS: StatusSnapshot = {
  rttMs: null,
  sampleCount: 0,
  sampleRate: null,
  isPlayingAudio: false,
  isWaitingStart: false,
  isPastStopTime: false,
  isSilentHere: false,
  countdownSec: null,
  expectedPosMs: null,
  actualPosMs: null,
  driftMs: null,
};

const INITIAL_PING_COUNT = 12;
const INITIAL_PING_INTERVAL_MS = 80;
const PERIODIC_SYNC_INTERVAL_MS = 30_000;
const PERIODIC_PING_COUNT = 5;
const PERIODIC_PING_INTERVAL_MS = 100;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 15_000;

export function meta({}: Route.MetaArgs) {
  return [
    { title: "スピーカー | 音響位置計測" },
    { name: "description", content: "同期チャープ再生用スピーカー端末画面" },
  ];
}

export function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  return {
    initialToken: url.searchParams.get("token") ?? "",
  };
}

const KEEP_AWAKE_LEVEL = 1e-4;

function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const w = window as WindowWithWebkitAudio;
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

interface Loop {
  readonly key: string;
  readonly buffer: AudioBuffer;
  readonly periodMs: number;
  /** 鳴らし直すとき、次の周期を待たずに途中から始める。測位用の音は、途中からでは時刻を測れない */
  readonly joinMidPeriod: boolean;
}

type SoundSelection = Pick<PlaybackState, "sound" | "sweepSpeakerId">;

function getLoopKey({ sound = "chirp", sweepSpeakerId = null }: SoundSelection): string {
  return `${sound}:${sweepSpeakerId ?? ""}`;
}

/** 選ばれた音を、この端末が鳴らす形にする。この端末が鳴らさない音なら null */
function createLoop(
  ctx: AudioContext,
  selection: SoundSelection,
  speakerId: SpeakerId,
  channel: Channel,
): Loop | null {
  const { sound = "chirp", sweepSpeakerId = null } = selection;
  const data = buildLoop(sound, sweepSpeakerId, speakerId, channel, ctx.sampleRate);
  if (!data) return null;
  const buffer = ctx.createBuffer(2, data.left.length, ctx.sampleRate);
  buffer.copyToChannel(new Float32Array(data.left), 0);
  buffer.copyToChannel(new Float32Array(data.right), 1);
  return {
    key: getLoopKey(selection),
    buffer,
    periodMs: data.periodSec * 1000,
    joinMidPeriod: sound === "sweep",
  };
}

/**
 * 無音が 30 秒続くと、Chrome は実際の音声出力を止める。次に鳴らす最初の音は、出力の再開を待つ分だけ
 * 遅れる (実験では 60〜120 ms)。聞こえない大きさの一定の値を出し続けて、止まらないようにする。
 */
function keepOutputAwake(ctx: AudioContext): void {
  const source = ctx.createConstantSource();
  source.offset.value = KEEP_AWAKE_LEVEL;
  source.connect(ctx.destination);
  source.start();
}

function readOutputTimestamp(ctx: AudioContext): { contextTime?: number; performanceTime?: number } | null {
  if (typeof ctx.getOutputTimestamp !== "function") {
    return null;
  }
  try {
    return ctx.getOutputTimestamp();
  } catch {
    return null;
  }
}

export default function SpeakerPage({ loaderData }: Route.ComponentProps) {
  const [token, setToken] = useState(loaderData.initialToken);
  const [speakerId, setSpeakerId] = useState<SpeakerId>(1);
  const [channel, setChannel] = useState<Channel>("left");
  const [volumePercent, setVolumePercent] = useState(100);
  const [durationSec, setDurationSec] = useState<number>(DEFAULT_DURATION_SEC);

  const [joined, setJoined] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("idle");
  const [wakeLockStatus, setWakeLockStatus] = useState<WakeLockStatus>("idle");
  const [audioInterrupted, setAudioInterrupted] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [speakers, setSpeakers] = useState<readonly SpeakerInfo[]>([]);
  const [playback, setPlayback] = useState<PlaybackState | null>(null);
  const [myClientId, setMyClientId] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusSnapshot>(INITIAL_STATUS);

  const mountedRef = useRef(false);
  const sessionActiveRef = useRef(false);
  const sessionGenRef = useRef(0);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const ctxStateChangeListenerRef = useRef<(() => void) | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const periodBufferRef = useRef<AudioBuffer | null>(null);
  const loopRef = useRef<Loop | null>(null);
  const loopSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const testSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const driftGuardRef = useRef<DriftGuardState>(createDriftGuardState());

  const activeRunIdRef = useRef<string | null>(null);
  const scheduledStartServerMsRef = useRef<number | null>(null);
  const scheduledStartAudioSecRef = useRef<number | null>(null);
  const scheduledStopServerMsRef = useRef<number | null>(null);
  const originStartServerMsRef = useRef<number | null>(null);
  const latestPlaybackRef = useRef<PlaybackState | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const periodicSyncTimerRef = useRef<number | null>(null);
  const statusTimerRef = useRef<number | null>(null);
  const resumeRescheduleTimerRef = useRef<number | null>(null);
  const pingTimersRef = useRef<Set<number>>(new Set());

  const nextPingIdRef = useRef(1);
  const clockSamplesRef = useRef<ClockSample[]>([]);
  const bestSampleRef = useRef<ClockSample | null>(null);
  const initialSyncDoneRef = useRef(false);
  const initialSyncExpectedPongsRef = useRef(0);

  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const wakeLockListenerRef = useRef<(() => void) | null>(null);

  const joinConfigRef = useRef<{ token: string; speakerId: SpeakerId; channel: Channel }>({
    token: loaderData.initialToken,
    speakerId: 1,
    channel: "left",
  });

  const duplicateIds = useMemo(() => findDuplicateSpeakerIds(speakers), [speakers]);

  const stopLoopSource = useCallback(() => {
    const src = loopSourceRef.current;
    if (src) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // 未開始またはすでに停止済み
      }
      try {
        src.disconnect();
      } catch {
        // 無視
      }
      loopSourceRef.current = null;
    }
    activeRunIdRef.current = null;
    scheduledStartServerMsRef.current = null;
    scheduledStartAudioSecRef.current = null;
    scheduledStopServerMsRef.current = null;
    originStartServerMsRef.current = null;
    driftGuardRef.current = {
      consecutiveOverThreshold: 0,
      lastReschedulePerfMs: driftGuardRef.current.lastReschedulePerfMs,
    };
  }, []);

  const stopTestSource = useCallback(() => {
    const src = testSourceRef.current;
    if (src) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // 無視
      }
      try {
        src.disconnect();
      } catch {
        // 無視
      }
      testSourceRef.current = null;
    }
  }, []);

  const clearPingTimers = useCallback(() => {
    for (const timerId of pingTimersRef.current) {
      window.clearTimeout(timerId);
    }
    pingTimersRef.current.clear();
  }, []);

  const releaseWakeLock = useCallback(async () => {
    if (wakeLockListenerRef.current && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", wakeLockListenerRef.current);
      wakeLockListenerRef.current = null;
    }
    const lock = wakeLockRef.current;
    wakeLockRef.current = null;
    if (lock) {
      try {
        await lock.release();
      } catch {
        // すでに解放済み
      }
    }
  }, []);

  const applyPlaybackState = useCallback(
    (nextState: PlaybackState | null, options?: { readonly forceReschedule?: boolean }) => {
      latestPlaybackRef.current = nextState;

      if (
        !nextState ||
        !nextState.playing ||
        !nextState.runId ||
        nextState.startAtServerMs === null ||
        nextState.stopAtServerMs === null
      ) {
        stopLoopSource();
        return;
      }

      // 同じ開始操作の再通知では鳴らし直さない (復帰や大幅ズレ補正時は強制再予約)
      if (
        !options?.forceReschedule &&
        activeRunIdRef.current === nextState.runId &&
        loopSourceRef.current !== null
      ) {
        return;
      }

      const ctx = audioCtxRef.current;
      const gainNode = gainNodeRef.current;
      if (!ctx || !gainNode || !periodBufferRef.current) {
        return;
      }

      if (loopRef.current?.key !== getLoopKey(nextState)) {
        const { speakerId: ownId, channel: ownChannel } = joinConfigRef.current;
        loopRef.current = createLoop(ctx, nextState, ownId, ownChannel);
      }
      const loop = loopRef.current;
      if (!loop) {
        // 無音の録音中や、ほかの端末だけが鳴らす試験音のとき
        stopLoopSource();
        return;
      }

      // running でない間 (suspended / interrupted 等) は止まった currentTime を基準に予約しない
      if (!isAudioContextRunning(ctx.state)) {
        return;
      }

      const nowPerf = performance.now();
      const best = selectBestClockSample(
        clockSamplesRef.current,
        nowPerf,
        DEFAULT_MAX_SAMPLE_AGE_MS,
      );
      bestSampleRef.current = best;
      if (!best) {
        // 時計合わせが完了するまで予約を保留する
        return;
      }

      stopLoopSource();

      const serverNowMs = estimateServerNowMs(nowPerf, best.offsetMs);
      let leadTimeMs = DEFAULT_LEAD_TIME_MS;
      let startWhen = -1;
      let stopWhen = -1;
      let effectiveStartServerMs = 0;
      let offsetSec = 0;

      // AudioContext 時刻へ変換した結果が過去にならないよう必要に応じて次の周期へ送る
      for (let attempt = 0; attempt < 3; attempt++) {
        const plan = computeNextStartPlan({
          startAtServerMs: nextState.startAtServerMs,
          stopAtServerMs: nextState.stopAtServerMs,
          periodMs: loop.periodMs,
          serverNowMs,
          leadTimeMs,
          joinMidPeriod: loop.joinMidPeriod,
        });
        if (!plan) {
          return;
        }

        const startPerfMs = plan.effectiveStartServerMs - best.offsetMs;
        const stopPerfMs = nextState.stopAtServerMs - best.offsetMs;
        const ts = readOutputTimestamp(ctx);
        const convNowPerf = performance.now();
        const candidateStart = perfToAudioTime(startPerfMs, ts, ctx.currentTime, convNowPerf);
        const candidateStop = perfToAudioTime(stopPerfMs, ts, ctx.currentTime, convNowPerf);

        if (candidateStart >= ctx.currentTime + 0.02 && candidateStop > candidateStart) {
          startWhen = candidateStart;
          stopWhen = candidateStop;
          effectiveStartServerMs = plan.effectiveStartServerMs;
          offsetSec = plan.offsetMs / 1000;
          break;
        }
        leadTimeMs += loop.joinMidPeriod ? DEFAULT_LEAD_TIME_MS : loop.periodMs;
      }

      if (startWhen < 0 || stopWhen <= startWhen) {
        return;
      }

      const source = ctx.createBufferSource();
      source.buffer = loop.buffer;
      source.loop = true;
      source.connect(gainNode);

      activeRunIdRef.current = nextState.runId;
      scheduledStartServerMsRef.current = effectiveStartServerMs;
      // 途中から始めるときも、周期の先頭にあたる時刻を持つ
      scheduledStartAudioSecRef.current = startWhen - offsetSec;
      scheduledStopServerMsRef.current = nextState.stopAtServerMs;
      originStartServerMsRef.current = nextState.startAtServerMs;
      loopSourceRef.current = source;

      if (options?.forceReschedule) {
        driftGuardRef.current = {
          consecutiveOverThreshold: 0,
          lastReschedulePerfMs: performance.now(),
        };
      }

      source.onended = () => {
        if (loopSourceRef.current === source) {
          loopSourceRef.current = null;
          activeRunIdRef.current = null;
          scheduledStartServerMsRef.current = null;
          scheduledStartAudioSecRef.current = null;
          scheduledStopServerMsRef.current = null;
          originStartServerMsRef.current = null;
        }
        try {
          source.disconnect();
        } catch {
          // 無視
        }
      };

      try {
        source.start(startWhen, offsetSec);
        source.stop(stopWhen);
      } catch {
        stopLoopSource();
      }
    },
    [stopLoopSource],
  );

  const sendClientMessage = useCallback((msg: ClientMessage): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }, []);

  const runPingBurst = useCallback(
    (count: number, intervalMs: number, expectedGen: number) => {
      for (let i = 0; i < count; i++) {
        const timerId = window.setTimeout(() => {
          pingTimersRef.current.delete(timerId);
          if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) {
            return;
          }
          const id = nextPingIdRef.current++;
          sendClientMessage({ type: "ping", id, t0: performance.now() });
        }, i * intervalMs);
        pingTimersRef.current.add(timerId);
      }
    },
    [sendClientMessage],
  );

  const teardown = useCallback(() => {
    sessionActiveRef.current = false;
    sessionGenRef.current += 1;

    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (periodicSyncTimerRef.current !== null) {
      window.clearInterval(periodicSyncTimerRef.current);
      periodicSyncTimerRef.current = null;
    }
    if (statusTimerRef.current !== null) {
      window.clearInterval(statusTimerRef.current);
      statusTimerRef.current = null;
    }
    if (resumeRescheduleTimerRef.current !== null) {
      window.clearTimeout(resumeRescheduleTimerRef.current);
      resumeRescheduleTimerRef.current = null;
    }
    clearPingTimers();

    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close(1000, "leave");
      } catch {
        // 無視
      }
    }

    stopLoopSource();
    stopTestSource();
    latestPlaybackRef.current = null;
    periodBufferRef.current = null;
    loopRef.current = null;

    const gain = gainNodeRef.current;
    gainNodeRef.current = null;
    if (gain) {
      try {
        gain.disconnect();
      } catch {
        // 無視
      }
    }

    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) {
      if (ctxStateChangeListenerRef.current) {
        ctx.removeEventListener("statechange", ctxStateChangeListenerRef.current);
        ctxStateChangeListenerRef.current = null;
      }
      void ctx.close().catch(() => {
        // 無視
      });
    }

    driftGuardRef.current = createDriftGuardState();
    clockSamplesRef.current = [];
    bestSampleRef.current = null;
    initialSyncDoneRef.current = false;
    initialSyncExpectedPongsRef.current = 0;

    void releaseWakeLock();

    if (mountedRef.current) {
      setJoined(false);
      setConnectionStatus("idle");
      setWakeLockStatus("idle");
      setAudioInterrupted(false);
      setSpeakers([]);
      setPlayback(null);
      setMyClientId(null);
      setStatus(INITIAL_STATUS);
    }
  }, [clearPingTimers, releaseWakeLock, stopLoopSource, stopTestSource]);

  const acquireWakeLock = useCallback(async (expectedGen: number) => {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) {
      if (mountedRef.current && sessionGenRef.current === expectedGen) {
        setWakeLockStatus("unavailable");
      }
      return;
    }

    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) {
        await sentinel.release().catch(() => undefined);
        return;
      }
      wakeLockRef.current = sentinel;
      setWakeLockStatus("active");
      sentinel.addEventListener("release", () => {
        if (wakeLockRef.current === sentinel) {
          wakeLockRef.current = null;
          if (mountedRef.current && sessionActiveRef.current && sessionGenRef.current === expectedGen) {
            setWakeLockStatus("failed");
          }
        }
      });
    } catch {
      if (mountedRef.current && sessionGenRef.current === expectedGen) {
        setWakeLockStatus("failed");
      }
    }
  }, []);

  const connectWebSocket = useCallback(
    (expectedGen: number) => {
      if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) {
        return;
      }

      const { token: activeToken, speakerId: activeSpeakerId, channel: activeChannel } =
        joinConfigRef.current;

      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(activeToken)}`;

      setConnectionStatus(reconnectAttemptRef.current === 0 ? "connecting" : "reconnecting");

      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        setConnectionStatus("error");
        setErrorMessage("WebSocket 接続の作成に失敗しました。");
        return;
      }

      wsRef.current = ws;

      ws.onopen = () => {
        if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) {
          ws.close(1000, "stale");
          return;
        }
        reconnectAttemptRef.current = 0;
        setConnectionStatus("connected");
        setErrorMessage(null);

        // 接続ごとに時計合わせをやり直す
        clockSamplesRef.current = [];
        bestSampleRef.current = null;
        initialSyncDoneRef.current = false;
        initialSyncExpectedPongsRef.current = INITIAL_PING_COUNT;

        sendClientMessage({
          type: "join",
          speakerId: activeSpeakerId,
          channel: activeChannel,
        });

        clearPingTimers();
        runPingBurst(INITIAL_PING_COUNT, INITIAL_PING_INTERVAL_MS, expectedGen);

        if (periodicSyncTimerRef.current !== null) {
          window.clearInterval(periodicSyncTimerRef.current);
        }
        periodicSyncTimerRef.current = window.setInterval(() => {
          if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) return;
          runPingBurst(PERIODIC_PING_COUNT, PERIODIC_PING_INTERVAL_MS, expectedGen);
        }, PERIODIC_SYNC_INTERVAL_MS);
      };

      ws.onmessage = (event) => {
        if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) return;
        if (typeof event.data !== "string") return;

        const msg = parseServerMessage(event.data);
        if (!msg) return;

        switch (msg.type) {
          case "welcome": {
            setMyClientId(msg.clientId);
            setSpeakers(msg.speakers);
            setPlayback(msg.playback);
            latestPlaybackRef.current = msg.playback;
            if (!msg.playback.playing) {
              stopLoopSource();
            } else if (initialSyncDoneRef.current) {
              applyPlaybackState(msg.playback);
            }
            return;
          }
          case "state": {
            setSpeakers(msg.speakers);
            setPlayback(msg.playback);
            latestPlaybackRef.current = msg.playback;
            if (!msg.playback.playing) {
              stopLoopSource();
            } else if (initialSyncDoneRef.current && bestSampleRef.current) {
              applyPlaybackState(msg.playback);
            }
            return;
          }
          case "pong": {
            const t1 = performance.now();
            const sample = makeClockSample(msg.id, msg.t0, t1, msg.serverMs);
            if (!sample) return;

            const pruned = clockSamplesRef.current.filter(
              (s) => t1 - s.t1 <= DEFAULT_MAX_SAMPLE_AGE_MS,
            );
            pruned.push(sample);
            if (pruned.length > 40) {
              pruned.splice(0, pruned.length - 40);
            }
            clockSamplesRef.current = pruned;
            bestSampleRef.current = selectBestClockSample(
              pruned,
              t1,
              DEFAULT_MAX_SAMPLE_AGE_MS,
            );

            if (!initialSyncDoneRef.current && pruned.length >= initialSyncExpectedPongsRef.current) {
              initialSyncDoneRef.current = true;
              if (latestPlaybackRef.current?.playing) {
                applyPlaybackState(latestPlaybackRef.current);
              }
            }
            return;
          }
          case "error": {
            setErrorMessage(msg.message);
            return;
          }
        }
      };

      ws.onerror = () => {
        if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) return;
        setConnectionStatus("error");
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (periodicSyncTimerRef.current !== null) {
          window.clearInterval(periodicSyncTimerRef.current);
          periodicSyncTimerRef.current = null;
        }
        clearPingTimers();

        if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) {
          return;
        }

        const attempt = reconnectAttemptRef.current++;
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);
        setConnectionStatus("reconnecting");
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          connectWebSocket(expectedGen);
        }, delay);
      };
    },
    [applyPlaybackState, clearPingTimers, runPingBurst, sendClientMessage, stopLoopSource],
  );

  // 音量変更は GainNode に即時反映する
  useEffect(() => {
    const gain = gainNodeRef.current;
    if (gain) {
      gain.gain.value = Math.max(0, Math.min(1, volumePercent / 100));
    }
  }, [volumePercent]);

  // StrictMode の二重実行に耐えるマウント管理とアンマウント時の後片付け
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      teardown();
    };
  }, [teardown]);

  const handleJoin = useCallback(async () => {
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      setErrorMessage("トークンを入力してください。");
      return;
    }

    const AudioCtx = getAudioContextConstructor();
    if (!AudioCtx) {
      setErrorMessage("このブラウザは Web Audio API に対応していません。");
      return;
    }

    teardown();
    sessionActiveRef.current = true;
    const expectedGen = sessionGenRef.current;
    setErrorMessage(null);
    setJoined(true);
    joinConfigRef.current = { token: trimmedToken, speakerId, channel };

    // ユーザー操作後に AudioContext を生成し resume する
    let ctx: AudioContext;
    try {
      ctx = new AudioCtx();
    } catch {
      if (sessionGenRef.current === expectedGen) {
        teardown();
        setErrorMessage("音声コンテキストの起動に失敗しました。");
      }
      return;
    }

    try {
      await ctx.resume();
    } catch {
      void ctx.close().catch(() => undefined);
      if (sessionGenRef.current === expectedGen) {
        teardown();
        setErrorMessage("音声コンテキストの起動に失敗しました。");
      }
      return;
    }

    if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) {
      void ctx.close().catch(() => undefined);
      return;
    }

    try {
      const gainNode = ctx.createGain();
      gainNode.gain.value = Math.max(0, Math.min(1, volumePercent / 100));
      gainNode.connect(ctx.destination);
      keepOutputAwake(ctx);

      const chirpLoop = createLoop(ctx, {}, speakerId, channel);
      if (!chirpLoop) throw new Error("測位用の音を作れません");

      audioCtxRef.current = ctx;
      gainNodeRef.current = gainNode;
      periodBufferRef.current = chirpLoop.buffer;
      loopRef.current = chirpLoop;
    } catch {
      void ctx.close().catch(() => undefined);
      teardown();
      setErrorMessage("チャープ音声の生成に失敗しました。");
      return;
    }

    setAudioInterrupted(!isAudioContextRunning(ctx.state));

    // AudioContext の中断・復帰を監視し、running 復帰時に次の周期先頭から再予約する
    const handleStateChange = () => {
      if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) return;
      if (resumeRescheduleTimerRef.current !== null) {
        window.clearTimeout(resumeRescheduleTimerRef.current);
        resumeRescheduleTimerRef.current = null;
      }
      const running = isAudioContextRunning(ctx.state);
      if (mountedRef.current) {
        setAudioInterrupted(!running);
      }
      if (!running) {
        driftGuardRef.current = {
          consecutiveOverThreshold: 0,
          lastReschedulePerfMs: driftGuardRef.current.lastReschedulePerfMs,
        };
        return;
      }
      const currentPlayback = latestPlaybackRef.current;
      if (
        currentPlayback?.playing &&
        (loopSourceRef.current !== null || initialSyncDoneRef.current)
      ) {
        // ずれたまま鳴り続けないよう直ちに止め、音声スレッドと getOutputTimestamp() が安定してから再予約する
        stopLoopSource();
        resumeRescheduleTimerRef.current = window.setTimeout(() => {
          resumeRescheduleTimerRef.current = null;
          if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) return;
          if (!isAudioContextRunning(ctx.state)) return;
          const latest = latestPlaybackRef.current;
          if (latest?.playing) {
            applyPlaybackState(latest, { forceReschedule: true });
          }
        }, 150);
      }
    };
    ctxStateChangeListenerRef.current = handleStateChange;
    ctx.addEventListener("statechange", handleStateChange);

    // Screen Wake Lock の再取得と、表示復帰時の AudioContext resume を試みる
    const handleVisibility = () => {
      if (
        document.visibilityState !== "visible" ||
        !sessionActiveRef.current ||
        sessionGenRef.current !== expectedGen
      ) {
        return;
      }
      if (wakeLockRef.current === null) {
        void acquireWakeLock(expectedGen);
      }
      const activeCtx = audioCtxRef.current;
      if (activeCtx && !isAudioContextRunning(activeCtx.state)) {
        void activeCtx
          .resume()
          .then(() => {
            if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) return;
            const running = isAudioContextRunning(activeCtx.state);
            if (mountedRef.current) {
              setAudioInterrupted(!running);
            }
          })
          .catch(() => {
            if (mountedRef.current && sessionActiveRef.current && sessionGenRef.current === expectedGen) {
              setAudioInterrupted(true);
            }
          });
      }
    };
    wakeLockListenerRef.current = handleVisibility;
    document.addEventListener("visibilitychange", handleVisibility);
    void acquireWakeLock(expectedGen);

    // ステータス定期更新 (Date.now() は使わず performance.now() のみ使用)
    statusTimerRef.current = window.setInterval(() => {
      if (!sessionActiveRef.current || sessionGenRef.current !== expectedGen) return;
      const nowPerf = performance.now();
      const best = selectBestClockSample(
        clockSamplesRef.current,
        nowPerf,
        DEFAULT_MAX_SAMPLE_AGE_MS,
      );
      bestSampleRef.current = best;

      const activeCtx = audioCtxRef.current;
      const serverNowMs = best ? estimateServerNowMs(nowPerf, best.offsetMs) : null;
      const stopServerMs =
        scheduledStopServerMsRef.current ??
        latestPlaybackRef.current?.stopAtServerMs ??
        null;
      const isPastStopTime =
        serverNowMs !== null && stopServerMs !== null && serverNowMs >= stopServerMs;

      // AudioContext が中断しても実時間の停止時刻を過ぎていれば確実に止める
      if (isPastStopTime && loopSourceRef.current !== null) {
        stopLoopSource();
      }

      const startAudioSec = scheduledStartAudioSecRef.current;
      const startServerMs = scheduledStartServerMsRef.current;
      const originServerMs = originStartServerMsRef.current;
      const hasLoop = loopSourceRef.current !== null;
      const ctxRunning = activeCtx ? isAudioContextRunning(activeCtx.state) : false;

      const current = latestPlaybackRef.current;
      const isSilentHere =
        Boolean(current?.playing) &&
        !isPastStopTime &&
        (current?.sound === "silence" ||
          (current?.sound === "sweep" &&
            current.sweepSpeakerId !== joinConfigRef.current.speakerId));

      let isPlayingAudio = false;
      let isWaitingStart = false;
      let countdownSec: number | null = null;
      let expectedPosMs: number | null = null;
      let actualPosMs: number | null = null;
      let driftMs: number | null = null;

      if (
        activeCtx &&
        hasLoop &&
        !isPastStopTime &&
        best &&
        serverNowMs !== null &&
        startAudioSec !== null &&
        startServerMs !== null &&
        originServerMs !== null
      ) {
        if (serverNowMs < startServerMs) {
          isWaitingStart = true;
          countdownSec = Math.max(0, (startServerMs - serverNowMs) / 1000);
        } else if (ctxRunning) {
          isPlayingAudio = true;
          const ts = readOutputTimestamp(activeCtx);
          const driftResult = computePeriodDrift({
            outputTimestamp: ts,
            currentTimeSec: activeCtx.currentTime,
            nowPerfMs: performance.now(),
            offsetMs: best.offsetMs,
            scheduledStartAudioSec: startAudioSec,
            originStartServerMs: originServerMs,
            periodMs: loopRef.current?.periodMs ?? SIGNALS.periodSec * 1000,
          });
          if (driftResult) {
            expectedPosMs = driftResult.expectedPosMs;
            actualPosMs = driftResult.actualPosMs;
            driftMs = driftResult.driftMs;

            // 50ms 超のズレが 3 回連続したら次の周期先頭から予約し直す (3秒間隔)
            const guard = evaluateDriftGuard(driftGuardRef.current, driftMs, nowPerf);
            driftGuardRef.current = guard.nextState;
            if (guard.shouldReschedule && latestPlaybackRef.current?.playing) {
              applyPlaybackState(latestPlaybackRef.current, { forceReschedule: true });
            }
          }
        }
      }

      setStatus({
        rttMs: best ? best.rttMs : null,
        sampleCount: clockSamplesRef.current.length,
        sampleRate: activeCtx ? activeCtx.sampleRate : null,
        isPlayingAudio,
        isWaitingStart,
        isPastStopTime,
        isSilentHere,
        countdownSec,
        expectedPosMs,
        actualPosMs,
        driftMs,
      });
    }, 200);

    connectWebSocket(expectedGen);
  }, [
    acquireWakeLock,
    applyPlaybackState,
    channel,
    connectWebSocket,
    speakerId,
    stopLoopSource,
    teardown,
    token,
    volumePercent,
  ]);

  const handleStartAll = useCallback(() => {
    setErrorMessage(null);
    if (!sendClientMessage({ type: "start", durationSec })) {
      setErrorMessage("サーバーに接続できていません。");
    }
  }, [durationSec, sendClientMessage]);

  const handleStopAll = useCallback(() => {
    setErrorMessage(null);
    stopLoopSource();
    if (!sendClientMessage({ type: "stop" })) {
      setErrorMessage("停止指示を送信できませんでした（この端末は停止済みです）。");
    }
  }, [sendClientMessage, stopLoopSource]);

  const handleResumeAudio = useCallback(async () => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    try {
      await ctx.resume();
    } catch {
      setAudioInterrupted(true);
      return;
    }
    const running = isAudioContextRunning(ctx.state);
    setAudioInterrupted(!running);
  }, []);

  const handleTestChirp = useCallback(async () => {
    const ctx = audioCtxRef.current;
    const gain = gainNodeRef.current;
    const buffer = periodBufferRef.current;
    if (!ctx || !gain || !buffer) return;

    if (ctx.state !== "running") {
      try {
        await ctx.resume();
      } catch {
        setErrorMessage("音声の再開に失敗しました。");
        return;
      }
    }

    stopTestSource();
    const spec = getSpeakerSignal(joinConfigRef.current.speakerId, SIGNALS);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = false;
    source.connect(gain);
    testSourceRef.current = source;

    source.onended = () => {
      if (testSourceRef.current === source) {
        testSourceRef.current = null;
      }
      try {
        source.disconnect();
      } catch {
        // 無視
      }
    };

    try {
      source.start(ctx.currentTime + 0.05, spec.slotSec, SIGNALS.chirpSec);
    } catch {
      stopTestSource();
    }
  }, [stopTestSource]);

  const connectionLabel =
    connectionStatus === "connected"
      ? "接続済み"
      : connectionStatus === "connecting"
        ? "接続中..."
        : connectionStatus === "reconnecting"
          ? "再接続中..."
          : connectionStatus === "error"
            ? "接続エラー"
            : "未接続";

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col gap-4 px-4 py-5">
      <header className="border-b border-slate-200 pb-3">
        <h1 className="text-xl font-bold text-slate-900">スピーカー端末</h1>
        <p className="mt-1 text-xs text-slate-600">
          周期 {SIGNALS.periodSec} 秒 / チャープ {SIGNALS.chirpSec * 1000} ms / 片チャンネル出力
        </p>
      </header>

      <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs leading-relaxed text-amber-900">
        iPhone を使用している場合は、本体の<strong>消音モード（サイレントスイッチ）を解除</strong>してください。
      </div>

      {joined && audioInterrupted && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-900">
          <span>音声が中断されています</span>
          <button
            type="button"
            onClick={() => void handleResumeAudio()}
            className="shrink-0 rounded-lg bg-red-700 px-3 py-1.5 font-bold text-white"
          >
            音声を再開
          </button>
        </div>
      )}

      {joined && (wakeLockStatus === "unavailable" || wakeLockStatus === "failed") && (
        <div className="rounded-lg border border-orange-300 bg-orange-50 p-3 text-xs leading-relaxed text-orange-900">
          画面の常時点灯（Wake Lock）を取得できませんでした。再生中は端末の<strong>自動ロックをオフ</strong>にしてください。
        </div>
      )}

      {errorMessage && (
        <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-900">
          {errorMessage}
        </div>
      )}

      <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        {!loaderData.initialToken && !joined && (
          <div>
            <label htmlFor="room-token" className="block text-sm font-medium text-slate-800">
              ルームトークン
            </label>
            <input
              id="room-token"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="?token= が無い場合はここに入力"
              autoComplete="off"
              className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
          </div>
        )}

        <div>
          <span className="block text-sm font-medium text-slate-800">スピーカー番号</span>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {SPEAKER_IDS.map((id) => {
              const spec = getSpeakerSignal(id, SIGNALS);
              const selected = speakerId === id;
              return (
                <button
                  key={id}
                  type="button"
                  disabled={joined}
                  onClick={() => setSpeakerId(id)}
                  className={`rounded-lg border px-3 py-3 text-left text-sm transition ${
                    selected
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-300 bg-white text-slate-800"
                  } ${joined ? "opacity-60" : ""}`}
                >
                  <div className="font-bold">スピーカー {id}</div>
                  <div className={`text-xs ${selected ? "text-slate-200" : "text-slate-500"}`}>
                    {spec.slotSec.toFixed(3)}s・{getChirpDirectionLabel(spec)}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <span className="block text-sm font-medium text-slate-800">出力チャンネル</span>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(["left", "right"] as const).map((ch) => {
              const selected = channel === ch;
              return (
                <button
                  key={ch}
                  type="button"
                  disabled={joined}
                  onClick={() => setChannel(ch)}
                  className={`rounded-lg border px-3 py-2.5 text-sm font-medium ${
                    selected
                      ? "border-slate-900 bg-slate-900 text-white"
                      : "border-slate-300 bg-white text-slate-800"
                  } ${joined ? "opacity-60" : ""}`}
                >
                  {ch === "left" ? "左 (L)" : "右 (R)"}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between text-sm">
            <label htmlFor="volume" className="font-medium text-slate-800">
              音量
            </label>
            <span className="font-mono text-slate-700">{volumePercent}%</span>
          </div>
          <input
            id="volume"
            type="range"
            min={0}
            max={100}
            step={1}
            value={volumePercent}
            onChange={(e) => setVolumePercent(Number(e.target.value))}
            className="mt-2 w-full accent-slate-900"
          />
        </div>

        {!joined ? (
          <button
            type="button"
            onClick={() => void handleJoin()}
            disabled={token.trim().length === 0}
            className="w-full rounded-xl bg-slate-900 px-4 py-3.5 text-base font-bold text-white disabled:bg-slate-400"
          >
            参加
          </button>
        ) : (
          <button
            type="button"
            onClick={teardown}
            className="w-full rounded-xl border border-slate-300 bg-slate-100 px-4 py-2.5 text-sm font-medium text-slate-800"
          >
            退出（設定を変更）
          </button>
        )}
      </section>

      {joined && (
        <>
          <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <h2 className="text-sm font-bold text-slate-900">再生操作</h2>

            <div>
              <span className="block text-xs font-medium text-slate-600">再生時間</span>
              <div className="mt-1.5 grid grid-cols-4 gap-2">
                {ALLOWED_DURATIONS_SEC.map((sec) => {
                  const selected = durationSec === sec;
                  return (
                    <button
                      key={sec}
                      type="button"
                      onClick={() => setDurationSec(sec)}
                      className={`rounded-lg border py-2 text-xs font-semibold ${
                        selected
                          ? "border-slate-900 bg-slate-900 text-white"
                          : "border-slate-300 bg-white text-slate-800"
                      }`}
                    >
                      {sec}秒
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleStartAll}
                disabled={connectionStatus !== "connected"}
                className="rounded-xl bg-emerald-600 px-3 py-3 text-sm font-bold text-white disabled:bg-slate-300"
              >
                全台で開始
              </button>
              <button
                type="button"
                onClick={handleStopAll}
                className="rounded-xl bg-rose-600 px-3 py-3 text-sm font-bold text-white"
              >
                全台で停止
              </button>
            </div>

            <button
              type="button"
              onClick={() => void handleTestChirp()}
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm font-medium text-slate-800"
            >
              試し鳴らし（この端末のみ）
            </button>
          </section>

          <section className="space-y-2 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <h2 className="text-sm font-bold text-slate-900">状態</h2>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-xs">
              <dt className="text-slate-500">接続</dt>
              <dd className="text-right font-semibold text-slate-900">{connectionLabel}</dd>

              <dt className="text-slate-500">時計合わせ RTT</dt>
              <dd className="text-right font-mono text-slate-900">
                {status.rttMs !== null
                  ? `${status.rttMs.toFixed(1)} ms (${status.sampleCount}回)`
                  : `計測中 (${status.sampleCount}回)`}
              </dd>

              <dt className="text-slate-500">sampleRate</dt>
              <dd className="text-right font-mono text-slate-900">
                {status.sampleRate !== null ? `${status.sampleRate} Hz` : "-"}
              </dd>

              <dt className="text-slate-500">再生</dt>
              <dd className="text-right font-semibold text-slate-900">
                {status.isSilentHere
                  ? "待機中（この端末は鳴らしません）"
                  : getPlaybackStatusLabel({
                  isWaitingStart: status.isWaitingStart,
                  countdownSec: status.countdownSec,
                  isPlayingAudio: status.isPlayingAudio,
                  isPastStopTime: status.isPastStopTime,
                  serverPlaying: Boolean(playback?.playing),
                })}
              </dd>

              <dt className="text-slate-500">周期位置 (予定 / 実際)</dt>
              <dd className="text-right font-mono text-slate-900">
                {status.expectedPosMs !== null && status.actualPosMs !== null
                  ? `${status.expectedPosMs.toFixed(0)} / ${status.actualPosMs.toFixed(0)} ms`
                  : "-"}
              </dd>

              <dt className="text-slate-500">周期のズレ</dt>
              <dd className="text-right font-mono text-slate-900">
                {status.driftMs !== null
                  ? `${status.driftMs >= 0 ? "+" : ""}${status.driftMs.toFixed(1)} ms`
                  : "-"}
              </dd>

              <dt className="text-slate-500">Wake Lock</dt>
              <dd className="text-right text-slate-900">
                {wakeLockStatus === "active"
                  ? "有効"
                  : wakeLockStatus === "unavailable"
                    ? "非対応"
                    : wakeLockStatus === "failed"
                      ? "未取得"
                      : "-"}
              </dd>
            </dl>
          </section>

          <section className="space-y-2 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <h2 className="text-sm font-bold text-slate-900">
              接続中のスピーカー ({speakers.length}台)
            </h2>

            {duplicateIds.length > 0 && (
              <div className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-medium text-red-800">
                スピーカー番号が重複しています: {duplicateIds.join(", ")}
              </div>
            )}

            {speakers.length === 0 ? (
              <p className="text-xs text-slate-500">まだ参加中の端末がありません。</p>
            ) : (
              <ul className="space-y-1.5 text-xs">
                {speakers.map((s) => {
                  const isDup = duplicateIds.includes(s.speakerId);
                  const isMe = s.clientId === myClientId;
                  return (
                    <li
                      key={s.clientId}
                      className={`flex items-center justify-between rounded-lg border px-3 py-2 ${
                        isDup
                          ? "border-red-300 bg-red-50 text-red-900"
                          : "border-slate-200 bg-slate-50 text-slate-800"
                      }`}
                    >
                      <span className="font-semibold">
                        スピーカー {s.speakerId} ({s.channel === "left" ? "L" : "R"})
                        {isMe ? " ・この端末" : ""}
                      </span>
                      <span className="font-mono text-slate-500">{s.clientId.slice(0, 6)}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}
    </main>
  );
}
