import { env } from "cloudflare:workers";
import { useState } from "react";
import { HostView } from "~/field/host-view";
import { Card } from "~/field/parts";
import { RecorderView } from "~/field/recorder-view";
import { verifyRoomToken } from "~/lib/auth";
import type { Route } from "./+types/field";

export function meta({}: Route.MetaArgs) {
  return [{ title: "現地検証 | 音響位置計測" }];
}

export async function loader({ request }: Route.LoaderArgs) {
  const token = new URL(request.url).searchParams.get("token");
  const auth = await verifyRoomToken(env.ROOM_TOKEN, token);
  if (auth !== "ok") {
    throw new Response(null, { status: auth === "unconfigured" ? 503 : 401 });
  }
  return { token: token ?? "" };
}

const CHOICES = [
  { view: "host", title: "進行役", help: "手順を見ながら、測定の開始と結果の確認をします。1 台だけ" },
  { view: "recorder", title: "録音端末", help: "マイクで録音します。基準と移動の 2 台以上" },
] as const;

export default function Field({ loaderData: { token } }: Route.ComponentProps) {
  const [view, setView] = useState<"host" | "recorder" | null>(null);
  const card = "block w-full rounded-xl border border-slate-300 bg-white p-4 text-left";
  return (
    <main className="mx-auto max-w-2xl space-y-4 px-4 py-5">
      <h1 className="text-xl font-bold">現地検証</h1>
      {view === "host" && <HostView token={token} />}
      {view === "recorder" && <RecorderView token={token} />}
      {view === null && (
        <Card title="この端末の役割を選んでください">
          {CHOICES.map((c) => (
            <button key={c.view} type="button" className={card} onClick={() => setView(c.view)}>
              <b>{c.title}</b>
              <span className="mt-1 block text-sm text-slate-600">{c.help}</span>
            </button>
          ))}
          <a href={`/speaker?token=${encodeURIComponent(token)}`} className={card}>
            <b>スピーカー</b>
            <span className="mt-1 block text-sm text-slate-600">
              音を鳴らします。1〜4 の番号を選んで 4 台
            </span>
          </a>
        </Card>
      )}
    </main>
  );
}
