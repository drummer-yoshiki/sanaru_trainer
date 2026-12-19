#!/usr/bin/env python3
"""
Study Quest: Google Drive -> Gemini API -> Auto Diagram Crop -> Private GitHub DB Builder.

Scans a Google Drive root folder recursively for paired PDFs:
  <単元名>_問題.pdf
  <単元名>_解答.pdf

For each new or updated pair:
  1. Uploads both PDFs to the Gemini File API.
  2. Extracts structured Duolingo-style questions (choice, fill_tiles, order),
     strictly ignoring handwritten ◎/○ marks on the problem PDF and verifying
     all answers/explanations against the answer PDF.
  3. Renders cited PDF pages with PyMuPDF and crops diagrams/maps/graphs using
     Gemini's [ymin, xmin, ymax, xmax] bounding boxes (with optional whiteout masks).
  4. Saves units/<unit_id>.json, assets/<unit_id>/*.png, catalog.json, and build_status.json.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import random
import re
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pymupdf
from google import genai
from google.genai import types
from google.oauth2 import service_account
from google.oauth2.credentials import Credentials as OAuthCredentials
from google.auth.transport.requests import Request as GoogleAuthRequest
from googleapiclient.discovery import build
from googleapiclient.http import MediaIoBaseDownload
from PIL import Image, ImageDraw

PIPELINE_VERSION = "3.2"
DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"
FALLBACK_GEMINI_MODELS = ["gemini-3.5-flash-lite"]
DEFAULT_DRIVE_FOLDER_ID = "14yBlD5JWnq1-o2oHUfNsAYpeoLrV3j9m"
DRIVE_READONLY_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"]

REPO_ROOT = Path(__file__).resolve().parent.parent
UNITS_DIR = REPO_ROOT / "units"
ASSETS_DIR = REPO_ROOT / "assets"
SEEDS_DIR = REPO_ROOT / "seeds"
PAGES_DIR = REPO_ROOT / "pages"
CATALOG_PATH = REPO_ROOT / "catalog.json"
BUILD_STATUS_PATH = REPO_ROOT / "build_status.json"
REPORTS_PATH = REPO_ROOT / "reports.json"

PROBLEM_SUFFIX_RE = re.compile(r"^(?P<base>.+?)[_＿\s]*問題\.pdf$", re.IGNORECASE)
ANSWER_SUFFIX_RE = re.compile(r"^(?P<base>.+?)[_＿\s]*解答\.pdf$", re.IGNORECASE)
SEQUENCE_PDF_RE = re.compile(r"順番|手順|技|ルーティン|暗記リスト|sequence", re.IGNORECASE)
BONUS_PATH_RE = re.compile(r"おまけ|番外|bonus|extra", re.IGNORECASE)
LEADING_NUM_RE = re.compile(r"^(\d+)[_＿\s\-・.]+(.+)$")
GRADE_RE = re.compile(r"^([小中高]?\d+年(?:生)?)$")


@dataclass
class DriveUnitPair:
    unit_id: str
    raw_name: str
    title: str
    order: int
    subject: str
    grade: str
    category: str
    folder_path: list[str]
    problem_file: dict[str, Any]
    answer_file: dict[str, Any]
    unit_kind: str = "standard"  # "standard" | "sequence"


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def build_drive_service():
    """Authenticate to Google Drive API (read-only) via Service Account or OAuth Refresh Token."""
    sa_json = os.environ.get("GDRIVE_SERVICE_ACCOUNT_JSON", "").strip()
    if sa_json:
        info = json.loads(sa_json)
        creds = service_account.Credentials.from_service_account_info(
            info, scopes=DRIVE_READONLY_SCOPES
        )
        print("[Auth] Using Google Service Account (read-only).")
        return build("drive", "v3", credentials=creds, cache_discovery=False)

    client_id = os.environ.get("GDRIVE_OAUTH_CLIENT_ID", "").strip()
    client_secret = os.environ.get("GDRIVE_OAUTH_CLIENT_SECRET", "").strip()
    refresh_token = os.environ.get("GDRIVE_OAUTH_REFRESH_TOKEN", "").strip()
    if client_id and client_secret and refresh_token:
        creds = OAuthCredentials(
            token=None,
            refresh_token=refresh_token,
            token_uri="https://oauth2.googleapis.com/token",
            client_id=client_id,
            client_secret=client_secret,
            scopes=DRIVE_READONLY_SCOPES,
        )
        creds.refresh(GoogleAuthRequest())
        print("[Auth] Using Google OAuth2 Refresh Token (read-only).")
        return build("drive", "v3", credentials=creds, cache_discovery=False)

    raise RuntimeError(
        "Google Drive認証情報が設定されていません。"
        "GitHub Secretsに GDRIVE_SERVICE_ACCOUNT_JSON（推奨）または "
        "GDRIVE_OAUTH_CLIENT_ID / GDRIVE_OAUTH_CLIENT_SECRET / GDRIVE_OAUTH_REFRESH_TOKEN を設定してください。"
    )


def list_folder_children(service, folder_id: str) -> list[dict[str, Any]]:
    """List all non-trashed direct children of a Google Drive folder."""
    items: list[dict[str, Any]] = []
    page_token = None
    query = f"'{folder_id}' in parents and trashed = false"
    fields = "nextPageToken, files(id, name, mimeType, modifiedTime, size)"
    while True:
        resp = (
            service.files()
            .list(
                q=query,
                fields=fields,
                pageSize=200,
                pageToken=page_token,
                supportsAllDrives=True,
                includeItemsFromAllDrives=True,
            )
            .execute()
        )
        items.extend(resp.get("files", []))
        page_token = resp.get("nextPageToken")
        if not page_token:
            break
    items.sort(key=lambda x: x.get("name", ""))
    return items


def infer_metadata(folder_path: list[str], raw_name: str) -> tuple[str, str, str, str, int, str]:
    """Infer (unit_id, subject, grade, category, order, title) from Drive folder hierarchy + base filename."""
    joined_path = "/".join(folder_path + [raw_name])

    # Subject detection:
    # 1. Explicit bonus/extra folder or filename -> "bonus"
    # 2. Check japanese before social because paths like 5年/文系_下/国語 contain 文系
    # 3. Science keywords -> "science"
    # 4. Social keywords -> "social"
    # 5. Anything without a standard subject keyword -> "bonus" (おまけ)
    if re.search(r"おまけ|番外|bonus|extra", joined_path, re.IGNORECASE):
        subject = "bonus"
    elif re.search(r"国語|現代文|古文|漢文|読解|短歌|俳句|文法|漢字|japanese", joined_path, re.IGNORECASE):
        subject = "japanese"
    elif re.search(r"理科|理系|生物|物理|化学|地学|science", joined_path, re.IGNORECASE):
        subject = "science"
    elif re.search(r"社会|地理|歴史|公民|政治|経済|文系|social", joined_path, re.IGNORECASE):
        subject = "social"
    else:
        subject = "bonus"

    # Grade & sub-category extraction from folder_path
    grade = ""
    categories: list[str] = []
    for seg in folder_path:
        clean_seg = seg.strip()
        if not clean_seg:
            continue
        if not grade and GRADE_RE.match(clean_seg):
            grade = clean_seg
            continue
        if clean_seg in ("社会", "理科", "国語", "社会科", "理科学", "国語科", "おまけ", "番外編", "番外"):
            continue
        categories.append(clean_seg)
    category = " / ".join(categories)

    # Order & clean title
    m = LEADING_NUM_RE.match(raw_name.strip())
    if m:
        order = int(m.group(1))
        title = m.group(2).strip()
    else:
        order = 99
        title = raw_name.strip()

    # Deterministic ASCII unit_id from full path so Japanese names never break URLs or collide
    digest = hashlib.sha1(joined_path.encode("utf-8")).hexdigest()[:6]
    grade_num = re.sub(r"\D+", "", grade) or "0"
    unit_id = f"{subject}_g{grade_num}_{order:02d}_{digest}"
    return unit_id, subject, grade, category, order, title


def discover_unit_pairs(service, root_folder_id: str) -> list[DriveUnitPair]:
    """Recursively crawl root_folder_id and collect all (<name>_問題.pdf, <name>_解答.pdf) pairs."""
    pairs: list[DriveUnitPair] = []

    def walk(folder_id: str, path_segments: list[str]) -> None:
        children = list_folder_children(service, folder_id)
        problems: dict[str, dict[str, Any]] = {}
        answers: dict[str, dict[str, Any]] = {}
        standalone_pdfs: list[dict[str, Any]] = []

        for item in children:
            mime = item.get("mimeType", "")
            name = item.get("name", "")
            if mime == "application/vnd.google-apps.folder":
                walk(item["id"], path_segments + [name])
                continue
            if mime != "application/pdf" and not name.lower().endswith(".pdf"):
                continue

            pm = PROBLEM_SUFFIX_RE.match(name)
            if pm:
                problems[pm.group("base").strip()] = item
                continue
            am = ANSWER_SUFFIX_RE.match(name)
            if am:
                answers[am.group("base").strip()] = item
                continue
            standalone_pdfs.append(item)

        for base_name, p_file in sorted(problems.items()):
            a_file = answers.get(base_name)
            if not a_file:
                print(
                    f"[Warn] 解答PDFが見つからないためスキップ: "
                    f"{'/'.join(path_segments)}/{p_file['name']}"
                )
                continue

            unit_id, subject, grade, category, order, title = infer_metadata(
                path_segments, base_name
            )
            pairs.append(
                DriveUnitPair(
                    unit_id=unit_id,
                    raw_name=base_name,
                    title=title,
                    order=order,
                    subject=subject,
                    grade=grade,
                    category=category,
                    folder_path=list(path_segments),
                    problem_file=p_file,
                    answer_file=a_file,
                    unit_kind="standard",
                )
            )

        # Standalone sequence PDFs (e.g. おまけ/体操クラブ/Aレベル_技の順番.pdf)
        folder_joined = "/".join(path_segments)
        for pdf_item in standalone_pdfs:
            pdf_name = pdf_item.get("name", "")
            if not (SEQUENCE_PDF_RE.search(pdf_name) or BONUS_PATH_RE.search(folder_joined)):
                continue
            base_name = re.sub(r"\.pdf$", "", pdf_name, flags=re.IGNORECASE).strip()
            unit_id, subject, grade, category, order, title = infer_metadata(
                path_segments, base_name
            )
            pairs.append(
                DriveUnitPair(
                    unit_id=unit_id,
                    raw_name=base_name,
                    title=title,
                    order=order,
                    subject=subject,
                    grade=grade,
                    category=category,
                    folder_path=list(path_segments),
                    problem_file=pdf_item,
                    answer_file=pdf_item,
                    unit_kind="sequence",
                )
            )

    walk(root_folder_id, [])
    pairs.sort(key=lambda p: (p.grade, p.subject, p.category, p.order, p.title))
    return pairs


def download_drive_file(service, file_id: str, dest_path: Path) -> None:
    request = service.files().get_media(fileId=file_id, supportsAllDrives=True)
    with dest_path.open("wb") as fh:
        downloader = MediaIoBaseDownload(fh, request, chunksize=4 * 1024 * 1024)
        done = False
        while not done:
            _, done = downloader.next_chunk()


def upload_and_wait_gemini_file(client: genai.Client, path: Path, display_name: str):
    uploaded = client.files.upload(file=str(path), config={"display_name": display_name})
    for _ in range(60):
        state = getattr(uploaded, "state", None)
        state_name = getattr(state, "name", str(state))
        if state_name == "ACTIVE":
            return uploaded
        if state_name == "FAILED":
            raise RuntimeError(f"Gemini File API upload failed for {display_name}")
        time.sleep(2)
        uploaded = client.files.get(name=uploaded.name)
    raise TimeoutError(f"Gemini File API processing timed out for {display_name}")


def build_seed_extraction_prompt(pair: DriveUnitPair, total_pages: int = 0) -> str:
    subj_jp = {"science": "理科", "japanese": "国語", "bonus": "おまけ（番外編クイズ）"}.get(pair.subject, "社会")
    path_str = " / ".join(pair.folder_path) if pair.folder_path else subj_jp
    page_hint = (
        f"問題PDFは**全{total_pages}ページ（p.1〜p.{total_pages}）**あります。"
        f"必ず**1ページ目から最終の{total_pages}ページ目まで全ページを最後まで走査**し、"
        f"後半ページにある**「思考力問題」「レベルUP問題」「実践問題」「チャレンジ問題」も1つも飛ばさず抽出**してください。"
        if total_pages > 0
        else "問題PDFの1ページ目から最終ページまで全ページを走査し、後半の「思考力問題」「レベルUP問題」も抜け漏れなく抽出してください。"
    )
    passage_instruction = (
        """5. **`passages`（国語の読解本文・短歌・俳句テキスト — 超重要）**：
   - 問題PDFに掲載されている**長文読解の本文（複数ページにまたがるものは切れ目なく1つにつなげる）・短歌・俳句・例文**を、**段落番号（`[1段落]`, `[2段落]`...）付きで原文に忠実にテキスト抽出**すること。
   - 設問で参照される傍線部・下線部は `**傍線部ア：〜**` や `**〜**` のように `**` で囲んで目印を残すこと。
   - 各項目に `id`（例: `"psg_1"`）、`title`（例: `"文章1（説明的文章・生物多様性）"`）、`text`（本文テキスト）を入れること。
"""
        if pair.subject == "japanese"
        else """5. **`passages`（長文読解がある場合のみ）**：
   - 会話文や長文読解がある場合は `id`, `title`, `text` で抽出。不要なら空配列 `[]` にすること。
"""
    )
    return f"""あなたは小学生高学年（小学5〜6年生）向けの学習教材（佐鳴学院テキスト・ワーク）を構造化する専門編集者です。

添付した2つのPDF（問題冊子 `{pair.problem_file['name']}` と 解答・解説冊子 `{pair.answer_file['name']}`、単元 `{path_str} / {pair.title}`、科目 `{subj_jp}`）を読み取り、後続のクイズ生成の土台となる「問題の種（Seed）」を正確に抽出してください。

【最重要ルール】
1. 問題PDF上の手書きの「◎」「○」「☆」、チェックマーク、鉛筆の書き込みは**完全に無視**すること。
2. すべての解答・知識は必ず「解答・解説PDF」と突き合わせて100%正確に抽出すること。
3. **`exercises`（教材の練習問題リスト — 全ページ網羅必須）**：
   - {page_hint}
   - 基本問題・標準問題だけでなく、**思考力問題・レベルUP問題・確認問題**も含めて、4択・語群穴うめ・並べ替えに変換できる小問をすべて抽出すること（ページが多い単元は 15〜28問になって構いません。途中で打ち切らないこと！）。
   - 各項目に **`page`（問題PDFの1始まりページ番号・整数）**、`section`（例: `"基本問題 1(1)"`, `"レベルUP問題 (2)①"`, `"思考力問題 1(2)"`）、`prompt`（問題の要約・問われている内容）、`answer`（解答PDFの正解）、`tag`（小単元タグ）を入れること。
   - ※地図上への線引き作図や長い自由作文など、クイズ形式に変換不能な小問のみ除外してよい（ただし同じ大問の記号選択・語句解答・道順選択などの小問は必ず抽出すること）。
