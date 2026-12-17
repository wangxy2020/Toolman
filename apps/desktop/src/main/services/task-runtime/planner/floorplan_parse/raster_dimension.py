"""Calibrate page pixels to millimetres without inventing a scale."""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

DIM_RE = re.compile(
    r"(?P<value>\d+(?:\.\d+)?)\s*(?P<unit>mm|cm|m|米|毫米)?",
    re.I,
)
CONFLICT_RATIO = 0.08


def _to_mm(value: float, unit: str | None) -> float | None:
    if unit is None or unit == "":
        return value if value >= 100 else None
    unit = unit.lower()
    if unit in {"mm", "毫米"}:
        return value
    if unit == "cm":
        return value * 10.0
    if unit in {"m", "米"}:
        return value * 1000.0
    return None


def load_user_scale(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {"error": f"{path} 无法读取"}
    return loaded if isinstance(loaded, dict) else {"error": f"{path} 不是对象"}


def _point_constraints(user_scale: dict, page_index: int) -> list[dict]:
    constraints = []
    pages = user_scale.get("pages") if isinstance(user_scale.get("pages"), dict) else {}
    page = pages.get(str(page_index)) or pages.get(page_index) or {}
    if isinstance(page, dict) and isinstance(page.get("pixel_to_mm"), (int, float)) and page["pixel_to_mm"] > 0:
        constraints.append(
            {
                "method": "user_confirmed",
                "pixel_to_mm": float(page["pixel_to_mm"]),
                "confidence": 0.95,
                "reference": page,
            }
        )
    points = user_scale.get("points") if isinstance(user_scale.get("points"), list) else []
    page_points = [item for item in points if isinstance(item, dict) and int(item.get("page") or 1) == page_index]
    for index, left in enumerate(page_points):
        for right in page_points[index + 1 :]:
            pixel_a, pixel_b = left.get("pixel"), right.get("pixel")
            mm_a, mm_b = left.get("mm"), right.get("mm")
            if not all(isinstance(item, list) and len(item) >= 2 for item in (pixel_a, pixel_b, mm_a, mm_b)):
                continue
            pixel_dist = math.hypot(float(pixel_b[0]) - float(pixel_a[0]), float(pixel_b[1]) - float(pixel_a[1]))
            mm_dist = math.hypot(float(mm_b[0]) - float(mm_a[0]), float(mm_b[1]) - float(mm_a[1]))
            if pixel_dist < 1 or mm_dist <= 0:
                continue
            constraints.append(
                {
                    "method": "user_points",
                    "pixel_to_mm": mm_dist / pixel_dist,
                    "confidence": 0.9,
                    "reference": {"a": left, "b": right, "pixel_dist": pixel_dist, "mm_dist": mm_dist},
                }
            )
    refs = user_scale.get("reference_dimensions") if isinstance(user_scale.get("reference_dimensions"), list) else []
    for item in refs:
        if not isinstance(item, dict) or int(item.get("page") or 1) != page_index:
            continue
        pixel_span = item.get("pixel_span")
        length_mm = item.get("length_mm")
        if isinstance(pixel_span, (int, float)) and isinstance(length_mm, (int, float)) and pixel_span > 0 and length_mm > 0:
            constraints.append(
                {
                    "method": str(item.get("method") or "reference_dimension"),
                    "pixel_to_mm": float(length_mm) / float(pixel_span),
                    "confidence": float(item.get("confidence") or 0.7),
                    "reference": item,
                }
            )
    return constraints


def dimension_texts(annotations: list[dict]) -> list[dict]:
    found = []
    for item in annotations:
        text = str(item.get("text") or "")
        match = DIM_RE.search(text.replace(",", ""))
        if not match:
            continue
        length = _to_mm(float(match.group("value")), match.group("unit"))
        if length is None:
            continue
        found.append({"text": text, "length_mm": length, "bbox": item.get("bbox"), "page_index": item.get("page_index")})
    return found


def calibrate_page(page_index: int, annotations: list[dict], user_scale: dict, dpi: int | None) -> dict:
    constraints = _point_constraints(user_scale, page_index)
    references = dimension_texts(annotations)
    conflicts = []
    ratios = [item["pixel_to_mm"] for item in constraints]
    if len(ratios) >= 2:
        baseline = sorted(ratios)[len(ratios) // 2]
        for item in constraints:
            if baseline > 0 and abs(item["pixel_to_mm"] - baseline) / baseline > CONFLICT_RATIO:
                conflicts.append(
                    {
                        "pixel_to_mm": item["pixel_to_mm"],
                        "baseline_pixel_to_mm": baseline,
                        "method": item["method"],
                        "reference": item["reference"],
                    }
                )
    pixel_to_mm = None
    method = "uncalibrated"
    confidence = 0.0
    status = "uncalibrated"
    if conflicts:
        status = "conflict"
        method = "conflict"
        confidence = 0.2
    elif constraints:
        pixel_to_mm = sum(ratios) / len(ratios)
        method = constraints[0]["method"] if len(constraints) == 1 else "multi_constraint"
        confidence = min(item["confidence"] for item in constraints)
        status = "calibrated" if confidence >= 0.7 else "low_confidence"
    return {
        "page_index": page_index,
        "pixel_to_mm": None if pixel_to_mm is None else round(pixel_to_mm, 6),
        "calibration_method": method,
        "scale_method": method,
        "calibration_confidence": round(confidence, 4),
        "scale_confidence": round(confidence, 4),
        "reference_dimensions": references,
        "dimension_constraints": constraints,
        "calibration_errors": conflicts,
        "dimension_conflicts": conflicts,
        "calibration_status": status,
        "render_dpi": dpi,
        "coordinate_transform": {
            "from": "page_pixels",
            "to": "mm" if status == "calibrated" else "page_pixels",
            "pixel_to_mm": None if status != "calibrated" else round(pixel_to_mm, 6),
            "units": "mm" if status == "calibrated" else "px",
        },
        "usable_for_engineering_mm": status == "calibrated",
    }
