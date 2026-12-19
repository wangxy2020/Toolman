"""Floor and ceiling outlines from a composed design model.

Reads the model JSON on stdin and writes JSON to stdout:

- floors: each room is the region closed by the wall bodies, following the
  wall inner faces. Across a door or floor-level opening the floor continues
  to the wall centreline, where it meets the next room's floor.
- ceilings: one 8 mm slab per room, sitting on the wall top. It follows the
  wall inner faces everywhere, including across openings. Drawing marks only
  decide which rooms were labelled.
- issues: floor edges that do not follow a wall face, spaces whose floor
  splits apart, and ceiling zones that cannot be placed.
"""

from __future__ import annotations

import json
import math
import sys

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union


def _utf8_stdio() -> None:
    """Windows pipes default to the ANSI code page; model JSON and SVG names are UTF-8."""
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


_utf8_stdio()

FACE_TOLERANCE_MM = 3.0
CEILING_SLAB_MM = 8.0
MIN_REPORTED_EDGE_MM = 100.0
MIN_FLOOR_PIECE_MM2 = 200_000.0
MIN_NAMED_ROOM_MM2 = 1_000_000.0
GAP_CLOSE_MM = 2.0
MIN_REGION_SHARE = 0.85


def _xy(point):
    return float(point[0]), float(point[1])


def _wall_axis(wall):
    path = wall.get("path") or []
    if len(path) < 2:
        return None
    a, b = _xy(path[0]), _xy(path[-1])
    length = math.dist(a, b)
    if length < 1.0:
        return None
    return a, b, length


def _floor_level_spans(wall_id, openings):
    spans = []
    for opening in openings.values():
        if not isinstance(opening, dict) or opening.get("host_wall") != wall_id:
            continue
        kind = opening.get("type")
        sill = opening.get("sill_height")
        floor_level = kind == "door" or (kind == "opening" and (not isinstance(sill, (int, float)) or sill <= 0))
        offset, width = opening.get("offset"), opening.get("width")
        if floor_level and isinstance(offset, (int, float)) and isinstance(width, (int, float)) and width > 0:
            spans.append((float(offset), float(offset) + float(width)))
    return spans


END_CUT_MAX_REACH_FACTOR = 6.0


def _cut_corners(wall, key, base, thickness):
    """Oblique end corners [left, right] as SuBridge builds them, or None for a square end."""
    cuts = wall.get("end_cuts")
    corners = cuts.get(key) if isinstance(cuts, dict) else None
    if not isinstance(corners, list) or len(corners) != 2:
        return None
    try:
        points = [(float(corner[0]), float(corner[1])) for corner in corners]
    except (TypeError, ValueError, IndexError):
        return None
    if not all(math.isfinite(value) for point in points for value in point):
        return None
    reach = thickness * END_CUT_MAX_REACH_FACTOR + 60.0
    return points if all(math.dist(point, base) <= reach for point in points) else None


def _wall_body(wall, a, b, length, thickness):
    """Plan outline of the built wall, including alignment and oblique end cuts."""
    ux, uy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
    nx, ny = -uy, ux
    left = {"inner": thickness, "outer": 0.0}.get(str(wall.get("alignment") or "center"), thickness / 2.0)
    right = thickness - left

    def side(point, offset):
        return (point[0] + nx * offset, point[1] + ny * offset)

    start = [side(a, left), side(a, -right)]
    end = [side(b, left), side(b, -right)]
    start = _cut_corners(wall, "start", start[0], thickness) or start
    end = _cut_corners(wall, "end", end[0], thickness) or end
    body = Polygon([start[0], start[1], end[1], end[0]]).buffer(0)
    return body if not body.is_empty else LineString([a, b]).buffer(thickness / 2.0, cap_style=2, join_style=2)


def wall_bodies(walls, openings):
    bodies, axes = [], []
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        axis = _wall_axis(wall)
        thickness = float(wall.get("thickness") or 0.0)
        if axis is None or thickness <= 0:
            continue
        a, b, length = axis
        body = _wall_body(wall, a, b, length, thickness)
        ux, uy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        # Door and passage spans stay inside the body so rooms close at the face;
        # extend_floors_to_opening_centres adds the half span to each floor afterwards.
        spans = _floor_level_spans(wall_id, openings)
        bodies.append(body)
        axes.append({"id": wall_id, "a": a, "b": b, "u": (ux, uy), "len": length, "t": thickness, "spans": spans})
    return unary_union(bodies) if bodies else None, axes


