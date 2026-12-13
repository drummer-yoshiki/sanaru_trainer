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
import re
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pymupdf
from google import genai
from google.genai import types
from google.oauth2 import service_account
from google.oauth2.credentials import Credentials as OAuthCredentials
from google.auth.transport.requests import Request as GoogleAuthRequest
from googleapiclient.discovery import build
from googleapiclient.http import MediaIoBaseDownload
from PIL import Image, ImageDraw

PIPELINE_VERSION = "2.0"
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


def build_generation_prompt(pair: DriveUnitPair, target_count: int) -> str:
    subj_jp = "理科" if pair.subject == "science" else "社会"
    path_str = " / ".join(pair.folder_path) if pair.folder_path else subj_jp
    return f"""あなたは小学生高学年（小学5〜6年生）向けの学習教材（佐鳴学院テキスト・ワーク）を、Duolingo風の反復練習クイズDBへ変換する専門編集者です。

添付した2つのPDFは以下のペアです：
- 1つ目のPDF: 問題冊子（`{pair.problem_file['name']}`）
- 2つ目のPDF: 解答・解説冊子（`{pair.answer_file['name']}`）
- 単元情報: フォルダ `{path_str}` ／ 単元名 `{pair.title}` ／ 科目 `{subj_jp}`

【最重要ルール（厳守）】
1. 問題PDFの解答欄や設問番号の近くに、手書きの「◎」「○」「☆」、チェックマーク、鉛筆の書き込みがある場合があります。**これらは完全に無視してください**（問題内容や正解の根拠に一切使わないこと）。
2. 正解と解説は、**必ず2つ目の「解答・解説PDF」と突き合わせて100%正確に検証**してください。解答PDF内の「解説」「覚えておこう」「これも知っとこ」等のコラム知識も積極的に問題化して構いません。
3. 問題数は **{target_count}問前後（12〜20問）** を目安に、まとめページ・基本問題・標準問題・思考力問題から重要語句・資料読み取り・理由説明を網羅してください。
4. 自由記述・地図への直接書き込み（「下の図にかきなさい」等）はそのまま出さず、**4択クイズ（`choice`）・語群穴うめ（`fill_tiles`）・ならべかえ（`order`）** のいずれかに変換して出題してください（どうしても変換不能な作図のみ除外）。
5. 3種類の出題形式をバランスよく混ぜること：
   - `"choice"`: 4択クイズ（`choices`に4つの選択肢、`answerIndex`に0〜3の正解インデックス）
   - `"fill_tiles"`: 語群タップ穴うめ（問題文中の空欄を `[ 1 ]` `[ 2 ]` のように書き、`blanks`に正解語句の配列、`distractors`に紛らわしいダミー語句を2〜3個）
   - `"order"`: ならべかえ（時代順・大きさ順・手順など、`items`に正しい順番で3〜4個）
6. 小学5〜6年生に読みにくい漢字・地名・専門用語には `[漢字|かんじ]` 形式でふりがなを付けること（例: `[都道府県|とどうふけん]`、`[等高線|とうこうせん]`、`[自然災害伝承碑|しぜんさいがいでんしょうひ]`）。ただし `blanks` や `choices` の短い語句にも一貫して付けてよい。
7. すべての問題に、子どもが読んで「なるほど！」と定着する簡潔でわかりやすい解説（`explanation`）を付けること。
8. **図表・地図・グラフ・記号・写真・イラストを参照する問題**には、`diagram` オブジェクトを必ず指定してください。
   - `source_pdf`: `"problem"` または `"answer"`（通常は `"problem"`。解答PDFのコラム図を使う場合のみ `"answer"`）
   - `page`: 1始まりのページ番号（整数）
   - `box_2d`: `[ymin, xmin, ymax, xmax]`（0〜1000の正規化座標で、図表・凡例・タイトルを含む範囲を正確に指定）
   - `mask_boxes`: 図の中に答えの文字や手書きの◎○が入り込んで隠したい場合のみ `[[ymin, xmin, ymax, xmax], ...]`（0〜1000のページ座標）を指定。不要なら空配列 `[]`。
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


def crop_diagram_from_pdf(
    pdf_doc: pymupdf.Document,
    page_num_1based: int,
    box_2d: list[Any],
    mask_boxes: list[Any] | None,
    dest_path: Path,
    dpi: int = 180,
    max_edge: int = 1100,
) -> bool:
    """Render page_num_1based and crop [ymin, xmin, ymax, xmax] (0..1000) into an optimized PNG."""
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

    # Add gentle padding (12 units in 0..1000 space) so borders/labels aren't clipped
    pad = 12.0
    ymin = max(0.0, ymin - pad)
    xmin = max(0.0, xmin - pad)
    ymax = min(1000.0, ymax + pad)
    xmax = min(1000.0, xmax + pad)

    page = pdf_doc[page_num_1based - 1]
    scale = dpi / 72.0
    pix = page.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False)
    img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)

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
            rx1 = int(max(0, min(pix.width, mx1 / 1000.0 * pix.width)))
            ry1 = int(max(0, min(pix.height, my1 / 1000.0 * pix.height)))
            rx2 = int(max(0, min(pix.width, mx2 / 1000.0 * pix.width)))
            ry2 = int(max(0, min(pix.height, my2 / 1000.0 * pix.height)))
            draw.rectangle([rx1, ry1, rx2, ry2], fill=(255, 255, 255))

    cx1 = int(xmin / 1000.0 * pix.width)
    cy1 = int(ymin / 1000.0 * pix.height)
    cx2 = int(xmax / 1000.0 * pix.width)
    cy2 = int(ymax / 1000.0 * pix.height)
    if cx2 - cx1 < 20 or cy2 - cy1 < 20:
        return False

    cropped = img.crop((cx1, cy1, cx2, cy2))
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
                        ok = crop_diagram_from_pdf(doc, page_num, box_2d, mask_boxes, dest)
                        if ok:
                            image_rel_path = f"assets/{unit_id}/{fname}"
                            crop_cache[cache_key] = image_rel_path
                        else:
                            fig_counter -= 1

            base_q: dict[str, Any] = {
                "id": f"q{len(normalized) + 1}",
                "type": q_type,
                "prompt": prompt,
                "image": image_rel_path,
                "imageCaption": image_caption if image_rel_path else "",
                "explanation": str(raw.get("explanation") or "").strip(),
                "tag": str(raw.get("tag") or "").strip(),
            }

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
    target_count: int,
) -> tuple[dict[str, Any], int]:
    """Download PDFs, call Gemini, crop diagrams, and return (unit_data, diagram_count)."""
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
            prompt = build_generation_prompt(pair, target_count)
            candidates = [model_name] + [m for m in FALLBACK_GEMINI_MODELS if m != model_name]
            response = None
            last_exc: Exception | None = None
            for candidate_model in candidates:
                print(f"  -> Generating questions with {candidate_model}...")
                try:
                    response = gemini_client.models.generate_content(
                        model=candidate_model,
                        contents=[up_prob, up_ans, prompt],
                        config=types.GenerateContentConfig(
                            response_mime_type="application/json",
                            temperature=0.2,
                        ),
                    )
                    break
                except Exception as exc:
                    last_exc = exc
                    if "404" in str(exc) or "NOT_FOUND" in str(exc):
                        print(f"  -> Model '{candidate_model}' unavailable (404), trying fallback...")
                        continue
                    raise
            if response is None:
                raise last_exc or RuntimeError("Geminiモデル呼び出しに失敗しました。")
            parsed = extract_json_object(response.text or "")
        finally:
            # Always clean up temporary uploaded files on Gemini servers
            for f_obj in (up_prob, up_ans):
                try:
                    gemini_client.files.delete(name=f_obj.name)
                except Exception:
                    pass

        questions, fig_count = normalize_questions_and_crop_diagrams(
            parsed.get("questions") or [],
            pair.unit_id,
            prob_path,
            ans_path,
        )
        if not questions:
            raise RuntimeError(f"{pair.title}: 有効な問題が1問も生成されませんでした。")

        default_icon = "🔬" if pair.subject == "science" else "🗺️"
        subtitle_parts = [p for p in [pair.grade, pair.category] if p]
        ai_subtitle = str(parsed.get("subtitle") or "").strip()
        subtitle = ai_subtitle or " / ".join(subtitle_parts)

        unit_data: dict[str, Any] = {
            "id": pair.unit_id,
            "subject": pair.subject,
            "grade": pair.grade,
            "category": pair.category,
            "folderPath": pair.folder_path,
            "title": str(parsed.get("title") or pair.title).strip(),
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
    questions_per_unit = max(5, min(30, int(os.environ.get("QUESTIONS_PER_UNIT", "15") or "15")))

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
                drive_service, gemini_client, pair, model_name, questions_per_unit
            )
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
                    "diagramCount": fig_count,
                }
            )
            print(
                f"  -> Done: {len(unit_data['questions'])} questions, {fig_count} cropped diagrams."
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

    build_status = {
        "updatedAt": now_iso(),
        "pipelineVersion": PIPELINE_VERSION,
        "driveFolderId": folder_id,
        "model": model_name,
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
        lines = [
            "## 📚 Study Quest Drive同期ビルド結果",
            f"- 検出単元ペア: **{len(pairs)}**",
            f"- 新規/更新ビルド: **{built_count}** / スキップ: **{skipped_count}** / エラー: **{error_count}**",
            f"- カタログ総単元数: **{len(all_entries)}**",
            "",
            "| 状態 | パス | 単元名 | 問題数 | 図版数 |",
            "|---|---|---|---:|---:|",
        ]
        for it in report_items:
            badge = {"built": "✅ 構築", "skipped": "⏭️ 差分なし", "error": "❌ エラー"}.get(
                it["status"], it["status"]
            )
            lines.append(
                f"| {badge} | `{it['path']}` | {it['title']} | "
                f"{it.get('questionCount', '-')} | {it.get('diagramCount', '-')} |"
            )
        Path(summary_file).write_text("\n".join(lines) + "\n", encoding="utf-8")

    return 1 if error_count > 0 and built_count == 0 else 0


if __name__ == "__main__":
    sys.exit(main())
