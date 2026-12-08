# Unified Model MCP

Claude・Codex（OpenAI）・Gemini を、1つの Streamable HTTP MCP にまとめます。Anthropic Messages、OpenAI Responses、Gemini GenerateContent の公式 TypeScript SDK を使います。Claude Code・Codex CLI・AGY、ブラウザ、サブスクリプションログインは不要です。

## 起動

このディレクトリで `cp .env.example .env && chmod 600 .env` を実行し、`MODEL_MCP_TOKEN` に `openssl rand -hex 32` で生成した値を設定します。使いたいプロバイダだけ `*_ENABLED=true` にし、対応する API キーを設定してください。

- Docker の場合は `docker compose up -d --build --wait`。
- Bun の場合は `bun install --frozen-lockfile`、続けて `bun --env-file=.env run start`。

既定 URL は `http://127.0.0.1:8876/mcp`。T3 Code の MCP サーバー設定にはこの URL と `Authorization: Bearer <MODEL_MCP_TOKEN>` を登録します。上流サービスのキーは MCP クライアントへ渡しません。別マシンから使う場合は、信頼できる HTTPS リバースプロキシか SSH ポート転送を使います。

## API の接続先

| プロバイダ | デフォルト | 上書き | 認証 |
| --- | --- | --- | --- |
| Claude | `https://api.anthropic.com` | `CLAUDE_BASE_URL` | `ANTHROPIC_API_KEY` |
| Codex | `https://api.openai.com/v1` | `CODEX_BASE_URL` | `OPENAI_API_KEY` |
| Gemini | `https://generativelanguage.googleapis.com` | `GEMINI_BASE_URL` | `GEMINI_API_KEY` |

URL はプロバイダごとに独立しています。未設定なら公式 URL、Rialto を使う場合だけ同じ Rialto の URL をそれぞれに指定できます。接続先は、その行のネイティブ API と互換である必要があります。ベース URL は、必要に応じて末尾の `/v1` または `/v1beta` を補います。HTTP はループバックのみ許可します。

Rialto を使う場合、接続する行の API キーには **Rialto が発行したアクセストークン**を指定します。Rialto 側でそのトークンを `api_key_only` に制限し、該当する API 形式を許可してください。送ったモデル名を保つよう、Rialto 側もパススルー等の設定を確認してください。統合 MCP 自体は指定された URL・モデルを変えません。URL のリダイレクトや、失敗時の自動再試行・別プロバイダへの振り替えも行いません。

## ツール

- `model_list` は有効なプロバイダだけを返します。モデルは公式 ID です。上流にモデル一覧がない場合は `CLAUDE_MODELS`、`CODEX_MODELS`、`GEMINI_MODELS` にカンマ区切りで指定できます。この場合は設定したモデルのみ呼び出せます。
- `model_start` は `provider`、公式の `model`、`prompt`、UUID の `requestId` を受け取り、`jobId` をすぐに返します。`instructions` と `maxOutputTokens` は任意です。
- `model_get` は `jobId` を受け取り、状態または回答を返します。任意の `waitMs` で最大20秒待てます。

通信が途中で切れた場合は、同じ引数と `requestId` で再開できます。ジョブは終了後1時間、メモリ内に保持されます。サーバー再起動後は保持されません。入力テキストは上流へ送られます。この MCP はテキスト生成用で、作業ツリーへのアクセスやコマンド実行は提供しません。

検証は `bun run typecheck && bun test`。