def _edge_backed(p, q, axes):
    length = math.dist(p, q)
    if length < 1e-6:
        return True
    ex, ey = (q[0] - p[0]) / length, (q[1] - p[1]) / length
    mid = ((p[0] + q[0]) / 2.0, (p[1] + q[1]) / 2.0)
    for axis in axes:
        dx, dy = mid[0] - axis["a"][0], mid[1] - axis["a"][1]
        along = dx * axis["u"][0] + dy * axis["u"][1]
        across = abs(-dx * axis["u"][1] + dy * axis["u"][0])
        half = axis["t"] / 2.0
        if abs(ex * axis["u"][0] + ey * axis["u"][1]) < math.sin(math.radians(2.0)):
            # Perpendicular edge: a wall end face or a door jamb.
            ends = [0.0, axis["len"]] + [value for span in axis["spans"] for value in span]
            if across <= half + FACE_TOLERANCE_MM and any(abs(along - end) <= FACE_TOLERANCE_MM for end in ends):
                return True
            continue
        if abs(ex * axis["u"][1] - ey * axis["u"][0]) > math.sin(math.radians(2.0)):
            continue
        if not -half - FACE_TOLERANCE_MM <= along <= axis["len"] + half + FACE_TOLERANCE_MM:
            continue
        if abs(across - half) <= FACE_TOLERANCE_MM:
            return True
    return False


def _polygon_coords(polygon):
    polygon = polygon.simplify(0.5, preserve_topology=True)
    coords = [[round(x, 1), round(y, 1)] for x, y in list(polygon.exterior.coords)[:-1]]
    return coords


def _floor_record(space_id, name, polygon, source, axes):
    coords = _polygon_coords(polygon)
    unbacked = []
    for index in range(len(coords)):
        p, q = coords[index], coords[(index + 1) % len(coords)]
        if math.dist(p, q) >= MIN_REPORTED_EDGE_MM and not _edge_backed(p, q, axes):
            unbacked.append([p, q])
    issues = [
        {
            "code": "floor_edge_unbacked",
            "severity": "warning",
            "space_id": space_id,
            "message": f"{name} 地面边 ({p[0]:.0f},{p[1]:.0f})→({q[0]:.0f},{q[1]:.0f}) 不沿墙面，可能缺墙或空间划分有误。",
            "edge": [p, q],
        }
        for p, q in unbacked
    ]
    record = {
        "space_id": space_id,
        "name": name,
        "polygon": coords,
        "holes": [[[round(x, 1), round(y, 1)] for x, y in list(ring.coords)[:-1]] for ring in polygon.interiors],
        "area_m2": round(polygon.area / 1e6, 3),
        "source": source,
        "unbacked_edge_count": len(unbacked),
    }
    return record, issues


def enclosed_regions(walls_union):
    """Regions fully closed off by wall bodies: one per room, stopping at the inner face."""
    if walls_union is None:
        return []
    obstacles = walls_union.buffer(GAP_CLOSE_MM, join_style=2)
    geoms = [obstacles] if obstacles.geom_type == "Polygon" else list(getattr(obstacles, "geoms", []))
    regions = []
    for geom in geoms:
        for ring in geom.interiors:
            region = Polygon(ring).difference(obstacles).buffer(GAP_CLOSE_MM, join_style=2)
            region = region.intersection(Polygon(ring).buffer(GAP_CLOSE_MM, join_style=2))
            if region.geom_type != "Polygon":
                parts = [g for g in getattr(region, "geoms", []) if g.geom_type == "Polygon"]
                if not parts:
                    continue
                region = max(parts, key=lambda g: g.area)
            if region.area >= MIN_FLOOR_PIECE_MM2:
                regions.append(region)
    return regions


def _space_shells(spaces):
    shells = []
    for space_id, space in spaces.items():
        if not isinstance(space, dict) or len(space.get("footprint") or []) < 3:
            continue
        shell = Polygon([_xy(point) for point in space["footprint"]]).buffer(0)
        if not shell.is_empty:
            shells.append((space_id, str(space.get("name") or space_id), shell))
    return shells


