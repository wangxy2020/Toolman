# Toolman floorplan vector parse — run via injected heredoc (cwd = project workspace).
# OUT_MD / OUT_JSON are injected by Toolman immediately after the marker below.
from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import tempfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# === TOOLMAN_OUT_PATHS ===
if "OUT_MD" not in globals():
    OUT_MD = "scripts/su_phases/floorplan_parse_report.md"
if "OUT_JSON" not in globals():
    OUT_JSON = "scripts/su_phases/floorplan_parse.json"
if "REQUESTED_SOURCE" not in globals():
    REQUESTED_SOURCE = ""
out_md = Path(OUT_MD)
out_json = Path(OUT_JSON)
out_md.parent.mkdir(parents=True, exist_ok=True)
root = Path(".").resolve()

VECTOR_EXT = {".dwg", ".dxf"}
RASTER_EXT = {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp", ".pdf"}

DOMAIN_PATTERNS = [
    # Furniture first so「平面布置图」is never classified as walls.
    ("furniture", re.compile(r"家具|Furn|布置图|洁具|设备", re.I)),
    ("walls", re.compile(r"墙|WALL|FH-\d+", re.I)),
    ("doors", re.compile(r"门|DOOR|门槛|Doorsill", re.I)),
    ("windows", re.compile(r"窗|WINDOW", re.I)),
    ("electrical", re.compile(r"强电|弱电|电气|照明|开关|插座|灯具|配电|电路", re.I)),
    ("plumbing", re.compile(r"给水|排水|给排|污水|废热|地漏|水暖|水管|冷热|卫浴水", re.I)),
    ("hvac", re.compile(r"空调|暖通|新风|烟机|排风|风管", re.I)),
    ("annotation", re.compile(r"标注|文字|索引|尺寸|房间名称|引线", re.I)),
]

FURNITURE_LAYER_RE = re.compile(r"家具|Furn|布置图|洁具|设备", re.I)
STRUCTURAL_WALL_LAYER_RE = re.compile(r"FH-\d+", re.I)
WALL_LAYER_RE = re.compile(r"墙|WALL|FH-\d+", re.I)

FURN_LABEL_RE = re.compile(
    r"床|沙发|柜|桌|椅|几|冰箱|洗衣机|洗菜|水盆|台盆|消毒|马桶|淋浴|浴缸|电视|"
    r"衣柜|岛台|烟机|灶|空调|投影|扫地|镜柜|水槽|圆桌|吊柜|茶几|鞋柜|餐边|"
    r"梳妆|浴室柜|花洒|坐便|马桶|洗衣机|烘干机|微波炉|烤箱|洗碗机"
)
SIZE_STAR_RE = re.compile(
    r"(?:外边尺寸|尺寸)?\s*(\d{2,4})\s*[*×xX]\s*(\d{2,4})(?:\s*[*×xX]\s*(\d{2,4}))?"
)
SIZE_NAMED_RE = re.compile(r"长\s*(\d{2,4}).{0,8}深\s*(\d{2,4}).{0,8}高\s*(\d{2,4})")
# Allow CAD labels like「次卧1 室内净高2500mm」(digit between name and 净高).
ROOM_BASE_RE = re.compile(
    r"^(主卧|次卧|餐厅|厨房|卫生间|客厅|北阳台|南阳台|东阳台|西阳台|阳台|玄关|书房|衣帽间)(\d*)"
)
ROOM_RE = ROOM_BASE_RE
ROOM_CEILING_RE = re.compile(
    r"(主卧|次卧|餐厅|厨房|卫生间|客厅|北阳台|南阳台|东阳台|西阳台|阳台|玄关|书房|衣帽间)(\d*)\s*"
    r"(?:室内)?净高\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?",
    re.I,
)
SHEET_CEILING_RE = re.compile(
    r"(?:室内)?净高\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?",
    re.I,
)
SKIP_TEXT_RE = re.compile(
    r"^(北|V\d+)$|面积|室内净高|门洞高|梁下|窗上|窗中|窗下|^[\d.]+㎡"
)

CHECKLIST = [
    "图面构成（几张平面/是否同户型多版本；选定哪一版家具/水电）",
    "尺度与朝向（面积、外轮廓、北向、净高原文）",
    "墙体（墙厚/图层、闭合轮廓、凹口阳台）",
    "门窗洞口（门洞高、窗上中下、梁下；洞口宽与墙上偏移需核对）",
    "房间分区名称与相对位置（同名房间已按坐标拆分）",
    "家具设备名称、外形尺寸与大致位置（已尽量从图纸抽取）",
    "水电/暖通图层与点位（有则列出；无则标明未发现）",
    "质量与假设（矢量精确 / 视觉估算 / 待确认项）",
]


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
                    "modeling_allowed",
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


def write_wall_overlay_preview(doc, segments, source_extent, unit_to_mm):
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

        figure, axis = plt.subplots(figsize=(12, 8), dpi=140)
        drawing_backend = MatplotlibBackend(axis)
        Frontend(RenderContext(doc), drawing_backend).draw_layout(modelspace, finalize=True)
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


def bbox_gap(a, b) -> float:
    ax0, ay0, ax1, ay1 = a
    bx0, by0, bx1, by1 = b
    dx = max(0.0, bx0 - ax1, ax0 - bx1)
    dy = max(0.0, by0 - ay1, ay0 - by1)
    return math.hypot(dx, dy)


HOST_AMBIGUITY_MM = 80.0
HOST_MAX_DIST_MM = 900.0
DOOR_PARALLEL_TOL_DEG = 25.0


def wall_path_len(wall: dict) -> float:
    path = wall.get("path") or []
    if len(path) < 2:
        return 0.0
    return math.hypot(float(path[1][0]) - float(path[0][0]), float(path[1][1]) - float(path[0][1]))


def wall_angle_deg(wall: dict) -> float | None:
    path = wall.get("path") or []
    if len(path) < 2:
        return None
    return math.degrees(
        math.atan2(float(path[1][1]) - float(path[0][1]), float(path[1][0]) - float(path[0][0]))
    )


def angle_delta_deg(a: float, b: float) -> float:
    delta = abs(a - b) % 180.0
    return min(delta, 180.0 - delta)


def project_offset_on_wall(wall: dict, x: float, y: float):
    path = wall.get("path") or []
    if len(path) < 2:
        return None, None, None
    x1, y1 = float(path[0][0]), float(path[0][1])
    x2, y2 = float(path[1][0]), float(path[1][1])
    dx, dy = x2 - x1, y2 - y1
    length = math.hypot(dx, dy)
    if length < 1e-6:
        return None, None, None
    raw_t = ((x - x1) * dx + (y - y1) * dy) / (length * length)
    t = max(0.0, min(1.0, raw_t))
    px, py = x1 + t * dx, y1 + t * dy
    dist = math.hypot(x - px, y - py)
    return round(t * length, 1), dist, raw_t


def opening_host_candidates(
    wall_list: list,
    x: float,
    y: float,
    *,
    max_host_dist: float = HOST_MAX_DIST_MM,
    opening_dir_deg: float | None = None,
    opening_width: float = 0.0,
) -> list[dict]:
    """Score host walls by projection, fit, and (for doors) parallel opening direction."""
    candidates: list[dict] = []
    for wall in wall_list:
        offset, dist, raw_t = project_offset_on_wall(wall, x, y)
        if offset is None or dist is None or raw_t is None or dist > max_host_dist:
            continue
        wlen = wall_path_len(wall)
        if opening_width and wlen + 1.0 < opening_width:
            continue
        score_dist = float(dist)
        if raw_t < 0.02 or raw_t > 0.98:
            score_dist += 120.0
        if opening_dir_deg is not None:
            wall_dir = wall_angle_deg(wall)
            if wall_dir is None or angle_delta_deg(wall_dir, opening_dir_deg) > DOOR_PARALLEL_TOL_DEG:
                continue
        candidates.append(
            {
                "wall": wall,
                "wall_id": wall.get("wall_id"),
                "offset": offset,
                "dist": float(dist),
                "score_dist": score_dist,
                "raw_t": raw_t,
            }
        )
    candidates.sort(key=lambda item: (item["score_dist"], item["dist"]))
    return candidates


def choose_opening_host(candidates: list[dict]) -> tuple[dict | None, bool]:
    if not candidates:
        return None, False
    best = candidates[0]
    ambiguous = (
        len(candidates) > 1
        and (candidates[1]["score_dist"] - best["score_dist"]) <= HOST_AMBIGUITY_MM
    )
    return best, ambiguous


def host_openings_from_candidates(wall_list, door_list, win_list, max_host_dist=HOST_MAX_DIST_MM):
    """Attach door/window candidates using projection + direction, not nearest-wall only."""
    hosted = []
    if not wall_list:
        return hosted
    for index, door in enumerate(door_list or []):
        path = door.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        mx = (float(path[0][0]) + float(path[1][0])) / 2.0
        my = (float(path[0][1]) + float(path[1][1])) / 2.0
        door_dir = math.degrees(
            math.atan2(float(path[1][1]) - float(path[0][1]), float(path[1][0]) - float(path[0][0]))
        )
        width = float(door.get("length_mm") or math.hypot(
            path[1][0] - path[0][0], path[1][1] - path[0][1]
        ))
        width = max(600.0, min(1200.0, width if width >= 400 else 900.0))
        candidates = opening_host_candidates(
            wall_list,
            mx,
            my,
            max_host_dist=max_host_dist,
            opening_dir_deg=door_dir,
            opening_width=width,
        )
        best, ambiguous = choose_opening_host(candidates)
        if best is None:
            continue
        wall = best["wall"]
        wlen = wall_path_len(wall)
        offset = max(0.0, min(max(0.0, wlen - width), float(best["offset"]) - width / 2.0))
        door_gap = next(
            (
                gap
                for gap in wall.get("opening_gaps", [])
                if gap[0] - 1.0 <= float(best["offset"]) <= gap[1] + 1.0
            ),
            None,
        )
        if door_gap is not None:
            offset, width = float(door_gap[0]), float(door_gap[1]) - float(door_gap[0])
        elif not 0.0 <= float(best["raw_t"]) <= 1.0:
            continue
        if any(
            other["host_wall"] == wall["wall_id"]
            and other["type"] == "door"
            and min(other["offset"] + other["width"], offset + width) - max(other["offset"], offset)
            > 0.5 * min(other["width"], width)
            for other in hosted
        ):
            continue
        item = {
            "opening_id": f"door_{index + 1:03d}",
            "type": "door",
            "host_wall": wall["wall_id"],
            "offset": round(offset, 1),
            "width": round(width, 1),
            "height": 2100.0,
            "sill_height": 0.0,
            "confidence": 0.35 if ambiguous else 0.62,
            "center": [round(mx, 1), round(my, 1), 0.0],
            "source": "door_geometry_hosted",
            "nearest_room": door.get("nearest_room"),
            "host_status": "ambiguous" if ambiguous else "hosted",
            "needs_confirmation": bool(ambiguous),
            "host_candidates": [c["wall_id"] for c in candidates[:3]],
        }
        hosted.append(item)
    for index, win in enumerate(win_list or []):
        x, y = win.get("x"), win.get("y")
        if x is None or y is None:
            continue
        candidates = opening_host_candidates(
            wall_list,
            float(x),
            float(y),
            max_host_dist=max_host_dist,
            opening_width=1200.0,
        )
        best, ambiguous = choose_opening_host(candidates)
        if best is None:
            continue
        wall = best["wall"]
        sill_h, height = window_mark_heights(win)
        width = 1200.0
        wlen = wall_path_len(wall)
        offset = max(0.0, min(max(0.0, wlen - width), float(best["offset"]) - width / 2.0))
        hosted.append(
            {
                "opening_id": f"window_{index + 1:03d}",
                "type": "window",
                "host_wall": wall["wall_id"],
                "offset": round(offset, 1),
                "width": round(width, 1),
                "height": round(height, 1),
                "sill_height": round(sill_h, 1),
                "confidence": 0.32 if ambiguous else 0.55,
                "center": [round(float(x), 1), round(float(y), 1), 0.0],
                "source": "window_mark_hosted",
                "nearest_room": win.get("nearest_room"),
                "host_status": "ambiguous" if ambiguous else "hosted",
                "needs_confirmation": bool(ambiguous),
                "host_candidates": [c["wall_id"] for c in candidates[:3]],
            }
        )
    return hosted[:80]


ENTITY_NAME_PREFIX = {"wall": "墙", "door": "门", "window": "窗", "passage": "梁下洞口", "space": "空间"}
OPENING_ID_KIND = {"door": "door", "window": "window", "opening": "passage"}


def entity_display_name(entity_id: str) -> str:
    """wall_017 → 墙_017 (a legacy import_NNN_ prefix is dropped); unknown ids pass through."""
    m = re.match(r"^(?:import_\d+_)?([a-z]+)_(\d+)$", str(entity_id or ""))
    if not m or m.group(1) not in ENTITY_NAME_PREFIX:
        return str(entity_id or "")
    return f"{ENTITY_NAME_PREFIX[m.group(1)]}_{m.group(2)}"


def finalize_entity_names(walls: list, openings: list) -> None:
    """Number openings consecutively per kind and give walls/openings the one name used everywhere."""
    counters = Counter()
    for opening in openings:
        kind = OPENING_ID_KIND.get(opening.get("type"), "passage")
        counters[kind] += 1
        opening["opening_id"] = f"{kind}_{counters[kind]:03d}"
        opening["name"] = entity_display_name(opening["opening_id"])
    for wall in walls:
        wall["name"] = entity_display_name(wall["wall_id"])


def cluster_window_marks(marks: list) -> list:
    """Group 窗上/窗中/窗下 texts into one group per window, independent of sheet rotation.

    Nearest marks link first (single linkage) within a distance scaled to the
    drawing's own text pitch, and a group never takes a second mark of a kind
    it already has, so neighbouring windows' groups stay apart.
    """
    points = [m for m in marks if m.get("x") is not None and m.get("y") is not None]
    if not points:
        return []
    nearest = sorted(
        min(math.hypot(a["x"] - b["x"], a["y"] - b["y"]) for j, b in enumerate(points) if j != i)
        for i, a in enumerate(points)
    ) if len(points) > 1 else [0.0]
    link = max(400.0, min(1000.0, 2.5 * nearest[len(nearest) // 2]))
    group = list(range(len(points)))

    def root(i):
        while group[i] != i:
            group[i] = group[group[i]]
            i = group[i]
        return i

    edges = sorted(
        (math.hypot(a["x"] - b["x"], a["y"] - b["y"]), i, j)
        for i, a in enumerate(points)
        for j, b in enumerate(points)
        if i < j
    )
    kinds = {i: {m["kind"]} for i, m in enumerate(points)}
    for dist, i, j in edges:
        if dist > link:
            break
        ri, rj = root(i), root(j)
        if ri == rj or kinds[ri] & kinds[rj]:
            continue
        group[rj] = ri
        kinds[ri] |= kinds.pop(rj)
    clusters = defaultdict(list)
    for i, mark in enumerate(points):
        clusters[root(i)].append(mark)
    return list(clusters.values())


LEADER_LABEL_REACH_MM = 500.0


def anchor_marks_to_leaders(marks: list, leaders: list) -> int:
    """Move a mark's matching point to the far end of the leader drawn from its label.

    marks carry "label_points_local"; each leader is assigned to the label it
    starts at, so the mark matches the window/door/beam the leader points to.
    """
    anchored = 0
    for leader in leaders:
        if len(leader) < 2:
            continue
        best = None
        for index, mark in enumerate(marks):
            for label in mark.get("label_points_local") or []:
                for end, tip in ((leader[0], leader[-1]), (leader[-1], leader[0])):
                    dist = math.hypot(end[0] - label[0], end[1] - label[1])
                    if dist <= LEADER_LABEL_REACH_MM and (best is None or dist < best[0]):
                        best = (dist, index, tip)
        if best is None:
            continue
        _dist, index, tip = best
        mark = marks[index]
        if mark.get("leader_dist") is not None and mark["leader_dist"] <= _dist:
            continue
        mark["x_local"], mark["y_local"] = round(tip[0], 1), round(tip[1], 1)
        mark["leader_dist"] = round(_dist, 1)
        mark["anchored_by_leader"] = True
        anchored += 1
    return anchored


WINDOW_DEFAULT_SILL_MM = 900.0
WINDOW_DEFAULT_HEIGHT_MM = 1400.0
WINDOW_MARK_MAX_DIST_MM = 1500.0


def window_mark_heights(mark: dict | None) -> tuple:
    """窗下 is the sill, 窗中 the glazed opening, 窗上 the wall left above it."""
    mark = mark or {}
    sill = mark.get("sill_mm")
    center = mark.get("center_mm")
    sill_h = float(sill) if isinstance(sill, (int, float)) else WINDOW_DEFAULT_SILL_MM
    height = float(center) if isinstance(center, (int, float)) and center > 0 else WINDOW_DEFAULT_HEIGHT_MM
    return sill_h, height


def host_window_spans(wall_list: list, window_list: list, mark_list: list) -> list:
    """Host drawn window symbols on the wall they sit in; heights come from the nearest 窗 marks."""
    hosted = []
    for win in window_list or []:
        path = win.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        ends = [(float(path[0][0]), float(path[0][1])), (float(path[-1][0]), float(path[-1][1]))]
        center = ((ends[0][0] + ends[1][0]) / 2.0, (ends[0][1] + ends[1][1]) / 2.0)
        span_len = math.hypot(ends[1][0] - ends[0][0], ends[1][1] - ends[0][1])
        if span_len < 300.0:
            continue
        span_u = ((ends[1][0] - ends[0][0]) / span_len, (ends[1][1] - ends[0][1]) / span_len)
        best = None
        for wall in wall_list:
            line = _wall_line(wall)
            if line is None:
                continue
            if abs(line["u"][0] * span_u[1] - line["u"][1] * span_u[0]) > math.sin(math.radians(5.0)):
                continue
            dist = abs(_normal_offset(line, center))
            if dist > float(wall.get("thickness") or 120.0) / 2.0 + 60.0:
                continue
            if not 0.0 <= _axis_param(line, center) <= line["len"]:
                continue
            if best is None or dist < best[0]:
                best = (dist, wall, line)
        if best is None:
            continue
        _dist, wall, line = best
        d0, d1 = sorted(_axis_param(line, point) for point in ends)
        t_center = _axis_param(line, center)
        gap = next(
            (g for g in wall.get("opening_gaps", []) if g[0] - 1.0 <= t_center <= g[1] + 1.0),
            None,
        )
        if gap is not None:
            d0, d1 = float(gap[0]), float(gap[1])
        d0, d1 = max(0.0, d0), min(line["len"], d1)
        if d1 - d0 < 300.0:
            continue
        if any(
            other["host_wall"] == wall["wall_id"]
            and min(other["offset"] + other["width"], d1) - max(other["offset"], d0)
            > 0.5 * min(other["width"], d1 - d0)
            for other in hosted
        ):
            continue
        hosted.append(
            {
                "type": "window",
                "host_wall": wall["wall_id"],
                "offset": round(d0, 1),
                "width": round(d1 - d0, 1),
                "center": [round(center[0], 1), round(center[1], 1), 0.0],
                "source": "window_symbol_hosted",
                "symbol_layer": win.get("layer"),
                "bay_window": bool(win.get("vertex_count", 2) > 2),
            }
        )

    pairs = sorted(
        (math.hypot(float(m["x_local"]) - w["center"][0], float(m["y_local"]) - w["center"][1]), wi, mi)
        for wi, w in enumerate(hosted)
        for mi, m in enumerate(mark_list or [])
        if m.get("x_local") is not None and m.get("y_local") is not None
    )
    mark_for, used_marks = {}, set()
    for dist, wi, mi in pairs:
        if dist > WINDOW_MARK_MAX_DIST_MM or wi in mark_for or mi in used_marks:
            continue
        mark_for[wi] = mi
        used_marks.add(mi)
    for index, item in enumerate(hosted):
        mark = mark_list[mark_for[index]] if index in mark_for else None
        sill_h, height = window_mark_heights(mark)
        item.update(
            {
                "opening_id": f"window_{index + 1:03d}",
                "height": round(height, 1),
                "sill_height": round(sill_h, 1),
                "height_source": "window_marks" if mark else "default_assumed",
                "nearest_room": (mark or {}).get("nearest_room"),
                "confidence": 0.8 if mark else 0.6,
                "host_status": "hosted",
                "needs_confirmation": mark is None,
            }
        )
    return hosted


def register_sheet_copy(plan_points: list, copy_points: list, min_votes: int = 4):
    """Find the exact translation from a drawn plan to a copy of it on the same sheet.

    Each (plan point, copy point) pair votes for its offset; the drawn copy is an
    exact translation, so the true offset collects one vote per shared wall end.
    """
    votes = Counter(
        (round(cx - px), round(cy - py))
        for px, py in plan_points
        for cx, cy in copy_points
    )
    if not votes:
        return None
    (dx, dy), count = votes.most_common(1)[0]
    needed = max(min_votes, int(0.2 * min(len(plan_points), len(copy_points))))
    if count < needed:
        return None
    return float(dx), float(dy), count


DOOR_DEFAULT_HEIGHT_MM = 2100.0
OPENING_MARK_MAX_DIST_MM = 2500.0
PASSAGE_GAP_MAX_MM = 6000.0


def _greedy_nearest(items: list, marks: list, center_of, max_dist: float) -> dict:
    """Pair each item with at most one mark, nearest pairs first."""
    pairs = sorted(
        (math.hypot(float(m["x_local"]) - cx, float(m["y_local"]) - cy), i, j)
        for i, item in enumerate(items)
        if (center := center_of(item)) is not None
        for cx, cy in [center]
        for j, m in enumerate(marks)
        if m.get("x_local") is not None and m.get("y_local") is not None
    )
    chosen, used = {}, set()
    for dist, i, j in pairs:
        if dist > max_dist or i in chosen or j in used:
            continue
        chosen[i] = j
        used.add(j)
    return chosen


def _opening_center(opening: dict):
    center = opening.get("center")
    if isinstance(center, (list, tuple)) and len(center) >= 2:
        return float(center[0]), float(center[1])
    return None


def assign_door_heights(openings: list, door_marks: list) -> int:
    """Door heights from 门洞高 marks: nearest mark per door, else a consistent drawing-wide value."""
    marks = [m for m in door_marks or [] if isinstance(m.get("mm"), (int, float)) and 1500 <= m["mm"] <= 3500]
    doors = [o for o in openings if o.get("type") == "door"]
    chosen = _greedy_nearest(doors, marks, _opening_center, OPENING_MARK_MAX_DIST_MM)
    uniform = {m["mm"] for m in marks}
    marked = 0
    for index, door in enumerate(doors):
        if index in chosen:
            door["height"] = float(marks[chosen[index]]["mm"])
            door["height_source"] = "door_height_marks"
            marked += 1
        elif len(uniform) == 1:
            door["height"] = float(next(iter(uniform)))
            door["height_source"] = "uniform_door_height_marks"
            marked += 1
        else:
            door["height"] = float(door.get("height") or DOOR_DEFAULT_HEIGHT_MM)
            door["height_source"] = "default_assumed"
    return marked


def pair_beam_lines(lines: list) -> list:
    """Pair the two drawn edges of each beam into a centerline span with the drawn width."""
    segs = []
    for line in lines:
        (x1, y1), (x2, y2) = line
        length = math.hypot(x2 - x1, y2 - y1)
        if length >= 200.0:
            segs.append({"p": (x1, y1), "u": ((x2 - x1) / length, (y2 - y1) / length), "len": length})
    candidates = []
    for i, a in enumerate(segs):
        for j in range(i + 1, len(segs)):
            b = segs[j]
            if abs(a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]) > WALL_FACE_PARALLEL_SIN:
                continue
            spacing = abs(_normal_offset(a, b["p"]))
            if not 80.0 <= spacing <= 800.0:
                continue
            b0, b1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
            lo, hi = max(0.0, b0), min(a["len"], b1)
            if hi - lo < 0.5 * min(a["len"], b["len"]):
                continue
            candidates.append((spacing, i, j, lo, hi))
    beams, used = [], set()
    for spacing, i, j, lo, hi in sorted(candidates):
        if i in used or j in used:
            continue
        used.update((i, j))
        a, b = segs[i], segs[j]
        half = _normal_offset(a, b["p"]) / 2.0
        p0, p1 = _point_on(a, lo, half), _point_on(a, hi, half)
        beams.append(
            {"path": [[round(p0[0], 1), round(p0[1], 1), 0.0], [round(p1[0], 1), round(p1[1], 1), 0.0]], "width": round(spacing, 1)}
        )
    return beams


def host_beam_passages(wall_list: list, beams: list, beam_marks: list, existing: list) -> list:
    """A beam over a wall gap becomes a full-width passage opening; the wall above it is the beam.

    Gaps already holding a door or window, and beams over solid wall, are left alone.
    """
    hosted = []
    for beam in beams:
        path = beam["path"]
        center = ((path[0][0] + path[1][0]) / 2.0, (path[0][1] + path[1][1]) / 2.0)
        best = None
        for wall in wall_list:
            line = _wall_line(wall)
            if line is None:
                continue
            reach = max(float(wall.get("thickness") or 120.0), float(beam.get("width") or 0.0)) / 2.0 + 60.0
            if abs(_normal_offset(line, center)) > reach or not 0.0 <= _axis_param(line, center) <= line["len"]:
                continue
            t_center = _axis_param(line, center)
            gap = next((g for g in wall.get("opening_gaps", []) if g[0] - 1.0 <= t_center <= g[1] + 1.0), None)
            if gap is None:
                continue
            dist = abs(_normal_offset(line, center))
            if best is None or dist < best[0]:
                best = (dist, wall, gap)
        if best is None:
            continue
        _dist, wall, (g0, g1) = best
        if any(
            other["host_wall"] == wall["wall_id"]
            and min(other["offset"] + other["width"], g1) - max(other["offset"], g0) > 0.5 * min(other["width"], g1 - g0)
            for other in existing + hosted
        ):
            continue
        hosted.append(
            {
                "type": "opening",
                "host_wall": wall["wall_id"],
                "offset": round(float(g0), 1),
                "width": round(float(g1) - float(g0), 1),
                "sill_height": 0.0,
                "layer": "Other",
                "center": [round(center[0], 1), round(center[1], 1), 0.0],
                "beam_width": beam.get("width"),
                "source": "beam_over_wall_gap",
                "host_status": "hosted",
            }
        )
    chosen = _greedy_nearest(hosted, beam_marks or [], _opening_center, OPENING_MARK_MAX_DIST_MM)
    for index, item in enumerate(hosted):
        mark = beam_marks[chosen[index]] if index in chosen else None
        item.update(
            {
                "opening_id": f"passage_{index + 1:03d}",
                "height": float(mark["mm"]) if mark else DOOR_DEFAULT_HEIGHT_MM,
                "height_source": "beam_height_marks" if mark else "default_assumed",
                "nearest_room": (mark or {}).get("nearest_room"),
                "confidence": 0.75 if mark else 0.5,
                "needs_confirmation": mark is None,
            }
        )
    return hosted


def _arc_geometry(arc):
    """(center, start, end, radius, sweep°) of an ARC in WCS; mirrored (OCS z<0) arcs included."""
    try:
        center = arc.ocs().to_wcs(arc.dxf.center)
        sweep = (float(arc.dxf.end_angle) - float(arc.dxf.start_angle)) % 360.0
        return center, arc.start_point, arc.end_point, float(arc.dxf.radius), sweep
    except Exception:
        return None


def _has_bulge(polyline) -> bool:
    try:
        if polyline.dxftype() == "LWPOLYLINE":
            return any(abs(float(point[2])) > 1e-9 for point in polyline.get_points("xyb"))
        return bool(polyline.is_2d_polyline) and any(
            abs(float(vertex.dxf.bulge or 0.0)) > 1e-9 for vertex in polyline.vertices
        )
    except Exception:
        return False


def iter_drawn_arcs(entities, depth: int = 0):
    """Yield every drawn arc: ARC entities and bulge segments of (LW)POLYLINEs, inside blocks too."""
    for entity in entities:
        kind = entity.dxftype()
        parts = []
        if kind == "ARC":
            parts = [entity]
        elif kind in ("LWPOLYLINE", "POLYLINE") and _has_bulge(entity):
            try:
                parts = [part for part in entity.virtual_entities() if part.dxftype() == "ARC"]
            except Exception:
                continue
        elif kind == "INSERT" and depth < 2:
            try:
                nested = list(entity.virtual_entities())
            except Exception:
                continue
            yield from iter_drawn_arcs(nested, depth + 1)
            continue
        for part in parts:
            geometry = _arc_geometry(part)
            if geometry is not None:
                yield geometry


DOOR_SWING_JAMB_TOL_MM = 200.0
DOOR_SWING_MIN_RADIUS_MM = 250.0
# A leaf may be drawn as wide as the opening, or about half of it (double, mother-son or folding door).
DOOR_SWING_RADIUS_RATIO = (0.4, 1.4)
DOOR_HALF_LEAF_RATIO = 0.75
DOOR_LAYER_RE = re.compile(r"门|DOOR|门槛", re.I)
WINDOW_LAYER_RE = re.compile(r"窗|WINDOW", re.I)
DOOR_BLOCK_RE = re.compile(r"(?:^|[^A-Z0-9])M\d{3,4}\b|DOOR|门", re.I)


def parse_marked_mm(number: str, unit: Optional[str] = None) -> float:
    """Read a drawing length that may be written in millimetres or metres."""
    value = float(number)
    label = (unit or "").strip().lower()
    if label in {"m", "米"} or (not label and 0 < value < 20):
        return round(value * 1000.0, 1)
    return round(value, 1)


def normalize_drawing_key(value: str) -> str:
    return Path(str(value or "").strip()).name.casefold()


def drawing_matches_request(path: Path, requested: str) -> bool:
    key = normalize_drawing_key(requested)
    if not key:
        return False
    stem = Path(key).stem
    name = path.name.casefold()
    path_stem = path.stem.casefold()
    return name == key or path_stem == stem or (stem and (stem in path_stem or path_stem in stem))


def wall_face_is_door_leaf(wall: dict, swings: list) -> bool:
    """Door leaves drawn on the wall layer are diagonal marks, not wall solids."""
    path = wall.get("path") if isinstance(wall, dict) else None
    if not isinstance(path, list) or len(path) < 2:
        return False
    x1, y1 = float(path[0][0]), float(path[0][1])
    x2, y2 = float(path[1][0]), float(path[1][1])
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 400.0 or length > 1600.0:
        return False
    angle = abs(math.degrees(math.atan2(y2 - y1, x2 - x1))) % 90.0
    if min(angle, 90.0 - angle) < 8.0:
        return False
    mx, my = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    for swing in swings or []:
        hinge = swing.get("hinge") if isinstance(swing, dict) else None
        radius = float(swing.get("radius") or 0.0) if isinstance(swing, dict) else 0.0
        if not hinge or radius <= 0:
            continue
        if length > radius * 1.45:
            continue
        if math.hypot(mx - float(hinge[0]), my - float(hinge[1])) <= radius * 1.7:
            return True
    return False


def _point_to_wall_distance(px: float, py: float, wall: dict) -> float:
    line = _wall_line(wall)
    if line is None:
        return 1e9
    dx, dy = px - line["p"][0], py - line["p"][1]
    along = max(0.0, min(line["len"], dx * line["u"][0] + dy * line["u"][1]))
    qx = line["p"][0] + line["u"][0] * along
    qy = line["p"][1] + line["u"][1] * along
    return math.hypot(px - qx, py - qy)


def door_candidates_from_swings(walls: list, swings: list) -> list:
    """One closed-leaf span per wall-plan swing: hinge to the jamb that sits on a wall."""
    doors = []
    for swing in swings or []:
        if not isinstance(swing, dict):
            continue
        if swing.get("source") not in (None, "wall_plan"):
            continue
        hinge = swing.get("hinge")
        ends = swing.get("ends") or []
        if not hinge or len(ends) < 1:
            continue
        best = None
        for end in ends:
            dist = door_leaf_free_end_wall_distance(
                float(hinge[0]),
                float(hinge[1]),
                float(end[0]),
                float(end[1]),
                [swing],
                walls,
            )
            if dist > 220.0:
                continue
            if best is None or dist < best[0]:
                best = (dist, end)
        if best is None:
            continue
        closed = best[1]
        width = math.hypot(float(closed[0]) - float(hinge[0]), float(closed[1]) - float(hinge[1]))
        if width < 400.0:
            continue
        doors.append(
            {
                "kind": "swing",
                "layer": "门",
                "path": [
                    [float(hinge[0]), float(hinge[1]), 0.0],
                    [float(closed[0]), float(closed[1]), 0.0],
                ],
                "length_mm": round(width, 1),
                "nearest_room": None,
            }
        )
    return doors


def door_leaf_hinge_and_free(x1: float, y1: float, x2: float, y2: float, swings: list):
    for swing in swings or []:
        point = swing.get("hinge") if isinstance(swing, dict) else None
        if not point:
            continue
        d1 = math.hypot(x1 - float(point[0]), y1 - float(point[1]))
        d2 = math.hypot(x2 - float(point[0]), y2 - float(point[1]))
        if min(d1, d2) > 90.0:
            continue
        hinge = (x1, y1) if d1 <= d2 else (x2, y2)
        free = (x2, y2) if d1 <= d2 else (x1, y1)
        return hinge, free
    return None


def door_leaf_free_end_wall_distance(x1: float, y1: float, x2: float, y2: float, swings: list, walls: list) -> float:
    """Closed leaves end on the opposite jamb; open leaves end in the room."""
    ends = door_leaf_hinge_and_free(x1, y1, x2, y2, swings)
    if ends is None:
        return 1e9
    _hinge, free = ends
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 100.0:
        return 1e9
    ux, uy = (x2 - x1) / length, (y2 - y1) / length
    best = 1e9
    for wall in walls or []:
        line = _wall_line(wall)
        if line is None:
            continue
        if abs(ux * line["u"][0] + uy * line["u"][1]) < 0.85:
            continue
        best = min(best, _point_to_wall_distance(free[0], free[1], wall))
    return best


def closed_door_leaf_on_wall(x1: float, y1: float, x2: float, y2: float, swings: list, walls: list) -> bool:
    return door_leaf_free_end_wall_distance(x1, y1, x2, y2, swings, walls) <= 220.0


def keep_closed_door_leaves(doors: list, swings: list, walls: list) -> list:
    """When a swing has both a closed leaf and an open leaf, keep the jamb-to-jamb span."""
    matched = []
    kept = []
    for door in doors:
        path = door.get("path") if isinstance(door, dict) else None
        if not isinstance(path, list) or len(path) < 2 or door.get("kind") == "circle":
            kept.append(door)
            continue
        x1, y1 = float(path[0][0]), float(path[0][1])
        x2, y2 = float(path[1][0]), float(path[1][1])
        if not line_matches_door_swing(x1, y1, x2, y2, swings):
            kept.append(door)
            continue
        ends = door_leaf_hinge_and_free(x1, y1, x2, y2, swings)
        if ends is None:
            kept.append(door)
            continue
        hinge, _free = ends
        matched.append((hinge, door_leaf_free_end_wall_distance(x1, y1, x2, y2, swings, walls), door))
    groups: dict = {}
    for hinge, dist, door in matched:
        key = (round(hinge[0] / 40.0), round(hinge[1] / 40.0))
        groups.setdefault(key, []).append((dist, door))
    for items in groups.values():
        items.sort(key=lambda item: item[0])
        if items[0][0] <= 220.0:
            kept.append(items[0][1])
    return kept


def line_matches_door_swing(x1: float, y1: float, x2: float, y2: float, swings: list) -> bool:
    length = math.hypot(x2 - x1, y2 - y1)
    for swing in swings or []:
        hinge = swing.get("hinge") if isinstance(swing, dict) else None
        radius = float(swing.get("radius") or 0.0) if isinstance(swing, dict) else 0.0
        if not hinge or radius <= 0:
            continue
        if abs(length - radius) > max(80.0, radius * 0.15):
            continue
        if min(
            math.hypot(x1 - float(hinge[0]), y1 - float(hinge[1])),
            math.hypot(x2 - float(hinge[0]), y2 - float(hinge[1])),
        ) <= 90.0:
            return True
    return False


def merge_overlapping_collinear_walls(walls: list) -> int:
    """Union collinear wall pieces that overlap. Door gaps stay open."""
    merged = 0
    changed = True
    while changed and len(walls) > 1:
        changed = False
        for i, left in enumerate(walls):
            a = _wall_line(left)
            if a is None:
                continue
            for j in range(i + 1, len(walls)):
                right = walls[j]
                b = _wall_line(right)
                if b is None:
                    continue
                if abs(float(left.get("thickness") or 0) - float(right.get("thickness") or 0)) > 40.0:
                    continue
                if abs(a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]) > 0.08:
                    continue
                if abs(_normal_offset(a, b["p"])) > 25.0:
                    continue
                t0 = _axis_param(a, b["p"])
                t1 = _axis_param(a, _point_on(b, b["len"]))
                lo, hi = min(t0, t1), max(t0, t1)
                overlap = min(a["len"], hi) - max(0.0, lo)
                if overlap <= 1.0:
                    continue
                start = min(0.0, lo)
                end = max(a["len"], hi)
                p0 = _point_on(a, start)
                p1 = _point_on(a, end)
                left["path"] = [[round(p0[0], 1), round(p0[1], 1), 0.0], [round(p1[0], 1), round(p1[1], 1), 0.0]]
                left["thickness"] = max(float(left.get("thickness") or 0), float(right.get("thickness") or 0))
                walls.pop(j)
                merged += 1
                changed = True
                break
            if changed:
                break
    return merged


def dedupe_door_geoms(doors: list) -> list:
    kept = []
    for door in doors:
        path = door.get("path") if isinstance(door, dict) else None
        if not isinstance(path, list) or len(path) < 2:
            kept.append(door)
            continue
        mx = (float(path[0][0]) + float(path[1][0])) / 2.0
        my = (float(path[0][1]) + float(path[1][1])) / 2.0
        if any(
            isinstance(other.get("path"), list)
            and len(other["path"]) >= 2
            and math.hypot(
                mx - (float(other["path"][0][0]) + float(other["path"][1][0])) / 2.0,
                my - (float(other["path"][0][1]) + float(other["path"][1][1])) / 2.0,
            )
            <= 150.0
            for other in kept
            if isinstance(other, dict)
        ):
            continue
        kept.append(door)
    return kept


def assign_door_swings(wall_list: list, openings: list, swing_arcs: list) -> int:
    """Set hinge side and opening side from the drawn quarter-circle door swing.

    The arc centre is the hinge; the end that leaves the wall is the open leaf.
    swing_direction/open_side follow the bridge: "left" hinges at the opening
    start, "normal" opens toward the wall path's left-hand normal.
    """
    walls_by_id = {wall["wall_id"]: wall for wall in wall_list}
    assigned = 0
    for opening in openings:
        if opening.get("type") != "door":
            continue
        wall = walls_by_id.get(opening.get("host_wall"))
        line = _wall_line(wall) if wall else None
        if line is None:
            continue
        reach = float(wall.get("thickness") or 120.0) / 2.0 + 100.0
        start, width = float(opening["offset"]), float(opening["width"])
        best = None
        half_leaf_sides = set()
        for arc in swing_arcs:
            hinge = arc["hinge"]
            radius = float(arc["radius"])
            low, high = DOOR_SWING_RADIUS_RATIO
            if abs(_normal_offset(line, hinge)) > reach or not low * width <= radius <= high * width:
                continue
            t_hinge = _axis_param(line, hinge)
            jamb_dist, hinge_side = min((abs(t_hinge - start), "left"), (abs(t_hinge - start - width), "right"))
            if jamb_dist > DOOR_SWING_JAMB_TOL_MM:
                continue
            leaf_end = max(arc["ends"], key=lambda point: abs(_normal_offset(line, point)))
            closed_end = min(arc["ends"], key=lambda point: abs(_normal_offset(line, point)))
            leaf_offset = _normal_offset(line, leaf_end) - _normal_offset(line, hinge)
            if abs(leaf_offset) < 0.5 * radius or abs(_normal_offset(line, closed_end)) > reach:
                continue
            if radius < DOOR_HALF_LEAF_RATIO * width:
                half_leaf_sides.add(hinge_side)
            score = jamb_dist + 0.2 * abs(radius - width)
            if best is None or score < best[0]:
                best = (score, hinge_side, "normal" if leaf_offset > 0 else "opposite", arc.get("source"), radius)
        if best is None:
            continue
        _score, hinge_side, open_side, source, radius = best
        opening["swing_direction"] = hinge_side
        opening["open_side"] = open_side
        opening["swing_source"] = source or "drawn_door_arc"
        if radius < DOOR_HALF_LEAF_RATIO * width:
            opening["drawn_leaf_mm"] = round(radius, 1)
            if len(half_leaf_sides) == 2:
                opening["double_leaf"] = True
        assigned += 1
    return assigned


WALL_FACE_PAIR_MIN_MM = 50.0
WALL_FACE_PAIR_MAX_MM = 450.0
WALL_FACE_MIN_OVERLAP_MM = 80.0
WALL_FACE_PARALLEL_SIN = math.sin(math.radians(2.0))
WALL_CAP_MAX_MM = 450.0
WALL_FACE_JOIN_GAP_MM = 600.0
WALL_SNAP_SLACK_MM = 60.0


def _wall_line(wall: dict) -> dict | None:
    path = wall.get("path") or []
    if len(path) < 2:
        return None
    x1, y1 = float(path[0][0]), float(path[0][1])
    x2, y2 = float(path[1][0]), float(path[1][1])
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 1.0:
        return None
    return {"wall": wall, "p": (x1, y1), "u": ((x2 - x1) / length, (y2 - y1) / length), "len": length}


def _subtract_spans(span: tuple, taken: list) -> list:
    pieces = [span]
    for t0, t1 in taken:
        next_pieces = []
        for a, b in pieces:
            if t1 <= a or t0 >= b:
                next_pieces.append((a, b))
                continue
            if t0 > a:
                next_pieces.append((a, t0))
            if t1 < b:
                next_pieces.append((t1, b))
        pieces = next_pieces
    return pieces


def _axis_param(line: dict, point: tuple) -> float:
    return (point[0] - line["p"][0]) * line["u"][0] + (point[1] - line["p"][1]) * line["u"][1]


def _normal_offset(line: dict, point: tuple) -> float:
    return -(point[0] - line["p"][0]) * line["u"][1] + (point[1] - line["p"][1]) * line["u"][0]


def _point_on(line: dict, t: float, offset: float = 0.0) -> tuple:
    (px, py), (ux, uy) = line["p"], line["u"]
    return (px + t * ux - offset * uy, py + t * uy + offset * ux)


def _near_any_line(point: tuple, lines: list, skip: dict, tol: float = 30.0) -> bool:
    for other in lines:
        if other is skip:
            continue
        t = _axis_param(other, point)
        if -tol <= t <= other["len"] + tol and abs(_normal_offset(other, point)) <= tol:
            return True
    return False


def pair_wall_faces(walls: list) -> tuple:
    """Turn CAD double-line wall faces into centerline walls whose thickness is the line spacing.

    Without this every face line becomes its own thin solid, end caps become
    perpendicular fins, and the drawn wall thickness is lost.
    """
    lines = [line for line in (_wall_line(w) for w in walls) if line is not None]

    def touches_end(line, point, tol=15.0):
        return min(
            math.hypot(point[0] - line["p"][0], point[1] - line["p"][1]),
            math.hypot(point[0] - _point_on(line, line["len"])[0], point[1] - _point_on(line, line["len"])[1]),
        ) <= tol

    def is_end_cap(index):
        cap = lines[index]
        if cap["len"] > WALL_CAP_MAX_MM:
            return False
        ends = (cap["p"], _point_on(cap, cap["len"]))
        sides = []
        for end in ends:
            arms = [
                other
                for k, other in enumerate(lines)
                if k != index
                and other["len"] > cap["len"] + 5.0
                and abs(cap["u"][0] * other["u"][0] + cap["u"][1] * other["u"][1]) < 0.1
                and touches_end(other, end)
            ]
            if not arms:
                return False
            sides.append(arms)
        for arm_a in sides[0]:
            for arm_b in sides[1]:
                far_a = _point_on(arm_a, arm_a["len"] / 2.0)
                far_b = _point_on(arm_b, arm_b["len"] / 2.0)
                if _normal_offset(cap, far_a) * _normal_offset(cap, far_b) > 0:
                    return True
        return False

    caps = {index for index in range(len(lines)) if is_end_cap(index)}
    candidates = []
    for i, a in enumerate(lines):
        if i in caps:
            continue
        for j in range(i + 1, len(lines)):
            if j in caps:
                continue
            b = lines[j]
            cross = a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]
            if abs(cross) > WALL_FACE_PARALLEL_SIN:
                continue
            offset = _normal_offset(a, b["p"])
            if not WALL_FACE_PAIR_MIN_MM <= abs(offset) <= WALL_FACE_PAIR_MAX_MM:
                continue
            t0, t1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
            overlap = min(a["len"], t1) - max(0.0, t0)
            if overlap < WALL_FACE_MIN_OVERLAP_MM:
                continue
            candidates.append((abs(offset), -overlap, i, j))
    candidates.sort()

    claimed = [[] for _ in lines]
    pieces = []
    for _distance, _overlap, i, j in candidates:
        a, b = lines[i], lines[j]
        offset = _normal_offset(a, b["p"])
        t0, t1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
        taken_on_b = [
            tuple(sorted((_axis_param(a, _point_on(b, s0)), _axis_param(a, _point_on(b, s1)))))
            for s0, s1 in claimed[j]
        ]
        free = _subtract_spans((max(0.0, t0), min(a["len"], t1)), sorted(claimed[i] + taken_on_b))
        for s0, s1 in free:
            if s1 - s0 < WALL_FACE_MIN_OVERLAP_MM:
                continue
            claimed[i].append((s0, s1))
            claimed[j].append(
                tuple(sorted((_axis_param(b, _point_on(a, s0)), _axis_param(b, _point_on(a, s1)))))
            )
            pieces.append(
                {
                    "start": _point_on(a, s0, offset / 2.0),
                    "end": _point_on(a, s1, offset / 2.0),
                    "thickness": round(abs(offset), 1),
                    "source": a["wall"],
                }
            )

    def piece_line(piece):
        return _wall_line({"path": [piece["start"], piece["end"]]})

    def face_covers(line, t_start, t_end, half):
        for face in lines:
            cross = line["u"][0] * face["u"][1] - line["u"][1] * face["u"][0]
            if abs(cross) > WALL_FACE_PARALLEL_SIN:
                continue
            if abs(abs(_normal_offset(line, face["p"])) - half) > 5.0:
                continue
            f0, f1 = sorted((_axis_param(line, face["p"]), _axis_param(line, _point_on(face, face["len"]))))
            if f0 <= t_start + 5.0 and f1 >= t_end - 5.0:
                return True
        return False

    merged = True
    while merged:
        merged = False
        for i in range(len(pieces)):
            a = piece_line(pieces[i])
            if a is None:
                continue
            for j in range(i + 1, len(pieces)):
                b = piece_line(pieces[j])
                if b is None or abs(pieces[i]["thickness"] - pieces[j]["thickness"]) > 5.0:
                    continue
                cross = a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]
                if abs(cross) > WALL_FACE_PARALLEL_SIN or abs(_normal_offset(a, b["p"])) > 5.0:
                    continue
                b0, b1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
                gap_start, gap_end = (a["len"], b0) if b0 >= a["len"] else (b1, 0.0)
                if b0 < a["len"] and b1 > 0.0:
                    gap_start = gap_end = 0.0
                if gap_end - gap_start > WALL_FACE_JOIN_GAP_MM:
                    continue
                if gap_end > gap_start and not face_covers(
                    a, gap_start, gap_end, pieces[i]["thickness"] / 2.0
                ):
                    continue
                lo, hi = min(0.0, b0), max(a["len"], b1)
                pieces[i]["start"] = _point_on(a, lo)
                pieces[i]["end"] = _point_on(a, hi)
                pieces.pop(j)
                merged = True
                break
            if merged:
                break

    piece_lines = [piece_line(piece) for piece in pieces]
    for index, piece in enumerate(pieces):
        line = piece_lines[index]
        if line is None:
            continue
        for end_key in ("start", "end"):
            end_t = 0.0 if end_key == "start" else line["len"]
            best = None
            for other_index, other in enumerate(piece_lines):
                if other is None or other_index == index:
                    continue
                denom = line["u"][0] * other["u"][1] - line["u"][1] * other["u"][0]
                if abs(denom) < math.sin(math.radians(20.0)):
                    continue
                dx, dy = other["p"][0] - line["p"][0], other["p"][1] - line["p"][1]
                t_hit = (dx * other["u"][1] - dy * other["u"][0]) / denom
                move = t_hit - end_t
                if abs(move) > pieces[other_index]["thickness"] / 2.0 + WALL_SNAP_SLACK_MM:
                    continue
                if (end_key == "start" and t_hit > line["len"] - 50.0) or (
                    end_key == "end" and t_hit < 50.0
                ):
                    continue
                s_hit = _axis_param(other, _point_on(line, t_hit))
                reach = piece["thickness"] / 2.0 + WALL_SNAP_SLACK_MM
                if not -reach <= s_hit <= other["len"] + reach:
                    continue
                if best is None or abs(move) < abs(best):
                    best = move
            if best is not None:
                piece[end_key] = _point_on(line, end_t + best)

    # L corners: the owner (horizontal first, then longer, as SketchUp butt
    # alignment decides) runs on to the other wall's outer face; the other
    # wall is later butted onto the owner's inner face.
    def owner_rank(piece):
        dx = abs(piece["end"][0] - piece["start"][0])
        dy = abs(piece["end"][1] - piece["start"][1])
        return (dx >= dy, math.hypot(dx, dy))

    extensions = {}
    for i, a in enumerate(pieces):
        for j in range(i + 1, len(pieces)):
            b = pieces[j]
            for a_key in ("start", "end"):
                for b_key in ("start", "end"):
                    if math.hypot(a[a_key][0] - b[b_key][0], a[a_key][1] - b[b_key][1]) > 5.0:
                        continue
                    line_a, line_b = piece_line(a), piece_line(b)
                    if line_a is None or line_b is None:
                        continue
                    sin = abs(line_a["u"][0] * line_b["u"][1] - line_a["u"][1] * line_b["u"][0])
                    if sin < math.sin(math.radians(20.0)):
                        continue
                    owner, owner_key, other = (a, a_key, b) if owner_rank(a) >= owner_rank(b) else (b, b_key, a)
                    key = (id(owner), owner_key)
                    extensions[key] = (owner, owner_key, max(
                        extensions.get(key, (None, None, 0.0))[2], other["thickness"] / 2.0 / sin
                    ))
    for owner, owner_key, amount in extensions.values():
        line = piece_line(owner)
        if line is None:
            continue
        if owner_key == "start":
            owner["start"] = _point_on(line, -amount)
        else:
            owner["end"] = _point_on(line, line["len"] + amount)

    result = []
    kept_single = 0
    dropped_caps = 0
    for index, line in enumerate(lines):
        if claimed[index]:
            continue
        cap = index in caps or line["len"] <= WALL_CAP_MAX_MM and _near_any_line(
            line["p"], lines, line
        ) and _near_any_line(_point_on(line, line["len"]), lines, line)
        if cap:
            dropped_caps += 1
            continue
        kept_single += 1
        result.append(dict(line["wall"]))
    for piece in pieces:
        if math.hypot(piece["end"][0] - piece["start"][0], piece["end"][1] - piece["start"][1]) < 50.0:
            continue
        wall = dict(piece["source"])
        wall["path"] = [
            [round(piece["start"][0], 1), round(piece["start"][1], 1), 0.0],
            [round(piece["end"][0], 1), round(piece["end"][1], 1), 0.0],
        ]
        wall["thickness"] = piece["thickness"]
        wall["thickness_source"] = "double_line_spacing"
        result.append(wall)
    for index, wall in enumerate(result):
        wall["wall_id"] = f"wall_{index + 1:03d}"
    thickness_counts = Counter(
        wall["thickness"] for wall in result if wall.get("thickness_source") == "double_line_spacing"
    )
    return result, {
        "face_line_count": len(lines),
        "paired_wall_count": sum(thickness_counts.values()),
        "single_line_wall_count": kept_single,
        "dropped_cap_count": dropped_caps,
        "thickness_mm": [
            {"thickness": thickness, "count": count}
            for thickness, count in sorted(thickness_counts.items())
        ],
    }


