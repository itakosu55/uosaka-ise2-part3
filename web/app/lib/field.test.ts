import { describe, expect, it } from "vitest";
import {
  MAX_PLACES,
  MAX_RUN_SEC,
  createDefaultLayout,
  createRun,
  findWaitingRecorders,
  getPlaceProgress,
  getPlacesDurationSec,
  getRecordingFileName,
  getRunPhase,
  isFieldLayout,
  isRun,
  isRunRequest,
  startRun,
  toRoomJson,
  type RecorderInfo,
  type RunRequest,
} from "./field";
import { parseClientMessage, parseServerMessage } from "./protocol";

const request: RunRequest = {
  step: "reach",
  label: "音が届くか",
  sound: "chirp",
  speakerId: null,
  durationSec: 30,
  placeCount: 0,
};
const run = createRun(request, { id: "r1", number: 3, nowServerMs: 1000, expected: ["a", "b"] });
const recorder = (deviceId: string, change: Partial<RecorderInfo> = {}): RecorderInfo => ({
  deviceId,
  name: deviceId,
  role: "moving",
  state: "recording",
  runId: "r1",
  detail: null,
  ...change,
});

describe("測定の進み方", () => {
  it("始める前から終わりまでの段階を区別する", () => {
    expect(getRunPhase(run, 5000)).toBe("arming");
    const started = startRun(run, 10_000);
    expect(getRunPhase(started, 9_999)).toBe("countdown");
    expect(getRunPhase(started, 10_000)).toBe("running");
    expect(getRunPhase(started, 39_999)).toBe("running");
    expect(getRunPhase(started, 40_000)).toBe("finished");
    expect(getRunPhase({ ...started, cancelled: true }, 20_000)).toBe("cancelled");
  });

  it("全端末がこの測定の録音を始めるまで待つ", () => {
    expect(findWaitingRecorders(run, [recorder("a"), recorder("b")])).toEqual([]);
    // 切断した端末、前の測定の端末、まだ録音していない端末を待つ
    expect(findWaitingRecorders(run, [recorder("a")])).toEqual(["b"]);
    expect(findWaitingRecorders(run, [recorder("a"), recorder("b", { runId: "r0" })])).toEqual(["b"]);
    expect(findWaitingRecorders(run, [recorder("a"), recorder("b", { state: "ready" })])).toEqual(["b"]);
    // 後から加わった端末は待たない
    expect(
      findWaitingRecorders(run, [recorder("a"), recorder("b"), recorder("c", { state: "ready" })]),
    ).toEqual([]);
  });

  it("移動端末がいるべき場所を求める", () => {
    expect(getPlaceProgress(0, 3)).toEqual({ index: 0, moving: false, remainingSec: 20 });
    expect(getPlaceProgress(20, 3)).toEqual({ index: 1, moving: true, remainingSec: 15 });
    expect(getPlaceProgress(35, 3)).toEqual({ index: 1, moving: false, remainingSec: 20 });
    expect(getPlaceProgress(89, 3)).toEqual({ index: 2, moving: false, remainingSec: 1 });
    expect(getPlaceProgress(90, 3)).toBeNull();
    expect(getPlaceProgress(5, 0)).toBeNull();
  });

  it("場所を最大まで増やしても、再生時間の上限を超えない", () => {
    expect(getPlacesDurationSec(MAX_PLACES)).toBeLessThanOrEqual(MAX_RUN_SEC);
    expect(getPlacesDurationSec(MAX_PLACES + 1)).toBeGreaterThan(MAX_RUN_SEC);
  });
});

describe("データの検証", () => {
  it("測定の指示を検証する", () => {
    expect(isRunRequest(request)).toBe(true);
    expect(isRunRequest({ ...request, durationSec: MAX_RUN_SEC + 1 })).toBe(false);
    expect(isRunRequest({ ...request, durationSec: -15 })).toBe(false);
    expect(isRunRequest({ ...request, sound: "noise" })).toBe(false);
    // 試験音は、鳴らすスピーカーが必要
    expect(isRunRequest({ ...request, sound: "sweep" })).toBe(false);
    expect(isRunRequest({ ...request, sound: "sweep", speakerId: 2 })).toBe(true);
    expect(isRunRequest({ ...request, speakerId: 2 })).toBe(false);
  });

  it("保存した測定と配置は、JSON にしてから読み戻せる", () => {
    const layout = createDefaultLayout();
    expect(isRun(JSON.parse(JSON.stringify(startRun(run, 5))))).toBe(true);
    expect(isFieldLayout(JSON.parse(JSON.stringify(layout)))).toBe(true);
    expect(isFieldLayout({ ...layout, reference: { x: 1, y: 2 } })).toBe(false);
  });

  it("端末とサーバーのメッセージを受理する", () => {
    const message = { type: "recorder", recorder: recorder("a"), summary: null };
    expect(parseClientMessage(JSON.stringify(message))).toEqual(message);
    expect(parseClientMessage(JSON.stringify({ ...message, recorder: { deviceId: "a" } }))).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: "prepare", request }))).toEqual({
      type: "prepare",
      request,
    });
    const state = {
      type: "state",
      playback: {
        runId: "r1",
        playing: true,
        startAtServerMs: 1,
        durationSec: 24,
        stopAtServerMs: 2,
        updatedAtServerMs: 0,
        sound: "sweep",
        sweepSpeakerId: 4,
      },
      speakers: [],
      field: { recorders: [recorder("a")], runs: [run], layout: createDefaultLayout() },
    };
    expect(parseServerMessage(JSON.stringify(state))).toEqual(state);
    expect(parseServerMessage(JSON.stringify({ ...state, field: undefined }))).toBeNull();
  });
});

describe("保存するファイル", () => {
  it("解析スクリプトが読む形で、実測していない位置を区別して書き出す", () => {
    const layout = createDefaultLayout(750, 2000);
    const json = toRoomJson(
      { ...layout, reference: { x: 370, y: 990, z: 71, measured: true } },
      [run],
    ) as Record<string, unknown>;
    expect(json.reference).toEqual([370, 990, 71]);
    expect(json.speakers).toMatchObject({ 1: [30, 30, 150], 4: [720, 1970, 150] });
    expect(json.unmeasured).toContain("スピーカー 1");
    expect(json.unmeasured).not.toContain("基準端末");
    expect(json.runs).toHaveLength(1);
  });

  it("ファイル名に使えない文字を取り除く", () => {
    expect(getRecordingFileName({ number: 3, label: "席 A/B" }, "moving", "Pixel 10")).toBe(
      "03_席 A B_移動_Pixel 10.wav",
    );
  });
});
