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

PIPELINE_VERSION = "2.4"
DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite"
FALLBACK_GEMINI_MODELS = ["gemini-3.5-flash-lite"]
DEFAULT_DRIVE_FOLDER_ID = "14yBlD5JWnq1-o2oHUfNsAYpeoLrV3j9m"
DRIVE_READONLY_SCOPES = ["https://www.googleapis.com/auth/drive.readonly"]

REPO_ROOT = Path(__file__).resolve().parent.parent
UNITS_DIR = REPO_ROOT / "units"
ASSETS_DIR = REPO_ROOT / "assets"
CATALOG_PATH = REPO_ROOT / "catalog.json"
BUILD_STATUS_PATH = REPO_ROOT / "build_status.json"

PROBLEM_SUFFIX_RE = re.compile(r"^(?P<base>.+?)[_＿\s]*問題\.pdf$", re.IGNORECASE)
ANSWER_SUFFIX_RE = re.compile(r"^(?P<base>.+?)[_＿\s]*解答\.pdf$", re.IGNORECASE)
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

    # Subject detection
    if re.search(r"理科|理系|生物|物理|化学|地学|science", joined_path, re.IGNORECASE):
        subject = "science"
    else:
        subject = "social"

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
        if clean_seg in ("社会", "理科", "社会科", "理科学"):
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


