# Unified Model MCP

Claude・Codex（OpenAI）・Gemini を、1つの Streamable HTTP MCP にまとめます。Anthropic Messages、OpenAI Responses、Gemini GenerateContent の公式 TypeScript SDK を使います。Claude Code・Codex CLI・AGY、ブラウザ、サブスクリプションログインは不要です。

## 起動

このディレクトリで `cp .env.example .env && chmod 600 .env` を実行し、`MODEL_MCP_TOKEN` に `openssl rand -hex 32` で生成した値を設定します。使いたいプロバイダだけ `*_ENABLED=true` にし、対応する API キーを設定してください。

- Docker の場合は `docker compose up -d --build --wait`。
- 公開イメージを使う場合は `docker compose -f compose.yaml -f compose.ghcr.yaml pull`、続けて `docker compose -f compose.yaml -f compose.ghcr.yaml up -d --wait`。
- Bun の場合は `bun install --frozen-lockfile`、続けて `bun --env-file=.env run start`。

### 公開イメージ

`master` への push（または `master` での手動実行）で、テスト通過後に `ghcr.io/qtmleap/frontier_mcp` を linux/amd64・linux/arm64（Apple Silicon 含む）向けに公開します。タグは `latest` と、コミットごとに固定の `sha-<完全なコミット SHA>` です。単体なら `docker pull ghcr.io/qtmleap/frontier_mcp:latest` で取得できます。

`compose.ghcr.yaml` は `compose.yaml` の `build` だけを公開イメージに差し替えるので、`.env`・ポート・ヘルスチェック設定はそのまま使えます。特定コミットに固定するには `.env` かシェルで `MODEL_MCP_IMAGE_TAG=sha-<SHA>` を指定します。ローカルビルド（`docker compose up -d --build --wait`）は従来どおり使えます。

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

- `generate_image` は画像を生成します（後述）。

通信が途中で切れた場合は、同じ引数と `requestId` で再開できます。ジョブは終了後1時間、メモリ内に保持されます。サーバー再起動後は保持されません。入力テキストは上流へ送られます。コマンド実行は提供しません。

## 画像レビューと長時間の処理

[送信コマンドの手順](UPLOAD.md)に従い、画像のある端末で `node frontier-upload.mjs a.png b.png` を実行します。返された `images` を `model_start` に渡します。Claude、Codex、Gemini で画像対応モデルを指定してください。画像は指定順で各 SDK の画像入力として送信します。

- `image_upload` は `mime_type` と Base64 の `data` を受け取り、`imageId` と `expiresAt` を返します。PNG・JPEG・WebP を1件ずつ登録し、1ジョブに最大16枚、合計8 MiBまで指定できます。
- 保管先はプロセスのメモリです。全体で256枚、64 MiBまでです。同じ認証トークンの利用者間でIDを共有できます。1時間後または再起動で失効し、`image_delete` に `imageId` を渡すと早期削除できます。実行中の処理や送信済みのデータには影響しません。
- 上流のストリームはサーバーが最大10分間受信します。`model_get` は終了後にまとめて返します。終端前の切断は失敗、出力上限による終了は `result.truncated` と `result.finishReason` で確認できます。
- 出力指定は16〜65536トークン、既定16384です。`CLAUDE_OUTPUT_LIMITS`、`CODEX_OUTPUT_LIMITS`、`GEMINI_OUTPUT_LIMITS` のJSONでモデル別に上限を下げられます。実際の上限は上流にも依存します。
- 同じIDでは失敗も再取得されます。明示的に再試行する場合は新しい `requestId` と失敗したIDを指す `retryOf` を渡し、他の入力を維持してください。再試行には料金が発生する場合があります。

### 任意のRialto専用トンネル

Docker Desktop / OrbStack のホストで `127.0.0.1:18877` から信頼するRialtoにSSH転送済みの場合だけ、Composeの末尾に `-f compose.tunnel.yaml` を追加します。3社の接続先がすべてこの転送先に変わるため、Rialto専用のキーを設定してください。トンネル停止時の外部URLへの自動切り替えはありません。