4. **`facts`（重要知識ポイントリスト）**：
   - まとめページ・解説コラム・図表から、覚えておくべき重要用語・比較・順序・ルールを 8〜16個ほど簡潔な1文ずつ抽出すること。
   - 各項目に `topic`（テーマ名）と `statement`（1文の正確な知識）を入れること。
{passage_instruction}
【出力JSONフォーマット】
有効なJSONオブジェクトのみを出力してください（前置きテキストなし）：
{{
  "exercises": [
    {{
      "id": "ex_1",
      "page": 3,
      "section": "基本問題 1(1)",
      "prompt": "問題の内容...",
      "answer": "正解...",
      "tag": "小単元タグ"
    }}
  ],
  "facts": [
    {{
      "id": "fact_1",
      "topic": "縮尺",
      "statement": "2万5千分の1の地形図では、1cmが実際の250m（4cmで1km）を表す。"
    }}
  ],
  "passages": [
    {{
      "id": "psg_1",
      "title": "文章1（見出し）",
      "text": "[1段落] 本文..."
    }}
  ]
}}
"""


def build_tail_pages_seed_prompt(pair: DriveUnitPair, start_page: int, total_pages: int) -> str:
    return f"""添付した問題冊子 `{pair.problem_file['name']}`（全{total_pages}ページ）のうち、**後半の p.{start_page}〜p.{total_pages}** に掲載されている練習問題（**思考力問題・レベルUP問題・チャレンジ問題・確認問題**など）を、解答冊子 `{pair.answer_file['name']}` と照合して抜け漏れなく抽出してください。

【ルール】
1. 手書きの「◎」「○」「☆」や鉛筆の書き込みは完全に無視すること。
2. 地図への直接線引き・長い自由記述などクイズ化できない小問だけを除き、記号選択・方位・語句・組み合わせ・3ヒントかるた・地図読み取り等の小問はすべて抽出すること。
3. 各項目に `page`（{start_page}〜{total_pages}の整数）、`section`、`prompt`、`answer`、`tag` を入れること。

【出力JSONフォーマット】
有効なJSONオブジェクトのみを出力してください：
{{
  "exercises": [
    {{
      "id": "ex_tail_1",
      "page": {start_page},
      "section": "思考力問題 1(1)",
      "prompt": "問題の内容...",
      "answer": "正解...",
      "tag": "思考力問題"
    }}
  ]
}}
"""


def build_generation_prompt(
    pair: DriveUnitPair,
    target_count: int,
    arranged_count: int,
    seed_data: dict[str, Any] | None = None,
) -> str:
    subj_jp = {"science": "理科", "japanese": "国語", "bonus": "おまけ（番外編クイズ）"}.get(pair.subject, "社会")
    path_str = " / ".join(pair.folder_path) if pair.folder_path else subj_jp

    effective_textbook_target = target_count
    seed_block = ""
    if isinstance(seed_data, dict):
        exercises = seed_data.get("exercises") or []
        facts = seed_data.get("facts") or []
        passages = seed_data.get("passages") or []
        if exercises:
            effective_textbook_target = max(target_count, min(26, len(exercises)))
        vp_count = len(
            [
                vp
                for vp in (seed_data.get("visualPairs") or [])
                if isinstance(vp, dict) and vp.get("label") and vp.get("image")
            ]
        )
        ex_json = json.dumps(exercises[:32], ensure_ascii=False, indent=2)
        facts_json = json.dumps(facts[:20], ensure_ascii=False, indent=2)
        passages_block = (
            f"\n▼ passages（抽出済みの読解本文 — 読解問題の `passage` 抜粋元に必ず使うこと）:\n"
            f"{json.dumps(passages[:6], ensure_ascii=False, indent=2)}\n"
            if passages
            else ""
        )
        vp_note = (
            f"※この単元には人間が切り抜いた画像ペア表（`visualPairs`）が **{vp_count}件** 登録済みであり、記号画像クイズは後段のプログラムで自動生成されます。AI側で記号画像クイズを重複作成する必要はありません。"
            if vp_count >= 2
            else "※地図記号・天気記号など一覧表の細かいマーク切り抜きは管理画面の「問題の種」ツールで人間が正確に行う運用にしたため、AI側で一覧表から小さいマークを切り抜こうとしないでください。"
        )
        seed_block = f"""
【事前抽出済みの「問題の種（Seed）」 — これを必ずベースにすること】
1. 以下の `exercises`（教材の練習問題）は、**前半（基本・標準問題）から後半（思考力問題・レベルUP問題）まで偏りなく、変換可能なものはすべて `"origin": "textbook"` として問題化**してください（前半だけで問題数上限を使い切らないこと！）。
2. 以下の `facts`（知識ポイント）をベースに、ストレート問題と丸かぶりしない `"origin": "arranged"`（ランダム類題）を作成してください。
3. {vp_note}

▼ exercises（教材の練習問題）:
{ex_json}

▼ facts（知識ポイント）:
{facts_json}
{passages_block}
"""

    arranged_block = (
        f"""
【2種類の問題（origin）を両方作成すること】
繰り返し学習で「問題文や位置の丸暗記」にならないよう、以下の2種類を必ず分けて作成し、各問題に `"origin"` を明記してください：

A. `"origin": "textbook"`（教材ストレート問題：**{effective_textbook_target}問前後・`exercises` の前半〜後半の思考力問題まで優先網羅**）
   - 上記 `exercises` と問題PDFの練習問題（基本・標準・思考力・レベルUP問題）から、教材の内容を忠実に問題化したベース問題。

B. `"origin": "arranged"`（ランダム問題・オリジナルアレンジ類題：**{arranged_count}問前後**）
   - 上記 `facts` や図表をベースに、**教材ストレート問題と丸かぶりしない別の切り口**で作った類題。以下のアレンジ手法をバランスよく使うこと：
     1. **穴埋め位置の変更**：ストレート問題とは別の重要語句を `[ 1 ]` `[ 2 ]` の空欄にした `fill_tiles`
     2. **問いの向きを逆転**：例「県名→県庁所在地」に対して「県庁所在地や特色→県名」を問う逆引き問題
     3. **出題形式の変換**：4択だった知識を並べ替え（`order`）や語群穴埋め（`fill_tiles`）に変える、またはその逆
     4. **選択肢・聞き方のアレンジ**：「正しい組み合わせはどれ？」「まちがっている文を1つ選べ」「3ヒントクイズ」など
     5. **図表の別角度読み取り**：同じ地図・グラフ・表から別の項目を問う問題
   - ※重要：アレンジ問題でも**解答PDF・教材の事実と100%整合**させ、教材にない専門知識を勝手に捏造しないこと。正解が1つに一意に定まるようにすること。
"""
        if arranged_count > 0
        else f"""
【問題数と origin】
- 問題数は **{effective_textbook_target}問前後** とし、すべての問題に `"origin": "textbook"` を付けてください。
"""
    )
    return f"""あなたは小学生高学年（小学5〜6年生）向けの学習教材（佐鳴学院テキスト・ワーク）を、Duolingo風の反復練習クイズDBへ変換する専門編集者です。

添付した2つのPDFは以下のペアです：
- 1つ目のPDF: 問題冊子（`{pair.problem_file['name']}`）
- 2つ目のPDF: 解答・解説冊子（`{pair.answer_file['name']}`）
- 単元情報: フォルダ `{path_str}` ／ 単元名 `{pair.title}` ／ 科目 `{subj_jp}`
{seed_block}
【最重要ルール（厳守）】
1. 問題PDFの解答欄や設問番号の近くに、手書きの「◎」「○」「☆」、チェックマーク、鉛筆の書き込みがある場合があります。**これらは完全に無視してください**（問題内容や正解の根拠に一切使わないこと）。
2. 正解と解説は、**必ず2つ目の「解答・解説PDF」と突き合わせて100%正確に検証**してください。解答PDF内の「解説」「覚えておこう」「これも知っとこ」等のコラム知識も積極的に問題化して構いません。
3. 自由記述・地図への直接書き込み（「下の図にかきなさい」等）はそのまま出さず、**4択クイズ（`choice`）・語群穴うめ（`fill_tiles`）・ならべかえ（`order`）** のいずれかに変換して出題してください（どうしても変換不能な作図のみ除外）。
{arranged_block}
4. 3種類の出題形式をバランスよく混ぜること：
   - `"choice"`: 4択クイズ（`choices`に4つの選択肢、`answerIndex`に0〜3の正解インデックス）
     - **【誤答作成の厳格ルール】**：不正解の3つの選択肢は、図表・本文・常識に照らして**「100%確実に誤り」と言い切れる内容**にすること。たとえばグラフ上で常に A < B なのに「常にBより少ない」のような「うっかり事実と一致してしまう誤答（二重正解）」を絶対に作らないこと。方向・時期・対象・数値を明確に反転させて明確な誤答を作ること。
     - **【禁止する選択肢パターン】**：「すべて正しい」「どれも誤り」のようなメタ選択肢は作らないこと。問題文の言葉をそのまま繰り返しただけの答え（例：「白い海岸の地形を何というか」→「白い海岸の地形」）も作らないこと。
     - 元の問題が語句の穴埋めや短い言葉で答えられる場合は、長い文章の4択を無理に作らず **`fill_tiles`（語群穴埋め）や短い語句の4択を優先**すること。
   - `"fill_tiles"`: 語群タップ穴うめ（問題文中の空欄を `[ 1 ]` `[ 2 ]` のように書き、`blanks`に正解語句の配列、`distractors`に紛らわしいダミー語句を2〜3個。空欄 `[ 1 ]` の数と `blanks` の要素数を必ず一致させ、誤字脱字がないこと。**「[ 1 ]、[ 2 ]、東海」や「[ 1 ] と [ 2 ]」のように空欄の順番を入れ替えても正解になる並列問題には `"unorderedBlanks": true` を必ず付けること**）
   - `"order"`: ならべかえ（時代順・北から南・大きさ順・手順など、**1つの明確な基準で重複しない3〜4項目**を `items` に正しい順番で並べること。2つの異なる分類基準［例：2区分「東日本・西日本」と3区分「東北日本・中央日本・西南日本」］を1つの並べ替えに絶対に混ぜないこと）
5. **【地図記号・天気記号・理科の図記号の厳格ルール（偽Unicode記号・一覧切り抜きの禁止）】**：
   - `choices` / `blanks` / `items` のテキストに、記号の代用として**不正確なUnicode文字・罫線文字・記号（例：`Y`, `╛`, `回`, `☩`, `Ⓧ`, `Ψ`, `⌂`, `交` など）を並べることは絶対禁止**です。
   - **「地図記号の一覧」や「天気記号の一覧」などの密な一覧表から、小さい記号マークをAIの `box_2d` で切り抜くことはしないでください**（すぐ隣の施設名文字が写り込んでネタバレになるため、記号画像の切り抜きは管理画面の「問題の種」ツールで人間が行います）。
   - 地図記号・図記号についてAI側で問題を作る場合は、**`"diagram": null` にして「形の特徴・由来・意味」を言葉で問う問題**（例：「江戸時代の消火道具『さすまた』の形が由来とされる地図記号は？→消防署」「2019年に新しく追加された石碑の記号は？→自然災害伝承碑」）だけを作ってください。
6. 小学5〜6年生に読みにくい漢字・地名・専門用語には `[漢字|かんじ]` 形式でふりがなを付けること（例: `[都道府県|とどうふけん]`、`[等高線|とうこうせん]`、`[自然災害伝承碑|しぜんさいがいでんしょうひ]`）。`漢字([かんじ])` のような崩れた記法は使わないこと。
7. すべての問題に、子どもが読んで「なるほど！」と定着する簡潔でわかりやすい解説（`explanation`）を付けること。
8. **【図版（`diagram`）の厳格ルール — ネタバレ図版の完全禁止】**：
   - **「その図を見ないと問題が解けない場合」のみ `diagram` を付けること**（グラフ・統計表・無記名の地図や地形図・写真・イラストの読み取りなど）。テキストだけで解ける知識問題（方位・等高線の性質・県庁所在地・地方区分・制度名など）は**必ず `"diagram": null`** にすること。
   - **「まとめページ」の答え付き一覧図・解説図を貼ることは絶対禁止**です（例：名称付きの「地図記号の一覧」、方角名が全部書いてある「4方位と8方位の図」、「間がせまい→急な斜面」と書いてある解説図、地方名や県名がそのまま書いてある地図など）。
   - 図版を使う場合は、原則として**問題ページ（基本問題・標準問題・思考力問題）の「①②③やA/Bのみで答えの文字が書かれていない図・グラフ・統計表」**を切り抜くこと。
   - **図なし不成立の禁止**：`"diagram": null` なのに問題文に「斜面ア～ウ」「図中のA」「右の地図」「ア～エから選べ（図記号）」など**図がないと解けない表現**を残さないこと！必ず問題ページの無記名図を `diagram` で切り抜くか、図なしで解ける文面へ書き換えること。
   - `source_pdf`: `"problem"` または `"answer"`（通常は `"problem"`。解答PDFのコラム図を使う場合のみ `"answer"`）
   - `page`: 1始まりのページ番号（整数）
   - `box_2d`: `[ymin, xmin, ymax, xmax]`（0〜1000の正規化座標で、図表・タイトル・軸ラベル・凡例が途中で見切れないよう少し余裕をもって囲むこと）
   - `mask_boxes`: 問題図の中に答えの文字や手書きの◎○が1〜2か所だけ写り込んでいる場合のみ `[[ymin, xmin, ymax, xmax], ...]`（0〜1000のページ座標）で白塗り指定。不要なら空配列 `[]`。
   - **文章だけで構成された説明ボックス（テキストのみの囲み枠）は画像切り抜きせず** `"diagram": null` にすること。
   - `caption`: 図の短い見出し（例: `"資料のグラフ（タップで拡大）"`）。**`caption` の中に正解の語句を絶対に含めないこと**（例：答えが「高」なのに `"高福祉高負担"` としない）。
9. **【国語の読解本文（`passage`）の厳格ルール — 段落・傍線部・文章参照問題には必ず本文抜粋を添付】**：
   - 国語の長文読解・短歌・俳句・物語文・説明文など、**文章を読まないと答えられない問題**（「1・2段落では…」「傍線部アについて…」「筆者の主張は…」「主人公の気持ちは…」「この短歌について…」等）には、**必ず `"passageTitle"`（例: `"読解本文（1・2段落）"`）と `"passage"`（その設問を解くのに必要な関連段落・前後文脈だけを原文忠実に抜粋したテキスト）を添付**すること！
   - スキャン画像が複数ページにまたがっている場合でも、画像切り抜きではなく **`passage` テキストとして切れ目なく読み取って載せる**こと（`"diagram": null` にする）。
   - 設問が指す傍線部・注目箇所は `**〜**` で囲むと赤下線ハイライトされて子どもに非常に見やすくなる。
   - 一方、本文不要の独立した文法・副詞の呼応・助詞・敬語・漢字・用語暗記問題では `"passage": ""`, `"passageTitle": ""` にすること。

