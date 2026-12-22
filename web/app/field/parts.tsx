import type { ReactNode } from "react";
import {
  RECORDER_ROLE_LABELS,
  STAY_SEC,
  findWaitingRecorders,
  getPlaceProgress,
  getRunPhase,
  type FieldLayout,
  type RecorderInfo,
  type RecordingSummary,
  type Run,
} from "~/lib/field";
import { isHeard } from "~/lib/hearing";

export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
      <h2 className="text-base font-bold">{title}</h2>
      {children}
    </section>
  );
}

const BUTTON_COLORS = {
  main: "bg-emerald-700 text-white disabled:bg-slate-300 disabled:text-slate-600",
  stop: "bg-rose-700 text-white",
  plain: "border border-slate-300 bg-white text-slate-900 disabled:text-slate-400",
};

export function Button({
  kind = "plain",
  disabled,
  onClick,
  children,
}: {
  kind?: keyof typeof BUTTON_COLORS;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`min-h-11 rounded-lg px-4 py-2 text-sm font-bold ${BUTTON_COLORS[kind]}`}
    >
      {children}
    </button>
  );
}

export function Notice({ kind, children }: { kind: "error" | "warn"; children: ReactNode }) {
  const color =
    kind === "error"
      ? "border-red-300 bg-red-50 text-red-900"
      : "border-amber-300 bg-amber-50 text-amber-900";
  return (
    <p role="alert" className={`rounded-lg border p-3 text-sm ${color}`}>
      {children}
    </p>
  );
}

/** 測定の進み具合。離れた場所からも読めるよう、大きく表示する */
export function RunProgress({
  run,
  now,
  layout,
  recorders,
}: {
  run: Run;
  now: number;
  layout: FieldLayout;
  recorders: readonly RecorderInfo[];
}) {
  const phase = getRunPhase(run, now);
  const { startAtServerMs, stopAtServerMs } = run;
  let headline = "";
  let detail = "";
  if (phase === "arming") {
    const waiting = findWaitingRecorders(run, recorders).map(
      (id) => recorders.find((r) => r.deviceId === id)?.name ?? "切断した端末",
    );
    headline = "録音の開始を待っています";
    detail = waiting.length > 0 ? `まだの端末: ${waiting.join("、")}` : "";
  } else if (phase === "countdown" && startAtServerMs !== null) {
    headline = `まもなく始まります（${Math.ceil((startAtServerMs - now) / 1000)}）`;
    detail = run.placeCount > 0 ? `移動端末を場所 1 に置いてください` : "静かに待ってください";
  } else if (phase === "running" && startAtServerMs !== null && stopAtServerMs !== null) {
    const place = getPlaceProgress((now - startAtServerMs) / 1000, run.placeCount);
    const left = `残り ${Math.ceil((stopAtServerMs - now) / 1000)} 秒`;
    if (place) {
      const name = layout.places[place.index]?.name;
      headline = place.moving
        ? `場所 ${place.index + 1} へ移す（${Math.ceil(place.remainingSec)}）`
        : `場所 ${place.index + 1} に置いたまま（${Math.ceil(place.remainingSec)}）`;
      detail = [name, `${place.index + 1} / ${run.placeCount} か所目`, left]
        .filter(Boolean)
        .join("・");
    } else {
      headline = left;
      detail = "端末を動かさないでください";
    }
    const color = place?.moving ? "bg-amber-400 text-slate-950" : "bg-emerald-700 text-white";
    return <Banner label={run.label} headline={headline} detail={detail} color={color} />;
  } else {
    headline = phase === "cancelled" ? "中止しました" : "終わりました";
  }
  return (
    <Banner label={run.label} headline={headline} detail={detail} color="bg-slate-800 text-white" />
  );
}

function Banner(props: { label: string; headline: string; detail: string; color: string }) {
  return (
    <div className={`rounded-xl p-4 ${props.color}`}>
      <p className="text-sm">{props.label}</p>
      <p className="mt-1 text-2xl font-bold tabular-nums">{props.headline}</p>
      {props.detail && <p className="mt-1 text-sm">{props.detail}</p>}
    </div>
  );
}

