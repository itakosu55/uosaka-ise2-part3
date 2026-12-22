import { env, exports } from "cloudflare:workers";
import { Link } from "react-router";
import { verifyRoomToken } from "~/lib/auth";
import type { MeasurementRecord } from "~/lib/protocol";
import type { Route } from "./+types/home";

export function meta({}: Route.MetaArgs) {
  return [
    { title: "受信一覧 | 音響位置計測" },
    { name: "description", content: "phyphox からの送信受信確認ページ" },
  ];
}

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const token = url.searchParams.get("token");
  const auth = await verifyRoomToken(env.ROOM_TOKEN, token);

  if (auth === "unconfigured") {
    throw new Response("ROOM_TOKEN が設定されていません。", { status: 503 });
  }
  if (auth === "unauthorized") {
    throw new Response("トークンが不正です。", { status: 401 });
  }

  const id = exports.Classroom.idFromName("main");
  const stub = exports.Classroom.get(id);
  const res = await stub.fetch("https://classroom.internal/measurements?limit=20");
  if (!res.ok) {
    throw new Response("受信履歴の取得に失敗しました。", { status: 500 });
  }

  const data = (await res.json()) as { measurements: MeasurementRecord[] };
  return {
    token: token ?? "",
    measurements: data.measurements,
  };
}

function formatJst(ms: number): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(ms));
}

export default function Home({ loaderData }: Route.ComponentProps) {
  const encodedToken = encodeURIComponent(loaderData.token);

  return (
    <main className="mx-auto max-w-3xl px-4 py-6">
      <header className="mb-6 flex flex-col gap-3 border-b border-slate-200 pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-900">受信一覧（直近 20 件）</h1>
          <p className="mt-1 text-sm text-slate-600">
            phyphox からの HTTP POST 受信を確認する画面です（新しい順）。
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            to={`/speaker?token=${encodedToken}`}
            className="rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white"
          >
            スピーカー画面
          </Link>
          <a
            href={`/experiment.phyphox?token=${encodedToken}`}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800"
          >
            実験ファイル XML
          </a>
        </div>
      </header>

      {loaderData.measurements.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-600">
          まだデータを受信していません。
        </p>
      ) : (
        <ul className="space-y-3">
          {loaderData.measurements.map((item) => (
            <li
              key={item.id}
              className="rounded-lg border border-slate-200 bg-white p-4 shadow-xs"
            >
              <div className="mb-2 flex items-center justify-between text-xs text-slate-500">
                <span className="font-mono font-semibold text-slate-700">#{item.id}</span>
                <time dateTime={new Date(item.receivedAtMs).toISOString()}>
                  {formatJst(item.receivedAtMs)} JST
                </time>
              </div>
              <pre className="overflow-x-auto rounded bg-slate-50 p-2 text-xs text-slate-800">
                {item.payloadJson}
              </pre>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