DOOR_GAP_MAX_MM = 1600.0


def bridge_door_gaps(walls: list, door_list: list, max_gap: float = DOOR_GAP_MAX_MM) -> int:
    """Close the wall gap a drawn door sits in, and record the door span on that wall.

    CAD leaves the door opening as a gap that ends at a collinear wall piece or
    at a crossing wall. Bridging it keeps the lintel above the door and lets the
    door host inside the gap instead of cutting a second hole into a
    neighbouring wall.
    """
    bridged = 0
    for door in door_list or []:
        path = door.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        door_ends = [(float(path[0][0]), float(path[0][1])), (float(path[1][0]), float(path[1][1]))]
        gap_limit = float(door.get("max_gap") or max_gap)
        center = ((door_ends[0][0] + door_ends[1][0]) / 2.0, (door_ends[0][1] + door_ends[1][1]) / 2.0)
        if any(
            (line := _wall_line(wall)) is not None
            and abs(_normal_offset(line, center)) <= float(wall.get("thickness") or 120.0) / 2.0 + 100.0
            and 0.0 <= _axis_param(line, center) <= line["len"]
            for wall in walls
        ):
            continue
        best = None
        for i, wall_a in enumerate(walls):
            line = _wall_line(wall_a)
            if line is None:
                continue
            thickness = float(wall_a.get("thickness") or 120.0)
            if abs(_normal_offset(line, center)) > thickness / 2.0 + 100.0:
                continue
            reverse = _axis_param(line, center) < 0.0
            if reverse:
                end = _point_on(line, line["len"])
                a = {"p": end, "u": (-line["u"][0], -line["u"][1]), "len": line["len"]}
            else:
                a = line
            t_door = _axis_param(a, center)
            if t_door - a["len"] > gap_limit:
                continue
            for j, wall_b in enumerate(walls):
                if j == i:
                    continue
                b = _wall_line(wall_b)
                if b is None:
                    continue
                b_thickness = float(wall_b.get("thickness") or 120.0)
                cross = a["u"][0] * b["u"][1] - a["u"][1] * b["u"][0]
                if abs(cross) <= WALL_FACE_PARALLEL_SIN:
                    if abs(b_thickness - thickness) > 15.0 or abs(_normal_offset(a, b["p"])) > 15.0:
                        continue
                    b0, b1 = sorted((_axis_param(a, b["p"]), _axis_param(a, _point_on(b, b["len"]))))
                    if b0 < a["len"] or t_door > b0:
                        continue
                    gap_end, new_end, merge_j = b0, b1, j
                elif abs(cross) >= math.sin(math.radians(20.0)):
                    dx, dy = b["p"][0] - a["p"][0], b["p"][1] - a["p"][1]
                    t_hit = (dx * b["u"][1] - dy * b["u"][0]) / cross
                    s_hit = _axis_param(b, _point_on(a, t_hit))
                    reach = thickness / 2.0 + WALL_SNAP_SLACK_MM
                    if not -reach <= s_hit <= b["len"] + reach:
                        continue
                    gap_end = t_hit - b_thickness / 2.0 / abs(cross)
                    if gap_end < t_door:
                        continue
                    new_end, merge_j = t_hit, None
                else:
                    continue
                gap = gap_end - a["len"]
                # On a tie, merging the collinear piece beats stopping at a crossing wall.
                rank = (round(gap), merge_j is None)
                if gap > gap_limit or (best is not None and rank >= (round(best[0]), best[6] is None)):
                    continue
                best = (gap, i, a, reverse, gap_end, new_end, merge_j)
        if best is None:
            continue
        _gap, i, a, reverse, gap_end, new_end, merge_j = best
        wall_a = walls[i]
        old_gaps = [
            [a["len"] - g1, a["len"] - g0] if reverse else [g0, g1]
            for g0, g1 in wall_a.get("opening_gaps", [])
        ]
        if merge_j is not None:
            b = _wall_line(walls[merge_j])
            for s0, s1 in walls[merge_j].get("opening_gaps", []):
                old_gaps.append(
                    sorted((_axis_param(a, _point_on(b, s0)), _axis_param(a, _point_on(b, s1))))
                )
        d0, d1 = sorted(_axis_param(a, point) for point in door_ends)
        d0, d1 = max(d0, a["len"]), min(d1, gap_end)
        if d1 - d0 < 300.0 or door.get("full_gap"):
            d0, d1 = a["len"], gap_end
        end_point = _point_on(a, new_end)
        wall_a["path"] = [
            [round(a["p"][0], 1), round(a["p"][1], 1), 0.0],
            [round(end_point[0], 1), round(end_point[1], 1), 0.0],
        ]
        wall_a["opening_gaps"] = [[round(g0, 1), round(g1, 1)] for g0, g1 in old_gaps] + [
            [round(d0, 1), round(d1, 1)]
        ]
        if merge_j is not None:
            walls.pop(merge_j)
        bridged += 1
    for index, wall in enumerate(walls):
        wall["wall_id"] = f"wall_{index + 1:03d}"
    return bridged