【出力JSONフォーマット】
有効なJSONオブジェクトのみを出力してください（余計な前置きテキストなし）：
{{
  "title": "{pair.title}",
  "subtitle": "単元の内容を25文字以内で要約",
  "icon": "単元に合った絵文字1文字（例: 🗺️, 🌋, 📊, 🔬, 📖）",
  "questions": [
    {{
      "id": "q1",
      "type": "choice",
      "origin": "textbook",
      "passageTitle": "読解本文（1・2段落）※不要なら空文字",
      "passage": "[1段落] 関連する本文抜粋... **傍線部** ... ※不要なら空文字",
      "prompt": "問題文...",
      "diagram": null,
      "choices": ["選択肢1", "選択肢2", "選択肢3", "選択肢4"],
      "answerIndex": 0,
      "explanation": "わかりやすい解説...",
      "tag": "小単元タグ（例: 説明的文章）"
    }},
    {{
      "id": "q2",
      "type": "fill_tiles",
      "origin": "arranged",
      "prompt": "問題文 [ 1 ] と [ 2 ] について...",
      "diagram": {{
        "source_pdf": "problem",
        "page": 2,
        "box_2d": [150, 100, 480, 900],
        "mask_boxes": [],
        "caption": "資料の図（タップで拡大）"
      }},
      "blanks": ["正解1", "正解2"],
      "distractors": ["ダミー1", "ダミー2", "ダミー3"],
      "explanation": "わかりやすい解説...",
      "tag": "資料読み取り"
    }},
    {{
      "id": "q3",
      "type": "order",
      "prompt": "正しい順番にならべよう。",
      "diagram": null,
      "items": ["1番目", "2番目", "3番目"],
      "explanation": "わかりやすい解説...",
      "tag": "ならべかえ"
    }}
  ]
}}
"""


def build_review_prompt(pair: DriveUnitPair, draft_questions: list[dict[str, Any]]) -> str:
    draft_json = json.dumps({"questions": draft_questions}, ensure_ascii=False, indent=2)
    return f"""あなたは小学生向けテストの厳格な品質検品者（赤ペン先生）です。
添付した2つのPDF（問題冊子 `{pair.problem_file['name']}` と 解答・解説冊子 `{pair.answer_file['name']}`）と照らし合わせながら、以下の問題JSONのすべての問題を1問ずつ厳密に検品し、不具合があればその場で修正した完全なJSONを返してください。

【最優先でチェック＆修正する項目】
1. **4択クイズ（`choice`）の「二重正解（うっかり正解になる誤答）」の完全排除**：
   - 正解以外の3つの選択肢を1つずつ読み、「問題文の図・グラフ・表・本文・一般的な事実に照らして、実はこの選択肢も正しい（真である）と言えてしまわないか？」を厳しく検証すること。
   - 例：グラフ上で全期間「老年人口 < 生産年齢人口」なのに、誤答として「生産年齢人口よりも常に少ない」と書いてしまっている場合は**二重正解のバグ**！このような誤答を見つけたら、必ず「2065年まで一貫して年少人口より少ない」「生産年齢人口を上回り続けている」など**100%確実に誤りと言い切れる自然な文**へ書き換えること。
   - 「急激に消滅する」のような不自然すぎる選択肢も、小学生向けテストとして自然かつ明確に誤りな選択肢に整えること。
2. **正解・解説の事実照合**：
   - 正解（`answerIndex` / `blanks` / `items`）が解答・解説PDFと100%一致しているか確認し、誤りがあれば修正すること。
   - 手書きの「◎」「○」に引きずられた誤りがないか確認すること。
3. **語群穴埋め（`fill_tiles`）の整合・誤字チェック**：
   - 問題文中の `[ 1 ]` `[ 2 ]` ... の個数と `blanks` の個数が一致しているか確認すること。
   - `distractors` の語句を入れても意味が通って正解になり得るものがあれば、明確に不正解な語句に差し替えること。
   - `blanks` / `distractors` / `choices` に誤字・変換ミス（例：「ひがなん場」等）や崩れたルビ記法（`漢字([かんじ])`）があれば修正すること。
4. **並べ替え（`order`）の単一基準＆順序チェック**：
   - `items` の順番が問題文の指示（古い順・北から南など）およびPDFの事実と100%一致しているか検証すること。
   - **2つの異なる区分・基準（例：2区分の「東日本・西日本」と3区分の「東北日本・中央日本・西南日本」）が1つの並べ替えに混ざっていたらNG！** 単一基準の重複しない3〜4項目に作り直すか、`choice` / `fill_tiles` に変換すること。
5. **【超重要】ネタバレ図版・ネタバレキャプションの徹底除去（単体記号の切り抜きは維持）**：
   - `diagram` が設定されている問題について、添付PDFの該当ページ・`box_2d` 領域を必ず目視確認すること。
   - **`diagram.crop_mode == "symbol"`（地図記号などの単体マーク切り抜き）**の場合は、マーク部分だけが正しく囲まれていて、すぐ横・下の施設名テキストが `box_2d` に混入していないか確認すること。施設名文字がかすっていたら `box_2d` をマークだけに狭めるか `mask_boxes` で隠し、単体記号の図自体は消さずに活かすこと！
   - **図の中に正解の文字や説明がそのまま写っているまとめ図・一覧図全体**（例：名称付きの「地図記号の一覧」全体、方位名が書かれた「8方位の図」、「急な斜面」と書かれた等高線解説図、地方名・県名がそのまま書かれた地図など）：
     - テキストだけで解ける問題なら、**迷わず `"diagram": null` に外すこと！**
     - 図に依存した問題文で一覧図全体しか貼られていない場合は、記号1個だけを `"crop_mode": "symbol"` で切り抜くか、テキストで成立する特徴・由来クイズへ書き換えて `"diagram": null` にすること。
   - **【最重要】地図・地形図・グラフ・表を見て読み取る問題（例：「学校から見て消防署はどの方位か？」「地図中のAの施設は？」「道順通りに歩いたとき通る場所は？」など）の図は絶対にネタバレではない！図を外すと問題が解けなくなるため、絶対に `"diagram": null` にせず維持すること！**
   - **逆に、グラフ・統計表・無記名地図・地形図・写真・単体記号など「図を見ないと答えられない問題」の `diagram` は削除・破壊せずそのまま維持すること。**
   - `diagram.caption` の文字列に正解の語句が含まれていたら、ネタバレしない見出し（例：「資料の図（タップで拡大）」）へ書き換えること。
6. **【超重要】地図記号・図記号の「偽Unicode文字」の完全排除**：
   - `choices` / `blanks` / `items` に、地図記号・天気記号・理科記号の代用として不正確なUnicode文字や罫線文字（例：`Y`, `╛`, `回`, `☩`, `Ⓧ`, `Ψ`, `⌂` 等）が使われていたら**重大な不具合**！
   - 必ず「記号の特徴や由来を言葉で問う問題（`"diagram": null`）」または「問題ページの答えなし記号図→日本語の名称4択」へ全面書き換えすること。
7. **メタ選択肢・自己言及問題・読解本文（`passage`）欠落の修正**：
   - 「すべて正しい」「どれも誤り」のようなメタ選択肢や、問題文の言葉をそのまま答えに繰り返しただけの問題があれば、自然な4択に書き換えること。
   - 問題文が「1・2段落」「傍線部」「筆者」「主人公」「この文章」「この短歌・俳句」などを参照しているのに `passage` が空になっていたら、**必ず添付PDFから該当段落・前後文脈を正確に抜粋して `passage` と `passageTitle` を補完**すること（既存の `passage` は勝手に消さないこと）。
8. **検品結果メタデータの付与**：
   - 問題に一切問題がなかった場合：`"needsReview": false`, `"reviewNote": ""`
   - あなたが選択肢・図版・文面を自動修正した場合：`"needsReview": true`, `"reviewNote": "何を修正したか25文字以内で簡潔に記載（例：ネタバレ図版を外しテキスト問題に修正）"`
   - 修正後も微妙なニュアンスが残り人間の確認をおすすめする場合：`"needsReview": true`, `"reviewNote": "確認してほしい点を簡潔に記載"`

【検品対象の問題JSON】
{draft_json}

