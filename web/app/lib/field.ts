import { SPEAKER_IDS, isSpeakerId, type SpeakerId } from "./signals";

/**
 * 現地検証 (/field) で、サーバーと各端末が共有するデータと、その規則。
 */

/** chirp: 測位用、chirp-high: 高い音の測位用、sweep: 1 台だけが鳴らす周波数の試験音 */
export const SOUND_KINDS = ["chirp", "chirp-high", "sweep", "silence"] as const;
export type SoundKind = (typeof SOUND_KINDS)[number];

export const RECORDER_ROLES = ["reference", "moving", "extra"] as const;
export type RecorderRole = (typeof RECORDER_ROLES)[number];

export const RECORDER_ROLE_LABELS: Record<RecorderRole, string> = {
  reference: "基準",
  moving: "移動",
  extra: "追加",
};

export const RECORDER_STATES = ["ready", "recording", "saving", "saved", "error"] as const;
export type RecorderState = (typeof RECORDER_STATES)[number];

export const MAX_RUN_SEC = 300;
export const MAX_STORED_RUNS = 80;
/** 1 か所に置く時間と、次の場所へ移る時間 */
export const STAY_SEC = 20;
export const MOVE_SEC = 15;
export const MAX_PLACES = Math.floor((MAX_RUN_SEC + MOVE_SEC) / (STAY_SEC + MOVE_SEC));
const MAX_TEXT = 80;

export interface SpeakerHearing {
  readonly id: SpeakerId;
  /** 聞こえた回数と、調べた回数 */
  readonly heard: number;
  readonly total: number;
  /** 音のピークと、その直前の雑音との比 */
  readonly ratioDb: number;
}

export interface RecordingSummary {
  readonly durationSec: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly peakDb: number;
  readonly clippedSamples: number;
  readonly gaps: number;
  readonly hearing: readonly SpeakerHearing[] | null;
}

export interface RecorderInfo {
  readonly deviceId: string;
  readonly name: string;
  readonly role: RecorderRole;
  readonly state: RecorderState;
  readonly runId: string | null;
  readonly detail: string | null;
}

export interface RunResult {
  readonly name: string;
  readonly role: RecorderRole;
  readonly summary: RecordingSummary;
}

export interface RunRequest {
  readonly step: string;
  readonly label: string;
  readonly sound: SoundKind;
  /** sweep を鳴らすスピーカー。ほかの音では null */
  readonly speakerId: SpeakerId | null;
  readonly durationSec: number;
  /** 移動端末を置く場所の数。0 なら動かさない */
  readonly placeCount: number;
}

export interface Run extends RunRequest {
  readonly id: string;
  readonly number: number;
  readonly createdAtServerMs: number;
  /** 測定を始めた時点でつながっていた録音端末。全部が録音を始めるまで音を出さない */
  readonly expected: readonly string[];
  readonly startAtServerMs: number | null;
  readonly stopAtServerMs: number | null;
  readonly cancelled: boolean;
  readonly results: Readonly<Record<string, RunResult>>;
}

export interface FieldPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** false なら、まだ予定の位置で、実際に測った値ではない */
  readonly measured: boolean;
}

export interface FieldPlace extends FieldPoint {
  readonly name: string;
}