def floor_outlines(spaces, walls_union, axes):
    """Wall-enclosed regions become floors; spaces the walls do not close off fall back to footprint minus walls."""
    floors, issues = [], []
    shells = _space_shells(spaces)
    regions = enclosed_regions(walls_union)
    region_space = []
    for region in regions:
        overlaps = sorted(
            ((region.intersection(shell).area, space_id) for space_id, _name, shell in shells),
            reverse=True,
        )
        overlaps = [(area, space_id) for area, space_id in overlaps if area > 0.05 * region.area]
        region_space.append(overlaps)
    names = {space_id: name for space_id, name, _shell in shells}
    fallback = set()
    by_space = {}
    for index, overlaps in enumerate(region_space):
        if not overlaps:
            if regions[index].area >= MIN_NAMED_ROOM_MM2:
                point = regions[index].representative_point()
                issues.append(
                    {
                        "code": "room_without_space",
                        "severity": "warning",
                        "message": f"墙围合出一块约 {regions[index].area / 1e6:.2f}㎡ 的区域，但没有对应房间，未铺地面。",
                        "point": [round(point.x, 1), round(point.y, 1)],
                    }
                )
            continue
        if len(overlaps) > 1 and overlaps[1][0] > 0.25 * regions[index].area:
            # One wall-closed region spans several named spaces: the spaces are
            # split by something other than walls/doors, or a wall is missing.
            # Walls still bound the floor; only the shared boundary follows the
            # space outlines.
            involved = [space_id for area, space_id in overlaps if area > 0.25 * regions[index].area]
            if sum(area for area, space_id in overlaps if space_id in involved) < MIN_REGION_SHARE * regions[index].area:
                continue
            issues.append(
                {
                    "code": "spaces_not_separated",
                    "severity": "warning",
                    "message": "、".join(names[s] for s in involved) + " 之间没有墙或门洞把它们分开，地面在两者之间按空间轮廓划分；如果应有隔墙，可能漏识别了墙。",
                    "space_ids": involved,
                }
            )
            for space_id, piece in split_region_by_spaces(regions[index], [s for s in shells if s[0] in involved]):
                by_space.setdefault(space_id, []).append((piece, "shared_region_split"))
            continue
        if overlaps[0][0] < MIN_REGION_SHARE * regions[index].area:
            # The walls leave a gap into a neighbouring area; this region is not one room.
            continue
        by_space.setdefault(overlaps[0][1], []).append((regions[index], "wall_enclosed"))
    for space_id, name, shell in shells:
        if space_id in fallback:
            continue
        own = by_space.get(space_id) or []
        if not own:
            fallback.add(space_id)
            issues.append(
                {
                    "code": "space_not_enclosed",
                    "severity": "warning",
                    "space_id": space_id,
                    "message": f"{name} 没有被墙和门洞完全围合（墙之间有缺口），地面按空间轮廓内缩到墙面；缺口处可能漏了墙。",
                }
            )
            continue
        own.sort(key=lambda item: -item[0].area)
        voids = [region for region, _source in own[1:] if region.area < MIN_NAMED_ROOM_MM2]
        own = [own[0]] + [item for item in own[1:] if item[0].area >= MIN_NAMED_ROOM_MM2]
        for void in voids:
            point = void.representative_point()
            issues.append(
                {
                    "code": "small_enclosure_skipped",
                    "severity": "info",
                    "space_id": space_id,
                    "message": f"{name} 内有一块约 {void.area / 1e6:.2f}㎡ 的小围合区域，按管井/风道处理，未铺地面。",
                    "point": [round(point.x, 1), round(point.y, 1)],
                }
            )
        if len(own) > 1:
            issues.append(
                {
                    "code": "space_spans_rooms",
                    "severity": "warning",
                    "space_id": space_id,
                    "message": f"{name} 实际被墙分成 {len(own)} 个房间，地面按房间分别铺设。",
                }
            )
        for index, (region, source) in enumerate(own):
            floor, edge_issues = _floor_record(
                space_id, name if len(own) == 1 else f"{name}_{index + 1}", region, source, axes
            )
            floors.append(floor)
            issues += edge_issues
    fallback_floors, fallback_issues = footprint_floors(
        {space_id: spaces[space_id] for space_id in fallback if space_id in spaces}, walls_union, axes
    )
    return floors + fallback_floors, issues + fallback_issues


