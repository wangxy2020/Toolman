from __future__ import annotations

import json
import math
import re
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from .constants import *

from .runtime import out_json, out_md, root

def rel(path: Path) -> str:
    try:
        return str(path.relative_to(root))
    except Exception:
        return str(path)

def write_report(payload: dict, lines: list[str]) -> None:
    out_json.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    out_md.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"已写入 {out_md}")
    print(f"已写入 {out_json}")
    print(
        json.dumps(
            {
                k: payload.get(k)
                for k in (
                    "source_kind",
                    "parse_level",
                    "modeling_status",
                    "needs_vision",
                    "source_file",
                    "entity_count",
                    "furniture_item_count",
                    "mep_item_count",
                )
                if k in payload
            },
            ensure_ascii=False,
        )
    )

def write_wall_overlay_preview(doc, segments, source_extent, unit_to_mm, flattened=None):
    """Render one PNG of the CAD source with selected wall centerlines in red."""
    preview_dir = root / "scripts/su_phases"
    png_path = preview_dir / "floorplan_wall_overlay.png"
    preview_dir.mkdir(parents=True, exist_ok=True)
    # Retire the duplicate vector overlay; the design_model preview remains a
    # separate SVG showing the actual geometry that will be modeled.
    (preview_dir / "floorplan_wall_overlay.svg").unlink(missing_ok=True)
    png_path.unlink(missing_ok=True)
    try:
        from ezdxf.addons.drawing import Frontend, RenderContext
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        from ezdxf.addons.drawing.matplotlib import MatplotlibBackend

        layer_name = "TOOLMAN_RECOGNIZED_WALLS"
        if layer_name not in doc.layers:
            doc.layers.new(layer_name, dxfattribs={"color": 1, "lineweight": 100})
        modelspace = doc.modelspace()
        for segment in segments:
            modelspace.add_line(
                (segment["x1"] / unit_to_mm, segment["y1"] / unit_to_mm),
                (segment["x2"] / unit_to_mm, segment["y2"] / unit_to_mm),
                dxfattribs={"layer": layer_name, "lineweight": 100},
            )

        window = None
        if source_extent:
            span = max(source_extent["width"], source_extent["depth"], 1000.0)
            # Generous reach so blocks inserted just outside the plan still draw.
            reach = max(2000.0, span * 0.5)
            window = (
                (source_extent["min_x"] - reach) / unit_to_mm,
                (source_extent["min_y"] - reach) / unit_to_mm,
                (source_extent["max_x"] + reach) / unit_to_mm,
                (source_extent["max_y"] + reach) / unit_to_mm,
            )

        def in_window(entity) -> bool:
            if window is None or entity.dxftype() in ("DIMENSION", "ARC_DIMENSION", "LEADER", "MLEADER"):
                return True
            from .plan_region import entity_anchor

            anchor = entity_anchor(entity)
            return anchor is None or (
                window[0] <= anchor[0] <= window[2] and window[1] <= anchor[1] <= window[3]
            )

        figure, axis = plt.subplots(figsize=(12, 8), dpi=140)
        drawing_backend = MatplotlibBackend(axis)
        Frontend(RenderContext(doc), drawing_backend).draw_layout(
            modelspace, finalize=True, filter_func=in_window
        )
        for entity in flattened or []:
            try:
                if entity.dxftype() == "LINE" and in_window(entity):
                    axis.plot(
                        [float(entity.dxf.start.x), float(entity.dxf.end.x)],
                        [float(entity.dxf.start.y), float(entity.dxf.end.y)],
                        color="0.35",
                        linewidth=0.4,
                    )
            except Exception:
                continue
        if source_extent:
            span = max(source_extent["width"], source_extent["depth"], 1000.0)
            margin_mm = max(400.0, span * 0.08)
            axis.set_xlim(
                (source_extent["min_x"] - margin_mm) / unit_to_mm,
                (source_extent["max_x"] + margin_mm) / unit_to_mm,
            )
            axis.set_ylim(
                (source_extent["min_y"] - margin_mm) / unit_to_mm,
                (source_extent["max_y"] + margin_mm) / unit_to_mm,
            )
        axis.set_aspect("equal", adjustable="box")
        axis.set_axis_off()
        axis.set_title(
            "CAD wall recognition overlay — red: parsed walls | other colors: source drawing",
            fontsize=11,
            pad=10,
        )
        figure.set_size_inches(12, 8, forward=True)
        figure.savefig(png_path, dpi=160, bbox_inches="tight", pad_inches=0.08)
        plt.close(figure)
        return (
            None,
            str(png_path.relative_to(root)),
            None,
        )
    except Exception as exc:
        return (
            None,
            None,
            f"{type(exc).__name__}: {exc}",
        )

