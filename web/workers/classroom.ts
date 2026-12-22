import { DurableObject } from "cloudflare:workers";
import { isSameHostOrigin } from "../app/lib/auth";
import {
  MAX_STORED_RUNS,
  createRun,
  findWaitingRecorders,
  isFieldLayout,
  isRecorderInfo,
  isRun,
  isRunActive,
  startRun,
  type FieldLayout,
  type RecorderInfo,
  type RecordingSummary,
  type Run,
  type RunRequest,
} from "../app/lib/field";
import {
  START_DELAY_MS,
  createStoppedPlaybackState,
  isChannel,
  isPlaybackState,
  parseClientMessage,
  type FieldState,
  type MeasurementRecord,
  type PlaybackState,
  type ServerMessage,
  type SpeakerInfo,
} from "../app/lib/protocol";
import { isSpeakerId, type Channel, type SpeakerId } from "../app/lib/signals";

interface SocketAttachment {
  readonly clientId: string;
  readonly speakerId: SpeakerId | null;
  readonly channel: Channel | null;
  readonly connectedAtServerMs: number;
  readonly recorder: RecorderInfo | null;
}

const PLAYBACK_STORAGE_KEY = "playback";
const LAYOUT_STORAGE_KEY = "layout";
const MAX_STORED_MEASUREMENTS = 200;

function readAttachment(ws: WebSocket): SocketAttachment | null {
  const raw: unknown = ws.deserializeAttachment();
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.clientId !== "string" ||
    obj.clientId.length === 0 ||
    typeof obj.connectedAtServerMs !== "number" ||
    !Number.isFinite(obj.connectedAtServerMs)
  ) {
    return null;
  }
  const speakerId =
    obj.speakerId === null ? null : isSpeakerId(obj.speakerId) ? obj.speakerId : null;
  const channel = obj.channel === null ? null : isChannel(obj.channel) ? obj.channel : null;
  return {
    clientId: obj.clientId,
    speakerId,
    channel,
    connectedAtServerMs: obj.connectedAtServerMs,
    recorder: isRecorderInfo(obj.recorder) ? obj.recorder : null,
  };
}

function sendJson(ws: WebSocket, message: ServerMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // すでに切断されたソケットへの送信失敗は無視する
  }
}