【出力フォーマット】
有効なJSONオブジェクトのみを出力してください（余計な前置きテキストなし）：
{{
  "questions": [
    {{ ...各問題の全フィールド + "needsReview": true/false, "reviewNote": "..." }}
  ]
}}
"""


def strip_ruby_markup(text: str) -> str:
    return re.sub(r"\[([^\]|]+)\|[^\]]+\]", r"\1", str(text or "")).strip()


def generate_content_with_fallback(
    gemini_client: genai.Client,
    contents: list[Any],
    preferred_model: str,
    label: str,
    temperature: float = 0.2,
) -> tuple[str, str]:
    """Call Gemini with exponential backoff + jitter on transient 503/500/504/timeout and fallback on 404/429."""
    candidates = [preferred_model] + [m for m in FALLBACK_GEMINI_MODELS if m != preferred_model]
    retry_waits = [10, 20, 30, 45]
    last_exc: Exception | None = None

    for candidate_model in candidates:
        for attempt in range(len(retry_waits) + 1):
            print(
                f"  -> [{label}] Calling {candidate_model}"
                + (f" (retry {attempt}/{len(retry_waits)})..." if attempt > 0 else "..."),
                flush=True,
            )
            try:
                response = gemini_client.models.generate_content(
                    model=candidate_model,
                    contents=contents,
                    config=types.GenerateContentConfig(
                        response_mime_type="application/json",
                        temperature=temperature,
                    ),
                )
                return response.text or "", candidate_model
            except Exception as exc:
                last_exc = exc
                err_s = str(exc)
                # Transient server congestion / timeout -> wait with jitter and retry same model
                if any(
                    code in err_s
                    for code in (
                        "503",
                        "UNAVAILABLE",
                        "500",
                        "INTERNAL",
                        "504",
                        "DEADLINE_EXCEEDED",
                        "timed out",
                        "ReadTimeout",
                        "TimeoutError",
                    )
                ):
                    if attempt < len(retry_waits):
                        wait_s = retry_waits[attempt] + round(random.uniform(0.0, 5.0), 1)
                        print(
                            f"  -> [{label}] Transient server/timeout error, waiting {wait_s}s before retry...",
                            flush=True,
                        )
                        time.sleep(wait_s)
                        continue
                    break
                # Unavailable model or rate limit -> try fallback model
                if any(code in err_s for code in ("404", "NOT_FOUND", "429", "RESOURCE_EXHAUSTED")):
                    print(
                        f"  -> [{label}] Model '{candidate_model}' unavailable/limited, trying fallback...",
                        flush=True,
                    )
                    break
                raise
    raise last_exc or RuntimeError(f"{label}: Geminiモデル呼び出しに失敗しました。")


def extract_json_object(raw_text: str) -> dict[str, Any]:
    text = (raw_text or "").strip()
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", text, re.IGNORECASE)
    if fence:
        text = fence.group(1).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end < start:
        raise ValueError("Geminiの応答からJSONオブジェクトを抽出できませんでした。")
    return json.loads(text[start : end + 1])


def _estimate_skew_angle(bgr: np.ndarray) -> float:
    """Estimate small global skew angle (degrees) from long near-horizontal/vertical lines."""
    h, w = bgr.shape[:2]
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    edges = cv2.Canny(gray, 50, 150, apertureSize=3)
    min_len = max(40, int(min(w, h) * 0.16))
    lines = cv2.HoughLinesP(
        edges,
        rho=1,
        theta=np.pi / 360.0,
        threshold=60,
        minLineLength=min_len,
        maxLineGap=12,
    )
    if lines is None or len(lines) < 2:
        return 0.0

    angles: list[float] = []
    weights: list[float] = []
    for x1, y1, x2, y2 in lines[:, 0]:
        dx = float(x2 - x1)
        dy = float(y2 - y1)
        length = float(np.hypot(dx, dy))
        if length < min_len:
            continue
        ang = float(np.degrees(np.arctan2(dy, dx)))
        # Normalize near-horizontal (-7..+7) and near-vertical (83..97 or -97..-83)
        if -7.0 <= ang <= 7.0:
            angles.append(ang)
            weights.append(length)
        elif 83.0 <= ang <= 97.0:
            angles.append(ang - 90.0)
            weights.append(length)
        elif -97.0 <= ang <= -83.0:
            angles.append(ang + 90.0)
            weights.append(length)

    if len(angles) < 2 or sum(weights) < max(w, h) * 0.45:
        return 0.0

    # Length-weighted median angle (resistant to diagonal contours/rivers)
    order = np.argsort(angles)
    sorted_ang = np.array(angles)[order]
    sorted_w = np.array(weights)[order]
    cum_w = np.cumsum(sorted_w)
    median_idx = int(np.searchsorted(cum_w, cum_w[-1] * 0.5))
    angle = float(sorted_ang[min(median_idx, len(sorted_ang) - 1)])
    if abs(angle) < 0.35 or abs(angle) > 7.0:
        return 0.0
    return angle


def _rotate_bgr(bgr: np.ndarray, angle_deg: float) -> np.ndarray:
    if abs(angle_deg) < 0.35:
        return bgr
    h, w = bgr.shape[:2]
    center = (w * 0.5, h * 0.5)
    mat = cv2.getRotationMatrix2D(center, angle_deg, 1.0)
    return cv2.warpAffine(
        bgr,
        mat,
        (w, h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )


def _dewarp_horizontal_curves(bgr: np.ndarray) -> np.ndarray:
    """
    Straighten gentle book-spine curvature on horizontal borders/axes using pure
    vertical pixel remapping (cv2.remap). Never alters content or aspect ratio.
    """
    h, w = bgr.shape[:2]
    if w < 120 or h < 80:
        return bgr

    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    bw = cv2.adaptiveThreshold(
        gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 25, 12
    )
    # Isolate long thin horizontal strokes (borders, table rules, graph axes)
    kernel_w = max(35, w // 14)
    horiz_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (kernel_w, 1))
    horiz = cv2.morphologyEx(bw, cv2.MORPH_OPEN, horiz_kernel)
    # Connect tiny 1-2px scan gaps along a curved border
    horiz = cv2.dilate(horiz, cv2.getStructuringElement(cv2.MORPH_RECT, (9, 3)), iterations=1)

    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(horiz, connectivity=8)
    curves: list[tuple[float, np.ndarray]] = []  # (y_anchor, dy_per_col)

    xs_full = np.arange(w, dtype=np.float32)
    for lbl in range(1, num_labels):
        x0, y0, cw, ch, area = stats[lbl]
        if cw < int(w * 0.45):
            continue
        if ch > max(32, int(h * 0.085)):
            continue
        # Ensure stroke is thin (average thickness per column <= 7px after dilation)
        if area / max(1, cw) > 8.5:
            continue

        ys_pts, xs_pts = np.where(labels[y0 : y0 + ch, x0 : x0 + cw] == lbl)
        if len(xs_pts) < cw * 0.5:
            continue

        # Compute median y per column x
        sample_xs: list[float] = []
        sample_ys: list[float] = []
        step = max(1, cw // 80)
        for rel_x in range(0, cw, step):
            col_ys = ys_pts[xs_pts == rel_x]
            if len(col_ys) > 0:
                sample_xs.append(float(x0 + rel_x))
                sample_ys.append(float(y0) + float(np.median(col_ys)))

        if len(sample_xs) < 12:
            continue

        sx = np.array(sample_xs, dtype=np.float64)
        sy = np.array(sample_ys, dtype=np.float64)
        coeffs = np.polyfit(sx, sy, 2)
        fitted = np.polyval(coeffs, sx)
        rmse = float(np.sqrt(np.mean((sy - fitted) ** 2)))
        sag = float(fitted.max() - fitted.min())

        # Only accept genuinely smooth line borders with modest real sag (2.5px..5.5% of height)
        if rmse > 2.2 or sag < 2.5 or sag > max(12.0, h * 0.055):
            continue

        # Clamp x outside the detected line span so edge extrapolation stays safe
        clamped_x = np.clip(xs_full, sx.min(), sx.max())
        y_curve = np.polyval(coeffs, clamped_x).astype(np.float32)
        y_anchor = float(np.median(y_curve))
        dy_col = np.clip(y_curve - y_anchor, -h * 0.05, h * 0.05).astype(np.float32)
        curves.append((y_anchor, dy_col))

    if not curves:
        return bgr

    curves.sort(key=lambda item: item[0])
    map_x = np.tile(xs_full, (h, 1)).astype(np.float32)
    ys_col = np.arange(h, dtype=np.float32)

    if len(curves) == 1:
        dy_grid = np.tile(curves[0][1], (h, 1))
    else:
        # Interpolate smoothly between detected top/bottom horizontal curves
        y_top, dy_top = curves[0]
        y_bot, dy_bot = curves[-1]
        if y_bot - y_top < max(30.0, h * 0.15):
            avg_dy = np.mean([c[1] for c in curves], axis=0).astype(np.float32)
            dy_grid = np.tile(avg_dy, (h, 1))
        else:
            alpha = np.clip((ys_col - y_top) / (y_bot - y_top), 0.0, 1.0)[:, None]
            dy_grid = (1.0 - alpha) * dy_top[None, :] + alpha * dy_bot[None, :]

    map_y = (ys_col[:, None] + dy_grid).astype(np.float32)
    return cv2.remap(
        bgr,
        map_x,
        map_y,
        interpolation=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )


def _rectify_trapezoid_frame(bgr: np.ndarray) -> np.ndarray:
    """
    If a clear 4-sided rectangular box spans most of the diagram with mild keystone
    trapezoid distortion, warp the 4 corners cleanly to an axis-aligned rectangle.
    """
    h, w = bgr.shape[:2]
    if w < 150 or h < 150:
        return bgr

    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    edges = cv2.Canny(gray, 50, 150)
    edges = cv2.dilate(edges, cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3)), iterations=1)
    contours, _ = cv2.findContours(edges, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return bgr

    best_quad = None
    best_area = 0.0
    img_area = float(w * h)
    for cnt in contours:
        area = cv2.contourArea(cnt)
        if area < img_area * 0.38 or area > img_area * 0.96:
            continue
        peri = cv2.arcLength(cnt, True)
        approx = cv2.approxPolyDP(cnt, 0.02 * peri, True)
        if len(approx) == 4 and cv2.isContourConvex(approx) and area > best_area:
            best_area = area
            best_quad = approx.reshape(4, 2).astype(np.float32)

    if best_quad is None:
        return bgr

    # Order corners: top-left, top-right, bottom-right, bottom-left
    sums = best_quad.sum(axis=1)
    diffs = np.diff(best_quad, axis=1).ravel()
    tl = best_quad[np.argmin(sums)]
    br = best_quad[np.argmax(sums)]
    tr = best_quad[np.argmin(diffs)]
    bl = best_quad[np.argmax(diffs)]
    src = np.array([tl, tr, br, bl], dtype=np.float32)

    # Check that it is already nearly a rectangle (within +/- 6 deg) and actually needs correction
    def corner_angle(p_prev, p_cur, p_next) -> float:
        v1 = p_prev - p_cur
        v2 = p_next - p_cur
        denom = float(np.linalg.norm(v1) * np.linalg.norm(v2))
        if denom < 1e-6:
            return 0.0
        cos_a = float(np.clip(np.dot(v1, v2) / denom, -1.0, 1.0))
        return float(np.degrees(np.arccos(cos_a)))

    angles = [
        corner_angle(bl, tl, tr),
        corner_angle(tl, tr, br),
        corner_angle(tr, br, bl),
        corner_angle(br, bl, tl),
    ]
    if any(abs(a - 90.0) > 6.5 for a in angles):
        return bgr

    left_x = 0.5 * (tl[0] + bl[0])
    right_x = 0.5 * (tr[0] + br[0])
    top_y = 0.5 * (tl[1] + tr[1])
    bot_y = 0.5 * (bl[1] + br[1])
    dst = np.array(
        [[left_x, top_y], [right_x, top_y], [right_x, bot_y], [left_x, bot_y]],
        dtype=np.float32,
    )
    max_shift = float(np.max(np.abs(src - dst)))
    if max_shift < 2.5 or max_shift > min(w, h) * 0.06:
        return bgr

    mat = cv2.getPerspectiveTransform(src, dst)
    return cv2.warpPerspective(
        bgr,
        mat,
        (w, h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )


def straighten_diagram_crop(
    page_img: Image.Image,
    cx1: int,
    cy1: int,
    cx2: int,
    cy2: int,
    work_margin_x: int,
    work_margin_y: int,
) -> Image.Image:
    """
    Apply conservative, content-preserving geometric straightening (deskew +
    book-spine curve dewarp + mild trapezoid rectification) around the crop box.
    """
    pw, ph = page_img.size
    wx1 = max(0, cx1 - work_margin_x)
    wy1 = max(0, cy1 - work_margin_y)
    wx2 = min(pw, cx2 + work_margin_x)
    wy2 = min(ph, cy2 + work_margin_y)

    work_pil = page_img.crop((wx1, wy1, wx2, wy2))
    bgr = cv2.cvtColor(np.array(work_pil), cv2.COLOR_RGB2BGR)

    try:
        angle = _estimate_skew_angle(bgr)
        if abs(angle) >= 0.35:
            bgr = _rotate_bgr(bgr, angle)
        bgr = _dewarp_horizontal_curves(bgr)
        bgr = _rectify_trapezoid_frame(bgr)
    except Exception as exc:
        print(f"  -> [Warn] Geometric straightening skipped: {exc}")
        return page_img.crop((cx1, cy1, cx2, cy2))

    # Crop back from expanded work window to the exact requested target box
    rx1 = max(0, cx1 - wx1)
    ry1 = max(0, cy1 - wy1)
    rx2 = min(bgr.shape[1], rx1 + (cx2 - cx1))
    ry2 = min(bgr.shape[0], ry1 + (cy2 - cy1))
    final_bgr = bgr[ry1:ry2, rx1:rx2]
    if final_bgr.size == 0:
        return page_img.crop((cx1, cy1, cx2, cy2))

    return Image.fromarray(cv2.cvtColor(final_bgr, cv2.COLOR_BGR2RGB))


def _analyze_page_layout(page_img: Image.Image) -> dict[str, Any]:
    """
    Detect structural rectangular frames / table grids and dark-ink connected
    components on a rendered page image (cached once per page).
    """
    rgb = np.array(page_img)
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    ph, pw = gray.shape[:2]

    # 1. Detect ruled tables and closed rectangular/rounded boxes
    bw = cv2.adaptiveThreshold(
        gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 25, 10
    )
    hk = cv2.getStructuringElement(cv2.MORPH_RECT, (max(45, pw // 22), 1))
    vk = cv2.getStructuringElement(cv2.MORPH_RECT, (1, max(45, ph // 26)))
    horiz = cv2.morphologyEx(bw, cv2.MORPH_OPEN, hk)
    vert = cv2.morphologyEx(bw, cv2.MORPH_OPEN, vk)
    grid = cv2.bitwise_or(horiz, vert)
    grid = cv2.dilate(grid, cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5)), iterations=1)

    contours, _ = cv2.findContours(grid, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    raw_frames: list[tuple[int, int, int, int]] = []
    for cnt in contours:
        fx, fy, fw, fh = cv2.boundingRect(cnt)
        if fw < int(pw * 0.14) or fw > int(pw * 0.94):
            continue
        if fh < int(ph * 0.07) or fh > int(ph * 0.78):
            continue
        # Verify real horizontal + vertical line coverage (reject stray single lines)
        h_cols = np.count_nonzero(np.any(horiz[fy : fy + fh, fx : fx + fw] > 0, axis=0))
        v_rows = np.count_nonzero(np.any(vert[fy : fy + fh, fx : fx + fw] > 0, axis=1))
        if h_cols < fw * 0.55 or v_rows < fh * 0.45:
            continue
        raw_frames.append((fx, fy, fx + fw, fy + fh))

    # Deduplicate near-identical double-border frames (keep the slightly larger outer one)
    raw_frames.sort(key=lambda r: (r[2] - r[0]) * (r[3] - r[1]), reverse=True)
    frames: list[tuple[int, int, int, int]] = []
    for cand in raw_frames:
        dup = False
        for kept in frames:
            if (
                abs(cand[0] - kept[0]) <= 16
                and abs(cand[1] - kept[1]) <= 16
                and abs(cand[2] - kept[2]) <= 16
                and abs(cand[3] - kept[3]) <= 16
            ):
                dup = True
                break
        if not dup:
            frames.append(cand)

    # 2. Dark-ink connected components (threshold < 195 ignores faint reverse-page bleed-through)
    ink = (gray < 195).astype(np.uint8) * 255
    ink = cv2.morphologyEx(ink, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3)))
    num_lbl, labels, stats, _ = cv2.connectedComponentsWithStats(ink, connectivity=8)

    return {
        "pw": pw,
        "ph": ph,
        "frames": frames,
        "ink_labels": labels,
        "ink_stats": stats,
        "ink_num": num_lbl,
    }


def _refine_crop_box_on_page(
    layout: dict[str, Any],
    cx1: int,
    cy1: int,
    cx2: int,
    cy2: int,
) -> tuple[int, int, int, int]:
    """
    Snap a coarse Gemini crop box to detected page table/box frames and expand
    any boundary that slices through ink characters/bars until hitting whitespace.
    """
    pw: int = layout["pw"]
    ph: int = layout["ph"]
    g_area = max(1, (cx2 - cx1) * (cy2 - cy1))

    # Stage 1: Frame / Table Grid Snapping
    best_frame = None
    best_iou = 0.0
    for fx1, fy1, fx2, fy2 in layout["frames"]:
        ix1 = max(cx1, fx1)
        iy1 = max(cy1, fy1)
        ix2 = min(cx2, fx2)
        iy2 = min(cy2, fy2)
        if ix2 <= ix1 or iy2 <= iy1:
            continue
        inter = (ix2 - ix1) * (iy2 - iy1)
        f_area = max(1, (fx2 - fx1) * (fy2 - fy1))
        cov_g = inter / g_area
        cov_f = inter / f_area
        iou = inter / max(1, g_area + f_area - inter)
        # Snap when Gemini's box clearly targets this frame/table (even if 1 side was sliced off)
        if cov_g >= 0.42 and cov_f >= 0.35 and f_area <= g_area * 2.8:
            if iou > best_iou:
                best_iou = iou
                best_frame = (fx1, fy1, fx2, fy2)

    if best_frame is not None:
        fx1, fy1, fx2, fy2 = best_frame
        pad_x = max(14, int(pw * 0.012))
        pad_y = max(14, int(ph * 0.01))
        # Preserve small title/caption space above or source note below if Gemini included it
        max_head = int(ph * 0.045)
        max_foot = int(ph * 0.032)
        nx1 = max(0, min(fx1 - pad_x, cx1 if fx1 - cx1 <= int(pw * 0.04) else fx1 - pad_x))
        nx2 = min(pw, max(fx2 + pad_x, cx2 if cx2 - fx2 <= int(pw * 0.04) else fx2 + pad_x))
        ny1 = max(0, fy1 - pad_y if cy1 >= fy1 else max(fy1 - max_head, cy1))
        ny2 = min(ph, fy2 + pad_y if cy2 <= fy2 else min(fy2 + max_foot, cy2))
        cx1, cy1, cx2, cy2 = nx1, ny1, nx2, ny2

    # Stage 2: Ink-Aware Edge Expansion (never slice mid-character or mid-bar)
    labels: np.ndarray = layout["ink_labels"]
    stats: np.ndarray = layout["ink_stats"]
    max_exp_x = int(pw * 0.085)
    max_exp_y = int(ph * 0.055)
    orig_x1, orig_y1, orig_x2, orig_y2 = cx1, cy1, cx2, cy2

    for _ in range(2):
        changed = False
        # Collect labels touching each of the 4 border lines (3px strip)
        strips = [
            ("left", labels[cy1:cy2, max(0, cx1 - 1) : min(pw, cx1 + 2)]),
            ("right", labels[cy1:cy2, max(0, cx2 - 2) : min(pw, cx2 + 1)]),
            ("top", labels[max(0, cy1 - 1) : min(ph, cy1 + 2), cx1:cx2]),
            ("bottom", labels[max(0, cy2 - 2) : min(ph, cy2 + 1), cx1:cx2]),
        ]
        for side, strip in strips:
            if strip.size == 0:
                continue
            touched = np.unique(strip)
            for lbl in touched:
                if lbl == 0:
                    continue
                bx, by, bw_c, bh_c, area = stats[lbl]
                if area < 14:
                    continue
                # Skip gigantic page-wide lines/backgrounds
                if bw_c > int(pw * 0.50) and bh_c > int(ph * 0.40):
                    continue
                if side == "left" and bx < cx1 and (orig_x1 - bx) <= max_exp_x:
                    cx1 = max(0, bx - 10)
                    changed = True
                elif side == "right" and (bx + bw_c) > cx2 and ((bx + bw_c) - orig_x2) <= max_exp_x:
                    cx2 = min(pw, bx + bw_c + 10)
                    changed = True
                elif side == "top" and by < cy1 and (orig_y1 - by) <= max_exp_y:
                    cy1 = max(0, by - 10)
                    changed = True
                elif side == "bottom" and (by + bh_c) > cy2 and ((by + bh_c) - orig_y2) <= max_exp_y:
                    cy2 = min(ph, by + bh_c + 10)
                    changed = True
        if not changed:
            break

    return cx1, cy1, cx2, cy2


def crop_diagram_from_pdf(
    pdf_doc: pymupdf.Document,
    page_num_1based: int,
    box_2d: list[Any],
    mask_boxes: list[Any] | None,
    dest_path: Path,
    dpi: int = 180,
    max_edge: int = 1100,
    page_cache: dict[int, tuple[Image.Image, dict[str, Any]]] | None = None,
    crop_mode: str = "standard",
) -> bool:
    """Render page_num_1based, snap to detected frames (standard mode) or tight-crop (symbol mode), and save PNG."""
    if not isinstance(box_2d, list) or len(box_2d) != 4:
        return False
    if page_num_1based < 1 or page_num_1based > len(pdf_doc):
        return False

    try:
        ymin, xmin, ymax, xmax = [float(v) for v in box_2d]
    except (TypeError, ValueError):
        return False

    is_symbol = str(crop_mode or "").strip().lower() == "symbol"

    # Clamp & sanity check (allow smaller boxes for single map/science symbol icons)
    ymin = max(0.0, min(1000.0, ymin))
    xmin = max(0.0, min(1000.0, xmin))
    ymax = max(0.0, min(1000.0, ymax))
    xmax = max(0.0, min(1000.0, xmax))
    min_span = 10.0 if is_symbol else 25.0
    if ymax - ymin < min_span or xmax - xmin < min_span:
        return False

    # Render & analyze page layout (cached per page for speed)
    if page_cache is not None and page_num_1based in page_cache:
        base_img, layout = page_cache[page_num_1based]
        img = base_img.copy()
    else:
        page = pdf_doc[page_num_1based - 1]
        scale = dpi / 72.0
        pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
        base_img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
        layout = _analyze_page_layout(base_img)
        if page_cache is not None:
            page_cache[page_num_1based] = (base_img, layout)
        img = base_img.copy()

    pw, ph = img.size

    # Apply whiteout masks in page coordinates before cropping
    if isinstance(mask_boxes, list) and mask_boxes:
        draw = ImageDraw.Draw(img)
        for mb in mask_boxes:
            if not isinstance(mb, list) or len(mb) != 4:
                continue
            try:
                my1, mx1, my2, mx2 = [float(v) for v in mb]
            except (TypeError, ValueError):
                continue
            if my2 <= my1 or mx2 <= mx1:
                continue
            rx1 = int(max(0, min(pw, mx1 / 1000.0 * pw)))
            ry1 = int(max(0, min(ph, my1 / 1000.0 * ph)))
            rx2 = int(max(0, min(pw, mx2 / 1000.0 * pw)))
            ry2 = int(max(0, min(ph, my2 / 1000.0 * ph)))
            draw.rectangle([rx1, ry1, rx2, ry2], fill=(255, 255, 255))

    if is_symbol:
        # Tight symbol crop: minimal padding, no table-frame snapping (avoids pulling in adjacent labels)
        pad = 3.0
        cx1 = int(max(0.0, xmin - pad) / 1000.0 * pw)
        cy1 = int(max(0.0, ymin - pad) / 1000.0 * ph)
        cx2 = int(min(1000.0, xmax + pad) / 1000.0 * pw)
        cy2 = int(min(1000.0, ymax + pad) / 1000.0 * ph)
        if cx2 - cx1 < 12 or cy2 - cy1 < 12:
            return False
        raw_sym = img.crop((cx1, cy1, cx2, cy2))
        # Center on a crisp square white canvas so small map symbols look clean and legible on iPad
        sym_w, sym_h = raw_sym.size
        side = max(sym_w, sym_h)
        margin = max(10, int(side * 0.22))
        canvas_size = side + margin * 2
        canvas = Image.new("RGB", (canvas_size, canvas_size), (255, 255, 255))
        canvas.paste(raw_sym, ((canvas_size - sym_w) // 2, (canvas_size - sym_h) // 2))
        target_px = 260
        cropped = canvas.resize((target_px, target_px), Image.Resampling.LANCZOS)
    else:
        # Initial Gemini box + gentle padding, then snap to exact page frame & expand sliced edges
        pad = 16.0
        cx1 = int(max(0.0, xmin - pad) / 1000.0 * pw)
        cy1 = int(max(0.0, ymin - pad) / 1000.0 * ph)
        cx2 = int(min(1000.0, xmax + pad) / 1000.0 * pw)
        cy2 = int(min(1000.0, ymax + pad) / 1000.0 * ph)

        try:
            cx1, cy1, cx2, cy2 = _refine_crop_box_on_page(layout, cx1, cy1, cx2, cy2)
        except Exception as exc:
            print(f"  -> [Warn] Frame snapping skipped: {exc}")

        if cx2 - cx1 < 20 or cy2 - cy1 < 20:
            return False

        # Extra margin around target box so rotation/dewarp has clean context without border clipping
        work_margin_x = int(pw * 0.03)
        work_margin_y = int(ph * 0.03)
        cropped = straighten_diagram_crop(img, cx1, cy1, cx2, cy2, work_margin_x, work_margin_y)

        if max(cropped.width, cropped.height) > max_edge:
            cropped.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)

    dest_path.parent.mkdir(parents=True, exist_ok=True)
    cropped.save(dest_path, format="PNG", optimize=True)
    return True


FAKE_SYMBOL_CHAR_RE = re.compile(r"[\u2500-\u257f\u2580-\u259f\u24b6-\u24e9\u2620-\u262f\u2302\u03a8]")
VALID_OPTION_LABEL_RE = re.compile(r"^(?:[1-9]|[A-F]|[a-f]|[ア-オ]|[あ-お]|[①-⑩])$")
SPOILER_SUMMARY_CAPTION_RE = re.compile(
    r"一覧|まとめ|4方位と8方位|8方位の図|土地の高さと傾きの表し方|7地方区分|地方の地域区分|日本の都道府県(?:と旧国名)?$|形に特色のある都道府県"
)
PROMPT_REFERENCES_FIGURE_RE = re.compile(
    r"図\d*|表|グラフ|資料|写真|アイコン|右の|下の|上の|左の|次の(?:地図|年表|図|表|グラフ)"
)
META_CHOICE_RE = re.compile(r"^(?:すべて|どれも|いずれも)(?:正しい|正解|誤り|まちがい|当てはまる)")
FILL_MARKER_RE = re.compile(r"\[\s*(\d+)\s*\]")


def fix_broken_ruby_markup(text: str) -> str:
    """Fix malformed ruby syntax like 漢字([かんじ]) -> 漢字（かんじ） without touching valid [漢字|かんじ]."""
    return re.sub(r"\(\[([^\]|]+)\]\)", r"（\1）", str(text or "")).strip()


def _has_fake_unicode_symbol_choices(prompt: str, choices: list[str]) -> bool:
    """Detect hallucinated Unicode/box-drawing characters standing in for graphical map/science symbols."""
    clean_prompt = strip_ruby_markup(prompt)
    clean_choices = [strip_ruby_markup(c) for c in choices]
    if any(FAKE_SYMBOL_CHAR_RE.search(c) for c in clean_choices):
        return True
    if re.search(r"地図記号|天気記号|回路図記号", clean_prompt):
        short_non_label = sum(
            1 for c in clean_choices if len(c) == 1 and not VALID_OPTION_LABEL_RE.match(c)
        )
        if short_non_label >= 2:
            return True
    return False


def _sanitize_spoiler_caption(
    caption: str, prompt: str, q_type: str, answer_terms: list[str]
) -> str:
    """Replace diagram caption with a generic label if it leaks the answer text."""
    clean_cap = strip_ruby_markup(caption)
    if not clean_cap:
        return "資料の図（タップで拡大）"
    for term in answer_terms:
        clean_term = strip_ruby_markup(term)
        if len(clean_term) >= 2 and clean_term in clean_cap:
            return "資料の図（タップで拡大）"
    if q_type == "fill_tiles" and answer_terms:
        clean_prompt = strip_ruby_markup(prompt)
        for m in FILL_MARKER_RE.finditer(clean_prompt):
            idx = int(m.group(1)) - 1
            if 0 <= idx < len(answer_terms):
                # Reconstruct the immediate phrase around the filled blank (e.g. 高福祉[ 1 ]負担 -> 高福祉高負担)
                left_seg = re.search(
                    r"([ぁ-んァ-ヶ一-龥A-Za-z0-9]{1,8})$", clean_prompt[: m.start()].rstrip()
                )
                right_seg = re.search(
                    r"^([ぁ-んァ-ヶ一-龥A-Za-z0-9]{1,8})", clean_prompt[m.end() :].lstrip()
                )
                filled_phrase = (
                    (left_seg.group(1) if left_seg else "")
                    + strip_ruby_markup(answer_terms[idx])
                    + (right_seg.group(1) if right_seg else "")
                )
                if len(filled_phrase) >= 3 and filled_phrase in clean_cap:
                    return "資料の図（タップで拡大）"
    return caption


def _append_review_note(existing: str, addition: str) -> str:
    if not existing:
        return addition
    if addition in existing:
        return existing
    return f"{existing} / {addition}"


def normalize_questions_and_crop_diagrams(
    raw_questions: list[Any],
    unit_id: str,
    problem_pdf_path: Path,
    answer_pdf_path: Path,
    protected_asset_names: set[str] | None = None,
) -> tuple[list[dict[str, Any]], int]:
    """Validate/normalize Gemini questions, apply quality guards, and generate cropped PNG diagrams."""
    protected = protected_asset_names or set()
    unit_assets_dir = ASSETS_DIR / unit_id
    # Remove stale generated assets for this unit before rebuilding (preserve vp_*.png and locked question figs)
    if unit_assets_dir.exists():
        for old_file in unit_assets_dir.glob("fig_*.png"):
            if old_file.name not in protected:
                old_file.unlink(missing_ok=True)

    prob_doc = pymupdf.open(str(problem_pdf_path))
    ans_doc = pymupdf.open(str(answer_pdf_path))
    prob_page_cache: dict[int, tuple[Image.Image, dict[str, Any]]] = {}
    ans_page_cache: dict[int, tuple[Image.Image, dict[str, Any]]] = {}
    crop_cache: dict[tuple[Any, ...], str] = {}
    fig_counter = 0
    normalized: list[dict[str, Any]] = []

    try:
        for idx, raw in enumerate(raw_questions or [], start=1):
            if not isinstance(raw, dict):
                continue
            q_type = raw.get("type", "choice")
            if q_type not in ("choice", "fill_tiles", "order"):
                continue
            prompt = fix_broken_ruby_markup(raw.get("prompt") or "")
            if not prompt:
                continue

            origin = "arranged" if str(raw.get("origin") or "").strip().lower() == "arranged" else "textbook"
            needs_review = bool(raw.get("needsReview"))
            review_note = str(raw.get("reviewNote") or "").strip()
            answer_terms: list[str] = []
            type_payload: dict[str, Any] = {}

            if q_type == "choice":
                choices = [fix_broken_ruby_markup(c) for c in (raw.get("choices") or []) if str(c).strip()]
                if len(choices) < 2:
                    continue
                try:
                    ans_idx = int(raw.get("answerIndex", -1))
                except (TypeError, ValueError):
                    continue
                if ans_idx < 0 or ans_idx >= len(choices):
                    continue
                if _has_fake_unicode_symbol_choices(prompt, choices):
                    print(
                        f"  -> [Guard] Dropped hallucinated Unicode symbol question #{idx}: "
                        f"{strip_ruby_markup(prompt)[:40]}"
                    )
                    continue
                if any(META_CHOICE_RE.match(strip_ruby_markup(c)) for c in choices):
                    needs_review = True
                    review_note = _append_review_note(review_note, "メタ選択肢(すべて正しい等)を要確認")
                answer_terms = [choices[ans_idx]]
                type_payload = {"choices": choices, "answerIndex": ans_idx}

            elif q_type == "fill_tiles":
                blanks = [fix_broken_ruby_markup(b) for b in (raw.get("blanks") or []) if str(b).strip()]
                if not blanks:
                    continue
                markers = FILL_MARKER_RE.findall(prompt)
                if not markers:
                    print(
                        f"  -> [Guard] Dropped fill_tiles without [ 1 ] marker #{idx}: "
                        f"{strip_ruby_markup(prompt)[:40]}"
                    )
                    continue
                if len(markers) != len(blanks):
                    needs_review = True
                    review_note = _append_review_note(
                        review_note, f"空欄数({len(markers)})と解答数({len(blanks)})の不一致を要確認"
                    )
                distractors = [
                    fix_broken_ruby_markup(d)
                    for d in (raw.get("distractors") or [])
                    if str(d).strip() and fix_broken_ruby_markup(d) not in blanks
                ]
                answer_terms = list(blanks)
                type_payload = {"blanks": blanks, "distractors": distractors}
                if isinstance(raw.get("unorderedBlanks"), bool):
                    type_payload["unorderedBlanks"] = raw["unorderedBlanks"]

            elif q_type == "order":
                items = [fix_broken_ruby_markup(it) for it in (raw.get("items") or []) if str(it).strip()]
                if len(items) < 2:
                    continue
                if len(items) > 4:
                    needs_review = True
                    review_note = _append_review_note(review_note, "並べ替え項目数が5以上のため基準混在を要確認")
                answer_terms = list(items)
                type_payload = {"items": items}

            image_rel_path: str | None = None
            image_caption = ""
            removed_image_rel_path: str | None = None
            removed_image_caption = ""

            def _crop_one_diagram(diag_obj: dict[str, Any], caption_override: str = "") -> tuple[str | None, str]:
                nonlocal fig_counter
                src_k = "answer" if diag_obj.get("source_pdf") == "answer" else "problem"
                p_num = int(diag_obj["page"])
                b2d = diag_obj["box_2d"]
                mboxes = diag_obj.get("mask_boxes") or []
                c_mode = "symbol" if str(diag_obj.get("crop_mode") or "").strip().lower() == "symbol" else "standard"
                cap = caption_override or fix_broken_ruby_markup(
                    diag_obj.get("caption")
                    or ("この記号は何を表す？（タップで拡大）" if c_mode == "symbol" else "資料の図（タップで拡大）")
                )
                cap = _sanitize_spoiler_caption(cap, prompt, q_type, answer_terms)
                quant_v = 5 if c_mode == "symbol" else 20
                if not isinstance(b2d, list) or len(b2d) != 4:
                    return None, ""
                c_key = (
                    src_k,
                    p_num,
                    c_mode,
                    tuple(round(float(v) / quant_v) for v in b2d),
                    len(mboxes) if isinstance(mboxes, list) else 0,
                )
                if c_key in crop_cache:
                    return crop_cache[c_key], cap
                fig_counter += 1
                while f"fig_{fig_counter:02d}.png" in protected:
                    fig_counter += 1
                fn = f"fig_{fig_counter:02d}.png"
                dst = unit_assets_dir / fn
                d_doc = ans_doc if src_k == "answer" else prob_doc
                p_c = ans_page_cache if src_k == "answer" else prob_page_cache
                ok_c = crop_diagram_from_pdf(
                    d_doc, p_num, b2d, mboxes, dst, page_cache=p_c, crop_mode=c_mode
                )
                if ok_c:
                    rel = f"assets/{unit_id}/{fn}"
                    crop_cache[c_key] = rel
                    return rel, cap
                fig_counter -= 1
                return None, ""

            diagram = raw.get("diagram")
            removed_diag = raw.get("_removed_diagram")
            if isinstance(diagram, dict) and diagram.get("page") and diagram.get("box_2d"):
                mask_boxes = diagram.get("mask_boxes") or []
                crop_mode = "symbol" if str(diagram.get("crop_mode") or "").strip().lower() == "symbol" else "standard"
                raw_caption = fix_broken_ruby_markup(
                    diagram.get("caption")
                    or ("この記号は何を表す？（タップで拡大）" if crop_mode == "symbol" else "資料の図（タップで拡大）")
                )
                clean_cap = strip_ruby_markup(raw_caption)
                clean_prompt = strip_ruby_markup(prompt)
                has_masks = isinstance(mask_boxes, list) and len(mask_boxes) > 0

                # Guard: strip obvious summary/overview spoiler figures when prompt works standalone
                if (
                    crop_mode != "symbol"
                    and not has_masks
                    and SPOILER_SUMMARY_CAPTION_RE.search(clean_cap)
                    and not PROMPT_REFERENCES_FIGURE_RE.search(clean_prompt)
                ):
                    print(
                        f"  -> [Guard] Stripped spoiler summary diagram '{clean_cap}' from #{idx} (kept backup for 1-click undo)"
                    )
                    removed_image_rel_path, removed_image_caption = _crop_one_diagram(diagram, raw_caption)
                    needs_review = True
                    review_note = _append_review_note(
                        review_note, f"まとめ図({clean_cap})を自動除外（必要なら戻せます）"
                    )
                else:
                    if crop_mode != "symbol" and not has_masks and "一覧" in clean_cap:
                        needs_review = True
                        review_note = _append_review_note(
                            review_note, "一覧図に答えが写っていないか要確認"
                        )
                    image_rel_path, image_caption = _crop_one_diagram(diagram, raw_caption)
            elif isinstance(removed_diag, dict) and removed_diag.get("page") and removed_diag.get("box_2d"):
                # Stage 2 review stripped the diagram -> keep cropped image as removedImage for 1-click restore in Admin UI
                removed_image_rel_path, removed_image_caption = _crop_one_diagram(removed_diag)

            # Guard: catch figure-dependent prompt left with no diagram (e.g. "斜面ア〜ウのうち...")
            if image_rel_path is None:
                clean_p = strip_ruby_markup(prompt)
                has_orphan_ref = bool(
                    re.search(
                        r"斜面[アイウ]|図中の|地図中の|右の(?:図|地図|表|グラフ)|下の(?:図|地図|表)|ア[〜～][ウエ]|取り札",
                        clean_p,
                    )
                )
                if q_type == "choice":
                    clean_ch = [strip_ruby_markup(c) for c in type_payload.get("choices", [])]
                    if sum(1 for c in clean_ch if re.match(r"^[ア-エA-D①-④]$", c)) >= 3:
                        has_orphan_ref = True
                if has_orphan_ref:
                    needs_review = True
                    review_note = _append_review_note(
                        review_note, "図版が未添付のまま図記号(ア〜ウ等)を参照しているため要確認"
                    )

            passage_text = fix_broken_ruby_markup(raw.get("passage") or "")
            passage_title = fix_broken_ruby_markup(raw.get("passageTitle") or "")

            # Guard: catch reading-comprehension prompt missing passage text
            if not passage_text and image_rel_path is None:
                clean_p_psg = strip_ruby_markup(prompt)
                if re.search(
                    r"\d+段落|段落では|傍線|下線|筆者|主人公|登場人物|この文章|本文(?:から|中|の)|この(?:短歌|俳句)",
                    clean_p_psg,
                ):
                    needs_review = True
                    review_note = _append_review_note(
                        review_note, "読解本文(passage)が未添付のため要確認"
                    )

            base_q: dict[str, Any] = {
                "id": f"q{len(normalized) + 1}",
                "type": q_type,
                "origin": origin,
                "prompt": prompt,
                "image": image_rel_path,
                "imageCaption": image_caption if image_rel_path else "",
                "explanation": fix_broken_ruby_markup(raw.get("explanation") or ""),
                "tag": str(raw.get("tag") or "").strip(),
            }
            if passage_text:
                base_q["passage"] = passage_text
                if passage_title:
                    base_q["passageTitle"] = passage_title
            if removed_image_rel_path and not image_rel_path:
                base_q["removedImage"] = removed_image_rel_path
                base_q["removedImageCaption"] = removed_image_caption
            base_q.update(type_payload)
            if needs_review:
                base_q["needsReview"] = True
            if review_note:
                base_q["reviewNote"] = review_note

            normalized.append(base_q)
    finally:
        prob_doc.close()
        ans_doc.close()

    return normalized, fig_counter


def load_existing_catalog() -> dict[str, Any]:
    if CATALOG_PATH.exists():
        try:
            data = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("units"), list):
                return data
        except Exception as exc:
            print(f"[Warn] 既存catalog.jsonの読み込みに失敗したため新規作成します: {exc}")
    return {"version": 2, "updatedAt": now_iso(), "units": []}


def needs_rebuild(pair: DriveUnitPair, existing_entry: dict[str, Any] | None, force: bool) -> bool:
    if force or not existing_entry:
        return True
    unit_file = REPO_ROOT / existing_entry.get("file", f"units/{pair.unit_id}.json")
    if not unit_file.exists():
        return True
    src = existing_entry.get("source") or {}
    if src.get("pipelineVersion") != PIPELINE_VERSION:
        return True
    if src.get("problemFileId") != pair.problem_file["id"]:
        return True
    if src.get("answerFileId") != pair.answer_file["id"]:
        return True
    if src.get("problemModifiedTime") != pair.problem_file.get("modifiedTime"):
        return True
    if src.get("answerModifiedTime") != pair.answer_file.get("modifiedTime"):
        return True
    return False


def render_problem_pdf_pages(
    problem_pdf_path: Path, unit_id: str, dpi: int = 135, max_edge: int = 1400
) -> list[dict[str, Any]]:
    """Render problem PDF pages as lightweight JPEGs under pages/<unit_id>/ for the admin Seed Cropper UI."""
    unit_pages_dir = PAGES_DIR / unit_id
    unit_pages_dir.mkdir(parents=True, exist_ok=True)
    for old_jpg in unit_pages_dir.glob("p*.jpg"):
        old_jpg.unlink(missing_ok=True)

    pages_meta: list[dict[str, Any]] = []
    doc = pymupdf.open(str(problem_pdf_path))
    try:
        scale = dpi / 72.0
        for idx in range(len(doc)):
            page = doc[idx]
            pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
            img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
            if max(img.width, img.height) > max_edge:
                img.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
            fname = f"p{idx + 1}.jpg"
            dest = unit_pages_dir / fname
            img.save(dest, format="JPEG", quality=82, optimize=True)
            pages_meta.append(
                {
                    "page": idx + 1,
                    "image": f"pages/{unit_id}/{fname}",
                    "width": img.width,
                    "height": img.height,
                }
            )
    finally:
        doc.close()
    return pages_meta


def load_existing_seed(unit_id: str) -> dict[str, Any] | None:
    seed_path = SEEDS_DIR / f"{unit_id}.json"
    if not seed_path.exists():
        return None
    try:
        data = json.loads(seed_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception as exc:
        print(f"  -> [Warn] Existing seed load skipped for {unit_id}: {exc}", flush=True)
        return None


def save_seed_file(unit_id: str, seed_data: dict[str, Any]) -> None:
    SEEDS_DIR.mkdir(parents=True, exist_ok=True)
    seed_path = SEEDS_DIR / f"{unit_id}.json"
    seed_path.write_text(
        json.dumps(seed_data, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def generate_questions_from_visual_pairs(visual_pairs: list[Any]) -> list[dict[str, Any]]:
    """
    Python twin of JS core.js generateQuestionsFromVisualPairs:
    Deterministically builds zero-hallucination, spoiler-free questions from user-curated visualPairs.
    """
    valid: list[dict[str, str]] = []
    for idx, vp in enumerate(visual_pairs or [], start=1):
        if not isinstance(vp, dict):
            continue
        label = str(vp.get("label") or "").strip()
        image = str(vp.get("image") or "").strip()
        if not label or not image:
            continue
        valid.append(
            {
                "id": str(vp.get("id") or f"vp_{idx}").strip(),
                "group": str(vp.get("group") or "図記号").strip(),
                "label": label,
                "hint": str(vp.get("hint") or "").strip(),
                "image": image,
            }
        )

    if len(valid) < 2:
        return []

    def pick_distractors(target: dict[str, str], count: int = 3) -> list[dict[str, str]]:
        same_group = [p for p in valid if p["label"] != target["label"] and p["group"] == target["group"]]
        other_group = [p for p in valid if p["label"] != target["label"] and p["group"] != target["group"]]
        seen = {target["label"]}
        unique: list[dict[str, str]] = []
        for item in same_group + other_group:
            if item["label"] not in seen:
                seen.add(item["label"])
                unique.append(item)
        if not unique:
            return []
        key = f"{target['id']}:{target['label']}"
        h = 0
        for ch in key:
            h = (h * 31 + ord(ch)) & 0xFFFFFFFF
        start = h % len(unique)
        picked: list[dict[str, str]] = []
        picked_labels: set[str] = set()
        for i in range(min(count, len(unique))):
            cand = unique[(start + i * 2) % len(unique)]
            if cand["label"] not in picked_labels:
                picked_labels.add(cand["label"])
                picked.append(cand)
        if len(picked) < min(count, len(unique)):
            for i in range(len(unique)):
                if len(picked) >= count:
                    break
                cand = unique[(start + i) % len(unique)]
                if cand["label"] not in picked_labels:
                    picked_labels.add(cand["label"])
                    picked.append(cand)
        return picked

    out: list[dict[str, Any]] = []
    for vp in valid:
        distractors = pick_distractors(vp, 3)
        if not distractors:
            continue
        all_labels = [vp["label"]] + [d["label"] for d in distractors]
        all_images = [vp["image"]] + [d["image"] for d in distractors]
        hint_sentence = f"（{vp['hint']}）" if vp["hint"] else ""

        out.append(
            {
                "id": f"vp_{vp['id']}_img2name",
                "type": "choice",
                "origin": "textbook",
                "sourceType": "visual_pair",
                "prompt": f"この図が表す「{vp['group']}」はどれか。",
                "image": vp["image"],
                "imageCaption": f"{vp['group']}（タップで拡大）",
                "choices": all_labels,
                "answerIndex": 0,
                "explanation": f"この{vp['group']}は「{vp['label']}」です。{hint_sentence}",
                "tag": vp["group"],
            }
        )
        if len(all_images) >= 4:
            out.append(
                {
                    "id": f"vp_{vp['id']}_name2img",
                    "type": "choice",
                    "origin": "arranged",
                    "sourceType": "visual_pair",
                    "choiceMode": "image",
                    "prompt": f"「{vp['label']}」を表す{vp['group']}はどれか。",
                    "image": None,
                    "imageCaption": "",
                    "choices": all_labels,
                    "choiceImages": all_images,
                    "answerIndex": 0,
                    "explanation": f"「{vp['label']}」の{vp['group']}は正解の図のとおりです。{hint_sentence}",
                    "tag": vp["group"],
                }
            )
        if len(vp["hint"]) >= 5:
            out.append(
                {
                    "id": f"vp_{vp['id']}_hint2name",
                    "type": "choice",
                    "origin": "arranged",
                    "sourceType": "visual_pair",
                    "prompt": f"次の特徴に当てはまる{vp['group']}はどれか。\n「{vp['hint']}」",
                    "image": None,
                    "imageCaption": "",
                    "choices": all_labels,
                    "answerIndex": 0,
                    "explanation": f"「{vp['hint']}」は「{vp['label']}」の{vp['group']}の特徴です。",
                    "tag": vp["group"],
                }
            )
    return out


def build_sequence_extraction_prompt(pair: DriveUnitPair) -> str:
    path_str = " / ".join(pair.folder_path) if pair.folder_path else "おまけ"
    return f"""あなたは小学生向け学習アプリの教材データ抽出エキスパートです。
