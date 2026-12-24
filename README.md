# claude-appsscript-pro v4

Google Apps Script のプロジェクトを、ローカルに落とさずリモートのまま安全に編集・デプロイする MCP サーバー。

## できること(15ツール)

| 目的 | ツール |
|---|---|
| 確認 | `test_connection` |
| 作成 | `create_apps_script_system`(新しいシート、または `parent_id` で既存ファイルにバインド) |
| 読む | `list_script_files` `get_script_file_contents` `search_script_files` |
| 書く | `edit_script_file`(部分編集) `write_script_files`(追加・全文置換) `rename_script_file` `delete_script_file` |
| 戻す | `restore_backup` |
| 公開 | `deploy_webapp`(URL を変えずに更新) `get_deployments` `delete_deployment` |
| 実行 | `execute_function` `get_execution_logs` |

シートのセルやタブの操作は、公式の Google スプレッドシート コネクタを使う。

## 守っていること

- 書いたコードを自動修正しない。渡した内容がそのまま保存される。
- 保存前に構文を検査し、エラーがあれば書かない。Node の構文検査なので、Apps Script が未対応の新しい構文は通ることがある。
- 書き込みの直前に全ファイルの控えを `backups/` に取る(スクリプトごとに20件)。
- 失敗は必ずエラーとして返す。
- `deploy_webapp` は公開範囲を黙って変えない。
- デプロイ一覧の反映遅れを補正する。ただし記録はメモリ上だけなので、初回デプロイの直後に Claude Desktop を再起動したり、別のアプリから再デプロイしたりするときは、`deployment_id` を指定するか数分待つ。

## セットアップ

Node.js 20.12 以上が必要。

1. https://script.google.com/home/usersettings で Google Apps Script API をオンにする。
2. Google Cloud Console で Apps Script API・Google Sheets API・Google Drive API を有効にし、「ウェブ アプリケーション」の OAuth クライアントを作る。リダイレクト URI は `http://localhost:3001/oauth/callback`。
3. `npm install`
4. `.env.example` を `.env` にコピーして CLIENT_ID と CLIENT_SECRET を書き、`npm run auth`
5. `claude_desktop_config.json` に登録して Claude Desktop を再起動する。

```json
{
  "mcpServers": {
    "claude-appsscript-pro": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\path\\to\\claude-appsscript-pro\\server.js"]
    }
  }
}
```

Microsoft Store 版の設定ファイルは `%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\` にある。

## 困ったとき

- `invalid_grant`: リフレッシュトークンの失効。`npm run auth`。OAuth 同意画面が「テスト」のままだと7日で切れる。
- `get_execution_logs` が権限不足: v3 の認証には `script.processes` がない。`npm run auth` で付く。
- `execute_function` が 403 / 404: 「API 実行可能ファイル」としてのデプロイと、スクリプトの GCP プロジェクトを OAuth クライアントと同じにする設定が必要。

## v3 から変わったツール

| v3 | v4 |
|---|---|
| `add_script_file` `update_script_file` | `write_script_files` |
| `apply_patch` `apply_anchor_patch` `smart_patch` `multi_patch` `function_patch` `insert_at_line` | `edit_script_file` |
| `get_script_info` | `list_script_files` |
| `update_deployment` | `deploy_webapp` |
| `diagnostic_info` `test_apis` `get_process_info` | `test_connection` |
| `*_sheet*` の10ツール | 公式 Google スプレッドシート コネクタ |

## 開発

`npm test` は模擬の Google API に対して動き、実際のアカウントには触れない。
