# Dev Container から画像を送信する

画像がある環境に `frontier-upload.mjs` をコピーし、Node.js 20 以降で実行します。依存パッケージのインストールは不要です。

```sh
node frontier-upload.mjs mock-a.png mock-b.png
```

既定では Claude Code の `$CLAUDE_CONFIG_DIR/.claude.json`（未設定なら `~/.claude.json`）から `mcpServers.frontier` の HTTP URL と Bearer ヘッダーを使います。Claude Code がない環境では `FRONTIER_URL`（末尾の `/mcp` を含む）と `FRONTIER_TOKEN`（Bearer 接頭辞なし）を両方とも環境に設定してください。HTTP はループバックのみ許可します。

PNG・JPEG・WebP を合計 8 MiB、16 枚まで指定できます。CLI は各ファイルを順番に Frontier の `image_upload` に送り、成功時は次の形式の JSON だけを標準出力に返します。

```json
{"images":[{"imageId":"c7a40e10-84dc-4361-9749-f818f3cc1352"},{"imageId":"c5f46683-d663-4019-bf80-d29030b5252a"}]}
```

この `images` をそのまま `model_start` の引数に追加します。プロンプトには「1 枚目を A、2 枚目を B として比較」のように順序を明示してください。別のモデルで再レビューするときは、新しい `requestId` で同じ画像 ID を有効期限内に再利用できます。アップロードだけではモデルには送信されません。画像を外部に送ってよいか、レビューを開始する前に確認してください。
