import { useEffect, useState } from "react";
import {
  MAX_PLACES,
  RECORDER_ROLE_LABELS,
  createDefaultLayout,
  getPlacesDurationSec,
  getRunPhase,
  isRunActive,
  toRoomJson,
  type FieldLayout,
  type FieldPoint,
  type RecorderInfo,
  type Run,
} from "~/lib/field";
import { findDuplicateSpeakerIds, type SpeakerInfo } from "~/lib/protocol";
import { SPEAKER_IDS, type SpeakerId } from "~/lib/signals";
import { ClassroomClient, useClassroom, useServerNow, useWakeLock } from "./client";
import { Button, Card, Notice, RoomMap, RunProgress, RunResults, downloadFile } from "./parts";
import { STEPS, createRunRequest, type Step } from "./steps";

const STATE_LABELS: Record<RecorderInfo["state"], string> = {
  ready: "待機中",
  recording: "録音中",
  saving: "保存中",
  saved: "録音済み",
  error: "エラー",
};

export function HostView({ token }: { token: string }) {
  const [client, setClient] = useState<ClassroomClient | null>(null);
  useEffect(() => {
    const created = new ClassroomClient(token);
    created.open();
    setClient(created);
    return () => created.close();
  }, [token]);
  return client ? <Host client={client} /> : null;
}