def load_json_object(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, TypeError):
        return {}
    return loaded if isinstance(loaded, dict) else {}


def interpretation_is_human_locked(document: dict) -> bool:
    if not isinstance(document, dict):
        return False
    if document.get("locked") is True or document.get("human_approved") is True:
        return True
    origin = str((document.get("source") or {}).get("provenance", {}).get("origin") or "")
    if origin in {"designer_correction", "human", "manual"}:
        return True
    walls = document.get("walls") or []
    if isinstance(walls, dict):
        walls = list(walls.values())
    for wall in walls:
        if not isinstance(wall, dict):
            continue
        if wall.get("locked") is True:
            return True
        wall_origin = str(wall.get("origin") or (wall.get("source") or {}).get("origin") or "")
        if wall_origin in {"designer_correction", "human", "manual"}:
            return True
        if str(wall.get("last_modified_by") or "") in {"designer", "user", "human"}:
            return True
    return False


def write_interpretation_preserving_lock(path: Path, document: dict) -> Path:
    existing = load_json_object(path)
    if interpretation_is_human_locked(existing):
        candidate = path.with_name("source_interpretation.reparse.json")
        candidate.write_text(json.dumps(document, ensure_ascii=False, indent=2), encoding="utf-8")
        return candidate
    path.write_text(json.dumps(document, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def existing_vector_interpretation(path: Path) -> bool:
    document = load_json_object(path)
    walls = document.get("walls") or []
    return document.get("strategy") == "vector_full_inventory" and isinstance(walls, list) and len(walls) >= 4


def main() -> None:
    vectors, rasters = [], []
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        if any(
            part.startswith(".")
            or part in {"node_modules", "__pycache__", "vendor"}
            for part in p.relative_to(root).parts
        ):
            continue
        suf = p.suffix.lower()
        if suf in VECTOR_EXT:
            vectors.append(p)
        elif suf in RASTER_EXT:
            rasters.append(p)
    vectors = sorted(vectors, key=lambda p: (0 if p.suffix.lower() == ".dxf" else 1, len(str(p)), str(p)))
    rasters = sorted(rasters, key=lambda p: (len(str(p)), str(p)))

    # Registered import copies are not independent drawing choices. Prefer original
    # project files so retries do not count imports/<id>/source/<same CAD> twice.
    # If a project has no original, retain imported files as a fallback.
    project_vectors = [
        path
        for path in vectors
        if not any(part.casefold() == "imports" for part in path.relative_to(root).parts)
    ]
    if project_vectors:
        vectors = project_vectors

    if vectors:
        # Prefer the drawing named in the task. Multiple unrelated files still
        # need that name; a single remaining drawing can be parsed as-is.
        requested = str(globals().get("REQUESTED_SOURCE") or "").strip()
        by_stem: dict[tuple[str, str], list[Path]] = defaultdict(list)
        for candidate in vectors:
            by_stem[(str(candidate.parent), candidate.stem.casefold())].append(candidate)
        if requested:
            matched = [candidate for candidate in vectors if drawing_matches_request(candidate, requested)]
            matched_stems: dict[tuple[str, str], list[Path]] = defaultdict(list)
            for candidate in matched:
                matched_stems[(str(candidate.parent), candidate.stem.casefold())].append(candidate)
            if len(matched_stems) == 1:
                by_stem = matched_stems
            elif len(matched_stems) == 0 and len(by_stem) != 1:
                choices = "\n".join(f"- {rel(p)}" for p in vectors)
                raise SystemExit(
                    "ERROR: 消息指定的图纸未在工作区找到："
                    + requested
                    + "。当前图纸：\n"
                    + choices
                )
        if len(by_stem) != 1:
            choices = "\n".join(f"- {rel(p)}" for p in vectors)
            raise SystemExit(
                "ERROR: 找到多个 DWG/DXF，且消息没有唯一指定本次图纸。"
                "请在任务消息中写明要解析的图纸文件名：\n" + choices
            )
        same_drawing = next(iter(by_stem.values()))
        src = max(same_drawing, key=lambda p: (p.stat().st_mtime_ns, p.suffix.lower() == ".dxf"))
        dxf_path = src if src.suffix.lower() == ".dxf" else None
        if dxf_path is None:
            dwg2dxf = shutil.which("dwg2dxf")
            if not dwg2dxf:
                print("ERROR: 找到 DWG 但本机无 dwg2dxf，无法做矢量识别")
                raise SystemExit(3)
            tmpdir = Path(tempfile.mkdtemp(prefix="tm_floorplan_"))
            dxf_path = tmpdir / (src.stem + ".dxf")
            subprocess.run([dwg2dxf, "-o", str(dxf_path), str(src)], check=False)
            if not dxf_path.exists() or dxf_path.stat().st_size < 100:
                print("ERROR: dwg2dxf 转换失败")
                raise SystemExit(4)
        import ezdxf

        doc = ezdxf.readfile(str(dxf_path))
        insunits = int(doc.header.get("$INSUNITS", 0) or 0)
        unit_to_mm = {
            1: 25.4,       # inches
            2: 304.8,      # feet
            3: 1609344.0,  # miles
            4: 1.0,        # millimeters
            5: 10.0,       # centimeters
            6: 1000.0,     # meters
            7: 1000000.0,  # kilometers
            8: 0.0000254,  # microinches
            9: 0.0254,     # mils
            10: 914.4,     # yards
            13: 0.001,     # microns
            14: 100.0,     # decimeters
        }
        cad_to_mm = unit_to_mm.get(insunits, 1.0)
        ents = list(doc.modelspace())
        layers = Counter(str(getattr(e.dxf, "layer", "") or "") for e in ents)
        layer_domains = classify_layers(layers)

        text_items = []
        for e in ents:
            if e.dxftype() not in ("TEXT", "MTEXT"):
                continue
            try:
                s = e.plain_text() if hasattr(e, "plain_text") else str(e.dxf.text)
            except Exception:
                continue
            s = re.sub(r"\s+", " ", (s or "").strip())
            if not s:
                continue
            x = y = None
            try:
                ins = e.dxf.insert if hasattr(e.dxf, "insert") else e.dxf.align_point
                x, y = float(ins.x), float(ins.y)
            except Exception:
                try:
                    p = e.dxf.insert
                    x, y = float(p[0]), float(p[1])
                except Exception:
                    x = y = None
            text_items.append(
                {
                    "text": s,
                    "x": x * cad_to_mm if x is not None else None,
                    "y": y * cad_to_mm if y is not None else None,
                    "layer": str(getattr(e.dxf, "layer", "") or ""),
                }
            )
        texts = [t["text"] for t in text_items]

        xs, ys = [], []
        for e in ents:
            try:
                for x, y, *_ in e.vertices():
                    xs.append(float(x) * cad_to_mm)
                    ys.append(float(y) * cad_to_mm)
            except Exception:
                pass
            try:
                start = e.dxf.start
                end = e.dxf.end
                xs.extend([float(start.x) * cad_to_mm, float(end.x) * cad_to_mm])
                ys.extend([float(start.y) * cad_to_mm, float(end.y) * cad_to_mm])
            except Exception:
                pass
        extent = None
        if xs and ys:
            extent = {
                "min_x": min(xs),
                "min_y": min(ys),
                "max_x": max(xs),
                "max_y": max(ys),
                "width": max(xs) - min(xs),
                "depth": max(ys) - min(ys),
            }
        if insunits == 0 and extent and extent["width"] < 200 and extent["depth"] < 200:
            # Preserve the historic meters-to-mm guess only for explicitly unitless
            # files; declared CAD units always use their header conversion.
            cad_to_mm = 1000.0
            for item in text_items:
                if item["x"] is not None:
                    item["x"] *= 1000.0
                if item["y"] is not None:
                    item["y"] *= 1000.0
            extent = {key: (value * 1000.0 if key.startswith("min_") or key.startswith("max_") or key in {"width", "depth"} else value) for key, value in extent.items()}

        # Read common CAD north-arrow symbols made from two arrowhead LINE entities
        # beside an exact 北/NORTH/N label. The shared endpoint nearest the label is
        # the arrow tip; the opposite endpoints define the shaft direction.
        north_labels = [
            (item["x"], item["y"])
            for item in text_items
            if item.get("x") is not None
            and str(item.get("text", "")).strip().casefold() in {"北", "n", "north"}
        ]
        indexed_lines = []
        for entity in ents:
            if entity.dxftype() != "LINE":
                continue
            try:
                indexed_lines.append(
                    (
                        str(getattr(entity.dxf, "layer", "") or ""),
                        (float(entity.dxf.start.x) * cad_to_mm, float(entity.dxf.start.y) * cad_to_mm),
                        (float(entity.dxf.end.x) * cad_to_mm, float(entity.dxf.end.y) * cad_to_mm),
                    )
                )
            except Exception:
                continue
        north_candidates = []
        for label_x, label_y in north_labels:
            nearby = [
                line
                for line in indexed_lines
                if min(
                    math.hypot(line[1][0] - label_x, line[1][1] - label_y),
                    math.hypot(line[2][0] - label_x, line[2][1] - label_y),
                ) <= 2200.0
            ]
            label_candidates = []
            for i, left in enumerate(nearby):
                for right in nearby[i + 1 :]:
                    for tip, left_free in ((left[1], left[2]), (left[2], left[1])):
                        for right_tip, right_free in ((right[1], right[2]), (right[2], right[1])):
                            if math.hypot(tip[0] - right_tip[0], tip[1] - right_tip[1]) > 3.0:
                                continue
                            tip_distance = math.hypot(tip[0] - label_x, tip[1] - label_y)
                            if tip_distance > 800.0:
                                continue
                            left_len = math.hypot(left_free[0] - tip[0], left_free[1] - tip[1])
                            right_len = math.hypot(right_free[0] - tip[0], right_free[1] - tip[1])
                            if min(left_len, right_len) < 250.0 or max(left_len, right_len) > 5000.0:
                                continue
                            if max(left_len, right_len) / min(left_len, right_len) > 1.35:
                                continue
                            bx = (left_free[0] + right_free[0]) / 2.0
                            by = (left_free[1] + right_free[1]) / 2.0
                            vx, vy = tip[0] - bx, tip[1] - by
                            length = math.hypot(vx, vy)
                            if length <= 1e-6:
                                continue
                            label_candidates.append((tip_distance, vx / length, vy / length))
            if label_candidates:
                north_candidates.append(min(label_candidates, key=lambda value: value[0])[1:])

        north_vector = None
        north_status = "not_detected"
        north_confidence = 0.0
        if north_candidates:
            reference = north_candidates[0]
            aligned = [
                candidate
                for candidate in north_candidates
                if candidate[0] * reference[0] + candidate[1] * reference[1] >= math.cos(math.radians(12.0))
            ]
            if len(aligned) == len(north_candidates):
                avg_x = sum(candidate[0] for candidate in aligned)
                avg_y = sum(candidate[1] for candidate in aligned)
                avg_length = math.hypot(avg_x, avg_y)
                if avg_length > 1e-6:
                    north_vector = [avg_x / avg_length, avg_y / avg_length]
                    north_status = "detected"
                    north_confidence = min(0.99, 0.75 + 0.08 * (len(aligned) - 1))
            else:
                north_status = "ambiguous"

        ceiling_hits = []
        room_labels = []
        for it in text_items:
            t = it["text"]
            m = ROOM_CEILING_RE.search(t)
            if m:
                base = m.group(1)
                suffix = m.group(2) or ""
                ceiling_hits.append(
                    {
                        "base": base,
                        # Preserve CAD「次卧1」when present; else cluster assigns index.
                        "preferred_name": f"{base}{suffix}" if suffix else None,
                        "ceiling_mm": parse_marked_mm(m.group(3), m.group(4)),
                        "x": it["x"],
                        "y": it["y"],
                    }
                )
                continue
            m2 = ROOM_BASE_RE.match(t)
            if m2 and it["x"] is not None:
                base = m2.group(1)
                suffix = m2.group(2) or ""
                room_labels.append(
                    {
                        "base": base,
                        "preferred_name": f"{base}{suffix}" if suffix else None,
                        "name": f"{base}{suffix}" if suffix else base,
                        "x": it["x"],
                        "y": it["y"],
                        "text": t,
                    }
                )

        labeled = [h for h in ceiling_hits if h.get("x") is not None] or [
            h for h in room_labels if h.get("x") is not None
        ]
        plan_groups = cluster_indexes(labeled, 12000) if labeled else []
        primary = max(plan_groups, key=len) if plan_groups else []
        by_base: dict = {}
        for i in primary:
            by_base.setdefault(labeled[i]["base"], []).append(labeled[i])
        room_ceilings = []
        for base, hits in by_base.items():
            spots = []
            for h in hits:
                placed = False
                for spot in spots:
                    if ((spot["x"] - h["x"]) ** 2 + (spot["y"] - h["y"]) ** 2) ** 0.5 <= 800:
                        spot["count"] += 1
                        if h.get("preferred_name") and not spot.get("preferred_name"):
                            spot["preferred_name"] = h.get("preferred_name")
                        if h.get("ceiling_mm") and not spot.get("ceiling_mm"):
                            spot["ceiling_mm"] = h.get("ceiling_mm")
                        placed = True
                        break
                if not placed:
                    spots.append(
                        {
                            "ceiling_mm": h.get("ceiling_mm"),
                            "preferred_name": h.get("preferred_name"),
                            "x": h["x"],
                            "y": h["y"],
                            "count": 1,
                        }
                    )
            spots.sort(key=lambda s: (-s["y"], s["x"]))
            used_names = set()
            for idx, spot in enumerate(spots, 1):
                preferred = spot.get("preferred_name")
                if preferred and preferred not in used_names:
                    name = preferred
                elif len(spots) == 1:
                    name = base
                else:
                    name = f"{base}{idx}"
                    while name in used_names:
                        idx += 1
                        name = f"{base}{idx}"
                used_names.add(name)
                room_ceilings.append(
                    {
                        "name": name,
                        "base": base,
                        "ceiling_mm": spot.get("ceiling_mm"),
                        "count": spot["count"],
                        "x": spot["x"],
                        "y": spot["y"],
                    }
                )

        sheet_ceiling = None
        for it in text_items:
            sheet = SHEET_CEILING_RE.search(it["text"])
            if sheet:
                sheet_ceiling = parse_marked_mm(sheet.group(1), sheet.group(2))
                break
        if sheet_ceiling:
            for room in room_ceilings:
                if not room.get("ceiling_mm"):
                    room["ceiling_mm"] = sheet_ceiling

        def nearest_room(x, y, max_dist=8000.0):
            return nearest_named(x, y, room_ceilings, max_dist)

        win_marks = []
        door_marks, beam_marks = [], []
        for it in text_items:
            t = it["text"]
            mw = re.search(r"窗(上|中|下)\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?", t, re.I)
            if mw:
                room, dist = nearest_room(it["x"], it["y"])
                win_marks.append(
                    {
                        "kind": mw.group(1),
                        "mm": parse_marked_mm(mw.group(2), mw.group(3)),
                        "x": it["x"],
                        "y": it["y"],
                        "nearest_room": room,
                        "room_dist_mm": dist,
                    }
                )
                continue
            md = re.search(r"门洞高?\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?", t, re.I)
            if md:
                room, dist = nearest_room(it["x"], it["y"])
                door_marks.append(
                    {
                        "mm": parse_marked_mm(md.group(1), md.group(2)),
                        "nearest_room": room,
                        "room_dist_mm": dist,
                        "text": t,
                        "x": it["x"],
                        "y": it["y"],
                    }
                )
                continue
            mb = re.search(
                r"(?:梁下|过梁底标高|梁底标高)\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?",
                t,
                re.I,
            )
            if mb:
                room, dist = nearest_room(it["x"], it["y"])
                beam_marks.append(
                    {
                        "mm": parse_marked_mm(mb.group(1), mb.group(2)),
                        "nearest_room": room,
                        "room_dist_mm": dist,
                        "text": t,
                        "x": it["x"],
                        "y": it["y"],
                    }
                )

        win_openings = []
        for cluster in cluster_window_marks(win_marks):
            kinds = {c["kind"]: c["mm"] for c in cluster}
            room = next((c["nearest_room"] for c in cluster if c.get("nearest_room")), None)
            cx = sum(c["x"] for c in cluster) / len(cluster)
            cy = sum(c["y"] for c in cluster) / len(cluster)
            win_openings.append(
                {
                    "nearest_room": room,
                    "sill_mm": kinds.get("下"),
                    "center_mm": kinds.get("中"),
                    "head_mm": kinds.get("上"),
                    "x": round(cx, 1),
                    "y": round(cy, 1),
                    "parts": kinds,
                    "label_points": [[c["x"], c["y"]] for c in cluster],
                }
            )

        areas = sorted({t for t in texts if re.search(r"面积|㎡|m2", t, re.I)})
        rooms = sorted(v["name"] for v in room_ceilings)
        heights = sorted(
            f"{v['name']} 室内净高{v['ceiling_mm']}mm" for v in room_ceilings if v.get("ceiling_mm")
        )
        multi_copy_note = None
        if extent and extent["width"] > 20000:
            multi_copy_note = (
                "图面并排多版平面时，按同一户型的不同家具布置处理：墙体只取一套。"
                "同一版图里同名房间相距超过约 0.8m 会分成次卧1、次卧2；"
                "家具默认取标注最密的一版方案。"
            )

        wall_layers = select_wall_layer_names(layers)
        plan_layers = [n for n, _ in layers.most_common() if re.search(r"P[123]|平面", n, re.I)]
        wall_layer_set = set(wall_layers)

        def layer_thickness(name):
            m = re.search(r"FH-(\d{2,4})", name or "", re.I)
            return float(m.group(1)) if m else 120.0

        def add_seg(segments, x1, y1, x2, y2, layer):
            x1, y1, x2, y2 = (float(value) * cad_to_mm for value in (x1, y1, x2, y2))
            dx, dy = x2 - x1, y2 - y1
            if (dx * dx + dy * dy) ** 0.5 < 50:
                return
            segments.append(
                {
                    "x1": float(x1),
                    "y1": float(y1),
                    "x2": float(x2),
                    "y2": float(y2),
                    "layer": layer,
                    "thickness": layer_thickness(layer),
                }
            )

        raw_segs = []
        for e in ents:
            layer = str(getattr(e.dxf, "layer", "") or "")
            if wall_layer_set and layer not in wall_layer_set:
                continue
            if not wall_layer_set and not re.search(r"墙|WALL|FH-\d+", layer, re.I):
                continue
            dt = e.dxftype()
            try:
                if dt == "LINE":
                    s, t = e.dxf.start, e.dxf.end
                    add_seg(raw_segs, s.x, s.y, t.x, t.y, layer)
                elif dt == "LWPOLYLINE":
                    pts = [(float(p[0]), float(p[1])) for p in e.get_points("xy")]
                    if e.closed and pts:
                        pts = pts + [pts[0]]
                    for i in range(len(pts) - 1):
                        add_seg(raw_segs, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], layer)
                elif dt == "POLYLINE":
                    pts = [(float(v.dxf.location.x), float(v.dxf.location.y)) for v in e.vertices]
                    if bool(getattr(e, "is_closed", False)) and pts:
                        pts = pts + [pts[0]]
                    for i in range(len(pts) - 1):
                        add_seg(raw_segs, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], layer)
            except Exception:
                continue

        # Drop drafting wall segs that duplicate FH/structural centerlines.
        raw_segs = drop_draft_segs_covered_by_structural(raw_segs)

        # If one sheet contains several copies of the same plan, retain one spatial
        # wall cluster. Prefer the cluster nearest the primary room-label cluster;
        # without room labels, select the cluster with the greatest total wall
        # length and record that fallback in the report.
        wall_cluster_selection = "largest_wall_cluster"
        all_wall_segs = list(raw_segs)
        if len(raw_segs) > 1:
            parent = list(range(len(raw_segs)))

            def find_root(index):
                while parent[index] != index:
                    parent[index] = parent[parent[index]]
                    index = parent[index]
                return index

            def union(left, right):
                a, b = find_root(left), find_root(right)
                if a != b:
                    parent[b] = a

            def point_segment_distance(px, py, seg):
                dx, dy = seg["x2"] - seg["x1"], seg["y2"] - seg["y1"]
                denom = dx * dx + dy * dy
                if denom <= 1e-9:
                    return math.hypot(px - seg["x1"], py - seg["y1"])
                t = max(0.0, min(1.0, ((px - seg["x1"]) * dx + (py - seg["y1"]) * dy) / denom))
                return math.hypot(px - (seg["x1"] + t * dx), py - (seg["y1"] + t * dy))

            for i, left in enumerate(raw_segs):
                for j in range(i + 1, len(raw_segs)):
                    right = raw_segs[j]
                    gap = min(
                        point_segment_distance(left["x1"], left["y1"], right),
                        point_segment_distance(left["x2"], left["y2"], right),
                        point_segment_distance(right["x1"], right["y1"], left),
                        point_segment_distance(right["x2"], right["y2"], left),
                    )
                    if gap <= 3000.0:
                        union(i, j)
            groups = defaultdict(list)
            for i, seg in enumerate(raw_segs):
                groups[find_root(i)].append(seg)
            clusters = list(groups.values())
            if len(clusters) > 1:
                primary_points = [labeled[i] for i in primary if labeled[i].get("x") is not None]
                if primary_points:
                    px = sum(point["x"] for point in primary_points) / len(primary_points)
                    py = sum(point["y"] for point in primary_points) / len(primary_points)
                    chosen_cluster = min(
                        clusters,
                        key=lambda cluster: (
                            min(point_segment_distance(px, py, seg) for seg in cluster),
                            -sum(_seg_length(seg) for seg in cluster),
                        ),
                    )
                    wall_cluster_selection = "nearest_primary_room_labels"
                else:
                    chosen_cluster = max(
                        clusters,
                        key=lambda cluster: (sum(_seg_length(seg) for seg in cluster), len(cluster)),
                    )
                raw_segs = chosen_cluster
                wall_cluster_selection += f"; selected_of_{len(clusters)}"

        # Use the architectural wall layer extent as the model frame. Sheet borders,
        # title blocks, dimensions, and other drawing views must not move the plan
        # origin or inflate its reported width/depth.
        wall_xs = [seg[key] for seg in raw_segs for key in ("x1", "x2")]
        wall_ys = [seg[key] for seg in raw_segs for key in ("y1", "y2")]
        if wall_xs and wall_ys:
            extent = {
                "min_x": min(wall_xs),
                "min_y": min(wall_ys),
                "max_x": max(wall_xs),
                "max_y": max(wall_ys),
                "width": max(wall_xs) - min(wall_xs),
                "depth": max(wall_ys) - min(wall_ys),
            }
        source_wall_extent = dict(extent) if extent else None

        ox = extent["min_x"] if extent else 0.0
        oy = extent["min_y"] if extent else 0.0
        scale = 1.0

        north_rotation_rad = (
            math.pi / 2.0 - math.atan2(north_vector[1], north_vector[0])
            if north_vector is not None
            else 0.0
        )
        north_cos, north_sin = math.cos(north_rotation_rad), math.sin(north_rotation_rad)

        def rotate_source_point(x, y):
            dx, dy = float(x) - ox, float(y) - oy
            return dx * north_cos - dy * north_sin, dx * north_sin + dy * north_cos

        rotated_wall_points = [
            rotate_source_point(seg[key], seg["y1"] if key == "x1" else seg["y2"])
            for seg in raw_segs
            for key in ("x1", "x2")
        ]
        rotated_min_x = min((point[0] for point in rotated_wall_points), default=0.0)
        rotated_min_y = min((point[1] for point in rotated_wall_points), default=0.0)
        rotated_max_x = max((point[0] for point in rotated_wall_points), default=0.0)
        rotated_max_y = max((point[1] for point in rotated_wall_points), default=0.0)
        extent = {
            "min_x": 0.0,
            "min_y": 0.0,
            "max_x": rotated_max_x - rotated_min_x,
            "max_y": rotated_max_y - rotated_min_y,
            "width": rotated_max_x - rotated_min_x,
            "depth": rotated_max_y - rotated_min_y,
        }

        def to_local(x, y):
            if x is None or y is None:
                return None, None
            rotated_x, rotated_y = rotate_source_point(x, y)
            return round((rotated_x - rotated_min_x) * scale, 1), round((rotated_y - rotated_min_y) * scale, 1)

        def raw_to_mm(value):
            return float(value) * cad_to_mm

        walls = []
        seen = set()
        for seg in raw_segs:
            x1, y1 = to_local(seg["x1"], seg["y1"])
            x2, y2 = to_local(seg["x2"], seg["y2"])
            key = (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2), round(seg["thickness"]))
            if key in seen:
                continue
            seen.add(key)
            walls.append(
                {
                    "wall_id": f"wall_{len(walls) + 1:03d}",
                    "path": [[x1, y1, 0.0], [x2, y2, 0.0]],
                    "thickness": seg["thickness"],
                    "layer": "Walls",
                    "cad_layer": seg["layer"],
                    "confidence": 0.72,
                    "space_refs": ["import_001_space_001"],
                }
            )
            if len(walls) >= 1200:
                break
        swing_arcs = []
        for center, start_point, end_point, raw_radius, sweep in iter_drawn_arcs(ents):
            radius = raw_radius * cad_to_mm
            if not DOOR_SWING_MIN_RADIUS_MM <= radius <= 1300.0 or not 80.0 <= sweep <= 100.0:
                continue
            hinge, *ends = [
                to_local(raw_to_mm(float(p.x)), raw_to_mm(float(p.y)))
                for p in (center, start_point, end_point)
            ]
            if -1000 <= hinge[0] <= extent["width"] + 1000 and -1000 <= hinge[1] <= extent["depth"] + 1000:
                swing_arcs.append(
                    {"hinge": hinge, "ends": ends, "radius": round(radius * scale, 1), "source": "wall_plan"}
                )
        leaf_walls = [wall for wall in walls if wall_face_is_door_leaf(wall, swing_arcs)]
        walls = [wall for wall in walls if wall not in leaf_walls]
        walls, wall_face_pairing = pair_wall_faces(walls)
        wall_face_pairing["dropped_door_leaf_count"] = len(leaf_walls)
        wall_face_pairing["merged_collinear_overlap_count"] = merge_overlapping_collinear_walls(walls)

        width_mm = round((extent["width"] if extent else 6000) * scale, 1)
        depth_mm = round((extent["depth"] if extent else 4000) * scale, 1)
        height_mm = 2500.0
        for t in heights:
            m = SHEET_CEILING_RE.search(t)
            if m:
                height_mm = parse_marked_mm(m.group(1), m.group(2))
                break

        wall_overlay_preview, wall_overlay_png, wall_overlay_error = write_wall_overlay_preview(
            doc,
            raw_segs,
            source_wall_extent,
            cad_to_mm,
        )

        # --- notes / furniture labels / footprints / MEP ---
        design_notes = []
        furniture_labels = []
        for it in text_items:
            t = it["text"]
            if re.search(r"业主自购|不要做|注意|备注|这个地方", t) or (
                t.startswith("预留") and len(t) > 8
            ):
                lx, ly = to_local(it["x"], it["y"])
                design_notes.append(
                    {
                        "text": t,
                        "layer": it["layer"],
                        "x": lx,
                        "y": ly,
                        "raw_x": it["x"],
                        "raw_y": it["y"],
                    }
                )
                # Long owner-purchase lists mention 家具 but are notes, not items.
                if re.search(r"业主自购|不要做|这个地方", t):
                    continue
            if SKIP_TEXT_RE.search(t):
                continue
            if ROOM_RE.match(t) and "净高" in t:
                continue
            is_furn = bool(FURN_LABEL_RE.search(t)) or bool(re.search(r"^家具$", it["layer"] or ""))
            if not is_furn:
                continue
            # Skip dimension-only strings unless they include a fixture word.
            if SIZE_STAR_RE.fullmatch(t.strip()) or re.fullmatch(r"长\d+.*深\d+.*高\d+", t.strip()):
                if not FURN_LABEL_RE.search(t):
                    pass  # still keep — often "水盆外边尺寸500*350"
            size = parse_size_from_text(t)
            name = re.sub(r"\s+", " ", t)
            lx, ly = to_local(it["x"], it["y"])
            furniture_labels.append(
                {
                    "name": name,
                    "raw_text": t,
                    "size": size,
                    "layer": it["layer"],
                    "x": lx,
                    "y": ly,
                    "raw_x": it["x"],
                    "raw_y": it["y"],
                }
            )

        furn_layer_set = {
            n
            for n, _ in layers.most_common()
            if re.search(r"家具|Furn|洁具|布置", n, re.I)
        }
        footprints = []
        for e in ents:
            layer = str(getattr(e.dxf, "layer", "") or "")
            if layer not in furn_layer_set and not re.search(r"家具", layer):
                continue
            dt = e.dxftype()
            try:
                if dt == "LWPOLYLINE":
                    pts = [(float(p[0]), float(p[1])) for p in e.get_points("xy")]
                    if len(pts) < 3:
                        continue
                    minx, maxx = min(p[0] for p in pts), max(p[0] for p in pts)
                    miny, maxy = min(p[1] for p in pts), max(p[1] for p in pts)
                    w, d = (maxx - minx) * cad_to_mm, (maxy - miny) * cad_to_mm
                    if w < 80 or d < 80 or w > 20000 or d > 15000:
                        continue
                    if not bool(e.closed) and len(pts) < 4:
                        continue
                    lx0, ly0 = to_local(raw_to_mm(minx), raw_to_mm(miny))
                    lx1, ly1 = to_local(raw_to_mm(maxx), raw_to_mm(maxy))
                    footprints.append(
                        {
                            "kind": "polyline",
                            "layer": layer,
                            "width_mm": round(abs(lx1 - lx0), 1),
                            "depth_mm": round(abs(ly1 - ly0), 1),
                            "x": round((lx0 + lx1) / 2, 1),
                            "y": round((ly0 + ly1) / 2, 1),
                            "raw_x": raw_to_mm((minx + maxx) / 2),
                            "raw_y": raw_to_mm((miny + maxy) / 2),
                            "closed": bool(e.closed),
                        }
                    )
                elif dt == "CIRCLE":
                    c = e.dxf.center
                    r = raw_to_mm(float(e.dxf.radius))
                    if r < 150 or r > 2000:
                        continue
                    lx, ly = to_local(raw_to_mm(float(c.x)), raw_to_mm(float(c.y)))
                    footprints.append(
                        {
                            "kind": "circle",
                            "layer": layer,
                            "width_mm": round(2 * r * scale, 1),
                            "depth_mm": round(2 * r * scale, 1),
                            "radius_mm": round(r * scale, 1),
                            "x": lx,
                            "y": ly,
                            "raw_x": raw_to_mm(float(c.x)),
                            "raw_y": raw_to_mm(float(c.y)),
                        }
                    )
                elif dt == "INSERT":
                    name = str(e.dxf.name)
                    x, y = raw_to_mm(float(e.dxf.insert.x)), raw_to_mm(float(e.dxf.insert.y))
                    # Drop library junk far from the sheet
                    if source_wall_extent and (
                        x < source_wall_extent["min_x"] - 5000
                        or x > source_wall_extent["max_x"] + 5000
                        or y < source_wall_extent["min_y"] - 5000
                        or y > source_wall_extent["max_y"] + 5000
                    ):
                        continue
                    sx = abs(float(getattr(e.dxf, "xscale", 1) or 1))
                    sy = abs(float(getattr(e.dxf, "yscale", 1) or 1))
                    rot = float(getattr(e.dxf, "rotation", 0) or 0)
                    size = None
                    m = re.search(r"(\d+(?:\.\d+)?)\s*m", name, re.I)
                    if m and re.search(r"bed|床", name, re.I):
                        size = {
                            "width_mm": int(round(float(m.group(1)) * 1000)),
                            "depth_mm": None,
                            "source": "block_name",
                        }
                    lx, ly = to_local(x, y)
                    footprints.append(
                        {
                            "kind": "insert",
                            "layer": layer,
                            "block_name": name,
                            "width_mm": size["width_mm"] if size else None,
                            "depth_mm": size.get("depth_mm") if size else None,
                            "size": size,
                            "x": lx,
                            "y": ly,
                            "raw_x": x,
                            "raw_y": y,
                            "rotation_deg": round(rot, 1),
                            "scale": [round(sx, 3), round(sy, 3)],
                        }
                    )
            except Exception:
                continue

        # Prefer furniture scheme with the most labels (multi-copy sheets).
        label_points = [lb for lb in furniture_labels if lb.get("raw_x") is not None]
        label_groups = cluster_indexes(
            [{"x": lb["raw_x"], "y": lb["raw_y"]} for lb in label_points], 12000
        )
        scheme_summaries = []
        for gi, idxs in enumerate(label_groups):
            scheme_summaries.append(
                {
                    "scheme_id": f"furniture_scheme_{gi + 1}",
                    "label_count": len(idxs),
                    "cx": round(sum(label_points[i]["raw_x"] for i in idxs) / len(idxs), 1),
                    "cy": round(sum(label_points[i]["raw_y"] for i in idxs) / len(idxs), 1),
                }
            )
        chosen_label_idxs = max(label_groups, key=len) if label_groups else []
        chosen_labels = [label_points[i] for i in chosen_label_idxs] if chosen_label_idxs else furniture_labels
        chosen_scheme = None
        if scheme_summaries:
            chosen_scheme = max(scheme_summaries, key=lambda s: s["label_count"])

        # Keep footprints near chosen scheme center (or primary room cluster).
        scheme_cx = chosen_scheme["cx"] if chosen_scheme else None
        scheme_cy = chosen_scheme["cy"] if chosen_scheme else None
        if scheme_cx is None and room_ceilings:
            scheme_cx = sum(r["x"] for r in room_ceilings) / len(room_ceilings)
            scheme_cy = sum(r["y"] for r in room_ceilings) / len(room_ceilings)

        def in_scheme(raw_x, raw_y, max_r=18000.0):
            if scheme_cx is None or raw_x is None:
                return True
            return math.hypot(raw_x - scheme_cx, raw_y - scheme_cy) <= max_r

        scheme_footprints = [fp for fp in footprints if in_scheme(fp.get("raw_x"), fp.get("raw_y"))]
        scheme_labels = [lb for lb in chosen_labels if in_scheme(lb.get("raw_x"), lb.get("raw_y"))]

        # Room names for the furniture scheme copy (may differ from the wall/room primary cluster).
        scheme_room_hits = []
        for h in ceiling_hits:
            if h.get("x") is None or not in_scheme(h.get("x"), h.get("y")):
                continue
            scheme_room_hits.append(h)
        if not scheme_room_hits:
            for h in room_labels:
                if h.get("x") is None or not in_scheme(h.get("x"), h.get("y")):
                    continue
                scheme_room_hits.append(
                    {"base": h["base"], "ceiling_mm": None, "x": h["x"], "y": h["y"]}
                )
        scheme_rooms = []
        by_scheme_base: dict = {}
        for h in scheme_room_hits:
            by_scheme_base.setdefault(h["base"], []).append(h)
        for base, hits in by_scheme_base.items():
            spots = []
            for h in hits:
                placed = False
                for spot in spots:
                    if ((spot["x"] - h["x"]) ** 2 + (spot["y"] - h["y"]) ** 2) ** 0.5 <= 800:
                        spot["count"] += 1
                        placed = True
                        break
                if not placed:
                    spots.append(
                        {
                            "ceiling_mm": h.get("ceiling_mm"),
                            "x": h["x"],
                            "y": h["y"],
                            "count": 1,
                        }
                    )
            spots.sort(key=lambda s: (-s["y"], s["x"]))
            for idx, spot in enumerate(spots, 1):
                name = base if len(spots) == 1 else f"{base}{idx}"
                scheme_rooms.append(
                    {
                        "name": name,
                        "base": base,
                        "ceiling_mm": spot.get("ceiling_mm"),
                        "x": spot["x"],
                        "y": spot["y"],
                    }
                )
        # Furniture-heavy copies often omit room titles; map primary rooms by sheet offset.
        if not scheme_rooms and room_ceilings and scheme_cx is not None:
            primary_cx = sum(r["x"] for r in room_ceilings) / len(room_ceilings)
            primary_cy = sum(r["y"] for r in room_ceilings) / len(room_ceilings)
            dx = scheme_cx - primary_cx
            dy = scheme_cy - primary_cy
            for r in room_ceilings:
                scheme_rooms.append(
                    {
                        "name": r["name"],
                        "base": r.get("base"),
                        "ceiling_mm": r.get("ceiling_mm"),
                        "x": r["x"] + dx,
                        "y": r["y"] + dy,
                        "mapped_from_primary": True,
                    }
                )

        def nearest_scheme_room(x, y, max_dist=8000.0):
            pool = scheme_rooms if scheme_rooms else room_ceilings
            return nearest_named(x, y, pool, max_dist)

        furniture_items = []
        used_fp = set()
        for lb in scheme_labels:
            best_i, best_d = None, None
            for i, fp in enumerate(scheme_footprints):
                if i in used_fp or fp.get("x") is None or lb.get("x") is None:
                    continue
                d = math.hypot(fp["x"] - lb["x"], fp["y"] - lb["y"])
                if best_d is None or d < best_d:
                    best_i, best_d = i, d
            room, dist = nearest_scheme_room(lb.get("raw_x"), lb.get("raw_y"))
            item = {
                "id": f"furn_{len(furniture_items) + 1:03d}",
                "name": lb["name"],
                "nearest_room": room,
                "room_dist_mm": dist,
                "x": lb.get("x"),
                "y": lb.get("y"),
                "layer": lb.get("layer"),
                "label_size": lb.get("size"),
                "source": "label",
            }
            if best_i is not None and best_d is not None and best_d <= 2500:
                fp = scheme_footprints[best_i]
                used_fp.add(best_i)
                item.update(
                    {
                        "x": fp.get("x"),
                        "y": fp.get("y"),
                        "width_mm": (lb.get("size") or {}).get("width_mm") or fp.get("width_mm"),
                        "depth_mm": (lb.get("size") or {}).get("depth_mm") or fp.get("depth_mm"),
                        "height_mm": (lb.get("size") or {}).get("height_mm"),
                        "footprint_kind": fp.get("kind"),
                        "block_name": fp.get("block_name"),
                        "rotation_deg": fp.get("rotation_deg"),
                        "match_dist_mm": round(best_d, 1),
                        "source": "label+footprint",
                    }
                )
            else:
                if lb.get("size"):
                    item["width_mm"] = lb["size"].get("width_mm")
                    item["depth_mm"] = lb["size"].get("depth_mm")
                    item["height_mm"] = lb["size"].get("height_mm")
            furniture_items.append(item)

        for i, fp in enumerate(scheme_footprints):
            if i in used_fp:
                continue
            w, d = fp.get("width_mm") or 0, fp.get("depth_mm") or 0
            if fp.get("kind") == "insert":
                bname = str(fp.get("block_name") or "")
                # Skip anonymous anonymous CAD debris (*Uxx / A$C… without size).
                if not fp.get("size") and (
                    bname.startswith("*U") or bname.startswith("A$") or not re.search(r"[A-Za-z\u4e00-\u9fff]{2,}", bname)
                ):
                    continue
            elif w < 200 or d < 200 or w > 3500 or d > 3500 or (w * d) > 6_000_000:
                continue
            room, dist = nearest_scheme_room(fp.get("raw_x"), fp.get("raw_y"))
            name = fp.get("block_name") or f"未命名家具轮廓 {int(w)}×{int(d)}"
            if fp.get("kind") == "circle":
                name = f"圆形家具 ⌀{int(fp.get('radius_mm') or w)}"
            furniture_items.append(
                {
                    "id": f"furn_{len(furniture_items) + 1:03d}",
                    "name": name,
                    "nearest_room": room,
                    "room_dist_mm": dist,
                    "x": fp.get("x"),
                    "y": fp.get("y"),
                    "width_mm": w or None,
                    "depth_mm": d or None,
                    "footprint_kind": fp.get("kind"),
                    "block_name": fp.get("block_name"),
                    "rotation_deg": fp.get("rotation_deg"),
                    "layer": fp.get("layer"),
                    "source": "footprint_only",
                }
            )

        # The chosen furniture scheme is usually a translated copy of the wall plan;
        # its exact offset places the copy's furniture and door swings on the plan.
        scheme_registration = None
        if chosen_scheme and chosen_scheme.get("cx") is not None:
            plan_seg_ids = {id(seg) for seg in raw_segs}
            plan_ends = {
                (round(seg[kx], 1), round(seg[ky], 1))
                for seg in raw_segs
                for kx, ky in (("x1", "y1"), ("x2", "y2"))
            }
            copy_ends = {
                (round(seg[kx], 1), round(seg[ky], 1))
                for seg in all_wall_segs
                if id(seg) not in plan_seg_ids
                for kx, ky in (("x1", "y1"), ("x2", "y2"))
                if math.hypot(seg[kx] - chosen_scheme["cx"], seg[ky] - chosen_scheme["cy"]) <= 18000.0
            }
            scheme_registration = register_sheet_copy(list(plan_ends), list(copy_ends))

        # Door leaves: dedicated door layers, door blocks, and leaves drawn on the wall layer.
        door_line_entities = []
        for e in ents:
            layer = str(getattr(e.dxf, "layer", "") or "")
            try:
                if e.dxftype() == "LINE" and DOOR_LAYER_RE.search(layer):
                    door_line_entities.append((e, layer))
                elif e.dxftype() == "INSERT":
                    name = str(getattr(e.dxf, "name", "") or "")
                    parts = list(e.virtual_entities())
                    doorish = bool(DOOR_LAYER_RE.search(layer) or DOOR_BLOCK_RE.search(name))
                    if not doorish:
                        doorish = any(
                            part.dxftype() == "ARC"
                            and DOOR_SWING_MIN_RADIUS_MM <= float(part.dxf.radius) * cad_to_mm <= 1300.0
                            for part in parts
                        )
                    if not doorish:
                        continue
                    for part in parts:
                        if part.dxftype() == "LINE":
                            door_line_entities.append((part, layer or str(getattr(part.dxf, "layer", "") or "")))
            except Exception:
                continue

        door_geoms = []
        for e, layer in door_line_entities:
            try:
                s, t = e.dxf.start, e.dxf.end
                lx1, ly1 = to_local(raw_to_mm(float(s.x)), raw_to_mm(float(s.y)))
                lx2, ly2 = to_local(raw_to_mm(float(t.x)), raw_to_mm(float(t.y)))
                length = round(math.hypot(lx2 - lx1, ly2 - ly1), 1)
                if length < 100:
                    continue
                mixed_window_layer = bool(WINDOW_LAYER_RE.search(layer))
                if mixed_window_layer and not line_matches_door_swing(lx1, ly1, lx2, ly2, swing_arcs):
                    continue
                room, _dist = nearest_room(raw_to_mm(float(s.x)), raw_to_mm(float(s.y)))
                door_geoms.append(
                    {
                        "kind": "line",
                        "layer": layer,
                        "path": [[lx1, ly1, 0.0], [lx2, ly2, 0.0]],
                        "length_mm": length,
                        "nearest_room": room,
                    }
                )
            except Exception:
                continue
        for e in ents:
            layer = str(getattr(e.dxf, "layer", "") or "")
            if e.dxftype() != "CIRCLE" or not DOOR_LAYER_RE.search(layer) or WINDOW_LAYER_RE.search(layer):
                continue
            try:
                c = e.dxf.center
                lx, ly = to_local(raw_to_mm(float(c.x)), raw_to_mm(float(c.y)))
                door_geoms.append(
                    {
                        "kind": "circle",
                        "layer": layer,
                        "x": lx,
                        "y": ly,
                        "radius_mm": round(float(e.dxf.radius) * scale, 1),
                    }
                )
            except Exception:
                continue
        door_geoms = keep_closed_door_leaves(door_geoms, swing_arcs, walls)
        door_geoms.extend(door_candidates_from_swings(walls, swing_arcs))
        door_geoms = dedupe_door_geoms(door_geoms)

        # Window symbols: multilines (any layer) or lines on window layers, drawn inside a wall.
        window_geoms = []
        for e in ents:
            layer = str(getattr(e.dxf, "layer", "") or "")
            if layer in wall_layer_set:
                continue
            dt = e.dxftype()
            try:
                if dt == "MLINE":
                    verts = [to_local(raw_to_mm(float(p[0])), raw_to_mm(float(p[1]))) for p in e.get_locations()]
                elif dt == "LINE" and re.search(r"窗|WINDOW|WIN\b", layer, re.I):
                    s, t = e.dxf.start, e.dxf.end
                    verts = [
                        to_local(raw_to_mm(float(s.x)), raw_to_mm(float(s.y))),
                        to_local(raw_to_mm(float(t.x)), raw_to_mm(float(t.y))),
                    ]
                else:
                    continue
            except Exception:
                continue
            if len(verts) < 2:
                continue
            if not all(-1000 <= x <= extent["width"] + 1000 and -1000 <= y <= extent["depth"] + 1000 for x, y in verts):
                continue
            window_geoms.append(
                {
                    "kind": dt.lower(),
                    "layer": layer,
                    "path": [[verts[0][0], verts[0][1], 0.0], [verts[-1][0], verts[-1][1], 0.0]],
                    "outline": [[x, y] for x, y in verts],
                    "vertex_count": len(verts),
                }
            )
        # Height marks: match from the point their leader indicates, else from the label itself.
        for mark in win_openings + door_marks + beam_marks:
            mark["x_local"], mark["y_local"] = to_local(mark.get("x"), mark.get("y"))
            mark["label_points_local"] = [
                list(to_local(x, y)) for x, y in (mark.get("label_points") or [[mark.get("x"), mark.get("y")]])
                if x is not None and y is not None
            ]
        leaders = []
        for e in ents:
            if e.dxftype() != "LEADER":
                continue
            try:
                verts = [to_local(raw_to_mm(float(v[0])), raw_to_mm(float(v[1]))) for v in e.vertices]
            except Exception:
                continue
            if len(verts) >= 2 and all(
                -1500 <= x <= extent["width"] + 1500 and -1500 <= y <= extent["depth"] + 1500 for x, y in verts
            ):
                leaders.append(verts)
        anchor_marks_to_leaders(win_openings + door_marks + beam_marks, leaders)

        # Furniture-scheme copies can carry the drawn swing when the wall plan only
        # has the closed leaf. Wall-plan swings were already collected before pairing.
        if scheme_registration is not None:
            for center, start_point, end_point, raw_radius, sweep in iter_drawn_arcs(ents):
                radius = raw_radius * cad_to_mm
                if not DOOR_SWING_MIN_RADIUS_MM <= radius <= 1300.0 or not 80.0 <= sweep <= 100.0:
                    continue
                hinge, *ends = [
                    to_local(
                        raw_to_mm(float(p.x)) - scheme_registration[0],
                        raw_to_mm(float(p.y)) - scheme_registration[1],
                    )
                    for p in (center, start_point, end_point)
                ]
                if -1000 <= hinge[0] <= extent["width"] + 1000 and -1000 <= hinge[1] <= extent["depth"] + 1000:
                    swing_arcs.append(
                        {
                            "hinge": hinge,
                            "ends": ends,
                            "radius": round(radius * scale, 1),
                            "source": "furniture_scheme_copy",
                        }
                    )

        # Beams: paired edge lines on beam layers; a beam over a wall gap is a passage with a lintel.
        beam_lines = []
        for e in ents:
            layer = str(getattr(e.dxf, "layer", "") or "")
            if layer in wall_layer_set or not re.search(r"梁|BEAM", layer, re.I):
                continue
            try:
                if e.dxftype() == "LINE":
                    pts = [(e.dxf.start.x, e.dxf.start.y), (e.dxf.end.x, e.dxf.end.y)]
                    pairs = [(pts[0], pts[1])]
                elif e.dxftype() == "LWPOLYLINE":
                    pts = [(p[0], p[1]) for p in e.get_points()]
                    if e.closed and len(pts) > 2:
                        pts.append(pts[0])
                    pairs = list(zip(pts, pts[1:]))
                else:
                    continue
            except Exception:
                continue
            for p, q in pairs:
                a = to_local(raw_to_mm(float(p[0])), raw_to_mm(float(p[1])))
                b = to_local(raw_to_mm(float(q[0])), raw_to_mm(float(q[1])))
                if all(-1000 <= x <= extent["width"] + 1000 and -1000 <= y <= extent["depth"] + 1000 for x, y in (a, b)):
                    beam_lines.append((a, b))
        beams = pair_beam_lines(beam_lines)

        wall_face_pairing["merged_collinear_overlap_count"] = int(
            wall_face_pairing.get("merged_collinear_overlap_count") or 0
        ) + merge_overlapping_collinear_walls(walls)
        wall_face_pairing["bridged_door_gap_count"] = bridge_door_gaps(
            walls,
            door_geoms
            + window_geoms
            + [{"path": beam["path"], "max_gap": PASSAGE_GAP_MAX_MM, "full_gap": True} for beam in beams],
        )
        window_openings = host_window_spans(walls, window_geoms, win_openings)
        hosted_openings = host_openings_from_candidates(
            walls, door_geoms, [] if window_openings else win_openings
        )
        hosted_openings = [o for o in hosted_openings if o["type"] == "door"] + (
            window_openings or [o for o in hosted_openings if o["type"] == "window"]
        )
        assign_door_heights(hosted_openings, door_marks)
        hosted_openings += host_beam_passages(walls, beams, beam_marks, hosted_openings)
        wall_face_pairing["beam_count"] = len(beams)
        wall_face_pairing["door_swing_arc_count"] = len(swing_arcs)
        wall_face_pairing["drawn_door_swing_count"] = assign_door_swings(walls, hosted_openings, swing_arcs)

        # MEP inventory (electrical / plumbing / hvac) — ready for water/electric drawings
        mep_items = []
        mep_text_re = re.compile(
            r"^(?:开关|插座|灯位|灯具|配电箱|强电|弱电|地漏|给水点|排水点|冷水|热水|空调内机|空调外机|烟机|新风|面板)"
        )
        for it in text_items:
            if re.search(r"业主自购|家具、家电、软装", it["text"]):
                continue
            domain = None
            if layer_domains["electrical"] and any(
                it["layer"] == d["name"] for d in layer_domains["electrical"]
            ):
                domain = "electrical"
            elif layer_domains["plumbing"] and any(
                it["layer"] == d["name"] for d in layer_domains["plumbing"]
            ):
                domain = "plumbing"
            elif layer_domains["hvac"] and any(it["layer"] == d["name"] for d in layer_domains["hvac"]):
                domain = "hvac"
            elif mep_text_re.search(it["text"]):
                domain = "mep_text"
            if not domain:
                continue
            lx, ly = to_local(it["x"], it["y"])
            room, dist = nearest_scheme_room(it["x"], it["y"])
            mep_items.append(
                {
                    "id": f"mep_{len(mep_items) + 1:03d}",
                    "domain": domain,
                    "name": it["text"],
                    "layer": it["layer"],
                    "x": lx,
                    "y": ly,
                    "nearest_room": room,
                    "room_dist_mm": dist,
                }
            )

        for e in ents:
            layer = str(getattr(e.dxf, "layer", "") or "")
            domain = None
            if any(layer == d["name"] for d in layer_domains["electrical"]):
                domain = "electrical"
            elif any(layer == d["name"] for d in layer_domains["plumbing"]):
                domain = "plumbing"
            elif any(layer == d["name"] for d in layer_domains["hvac"]):
                domain = "hvac"
            if not domain or e.dxftype() != "INSERT":
                continue
            try:
                x, y = raw_to_mm(float(e.dxf.insert.x)), raw_to_mm(float(e.dxf.insert.y))
                lx, ly = to_local(x, y)
                room, dist = nearest_room(x, y)
                mep_items.append(
                    {
                        "id": f"mep_{len(mep_items) + 1:03d}",
                        "domain": domain,
                        "name": str(e.dxf.name),
                        "layer": layer,
                        "x": lx,
                        "y": ly,
                        "nearest_room": room,
                        "room_dist_mm": dist,
                        "kind": "insert",
                    }
                )
            except Exception:
                continue

        has_mep_layers = bool(
            layer_domains["electrical"] or layer_domains["plumbing"] or layer_domains["hvac"]
        )
        mep_present = {
            "electrical_layers": [d["name"] for d in layer_domains["electrical"]],
            "plumbing_layers": [d["name"] for d in layer_domains["plumbing"]],
            "hvac_layers": [d["name"] for d in layer_domains["hvac"]],
            "item_count": len(mep_items),
            "note": (
                "已从水电/暖通图层与相关文字抽取点位。"
                if mep_items or has_mep_layers
                else "本图未发现独立水电/暖通图层；若另有水电图纸请放入工作区后重新解析。"
            ),
        }

        for v in room_ceilings:
            lx, ly = to_local(v.get("x"), v.get("y"))
            v["x_local"] = lx
            v["y_local"] = ly

        # Furniture copies often sit beside the wall plan. Register that copy
        # onto the wall frame so design_model and the preview can place it.
        furniture_alignment = {"status": "empty", "method": "none", "dx": 0.0, "dy": 0.0}
        furn_points = [
            (float(item["x"]), float(item["y"]))
            for item in furniture_items
            if item.get("x") is not None and item.get("y") is not None
        ]
        if furn_points and extent:
            plan_w = float(extent.get("width") or 0)
            plan_d = float(extent.get("depth") or 0)
            inside = sum(
                1
                for x, y in furn_points
                if -800 <= x <= plan_w + 800 and -800 <= y <= plan_d + 800
            )
            if inside < max(1, math.ceil(len(furn_points) * 0.6)):
                room_pts = [
                    (float(room["x_local"]), float(room["y_local"]))
                    for room in room_ceilings
                    if room.get("x_local") is not None and room.get("y_local") is not None
                ]
                fcx = sum(p[0] for p in furn_points) / len(furn_points)
                fcy = sum(p[1] for p in furn_points) / len(furn_points)
                registration = scheme_registration
                if registration is not None:
                    # Furniture sits at copy = plan + offset; rotate the offset into the local frame.
                    rdx, rdy, votes = registration
                    dx = -(rdx * north_cos - rdy * north_sin) * scale
                    dy = -(rdx * north_sin + rdy * north_cos) * scale
                    method = f"wall_endpoint_registration ({votes} votes)"
                elif room_pts:
                    rcx = sum(p[0] for p in room_pts) / len(room_pts)
                    rcy = sum(p[1] for p in room_pts) / len(room_pts)
                    dx, dy = rcx - fcx, rcy - fcy
                    method = "room_centroid"
                else:
                    dx = (plan_w / 2.0) - fcx
                    dy = (plan_d / 2.0) - fcy
                    method = "wall_bbox_center"
                shifted_inside = sum(
                    1
                    for x, y in furn_points
                    if -800 <= x + dx <= plan_w + 800 and -800 <= y + dy <= plan_d + 800
                )
                furniture_alignment = {
                    "status": "aligned" if shifted_inside >= max(1, math.ceil(len(furn_points) * 0.6)) else "needs_alignment",
                    "method": method,
                    "dx": round(dx, 1),
                    "dy": round(dy, 1),
                    "inside_count": shifted_inside,
                    "item_count": len(furn_points),
                    "scheme_id": (chosen_scheme or {}).get("scheme_id"),
                }
                if furniture_alignment["status"] == "aligned":
                    for item in furniture_items:
                        if item.get("x") is None or item.get("y") is None:
                            continue
                        item["sheet_x"] = item["x"]
                        item["sheet_y"] = item["y"]
                        item["x"] = round(float(item["x"]) + dx, 1)
                        item["y"] = round(float(item["y"]) + dy, 1)
                        item["x_local"] = item["x"]
                        item["y_local"] = item["y"]
            else:
                furniture_alignment = {
                    "status": "aligned",
                    "method": "already_on_wall_plan",
                    "dx": 0.0,
                    "dy": 0.0,
                    "inside_count": inside,
                    "item_count": len(furn_points),
                    "scheme_id": (chosen_scheme or {}).get("scheme_id"),
                }
                for item in furniture_items:
                    if item.get("x") is not None and item.get("y") is not None:
                        item["x_local"] = item["x"]
                        item["y_local"] = item["y"]

        finalize_entity_names(walls, hosted_openings)
        wall_names = {wall["wall_id"]: wall["name"] for wall in walls}
        ambiguous_openings = [item for item in hosted_openings if item.get("needs_confirmation")]
        interpretation = {
            "version": "1.1",
            "import_id": "import_001",
            "strategy": "vector_full_inventory",
            "parse_level": "vector_geometry",
            "modeling_allowed": bool(walls) and len(walls) >= 4,
            "revision": 1,
            "locked": False,
            "source": {
                "source_type": "dwg" if src.suffix.lower() == ".dwg" else "dxf",
                "provenance": {
                    "origin": "cad_extracted",
                    "stage": "toolman_vector_parse",
                    "rich_geometry_available": bool(walls),
                },
            },
            "scale": {
                "units": "mm",
                "source": "cad_extents",
                "confidence": 0.7 if walls else 0.35,
                "width": width_mm,
                "depth": depth_mm,
                "source_insunits": insunits,
                "source_to_mm_factor": cad_to_mm,
                "unit_assumption": "unitless_small_drawing_assumed_meters" if insunits == 0 and cad_to_mm == 1000.0 else ("unitless_assumed_mm" if insunits == 0 else "dxf_insunits"),
                "coordinate_system": (
                    "x east, y north, origin at transformed source south-west"
                    if north_vector is not None
                    else "CAD XY preserved; +Y north assumed but not verified"
                ),
                "north_arrow_status": north_status,
                "north_arrow_confidence": north_confidence,
                "source_north_vector": north_vector,
                "source_north_angle_deg": (
                    round(math.degrees(math.atan2(north_vector[1], north_vector[0])), 3)
                    if north_vector is not None
                    else None
                ),
                "coordinate_transform": (
                    {
                        "type": "rotate_source_north_to_model_positive_y",
                        "rotation_degrees": round(math.degrees(north_rotation_rad), 3),
                    }
                    if north_vector is not None
                    else None
                ),
            },
            "assumptions": [
                "Wall paths from CAD wall layers via ezdxf.",
                "Furniture from labels + furniture-layer footprints/blocks; multi-copy sheets keep densest label scheme.",
                "Door/window hosts use wall projection, opening direction, and width fit; ambiguous hosts stay needs_confirmation.",
                "MEP extracted when layers/texts exist; otherwise reported as absent.",
                (
                    "North arrow detected; all extracted plan coordinates were rotated so model +Y is north."
                    if north_vector is not None
                    else "North arrow was not reliably detected; CAD +Y is assumed to be north and must be reviewed."
                ),
                "Not a survey-grade BIM reconstruction.",
            ],
            "space_candidates": [
                {
                    "id": "import_001_space_candidate",
                    "space_id": "import_001_space_001",
                    "type": "other",
                    "confidence": 0.65 if walls else 0.3,
                    "footprint": [
                        [0.0, 0.0, 0.0],
                        [width_mm, 0.0, 0.0],
                        [width_mm, depth_mm, 0.0],
                        [0.0, depth_mm, 0.0],
                    ],
                    "source": {
                        "kind": "import_floorplan",
                        "import_id": "import_001",
                        "assumptions": ["Footprint from CAD extents of wall layers."],
                    },
                }
            ],
            "rooms": room_ceilings,
            "walls": walls,
            "wall_face_pairing": wall_face_pairing,
            "openings": hosted_openings,
            "door_height_marks": door_marks[:40],
            "window_opening_marks": win_openings[:40],
            "beam_height_marks": beam_marks[:40],
            "door_geometry": door_geoms[:80],
            "window_geometry": window_geoms[:40],
            "furniture": furniture_items[:200],
            "furniture_schemes": scheme_summaries,
            "selected_furniture_scheme": chosen_scheme,
            "furniture_alignment": furniture_alignment,
            "design_notes": design_notes[:40],
            "mep": {"summary": mep_present, "items": mep_items[:200]},
            "layer_domains": layer_domains,
            "modeling_coverage": {
                "walls": "segment_paths",
                "rooms": "name_and_ceiling_points",
                "furniture": "labels_and_footprints",
                "door_geometry": "layer_lines",
                "hosted_openings": bool(hosted_openings),
                "hosted_opening_count": len(hosted_openings),
                "ambiguous_opening_count": len(ambiguous_openings),
                "room_polygons": False,
                "mep": bool(mep_items)
                or bool(layer_domains["electrical"] or layer_domains["plumbing"] or layer_domains["hvac"]),
                "complete_interior_model": False,
                "note": "报告尽量一次抽全墙/房间/家具/宿主洞口/水电图层；家具组件替换仍需后续步骤。",
            },
        }

        interp_path = Path("scripts/su_phases/source_interpretation.json")
        interp_path.parent.mkdir(parents=True, exist_ok=True)
        written_interp = write_interpretation_preserving_lock(interp_path, interpretation)

        payload = {
            "source_kind": "vector",
            "parse_level": "vector_geometry",
            "modeling_allowed": interpretation["modeling_allowed"],
            "needs_vision": False,
            "ambiguous_opening_count": len(ambiguous_openings),
            "source_file": rel(src),
            "dxf_file": str(dxf_path),
            "cad_insunits": insunits,
            "cad_to_mm_factor": cad_to_mm,
            "entity_count": len(ents),
            "layer_count": len(layers),
            "layers": [{"name": k, "count": v} for k, v in layers.most_common(40)],
            "layer_domains": layer_domains,
            "wall_layers": wall_layers[:20],
            "plan_version_layers": plan_layers[:20],
            "extent": extent,
            "wall_cluster_selection": wall_cluster_selection,
            "north_arrow": {
                "status": north_status,
                "confidence": north_confidence,
                "source_north_vector": north_vector,
                "rotation_degrees": round(math.degrees(north_rotation_rad), 3),
                "label_count": len(north_labels),
                "matched_arrow_count": len(north_candidates),
            },
            "wall_segment_count": len(walls),
            "wall_overlay_preview": wall_overlay_preview,
            "wall_overlay_png": wall_overlay_png,
            "wall_overlay_preview_error": wall_overlay_error,
            "source_interpretation_path": str(written_interp),
            "source_interpretation_locked": written_interp != interp_path,
            "room_texts": rooms[:40],
            "room_ceilings": room_ceilings,
            "height_texts": heights[:40],
            "area_texts": areas[:20],
            "door_heights": door_marks[:40],
            "beam_heights": beam_marks[:40],
            "window_openings": win_openings[:40],
            "window_marks_raw_count": len(win_marks),
            "door_geometry": door_geoms[:80],
            "furniture_items": furniture_items[:200],
            "furniture_item_count": len(furniture_items),
            "furniture_schemes": scheme_summaries,
            "selected_furniture_scheme": chosen_scheme,
            "design_notes": design_notes[:40],
            "mep_summary": mep_present,
            "mep_items": mep_items[:200],
            "mep_item_count": len(mep_items),
            "sample_texts": texts[:80],
            "checklist": CHECKLIST,
            "quality_notes": [n for n in [multi_copy_note] if n],
            "modeling_coverage": interpretation["modeling_coverage"],
            "note": "矢量识别含墙段、房间、家具、门几何与水电图层盘点；落模墙体用 source_interpretation，禁止 coarse 6×4 壳。",
        }

        lines = [
            "# 平面图识别报告（矢量）",
            "",
            f"- 源类型：DWG/DXF",
            f"- 源文件：`{payload['source_file']}`",
            f"- 图元数：{len(ents)} · 图层数：{len(layers)}",
            f"- 墙段数：{len(walls)}（已写入 source_interpretation.json）",
            (
                f"- 墙厚：双线墙 {wall_face_pairing['paired_wall_count']} 段，按两条墙线间距取厚度（"
                + "、".join(
                    f"{item['thickness']:g}mm×{item['count']}"
                    for item in wall_face_pairing["thickness_mm"]
                )
                + f"）；单线墙 {wall_face_pairing['single_line_wall_count']} 段按默认厚度；"
                f"墙端封口线 {wall_face_pairing['dropped_cap_count']} 条已并入墙体；"
                f"门洞两侧墙段连通 {wall_face_pairing.get('bridged_door_gap_count', 0)} 处（门上保留过梁）"
            ),
            (
                f"- 墙体识别叠加图：PNG `{wall_overlay_png}`（红色为识别并将用于落模的墙段，底图为原始 CAD 图元）"
                if wall_overlay_png
                else f"- 墙体识别叠加图：生成失败（{wall_overlay_error or '未知原因'}）"
            ),
            f"- 墙体方案选择：`{wall_cluster_selection}`",
            f"- 指北针：`{north_status}`，源北向={north_vector}，旋转={math.degrees(north_rotation_rad):.3f}°",
            f"- 宿主洞口：{len(hosted_openings)}（投影+方向匹配；歧义 {len(ambiguous_openings)} 条待确认）",
            f"- 家具条目：{len(furniture_items)} · 水电点位：{len(mep_items)}",
            "- 覆盖：墙段 / 房间净高 / 家具 / 宿主洞口 / 门图层几何 / 水电图层盘点",
        ]
        if extent:
            w, d = width_mm, depth_mm
            if w > 1000 and d > 1000:
                lines.append(f"- 外接范围约：{w / 1000:.1f}m × {d / 1000:.1f}m（mm）")
            else:
                lines.append(f"- 外接范围：{w:.1f} × {d:.1f}")
        if multi_copy_note:
            lines += ["", f"> 注意：{multi_copy_note}"]
        if chosen_scheme:
            lines.append(
                f"- 选用家具方案：`{chosen_scheme['scheme_id']}`（标注 {chosen_scheme['label_count']} 条）"
            )
        if plan_layers:
            lines += ["", "## 平面版本图层", ""] + [f"- {n}" for n in plan_layers[:12]]
        if wall_layers:
            lines += ["", "## 墙体相关图层", ""] + [f"- {n}" for n in wall_layers[:12]]

        lines += ["", "## 图层域盘点（含水电预留）", ""]
        for domain in (
            "walls",
            "furniture",
            "doors",
            "windows",
            "electrical",
            "plumbing",
            "hvac",
            "annotation",
            "other",
        ):
            entries = layer_domains.get(domain) or []
            if not entries:
                lines.append(f"- **{domain}**：（无）")
            else:
                names = ", ".join(f"{e['name']}×{e['count']}" for e in entries[:8])
                lines.append(f"- **{domain}**：{names}")

        lines += ["", "## 面积", ""]
        for t in areas[:12]:
            lines.append(f"- {t}")
        if not areas:
            lines.append("- （未读到面积文字）")

        lines += ["", "## 房间净高（同一版图内按位置区分同名房间）", ""]
        for v in sorted(room_ceilings, key=lambda z: z["name"]):
            if v.get("ceiling_mm"):
                lines.append(f"- {v['name']}：室内净高 {v['ceiling_mm']}mm")
            else:
                lines.append(f"- {v['name']}")
        if not room_ceilings:
            lines.append("- （未读到房间净高）")

        lines += ["", "## 门洞 / 梁下", ""]
        seen_dh = set()
        for d in door_marks:
            key = (d.get("nearest_room"), d["mm"])
            if key in seen_dh:
                continue
            seen_dh.add(key)
            where = d["nearest_room"] or "房间未判定"
            lines.append(f"- 门洞高 {d['mm']}mm · 最近房间：{where}")
        seen_bh = set()
        for b in beam_marks:
            key = (b.get("nearest_room"), b["mm"])
            if key in seen_bh:
                continue
            seen_bh.add(key)
            where = b["nearest_room"] or "房间未判定"
            lines.append(f"- 梁下 {b['mm']}mm · 最近房间：{where}")
        if not door_marks and not beam_marks:
            lines.append("- （未读到门洞/梁下）")
        if door_geoms:
            lines.append(f"- 门图层几何段：{len(door_geoms)}（已写入 JSON，供洞口定位参考）")
        height_basis = {
            "door_height_marks": "按就近门洞高标注",
            "uniform_door_height_marks": "图中门洞高标注统一",
            "beam_height_marks": "按梁下标注",
        }
        for o in hosted_openings:
            if o["type"] == "opening":
                basis = height_basis.get(o.get("height_source"), "无标注，按默认值待确认")
                lines.append(
                    f"- {o['name']} · {wall_names.get(o['host_wall'], o['host_wall'])} · 宽 {o['width']:.0f}mm · "
                    f"梁下 {o['height']:.0f}mm（{basis}）· 梁宽 {o.get('beam_width') or 0:.0f}mm，洞口上方墙体即为梁"
                )
                continue
            if o["type"] != "door":
                continue
            lines.append(
                f"- 门洞高 {o['name']} · {o['height']:.0f}mm（{height_basis.get(o.get('height_source'), '无标注，按默认值')}）"
            )
            if o.get("swing_source"):
                hinge = "起点" if o["swing_direction"] == "left" else "终点"
                side = "墙路径左侧" if o["open_side"] == "normal" else "墙路径右侧"
                where = "墙体平面" if o["swing_source"] == "wall_plan" else "家具方案副本"
                lines.append(
                    f"- 开门 {o['name']} · {wall_names.get(o['host_wall'], o['host_wall'])} · 铰链在洞口{hinge} · 门扇开向{side}（读自{where}的开启弧线）"
                )
                if o.get("double_leaf"):
                    lines.append(f"  - 图上为双扇门（每扇约 {o['drawn_leaf_mm']:.0f}mm），暂按单扇整宽建模")
                elif o.get("drawn_leaf_mm"):
                    lines.append(f"  - 图上门扇约 {o['drawn_leaf_mm']:.0f}mm，窄于洞口，按单扇整宽建模")
            else:
                lines.append(f"- 开门 {o['name']} · {wall_names.get(o['host_wall'], o['host_wall'])} · 图上无开启弧线（可能是推拉门），按默认方向待确认")

        lines += ["", "## 窗洞（上/中/下成组，归属为最近房间名）", ""]
        if win_openings:
            for i, w in enumerate(win_openings, 1):
                where = w.get("nearest_room") or "房间未判定"
                parts = []
                if w.get("sill_mm") is not None:
                    parts.append(f"窗下{w['sill_mm']}mm")
                if w.get("center_mm") is not None:
                    parts.append(f"窗中{w['center_mm']}mm")
                if w.get("head_mm") is not None:
                    parts.append(f"窗上{w['head_mm']}mm")
                lines.append(f"- 窗{i} · 最近房间：{where} · " + " / ".join(parts))
        else:
            lines.append("- （未读到窗上/窗中/窗下成组标注）")
        for o in hosted_openings:
            if o["type"] != "window":
                continue
            basis = "按窗标注" if o.get("height_source") == "window_marks" else "无标注，按默认值待确认"
            bay = " · 外凸飘窗" if o.get("bay_window") else ""
            lines.append(
                f"- 已开窗 {o['name']} · {wall_names.get(o['host_wall'], o['host_wall'])} · 宽 {o['width']:.0f}mm · "
                f"窗台 {o['sill_height']:.0f}mm · 窗高 {o['height']:.0f}mm（{basis}）{bay}"
            )
        lines.append(
            "- 说明：CAD 标注通常不写「主卧南窗」之类名称，只能按文字插入点靠近的房间名挂靠；请人工核对。"
        )

        lines += ["", "## 家具 / 设备（名称 · 尺寸 · 位置）", ""]
        if furniture_items:
            for it in furniture_items[:60]:
                size_bits = []
                if it.get("width_mm"):
                    size_bits.append(f"宽{it['width_mm']}")
                if it.get("depth_mm"):
                    size_bits.append(f"深{it['depth_mm']}")
                if it.get("height_mm"):
                    size_bits.append(f"高{it['height_mm']}")
                size_s = "×".join(size_bits) if size_bits else "尺寸未标注"
                pos = (
                    f"({it['x']:.0f}, {it['y']:.0f})"
                    if it.get("x") is not None and it.get("y") is not None
                    else "位置未知"
                )
                where = it.get("nearest_room") or "房间未判定"
                lines.append(f"- {it['name']} · {size_s} · 位{pos} · 近{where}")
            if len(furniture_items) > 60:
                lines.append(f"- … 另有 {len(furniture_items) - 60} 条，见 floorplan_parse.json")
        else:
            lines.append("- （未识别到家具标注或轮廓；请检查是否有家具图层/文字）")

        if design_notes:
            lines += ["", "## 设计备注", ""]
            for n in design_notes[:20]:
                lines.append(f"- {n['text']}")

        lines += ["", "## 水电 / 暖通", ""]
        lines.append(f"- {mep_present['note']}")
        if mep_present["electrical_layers"]:
            lines.append("- 强电/电气图层：" + ", ".join(mep_present["electrical_layers"]))
        if mep_present["plumbing_layers"]:
            lines.append("- 给排水图层：" + ", ".join(mep_present["plumbing_layers"]))
        if mep_present["hvac_layers"]:
            lines.append("- 暖通图层：" + ", ".join(mep_present["hvac_layers"]))
        if mep_items:
            for it in mep_items[:40]:
                pos = (
                    f"({it['x']:.0f}, {it['y']:.0f})"
                    if it.get("x") is not None and it.get("y") is not None
                    else "位置未知"
                )
                lines.append(
                    f"- [{it.get('domain')}] {it.get('name')} · 位{pos} · 近{it.get('nearest_room') or '房间未判定'}"
                )

        lines += ["", "## 建模覆盖（诚实边界）", ""]
        lines += [
            "- 已尽量一次抽取：墙段、房间、家具名称/尺寸/位置、门图层几何、水电图层与点位",
            "- 仍需后续或人工：房间闭合多边形、门窗在墙上的精确宿主与洞口宽、家具换真模型、水电图专图深化",
            "- 落模墙体以 source_interpretation 为准，并写回 design_model.json",
        ]
        lines += ["", "## 建模前置清单", ""] + [f"- [ ] {c}" for c in CHECKLIST]
        lines += [
            "",
            "## 说明",
            "",
            "本报告由 Toolman 矢量解析生成，目标是一次抽全建模所需清单。",
            "确认后按 source_interpretation 落墙；家具/水电可按本报告条目继续放置或专图再解析。",
        ]
        write_report(payload, lines)
        if wall_overlay_png:
            print(f"墙体识别叠加图 PNG：{wall_overlay_png}")
        print(f"已写入 {interp_path} walls={len(walls)} furniture={len(furniture_items)} mep={len(mep_items)}")
        raise SystemExit(0)

    if not rasters:
        print("ERROR: 工作区未找到 DWG/DXF/图片/PDF 图纸")
        raise SystemExit(2)

    # Raster / hand-drawn / scanned path
    img_meta = []
    ocr_texts = []
    tesseract = shutil.which("tesseract")
    for img in rasters[:8]:
        item = {"path": rel(img), "bytes": img.stat().st_size}
        try:
            from PIL import Image

            with Image.open(img) as im:
                item["width"], item["height"] = im.size
        except Exception:
            pass
        if tesseract:
            try:
                txt = subprocess.check_output(
                    [tesseract, str(img), "stdout", "-l", "chi_sim+eng"],
                    stderr=subprocess.DEVNULL,
                    text=True,
                    timeout=60,
                )
                item["ocr_chars"] = len(txt or "")
                ocr_texts.append(txt or "")
            except Exception:
                item["ocr_chars"] = 0
        img_meta.append(item)

    joined = "\n".join(ocr_texts)
    areas = sorted({m.group(0) for m in re.finditer(r".{0,8}(?:面积|㎡|m2).{0,12}", joined)})
    rooms = sorted(
        {
            m.group(0)
            for m in re.finditer(
                r"(主卧|次卧\d*|次卧|餐厅|厨房|卫生间|客厅|阳台|玄关|书房)", joined
            )
        }
    )
    heights = sorted({m.group(0) for m in re.finditer(r".{0,6}净高\s*\d+(?:\.\d+)?\s*(?:mm|m|米)?.{0,6}", joined, re.I)})
    furniture_ocr = sorted(
        {
            m.group(0).strip()
            for m in re.finditer(
                r".{0,4}(?:床|沙发|柜|桌|冰箱|洗衣机|水盆|消毒柜|马桶|淋浴).{0,12}", joined
            )
        }
    )
    mep_ocr = sorted(
        {
            m.group(0).strip()
            for m in re.finditer(r".{0,4}(?:开关|插座|灯|地漏|给水|排水|空调).{0,12}", joined)
        }
    )

    interp_path = Path("scripts/su_phases/source_interpretation.json")
    retained_vector = existing_vector_interpretation(interp_path)
    if not retained_vector:
        raster_si = {
            "version": "1.1",
            "import_id": "import_001",
            "strategy": "raster_inventory_only",
            "parse_level": "ocr_inventory",
            "modeling_allowed": False,
            "needs_vision": True,
            "revision": 1,
            "locked": False,
            "source": {
                "source_type": "raster",
                "provenance": {
                    "origin": "ocr_extracted",
                    "stage": "toolman_raster_inventory",
                    "rich_geometry_available": False,
                },
            },
            "walls": [],
            "openings": [],
            "rooms": [],
            "furniture": [],
            "modeling_coverage": {
                "walls": "none",
                "rooms": "ocr_text_only",
                "furniture": "ocr_text_only",
                "hosted_openings": False,
                "room_polygons": False,
                "complete_interior_model": False,
                "note": "OCR 文字不等于墙段几何；必须视觉读图补全后才能落模。",
            },
        }
        interp_path.parent.mkdir(parents=True, exist_ok=True)
        write_interpretation_preserving_lock(interp_path, raster_si)

    payload = {
        "source_kind": "raster",
        "parse_level": "ocr_inventory",
        "geometry_equivalent_to_vector": False,
        "modeling_allowed": False,
        "needs_vision": True,
        "retained_vector_interpretation": retained_vector,
        "images": img_meta,
        "area_texts": areas[:20],
        "room_texts": rooms[:40],
        "height_texts": heights[:40],
        "furniture_ocr": furniture_ocr[:40],
        "mep_ocr": mep_ocr[:40],
        "checklist": CHECKLIST,
        "note": "光栅/手绘源：已盘点图片并尝试 OCR（含家具/水电关键词）；OCR 文字没有坐标，不等于矢量解析。完整空间关系需结合视觉读图确认。禁止用 coarse 壳冒充识别。",
    }
    lines = [
        "# 平面图识别报告（图片/手绘/扫描）",
        "",
        f"- 源类型：raster/hand_drawn",
        f"- 解析级别：ocr_inventory（不是矢量几何）",
        f"- modeling_allowed：false；必须视觉读图补全",
        f"- 候选图数量：{len(img_meta)}",
        f"- OCR：{'已启用 tesseract' if tesseract else '未安装 tesseract，仅完成盘点'}",
        (
            "- 已保留既有矢量 source_interpretation.json，本次 OCR 未覆盖墙段。"
            if retained_vector
            else "- 未生成墙段几何；source_interpretation 仅标记 raster_inventory_only。"
        ),
    ]
    lines += ["", "## 候选图纸", ""]
    for it in img_meta:
        geo = f"{it.get('width', '?')}×{it.get('height', '?')}" if "width" in it else "尺寸未知"
        lines.append(f"- `{it['path']}`（{geo}，{it['bytes']} bytes）")
    if areas or rooms or heights or furniture_ocr or mep_ocr:
        lines += ["", "## OCR 抽到的面积/房间/高度/家具/水电", ""]
        for t in areas[:12] + rooms[:20] + heights[:20] + furniture_ocr[:20] + mep_ocr[:20]:
            lines.append(f"- {t}")
    elif joined:
        lines += ["", "## OCR 片段", "", joined[:800]]
    else:
        lines += ["", "## OCR", "", "未抽到可用文字；请由模型视觉读图补全清单。"]
    lines += ["", "## 建模前置清单（必须补全后才能落模）", ""] + [
        f"- [ ] {c}" for c in CHECKLIST
    ]
    lines += [
        "",
        "## 说明",
        "",
        "本报告由 Toolman 生成。图片/手绘不能只跑 import_source_pipeline coarse。",
        "OCR 识别到房间/家具名称，不代表知道它们在图纸上的精确位置。",
        "请视觉读图补全墙/房间/门窗后再确认落模；有矢量水电图/家具图时请一并放入工作区。",
    ]
    write_report(payload, lines)

if __name__ == "__main__":
    main()
