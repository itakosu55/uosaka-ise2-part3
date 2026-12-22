import { DurableObject } from "cloudflare:workers";
import { isSameHostOrigin } from "../app/lib/auth";
import {
  START_DELAY_MS,
  createStoppedPlaybackState,
  isChannel,
  isPlaybackState,
  parseClientMessage,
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
}

const PLAYBACK_STORAGE_KEY = "playback";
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
      `);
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

  private async broadcastState(excludeClientId?: string): Promise<void> {
    const playback = await this.getCurrentPlayback(Date.now());
    const speakers = this.collectSpeakers(excludeClientId);
    const payload = JSON.stringify({
      type: "state",
      playback,
      speakers,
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
          };
          ws.serializeAttachment(next);
          await this.broadcastState();
          return;
        }
        case "start": {
          const nowMs = Date.now();
          const startAtServerMs = nowMs + START_DELAY_MS;
          const stopAtServerMs = startAtServerMs + parsed.durationSec * 1000;
          this.playback = {
            runId: crypto.randomUUID(),
            playing: true,
            startAtServerMs,
            durationSec: parsed.durationSec,
            stopAtServerMs,
            updatedAtServerMs: nowMs,
          };
          await this.ctx.storage.put(PLAYBACK_STORAGE_KEY, this.playback);
          await this.broadcastState();
          return;
        }
        case "stop": {
          const nowMs = Date.now();
          this.playback = createStoppedPlaybackState(nowMs);
          await this.ctx.storage.put(PLAYBACK_STORAGE_KEY, this.playback);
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
