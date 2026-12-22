import { describe, expect, it } from "vitest";
import {
  constantTimeEqual,
  isSameHostOrigin,
  verifyRoomToken,
} from "./auth";
import { buildPhyphoxExperimentXml, escapeXml } from "./phyphox";
import {
  MAX_MEASUREMENT_BYTES,
  parseClientMessage,
  parseServerMessage,
  validateMeasurementBytes,
} from "./protocol";

describe("protocol validation", () => {
  it("正当なクライアントメッセージを受理する", () => {
    expect(
      parseClientMessage(JSON.stringify({ type: "join", speakerId: 2, channel: "right" })),
    ).toEqual({ type: "join", speakerId: 2, channel: "right" });

    expect(
      parseClientMessage(JSON.stringify({ type: "ping", id: 1, t0: 123.45 })),
    ).toEqual({ type: "ping", id: 1, t0: 123.45 });

    expect(parseClientMessage(JSON.stringify({ type: "start", durationSec: 30 }))).toEqual({
      type: "start",
      durationSec: 30,
    });

    expect(parseClientMessage(JSON.stringify({ type: "stop" }))).toEqual({ type: "stop" });
  });

  it("不正なクライアントメッセージを拒否する", () => {
    expect(parseClientMessage("not-json")).toBeNull();
    expect(parseClientMessage("[]")).toBeNull();
    expect(parseClientMessage("null")).toBeNull();
    expect(
      parseClientMessage(JSON.stringify({ type: "join", speakerId: 5, channel: "left" })),
    ).toBeNull();
    expect(
      parseClientMessage(JSON.stringify({ type: "join", speakerId: 1, channel: "mono" })),
    ).toBeNull();
    expect(
      parseClientMessage(JSON.stringify({ type: "start", durationSec: 301 })),
    ).toBeNull();
    expect(
      parseClientMessage(JSON.stringify({ type: "start", durationSec: 0 })),
    ).toBeNull();
    expect(
      parseClientMessage(JSON.stringify({ type: "start", durationSec: "30" })),
    ).toBeNull();
    expect(
      parseClientMessage(JSON.stringify({ type: "ping", id: 1.5, t0: 10 })),
    ).toBeNull();
    expect(parseClientMessage(JSON.stringify({ type: "unknown" }))).toBeNull();
  });

  it("サーバーメッセージを検証する", () => {
    expect(
      parseServerMessage(
        JSON.stringify({ type: "pong", id: 3, t0: 100, serverMs: 200 }),
      ),
    ).toEqual({ type: "pong", id: 3, t0: 100, serverMs: 200 });

    expect(parseServerMessage(JSON.stringify({ type: "pong", id: "3" }))).toBeNull();
  });

  it("measurements の JSON オブジェクトと実サイズを検証する", () => {
    const encoder = new TextEncoder();
    const valid = validateMeasurementBytes(encoder.encode('{"value":42}'));
    expect(valid.ok).toBe(true);

    expect(validateMeasurementBytes(encoder.encode("[1,2,3]"))).toEqual({
      ok: false,
      reason: "invalid_json",
    });
    expect(validateMeasurementBytes(encoder.encode('"hello"'))).toEqual({
      ok: false,
      reason: "invalid_json",
    });
    expect(validateMeasurementBytes(encoder.encode("{broken"))).toEqual({
      ok: false,
      reason: "invalid_json",
    });

    const oversized = new Uint8Array(MAX_MEASUREMENT_BYTES + 1);
    expect(validateMeasurementBytes(oversized)).toEqual({
      ok: false,
      reason: "too_large",
    });
  });
});

describe("auth", () => {
  it("長さが異なっても例外を出さずに定数時間比較する", async () => {
    expect(await constantTimeEqual("abc", "abc")).toBe(true);
    expect(await constantTimeEqual("abc", "abcdef")).toBe(false);
    expect(await constantTimeEqual("", "a")).toBe(false);
  });

  it("verifyRoomToken が未設定・不一致・一致を区別する", async () => {
    expect(await verifyRoomToken(undefined, "x")).toBe("unconfigured");
    expect(await verifyRoomToken("", "x")).toBe("unconfigured");
    expect(await verifyRoomToken("secret", null)).toBe("unauthorized");
    expect(await verifyRoomToken("secret", "wrong")).toBe("unauthorized");
    expect(await verifyRoomToken("secret", "secret")).toBe("ok");
  });

  it("Origin ホスト判定を行う", () => {
    const url = new URL("https://example.com/ws");
    expect(isSameHostOrigin(null, url)).toBe(true);
    expect(isSameHostOrigin("https://example.com", url)).toBe(true);
    expect(isSameHostOrigin("https://evil.example", url)).toBe(false);
    expect(isSameHostOrigin("not-a-url", url)).toBe(false);
  });
});

describe("buildPhyphoxExperimentXml", () => {
  it("escapeXml が XML 特殊文字をすべてエスケープする", () => {
    expect(escapeXml(`a&b<c>d"e'f`)).toBe("a&amp;b&lt;c&gt;d&quot;e&apos;f");
  });

  it("特殊文字を含むトークンを安全にエスケープして 1.16 形式で生成する", () => {
    const token = `tok&<>"'=1?2`;
    const xml = buildPhyphoxExperimentXml({
      origin: "https://room.example.com/",
      token,
    });

    expect(xml).toContain('<phyphox version="1.16" locale="ja">');
    expect(xml).toContain('service="http/post"');
    expect(xml).toContain('<send id="value" type="buffer" datatype="number">value</send>');
    expect(xml).toContain('<send id="deviceId" type="meta">uniqueID</send>');
    expect(xml).toContain('<send id="time" type="time" />');
    expect(xml).not.toContain("privacy=");

    const match = xml.match(/address="([^"]+)"/);
    expect(match).not.toBeNull();
    const rawAttr = match![1]!;
    expect(rawAttr).not.toContain("<");
    expect(rawAttr).not.toContain(">");
    expect(rawAttr).not.toContain('"');
    expect(rawAttr).not.toContain("'");

    const unescaped = rawAttr
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
    const parsedUrl = new URL(unescaped);
    expect(parsedUrl.origin).toBe("https://room.example.com");
    expect(parsedUrl.pathname).toBe("/api/measurements");
    expect(parsedUrl.searchParams.get("token")).toBe(token);
  });
});
