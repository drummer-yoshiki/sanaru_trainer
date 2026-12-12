# まなびクエスト（Sanaru Trainer）

iPadで小学生（高学年）が**社会科・理科の記憶問題や図表読み取り**を Duolingo 風に楽しく毎日反復できる、家庭内限定の静的Webアプリ（PWA）です。

- **子ども用アプリ (`index.html`)**：学年・分類フィルタ付き単元ロードマップ、1回5〜10問のサクッと学習、間違えた問題のセッション内即リトライ、忘却曲線（SRS）ベースの苦手復習、連続学習日数（ストリーク）・XP・レベル・バッジ、図・地図・グラフのタップ拡大、ふりがな（ルビ）ON/OFF。
- **保護者用スタジオ (`admin.html`)**：**Google Drive（`30_Database`）からのワンクリックDB自動構築（GitHub Actions連携）**、進捗＆ビルド結果レポート表示、スキャン画像・PDFの手動トリミング＆白塗りマスク＆記号スタンプ、ビジュアル問題エディタ、JSON一括取込。
- **非公開データリポジトリ用テンプレート (`private_repo_starter/`)**：GitHub Actions ワークフロー（`build-from-drive.yml`）＋ Python 自動構築スクリプト（`build_from_drive.py`）。※この公開リポジトリには教材・問題データは一切含まれていません（問題登録待ち状態）。

---

## 1. 全体構成（プライバシー＆著作権保護）

```text
[スマホでスキャン]
   ↓  <単元名>_問題.pdf / <単元名>_解答.pdf を配置
[Google Drive: 30_Database]（例: 5年/文系_上/社会/01_...）
   ↓  管理画面 admin.html で「🚀 DriveからDB構築をキック」
[GitHub Actions（非公開データリポジトリ内）]
   ・手書きの「◎」「○」を自動無視、解答PDFと100%突合
   ・Gemini API で4択・語群穴埋め・並べ替えJSONを生成
   ・PyMuPDF で地図・グラフ・記号を自動切り出し（PNG化）
   ・差分ビルドで新規・更新PDFのみ処理し、非公開リポジトリへ自動コミット
   ↓
[iPad 子ども用PWA (GitHub Pages: sanaru_trainer)]
   ・非公開データリポジトリから教材・図版・進捗を同期
```

> 誤って公開リポジトリを指定しても、アプリ側の `verifyPrivate()` がブロックする安全設計です。

---

## 2. セットアップ手順

### Step A. このリポジトリ（`sanaru_trainer`）で GitHub Pages を有効化
- GitHub の **Settings → Pages → Build and deployment** で Branch を `main` / `/(root)` に設定して保存します。

### Step B. 非公開データリポジトリを作成してテンプレートを配置
1. GitHubでデータ専用の **Private（非公開）** リポジトリを作成します（例: `drummer-yoshiki/sanaru-trainer-data`）。
2. `private_repo_starter/` の中身（`.github/`, `scripts/`, `.gitignore`, `README.md`）をその非公開リポジトリへプッシュします。
3. 非公開リポジトリの **Settings → Secrets and variables → Actions** に以下を登録します：
   - `GEMINI_API_KEY`：Google AI Studio の Gemini API キー
   - `DRIVE_FOLDER_ID`：`14yBlD5JWnq1-o2oHUfNsAYpeoLrV3j9m`（`30_Database` のフォルダID）
   - `GDRIVE_SERVICE_ACCOUNT_JSON`：Google Cloud サービスアカウントのJSON鍵（※`30_Database` フォルダをサービスアカウントのメールアドレスに「閲覧者」として共有）

### Step C. GitHub トークン（PAT）を発行してアプリに接続
1. GitHub の **Fine-grained personal access tokens** で、非公開データリポジトリのみを対象にトークンを作成します。
   - **Contents**: `Read and write`
   - **Actions**: `Read and write`
2. `admin.html`（および iPad の `index.html` 保護者メニュー）に非公開リポジトリ名とトークンを入力して接続します。
3. `admin.html` の **「🚀 DriveからDB構築をキック」** を押すと、Google Drive 内のPDFから自動で問題DBと図版が構築されます！

---

## 3. ローカルPCでの動作確認

Windows では `start_server.bat` をダブルクリックするだけで `http://localhost:8765/` で起動します（Node.js・Python 不要）。
