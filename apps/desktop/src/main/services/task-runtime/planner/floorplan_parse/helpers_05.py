from __future__ import annotations

import math
from .constants import *

from .helpers_04 import _beam_polygon
from .helpers_04 import _mark_point
from .helpers_03 import _opening_center
from .helpers_03 import _point_on
from .helpers_04 import _point_to_wall_distance
from .helpers_04 import _polygon_centroid
from .helpers_04 import _polygon_contains
from .helpers_03 import _wall_line

def build_ceiling_zones(
    beams: list,
    passages: list,
    ceiling_marks: list,
    beam_marks: list,
    outlines: list,
    room_points: list,
) -> list:
    """Ceiling geometry the plan carries: free beams, drop-ceiling outlines and per-room ceiling marks.

    Beams over a wall gap are already passages (the wall above is the beam).
    Each zone keeps its bottom elevation and where that value came from so
    unmarked zones stay visible as needing confirmation.
    """
    zones = []
    passage_centers = [c for c in (_opening_center(p) for p in passages or []) if c is not None]
    for beam in beams or []:
        path = beam["path"]
        center = ((path[0][0] + path[1][0]) / 2.0, (path[0][1] + path[1][1]) / 2.0)
        reach = max(float(beam.get("width") or 0.0), 300.0)
        if any(math.hypot(center[0] - px, center[1] - py) <= reach for px, py in passage_centers):
            continue
        polygon = _beam_polygon(beam)
        if polygon:
            zones.append({"kind": "beam", "polygon": polygon, "center": center, "width": beam.get("width")})
    for outline in outlines or []:
        polygon = outline["polygon"]
        center = _polygon_centroid(polygon)
        if any(_polygon_contains(polygon, point) for point in passage_centers):
            continue
        if any(
            zone["kind"] == "beam" and _polygon_contains(polygon, zone["center"]) and len(polygon) == 4
            and _polygon_contains(zone["polygon"], center)
            for zone in zones
        ):
            continue
        zones.append({"kind": "drop_ceiling", "polygon": polygon, "center": center, "layer": outline.get("layer")})

    def nearest_mark(marks, zone):
        best = None
        for index, mark in enumerate(marks):
            point = _mark_point(mark)
            if point is None:
                continue
            if _polygon_contains(zone["polygon"], point):
                return index, 0.0
            dist = math.hypot(point[0] - zone["center"][0], point[1] - zone["center"][1])
            if dist <= CEILING_MARK_MAX_DIST_MM and (best is None or dist < best[1]):
                best = (index, dist)
        return best

    used_ceiling_marks = set()
    for zone in zones:
        sources = [("beam_height_marks", beam_marks or []), ("ceiling_marks", ceiling_marks or [])]
        if zone["kind"] != "beam":
            sources.reverse()
        zone["bottom_mm"] = None
        zone["height_source"] = "unknown"
        for source_name, marks in sources:
            hit = nearest_mark(marks, zone)
            if hit is None:
                continue
            zone["bottom_mm"] = float(marks[hit[0]]["mm"])
            zone["height_source"] = source_name
            zone["mark_text"] = marks[hit[0]].get("text")
            if source_name == "ceiling_marks":
                used_ceiling_marks.add(hit[0])
            break

    def nearest_room_name(point):
        best = None
        for room in room_points or []:
            dist = math.hypot(point[0] - float(room["x"]), point[1] - float(room["y"]))
            if best is None or dist < best[0]:
                best = (dist, room["name"])
        return best[1] if best else None

    for index, mark in enumerate(ceiling_marks or []):
        point = _mark_point(mark)
        if index in used_ceiling_marks or point is None:
            continue
        zones.append(
            {
                "kind": "room_ceiling",
                "polygon": None,
                "label_point": [round(point[0], 1), round(point[1], 1)],
                "room": nearest_room_name(point) or mark.get("nearest_room"),
                "bottom_mm": float(mark["mm"]),
                "height_source": "ceiling_marks",
                "mark_text": mark.get("text"),
            }
        )

    for index, zone in enumerate(zones, 1):
        center = zone.pop("center", None)
        if center is not None and "label_point" not in zone:
            zone["label_point"] = [round(center[0], 1), round(center[1], 1)]
        if not zone.get("room"):
            zone["room"] = nearest_room_name(zone["label_point"])
        zone["id"] = f"ceiling_{index:03d}"
        zone["needs_confirmation"] = zone["bottom_mm"] is None
    return zones

def _issue(code: str, severity: str, message: str, **extra) -> dict:
    return {"code": code, "severity": severity, "message": message, **extra}

def _wall_thickness(wall: dict) -> float:
    return float(wall.get("thickness") or 120.0)

