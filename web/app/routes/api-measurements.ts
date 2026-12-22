import { env, exports } from "cloudflare:workers";
import { createAuthErrorResponse, verifyRoomToken } from "~/lib/auth";
import { MAX_MEASUREMENT_BYTES, validateMeasurementBytes } from "~/lib/protocol";
import type { Route } from "./+types/api-measurements";

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: "POST のみ受け付けます" }), {
    status: 405,
    headers: {
      Allow: "POST",
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

/**
 * Content-Length を信用せず、ストリームを実際に読みながら上限バイト数を検査する。
 */
async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: "too_large" }> {
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

export function loader(_args: Route.LoaderArgs) {
  return methodNotAllowed();
}

export async function action({ request }: Route.ActionArgs) {
  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  const url = new URL(request.url);
  const auth = await verifyRoomToken(env.ROOM_TOKEN, url.searchParams.get("token"));
  if (auth !== "ok") {
    return createAuthErrorResponse(auth);
  }

  const bodyResult = await readBodyWithLimit(request, MAX_MEASUREMENT_BYTES);
  if (!bodyResult.ok) {
    return new Response(
      JSON.stringify({ error: "リクエストボディが 64 KB を超えています" }),
      {
        status: 413,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
    );
  }

  const validation = validateMeasurementBytes(bodyResult.bytes, MAX_MEASUREMENT_BYTES);
  if (!validation.ok) {
    const status = validation.reason === "too_large" ? 413 : 400;
    const message =
      validation.reason === "too_large"
        ? "リクエストボディが 64 KB を超えています"
        : "有効な JSON オブジェクトを送信してください";
    return new Response(JSON.stringify({ error: message }), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  }

  const id = exports.Classroom.idFromName("main");
  const stub = exports.Classroom.get(id);
  const res = await stub.fetch("https://classroom.internal/measurements", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: validation.payloadJson,
  });

  const data = await res.text();
  return new Response(data, {
    status: res.status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