添付したPDF（`{pair.problem_file['name']}`、フォルダ `{path_str}`、タイトル `{pair.title}`）に記載されている「順番に覚えるリスト（技の順番・手順・連続演技など）」を、**1つ残らず正確にJSON形式へ抽出**してください。

## 厳守ルール
1. 種目・カテゴリごと（例：「トランポリン」「マット」など）に `sequences` 配列の要素を分けてください。
2. 各 `steps` 配列は **①番目から最後の番号まで、1つも省略せず・統合せず・順番を変えずにそのまま** 書き出してください。
   - **重要**：同じ名前の技が別の番号に複数回登場する場合（例：②側転 と ⑩側転、⑥かえるの足たたき と ⑨かえるの足たたき）は、**必ず重複をそのまま残して別々の要素として収録**してください。
   - 先頭の丸数字（①②③…や1. 2.）は `steps` の文字列には含めないでください（例：`①1回ひねり` → `"1回ひねり"`）。
3. PDFにふりがな（ルビ）が付いている難しい漢字には `[漢字|ふりがな]` 形式でルビを付けて構いません（例：`[側転|そくてん]`、`[開脚後転|かいきゃくこうてん]`、`[伸膝後転|しんしつこうてん]`）。ルビが不要な平易な文字やひらがなには付けないでください。
4. 種目ごとの注記（例：「計8連続 ※後ろ向きでのスタートになります」など）があれば `note` にそのまま入れてください。
5. 出力は純粋なJSONオブジェクトのみ（Markdownコードブロックや前置き不要）。

