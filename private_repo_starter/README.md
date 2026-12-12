# まなびクエスト 非公開データリポジトリ（Private Only）

このリポジトリは、家族専用の学習教材データ・切り抜き図版・学習進捗を保存する **非公開（Private）リポジトリ** です。
Google Drive（`30_Database`）にスキャンPDFをアップロードし、管理画面（`admin.html`）から「DriveからDB構築をキック」を押すだけで、GitHub Actions が自動で問題DBと図版画像を構築・保存します。

## 必須 GitHub Secrets（Settings → Secrets and variables → Actions）

1. `GEMINI_API_KEY` — Google AI Studio の Gemini API キー
2. `DRIVE_FOLDER_ID` — Google Drive のルートフォルダ ID（例: `14yBlD5JWnq1-o2oHUfNsAYpeoLrV3j9m`）
3. Google Drive 読み取り認証（**どちらか一方**を設定）:
   - **推奨（一番シンプル）**: `GDRIVE_SERVICE_ACCOUNT_JSON`
     - Google Cloud Console で Drive API を有効化 → サービスアカウント作成 → JSON鍵をダウンロードして中身を丸ごと貼り付け
     - Google Drive の `30_Database` フォルダを、そのサービスアカウントのメールアドレス（`xxx@xxx.iam.gserviceaccount.com`）に **閲覧者** として共有するだけ
   - **代替（OAuth）**: `GDRIVE_OAUTH_CLIENT_ID`, `GDRIVE_OAUTH_CLIENT_SECRET`, `GDRIVE_OAUTH_REFRESH_TOKEN`

## ディレクトリ構成

- `.github/workflows/build-from-drive.yml` — Drive同期＆DB自動構築ワークフロー
- `scripts/build_from_drive.py` — PDF走査・Gemini問題生成・PyMuPDF図版自動切り抜きスクリプト
- `catalog.json` — 単元一覧メタデータ（学年・分類・Drive更新日時を管理）
- `build_status.json` — 直近の自動ビルド結果レポート（管理画面に表示）
- `units/<unitId>.json` — 単元ごとの問題データ
- `assets/<unitId>/*.png` — PDFから自動切り出しされた地図・図表・グラフ画像
- `progress.json` — お子さまの学習進捗・XP・ストリーク・苦手問題データ
