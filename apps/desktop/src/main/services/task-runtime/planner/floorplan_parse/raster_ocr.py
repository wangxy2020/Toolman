"""OCR that keeps page coordinates and does not invent confidence."""

from __future__ import annotations

import shutil
from pathlib import Path

from PIL import Image, ImageDraw

from .raster_geom import map_bbox_to_page
from .raster_tiles import map_tile_bbox


def available_ocr_langs() -> list[str]:
    tesseract = shutil.which("tesseract")
    if not tesseract:
        return []
    try:
        import subprocess

        output = subprocess.check_output([tesseract, "--list-langs"], text=True, stderr=subprocess.STDOUT, timeout=15)
    except Exception:
        return []
    langs = []
    for line in output.splitlines():
        name = line.strip()
        if name and not name.lower().startswith("list of"):
            langs.append(name)
    return langs


def chinese_ocr_status(langs: list[str]) -> dict:
    if "chi_sim" in langs:
        return {"status": "available", "lang": "chi_sim", "reason": None}
    return {
        "status": "not_run",
        "lang": "chi_sim",
        "reason": "本机 Tesseract 没有 chi_sim，中文 OCR 未执行",
    }


def choose_ocr_lang(requested: str, langs: list[str]) -> tuple[str, str | None]:
    wanted = [part for part in requested.split("+") if part]
    present = [part for part in wanted if part in langs]
    if present:
        missing = [part for part in wanted if part not in langs]
        warning = None if not missing else "缺少 OCR 语言：" + ",".join(missing)
        return "+".join(present), warning
    if "eng" in langs:
        return "eng", "请求的 OCR 语言不可用，改用 eng"
    if langs:
        return langs[0], "请求的 OCR 语言不可用"
    return "", "本机没有可用的 OCR 语言"


def _confidence(raw) -> tuple[float | None, str]:
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None, "missing"
    if value < 0:
        return None, "missing"
    return round(value / 100.0, 4), "tesseract"


def ocr_tiles(tiles: list[dict], transform: dict, page_index: int, source_image: str, lang: str, stage: str) -> tuple[list[dict], str | None]:
    if not lang:
        return [], "本机没有 tesseract 语言包"
    try:
        import pytesseract
    except Exception as error:
        return [], f"pytesseract 不可用：{error}"
    items = []
    errors = []
    for tile in tiles:
        try:
            with Image.open(tile["path"]) as image:
                data = pytesseract.image_to_data(image, lang=lang, output_type=pytesseract.Output.DICT)
        except Exception as error:
            errors.append(f"{tile['tile_id']} OCR 失败：{error}")
            continue
        count = len(data.get("text") or [])
        for index in range(count):
            text = str(data["text"][index] or "").strip()
            if not text:
                continue
            left = float(data["left"][index])
            top = float(data["top"][index])
            width = float(data["width"][index])
            height = float(data["height"][index])
            processed_bbox = map_tile_bbox([left, top, left + width, top + height], tile)
            page_bbox = map_bbox_to_page(processed_bbox, transform)
            confidence, confidence_source = _confidence(data["conf"][index])
            items.append(
                {
                    "text": text,
                    "confidence": confidence,
                    "confidence_source": confidence_source,
                    "bbox": page_bbox,
                    "processed_bbox": processed_bbox,
                    "page_index": page_index,
                    "source_image": source_image,
                    "coordinate_system": "page_pixels",
                    "preprocessing_stage": stage,
                    "tile_id": tile["tile_id"],
                }
            )
    return _dedupe(items), "; ".join(errors) if errors else None


def _dedupe(items: list[dict]) -> list[dict]:
    kept = []
    for item in items:
        duplicate = False
        for other in kept:
            if item["text"] != other["text"] or item["page_index"] != other["page_index"]:
                continue
            if _iou(item["bbox"], other["bbox"]) >= 0.5:
                duplicate = True
                break
        if not duplicate:
            kept.append(item)
    return kept


def _iou(a: list[float], b: list[float]) -> float:
    x0 = max(a[0], b[0])
    y0 = max(a[1], b[1])
    x1 = min(a[2], b[2])
    y1 = min(a[3], b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    if inter <= 0:
        return 0.0
    area_a = max(0.0, a[2] - a[0]) * max(0.0, a[3] - a[1])
    area_b = max(0.0, b[2] - b[0]) * max(0.0, b[3] - b[1])
    union = area_a + area_b - inter
    return inter / union if union else 0.0


def write_text_mask(page_size: tuple[int, int], annotations: list[dict], path: Path) -> str:
    mask = Image.new("L", page_size, 0)
    draw = ImageDraw.Draw(mask)
    for item in annotations:
        bbox = item.get("bbox") or []
        if len(bbox) == 4:
            draw.rectangle(bbox, fill=255)
    path.parent.mkdir(parents=True, exist_ok=True)
    mask.save(path)
    return str(path)