def split_region_by_spaces(region, shells):
    pieces = {space_id: region.intersection(shell) for space_id, _name, shell in shells}
    leftover = region.difference(unary_union([shell for _id, _name, shell in shells]))
    for part in [leftover] if leftover.geom_type == "Polygon" else list(getattr(leftover, "geoms", [])):
        if part.is_empty or part.geom_type != "Polygon":
            continue
        nearest = min(shells, key=lambda item: item[2].distance(part.representative_point()))
        pieces[nearest[0]] = pieces[nearest[0]].union(part)
    result = []
    for space_id, piece in pieces.items():
        parts = [piece] if piece.geom_type == "Polygon" else [g for g in getattr(piece, "geoms", []) if g.geom_type == "Polygon"]
        if parts:
            main = max(parts, key=lambda g: g.area)
            if main.area >= MIN_FLOOR_PIECE_MM2:
                result.append((space_id, main))
    return result


def footprint_floors(spaces, walls_union, axes):
    floors, issues = [], []
    for space_id, space in spaces.items():
        if not isinstance(space, dict):
            continue
        footprint = space.get("footprint") or []
        if len(footprint) < 3:
            continue
        name = str(space.get("name") or space_id)
        shell = Polygon([_xy(point) for point in footprint]).buffer(0)
        if shell.is_empty:
            continue
        floor = shell.difference(walls_union) if walls_union is not None else shell
        pieces = [floor] if floor.geom_type == "Polygon" else list(getattr(floor, "geoms", []))
        pieces = sorted((p for p in pieces if p.geom_type == "Polygon" and not p.is_empty), key=lambda p: -p.area)
        if not pieces:
            issues.append({"code": "floor_empty", "severity": "warning", "space_id": space_id, "message": f"{name} 去掉墙体后没有剩余地面，空间轮廓可能落在墙里。"})
            continue
        main = pieces[0]
        for extra in pieces[1:]:
            if extra.area >= MIN_FLOOR_PIECE_MM2:
                issues.append(
                    {
                        "code": "floor_split",
                        "severity": "warning",
                        "space_id": space_id,
                        "message": f"{name} 的地面被墙分成多块，另一块约 {extra.area / 1e6:.2f}㎡ 未铺地面，空间划分可能有误。",
                        "point": [round(extra.representative_point().x, 1), round(extra.representative_point().y, 1)],
                    }
                )
        floor, edge_issues = _floor_record(space_id, name, main, "footprint_minus_walls", axes)
        floors.append(floor)
        issues += edge_issues
    return floors, issues


def _opening_halves(axis):
    """Each floor-level span split at the wall centreline: (left half, right half).

    Each half reaches a little past the wall face so it overlaps the rounded floor
    outline instead of touching it across a hairline gap on oblique walls.
    """
    (ax, ay), (ux, uy) = axis["a"], axis["u"]
    half = axis["t"] / 2.0 + FACE_TOLERANCE_MM
    nx, ny = -uy, ux
    halves = []
    for start, end in axis["spans"]:
        p0 = (ax + ux * start, ay + uy * start)
        p1 = (ax + ux * end, ay + uy * end)
        for side in (1.0, -1.0):
            q0 = (p0[0] + nx * half * side, p0[1] + ny * half * side)
            q1 = (p1[0] + nx * half * side, p1[1] + ny * half * side)
            halves.append(Polygon([p0, p1, q1, q0]))
    return halves


def extend_floors_to_opening_centres(floors, axes):
    """Run each floor through its doorways up to the wall centreline.

    The face outline is kept as ``ceiling_polygon``: ceilings stop at the face.
    An exterior door only gets the inner half, because nothing lies outside.
    """
    shapes = []
    for floor in floors:
        floor["ceiling_polygon"] = floor["polygon"]
        shape = Polygon(floor["polygon"], floor.get("holes") or []) if len(floor["polygon"]) >= 3 else None
        shapes.append(shape)
    additions = [[] for _ in floors]
    for axis in axes:
        for piece in _opening_halves(axis):
            touching = [
                (shape.distance(piece), index)
                for index, shape in enumerate(shapes)
                if shape is not None and shape.distance(piece) <= GAP_CLOSE_MM + FACE_TOLERANCE_MM
            ]
            if touching:
                additions[min(touching)[1]].append(piece)
    for index, floor in enumerate(floors):
        if not additions[index] or shapes[index] is None:
            continue
        merged = unary_union([shapes[index], *additions[index]]).buffer(0)
        if merged.geom_type != "Polygon":
            parts = [g for g in getattr(merged, "geoms", []) if g.geom_type == "Polygon"]
            if not parts:
                continue
            merged = max(parts, key=lambda g: g.area)
        floor["polygon"] = _polygon_coords(merged)
        floor["holes"] = [[[round(x, 1), round(y, 1)] for x, y in list(ring.coords)[:-1]] for ring in merged.interiors]
        floor["area_m2"] = round(merged.area / 1e6, 3)
    return floors


