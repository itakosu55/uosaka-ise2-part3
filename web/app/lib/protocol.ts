import {
  isFieldLayout,
  isRecorderInfo,
  isRecordingSummary,
  isRun,
  isRunRequest,
  isSoundKind,
  type FieldLayout,
  type RecorderInfo,
  type RecordingSummary,
  type Run,
  type RunRequest,
  type SoundKind,
} from "./field";
import { isSpeakerId, type Channel, type SpeakerId } from "./signals";

export const ALLOWED_DURATIONS_SEC = [10, 30, 60, 300] as const;
export const DEFAULT_DURATION_SEC = 30;
export const MAX_DURATION_SEC = 300;
export const MAX_MEASUREMENT_BYTES = 64 * 1024;
export const START_DELAY_MS = 3000;

export interface PlaybackState {
  readonly runId: string | null;
  readonly playing: boolean;
  readonly startAtServerMs: number | null;
  readonly durationSec: number | null;
  readonly stopAtServerMs: number | null;
  readonly updatedAtServerMs: number;
  /** 省略時は測位用の音 (chirp) */
  readonly sound?: SoundKind;
  /** sweep を鳴らすスピーカー。ほかの端末は鳴らさない */
  readonly sweepSpeakerId?: SpeakerId | null;
}

/** 現地検証 (/field) の状態。/speaker は使わない */
export interface FieldState {
  readonly recorders: readonly RecorderInfo[];
  /** 新しい順 */
  readonly runs: readonly Run[];
  readonly layout: FieldLayout | null;
}

export interface SpeakerInfo {
  readonly clientId: string;
  readonly speakerId: SpeakerId;
  readonly channel: Channel;
  readonly connectedAtServerMs: number;
}

export type ClientMessage =
  | { readonly type: "join"; readonly speakerId: SpeakerId; readonly channel: Channel }
  | { readonly type: "ping"; readonly id: number; readonly t0: number }
  | { readonly type: "start"; readonly durationSec: number }
  | { readonly type: "stop" }
  | {
      readonly type: "recorder";
      readonly recorder: RecorderInfo;
      readonly summary: RecordingSummary | null;
    }
  | { readonly type: "prepare"; readonly request: RunRequest }
  | { readonly type: "start-now" }
  | { readonly type: "layout"; readonly layout: FieldLayout };

export type ServerMessage =
  | {
      readonly type: "welcome";
      readonly clientId: string;
      readonly serverNowMs: number;
      readonly playback: PlaybackState;
      readonly speakers: readonly SpeakerInfo[];
      readonly field: FieldState;
    }
  | {
      readonly type: "pong";
      readonly id: number;
      readonly t0: number;
      readonly serverMs: number;
    }
  | {
      readonly type: "state";
      readonly playback: PlaybackState;
      readonly speakers: readonly SpeakerInfo[];
      readonly field: FieldState;
    }
  | { readonly type: "error"; readonly message: string };

export interface MeasurementRecord {
  readonly id: number;
  readonly receivedAtMs: number;
  readonly payloadJson: string;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isChannel(value: unknown): value is Channel {
  return value === "left" || value === "right";
}

export function isValidDurationSec(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_DURATION_SEC
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isPlaybackState(value: unknown): value is PlaybackState {
  if (!isPlainObject(value)) return false;
  const { runId, playing, startAtServerMs, durationSec, stopAtServerMs, updatedAtServerMs } =
    value;
  if (typeof playing !== "boolean") return false;
  if (!isFiniteNumber(updatedAtServerMs)) return false;
  if (runId !== null && typeof runId !== "string") return false;
  if (startAtServerMs !== null && !isFiniteNumber(startAtServerMs)) return false;
  if (durationSec !== null && !isFiniteNumber(durationSec)) return false;
  if (stopAtServerMs !== null && !isFiniteNumber(stopAtServerMs)) return false;
  if (value.sound !== undefined && !isSoundKind(value.sound)) return false;
  const { sweepSpeakerId } = value;
  if (sweepSpeakerId != null && !isSpeakerId(sweepSpeakerId)) return false;
  return true;
}

export function isFieldState(value: unknown): value is FieldState {
  return (
    isPlainObject(value) &&
    Array.isArray(value.recorders) &&
    value.recorders.every(isRecorderInfo) &&
    Array.isArray(value.runs) &&
    value.runs.every(isRun) &&
    (value.layout === null || isFieldLayout(value.layout))
  );
}

export function isSpeakerInfo(value: unknown): value is SpeakerInfo {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.clientId === "string" &&
    value.clientId.length > 0 &&
    isSpeakerId(value.speakerId) &&
    isChannel(value.channel) &&
    isFiniteNumber(value.connectedAtServerMs)
  );
}

export function parseClientMessage(raw: string): ClientMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  switch (parsed.type) {
    case "join": {
      if (!isSpeakerId(parsed.speakerId) || !isChannel(parsed.channel)) {
        return null;
      }
      return {
        type: "join",
        speakerId: parsed.speakerId,
        channel: parsed.channel,
      };
    }
    case "ping": {
      if (
        !isFiniteNumber(parsed.id) ||
        !Number.isInteger(parsed.id) ||
        !isFiniteNumber(parsed.t0)
      ) {
        return null;
      }
      return { type: "ping", id: parsed.id, t0: parsed.t0 };
    }
    case "start": {
      if (!isValidDurationSec(parsed.durationSec)) {
        return null;
      }
      return { type: "start", durationSec: parsed.durationSec };
    }
    case "stop": {
      return { type: "stop" };
    }
    case "recorder": {
      const { recorder, summary } = parsed;
      if (!isRecorderInfo(recorder)) return null;
      if (summary !== null && !isRecordingSummary(summary)) return null;
      return { type: "recorder", recorder, summary };
    }
    case "prepare": {
      if (!isRunRequest(parsed.request)) return null;
      return { type: "prepare", request: parsed.request };
    }
    case "start-now": {
      return { type: "start-now" };
    }
    case "layout": {
      if (!isFieldLayout(parsed.layout)) return null;
      return { type: "layout", layout: parsed.layout };
    }
    default:
      return null;
  }
}

