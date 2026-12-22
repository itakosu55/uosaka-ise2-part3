import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  RECORDER_ROLES,
  RECORDER_ROLE_LABELS,
  createDefaultLayout,
  getPlaceProgress,
  isRunActive,
  type RecorderRole,
} from "~/lib/field";
import {
  createWavFile,
  deleteRecording,
  listRecordings,
  saveRecording,
  type StoredRecording,
} from "~/lib/recording-store";
import { ClassroomClient, useClassroom, useServerNow, useWakeLock } from "./client";
import { Mic } from "./mic";
import { Button, Card, Notice, RoomMap, RunProgress, SummaryView, downloadFile } from "./parts";
import { FieldRecorder } from "./recorder";

const ROLE_HELP: Record<RecorderRole, string> = {
  reference: "部屋の中央に固定します",
  moving: "合図に合わせて席を移ります",
  extra: "別の席に置いたままにします",
};

function getDeviceId(): string {
  const known = localStorage.getItem("field-device-id");
  if (known) return known;
  const id = crypto.randomUUID();
  localStorage.setItem("field-device-id", id);
  return id;
}

export function RecorderView({ token }: { token: string }) {
  const [role, setRole] = useState<RecorderRole>("moving");
  const [name, setName] = useState("");
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState<{ client: ClassroomClient; recorder: FieldRecorder; mic: Mic } | null>(null);

  useEffect(() => setName(localStorage.getItem("field-device-name") ?? ""), []);

  const join = async () => {
    setOpening(true);
    setError(null);
    try {
      const mic = await Mic.open();
      localStorage.setItem("field-device-name", name.trim());
      const recorder: FieldRecorder = new FieldRecorder(
        mic,
        { deviceId: getDeviceId(), name: name.trim(), role },
        () => client,
      );
      const client: ClassroomClient = new ClassroomClient(token, () => recorder.createMessage());
      client.open();
      setActive({ client, recorder, mic });
      void navigator.storage?.persist?.();
    } catch (cause) {
      const denied = cause instanceof DOMException && cause.name === "NotAllowedError";
      setError(
        denied
          ? "マイクが許可されていません。ブラウザーの設定で許可してから、もう一度押してください。"
          : `マイクを使えません（${cause instanceof Error ? cause.message : "原因不明"}）`,
      );
    } finally {
      setOpening(false);
    }
  };

  const leave = () => {
    active?.recorder.dispose();
    active?.client.close();
    setActive(null);
  };

  if (active) return <ActiveRecorder {...active} onLeave={leave} />;

  return (
    <>
      <Card title="録音端末として参加">
        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm">役割</legend>
          {RECORDER_ROLES.map((r) => (
            <label key={r} className="flex min-h-11 items-center gap-3 rounded-lg border border-slate-300 px-3 py-2 text-sm">
              <input type="radio" name="role" checked={role === r} onChange={() => setRole(r)} />
              <span>
                <b>{RECORDER_ROLE_LABELS[r]}</b>　{ROLE_HELP[r]}
              </span>
            </label>
          ))}
        </fieldset>
        <label className="block text-sm">
          端末の名前（例: Pixel 10）
          <input
            value={name}
            maxLength={30}
            onChange={(e) => setName(e.target.value)}
            className="mt-1 block min-h-11 w-full rounded-lg border border-slate-400 px-3 text-base"
          />
        </label>
        <Button kind="main" disabled={opening || name.trim() === ""} onClick={() => void join()}>
          マイクを許可して参加
        </Button>
        {error && <Notice kind="error">{error}</Notice>}
      </Card>
      <RecordingList refreshKey="" />
    </>
  );
}