def ceiling_outlines(zones, floors, model):
    metadata = model.get("metadata") if isinstance(model.get("metadata"), dict) else {}
    heights = [float(w.get("height")) for w in (model.get("walls") or {}).values() if isinstance(w, dict) and isinstance(w.get("height"), (int, float))]
    ceiling_height = metadata.get("ceiling_height")
    default_top = (
        float(ceiling_height)
        if isinstance(ceiling_height, (int, float)) and ceiling_height > 0
        else (max(heights) if heights else None)
    )
    floor_shapes = [
        (floor, Polygon(floor.get("ceiling_polygon") or floor["polygon"]))
        for floor in floors
        if len(floor.get("ceiling_polygon") or floor["polygon"]) >= 3
    ]
    ceilings, issues = [], []
    zone_by_space = {}
    items = zones.items() if isinstance(zones, dict) else enumerate(zones or [])
    for key, zone in items:
        if not isinstance(zone, dict):
            continue
        zone_id = str(zone.get("id") or key)
        label = zone.get("label_point")
        polygon = zone.get("polygon")
        host = None
        if isinstance(label, list) and len(label) >= 2:
            point = Point(_xy(label))
            host = next((floor for floor, shape in floor_shapes if shape.buffer(1.0).contains(point)), None)
        if host is not None:
            zone_by_space.setdefault(host["space_id"], zone_id)
        elif not isinstance(polygon, list) or len(polygon) < 3:
            issues.append({"code": "ceiling_no_space", "severity": "warning", "ceiling_id": zone_id, "message": f"{zone_id} 的标注点不在任何空间内，无法确定吊顶范围。"})
    # 8 mm thick, top face at the wall height, outline on the wall inner faces.
    if default_top is None:
        if zones:
            issues.append({"code": "ceiling_height_unknown", "severity": "warning", "message": "没有层高，吊顶未建模。"})
        return ceilings, issues
    for floor, _shape in floor_shapes:
        # The verifier looks a marked ceiling zone up by its id, so the room's ceiling carries it.
        zone_id = zone_by_space.get(floor["space_id"])
        ceilings.append(
            {
                "ceiling_id": zone_id or f"ceiling_{floor['space_id']}",
                "kind": "room_ceiling",
                "space_id": floor["space_id"],
                "name": floor.get("name") or floor["space_id"],
                "polygon": floor.get("ceiling_polygon") or floor["polygon"],
                "bottom_mm": float(default_top) - CEILING_SLAB_MM,
                "top_mm": float(default_top),
            }
        )
    return ceilings, issues


FLOOR_COLORS = ["#bfdbfe", "#bbf7d0", "#fde68a", "#fbcfe8", "#ddd6fe", "#fed7aa", "#a5f3fc", "#e2e8f0"]
FLOOR_SOURCE_LABEL = {"wall_enclosed": "沿墙", "shared_region_split": "按空间分割", "footprint_minus_walls": "空间轮廓"}


def _geometry_rings(geometry):
    parts = getattr(geometry, "geoms", [geometry])
    rings = []
    for part in parts:
        if part.is_empty or part.geom_type != "Polygon":
            continue
        rings.append(list(part.exterior.coords))
        rings.extend(list(interior.coords) for interior in part.interiors)
    return rings


