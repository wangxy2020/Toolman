"""One drawing file often holds several plans (variants, furnished / unfurnished,
copies). The parse reports each wall cluster as a plan candidate; a later run can
restrict every stage to one candidate through PLAN_REGION (raw CAD units)."""

from __future__ import annotations

import math
import os

# Below this share of the largest cluster's wall length a cluster is a stray
# detail (legend, section mark), not a plan.
_MIN_PLAN_SHARE = 0.15


def plan_region_from_env(name: str = "PLAN_REGION") -> tuple[float, float, float, float] | None:
    """PLAN_REGION crops every stage to one plan; PLAN_FOCUS only names the plan
    the user wants (same raw CAD box format) and keeps the whole sheet."""
    raw = str(os.environ.get(name, "") or "").strip()
    if not raw:
        return None
    try:
        values = [float(part) for part in raw.split(",")]
    except ValueError:
        return None
    if len(values) != 4 or not all(math.isfinite(value) for value in values):
        return None
    x1, y1, x2, y2 = values
    return (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))


def entity_anchor(entity) -> tuple[float, float] | None:
    dxf = getattr(entity, "dxf", None)
    if dxf is None:
        return None
    for attr in ("insert", "center", "start", "defpoint", "location"):
        try:
            point = getattr(dxf, attr)
        except Exception:
            continue
        if point is None:
            continue
        try:
            return float(point[0]), float(point[1])
        except Exception:
            continue
    try:
        points = list(entity.get_points("xy"))
        if points:
            return float(points[0][0]), float(points[0][1])
    except Exception:
        pass
    try:
        for vertex in entity.vertices():
            return float(vertex[0]), float(vertex[1])
    except Exception:
        pass
    return None


def filter_entities_to_region(entities: list, region: tuple[float, float, float, float]) -> list:
    """Keep entities anchored inside the region; anchorless entities stay."""
    x1, y1, x2, y2 = region
    kept = []
    for entity in entities:
        anchor = entity_anchor(entity)
        if anchor is None or (x1 <= anchor[0] <= x2 and y1 <= anchor[1] <= y2):
            kept.append(entity)
    return kept


def _position_label(cx: float, cy: float, bounds: tuple[float, float, float, float]) -> str:
    min_x, min_y, max_x, max_y = bounds
    width = max(max_x - min_x, 1e-6)
    depth = max(max_y - min_y, 1e-6)
    col = min(2, int(3 * (cx - min_x) / width)) if max_x > min_x else 1
    # CAD y grows upward: a larger y is higher on the sheet.
    row = min(2, int(3 * (max_y - cy) / depth)) if max_y > min_y else 1
    horizontal = ("左", "中", "右")[col]
    vertical = ("上", "中", "下")[row]
    if horizontal == "中" and vertical == "中":
        return "中"
    if horizontal == "中":
        return vertical
    if vertical == "中":
        return horizontal
    return f"{horizontal}{vertical}"


def summarize_plan_candidates(
    clusters: list[list[dict]],
    chosen: list[dict] | None,
    cad_to_mm: float,
    margin_mm: float = 1500.0,
) -> list[dict]:
    """Describe wall clusters as plan candidates (bbox in mm and raw CAD units)."""
    if not clusters:
        return []

    def length(seg: dict) -> float:
        return math.hypot(seg["x2"] - seg["x1"], seg["y2"] - seg["y1"])

    totals = [sum(length(seg) for seg in cluster) for cluster in clusters]
    largest = max(totals) if totals else 0.0
    plans = []
    for cluster, total in zip(clusters, totals):
        if largest > 0 and total < largest * _MIN_PLAN_SHARE:
            continue
        xs = [seg[key] for seg in cluster for key in ("x1", "x2")]
        ys = [seg[key] for seg in cluster for key in ("y1", "y2")]
        plans.append(
            {
                "cluster": cluster,
                "bbox": (min(xs), min(ys), max(xs), max(ys)),
                "total": total,
            }
        )
    if not plans:
        return []
    bounds = (
        min(plan["bbox"][0] for plan in plans),
        min(plan["bbox"][1] for plan in plans),
        max(plan["bbox"][2] for plan in plans),
        max(plan["bbox"][3] for plan in plans),
    )
    # Reading order: top row first, then left to right.
    plans.sort(key=lambda plan: (-round(plan["bbox"][3] / 1000.0), plan["bbox"][0]))
    unit = cad_to_mm if cad_to_mm else 1.0
    chosen_plan = next((plan for plan in plans if chosen is not None and plan["cluster"] is chosen), None)
    out = []
    for index, plan in enumerate(plans, start=1):
        plan["id"] = f"plan_{index}"
    for plan in plans:
        bx1, by1, bx2, by2 = plan["bbox"]
        cx, cy = (bx1 + bx2) / 2.0, (by1 + by2) / 2.0
        region_mm = (bx1 - margin_mm, by1 - margin_mm, bx2 + margin_mm, by2 + margin_mm)
        entry = {
            "id": plan["id"],
            "position": _position_label(cx, cy, bounds) if len(plans) > 1 else "唯一",
            "selected": plan is chosen_plan,
            "wall_segment_count": len(plan["cluster"]),
            "wall_length_m": round(plan["total"] / 1000.0, 1),
            "size_mm": [round(bx2 - bx1), round(by2 - by1)],
            "region": ",".join(str(round(value / unit, 3)) for value in region_mm),
            "region_mm": [round(value, 1) for value in region_mm],
        }
        if chosen_plan is not None and plan is not chosen_plan:
            entry["same_layout_as_selected"] = _same_layout(chosen_plan["cluster"], plan["cluster"])
        out.append(entry)
    return out


def _same_layout(plan_segs: list[dict], copy_segs: list[dict]) -> bool:
    """True when the copy's walls are an exact translation of the plan's walls."""
    from .helpers_03 import register_sheet_copy

    def ends(segs: list[dict]) -> list[tuple[float, float]]:
        return list(
            {
                (round(seg[kx], 1), round(seg[ky], 1))
                for seg in segs
                for kx, ky in (("x1", "y1"), ("x2", "y2"))
            }
        )

    plan_ends, copy_ends = ends(plan_segs), ends(copy_segs)
    found = register_sheet_copy(plan_ends, copy_ends)
    # Most of the plan's wall ends must reappear in the copy, not just a few corners.
    return bool(found) and found[2] >= 0.6 * len(plan_ends)


def plan_containing(candidates: list[dict], x: float | None, y: float | None) -> str | None:
    if x is None or y is None:
        return None
    for plan in candidates:
        x1, y1, x2, y2 = plan.get("region_mm") or (0, 0, 0, 0)
        if x1 <= x <= x2 and y1 <= y <= y2:
            return plan.get("id")
    return None