export function SummaryView({ summary }: { summary: RecordingSummary }) {
  const problems = [
    summary.clippedSamples > 20 && "音が大きすぎて割れています。録音端末をスピーカーから離してください",
    summary.gaps > 0 && `音が ${summary.gaps} 回欠けた可能性があります。ほかのアプリを閉じて、もう一度測ってください`,
    summary.sampleRate < 48000 && `${summary.sampleRate} Hz で録音しました`,
  ].filter((v) => typeof v === "string");
  return (
    <div className="space-y-1 text-sm">
      {summary.hearing ? (
        <ul className="flex flex-wrap gap-2">
          {summary.hearing.map((h) => (
            <li
              key={h.id}
              className={`rounded-lg px-2 py-1 font-bold ${
                isHeard(h) ? "bg-emerald-100 text-emerald-900" : "bg-red-100 text-red-900"
              }`}
            >
              {isHeard(h) ? "○" : "×"} スピーカー {h.id}
{" "}
              <span className="font-normal">
                {h.heard}/{h.total} 回・{h.ratioDb} dB
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="font-bold">録音できました</p>
      )}
      <p className="text-slate-600">
        {summary.durationSec} 秒・マイク {summary.channels} つ・最大 {summary.peakDb} dB
      </p>
      {problems.map((p) => (
        <p key={p} className="font-bold text-red-800">
          {p}
        </p>
      ))}
    </div>
  );
}

export function RunResults({ run }: { run: Run }) {
  const results = Object.entries(run.results);
  if (results.length === 0) return <p className="text-sm text-slate-600">結果はまだありません。</p>;
  return (
    <ul className="space-y-3">
      {results.map(([deviceId, r]) => (
        <li key={deviceId}>
          <p className="mb-1 text-sm font-bold">
            {RECORDER_ROLE_LABELS[r.role]}: {r.name}
          </p>
          <SummaryView summary={r.summary} />
        </li>
      ))}
    </ul>
  );
}

const MAP_WIDTH = 300;
const MAP_PAD = 26;

/** 部屋を上から見た図。黒板が上 */
export function RoomMap({
  layout,
  highlight,
}: {
  layout: FieldLayout;
  /** 強調する場所の番号 (0 から) */
  highlight?: number | null;
}) {
  const scale = MAP_WIDTH / Math.max(layout.width, layout.depth * 0.6);
  const width = layout.width * scale;
  const height = layout.depth * scale;
  const at = (p: { x: number; y: number }) => ({ x: MAP_PAD + p.x * scale, y: MAP_PAD + p.y * scale });
  return (
    <figure className="space-y-2">
      <svg
        viewBox={`0 0 ${width + MAP_PAD * 2} ${height + MAP_PAD * 2}`}
        className="mx-auto block max-h-[32rem] w-full"
        role="img"
        aria-label="スピーカー、基準端末、移動端末を置く場所の配置図"
      >
        <rect x={MAP_PAD} y={MAP_PAD} width={width} height={height} fill="#f8fafc" stroke="#94a3b8" />
        <rect x={MAP_PAD + width * 0.2} y={MAP_PAD - 6} width={width * 0.6} height={6} fill="#166534" />
        <text x={MAP_PAD + width / 2} y={14} textAnchor="middle" fontSize={11} fill="#334155">
          黒板
        </text>
        {Object.entries(layout.speakers).map(([id, p]) => {
          const { x, y } = at(p);
          return (
            <g key={id}>
              <rect x={x - 10} y={y - 10} width={20} height={20} rx={4} fill="#0f172a" />
              <text x={x} y={y + 4} textAnchor="middle" fontSize={12} fill="#fff">
                {id}
              </text>
            </g>
          );
        })}
        <path
          d={`M${at(layout.reference).x - 8} ${at(layout.reference).y}h16m-8 -8v16`}
          stroke="#0f172a"
          strokeWidth={2.5}
        />
        {layout.places.map((p, i) => {
          const { x, y } = at(p);
          const active = highlight === i;
          // 同じ位置をもう一度測る場所が重なるので、少しずらす
          const shift = layout.places.slice(0, i).some((q) => q.x === p.x && q.y === p.y) ? 14 : 0;
          return (
            <g key={i}>
              <circle
                cx={x + shift}
                cy={y + shift}
                r={active ? 14 : 9}
                fill={active ? "#f59e0b" : "#1d4ed8"}
              />
              <text
                x={x + shift}
                y={y + shift + 4}
                textAnchor="middle"
                fontSize={active ? 15 : 11}
                fontWeight="bold"
                fill={active ? "#0f172a" : "#fff"}
              >
                {i + 1}
              </text>
            </g>
          );
        })}
      </svg>
      <figcaption className="text-xs text-slate-600">
        黒い四角: スピーカー、十字: 基準端末、青い丸: 移動端末を置く場所（1 か所 {STAY_SEC} 秒）
      </figcaption>
    </figure>
  );
}

export function downloadFile(file: Blob, name: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // すぐに消すと、保存が始まる前に無効になるブラウザーがある
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