## 画像生成（`generate_image`）

旧 codex-mcp の `generate_image` と同じツール名・引数（`prompt`、任意の `reference_images`）で、既定は OpenAI です。追加の任意引数は `provider`（`codex` または `gemini`）と `model` です。Claude には画像生成ルートはなく、`provider` に指定できません。失敗時に別プロバイダやモデルへ振り替えることはありません。

| provider | SDK 呼び出し | 既定モデル | 上書き / 許可リスト |
| --- | --- | --- | --- |
| `codex`（既定） | OpenAI `images.generate`、参照画像ありは `images.edit`（`output_format: png`） | `gpt-image-2` | `CODEX_IMAGE_MODEL` / `CODEX_IMAGE_MODELS` |
| `gemini` | Gemini `models.generateContent`（`responseModalities: TEXT, IMAGE`） | なし（設定必須） | `GEMINI_IMAGE_MODEL` / `GEMINI_IMAGE_MODELS` |

API キーとベース URL は上の表の `CODEX_*` / `GEMINI_*` をそのまま使います（既定は公式 URL）。そのプロバイダが `*_ENABLED=true` でなければ `provider_disabled` になります。`*_MODELS`（テキスト用）は画像モデルには適用されません。`*_IMAGE_MODELS` を設定すると、そのモデルだけを `model` に指定できます。

**結果**は MCP の画像コンテンツ（base64）としてインラインで返るため、MCP クライアントが別マシンでもそのまま受け取れます。あわせて `structuredContent` に `provider`・`model`・`mimeType` を返します。OpenAI の結果は常に PNG です。Gemini はモデルが返した PNG / JPEG / WebP をそのまま返します（`mimeType` で判別）。`MODEL_MCP_IMAGES_DIR` を設定するとサーバー側にも保存し、`structuredContent.path` を返します。このパスは **MCP サーバーのホスト上** のパスです。stdio では既定で `~/.local/share/unified-model-mcp/images` に保存します。保存に失敗しても画像は返し、`saveError` を付けます。

**参照画像**は最大16枚、合計 8 MiB の PNG / JPEG / WebP で、順序を保って送ります。`{"mime_type":"image/png","data":"<パディング付き base64>"}` はどのマシンからでも使えます。旧形式の `{"path":"art/pose.png"}` はサーバーホスト上のファイルを読むため、次の範囲に限定します。

- 相対パスは `MODEL_MCP_WORKSPACE`（既定はカレントディレクトリ）から解決し、シンボリックリンクを解決した実体が `MODEL_MCP_MOUNTED_ROOTS`（カンマ区切り）内の通常ファイルである必要があります。範囲外は `reference_path_not_allowed` です。
- **HTTP では既定で `path` 参照は無効です。** リモートの呼び出し元にサーバーの任意ファイルを読ませないためです。使う場合は `MODEL_MCP_MOUNTED_ROOTS` を明示します。
- stdio では `MODEL_MCP_MOUNTED_ROOTS` 未設定時、`MODEL_MCP_WORKSPACE` のみが許可されます。

HTTP のリクエスト本文は通常 2 MiB までで、`image_upload` と参照画像付きの `generate_image` 呼び出しだけ約 11.2 MiB まで受け付けます。画像生成は同期呼び出しで、上流の待ち時間は最大180秒です。

Docker では既定で保存せず、インラインで返します。保存や `path` 参照を使う場合は `compose.yaml` のコメントにあるボリュームを有効にし、`.env` に `MODEL_MCP_IMAGES_DIR=/data/images` や `MODEL_MCP_MOUNTED_ROOTS=/workspace` を設定します。パスはコンテナ内のパスです。

## stdio

ローカルの MCP クライアントから子プロセスとして使う場合は `bun --no-env-file server.ts --transport stdio` を起動し、環境変数で同じ設定を渡します。stdio では `MODEL_MCP_TOKEN` は使いません。引数なしの起動は従来どおり HTTP です。

検証は `bun run typecheck && bun test`。