## 出力JSONスキーマ
{{
  "title": "{pair.title}",
  "subtitle": "例: トランポリン（8連続）・マット（12連続）の技の順番をマスター！",
  "icon": "🤸",
  "sequences": [
    {{
      "id": "seq_1",
      "title": "トランポリン",
      "icon": "🤸",
      "note": "計8連続 ※後ろ向きでのスタートになります",
      "steps": ["1回ひねり", "しりうち半分ひねりしりうち〜[閉脚腹|へいきゃくはら]うち"]
    }}
  ]
}}
"""


def generate_baseline_questions_from_sequences(sequences: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Build deterministic fallback questions from sequence lists so standard mastery & review work too."""
    questions: list[dict[str, Any]] = []
    q_num = 1
    for seq in sequences:
        s_title = str(seq.get("title") or "順番").strip()
        steps = [str(s).strip() for s in (seq.get("steps") or []) if str(s).strip()]
        if len(steps) < 2:
            continue

        # 1. Chunked 4-step ordering questions across the full sequence
        chunk_size = 4 if len(steps) >= 4 else len(steps)
        start = 0
        while start < len(steps):
            end = min(len(steps), start + chunk_size)
            if end - start < 2 and start > 0:
                start = max(0, len(steps) - chunk_size)
                end = len(steps)
            sub = steps[start:end]
            prev_hint = f"（直前は {start}番目「{steps[start - 1]}」）" if start > 0 else "（スタートから）"
            questions.append(
                {
                    "id": f"seq_ord_{q_num}",
                    "type": "order",
                    "origin": "textbook",
                    "sourceType": "sequence",
                    "prompt": f"【{s_title}】{start + 1}番目〜{end}番目の技を順番どおりに並べよう！{prev_hint}",
                    "items": sub,
                    "explanation": " → ".join(f"({start + idx + 1}) {st}" for idx, st in enumerate(sub)),
                    "tag": s_title,
                }
            )
            q_num += 1
            if end >= len(steps):
                break
            start = end

        # 2. Next-step 4-choice questions (deduping identical step labels in choices)
        unique_pool = list(dict.fromkeys(steps))
        if len(unique_pool) >= 4:
            for idx in range(len(steps) - 1):
                cur_step = steps[idx]
                nxt_step = steps[idx + 1]
                distractors = [x for x in unique_pool if strip_ruby_markup(x) != strip_ruby_markup(nxt_step)]
                if len(distractors) < 3:
                    continue
                # Deterministic spread of distractors
                picked = []
                for j in range(3):
                    picked.append(distractors[(idx + j * 2) % len(distractors)])
                picked = list(dict.fromkeys(picked))
                for cand in distractors:
                    if len(picked) >= 3:
                        break
                    if cand not in picked:
                        picked.append(cand)
                questions.append(
                    {
                        "id": f"seq_next_{q_num}",
                        "type": "choice",
                        "origin": "arranged",
                        "sourceType": "sequence",
                        "prompt": f"【{s_title}】{idx + 1}番目「{cur_step}」の次（{idx + 2}番目）の技はどれか。",
                        "choices": [nxt_step] + picked[:3],
                        "answerIndex": 0,
                        "explanation": f"{s_title}の{idx + 1}番目「{cur_step}」の次は、{idx + 2}番目「{nxt_step}」です。",
                        "tag": s_title,
                    }
                )
                q_num += 1
    return questions


