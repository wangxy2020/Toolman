"""Extract vector PDF text and paths before any raster recognition."""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path


def _bbox_words(path: Path, page: int) -> list[dict]:
    pdftotext = shutil.which("pdftotext")
    if not pdftotext:
        return []
    try:
        html = subprocess.check_output(
            [pdftotext, "-bbox", "-f", str(page), "-l", str(page), str(path), "-"],
            text=True,
            timeout=30,
            stderr=subprocess.DEVNULL,
        )
    except Exception:
        return []
    words = []
    for match in re.finditer(
        r'<word xMin="([^"]+)" yMin="([^"]+)" xMax="([^"]+)" yMax="([^"]+)">([^<]*)</word>',
        html,
    ):
        text = match.group(5).strip()
        if not text:
            continue
        words.append(
            {
                "text": text,
                "bbox": [float(match.group(1)), float(match.group(2)), float(match.group(3)), float(match.group(4))],
                "source": "pdf_text",
                "coordinate_system": "pdf_points_top_left",
            }
        )
    return words


def _paths(path: Path, page_index: int) -> tuple[list[dict], tuple[float, float] | None, str | None]:
    try:
        from pdfminer.high_level import extract_pages
        from pdfminer.layout import LTCurve, LTLine, LTRect
    except Exception as error:
        return [], None, f"pdfminer 不可用：{error}"
    try:
        pages = list(extract_pages(str(path), page_numbers=[page_index - 1]))
    except Exception as error:
        return [], None, f"PDF 路径读取失败：{error}"
    if not pages:
        return [], None, "PDF 没有这一页"
    page = pages[0]
    found = []

    def walk(node) -> None:
        if isinstance(node, LTLine):
            found.append({"type": "line", "start": [float(node.x0), float(node.y0)], "end": [float(node.x1), float(node.y1)]})
        elif isinstance(node, LTRect):
            found.append(
                {
                    "type": "rect",
                    "points": [
                        [float(node.x0), float(node.y0)],
                        [float(node.x1), float(node.y0)],
                        [float(node.x1), float(node.y1)],
                        [float(node.x0), float(node.y1)],
                    ],
                }
            )
        elif isinstance(node, LTCurve):
            points = [[float(x), float(y)] for x, y in (node.pts or [])]
            if len(points) >= 2:
                found.append({"type": "curve", "points": points})
        if hasattr(node, "__iter__") and not isinstance(node, (str, bytes)):
            try:
                for child in node:
                    walk(child)
            except Exception:
                return

    walk(page)
    return found, (float(page.width), float(page.height)), None


def extract_pdf_page(path: Path, page: int) -> dict:
    words = _bbox_words(path, page)
    paths, size, error = _paths(path, page)
    kind = "vector" if len(paths) >= 20 or len(words) >= 5 else "scan"
    return {
        "kind": kind,
        "page": page,
        "words": words,
        "paths": paths,
        "path_count": len(paths),
        "word_count": len(words),
        "page_size_pt": list(size) if size else None,
        "error": error,
        "text_source": "pdf_text" if words else "none",
    }


def words_to_annotations(words: list[dict], page_width_px: int | None, page_height_px: int | None, page_size_pt: list | None) -> list[dict]:
    if not words or not page_width_px or not page_height_px or not page_size_pt:
        return []
    scale_x = float(page_width_px) / float(page_size_pt[0] or 1)
    scale_y = float(page_height_px) / float(page_size_pt[1] or 1)
    annotations = []
    for index, word in enumerate(words, start=1):
        x0, y0, x1, y1 = word["bbox"]
        annotations.append(
            {
                "text": word["text"],
                "bbox": [x0 * scale_x, y0 * scale_y, x1 * scale_x, y1 * scale_y],
                "confidence": None,
                "confidence_source": "pdf_text",
                "source": "pdf_text",
                "word_id": f"pdf_word_{index:04d}",
            }
        )
    return annotations
