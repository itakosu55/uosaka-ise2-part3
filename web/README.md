# phyphox-positioning (Web アプリ)

教室の四隅に置いた 4 台の端末からチャープ音を同期再生し、phyphox からの送信を受信確認するための Cloudflare Workers + React Router v8 アプリです。

信号定義の唯一のソースはリポジトリ直下の [`../signals.json`](../signals.json) です。

## 開発の始め方

```bash
cd web
pnpm install
cp .dev.vars.example .dev.vars
```

`.dev.vars` の `ROOM_TOKEN` を任意のランダム文字列に変更してから起動します。

```bash
pnpm run dev
```

`.dev.vars` は `.gitignore` 対象のため、コミットされません。

## `ROOM_TOKEN` の設定

- ローカル開発: `web/.dev.vars` に `ROOM_TOKEN=...` を設定します。
- 本番環境: Cloudflare Workers の secret として設定します（後述）。

`ROOM_TOKEN` が未設定または空の場合、認証必須ルート（`/`、`/ws`、`/experiment.phyphox`、`POST /api/measurements`）は `503` を返します。トークンが一致しない場合は `401` を返します。

## ルート構成

| パス | 説明 |
| --- | --- |
| `/?token=...` | 受信した直近 20 件（新しい順）の表示画面 |
| `/field?token=...` | 現地検証の画面（進行役・録音端末） |
| `/speaker?token=...` | スピーカー端末画面（`?token=` 省略時は入力欄を表示） |
| `/experiment.phyphox?token=...` | phyphox 1.16 準拠の送信確認用実験 XML |
| `POST /api/measurements?token=...` | JSON オブジェクト（最大 64 KB）を Durable Object の SQLite に保存（最新 200 件を保持） |
| `/ws?token=...` | Durable Object `Classroom`（`main`）の WebSocket エンドポイント |

## `/speaker` の使い方

1. 各端末で `/speaker?token=<ROOM_TOKEN>` を開きます。
2. スピーカー番号（1〜4）、出力チャンネル（左 / 右、既定は左）、音量（既定 100%）を選び、「参加」を押します。
   - iPhone は本体の消音モードを解除してください。
   - Screen Wake Lock が利用できない端末では、自動ロックをオフにしてください。
3. 接続すると時計合わせ（初回 12 回、以後 30 秒ごと）が行われ、RTT と状態が表示されます。
4. いずれかの端末から再生時間（10 / 30 / 60 / 300 秒）を選び、「全台で開始」を押すと約 3 秒後から全端末が周期の先頭に合わせて再生します。「全台で停止」で即座に停止します。
5. 「試し鳴らし（この端末のみ）」で、その端末のチャープだけを単発確認できます。

## `/field` の使い方

1. 進行役 1 台、録音端末 2 台以上（基準・移動）、スピーカー 4 台で開き、役割を選びます。
2. 進行役の画面の手順に沿って測ります。全録音端末が録音を始めてから、音が鳴ります。
3. 最後に、各録音端末で WAV を、進行役で `room.json` を保存します。`analysis/locate.py` にそのまま渡せます。

## テスト・型チェック・ビルド

```bash
cd web
pnpm test
pnpm run typecheck
pnpm run build
```

## デプロイ

`main` への Push で Workers Builds が自動デプロイします（Root directory: `web`）。

- Build command: `pnpm test && pnpm run typecheck && pnpm run build`
- Deploy command: `pnpm exec cf deploy --prebuilt`

`ROOM_TOKEN` は Cloudflare ダッシュボードの Settings → Variables and Secrets に Secret として設定します。