export function parseServerMessage(raw: string): ServerMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  switch (parsed.type) {
    case "welcome": {
      if (
        typeof parsed.clientId !== "string" ||
        !isFiniteNumber(parsed.serverNowMs) ||
        !isPlaybackState(parsed.playback) ||
        !Array.isArray(parsed.speakers) ||
        !parsed.speakers.every(isSpeakerInfo) ||
        !isFieldState(parsed.field)
      ) {
        return null;
      }
      return {
        type: "welcome",
        clientId: parsed.clientId,
        serverNowMs: parsed.serverNowMs,
        playback: parsed.playback,
        speakers: parsed.speakers,
        field: parsed.field,
      };
    }
    case "pong": {
      if (
        !isFiniteNumber(parsed.id) ||
        !Number.isInteger(parsed.id) ||
        !isFiniteNumber(parsed.t0) ||
        !isFiniteNumber(parsed.serverMs)
      ) {
        return null;
      }
      return {
        type: "pong",
        id: parsed.id,
        t0: parsed.t0,
        serverMs: parsed.serverMs,
      };
    }
    case "state": {
      if (
        !isPlaybackState(parsed.playback) ||
        !Array.isArray(parsed.speakers) ||
        !parsed.speakers.every(isSpeakerInfo) ||
        !isFieldState(parsed.field)
      ) {
        return null;
      }
      return {
        type: "state",
        playback: parsed.playback,
        speakers: parsed.speakers,
        field: parsed.field,
      };
    }
    case "error": {
      if (typeof parsed.message !== "string") {
        return null;
      }
      return { type: "error", message: parsed.message };
    }
    default:
      return null;
  }
}

export type MeasurementValidationResult =
  | { readonly ok: true; readonly payloadJson: string; readonly byteLength: number }
  | { readonly ok: false; readonly reason: "too_large" | "invalid_json" };

export function validateMeasurementBytes(
  bytes: Uint8Array,
  maxBytes: number = MAX_MEASUREMENT_BYTES,
): MeasurementValidationResult {
  if (bytes.byteLength > maxBytes) {
    return { ok: false, reason: "too_large" };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: "invalid_json" };
  }
  return {
    ok: true,
    payloadJson: JSON.stringify(parsed),
    byteLength: bytes.byteLength,
  };
}

export function createStoppedPlaybackState(nowServerMs: number): PlaybackState {
  return {
    runId: null,
    playing: false,
    startAtServerMs: null,
    durationSec: null,
    stopAtServerMs: null,
    updatedAtServerMs: nowServerMs,
  };
}

export function findDuplicateSpeakerIds(speakers: readonly SpeakerInfo[]): SpeakerId[] {
  const counts = new Map<SpeakerId, number>();
  for (const s of speakers) {
    counts.set(s.speakerId, (counts.get(s.speakerId) ?? 0) + 1);
  }
  const duplicates: SpeakerId[] = [];
  for (const [id, count] of counts) {
    if (count > 1) duplicates.push(id);
  }
  duplicates.sort((a, b) => a - b);
  return duplicates;
}