def classify_layers(layers: Counter) -> dict:
    domains = {name: [] for name, _ in DOMAIN_PATTERNS}
    domains["other"] = []
    for name, count in layers.most_common():
        matched = []
        for domain, pattern in DOMAIN_PATTERNS:
            if pattern.search(name or ""):
                domains[domain].append({"name": name, "count": count})
                matched.append(domain)
                # Mixed 门窗 layers belong to both opening domains.
                if domain == "doors" and re.search(r"窗|WINDOW", name or "", re.I):
                    domains["windows"].append({"name": name, "count": count})
                    matched.append("windows")
                # One primary domain per layer (furniture wins over walls).
                break
        if not matched:
            domains["other"].append({"name": name, "count": count})
    return domains

GEOMETRY_SKIP_LAYER_RE = re.compile(
    r"家具|Furn|布置图|标注|文字|尺寸|索引|门|窗|DOOR|WINDOW|强电|弱电|电气|给水|排水|空调|天花|吊顶|图框|Defpoints",
    re.I,
)


def select_geometry_wall_layers(layers: Counter) -> List[str]:
    """When no layer name marks walls, keep linework layers as review-only candidates."""
    candidates: List[str] = []
    for name, _count in layers.most_common():
        label = name or ""
        if FURNITURE_LAYER_RE.search(label) or GEOMETRY_SKIP_LAYER_RE.search(label):
            continue
        candidates.append(label)
    return candidates


def select_wall_layer_names(layers: Counter) -> List[str]:
    """Pick CAD layers that represent walls — never furniture/layout layers.

    Sheets often keep drafting ``0-墙体`` plus structural ``FH-275…WALL``.
    Both may be listed here; ``drop_draft_segs_covered_by_structural`` removes
    drafting segments that duplicate FH so furniture flush on ``0-墙体`` is not
    thickened into a second solid beside the FH wall.
    """
    candidates: List[str] = []
    for name, _count in layers.most_common():
        label = name or ""
        if FURNITURE_LAYER_RE.search(label):
            continue
        if WALL_LAYER_RE.search(label):
            candidates.append(label)
    return candidates

def _seg_length(seg: Dict[str, Any]) -> float:
    return math.hypot(seg["x2"] - seg["x1"], seg["y2"] - seg["y1"])

def _seg_angle(seg: Dict[str, Any]) -> float:
    return math.atan2(seg["y2"] - seg["y1"], seg["x2"] - seg["x1"])

def _parallel_angles(a: float, b: float, tol: float = math.radians(8.0)) -> bool:
    delta = abs(a - b) % math.pi
    delta = min(delta, math.pi - delta)
    return delta <= tol

def _line_distance_seg(a: Dict[str, Any], b: Dict[str, Any]) -> float:
    length = _seg_length(a) or 1.0
    mx = (b["x1"] + b["x2"]) * 0.5
    my = (b["y1"] + b["y2"]) * 0.5
    return abs(
        (mx - a["x1"]) * (a["y2"] - a["y1"]) - (my - a["y1"]) * (a["x2"] - a["x1"])
    ) / length