def render_preview(path, walls_union, floors, ceilings, issues) -> None:
    """Plan view of exactly what the floor/ceiling recipes will build."""
    from html import escape

    points = [tuple(p) for floor in floors for p in floor["polygon"]]
    if walls_union is not None and not walls_union.is_empty:
        minx, miny, maxx, maxy = walls_union.bounds
        points += [(minx, miny), (maxx, maxy)]
    if not points:
        return
    min_x, max_x = min(p[0] for p in points), max(p[0] for p in points)
    min_y, max_y = min(p[1] for p in points), max(p[1] for p in points)
    width, height, margin, legend = 1400, 1000, 60, 90
    scale = min((width - 2 * margin) / max(max_x - min_x, 1.0), (height - 2 * margin - legend) / max(max_y - min_y, 1.0))

    def xy(point):
        return margin + (point[0] - min_x) * scale, margin + (max_y - point[1]) * scale

    def path_d(rings):
        return " ".join("M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in map(xy, ring)) + " Z" for ring in rings if len(ring) >= 3)

    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">',
        '<rect width="100%" height="100%" fill="#ffffff"/>',
    ]
    for index, floor in enumerate(floors):
        color = FLOOR_COLORS[index % len(FLOOR_COLORS)]
        out.append(f'<path d="{path_d([floor["polygon"]])}" fill="{color}" stroke="#1e3a8a" stroke-width="1"/>')
    if walls_union is not None and not walls_union.is_empty:
        out.append(f'<path d="{path_d(_geometry_rings(walls_union))}" fill="#334155" fill-rule="evenodd" stroke="none"/>')
    for ceiling in ceilings:
        out.append(
            f'<path d="{path_d([ceiling["polygon"]])}" fill="none" stroke="#9333ea" stroke-width="2" stroke-dasharray="10 6"/>'
        )
    for floor in floors:
        shape = Polygon(floor["polygon"])
        if shape.is_empty:
            continue
        anchor = shape.representative_point()
        x, y = xy((anchor.x, anchor.y))
        label = f'{floor["name"]} {shape.area / 1e6:.1f}㎡ · {FLOOR_SOURCE_LABEL.get(floor["source"], floor["source"])}'
        out.append(
            f'<text x="{x:.1f}" y="{y:.1f}" text-anchor="middle" font-family="Arial,sans-serif" font-size="13" fill="#0f172a">{escape(label)}</text>'
        )
    for ceiling in ceilings:
        shape = Polygon(ceiling["polygon"])
        if shape.is_empty:
            continue
        anchor = shape.representative_point()
        x, y = xy((anchor.x, anchor.y))
        out.append(
            f'<text x="{x:.1f}" y="{y + 16:.1f}" text-anchor="middle" font-family="Arial,sans-serif" font-size="12" fill="#7e22ce">天花 8mm</text>'
        )
    for issue in issues:
        edge = issue.get("edge")
        if issue.get("code") == "floor_edge_unbacked" and isinstance(edge, list) and len(edge) == 2:
            (x1, y1), (x2, y2) = xy(edge[0]), xy(edge[1])
            out.append(f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="#dc2626" stroke-width="4"/>')
    warnings = sum(1 for issue in issues if issue.get("severity") == "warning")
    out.append(
        f'<text x="{margin}" y="{height - 50}" font-family="Arial,sans-serif" font-size="16" fill="#334155">'
        f'地面 {len(floors)} 块（实际将创建的轮廓）· 吊顶 {len(ceilings)} 处（紫色虚线）· 待确认 {warnings} 项 · 红线 = 不沿墙的地面边</text>'
    )
    out.append("</svg>")
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("\n".join(out))


def _load_model() -> dict:
    buffer = getattr(sys.stdin, "buffer", None)
    if buffer is not None:
        loaded = json.loads(buffer.read().decode("utf-8"))
    else:
        loaded = json.load(sys.stdin)
    return loaded if isinstance(loaded, dict) else {}


def _write_result(payload: dict) -> None:
    text = json.dumps(payload, ensure_ascii=False)
    buffer = getattr(sys.stdout, "buffer", None)
    if buffer is not None:
        buffer.write(text.encode("utf-8"))
        buffer.flush()
        return
    sys.stdout.write(text)


def main() -> None:
    model = _load_model()
    walls = model.get("walls") if isinstance(model.get("walls"), dict) else {}
    openings = model.get("openings") if isinstance(model.get("openings"), dict) else {}
    spaces = model.get("spaces") if isinstance(model.get("spaces"), dict) else {}
    walls_union, axes = wall_bodies(walls, openings)
    floors, floor_issues = floor_outlines(spaces, walls_union, axes)
    floors = extend_floors_to_opening_centres(floors, axes)
    ceilings, ceiling_issues = ceiling_outlines(model.get("ceiling_zones") or {}, floors, model)
    for floor in floors:
        floor.pop("ceiling_polygon", None)
    svg_path = model.get("preview_svg_path")
    if isinstance(svg_path, str) and svg_path:
        try:
            render_preview(svg_path, walls_union, floors, ceilings, floor_issues + ceiling_issues)
        except Exception as error:  # noqa: BLE001
            ceiling_issues.append(
                {"code": "preview_failed", "severity": "info", "message": f"地面/吊顶预览图生成失败：{error}"}
            )
    _write_result(
        {"status": "ok", "floors": floors, "ceilings": ceilings, "issues": floor_issues + ceiling_issues},
    )


if __name__ == "__main__":
    main()