def build_generation_prompt(pair: DriveUnitPair, target_count: int, arranged_count: int) -> str:
    subj_jp = "理科" if pair.subject == "science" else "社会"
    path_str = " / ".join(pair.folder_path) if pair.folder_path else subj_jp
    arranged_block = (
        f"""
【2種類の問題（origin）を両方作成すること】
繰り返し学習で「問題文や位置の丸暗記」にならないよう、以下の2種類を必ず分けて作成し、各問題に `"origin"` を明記してください：

A. `"origin": "textbook"`（教材ストレート問題：**{target_count}問前後**）
   - 問題PDFのまとめ・基本問題・標準問題・思考力問題・解説コラムから、教材の内容をそのまま忠実に問題化したベース問題。

B. `"origin": "arranged"`（ランダム問題・オリジナルアレンジ類題：**{arranged_count}問前後**）
   - 同じ単元の重要知識・図表をベースに、**教材ストレート問題と丸かぶりしない別の切り口**で作った類題。以下のアレンジ手法をバランスよく使うこと：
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
- 問題数は **{target_count}問前後** とし、すべての問題に `"origin": "textbook"` を付けてください。
"""
    )
    return f"""あなたは小学生高学年（小学5〜6年生）向けの学習教材（佐鳴学院テキスト・ワーク）を、Duolingo風の反復練習クイズDBへ変換する専門編集者です。

添付した2つのPDFは以下のペアです：
- 1つ目のPDF: 問題冊子（`{pair.problem_file['name']}`）
- 2つ目のPDF: 解答・解説冊子（`{pair.answer_file['name']}`）
- 単元情報: フォルダ `{path_str}` ／ 単元名 `{pair.title}` ／ 科目 `{subj_jp}`

【最重要ルール（厳守）】
1. 問題PDFの解答欄や設問番号の近くに、手書きの「◎」「○」「☆」、チェックマーク、鉛筆の書き込みがある場合があります。**これらは完全に無視してください**（問題内容や正解の根拠に一切使わないこと）。
2. 正解と解説は、**必ず2つ目の「解答・解説PDF」と突き合わせて100%正確に検証**してください。解答PDF内の「解説」「覚えておこう」「これも知っとこ」等のコラム知識も積極的に問題化して構いません。
3. 自由記述・地図への直接書き込み（「下の図にかきなさい」等）はそのまま出さず、**4択クイズ（`choice`）・語群穴うめ（`fill_tiles`）・ならべかえ（`order`）** のいずれかに変換して出題してください（どうしても変換不能な作図のみ除外）。
{arranged_block}
4. 3種類の出題形式をバランスよく混ぜること：
   - `"choice"`: 4択クイズ（`choices`に4つの選択肢、`answerIndex`に0〜3の正解インデックス）
     - **【誤答作成の厳格ルール】**：不正解の3つの選択肢は、図表・本文・常識に照らして**「100%確実に誤り」と言い切れる内容**にすること。たとえばグラフ上で常に A < B なのに「常にBより少ない」のような「うっかり事実と一致してしまう誤答（二重正解）」を絶対に作らないこと。方向・時期・対象・数値を明確に反転させて明確な誤答を作ること。
     - 元の問題が語句の穴埋めや短い言葉で答えられる場合は、長い文章の4択を無理に作らず **`fill_tiles`（語群穴埋め）や短い語句の4択を優先**すること。
   - `"fill_tiles"`: 語群タップ穴うめ（問題文中の空欄を `[ 1 ]` `[ 2 ]` のように書き、`blanks`に正解語句の配列、`distractors`に紛らわしいダミー語句を2〜3個。空欄 `[ 1 ]` の数と `blanks` の要素数を必ず一致させること）
   - `"order"`: ならべかえ（時代順・大きさ順・手順など、`items`に正しい順番で3〜4個）
6. 小学5〜6年生に読みにくい漢字・地名・専門用語には `[漢字|かんじ]` 形式でふりがなを付けること（例: `[都道府県|とどうふけん]`、`[等高線|とうこうせん]`、`[自然災害伝承碑|しぜんさいがいでんしょうひ]`）。ただし `blanks` や `choices` の短い語句にも一貫して付けてよい。
7. すべての問題に、子どもが読んで「なるほど！」と定着する簡潔でわかりやすい解説（`explanation`）を付けること。
8. **図表・地図・グラフ・記号・写真・イラストを参照する問題**には、`diagram` オブジェクトを必ず指定してください。
   - `source_pdf`: `"problem"` または `"answer"`（通常は `"problem"`。解答PDFのコラム図を使う場合のみ `"answer"`）
   - `page`: 1始まりのページ番号（整数）
   - `box_2d`: `[ymin, xmin, ymax, xmax]`（0〜1000の正規化座標で、図表・タイトル・軸ラベル・凡例が途中で見切れないよう少し余裕をもって囲むこと）
   - `mask_boxes`: 図の中に答えの文字や手書きの◎○が入り込んで隠したい場合（またはまとめ表の名称を隠して出題する場合）のみ `[[ymin, xmin, ymax, xmax], ...]`（0〜1000のページ座標）を指定。不要なら空配列 `[]`。
   - 答えがそのまま書かれている「まとめ一覧表」を出題に使う場合は、必ず答え部分を `mask_boxes` で隠すか、図を使わないテキスト問題にすること。
   - **文章だけで構成された説明ボックス（テキストのみの囲み枠）は画像切り抜きせず**、必要な情報を問題文や解説に書いて `"diagram": null` にすること。`diagram` は地図・グラフ・数値表・地図記号・写真・イラストなど視覚情報が必要なものに限定すること。
   - `caption`: 図の短い見出し（例: `"地図記号の図（タップで拡大）"`）
   - 図を使わないテキスト問題では `"diagram": null` にすること。
   - テキストだけで完全に意味が通じる問題は無理に図を付けず `"diagram": null` にしてください。

【出力JSONフォーマット】
有効なJSONオブジェクトのみを出力してください（余計な前置きテキストなし）：
{{
  "title": "{pair.title}",
  "subtitle": "単元の内容を25文字以内で要約",
  "icon": "単元に合った絵文字1文字（例: 🗺️, 🌋, 📊, 🔬）",
  "questions": [
    {{
      "id": "q1",
      "type": "choice",
      "origin": "textbook",
      "prompt": "問題文...",
      "diagram": null,
      "choices": ["選択肢1", "選択肢2", "選択肢3", "選択肢4"],
      "answerIndex": 0,
      "explanation": "わかりやすい解説...",
      "tag": "小単元タグ（例: 地図記号）"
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
3. **語群穴埋め（`fill_tiles`）の整合チェック**：
   - 問題文中の `[ 1 ]` `[ 2 ]` ... の個数と `blanks` の個数が一致しているか確認すること。
   - `distractors` の語句を入れても意味が通って正解になり得るものがあれば、明確に不正解な語句に差し替えること。
4. **並べ替え（`order`）の順序チェック**：
   - `items` の順番が問題文の指示（古い順・北から南など）およびPDFの事実と100%一致しているか検証すること。
5. **図版（`diagram`）の維持**：
   - 各問題の `diagram` オブジェクト（`source_pdf`, `page`, `box_2d`, `mask_boxes`, `caption`）は削除・破壊せずそのまま維持すること。
6. **検品結果メタデータの付与**：
   - 問題に一切問題がなかった場合：`"needsReview": false`, `"reviewNote": ""`
   - あなたが選択肢や文面を自動修正した場合：`"needsReview": true`, `"reviewNote": "何を修正したか25文字以内で簡潔に記載（例：選択肢4が図と一致し二重正解だったため修正）"`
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
    """Call Gemini with exponential backoff + jitter on transient 503/500/504 and fallback on 404/429."""
    candidates = [preferred_model] + [m for m in FALLBACK_GEMINI_MODELS if m != preferred_model]
    retry_waits = [10, 20, 30, 45, 60, 60]
    last_exc: Exception | None = None

    for candidate_model in candidates:
        for attempt in range(len(retry_waits) + 1):
            print(
                f"  -> [{label}] Calling {candidate_model}"
                + (f" (retry {attempt}/{len(retry_waits)})..." if attempt > 0 else "...")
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
                    for code in ("503", "UNAVAILABLE", "500", "INTERNAL", "504", "DEADLINE_EXCEEDED")
                ):
                    if attempt < len(retry_waits):
                        wait_s = retry_waits[attempt] + round(random.uniform(0.0, 5.0), 1)
                        print(f"  -> [{label}] Transient server error (503/5xx), waiting {wait_s}s before retry...")
                        time.sleep(wait_s)
                        continue
                    break
                # Unavailable model or rate limit -> try fallback model
                if any(code in err_s for code in ("404", "NOT_FOUND", "429", "RESOURCE_EXHAUSTED")):
                    print(
                        f"  -> [{label}] Model '{candidate_model}' unavailable/limited, trying fallback..."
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
) -> bool:
    """Render page_num_1based, snap to detected frames, straighten, and crop [ymin, xmin, ymax, xmax]."""
    if not isinstance(box_2d, list) or len(box_2d) != 4:
        return False
    if page_num_1based < 1 or page_num_1based > len(pdf_doc):
        return False

    try:
        ymin, xmin, ymax, xmax = [float(v) for v in box_2d]
    except (TypeError, ValueError):
        return False

    # Clamp & sanity check
    ymin = max(0.0, min(1000.0, ymin))
    xmin = max(0.0, min(1000.0, xmin))
    ymax = max(0.0, min(1000.0, ymax))
    xmax = max(0.0, min(1000.0, xmax))
    if ymax - ymin < 25 or xmax - xmin < 25:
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


def normalize_questions_and_crop_diagrams(
    raw_questions: list[Any],
    unit_id: str,
    problem_pdf_path: Path,
    answer_pdf_path: Path,
) -> tuple[list[dict[str, Any]], int]:
    """Validate/normalize Gemini questions and generate cropped PNG diagrams."""
    unit_assets_dir = ASSETS_DIR / unit_id
    # Remove stale generated assets for this unit before rebuilding
    if unit_assets_dir.exists():
        for old_file in unit_assets_dir.glob("fig_*.png"):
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
            prompt = str(raw.get("prompt") or "").strip()
            if not prompt:
                continue

            image_rel_path: str | None = None
            image_caption = ""
            diagram = raw.get("diagram")
            if isinstance(diagram, dict) and diagram.get("page") and diagram.get("box_2d"):
                src_kind = "answer" if diagram.get("source_pdf") == "answer" else "problem"
                page_num = int(diagram["page"])
                box_2d = diagram["box_2d"]
                mask_boxes = diagram.get("mask_boxes") or []
                image_caption = str(diagram.get("caption") or "タップで大きく見られます").strip()

                # Quantize box to 20-unit grid for deduplicating identical figure references
                if isinstance(box_2d, list) and len(box_2d) == 4:
                    cache_key = (
                        src_kind,
                        page_num,
                        tuple(round(float(v) / 20) for v in box_2d),
                        len(mask_boxes) if isinstance(mask_boxes, list) else 0,
                    )
                    if cache_key in crop_cache:
                        image_rel_path = crop_cache[cache_key]
                    else:
                        fig_counter += 1
                        fname = f"fig_{fig_counter:02d}.png"
                        dest = unit_assets_dir / fname
                        doc = ans_doc if src_kind == "answer" else prob_doc
                        p_cache = ans_page_cache if src_kind == "answer" else prob_page_cache
                        ok = crop_diagram_from_pdf(
                            doc, page_num, box_2d, mask_boxes, dest, page_cache=p_cache
                        )
                        if ok:
                            image_rel_path = f"assets/{unit_id}/{fname}"
                            crop_cache[cache_key] = image_rel_path
                        else:
                            fig_counter -= 1

            origin = "arranged" if str(raw.get("origin") or "").strip().lower() == "arranged" else "textbook"
            needs_review = bool(raw.get("needsReview"))
            review_note = str(raw.get("reviewNote") or "").strip()
            base_q: dict[str, Any] = {
                "id": f"q{len(normalized) + 1}",
                "type": q_type,
                "origin": origin,
                "prompt": prompt,
                "image": image_rel_path,
                "imageCaption": image_caption if image_rel_path else "",
                "explanation": str(raw.get("explanation") or "").strip(),
                "tag": str(raw.get("tag") or "").strip(),
            }
            if needs_review:
                base_q["needsReview"] = True
            if review_note:
                base_q["reviewNote"] = review_note

            if q_type == "choice":
                choices = [str(c).strip() for c in (raw.get("choices") or []) if str(c).strip()]
                if len(choices) < 2:
                    continue
                try:
                    ans_idx = int(raw.get("answerIndex", -1))
                except (TypeError, ValueError):
                    continue
                if ans_idx < 0 or ans_idx >= len(choices):
                    continue
                base_q["choices"] = choices
                base_q["answerIndex"] = ans_idx

            elif q_type == "fill_tiles":
                blanks = [str(b).strip() for b in (raw.get("blanks") or []) if str(b).strip()]
                if not blanks:
                    continue
                distractors = [
                    str(d).strip()
                    for d in (raw.get("distractors") or [])
                    if str(d).strip() and str(d).strip() not in blanks
                ]
                base_q["blanks"] = blanks
                base_q["distractors"] = distractors

            elif q_type == "order":
                items = [str(it).strip() for it in (raw.get("items") or []) if str(it).strip()]
                if len(items) < 2:
                    continue
                base_q["items"] = items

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


def process_unit(
    drive_service,
    gemini_client: genai.Client,
    pair: DriveUnitPair,
    model_name: str,
    review_model_name: str,
    target_count: int,
    arranged_count: int,
) -> tuple[dict[str, Any], int]:
    """Download PDFs, run 2-pass Gemini (generate + adversarial review), crop diagrams."""
    with tempfile.TemporaryDirectory(prefix="study_quest_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        prob_path = tmp_dir / "problem.pdf"
        ans_path = tmp_dir / "answer.pdf"

        print(f"  -> Downloading {pair.problem_file['name']} & {pair.answer_file['name']}...")
        download_drive_file(drive_service, pair.problem_file["id"], prob_path)
        download_drive_file(drive_service, pair.answer_file["id"], ans_path)

        print("  -> Uploading PDFs to Gemini File API...")
        up_prob = upload_and_wait_gemini_file(gemini_client, prob_path, pair.problem_file["name"])
        up_ans = upload_and_wait_gemini_file(gemini_client, ans_path, pair.answer_file["name"])

        try:
            # Pass 1: Generate textbook + arranged questions
            prompt = build_generation_prompt(pair, target_count, arranged_count)
            raw_text, _ = generate_content_with_fallback(
                gemini_client, [up_prob, up_ans, prompt], model_name, "Pass 1: Generate", temperature=0.2
            )
            parsed = extract_json_object(raw_text)
            draft_questions = parsed.get("questions") or []

            # Pass 2: Independent adversarial review (catch double-true distractors & factual errors)
            final_raw_questions = draft_questions
            if isinstance(draft_questions, list) and len(draft_questions) > 0:
                eff_review_model = review_model_name or model_name
                try:
                    rev_prompt = build_review_prompt(pair, draft_questions)
                    rev_text, used_rev_model = generate_content_with_fallback(
                        gemini_client,
                        [up_prob, up_ans, rev_prompt],
                        eff_review_model,
                        "Pass 2: Review",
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
                            if orig and "origin" not in rq and orig.get("origin"):
                                rq["origin"] = orig["origin"]
                        flagged = sum(1 for q in rev_questions if isinstance(q, dict) and q.get("needsReview"))
                        print(
                            f"  -> [Pass 2: Review] Verified {len(rev_questions)} questions with {used_rev_model} "
                            f"(flagged/fixed: {flagged})."
                        )
                        final_raw_questions = rev_questions
                    else:
                        print("  -> [Warn] Review pass returned unexpected count; keeping Pass 1 draft.")
                except Exception as rev_exc:
                    print(f"  -> [Warn] Review pass skipped due to error: {rev_exc}")
        finally:
            # Always clean up temporary uploaded files on Gemini servers
            for f_obj in (up_prob, up_ans):
                try:
                    gemini_client.files.delete(name=f_obj.name)
                except Exception:
                    pass

        questions, fig_count = normalize_questions_and_crop_diagrams(
            final_raw_questions,
            pair.unit_id,
            prob_path,
            ans_path,
        )
        if not questions:
            raise RuntimeError(f"{pair.title}: 有効な問題が1問も生成されませんでした。")

        default_icon = "🔬" if pair.subject == "science" else "🗺️"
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

    drive_service = build_drive_service()
    gemini_client = genai.Client(api_key=gemini_api_key)

    print(f"[Scan] Google Drive folder ID: {folder_id}")
    pairs = discover_unit_pairs(drive_service, folder_id)
    print(f"[Scan] Found {len(pairs)} paired unit(s).")

    catalog = load_existing_catalog()
    existing_by_id: dict[str, dict[str, Any]] = {
        u["id"]: u for u in catalog.get("units", []) if isinstance(u, dict) and u.get("id")
    }

    report_items: list[dict[str, Any]] = []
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