def _axis_overlap_seg(a: Dict[str, Any], b: Dict[str, Any]) -> float:
    length = _seg_length(a) or 1.0
    ux = (a["x2"] - a["x1"]) / length
    uy = (a["y2"] - a["y1"]) / length

    def project(seg: Dict[str, Any]) -> Tuple[float, float]:
        t1 = (seg["x1"] - a["x1"]) * ux + (seg["y1"] - a["y1"]) * uy
        t2 = (seg["x2"] - a["x1"]) * ux + (seg["y2"] - a["y1"]) * uy
        return (min(t1, t2), max(t1, t2))

    a0, a1 = 0.0, length
    b0, b1 = project(b)
    return max(0.0, min(a1, b1) - max(a0, b0))

def drop_draft_segs_covered_by_structural(
    segments: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    """Keep FH/structural wall segs; drop drafting segs that duplicate them."""
    if len(segments) < 2:
        return segments
    structural = [
        seg for seg in segments if STRUCTURAL_WALL_LAYER_RE.search(seg.get("layer") or "")
    ]
    if not structural:
        return segments
    kept: List[Dict[str, Any]] = []
    for seg in segments:
        layer = seg.get("layer") or ""
        if STRUCTURAL_WALL_LAYER_RE.search(layer):
            kept.append(seg)
            continue
        covered = False
        seg_len = _seg_length(seg)
        seg_ang = _seg_angle(seg)
        for host in structural:
            if not _parallel_angles(seg_ang, _seg_angle(host)):
                continue
            host_thickness = float(host.get("thickness") or 120.0)
            if _line_distance_seg(host, seg) > max(host_thickness * 0.6, 80.0):
                continue
            if _axis_overlap_seg(host, seg) < max(120.0, 0.35 * min(seg_len, _seg_length(host))):
                continue
            covered = True
            break
        if not covered:
            kept.append(seg)
    return kept

def parse_size_from_text(text: str) -> Optional[Dict[str, Any]]:
    m = SIZE_NAMED_RE.search(text)
    if m:
        return {
            "width_mm": int(m.group(1)),
            "depth_mm": int(m.group(2)),
            "height_mm": int(m.group(3)),
            "source": "text_named",
        }
    m = SIZE_STAR_RE.search(text)
    if m:
        size = {
            "width_mm": int(m.group(1)),
            "depth_mm": int(m.group(2)),
            "source": "text_star",
        }
        if m.group(3):
            size["height_mm"] = int(m.group(3))
        return size
    m = re.search(r"(\d+(?:\.\d+)?)\s*m", text, re.I)
    if m and re.search(r"床|bed", text, re.I):
        mm = int(round(float(m.group(1)) * 1000))
        return {"width_mm": mm, "depth_mm": None, "source": "text_bed_m"}
    return None

def cluster_indexes(points: list[dict], gap: float) -> list[list[int]]:
    parent = list(range(len(points)))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(points)):
        xi, yi = points[i].get("x"), points[i].get("y")
        if xi is None:
            continue
        for j in range(i + 1, len(points)):
            xj, yj = points[j].get("x"), points[j].get("y")
            if xj is None:
                continue
            if ((xi - xj) ** 2 + (yi - yj) ** 2) ** 0.5 <= gap:
                parent[find(j)] = find(i)
    groups: dict[int, list[int]] = {}
    for i in range(len(points)):
        groups.setdefault(find(i), []).append(i)
    return list(groups.values())

def nearest_named(x, y, pool, max_dist=8000.0):
    if x is None or y is None:
        return None, None
    best, best_d = None, None
    for r in pool:
        if r.get("x") is None:
            continue
        d = ((r["x"] - x) ** 2 + (r["y"] - y) ** 2) ** 0.5
        if best_d is None or d < best_d:
            best, best_d = r.get("name"), d
    if best_d is not None and best_d <= max_dist:
        return best, round(best_d, 1)
    return None, best_d