function Host({ client }: { client: ClassroomClient }) {
  const { connected, error, speakers, field } = useClassroom(client);
  const now = useServerNow(client);
  useWakeLock();
  const [stepId, setStepId] = useState(STEPS[0]!.id);
  const layout = field.layout ?? createDefaultLayout();
  const run = field.runs[0] ?? null;
  const step = STEPS.find((s) => s.id === stepId) ?? STEPS[0]!;
  const active = run !== null && now !== null && isRunActive(run, now);

  const saveLog = () => {
    const json = JSON.stringify(toRoomJson(layout, field.runs), null, 2);
    downloadFile(new Blob([json], { type: "application/json" }), "room.json");
  };

  return (
    <>
      {!connected && <Notice kind="error">サーバーにつながっていません。つなぎ直しています。</Notice>}
      {error && (
        <div className="flex items-center gap-2">
          <div className="grow">
            <Notice kind="error">{error}</Notice>
          </div>
          <Button onClick={() => client.clearError()}>閉じる</Button>
        </div>
      )}

      {active && (
        <div className="sticky top-2 z-10 space-y-2 rounded-xl bg-white p-2 shadow-lg">
          <RunProgress run={run} now={now} layout={layout} recorders={field.recorders} />
          <div className="flex gap-2">
            <Button kind="stop" onClick={() => client.send({ type: "stop" })}>
              中止
            </Button>
            {getRunPhase(run, now) === "arming" && (
              <Button onClick={() => client.send({ type: "start-now" })}>待たずに始める</Button>
            )}
          </div>
        </div>
      )}

      <Connections speakers={speakers} recorders={field.recorders} />

      <Card title="手順">
        <ol className="grid gap-2">
          {STEPS.map((s, i) => {
            const done = field.runs.some(
              (r) => r.step === s.id && now !== null && getRunPhase(r, now) === "finished",
            );
            return (
              <li key={s.id}>
                <button
                  type="button"
                  aria-current={s.id === step.id ? "step" : undefined}
                  onClick={() => setStepId(s.id)}
                  className={`flex min-h-11 w-full items-center gap-3 rounded-lg border px-3 py-2 text-left text-sm ${
                    s.id === step.id
                      ? "border-slate-900 bg-slate-900 font-bold text-white"
                      : "border-slate-300 bg-white"
                  }`}
                >
                  <span>{i + 1}</span>
                  <span className="grow">{s.title}</span>
                  {done && <span>測定済み</span>}
                </button>
              </li>
            );
          })}
        </ol>
      </Card>

      <StepPanel
        key={step.id}
        step={step}
        layout={layout}
        recorders={field.recorders}
        speakers={speakers}
        lastRun={field.runs.find((r) => r.step === step.id) ?? null}
        now={now}
        disabled={!connected || now === null || active}
        client={client}
      />

      <LayoutEditor
        layout={layout}
        disabled={!connected || active}
        onChange={(next) => client.send({ type: "layout", layout: next })}
      />

      <Card title="実験の記録">
        <p className="text-sm">
          配置、室温、測定の順番と結果を 1 つのファイルに保存します。位置の計算には、このファイルと各端末の録音を使います。
        </p>
        <Button kind="main" onClick={saveLog}>
          記録を保存（room.json）
        </Button>
        <ul className="divide-y divide-slate-200">
          {field.runs.map((r) => (
            <li key={r.id} className="py-3">
              <details>
                <summary className="min-h-8 cursor-pointer text-sm">
                  <b>
                    {String(r.number).padStart(2, "0")} {r.label}
                  </b>{" "}
                  {r.cancelled ? "中止" : `録音 ${Object.keys(r.results).length} 台`}
                </summary>
                <div className="mt-2">
                  <RunResults run={r} />
                </div>
              </details>
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

function Connections({
  speakers,
  recorders,
}: {
  speakers: readonly SpeakerInfo[];
  recorders: readonly RecorderInfo[];
}) {
  const duplicated = findDuplicateSpeakerIds(speakers);
  const count = (role: RecorderInfo["role"]) => recorders.filter((r) => r.role === role).length;
  const problems = [
    duplicated.length > 0 && `スピーカー ${duplicated.join("、")} が 2 台以上あります`,
    count("reference") !== 1 && "基準の録音端末を 1 台だけ参加させてください",
    count("moving") !== 1 && "移動の録音端末を 1 台だけ参加させてください",
  ].filter((v) => typeof v === "string");
  return (
    <Card title="つながっている端末">
      <ul className="grid grid-cols-2 gap-2 text-sm">
        {SPEAKER_IDS.map((id) => {
          const ok = speakers.some((s) => s.speakerId === id);
          return (
            <li
              key={id}
              className={`rounded-lg px-3 py-2 font-bold ${ok ? "bg-emerald-100 text-emerald-900" : "bg-red-100 text-red-900"}`}
            >
              スピーカー {id}: {ok ? "接続" : "なし"}
            </li>
          );
        })}
      </ul>
      <ul className="space-y-1 text-sm">
        {recorders.map((r) => (
          <li key={r.deviceId}>
            <b>
              {RECORDER_ROLE_LABELS[r.role]}: {r.name}
            </b>{" "}
            {STATE_LABELS[r.state]}
            {r.detail && <span className="text-red-800">（{r.detail}）</span>}
          </li>
        ))}
      </ul>
      {problems.map((p) => (
        <Notice key={p} kind="warn">
          {p}
        </Notice>
      ))}
    </Card>
  );
}

function StepPanel({
  step,
  layout,
  recorders,
  speakers,
  lastRun,
  now,
  disabled,
  client,
}: {
  step: Step;
  layout: FieldLayout;
  recorders: readonly RecorderInfo[];
  speakers: readonly SpeakerInfo[];
  lastRun: Run | null;
  now: number | null;
  disabled: boolean;
  client: ClassroomClient;
}) {
  const [speakerId, setSpeakerId] = useState<SpeakerId>(1);
  const [condition, setCondition] = useState(step.conditions?.[0] ?? "");
  const [memo, setMemo] = useState("");
  const unmeasured = step.usesPlaces && !layout.places.every((p) => p.measured);
  const seconds = step.usesPlaces ? getPlacesDurationSec(layout.places.length) : step.durationSec;
  const missing =
    step.sound === "silence"
      ? []
      : (step.sound === "sweep" ? [speakerId] : SPEAKER_IDS).filter(
          (id) => !speakers.some((s) => s.speakerId === id),
        );
  const start = () => {
    client.clearError();
    client.send({
      type: "prepare",
      request: createRunRequest(step, layout, { speakerId, condition, memo }),
    });
  };
  const finished = lastRun !== null && now !== null && !isRunActive(lastRun, now);

  return (
    <Card title={step.title}>
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        {step.instructions.map((text) => (
          <li key={text}>{text}</li>
        ))}
      </ol>

      {step.conditions && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">
            鳴らすスピーカー
            <select
              value={speakerId}
              onChange={(e) => setSpeakerId(Number(e.target.value) as SpeakerId)}
              className="mt-1 block min-h-11 w-full rounded-lg border border-slate-400 bg-white px-3 text-base"
            >
              {SPEAKER_IDS.map((id) => (
                <option key={id} value={id}>
                  スピーカー {id}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm">
            移動端末との距離と条件
            <select
              value={condition}
              onChange={(e) => setCondition(e.target.value)}
              className="mt-1 block min-h-11 w-full rounded-lg border border-slate-400 bg-white px-3 text-base"
            >
              {step.conditions.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
        </div>
      )}

      <label className="block text-sm">
        メモ（なくてもよい。録音のファイル名に入ります）
        <input
          value={memo}
          maxLength={30}
          onChange={(e) => setMemo(e.target.value)}
          className="mt-1 block min-h-11 w-full rounded-lg border border-slate-400 px-3 text-base"
        />
      </label>

      {unmeasured && (
        <Notice kind="warn">
          実測していない場所があります。先に下の「配置」に入力しておくと、誤差を計算できます。
        </Notice>
      )}
      {missing.length > 0 && (
        <Notice kind="warn">スピーカー {missing.join("、")} がつながっていません。</Notice>
      )}
      {recorders.length === 0 && <Notice kind="warn">録音端末がつながっていません。</Notice>}

      <Button
        kind="main"
        disabled={disabled || recorders.length === 0 || (step.usesPlaces && layout.places.length === 0)}
        onClick={start}
      >
        録音して始める（{seconds} 秒）
      </Button>

      <p className="text-sm">
        <b>確認:</b> {step.check}
      </p>
      {finished && !lastRun.cancelled && (
        <div className="rounded-lg bg-slate-50 p-3">
          <p className="mb-2 text-sm font-bold">
            直前の結果: {String(lastRun.number).padStart(2, "0")} {lastRun.label}
          </p>
          <RunResults run={lastRun} />
        </div>
      )}
    </Card>
  );
}

function LayoutEditor({
  layout,
  disabled,
  onChange,
}: {
  layout: FieldLayout;
  disabled: boolean;
  onChange: (layout: FieldLayout) => void;
}) {
  const setPlace = (index: number, change: Partial<FieldLayout["places"][number]>) =>
    onChange({
      ...layout,
      places: layout.places.map((p, i) => (i === index ? { ...p, ...change } : p)),
    });
  return (
    <Card title="配置（単位は cm）">
      <RoomMap layout={layout} />
      <p className="text-sm">
        横は<b>黒板に向かって左の壁</b>から、縦は<b>黒板側の壁</b>から、高さは<b>一番低い床</b>
        から測ります。スピーカーは音の出る穴、録音端末は中心の位置です。はじめの値は予定の位置なので、測った値に直してください。
      </p>
      <fieldset disabled={disabled} className="space-y-4">
        <div className="grid grid-cols-3 gap-2">
          <NumberInput label="部屋の横" value={layout.width} min={1} onCommit={(width) => onChange({ ...layout, width })} />
          <NumberInput label="部屋の縦" value={layout.depth} min={1} onCommit={(depth) => onChange({ ...layout, depth })} />
          <NumberInput label="室温（度）" value={layout.temperature} onCommit={(temperature) => onChange({ ...layout, temperature })} />
        </div>
        {SPEAKER_IDS.map((id) => (
          <PointInput
            key={id}
            title={`スピーカー ${id}`}
            point={layout.speakers[id]}
            onChange={(p) => onChange({ ...layout, speakers: { ...layout.speakers, [id]: p } })}
          />
        ))}
        <PointInput title="基準端末" point={layout.reference} onChange={(reference) => onChange({ ...layout, reference })} />
        {layout.places.map((p, i) => (
          <PointInput key={i} title={`場所 ${i + 1}: ${p.name}`} point={p} onChange={(point) => setPlace(i, point)} />
        ))}
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={layout.places.length >= MAX_PLACES}
            onClick={() =>
              onChange({
                ...layout,
                places: [
                  ...layout.places,
                  { name: "追加した場所", x: layout.width / 2, y: layout.depth / 2, z: 70, measured: false },
                ],
              })
            }
          >
            場所を増やす
          </Button>
          <Button
            disabled={layout.places.length === 0}
            onClick={() => onChange({ ...layout, places: layout.places.slice(0, -1) })}
          >
            最後の場所を減らす
          </Button>
          <Button
            onClick={() => {
              if (window.confirm("入力した位置をすべて、予定の配置に戻しますか？")) {
                onChange(createDefaultLayout(layout.width, layout.depth));
              }
            }}
          >
            部屋の大きさから予定の配置を作り直す
          </Button>
        </div>
      </fieldset>
    </Card>
  );
}

function PointInput({
  title,
  point,
  onChange,
}: {
  title: string;
  point: FieldPoint;
  onChange: (point: FieldPoint) => void;
}) {
  return (
    <div className={`rounded-lg border p-3 ${point.measured ? "border-emerald-600" : "border-slate-300"}`}>
      <div className="mb-2 flex items-center justify-between gap-2 text-sm">
        <b>{title}</b>
        <label className="flex min-h-8 items-center gap-2">
          <input
            type="checkbox"
            checked={point.measured}
            onChange={(e) => onChange({ ...point, measured: e.target.checked })}
          />
          実測した
        </label>
      </div>
      <div className="grid grid-cols-3 gap-2">
        <NumberInput label="横" value={point.x} onCommit={(x) => onChange({ ...point, x })} />
        <NumberInput label="縦" value={point.y} onCommit={(y) => onChange({ ...point, y })} />
        <NumberInput label="高さ" value={point.z} onCommit={(z) => onChange({ ...point, z })} />
      </div>
    </div>
  );
}

/** 入力の途中では送らず、確定したとき (欄を離れたとき) に反映する */
function NumberInput({
  label,
  value,
  min = -Infinity,
  onCommit,
}: {
  label: string;
  value: number;
  min?: number;
  onCommit: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const next = Number(text);
    if (text.trim() === "" || !Number.isFinite(next) || next < min) setText(String(value));
    else if (next !== value) onCommit(next);
  };
  return (
    <label className="text-sm">
      {label}
      <input
        value={text}
        inputMode="decimal"
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        className="mt-1 block min-h-11 w-full rounded-lg border border-slate-400 bg-white px-2 text-base tabular-nums"
      />
    </label>
  );
}
