# Toolman floorplan vector parse — run via injected heredoc (cwd = project workspace).
# OUT_MD / OUT_JSON are injected by Toolman immediately after the marker below.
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
    r"^(主卧|次卧|餐厅|厨房|卫生间|客厅|阳台|玄关|书房|衣帽间)(\d*)"
)
ROOM_RE = ROOM_BASE_RE
ROOM_CEILING_RE = re.compile(
    r"(主卧|次卧|餐厅|厨房|卫生间|客厅|阳台|玄关|书房|衣帽间)(\d*)\s*"
    r"(?:室内)?净高\s*(\d{3,4})\s*mm"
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


def classify_layers(layers: Counter) -> dict:
    domains = {name: [] for name, _ in DOMAIN_PATTERNS}
    domains["other"] = []
    for name, count in layers.most_common():
        matched = []
        for domain, pattern in DOMAIN_PATTERNS:
            if pattern.search(name or ""):
                domains[domain].append({"name": name, "count": count})
                matched.append(domain)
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


vectors, rasters = [], []
for p in root.rglob("*"):
    if not p.is_file():
        continue
    if any(part.startswith(".") or part in {"node_modules", "__pycache__"} for part in p.parts):
        continue
    suf = p.suffix.lower()
    if suf in VECTOR_EXT:
        vectors.append(p)
    elif suf in RASTER_EXT:
        rasters.append(p)
vectors = sorted(vectors, key=lambda p: (0 if p.suffix.lower() == ".dxf" else 1, len(str(p)), str(p)))
rasters = sorted(rasters, key=lambda p: (len(str(p)), str(p)))

if vectors:
    src = vectors[0]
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
                "x": x,
                "y": y,
                "layer": str(getattr(e.dxf, "layer", "") or ""),
            }
        )
    texts = [t["text"] for t in text_items]

    xs, ys = [], []
    for e in ents:
        try:
            for x, y, *_ in e.vertices():
                xs.append(float(x))
                ys.append(float(y))
        except Exception:
            pass
        try:
            start = e.dxf.start
            end = e.dxf.end
            xs.extend([float(start.x), float(end.x)])
            ys.extend([float(start.y), float(end.y)])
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
                    "ceiling_mm": int(m.group(3)),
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

    def nearest_room(x, y, max_dist=8000.0):
        return nearest_named(x, y, room_ceilings, max_dist)

    win_marks = []
    door_marks, beam_marks = [], []
    for it in text_items:
        t = it["text"]
        mw = re.match(r"窗(上|中|下)\s*(\d+)\s*mm$", t)
        if mw:
            room, dist = nearest_room(it["x"], it["y"])
            win_marks.append(
                {
                    "kind": mw.group(1),
                    "mm": int(mw.group(2)),
                    "x": it["x"],
                    "y": it["y"],
                    "nearest_room": room,
                    "room_dist_mm": dist,
                }
            )
            continue
        md = re.search(r"门洞高?\s*(\d+)\s*mm", t)
        if md:
            room, dist = nearest_room(it["x"], it["y"])
            door_marks.append(
                {
                    "mm": int(md.group(1)),
                    "nearest_room": room,
                    "room_dist_mm": dist,
                    "text": t,
                    "x": it["x"],
                    "y": it["y"],
                }
            )
            continue
        mb = re.search(r"梁下\s*(\d+)\s*mm", t)
        if mb:
            room, dist = nearest_room(it["x"], it["y"])
            beam_marks.append(
                {
                    "mm": int(mb.group(1)),
                    "nearest_room": room,
                    "room_dist_mm": dist,
                    "text": t,
                    "x": it["x"],
                    "y": it["y"],
                }
            )

    win_openings, used = [], set()
    for i, a in enumerate(win_marks):
        if i in used or a["x"] is None:
            continue
        cluster = [a]
        used.add(i)
        for j, b in enumerate(win_marks):
            if j in used or b["x"] is None:
                continue
            if abs(a["x"] - b["x"]) < 1200 and abs(a["y"] - b["y"]) < 2500:
                cluster.append(b)
                used.add(j)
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
        dx, dy = float(x2) - float(x1), float(y2) - float(y1)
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

    ox = extent["min_x"] if extent else 0.0
    oy = extent["min_y"] if extent else 0.0
    scale = 1.0
    if extent and extent["width"] < 200 and extent["depth"] < 200:
        scale = 1000.0

    def to_local(x, y):
        if x is None or y is None:
            return None, None
        return round((x - ox) * scale, 1), round((y - oy) * scale, 1)

    walls = []
    seen = set()
    for seg in raw_segs:
        x1 = round((seg["x1"] - ox) * scale, 1)
        y1 = round((seg["y1"] - oy) * scale, 1)
        x2 = round((seg["x2"] - ox) * scale, 1)
        y2 = round((seg["y2"] - oy) * scale, 1)
        key = (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2), round(seg["thickness"]))
        if key in seen:
            continue
        seen.add(key)
        walls.append(
            {
                "wall_id": f"import_001_wall_{len(walls) + 1:03d}",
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

    width_mm = round((extent["width"] if extent else 6000) * scale, 1)
    depth_mm = round((extent["depth"] if extent else 4000) * scale, 1)
    height_mm = 2500.0
    for t in heights:
        m = re.search(r"净高\s*(\d{3,4})", t)
        if m:
            height_mm = float(m.group(1))
            break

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
                w, d = maxx - minx, maxy - miny
                if w < 80 or d < 80 or w > 20000 or d > 15000:
                    continue
                if not bool(e.closed) and len(pts) < 4:
                    continue
                lx0, ly0 = to_local(minx, miny)
                lx1, ly1 = to_local(maxx, maxy)
                footprints.append(
                    {
                        "kind": "polyline",
                        "layer": layer,
                        "width_mm": round(abs(lx1 - lx0), 1),
                        "depth_mm": round(abs(ly1 - ly0), 1),
                        "x": round((lx0 + lx1) / 2, 1),
                        "y": round((ly0 + ly1) / 2, 1),
                        "raw_x": (minx + maxx) / 2,
                        "raw_y": (miny + maxy) / 2,
                        "closed": bool(e.closed),
                    }
                )
            elif dt == "CIRCLE":
                c = e.dxf.center
                r = float(e.dxf.radius)
                if r < 150 or r > 2000:
                    continue
                lx, ly = to_local(float(c.x), float(c.y))
                footprints.append(
                    {
                        "kind": "circle",
                        "layer": layer,
                        "width_mm": round(2 * r * scale, 1),
                        "depth_mm": round(2 * r * scale, 1),
                        "radius_mm": round(r * scale, 1),
                        "x": lx,
                        "y": ly,
                        "raw_x": float(c.x),
                        "raw_y": float(c.y),
                    }
                )
            elif dt == "INSERT":
                name = str(e.dxf.name)
                x, y = float(e.dxf.insert.x), float(e.dxf.insert.y)
                # Drop library junk far from the sheet
                if extent and (
                    x < extent["min_x"] - 5000
                    or x > extent["max_x"] + 5000
                    or y < extent["min_y"] - 5000
                    or y > extent["max_y"] + 5000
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

    # Door leaf geometry (layer 门)
    door_geoms = []
    for e in ents:
        layer = str(getattr(e.dxf, "layer", "") or "")
        if not re.search(r"门|DOOR|门槛", layer, re.I):
            continue
        dt = e.dxftype()
        try:
            if dt == "LINE":
                s, t = e.dxf.start, e.dxf.end
                lx1, ly1 = to_local(float(s.x), float(s.y))
                lx2, ly2 = to_local(float(t.x), float(t.y))
                length = round(math.hypot(lx2 - lx1, ly2 - ly1), 1)
                if length < 100:
                    continue
                room, dist = nearest_room(float(s.x), float(s.y))
                door_geoms.append(
                    {
                        "kind": "line",
                        "layer": layer,
                        "path": [[lx1, ly1, 0.0], [lx2, ly2, 0.0]],
                        "length_mm": length,
                        "nearest_room": room,
                    }
                )
            elif dt == "CIRCLE":
                c = e.dxf.center
                r = float(e.dxf.radius)
                lx, ly = to_local(float(c.x), float(c.y))
                door_geoms.append(
                    {
                        "kind": "circle",
                        "layer": layer,
                        "x": lx,
                        "y": ly,
                        "radius_mm": round(r * scale, 1),
                    }
                )
        except Exception:
            continue

    def _wall_len(wall):
        path = wall.get("path") or []
        if len(path) < 2:
            return 0.0
        return math.hypot(path[1][0] - path[0][0], path[1][1] - path[0][1])

    def _project_offset_on_wall(wall, x, y):
        path = wall.get("path") or []
        if len(path) < 2:
            return None, None
        x1, y1 = float(path[0][0]), float(path[0][1])
        x2, y2 = float(path[1][0]), float(path[1][1])
        dx, dy = x2 - x1, y2 - y1
        length = math.hypot(dx, dy)
        if length < 1e-6:
            return None, None
        t = ((x - x1) * dx + (y - y1) * dy) / (length * length)
        t = max(0.0, min(1.0, t))
        px, py = x1 + t * dx, y1 + t * dy
        dist = math.hypot(x - px, y - py)
        return round(t * length, 1), dist

    def host_openings_from_candidates(wall_list, door_list, win_list, max_host_dist=900.0):
        """Attach door/window candidates to nearest wall centerline (SI hosted openings)."""
        hosted = []
        if not wall_list:
            return hosted
        for index, door in enumerate(door_list or []):
            path = door.get("path")
            if not isinstance(path, list) or len(path) < 2:
                continue
            mx = (float(path[0][0]) + float(path[1][0])) / 2.0
            my = (float(path[0][1]) + float(path[1][1])) / 2.0
            width = float(door.get("length_mm") or math.hypot(
                path[1][0] - path[0][0], path[1][1] - path[0][1]
            ))
            width = max(600.0, min(1200.0, width if width >= 400 else 900.0))
            best = None
            for wall in wall_list:
                offset, dist = _project_offset_on_wall(wall, mx, my)
                if offset is None or dist is None or dist > max_host_dist:
                    continue
                if best is None or dist < best[0]:
                    best = (dist, wall, offset)
            if best is None:
                continue
            _, wall, offset = best
            wlen = _wall_len(wall)
            offset = max(0.0, min(max(0.0, wlen - width), offset - width / 2.0))
            hosted.append(
                {
                    "opening_id": f"import_001_door_{index + 1:03d}",
                    "type": "door",
                    "host_wall": wall["wall_id"],
                    "offset": round(offset, 1),
                    "width": round(width, 1),
                    "height": 2100.0,
                    "sill_height": 0.0,
                    "confidence": 0.55,
                    "center": [round(mx, 1), round(my, 1), 0.0],
                    "source": "door_geometry_hosted",
                    "nearest_room": door.get("nearest_room"),
                }
            )
        for index, win in enumerate(win_list or []):
            x, y = win.get("x"), win.get("y")
            if x is None or y is None:
                continue
            best = None
            for wall in wall_list:
                offset, dist = _project_offset_on_wall(wall, float(x), float(y))
                if offset is None or dist is None or dist > max_host_dist:
                    continue
                if best is None or dist < best[0]:
                    best = (dist, wall, offset)
            if best is None:
                continue
            _, wall, offset = best
            sill = win.get("sill_mm")
            head = win.get("head_mm")
            height = 1400.0
            sill_h = float(sill) if isinstance(sill, (int, float)) else 900.0
            if isinstance(sill, (int, float)) and isinstance(head, (int, float)) and head > sill:
                height = float(head) - float(sill)
            width = 1200.0
            wlen = _wall_len(wall)
            offset = max(0.0, min(max(0.0, wlen - width), float(offset) - width / 2.0))
            hosted.append(
                {
                    "opening_id": f"import_001_window_{index + 1:03d}",
                    "type": "window",
                    "host_wall": wall["wall_id"],
                    "offset": round(offset, 1),
                    "width": round(width, 1),
                    "height": round(height, 1),
                    "sill_height": round(sill_h, 1),
                    "confidence": 0.5,
                    "center": [round(float(x), 1), round(float(y), 1), 0.0],
                    "source": "window_mark_hosted",
                    "nearest_room": win.get("nearest_room"),
                }
            )
        return hosted[:80]

    hosted_openings = host_openings_from_candidates(walls, door_geoms, win_openings)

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
            x, y = float(e.dxf.insert.x), float(e.dxf.insert.y)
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

    interpretation = {
        "version": "1.1",
        "import_id": "import_001",
        "strategy": "vector_full_inventory",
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
            "coordinate_system": "local origin at source south-west",
        },
        "assumptions": [
            "Wall paths from CAD wall layers via ezdxf.",
            "Furniture from labels + furniture-layer footprints/blocks; multi-copy sheets keep densest label scheme.",
            "Door/window marks + door-layer geometry are hosted onto nearest wall centerlines when possible.",
            "MEP extracted when layers/texts exist; otherwise reported as absent.",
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
        "openings": hosted_openings,
        "door_height_marks": door_marks[:40],
        "window_opening_marks": win_openings[:40],
        "beam_height_marks": beam_marks[:40],
        "door_geometry": door_geoms[:80],
        "furniture": furniture_items[:200],
        "furniture_schemes": scheme_summaries,
        "selected_furniture_scheme": chosen_scheme,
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
            "room_polygons": False,
            "mep": bool(mep_items)
            or bool(layer_domains["electrical"] or layer_domains["plumbing"] or layer_domains["hvac"]),
            "complete_interior_model": False,
            "note": "报告尽量一次抽全墙/房间/家具/宿主洞口/水电图层；家具组件替换仍需后续步骤。",
        },
    }

    interp_path = Path("scripts/su_phases/source_interpretation.json")
    interp_path.parent.mkdir(parents=True, exist_ok=True)
    interp_path.write_text(json.dumps(interpretation, ensure_ascii=False, indent=2), encoding="utf-8")

    payload = {
        "source_kind": "vector",
        "source_file": rel(src),
        "dxf_file": str(dxf_path),
        "entity_count": len(ents),
        "layer_count": len(layers),
        "layers": [{"name": k, "count": v} for k, v in layers.most_common(40)],
        "layer_domains": layer_domains,
        "wall_layers": wall_layers[:20],
        "plan_version_layers": plan_layers[:20],
        "extent": extent,
        "wall_segment_count": len(walls),
        "source_interpretation_path": str(interp_path),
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
        f"- 宿主洞口：{len(hosted_openings)}（门/窗候选挂到最近墙）",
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
heights = sorted({m.group(0) for m in re.finditer(r".{0,6}净高\s*\d{3,4}.{0,6}", joined)})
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

payload = {
    "source_kind": "raster",
    "images": img_meta,
    "area_texts": areas[:20],
    "room_texts": rooms[:40],
    "height_texts": heights[:40],
    "furniture_ocr": furniture_ocr[:40],
    "mep_ocr": mep_ocr[:40],
    "checklist": CHECKLIST,
    "note": "光栅/手绘源：已盘点图片并尝试 OCR（含家具/水电关键词）；完整空间关系需结合视觉读图确认。禁止用 coarse 壳冒充识别。",
}
lines = [
    "# 平面图识别报告（图片/手绘/扫描）",
    "",
    f"- 源类型：raster/hand_drawn",
    f"- 候选图数量：{len(img_meta)}",
    f"- OCR：{'已启用 tesseract' if tesseract else '未安装 tesseract，仅完成盘点'}",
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
    "请确认清单后再继续落模；有矢量水电图/家具图时请一并放入工作区。",
]
write_report(payload, lines)
