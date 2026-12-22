export interface PhyphoxExperimentOptions {
  readonly origin: string;
  readonly token: string;
}

export function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/**
 * phyphox ファイル形式 1.16 準拠の送信確認用実験 XML を生成する。
 * privacy 属性は仕様上 optional のため、プライバシーポリシー URL 未用意の現段階では省略する。
 */
export function buildPhyphoxExperimentXml(options: PhyphoxExperimentOptions): string {
  const normalizedOrigin = options.origin.replace(/\/+$/, "");
  const endpointUrl = `${normalizedOrigin}/api/measurements?token=${encodeURIComponent(
    options.token,
  )}`;
  const escapedAddress = escapeXml(endpointUrl);

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<phyphox version="1.16" locale="ja">',
    "  <title>位置計測 送信テスト</title>",
    "  <category>Positioning</category>",
    "  <description>サーバーへの HTTP POST 送信を確認するための最小実験です。</description>",
    "  <data-containers>",
    '    <container size="1" init="1">value</container>',
    "  </data-containers>",
    "  <views>",
    '    <view label="送信テスト">',
    '      <edit label="テスト値" default="1" signed="true" decimal="true">',
    "        <output>value</output>",
    "      </edit>",
    '      <button label="送信">',
    "        <trigger>send_measurement</trigger>",
    "      </button>",
    "    </view>",
    "  </views>",
    "  <network>",
    `    <connection id="send_measurement" service="http/post" address="${escapedAddress}">`,
    '      <send id="value" type="buffer" datatype="number">value</send>',
    '      <send id="deviceId" type="meta">uniqueID</send>',
    '      <send id="time" type="time" />',
    "    </connection>",
    "  </network>",
    "</phyphox>",
    "",
  ].join("\n");
}