export class Classroom extends DurableObject<Env> {
  private playback: PlaybackState;
  /** 新しい順 */
  private runs: Run[] = [];
  private layout: FieldLayout | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.playback = createStoppedPlaybackState(Date.now());

    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS measurements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          received_at_ms INTEGER NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS runs (
          number INTEGER PRIMARY KEY,
          run_json TEXT NOT NULL
        );
      `);
      this.runs = this.ctx.storage.sql
        .exec("SELECT run_json FROM runs ORDER BY number DESC LIMIT ?", MAX_STORED_RUNS)
        .toArray()
        .map((row): unknown => JSON.parse(String(row.run_json)))
        .filter(isRun);
      const layout = await this.ctx.storage.get(LAYOUT_STORAGE_KEY);
      if (isFieldLayout(layout)) {
        this.layout = layout;
      }
      const stored = await this.ctx.storage.get(PLAYBACK_STORAGE_KEY);
      if (isPlaybackState(stored)) {
        this.playback = stored;
      }
    });
  }

  private async getCurrentPlayback(nowMs: number): Promise<PlaybackState> {
    if (
      this.playback.playing &&
      this.playback.stopAtServerMs !== null &&
      nowMs >= this.playback.stopAtServerMs
    ) {
      this.playback = createStoppedPlaybackState(nowMs);
      await this.ctx.storage.put(PLAYBACK_STORAGE_KEY, this.playback);
    }
    return this.playback;
  }

  private collectSpeakers(excludeClientId?: string): SpeakerInfo[] {
    const speakers: SpeakerInfo[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = readAttachment(ws);
      if (!att || att.clientId === excludeClientId) continue;
      if (att.speakerId === null || att.channel === null) continue;
      speakers.push({
        clientId: att.clientId,
        speakerId: att.speakerId,
        channel: att.channel,
        connectedAtServerMs: att.connectedAtServerMs,
      });
    }
    speakers.sort(
      (a, b) => a.speakerId - b.speakerId || a.connectedAtServerMs - b.connectedAtServerMs,
    );
    return speakers;
  }

  private collectRecorders(excludeClientId?: string): RecorderInfo[] {
    // 再接続した直後は、同じ端末の古い接続が残っていることがある
    const latest = new Map<string, { at: number; recorder: RecorderInfo }>();
    for (const ws of this.ctx.getWebSockets()) {
      const att = readAttachment(ws);
      if (!att?.recorder || att.clientId === excludeClientId) continue;
      const known = latest.get(att.recorder.deviceId);
      if (known && known.at > att.connectedAtServerMs) continue;
      latest.set(att.recorder.deviceId, {
        at: att.connectedAtServerMs,
        recorder: att.recorder,
      });
    }
    return [...latest.values()].sort((a, b) => a.at - b.at).map((v) => v.recorder);
  }

  private getFieldState(excludeClientId?: string): FieldState {
    return {
      recorders: this.collectRecorders(excludeClientId),
      runs: this.runs,
      layout: this.layout,
    };
  }

  private isMeasuring(nowMs: number): boolean {
    const run = this.runs[0];
    return run !== undefined && isRunActive(run, nowMs);
  }

  private saveRun(run: Run): void {
    this.runs = [run, ...this.runs.filter((r) => r.id !== run.id)]
      .sort((a, b) => b.number - a.number)
      .slice(0, MAX_STORED_RUNS);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO runs (number, run_json) VALUES (?, ?)",
      run.number,
      JSON.stringify(run),
    );
  }

  private async savePlayback(playback: PlaybackState): Promise<void> {
    this.playback = playback;
    await this.ctx.storage.put(PLAYBACK_STORAGE_KEY, playback);
  }

  private async prepareRun(request: RunRequest): Promise<string | null> {
    const nowMs = Date.now();
    if (this.isMeasuring(nowMs)) {
      return "ほかの測定が終わっていません";
    }
    const recorders = this.collectRecorders();
    if (recorders.length === 0) {
      return "録音端末がつながっていません";
    }
    // /speaker から始めた再生が残っていると、録音に混ざる
    await this.savePlayback(createStoppedPlaybackState(nowMs));
    this.saveRun(
      createRun(request, {
        id: crypto.randomUUID(),
        number: (this.runs[0]?.number ?? 0) + 1,
        nowServerMs: nowMs,
        expected: recorders.map((r) => r.deviceId),
      }),
    );
    return null;
  }

  private async startPlaybackOf(run: Run): Promise<void> {
    const nowMs = Date.now();
    const started = startRun(run, nowMs + START_DELAY_MS);
    this.saveRun(started);
    await this.savePlayback({
      runId: started.id,
      playing: true,
      startAtServerMs: started.startAtServerMs,
      durationSec: started.durationSec,
      stopAtServerMs: started.stopAtServerMs,
      updatedAtServerMs: nowMs,
      sound: started.sound,
      sweepSpeakerId: started.speakerId,
    });
  }

  private async updateRecorder(
    recorder: RecorderInfo,
    summary: RecordingSummary | null,
  ): Promise<void> {
    const run = this.runs.find((r) => r.id === recorder.runId);
    if (!run) return;
    if (summary !== null) {
      const { deviceId, name, role } = recorder;
      this.saveRun({
        ...run,
        results: { ...run.results, [deviceId]: { name, role, summary } },
      });
      return;
    }
    if (
      run === this.runs[0] &&
      !run.cancelled &&
      run.startAtServerMs === null &&
      findWaitingRecorders(run, this.collectRecorders()).length === 0
    ) {
      await this.startPlaybackOf(run);
    }
  }

  private async broadcastState(excludeClientId?: string): Promise<void> {
    const playback = await this.getCurrentPlayback(Date.now());
    const speakers = this.collectSpeakers(excludeClientId);
    const payload = JSON.stringify({
      type: "state",
      playback,
      speakers,
      field: this.getFieldState(excludeClientId),
    } satisfies ServerMessage);

    for (const ws of this.ctx.getWebSockets()) {
      if (excludeClientId) {
        const att = readAttachment(ws);
        if (att?.clientId === excludeClientId) continue;
      }
      try {
        ws.send(payload);
      } catch {
        // 切断済みのソケットは無視する
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      return this.handleWebSocketUpgrade(request, url);
    }

    if (url.pathname === "/measurements") {
      if (request.method === "POST") {
        return this.handleSaveMeasurement(request);
      }
      if (request.method === "GET") {
        return this.handleListMeasurements(url);
      }
      return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
        status: 405,
        headers: {
          Allow: "GET, POST",
          "Content-Type": "application/json; charset=utf-8",
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  }

  private async handleWebSocketUpgrade(request: Request, url: URL): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Upgrade Required", {
        status: 426,
        headers: { Upgrade: "websocket" },
      });
    }

    const originHeader = request.headers.get("Origin");
    if (!isSameHostOrigin(originHeader, url)) {
      return new Response("Forbidden", { status: 403 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);

    const nowMs = Date.now();
    const attachment: SocketAttachment = {
      clientId: crypto.randomUUID(),
      speakerId: null,
      channel: null,
      connectedAtServerMs: nowMs,
      recorder: null,
    };
    server.serializeAttachment(attachment);

    const playback = await this.getCurrentPlayback(nowMs);
    const speakers = this.collectSpeakers();
    sendJson(server, {
      type: "welcome",
      clientId: attachment.clientId,
      serverNowMs: nowMs,
      playback,
      speakers,
      field: this.getFieldState(),
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleSaveMeasurement(request: Request): Promise<Response> {
    let payloadJson: string;
    try {
      const body: unknown = await request.json();
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return new Response(JSON.stringify({ error: "JSON オブジェクトのみ受け付けます" }), {
          status: 400,
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
      payloadJson = JSON.stringify(body);
    } catch {
      return new Response(JSON.stringify({ error: "不正な JSON です" }), {
        status: 400,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    const receivedAtMs = Date.now();
    const cursor = this.ctx.storage.sql.exec(
      "INSERT INTO measurements (received_at_ms, payload_json) VALUES (?, ?) RETURNING id",
      receivedAtMs,
      payloadJson,
    );
    const row = cursor.one();
    const id = typeof row.id === "number" ? row.id : Number(row.id);

    this.ctx.storage.sql.exec(
      `DELETE FROM measurements
       WHERE id NOT IN (
         SELECT id FROM measurements ORDER BY id DESC LIMIT ?
       )`,
      MAX_STORED_MEASUREMENTS,
    );

    return new Response(JSON.stringify({ ok: true, id, receivedAtMs }), {
      status: 201,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  private handleListMeasurements(url: URL): Response {
    const rawLimit = url.searchParams.get("limit");
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 20;
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(parsedLimit, MAX_STORED_MEASUREMENTS))
      : 20;

    const rows = this.ctx.storage.sql
      .exec(
        "SELECT id, received_at_ms, payload_json FROM measurements ORDER BY id DESC LIMIT ?",
        limit,
      )
      .toArray();

    const measurements: MeasurementRecord[] = rows.map((row) => ({
      id: typeof row.id === "number" ? row.id : Number(row.id),
      receivedAtMs:
        typeof row.received_at_ms === "number"
          ? row.received_at_ms
          : Number(row.received_at_ms),
      payloadJson: typeof row.payload_json === "string" ? row.payload_json : String(row.payload_json),
    }));

    return new Response(JSON.stringify({ measurements }), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    try {
      if (typeof message !== "string") {
        sendJson(ws, { type: "error", message: "テキストメッセージのみ対応しています" });
        return;
      }

      const parsed = parseClientMessage(message);
      if (!parsed) {
        sendJson(ws, { type: "error", message: "不正なメッセージ形式です" });
        return;
      }

      switch (parsed.type) {
        case "ping": {
          // 受信時の時刻をそのまま返す
          const serverMs = Date.now();
          sendJson(ws, {
            type: "pong",
            id: parsed.id,
            t0: parsed.t0,
            serverMs,
          });
          return;
        }
        case "join": {
          const prev = readAttachment(ws);
          const next: SocketAttachment = {
            clientId: prev?.clientId ?? crypto.randomUUID(),
            speakerId: parsed.speakerId,
            channel: parsed.channel,
            connectedAtServerMs: prev?.connectedAtServerMs ?? Date.now(),
            recorder: null,
          };
          ws.serializeAttachment(next);
          await this.broadcastState();
          return;
        }
        case "start": {
          const nowMs = Date.now();
          if (this.isMeasuring(nowMs)) {
            sendJson(ws, { type: "error", message: "進行役の画面で測定中です" });
            return;
          }
          const startAtServerMs = nowMs + START_DELAY_MS;
          await this.savePlayback({
            runId: crypto.randomUUID(),
            playing: true,
            startAtServerMs,
            durationSec: parsed.durationSec,
            stopAtServerMs: startAtServerMs + parsed.durationSec * 1000,
            updatedAtServerMs: nowMs,
          });
          await this.broadcastState();
          return;
        }
        case "stop": {
          const nowMs = Date.now();
          const run = this.runs[0];
          if (run && isRunActive(run, nowMs)) {
            this.saveRun({ ...run, cancelled: true });
          }
          await this.savePlayback(createStoppedPlaybackState(nowMs));
          await this.broadcastState();
          return;
        }
        case "recorder": {
          const prev = readAttachment(ws);
          const next: SocketAttachment = {
            clientId: prev?.clientId ?? crypto.randomUUID(),
            speakerId: null,
            channel: null,
            connectedAtServerMs: prev?.connectedAtServerMs ?? Date.now(),
            recorder: parsed.recorder,
          };
          ws.serializeAttachment(next);
          await this.updateRecorder(parsed.recorder, parsed.summary);
          await this.broadcastState();
          return;
        }
        case "prepare": {
          const problem = await this.prepareRun(parsed.request);
          if (problem !== null) {
            sendJson(ws, { type: "error", message: problem });
            return;
          }
          await this.broadcastState();
          return;
        }
        case "start-now": {
          const run = this.runs[0];
          if (run && !run.cancelled && run.startAtServerMs === null) {
            await this.startPlaybackOf(run);
            await this.broadcastState();
          }
          return;
        }
        case "layout": {
          this.layout = parsed.layout;
          await this.ctx.storage.put(LAYOUT_STORAGE_KEY, parsed.layout);
          await this.broadcastState();
          return;
        }
      }
    } catch {
      sendJson(ws, { type: "error", message: "メッセージの処理中にエラーが発生しました" });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const att = readAttachment(ws);
    try {
      const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
      ws.close(safeCode, reason.slice(0, 120));
    } catch {
      // すでに閉じている場合は無視する
    }
    await this.broadcastState(att?.clientId);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const att = readAttachment(ws);
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // すでに閉じている場合は無視する
    }
    await this.broadcastState(att?.clientId);
  }
}
