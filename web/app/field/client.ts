import { useEffect, useState, useSyncExternalStore } from "react";
import {
  estimateServerNowMs,
  makeClockSample,
  selectBestClockSample,
  type ClockSample,
} from "~/lib/clock";
import {
  parseServerMessage,
  type ClientMessage,
  type FieldState,
  type SpeakerInfo,
} from "~/lib/protocol";

const FIRST_PINGS = 12;
const FIRST_PING_INTERVAL_MS = 80;
const PINGS = 5;
const PING_INTERVAL_MS = 100;
const SYNC_INTERVAL_MS = 30_000;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 8_000;

export interface ClassroomSnapshot {
  readonly connected: boolean;
  readonly error: string | null;
  readonly speakers: readonly SpeakerInfo[];
  readonly field: FieldState;
}

const EMPTY: ClassroomSnapshot = {
  connected: false,
  error: null,
  speakers: [],
  field: { recorders: [], runs: [], layout: null },
};

/** サーバーとの接続と時計合わせ。切れたら自動でつなぎ直す */
export class ClassroomClient {
  private snapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  private socket: WebSocket | null = null;
  private timers: number[] = [];
  private samples: ClockSample[] = [];
  private best: ClockSample | null = null;
  private pingId = 0;
  private retries = 0;
  private closed = false;

  constructor(
    private readonly token: string,
    /** つながるたびに送るメッセージ */
    private readonly greet: () => ClientMessage | null = () => null,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): ClassroomSnapshot => this.snapshot;

  /** 時計合わせが済むまでは null */
  serverNow(): number | null {
    const now = performance.now();
    this.best = selectBestClockSample(this.samples, now) ?? this.best;
    return this.best ? estimateServerNowMs(now, this.best.offsetMs) : null;
  }

  send(message: ClientMessage): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  clearError(): void {
    if (this.snapshot.error !== null) this.update({ error: null });
  }

  open(): void {
    this.closed = false;
    const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(
      `${scheme}//${window.location.host}/ws?token=${encodeURIComponent(this.token)}`,
    );
    this.socket = socket;
    socket.onopen = () => {
      this.retries = 0;
      this.samples = [];
      this.update({ connected: true });
      const hello = this.greet();
      if (hello) this.send(hello);
      this.ping(FIRST_PINGS, FIRST_PING_INTERVAL_MS);
      this.timers.push(
        window.setInterval(() => this.ping(PINGS, PING_INTERVAL_MS), SYNC_INTERVAL_MS),
      );
    };
    socket.onmessage = (event) => {
      if (typeof event.data === "string") this.receive(event.data);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.clearTimers();
      this.update({ connected: false });
      if (this.closed) return;
      const delay = Math.min(RETRY_BASE_MS * 2 ** this.retries++, RETRY_MAX_MS);
      this.timers.push(window.setTimeout(() => this.open(), delay));
    };
  }

  close(): void {
    this.closed = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "leave");
    this.snapshot = EMPTY;
  }

  private ping(count: number, intervalMs: number): void {
    for (let i = 0; i < count; i++) {
      this.timers.push(
        window.setTimeout(() => {
          this.send({ type: "ping", id: this.pingId++, t0: performance.now() });
        }, i * intervalMs),
      );
    }
  }

  private receive(raw: string): void {
    const message = parseServerMessage(raw);
    switch (message?.type) {
      case "pong": {
        const now = performance.now();
        const sample = makeClockSample(message.id, message.t0, now, message.serverMs);
        if (sample) this.samples = [...this.samples, sample].slice(-40);
        return;
      }
      case "welcome":
      case "state":
        this.update({ speakers: message.speakers, field: message.field });
        return;
      case "error":
        this.update({ error: message.message });
        return;
    }
  }

  private update(change: Partial<ClassroomSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }

  private clearTimers(): void {
    for (const id of this.timers) {
      window.clearTimeout(id);
      window.clearInterval(id);
    }
    this.timers = [];
  }
}

export function useClassroom(client: ClassroomClient): ClassroomSnapshot {
  return useSyncExternalStore(client.subscribe, client.getSnapshot, () => EMPTY);
}

/** 画面の秒読み用に、0.2 秒ごとに更新されるサーバーの時刻 */
export function useServerNow(client: ClassroomClient): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const id = window.setInterval(() => setNow(client.serverNow()), 200);
    return () => window.clearInterval(id);
  }, [client]);
  return now;
}

/** 画面を消えないようにする。使えない端末では false */
export function useWakeLock(): boolean {
  const [active, setActive] = useState(false);
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    let ended = false;
    const acquire = async () => {
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      try {
        lock = await navigator.wakeLock.request("screen");
        if (ended) {
          await lock.release();
          return;
        }
        lock.addEventListener("release", () => setActive(false));
        setActive(true);
      } catch {
        setActive(false);
      }
    };
    void acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      ended = true;
      document.removeEventListener("visibilitychange", acquire);
      void lock?.release().catch(() => undefined);
    };
  }, []);
  return active;
}