def process_sequence_unit(
    drive_service,
    gemini_client: genai.Client,
    pair: DriveUnitPair,
    model_name: str,
) -> tuple[dict[str, Any], int]:
    """Download a standalone sequence PDF and extract ordered routines (e.g. gymnastics tricks)."""
    with tempfile.TemporaryDirectory(prefix="study_quest_seq_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        pdf_path = tmp_dir / "sequence.pdf"
        print(f"  -> [Sequence] Downloading {pair.problem_file['name']}...", flush=True)
        download_drive_file(drive_service, pair.problem_file["id"], pdf_path)

        # Render pages for admin reference
        render_problem_pdf_pages(pdf_path, pair.unit_id)

        # Preserve manually locked sequences if present
        existing_unit_path = UNITS_DIR / f"{pair.unit_id}.json"
        existing_unit_data: dict[str, Any] = {}
        if existing_unit_path.exists():
            try:
                existing_unit_data = json.loads(existing_unit_path.read_text(encoding="utf-8"))
            except Exception:
                existing_unit_data = {}

        if existing_unit_data.get("sequencesLocked") and isinstance(existing_unit_data.get("sequences"), list) and existing_unit_data["sequences"]:
            sequences = existing_unit_data["sequences"]
            parsed_title = existing_unit_data.get("title") or pair.title
            parsed_subtitle = existing_unit_data.get("subtitle") or "技の順番をマスターしよう！"
            parsed_icon = existing_unit_data.get("icon") or "🤸"
            print(f"  -> [Sequence] Preserving {len(sequences)} locked sequence(s) from existing unit.", flush=True)
        else:
            prompt = build_sequence_extraction_prompt(pair)
            pdf_bytes = pdf_path.read_bytes()
            parts = [
                prompt,
                types.Part.from_bytes(data=pdf_bytes, mime_type="application/pdf"),
            ]
            print(f"  -> [Sequence] Calling Gemini ({model_name}) to extract ordered routines...", flush=True)
            raw_text, _ = generate_content_with_fallback(
                gemini_client,
                parts,
                model_name,
                "Sequence Extract",
                temperature=0.1,
            )
            parsed = extract_json_object(raw_text)
            raw_seqs = parsed.get("sequences") if isinstance(parsed, dict) else []
            sequences = []
            if isinstance(raw_seqs, list):
                for s_idx, s in enumerate(raw_seqs):
                    if not isinstance(s, dict):
                        continue
                    steps = [str(x).strip() for x in (s.get("steps") or []) if str(x).strip()]
                    if len(steps) < 2:
                        continue
                    sequences.append(
                        {
                            "id": str(s.get("id") or f"seq_{s_idx + 1}").strip(),
                            "title": str(s.get("title") or f"種目{s_idx + 1}").strip(),
                            "icon": str(s.get("icon") or "🤸").strip()[:4],
                            "note": str(s.get("note") or "").strip(),
                            "steps": steps,
                        }
                    )
            if not sequences:
                raise RuntimeError(f"{pair.title}: PDFから順番リストを読み取れませんでした。")
            parsed_title = strip_ruby_markup(parsed.get("title") or "") or pair.title
            parsed_subtitle = strip_ruby_markup(parsed.get("subtitle") or "") or "・".join(
                f"{s['title']}（{len(s['steps'])}連続）" for s in sequences
            )
            parsed_icon = str(parsed.get("icon") or "🤸").strip()[:4]
            print(
                "  -> [Sequence] Extracted: "
                + ", ".join(f"{s['title']}({len(s['steps'])}技)" for s in sequences),
                flush=True,
            )

        questions = generate_baseline_questions_from_sequences(sequences)
        unit_data: dict[str, Any] = {
            "id": pair.unit_id,
            "subject": pair.subject,
            "grade": pair.grade,
            "category": pair.category,
            "folderPath": pair.folder_path,
            "title": parsed_title,
            "subtitle": parsed_subtitle,
            "icon": parsed_icon,
            "order": pair.order,
            "unitKind": "sequence",
            "sequences": sequences,
            "sequencesLocked": bool(existing_unit_data.get("sequencesLocked", False)),
            "updatedAt": now_iso(),
            "source": {
                "provider": "gdrive",
                "pipelineVersion": PIPELINE_VERSION,
                "unitKind": "sequence",
                "folderPath": pair.folder_path,
                "problemFileId": pair.problem_file["id"],
                "problemFileName": pair.problem_file["name"],
                "problemModifiedTime": pair.problem_file.get("modifiedTime"),
                "answerFileId": pair.answer_file["id"],
                "answerFileName": pair.answer_file["name"],
                "answerModifiedTime": pair.answer_file.get("modifiedTime"),
            },
            "questions": questions,
        }
        return unit_data, 0


def process_unit(
    drive_service,
    gemini_client: genai.Client,
    pair: DriveUnitPair,
    model_name: str,
    review_model_name: str,
    target_count: int,
    arranged_count: int,
) -> tuple[dict[str, Any], int]:
    """Download PDFs, render pages, extract/preserve Seeds, generate & review questions, crop diagrams."""
    if pair.unit_kind == "sequence":
        return process_sequence_unit(drive_service, gemini_client, pair, model_name)
    with tempfile.TemporaryDirectory(prefix="study_quest_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        prob_path = tmp_dir / "problem.pdf"
        ans_path = tmp_dir / "answer.pdf"

        print(f"  -> Downloading {pair.problem_file['name']} & {pair.answer_file['name']}...", flush=True)
        download_drive_file(drive_service, pair.problem_file["id"], prob_path)
        download_drive_file(drive_service, pair.answer_file["id"], ans_path)

        print("  -> Rendering problem PDF pages for Admin Seed Cropper...", flush=True)
        pages_meta = render_problem_pdf_pages(prob_path, pair.unit_id)
        existing_seed = load_existing_seed(pair.unit_id) or {}
        preserved_visual_pairs = (
            existing_seed.get("visualPairs")
            if isinstance(existing_seed.get("visualPairs"), list)
            else []
        )

        print("  -> Uploading PDFs to Gemini File API...", flush=True)
        up_prob = upload_and_wait_gemini_file(gemini_client, prob_path, pair.problem_file["name"])
        up_ans = upload_and_wait_gemini_file(gemini_client, ans_path, pair.answer_file["name"])

        try:
            # Stage 1A: Extract structured Seeds (exercises + facts + passages), preserving any user-edited items
            extracted_exercises: list[dict[str, Any]] = []
            extracted_facts: list[dict[str, Any]] = []
            extracted_passages: list[dict[str, Any]] = []
            need_seed_extract = not (
                existing_seed.get("userEditedExercises")
                and existing_seed.get("userEditedFacts")
                and (pair.subject != "japanese" or existing_seed.get("userEditedPassages"))
            )
            if need_seed_extract:
                total_pages = len(pages_meta)
                try:
                    seed_prompt = build_seed_extraction_prompt(pair, total_pages=total_pages)
                    seed_text, _ = generate_content_with_fallback(
                        gemini_client,
                        [up_prob, up_ans, seed_prompt],
                        model_name,
                        "Stage 1A: Seed Extract",
                        temperature=0.1,
                    )
                    seed_parsed = extract_json_object(seed_text)
                    if isinstance(seed_parsed.get("exercises"), list):
                        for i, ex in enumerate(seed_parsed["exercises"], start=1):
                            if not isinstance(ex, dict) or not str(ex.get("prompt") or "").strip():
                                continue
                            pg_raw = ex.get("page")
                            try:
                                pg_int = int(pg_raw) if pg_raw is not None and str(pg_raw).strip() else 0
                            except (TypeError, ValueError):
                                pg_int = 0
                            extracted_exercises.append(
                                {
                                    "id": str(ex.get("id") or f"ex_{i}"),
                                    **({"page": pg_int} if 1 <= pg_int <= max(1, total_pages) else {}),
                                    "section": fix_broken_ruby_markup(ex.get("section") or f"練習問題 {i}"),
                                    "prompt": fix_broken_ruby_markup(ex.get("prompt") or ""),
                                    "answer": fix_broken_ruby_markup(ex.get("answer") or ""),
                                    "tag": str(ex.get("tag") or "").strip(),
                                }
                            )
                    if isinstance(seed_parsed.get("facts"), list):
                        extracted_facts = [
                            {
                                "id": str(f.get("id") or f"fact_{i}"),
                                "topic": fix_broken_ruby_markup(f.get("topic") or ""),
                                "statement": fix_broken_ruby_markup(f.get("statement") or ""),
                            }
                            for i, f in enumerate(seed_parsed["facts"], start=1)
                            if isinstance(f, dict) and str(f.get("statement") or "").strip()
                        ]
                    if isinstance(seed_parsed.get("passages"), list):
                        extracted_passages = [
                            {
                                "id": str(psg.get("id") or f"psg_{i}"),
                                "title": fix_broken_ruby_markup(psg.get("title") or f"文章 {i}"),
                                "text": fix_broken_ruby_markup(psg.get("text") or ""),
                            }
                            for i, psg in enumerate(seed_parsed["passages"], start=1)
                            if isinstance(psg, dict) and str(psg.get("text") or "").strip()
                        ]

                    # Automatic tail-page coverage check: if Gemini stopped early before the last 2 pages
                    # (e.g. skipped p.7-p.8 思考力問題 / レベルUP問題), run a targeted supplemental pass!
                    max_ex_page = max((int(ex.get("page") or 0) for ex in extracted_exercises), default=0)
                    if total_pages >= 5 and max_ex_page < total_pages - 1:
                        start_tail = max(max_ex_page + 1, total_pages - 1)
                        print(
                            f"  -> [Stage 1A-2] Tail pages p.{start_tail}-p.{total_pages} appear uncovered "
                            f"(max extracted page={max_ex_page}); running supplemental extraction...",
                            flush=True,
                        )
                        try:
                            tail_prompt = build_tail_pages_seed_prompt(pair, start_tail, total_pages)
                            tail_text, _ = generate_content_with_fallback(
                                gemini_client,
                                [up_prob, up_ans, tail_prompt],
                                model_name,
                                f"Stage 1A-2: Tail p.{start_tail}-{total_pages}",
                                temperature=0.1,
                            )
                            tail_parsed = extract_json_object(tail_text)
                            seen_ex_prompts = {
                                re.sub(r"\s+", "", strip_ruby_markup(ex["prompt"]))
                                for ex in extracted_exercises
                            }
                            added_tail = 0
                            for ex in tail_parsed.get("exercises") or []:
                                if not isinstance(ex, dict):
                                    continue
                                p_txt = fix_broken_ruby_markup(ex.get("prompt") or "")
                                if not p_txt:
                                    continue
                                norm_p = re.sub(r"\s+", "", strip_ruby_markup(p_txt))
                                if norm_p in seen_ex_prompts:
                                    continue
                                seen_ex_prompts.add(norm_p)
                                pg_raw = ex.get("page")
                                try:
                                    pg_int = int(pg_raw) if pg_raw is not None else start_tail
                                except (TypeError, ValueError):
                                    pg_int = start_tail
                                extracted_exercises.append(
                                    {
                                        "id": f"ex_{len(extracted_exercises) + 1}",
                                        "page": max(start_tail, min(total_pages, pg_int)),
                                        "section": fix_broken_ruby_markup(ex.get("section") or f"思考力問題 (p.{pg_int})"),
                                        "prompt": p_txt,
                                        "answer": fix_broken_ruby_markup(ex.get("answer") or ""),
                                        "tag": str(ex.get("tag") or "思考力問題").strip(),
                                    }
                                )
                                added_tail += 1
                            print(
                                f"  -> [Stage 1A-2] Added {added_tail} supplemental exercise(s) from p.{start_tail}-p.{total_pages}.",
                                flush=True,
                            )
                        except Exception as tail_exc:
                            print(f"  -> [Warn] Tail-page extraction skipped: {tail_exc}", flush=True)

                    print(
                        f"  -> [Stage 1A: Seed Extract] exercises={len(extracted_exercises)}, "
                        f"facts={len(extracted_facts)}, passages={len(extracted_passages)}, "
                        f"preserved visualPairs={len(preserved_visual_pairs)}",
                        flush=True,
                    )
                except Exception as seed_exc:
                    print(f"  -> [Warn] Seed extraction skipped due to error: {seed_exc}", flush=True)

            seed_data: dict[str, Any] = {
                "version": 1,
                "unitId": pair.unit_id,
                "title": pair.title,
                "updatedAt": now_iso(),
                "pages": pages_meta,
                "visualPairs": preserved_visual_pairs,
                "exercises": (
                    existing_seed.get("exercises")
                    if existing_seed.get("userEditedExercises") and isinstance(existing_seed.get("exercises"), list)
                    else extracted_exercises
                ),
                "facts": (
                    existing_seed.get("facts")
                    if existing_seed.get("userEditedFacts") and isinstance(existing_seed.get("facts"), list)
                    else extracted_facts
                ),
                "passages": (
                    existing_seed.get("passages")
                    if existing_seed.get("userEditedPassages") and isinstance(existing_seed.get("passages"), list)
                    else extracted_passages
                ),
                "userEditedExercises": bool(existing_seed.get("userEditedExercises")),
                "userEditedFacts": bool(existing_seed.get("userEditedFacts")),
                "userEditedPassages": bool(existing_seed.get("userEditedPassages")),
            }
            save_seed_file(pair.unit_id, seed_data)

            # Stage 1B: Generate textbook + arranged questions grounded in Seeds
            prompt = build_generation_prompt(pair, target_count, arranged_count, seed_data=seed_data)
            raw_text, _ = generate_content_with_fallback(
                gemini_client, [up_prob, up_ans, prompt], model_name, "Stage 1B: Generate", temperature=0.2
            )
            parsed = extract_json_object(raw_text)
            draft_questions = parsed.get("questions") or []

            # Stage 2: Independent adversarial review (catch double-true distractors & factual errors)
            final_raw_questions = draft_questions
            if isinstance(draft_questions, list) and len(draft_questions) > 0:
                eff_review_model = review_model_name or model_name
                try:
                    rev_prompt = build_review_prompt(pair, draft_questions)
                    rev_text, used_rev_model = generate_content_with_fallback(
                        gemini_client,
                        [up_prob, up_ans, rev_prompt],
                        eff_review_model,
                        "Stage 2: Review",
                        temperature=0.1,
                    )
                    rev_parsed = extract_json_object(rev_text)
                    rev_questions = rev_parsed.get("questions")
                    if isinstance(rev_questions, list) and len(rev_questions) >= max(1, len(draft_questions) // 2):
                        # Restore diagram coordinates by id if the reviewer omitted any diagram object
                        draft_by_id = {
                            str(q.get("id")): q for q in draft_questions if isinstance(q, dict) and q.get("id")
                        }
                        for rq in rev_questions:
                            if not isinstance(rq, dict):
                                continue
                            orig = draft_by_id.get(str(rq.get("id")))
                            if orig and "diagram" not in rq and orig.get("diagram"):
                                rq["diagram"] = orig["diagram"]
                            elif orig and orig.get("diagram") and not rq.get("diagram"):
                                # Stage 2 intentionally removed the diagram -> preserve original so Admin UI can 1-click undo!
                                rq["_removed_diagram"] = orig["diagram"]
                            if orig and "origin" not in rq and orig.get("origin"):
                                rq["origin"] = orig["origin"]
                            if orig and not rq.get("passage") and orig.get("passage"):
                                rq["passage"] = orig["passage"]
                                if orig.get("passageTitle") and not rq.get("passageTitle"):
                                    rq["passageTitle"] = orig["passageTitle"]
                        flagged = sum(1 for q in rev_questions if isinstance(q, dict) and q.get("needsReview"))
                        print(
                            f"  -> [Stage 2: Review] Verified {len(rev_questions)} questions with {used_rev_model} "
                            f"(flagged/fixed: {flagged}).",
                            flush=True,
                        )
                        final_raw_questions = rev_questions
                    else:
                        print("  -> [Warn] Review pass returned unexpected count; keeping Stage 1B draft.", flush=True)
                except Exception as rev_exc:
                    print(f"  -> [Warn] Review pass skipped due to error: {rev_exc}", flush=True)
        finally:
            # Always clean up temporary uploaded files on Gemini servers
            for f_obj in (up_prob, up_ans):
                try:
                    gemini_client.files.delete(name=f_obj.name)
                except Exception:
                    pass

        # Load any manually locked questions from the existing unit JSON so force_rebuild never erases manual edits
        locked_questions: list[dict[str, Any]] = []
        protected_assets: set[str] = set()
        existing_unit_path = UNITS_DIR / f"{pair.unit_id}.json"
        if existing_unit_path.exists():
            try:
                old_unit = json.loads(existing_unit_path.read_text(encoding="utf-8"))
                for oq in old_unit.get("questions") or []:
                    if isinstance(oq, dict) and oq.get("locked") and oq.get("sourceType") != "visual_pair":
                        locked_questions.append(oq)
                        if oq.get("image"):
                            protected_assets.add(Path(str(oq["image"])).name)
                        for ci in oq.get("choiceImages") or []:
                            if ci:
                                protected_assets.add(Path(str(ci)).name)
            except Exception as exc:
                print(f"  -> [Warn] Could not read existing locked questions: {exc}", flush=True)

        questions, fig_count = normalize_questions_and_crop_diagrams(
            final_raw_questions,
            pair.unit_id,
            prob_path,
            ans_path,
            protected_asset_names=protected_assets,
        )

        # Preserve manually locked questions without duplicating identical prompts
        if locked_questions:
            existing_prompts = {
                re.sub(r"\s+", "", strip_ruby_markup(q.get("prompt") or "")) for q in questions
            }
            existing_ids = {str(q.get("id") or "") for q in questions}
            restored_locked = 0
            for lq in locked_questions:
                norm_p = re.sub(r"\s+", "", strip_ruby_markup(lq.get("prompt") or ""))
                if norm_p and norm_p in existing_prompts:
                    # Replace the freshly generated duplicate with the user's locked version
                    questions = [
                        lq if re.sub(r"\s+", "", strip_ruby_markup(q.get("prompt") or "")) == norm_p else q
                        for q in questions
                    ]
                    restored_locked += 1
                    continue
                lq_copy = dict(lq)
                if not lq_copy.get("id") or str(lq_copy["id"]) in existing_ids:
                    lq_copy["id"] = f"locked_{restored_locked + 1}_{pair.unit_id[-4:]}"
                existing_ids.add(str(lq_copy["id"]))
                questions.append(lq_copy)
                restored_locked += 1
            print(
                f"  -> [Guard] Preserved {restored_locked} manually locked question(s) across rebuild.",
                flush=True,
            )

        # Stage 3: Append deterministic, spoiler-free questions from user-curated visualPairs
        vp_questions = generate_questions_from_visual_pairs(preserved_visual_pairs)
        if vp_questions:
            questions.extend(vp_questions)
            print(
                f"  -> [Stage 3: VisualPairs] Appended {len(vp_questions)} deterministic questions "
                f"from {len(preserved_visual_pairs)} visual pair(s).",
                flush=True,
            )

        if not questions:
            raise RuntimeError(f"{pair.title}: 有効な問題が1問も生成されませんでした。")

        default_icon = {"science": "🔬", "japanese": "📖", "bonus": "🎁"}.get(pair.subject, "🗺️")
        subtitle_parts = [p for p in [pair.grade, pair.category] if p]
        ai_subtitle = strip_ruby_markup(parsed.get("subtitle") or "")
        subtitle = ai_subtitle or " / ".join(subtitle_parts)
        clean_title = strip_ruby_markup(parsed.get("title") or "") or pair.title

        unit_data: dict[str, Any] = {
            "id": pair.unit_id,
            "subject": pair.subject,
            "grade": pair.grade,
            "category": pair.category,
            "folderPath": pair.folder_path,
            "title": clean_title,
            "subtitle": subtitle,
            "icon": str(parsed.get("icon") or default_icon).strip()[:4],
            "order": pair.order,
            "updatedAt": now_iso(),
            "source": {
                "provider": "gdrive",
                "pipelineVersion": PIPELINE_VERSION,
                "folderPath": pair.folder_path,
                "problemFileId": pair.problem_file["id"],
                "problemFileName": pair.problem_file["name"],
                "problemModifiedTime": pair.problem_file.get("modifiedTime"),
                "answerFileId": pair.answer_file["id"],
                "answerFileName": pair.answer_file["name"],
                "answerModifiedTime": pair.answer_file.get("modifiedTime"),
            },
            "questions": questions,
        }
        return unit_data, fig_count


def auto_resolve_reports_for_units(rebuilt_unit_ids: set[str]) -> int:
    """Auto-close open player reports for units that were just rebuilt so old reports never point to new question IDs."""
    if not rebuilt_unit_ids or not REPORTS_PATH.exists():
        return 0
    try:
        data = json.loads(REPORTS_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"[Warn] reports.jsonの読み込みに失敗したため自動クローズをスキップします: {exc}")
        return 0
    if not isinstance(data, dict) or not isinstance(data.get("reports"), list):
        return 0

    resolved_cnt = 0
    ts = now_iso()
    for rep in data["reports"]:
        if (
            isinstance(rep, dict)
            and rep.get("status") == "open"
            and rep.get("unitId") in rebuilt_unit_ids
        ):
            rep["status"] = "resolved"
            rep["resolvedAt"] = ts
            rep["resolvedBy"] = "auto_rebuild"
            rep["resolutionNote"] = f"単元の再構築 (v{PIPELINE_VERSION}) により自動クローズ"
            resolved_cnt += 1

    if resolved_cnt > 0:
        data["updatedAt"] = ts
        REPORTS_PATH.write_text(
            json.dumps(data, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"[Reports] Auto-resolved {resolved_cnt} open report(s) for rebuilt unit(s).")
    return resolved_cnt


def main() -> int:
    folder_id = os.environ.get("DRIVE_FOLDER_ID", "").strip() or DEFAULT_DRIVE_FOLDER_ID
    gemini_api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    force_rebuild = os.environ.get("FORCE_REBUILD", "false").strip().lower() == "true"
    target_filter = os.environ.get("TARGET_FILTER", "").strip()
    model_name = os.environ.get("GEMINI_MODEL", DEFAULT_GEMINI_MODEL).strip() or DEFAULT_GEMINI_MODEL
    review_model_name = os.environ.get("REVIEW_MODEL", "").strip()
    questions_per_unit = max(4, min(30, int(os.environ.get("QUESTIONS_PER_UNIT", "12") or "12")))
    arranged_per_unit = max(0, min(20, int(os.environ.get("ARRANGED_QUESTIONS_PER_UNIT", "8") or "8")))

    if not gemini_api_key:
        raise RuntimeError("GitHub Secrets に GEMINI_API_KEY を設定してください。")

    UNITS_DIR.mkdir(parents=True, exist_ok=True)
    ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    SEEDS_DIR.mkdir(parents=True, exist_ok=True)
    PAGES_DIR.mkdir(parents=True, exist_ok=True)

    drive_service = build_drive_service()
    # Explicit 180s HTTP timeout (in ms) so stalled API connections never hang until the 30-min job cap
    gemini_client = genai.Client(
        api_key=gemini_api_key,
        http_options=types.HttpOptions(timeout=180_000),
    )

    print(f"[Scan] Google Drive folder ID: {folder_id}", flush=True)
    pairs = discover_unit_pairs(drive_service, folder_id)
    print(f"[Scan] Found {len(pairs)} paired unit(s).", flush=True)

    catalog = load_existing_catalog()
    existing_by_id: dict[str, dict[str, Any]] = {
        u["id"]: u for u in catalog.get("units", []) if isinstance(u, dict) and u.get("id")
    }

    report_items: list[dict[str, Any]] = []
    built_unit_ids: set[str] = set()
    built_count = 0
    skipped_count = 0
    error_count = 0

    for pair in pairs:
        path_display = "/".join(pair.folder_path + [pair.raw_name])
        if target_filter and target_filter.lower() not in path_display.lower():
            continue

        existing_entry = existing_by_id.get(pair.unit_id)
        if not needs_rebuild(pair, existing_entry, force_rebuild):
            print(f"[Skip] Up-to-date: {path_display} ({pair.unit_id})")
            skipped_count += 1
            report_items.append(
                {
                    "unitId": pair.unit_id,
                    "title": pair.title,
                    "path": path_display,
                    "status": "skipped",
                    "questionCount": existing_entry.get("questionCount", 0),
                }
            )
            continue

        print(f"[Build] {path_display} -> {pair.unit_id}")
        try:
            unit_data, fig_count = process_unit(
                drive_service,
                gemini_client,
                pair,
                model_name,
                review_model_name,
                questions_per_unit,
                arranged_per_unit,
            )
            textbook_cnt = sum(1 for q in unit_data["questions"] if q.get("origin") != "arranged")
            arranged_cnt = sum(1 for q in unit_data["questions"] if q.get("origin") == "arranged")
            needs_review_cnt = sum(1 for q in unit_data["questions"] if q.get("needsReview"))
            unit_rel_path = f"units/{pair.unit_id}.json"
            (REPO_ROOT / unit_rel_path).write_text(
                json.dumps(unit_data, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            # Deduplicate any old unit entry that pointed to the exact same Drive problemFileId under a previous subject ID
            # (e.g. Japanese units previously classified as social_g5_... before v3.2)
            prob_fid = pair.problem_file["id"]
            stale_ids = [
                old_id
                for old_id, old_entry in list(existing_by_id.items())
                if old_id != pair.unit_id
                and (old_entry.get("source") or {}).get("problemFileId") == prob_fid
            ]
            for old_id in stale_ids:
                old_entry = existing_by_id.pop(old_id, None)
                old_file = REPO_ROOT / (old_entry.get("file") if isinstance(old_entry, dict) and old_entry.get("file") else f"units/{old_id}.json")
                if old_file.exists():
                    old_file.unlink(missing_ok=True)
                old_seed = SEEDS_DIR / f"{old_id}.json"
                if old_seed.exists():
                    old_seed.unlink(missing_ok=True)
                print(f"  -> [Migrate] Removed superseded duplicate unit {old_id} (replaced by {pair.unit_id})", flush=True)

            existing_by_id[pair.unit_id] = {
                "id": unit_data["id"],
                "subject": unit_data["subject"],
                "grade": unit_data["grade"],
                "category": unit_data["category"],
                "folderPath": unit_data["folderPath"],
                "title": unit_data["title"],
                "subtitle": unit_data["subtitle"],
                "icon": unit_data["icon"],
                "order": unit_data["order"],
                "unitKind": unit_data.get("unitKind", "standard"),
                "sequenceCount": len(unit_data.get("sequences") or []),
                "questionCount": len(unit_data["questions"]),
                "textbookCount": textbook_cnt,
                "arrangedCount": arranged_cnt,
                "needsReviewCount": needs_review_cnt,
                "diagramCount": fig_count,
                "file": unit_rel_path,
                "updatedAt": unit_data["updatedAt"],
                "source": unit_data["source"],
            }
            built_count += 1
            built_unit_ids.add(pair.unit_id)
            report_items.append(
                {
                    "unitId": pair.unit_id,
                    "title": unit_data["title"],
                    "path": path_display,
                    "status": "built",
                    "questionCount": len(unit_data["questions"]),
                    "textbookCount": textbook_cnt,
                    "arrangedCount": arranged_cnt,
                    "needsReviewCount": needs_review_cnt,
                    "diagramCount": fig_count,
                }
            )
            print(
                f"  -> Done: {len(unit_data['questions'])} questions "
                f"(textbook={textbook_cnt}, arranged={arranged_cnt}, flagged={needs_review_cnt}), "
                f"{fig_count} cropped diagrams."
            )
        except Exception as exc:
            error_count += 1
            print(f"  -> ERROR building {path_display}: {exc}", file=sys.stderr)
            report_items.append(
                {
                    "unitId": pair.unit_id,
                    "title": pair.title,
                    "path": path_display,
                    "status": "error",
                    "error": str(exc)[:300],
                }
            )

    if built_unit_ids:
        auto_resolve_reports_for_units(built_unit_ids)

    # Avoid noisy commits on scheduled no-op checks when everything is already up-to-date
    if built_count == 0 and error_count == 0 and CATALOG_PATH.exists() and BUILD_STATUS_PATH.exists():
        print("[Done] All units are already up-to-date; skipping catalog/status rewrite.")
        all_entries = list(existing_by_id.values())
    else:
        # Sort catalog cleanly by grade -> subject -> category -> order -> title
        all_entries = list(existing_by_id.values())
        all_entries.sort(
            key=lambda u: (
                str(u.get("grade") or ""),
                str(u.get("subject") or ""),
                str(u.get("category") or ""),
                int(u.get("order") if isinstance(u.get("order"), int) else 999),
                str(u.get("title") or ""),
            )
        )
        next_catalog = {
            "version": 2,
            "updatedAt": now_iso(),
            "units": all_entries,
        }
        CATALOG_PATH.write_text(
            json.dumps(next_catalog, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

        run_id = os.environ.get("GITHUB_RUN_ID", "")
        repo_slug = os.environ.get("GITHUB_REPOSITORY", "")
        server_url = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
        run_url = f"{server_url}/{repo_slug}/actions/runs/{run_id}" if run_id and repo_slug else ""

        run_status = "success" if error_count == 0 else ("partial_error" if built_count > 0 else "error")
        build_status = {
            "updatedAt": now_iso(),
            "status": run_status,
            "retryNeeded": error_count > 0,
            "pipelineVersion": PIPELINE_VERSION,
            "driveFolderId": folder_id,
            "model": model_name,
            "reviewModel": review_model_name or model_name,
            "forceRebuild": force_rebuild,
            "targetFilter": target_filter,
            "runUrl": run_url,
            "summary": {
                "discovered": len(pairs),
                "built": built_count,
                "skipped": skipped_count,
                "errors": error_count,
                "totalUnitsInCatalog": len(all_entries),
            },
            "items": report_items,
        }
        BUILD_STATUS_PATH.write_text(
            json.dumps(build_status, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    # Write GitHub Actions Step Summary if available
    summary_file = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_file:
        title_badge = "⚠️ Drive同期ビルド結果（リトライ待ちあり）" if error_count > 0 else "📚 Drive同期ビルド結果"
        lines = [
            f"## {title_badge}",
        ]
        if error_count > 0:
            lines.append(
                f"> [!WARNING]\n> **リトライが必要な単元が {error_count} 件あります。** "
                "成功した単元はすでに保存済みです。未完了分は次回の定期実行または管理画面からの再実行で自動的にリトライされます。"
            )
            lines.append("")
        lines.extend([
            f"- 検出単元ペア: **{len(pairs)}**",
            f"- 新規/更新ビルド: **{built_count}** / スキップ: **{skipped_count}** / **エラー（要リトライ）: {error_count}**",
            f"- カタログ総単元数: **{len(all_entries)}**",
            "",
            "| 状態 | パス | 単元名 | 問題数（教材/ランダム） | 図版数 |",
            "|---|---|---|---:|---:|",
        ])
        for it in report_items:
            badge = {"built": "✅ 構築", "skipped": "⏭️ 差分なし", "error": "🔁 要リトライ"}.get(
                it["status"], it["status"]
            )
            q_col = (
                f"{it.get('questionCount', '-')} ({it.get('textbookCount', 0)}/{it.get('arrangedCount', 0)})"
                if "textbookCount" in it
                else f"{it.get('questionCount', '-')}"
            )
            safe_title = strip_ruby_markup(it.get("title") or "").replace("|", "｜")
            safe_path = str(it.get("path") or "").replace("|", "｜")
            lines.append(
                f"| {badge} | `{safe_path}` | {safe_title} | "
                f"{q_col} | {it.get('diagramCount', '-')} |"
            )
        Path(summary_file).write_text("\n".join(lines) + "\n", encoding="utf-8")

    # Always return 0 here so the workflow commits/pushes any succeeded units + build_status.json;
    # the dedicated final workflow step inspects build_status.json and fails the CI run if errors > 0.
    return 0


if __name__ == "__main__":
    sys.exit(main())