def collect_quality_issues(
    walls: list,
    openings: list,
    absorbed_slivers: list,
    aligned_walls: list,
    ceiling_zones: list,
    ceiling_layer_entity_count: int,
    texts: list,
    absorbed_inner_lines: list | None = None,
) -> list:
    """Structured self-check of the parse. ``blocker`` stops modeling; the rest go to the user."""
    issues = []
    for item in absorbed_inner_lines or []:
        (x1, y1), (x2, y2) = item["path"]
        issues.append(
            _issue(
                "absorbed_inner_line",
                "info",
                f"({x1:.0f},{y1:.0f})→({x2:.0f},{y2:.0f}) 的墙线夹在一道更厚墙的两个墙面之间，按墙内线并入该墙。",
                path=item["path"],
            )
        )
    if len(walls) < 4:
        issues.append(_issue("too_few_walls", "blocker", f"只识别到 {len(walls)} 段墙，无法围合房间。"))
    names = {wall.get("wall_id"): wall.get("name") or wall.get("wall_id") for wall in walls}
    for wall in walls:
        line = _wall_line(wall)
        if line is None:
            continue
        thickness = _wall_thickness(wall)
        for end_key, t in (("start", 0.0), ("end", line["len"])):
            point = _point_on(line, t)
            joined = any(
                other is not wall
                and _point_to_wall_distance(point[0], point[1], other) <= (thickness + _wall_thickness(other)) / 2.0 + 30.0
                for other in walls
            )
            if not joined:
                issues.append(
                    _issue(
                        "dangling_wall_end",
                        "warning",
                        f"{names[wall.get('wall_id')]} 的{'起点' if end_key == 'start' else '终点'}没有接上其他墙，可能漏了一段墙或墙线断开。",
                        wall_id=wall.get("wall_id"),
                        point=[round(point[0], 1), round(point[1], 1)],
                    )
                )
        if wall.get("thickness_source") == "single_line_default":
            issues.append(
                _issue(
                    "single_line_wall",
                    "warning",
                    f"{names[wall.get('wall_id')]} 只有一条墙线，厚度按默认 {thickness:g}mm。",
                    wall_id=wall.get("wall_id"),
                )
            )
        elif thickness < WALL_SLIVER_MM:
            issues.append(
                _issue(
                    "thin_wall",
                    "warning",
                    f"{names[wall.get('wall_id')]} 厚 {thickness:g}mm，薄于常见墙体，可能是栏杆、玻璃隔断或窗框线。",
                    wall_id=wall.get("wall_id"),
                )
            )
    for item in absorbed_slivers:
        issues.append(
            _issue(
                "absorbed_sliver_wall",
                "info",
                f"{item['thickness']:g}mm 的细线条位于更厚的墙体内，已并入该墙（多为窗框、窗台或饰面线）。",
                path=item.get("path"),
            )
        )
    for item in aligned_walls:
        issues.append(
            _issue(
                "aligned_opening_wall",
                "info",
                f"{names.get(item['wall_id'], item['wall_id'])} 带门窗洞口，已对齐到相邻墙 {names.get(item['neighbor'], item['neighbor'])}"
                f"（移动 {item['moved_mm']:g}mm，厚度 {item['thickness_from']:g}→{item['thickness_to']:g}mm）。",
                wall_id=item["wall_id"],
            )
        )
    for zone in ceiling_zones:
        if zone.get("bottom_mm") is None:
            issues.append(
                _issue(
                    "ceiling_zone_unmarked",
                    "warning",
                    f"{zone['id']}（{zone['kind']}，{zone.get('room') or '房间未判定'}）没有读到底标高，需要确认。",
                    ceiling_id=zone["id"],
                )
            )
    if ceiling_layer_entity_count and not any(zone["kind"] != "room_ceiling" for zone in ceiling_zones):
        issues.append(
            _issue(
                "ceiling_layer_unused",
                "warning",
                f"天花/吊顶图层有 {ceiling_layer_entity_count} 个图元，但没有组成梁或吊顶区域。",
            )
        )
    for text in texts:
        if not HEIGHT_TEXT_RE.search(text):
            continue
        if any(parser.search(text) for parser in HEIGHT_TEXT_PARSERS):
            continue
        issues.append(_issue("unparsed_height_text", "warning", f"高度文字「{text}」没有归入任何构件。", text=text))
    unhosted = [o for o in openings if o.get("host_status") not in (None, "hosted")]
    for opening in unhosted:
        issues.append(
            _issue(
                "opening_host_ambiguous",
                "warning",
                f"{opening.get('name') or opening.get('opening_id')} 的宿主墙不唯一，需要确认。",
                opening_id=opening.get("opening_id"),
            )
        )
    return issues

def _xy(value) -> tuple | None:
    if isinstance(value, (list, tuple)) and len(value) == 1:
        return _xy(value[0])
    if isinstance(value, (list, tuple)) and len(value) >= 2 and not isinstance(value[0], (list, tuple)):
        try:
            return float(value[0]), float(value[1])
        except (TypeError, ValueError):
            return None
    return None

def _point3(value) -> list[float] | None:
    xy = _xy(value)
    if xy is None:
        return None
    z = 0.0
    raw = value[0] if isinstance(value, (list, tuple)) and len(value) == 1 else value
    if isinstance(raw, (list, tuple)) and len(raw) >= 3 and isinstance(raw[2], (int, float)):
        z = float(raw[2])
    return [round(xy[0], 1), round(xy[1], 1), z]

