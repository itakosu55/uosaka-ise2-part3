const textEncoder = new TextEncoder();

export type TokenCheckResult = "ok" | "unauthorized" | "unconfigured";

/**
 * 長さの違いで例外を投げない定数時間比較。
 * 事前に SHA-256 ダイジェスト (固定 32 バイト) にしてから全バイトを比較する。
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

export async function verifyRoomToken(
  configuredToken: string | undefined,
  providedToken: string | null,
): Promise<TokenCheckResult> {
  if (!configuredToken || configuredToken.length === 0) {
    return "unconfigured";
  }
  if (!providedToken || providedToken.length === 0) {
    return "unauthorized";
  }
  const matched = await constantTimeEqual(configuredToken, providedToken);
  return matched ? "ok" : "unauthorized";
}

export function createAuthErrorResponse(result: Exclude<TokenCheckResult, "ok">): Response {
  if (result === "unconfigured") {
    return new Response(
      JSON.stringify({ error: "ROOM_TOKEN が設定されていません" }),
      {
        status: 503,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      },
    );
  }
  return new Response(
    JSON.stringify({ error: "トークンが不正です" }),
    {
      status: 401,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    },
  );
}

export function isSameHostOrigin(originHeader: string | null, requestUrl: URL): boolean {
  if (originHeader === null) {
    return true;
  }
  try {
    const originUrl = new URL(originHeader);
    return originUrl.host === requestUrl.host;
  } catch {
    return false;
  }
}