function ActiveRecorder({
  client,
  recorder,
  mic,
  onLeave,
}: {
  client: ClassroomClient;
  recorder: FieldRecorder;
  mic: Mic;
  onLeave: () => void;
}) {
  const { connected, field } = useClassroom(client);
  const { info, levelDb, channels, sampleRate, lastSummary } = useSyncExternalStore(
    recorder.subscribe,
    recorder.getSnapshot,
    recorder.getSnapshot,
  );
  const now = useServerNow(client);
  const awake = useWakeLock();
  // 進行役が配置を変えるまでは、予定の配置を使う
  const layout = field.layout ?? createDefaultLayout();
  const run = field.runs[0] ?? null;
  const synced = now !== null;

  // 時計合わせが済む前に測定が始まっていることがあるので、済んだときにも合わせる
  useEffect(() => recorder.follow(run), [recorder, run, synced]);

  const isActive = run !== null && now !== null && isRunActive(run, now);
  // 音が止まってから録音を閉じて保存するまで、数秒かかる
  const isSaving = !isActive && (info.state === "recording" || info.state === "saving");
  const place =
    isActive && run.startAtServerMs !== null
      ? getPlaceProgress((now - run.startAtServerMs) / 1000, run.placeCount)
      : null;
  const highlight = isActive && run.placeCount > 0 ? (place?.index ?? 0) : null;

  // 画面を見ていなくても移動の合図が分かるよう、振動でも知らせる
  const moving = place?.moving ?? false;
  useEffect(() => {
    if (moving && info.role === "moving") navigator.vibrate?.(400);
  }, [moving, info.role]);

  return (
    <>
      {!connected && <Notice kind="error">サーバーにつながっていません。つなぎ直しています。</Notice>}
      {info.detail && <Notice kind="error">{info.detail}</Notice>}
      {!awake && <Notice kind="warn">画面が消えると録音が止まります。端末の自動ロックを切ってください。</Notice>}
      {mic.warnings.map((w) => (
        <Notice key={w} kind="warn">
          {w}
        </Notice>
      ))}

      {isActive ? (
        <RunProgress run={run} now={now} layout={layout} recorders={field.recorders} />
      ) : (
        <div className="rounded-xl bg-slate-800 p-4 text-white">
          <p className="text-2xl font-bold">
            {isSaving ? "保存しています" : info.state === "saved" ? "録音できました" : "待機中"}
          </p>
          <p className="mt-1 text-sm">進行役が始めると、自動で録音します。この画面を開いたままにしてください。</p>
        </div>
      )}

      {info.state === "saved" && lastSummary && !isActive && (
        <Card title="直前の録音">
          <SummaryView summary={lastSummary} />
        </Card>
      )}

      <Card title={`${RECORDER_ROLE_LABELS[info.role]}: ${info.name}`}>
        <div>
          <p className="mb-1 text-sm">
            マイクの音量 {levelDb} dB・マイク {channels} つ・{sampleRate} Hz
          </p>
          <div className="h-3 overflow-hidden rounded-full bg-slate-200">
            <div
              className={`h-full ${levelDb > -3 ? "bg-red-600" : "bg-emerald-600"}`}
              style={{ width: `${Math.max(0, Math.min(100, ((levelDb + 80) / 80) * 100))}%` }}
            />
          </div>
        </div>
        <Button disabled={isActive || isSaving} onClick={onLeave}>
          退出（役割を変える）
        </Button>
      </Card>

      {info.role === "moving" && (
        <Card title="置く場所">
          <RoomMap layout={layout} highlight={highlight} />
        </Card>
      )}
      <RecordingList refreshKey={`${info.runId}:${info.state}`} busy={isActive || isSaving} />
    </>
  );
}

function RecordingList({ refreshKey, busy = false }: { refreshKey: string; busy?: boolean }) {
  const [recordings, setRecordings] = useState<readonly StoredRecording[]>([]);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      setRecordings(await listRecordings());
    } catch {
      setError("このブラウザーでは録音を保存できません。シークレットモードなら、通常のモードで開いてください。");
    }
  }, []);
  useEffect(() => void refresh(), [refresh, refreshKey]);

  const exportFile = async (recording: StoredRecording) => {
    try {
      downloadFile(await createWavFile(recording), recording.fileName);
      await saveRecording({ ...recording, exported: true });
      await refresh();
    } catch {
      setError("ファイルを作れませんでした。空き容量を確認してください。");
    }
  };
  const remove = async (recording: StoredRecording) => {
    if (!window.confirm(`「${recording.fileName}」を削除しますか？元に戻せません。`)) return;
    await deleteRecording(recording.id);
    await refresh();
  };

  return (
    <Card title="この端末の録音">
      <p className="text-sm">
        録音はブラウザーの中にあります。<b>実験が終わったら、必ず「ファイルに保存」を押してください。</b>
      </p>
      {error && <Notice kind="error">{error}</Notice>}
      {recordings.length === 0 && <p className="text-sm text-slate-600">まだ録音はありません。</p>}
      <ul className="divide-y divide-slate-200">
        {recordings.map((r) => (
          <li key={r.id} className="space-y-2 py-3">
            <p className="text-sm font-bold break-all">{r.fileName}</p>
            <p className="text-xs text-slate-600">
              {Math.round(r.frames / r.sampleRate)} 秒
              {r.complete ? "" : "・途中まで"}
              {r.exported ? "・ファイルに保存済み" : "・未保存"}
            </p>
            <div className="flex gap-2">
              <Button kind={r.exported ? "plain" : "main"} disabled={busy} onClick={() => void exportFile(r)}>
                ファイルに保存
              </Button>
              <Button disabled={busy} onClick={() => void remove(r)}>
                削除
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