/** 長さはすべて cm。x は黒板に向かって左の壁から、y は黒板側の壁から、z は一番低い床から */
export interface FieldLayout {
  readonly width: number;
  readonly depth: number;
  readonly temperature: number;
  readonly speakers: Readonly<Record<SpeakerId, FieldPoint>>;
  readonly reference: FieldPoint;
  readonly places: readonly FieldPlace[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isShortText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_TEXT;
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isSoundKind(value: unknown): value is SoundKind {
  return isOneOf(SOUND_KINDS, value);
}

function isSpeakerHearing(value: unknown): value is SpeakerHearing {
  return (
    isObject(value) &&
    isSpeakerId(value.id) &&
    isFiniteNumber(value.heard) &&
    isFiniteNumber(value.total) &&
    isFiniteNumber(value.ratioDb)
  );
}

export function isRecordingSummary(value: unknown): value is RecordingSummary {
  return (
    isObject(value) &&
    isFiniteNumber(value.durationSec) &&
    isFiniteNumber(value.sampleRate) &&
    isFiniteNumber(value.channels) &&
    isFiniteNumber(value.peakDb) &&
    isFiniteNumber(value.clippedSamples) &&
    isFiniteNumber(value.gaps) &&
    (value.hearing === null ||
      (Array.isArray(value.hearing) &&
        value.hearing.length <= SPEAKER_IDS.length &&
        value.hearing.every(isSpeakerHearing)))
  );
}

export function isRecorderInfo(value: unknown): value is RecorderInfo {
  return (
    isObject(value) &&
    isShortText(value.deviceId) &&
    value.deviceId.length > 0 &&
    isShortText(value.name) &&
    isOneOf(RECORDER_ROLES, value.role) &&
    isOneOf(RECORDER_STATES, value.state) &&
    (value.runId === null || isShortText(value.runId)) &&
    (value.detail === null || isShortText(value.detail))
  );
}

export function isRunRequest(value: unknown): value is RunRequest {
  return (
    isObject(value) &&
    isShortText(value.step) &&
    isShortText(value.label) &&
    isSoundKind(value.sound) &&
    (value.sound === "sweep" ? isSpeakerId(value.speakerId) : value.speakerId === null) &&
    isFiniteNumber(value.durationSec) &&
    value.durationSec > 0 &&
    value.durationSec <= MAX_RUN_SEC &&
    Number.isInteger(value.placeCount) &&
    (value.placeCount as number) >= 0 &&
    (value.placeCount as number) <= MAX_PLACES
  );
}

function isRunResult(value: unknown): value is RunResult {
  return (
    isObject(value) &&
    isShortText(value.name) &&
    isOneOf(RECORDER_ROLES, value.role) &&
    isRecordingSummary(value.summary)
  );
}

export function isRun(value: unknown): value is Run {
  return (
    isRunRequest(value) &&
    isObject(value) &&
    isShortText(value.id) &&
    isFiniteNumber(value.number) &&
    isFiniteNumber(value.createdAtServerMs) &&
    Array.isArray(value.expected) &&
    value.expected.every(isShortText) &&
    (value.startAtServerMs === null || isFiniteNumber(value.startAtServerMs)) &&
    (value.stopAtServerMs === null || isFiniteNumber(value.stopAtServerMs)) &&
    typeof value.cancelled === "boolean" &&
    isObject(value.results) &&
    Object.values(value.results).every(isRunResult)
  );
}

function isPoint(value: unknown): value is FieldPoint {
  return (
    isObject(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.z) &&
    typeof value.measured === "boolean"
  );
}

export function isFieldLayout(value: unknown): value is FieldLayout {
  if (!isObject(value)) return false;
  const { speakers, places } = value;
  return (
    isFiniteNumber(value.width) &&
    value.width > 0 &&
    isFiniteNumber(value.depth) &&
    value.depth > 0 &&
    isFiniteNumber(value.temperature) &&
    isObject(speakers) &&
    SPEAKER_IDS.every((id) => isPoint(speakers[id])) &&
    isPoint(value.reference) &&
    Array.isArray(places) &&
    places.length <= MAX_PLACES &&
    places.every((p) => isPoint(p) && isShortText((p as unknown as FieldPlace).name))
  );
}

export function createRun(
  request: RunRequest,
  params: {
    readonly id: string;
    readonly number: number;
    readonly nowServerMs: number;
    readonly expected: readonly string[];
  },
): Run {
  return {
    step: request.step,
    label: request.label,
    sound: request.sound,
    speakerId: request.speakerId,
    durationSec: request.durationSec,
    placeCount: request.placeCount,
    id: params.id,
    number: params.number,
    createdAtServerMs: params.nowServerMs,
    expected: params.expected,
    startAtServerMs: null,
    stopAtServerMs: null,
    cancelled: false,
    results: {},
  };
}

export type RunPhase = "arming" | "countdown" | "running" | "finished" | "cancelled";

export function getRunPhase(run: Run, serverNowMs: number): RunPhase {
  if (run.cancelled) return "cancelled";
  if (run.startAtServerMs === null || run.stopAtServerMs === null) return "arming";
  if (serverNowMs < run.startAtServerMs) return "countdown";
  return serverNowMs < run.stopAtServerMs ? "running" : "finished";
}

export function isRunActive(run: Run, serverNowMs: number): boolean {
  const phase = getRunPhase(run, serverNowMs);
  return phase === "arming" || phase === "countdown" || phase === "running";
}

/** まだ録音を始めていない端末の deviceId。切断した端末も含む */
export function findWaitingRecorders(
  run: Run,
  recorders: readonly RecorderInfo[],
): readonly string[] {
  return run.expected.filter(
    (id) =>
      !recorders.some(
        (r) => r.deviceId === id && r.runId === run.id && r.state === "recording",
      ),
  );
}

export function startRun(run: Run, startAtServerMs: number): Run {
  return {
    ...run,
    startAtServerMs,
    stopAtServerMs: startAtServerMs + run.durationSec * 1000,
  };
}

export function getPlacesDurationSec(placeCount: number): number {
  return placeCount * (STAY_SEC + MOVE_SEC) - MOVE_SEC;
}

export interface PlaceProgress {
  /** 0 から始まる場所の番号。移動中は、次の場所 */
  readonly index: number;
  readonly moving: boolean;
  readonly remainingSec: number;
}

/** 音が鳴り始めてからの秒数から、移動端末がいるべき場所を求める */
export function getPlaceProgress(elapsedSec: number, placeCount: number): PlaceProgress | null {
  if (placeCount <= 0) return null;
  const elapsed = Math.max(0, elapsedSec);
  if (elapsed >= getPlacesDurationSec(placeCount)) return null;
  const cycle = STAY_SEC + MOVE_SEC;
  const index = Math.floor(elapsed / cycle);
  const inCycle = elapsed - index * cycle;
  return inCycle < STAY_SEC
    ? { index, moving: false, remainingSec: STAY_SEC - inCycle }
    : { index: index + 1, moving: true, remainingSec: cycle - inCycle };
}

export function createDefaultLayout(width = 750, depth = 2000): FieldLayout {
  const wall = 30;
  const at = (x: number, y: number, z: number): FieldPoint => ({
    x: Math.round(x),
    y: Math.round(y),
    z,
    measured: false,
  });
  const place = (name: string, x: number, y: number): FieldPlace => ({
    ...at(x * width, y * depth, 70),
    name,
  });
  const middle = place("中央の席", 0.4, 0.4);
  return {
    width,
    depth,
    temperature: 20,
    speakers: {
      1: at(wall, wall, 150),
      2: at(width - wall, wall, 150),
      3: at(wall, depth - wall, 150),
      4: at(width - wall, depth - wall, 150),
    },
    reference: at(width / 2, depth / 2, 70),
    places: [
      place("前の左寄り", 0.2, 0.15),
      place("前の右寄り", 0.8, 0.15),
      middle,
      { ...middle, name: "中央の席のすぐ隣", x: middle.x + 60 },
      place("左の壁際", 0.08, 0.65),
      place("後ろの右寄り", 0.8, 0.85),
      place("後ろの左寄り", 0.2, 0.85),
      place("もう一度、前の左寄り", 0.2, 0.15),
    ],
  };
}

/** analysis/locate.py の --room にそのまま渡せる形。スピーカーと基準端末の位置を持つ */
export function toRoomJson(layout: FieldLayout, runs: readonly Run[]): object {
  const point = (p: FieldPoint) => [p.x, p.y, p.z];
  const unmeasured = [
    ...SPEAKER_IDS.filter((id) => !layout.speakers[id].measured).map((id) => `スピーカー ${id}`),
    ...(layout.reference.measured ? [] : ["基準端末"]),
    ...layout.places.flatMap((p, i) => (p.measured ? [] : [`場所 ${i + 1}`])),
  ];
  return {
    speakers: Object.fromEntries(SPEAKER_IDS.map((id) => [id, point(layout.speakers[id])])),
    reference: point(layout.reference),
    places: layout.places.map((p) => ({ name: p.name, position: point(p) })),
    temperature: layout.temperature,
    roomSize: [layout.width, layout.depth],
    unmeasured,
    runs,
  };
}

/** 例: 03_席ごとの誤差_移動_Pixel 10.wav */
export function getRecordingFileName(run: { number: number; label: string }, role: RecorderRole, name: string): string {
  const safe = (text: string) => text.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").trim();
  const parts = [String(run.number).padStart(2, "0"), safe(run.label), RECORDER_ROLE_LABELS[role], safe(name)];
  return `${parts.filter((p) => p.length > 0).join("_")}.wav`;
}
