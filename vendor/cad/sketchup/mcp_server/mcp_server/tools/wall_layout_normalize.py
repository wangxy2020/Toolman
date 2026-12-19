"""Collapse side-by-side CAD copies and double-line walls before SketchUp replay.

Vector extracts often keep every wall-layer line from a sheet that places
P1/P2/P3 (or a block and its copy) tens of meters apart, then thicken each
line. Replay then shows two disconnected clouds. This keeps one connected
plan, merges a parallel double-line into its centerline, and shifts that
plan so its southwest corner is the origin.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any


# Endpoint/segment gap that still belongs to one plan (door opening or missing nib).
# A second plan copy on the same sheet is many meters away and stays a separate cluster.
_CLUSTER_GAP_MM = 3000.0
_MIN_SEGMENT_MM = 150.0
# Include coincident multi-layer lines (dist≈0). Upper bound is typical wall thickness.
_DOUBLE_LINE_MIN_MM = 0.0
_DOUBLE_LINE_MAX_MM = 450.0
_PARALLEL_RAD = math.radians(8.0)
_REBASE_MARGIN_MM = 500.0
_ORTHO_DOMINANCE_RATIO = 0.70
_ORTHO_ANGLE_TOL_DEG = 8.0
_COLLINEAR_GAP_MM = 120.0
_MAX_WALL_THICKNESS_MM = 400.0


def _is_import_wall(wall: dict[str, Any]) -> bool:
    source = wall.get("source")
    if not isinstance(source, dict):
        return False
    if source.get("kind") == "import_floorplan":
        return True
    return bool(source.get("import_id"))


def _endpoints(path: list[Any]) -> tuple[tuple[float, float], tuple[float, float]] | None:
    if not isinstance(path, list) or len(path) < 2:
        return None
    start = path[0]
    end = path[-1]
    if not (isinstance(start, (list, tuple)) and isinstance(end, (list, tuple))):
        return None
    if len(start) < 2 or len(end) < 2:
        return None
    return (float(start[0]), float(start[1])), (float(end[0]), float(end[1]))


def _length(p1: tuple[float, float], p2: tuple[float, float]) -> float:
    return math.hypot(p2[0] - p1[0], p2[1] - p1[1])


def _point_segment_distance(
    point: tuple[float, float],
    start: tuple[float, float],
    end: tuple[float, float],
) -> float:
    dx = end[0] - start[0]
    dy = end[1] - start[1]
    length_sq = dx * dx + dy * dy
    if length_sq <= 1e-6:
        return math.hypot(point[0] - start[0], point[1] - start[1])
    t = ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / length_sq
    t = max(0.0, min(1.0, t))
    return math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy))


def _segment_gap(
    a: tuple[tuple[float, float], tuple[float, float]],
    b: tuple[tuple[float, float], tuple[float, float]],
) -> float:
    return min(
        _point_segment_distance(a[0], b[0], b[1]),
        _point_segment_distance(a[1], b[0], b[1]),
        _point_segment_distance(b[0], a[0], a[1]),
        _point_segment_distance(b[1], a[0], a[1]),
    )


class _UnionFind:
    def __init__(self, size: int) -> None:
        self.parent = list(range(size))

    def find(self, index: int) -> int:
        while self.parent[index] != index:
            self.parent[index] = self.parent[self.parent[index]]
            index = self.parent[index]
        return index

    def union(self, left: int, right: int) -> None:
        left_root = self.find(left)
        right_root = self.find(right)
        if left_root != right_root:
            self.parent[right_root] = left_root


def _clusters(
    segments: list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any]]],
) -> list[list[int]]:
    uf = _UnionFind(len(segments))
    for i in range(len(segments)):
        for j in range(i + 1, len(segments)):
            if _segment_gap(segments[i][1:3], segments[j][1:3]) <= _CLUSTER_GAP_MM:
                uf.union(i, j)
    groups: dict[int, list[int]] = {}
    for index in range(len(segments)):
        groups.setdefault(uf.find(index), []).append(index)
    return list(groups.values())


def _angle(p1: tuple[float, float], p2: tuple[float, float]) -> float:
    return math.atan2(p2[1] - p1[1], p2[0] - p1[0])


def _parallel(a_angle: float, b_angle: float) -> bool:
    delta = abs((a_angle - b_angle + math.pi / 2) % math.pi - math.pi / 2)
    return delta <= _PARALLEL_RAD


def _axis_overlap(
    a: tuple[tuple[float, float], tuple[float, float]],
    b: tuple[tuple[float, float], tuple[float, float]],
) -> float:
    dx = a[1][0] - a[0][0]
    dy = a[1][1] - a[0][1]
    length = math.hypot(dx, dy) or 1.0
    ux, uy = dx / length, dy / length

    def project(segment: tuple[tuple[float, float], tuple[float, float]]) -> tuple[float, float]:
        values = (segment[0][0] * ux + segment[0][1] * uy, segment[1][0] * ux + segment[1][1] * uy)
        return min(values), max(values)

    a0, a1 = project(a)
    b0, b1 = project(b)
    return min(a1, b1) - max(a0, b0)


def _line_distance(
    origin: tuple[float, float],
    direction: tuple[float, float],
    point: tuple[float, float],
) -> float:
    return abs((point[0] - origin[0]) * -direction[1] + (point[1] - origin[1]) * direction[0])


def _cad_layer_name(wall: dict[str, Any]) -> str:
    return str(wall.get("cad_layer") or wall.get("layer") or "")


def _fh_thickness(wall: dict[str, Any]) -> float:
    match = re.search(r"FH-(\d{2,4})", _cad_layer_name(wall), re.I)
    return float(match.group(1)) if match else 0.0


def _layer_preference(wall: dict[str, Any]) -> tuple[int, float, float]:
    """Higher is better: structural FH layers beat generic 墙体 drafting lines."""
    cad = _cad_layer_name(wall)
    fh = _fh_thickness(wall)
    thickness = float(wall.get("thickness") or 0.0)
    if fh > 0:
        return (3, fh, thickness)
    if re.search(r"墙|WALL", cad, re.I):
        return (2, thickness, fh)
    return (1, thickness, fh)


def _resolve_thickness(wall: dict[str, Any], other: dict[str, Any], distance: float) -> float:
    declared = max(
        float(wall.get("thickness") or 0.0),
        float(other.get("thickness") or 0.0),
        _fh_thickness(wall),
        _fh_thickness(other),
    )
    # Coincident / near-coincident multi-layer duplicates: keep declared/FH thickness.
    if distance < 80.0:
        thickness = declared or 120.0
    elif distance <= _DOUBLE_LINE_MAX_MM:
        # True double-line drafting: spacing is the wall thickness, but never
        # thinner than a structural FH mark or thicker than a sane interior wall.
        thickness = max(distance, declared or 0.0)
    else:
        thickness = declared or distance or 120.0
    return round(min(max(thickness, 80.0), _MAX_WALL_THICKNESS_MM), 1)


def _is_plan_wall_angle(p1: tuple[float, float], p2: tuple[float, float]) -> bool:
    """Residential CAD walls are almost always ortho (or 45° chamfer)."""
    angle = abs(math.degrees(_angle(p1, p2))) % 180.0
    for target in (0.0, 45.0, 90.0, 135.0):
        delta = abs(angle - target)
        if min(delta, abs(delta - 180.0)) <= _ORTHO_ANGLE_TOL_DEG:
            return True
    return False


def _filter_non_plan_angles(
    segments: list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any]]],
) -> list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any]]]:
    """Drop leader-like diagonals when the plan is overwhelmingly orthogonal."""
    if len(segments) < 4:
        return segments
    total = sum(_length(p1, p2) for _wid, p1, p2, _wall in segments) or 1.0
    ortho = sum(
        _length(p1, p2)
        for _wid, p1, p2, _wall in segments
        if _is_plan_wall_angle(p1, p2)
    )
    if ortho / total < _ORTHO_DOMINANCE_RATIO:
        return segments
    kept = [
        segment
        for segment in segments
        if _is_plan_wall_angle(segment[1], segment[2])
    ]
    return kept if len(kept) >= 3 else segments


def _stitch_collinear(
    items: list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any], str | None]],
) -> list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any], str | None]]:
    """Join abutting collinear segments so one physical wall is one component."""
    if len(items) < 2:
        return items
    remaining = list(items)
    changed = True
    while changed:
        changed = False
        next_items: list[
            tuple[str, tuple[float, float], tuple[float, float], dict[str, Any], str | None]
        ] = []
        used: set[int] = set()
        for i, (wall_id, p1, p2, wall, partner) in enumerate(remaining):
            if i in used:
                continue
            best_j: int | None = None
            best_pair: tuple[tuple[float, float], tuple[float, float]] | None = None
            this_angle = _angle(p1, p2)
            this_thickness = float(wall.get("thickness") or 120.0)
            for j in range(i + 1, len(remaining)):
                if j in used:
                    continue
                other_id, q1, q2, other_wall, other_partner = remaining[j]
                if not _parallel(this_angle, _angle(q1, q2)):
                    continue
                other_thickness = float(other_wall.get("thickness") or 120.0)
                if abs(this_thickness - other_thickness) > 40.0:
                    continue
                direction = (
                    (p2[0] - p1[0]) / (_length(p1, p2) or 1.0),
                    (p2[1] - p1[1]) / (_length(p1, p2) or 1.0),
                )
                if _line_distance(p1, direction, q1) > 25.0:
                    continue
                # Endpoint proximity: abut or slightly overlap along the axis.
                gap = min(
                    _length(p1, q1),
                    _length(p1, q2),
                    _length(p2, q1),
                    _length(p2, q2),
                )
                overlap = _axis_overlap((p1, p2), (q1, q2))
                if gap > _COLLINEAR_GAP_MM and overlap < 50.0:
                    continue
                start, end, _distance = _centerline((p1, p2), (q1, q2))
                best_j = j
                best_pair = (start, end)
                _ = (other_id, other_partner)
                break
            if best_j is None or best_pair is None:
                next_items.append((wall_id, p1, p2, wall, partner))
                continue
            other_id, q1, q2, other_wall, other_partner = remaining[best_j]
            used.add(best_j)
            start, end = best_pair
            keep_wall = wall if _layer_preference(wall) >= _layer_preference(other_wall) else other_wall
            keep_id = wall_id if keep_wall is wall else other_id
            dropped = other_id if keep_id == wall_id else wall_id
            updated = dict(keep_wall)
            updated["thickness"] = round(
                max(
                    float(wall.get("thickness") or 0.0),
                    float(other_wall.get("thickness") or 0.0),
                ),
                1,
            )
            next_items.append((keep_id, start, end, updated, dropped))
            changed = True
        remaining = next_items
    return remaining


def _centerline(
    a: tuple[tuple[float, float], tuple[float, float]],
    b: tuple[tuple[float, float], tuple[float, float]],
) -> tuple[tuple[float, float], tuple[float, float], float]:
    dx = a[1][0] - a[0][0]
    dy = a[1][1] - a[0][1]
    length = math.hypot(dx, dy) or 1.0
    ux, uy = dx / length, dy / length
    points = (a[0], a[1], b[0], b[1])
    projections = [point[0] * ux + point[1] * uy for point in points]
    normals = [point[0] * -uy + point[1] * ux for point in points]
    start_t, end_t = min(projections), max(projections)
    normal = sum(normals) / len(normals)
    start = (start_t * ux + normal * -uy, start_t * uy + normal * ux)
    end = (end_t * ux + normal * -uy, end_t * uy + normal * ux)
    distance = _line_distance(a[0], (ux, uy), b[0])
    return start, end, distance


def _collapse_double_lines(
    chosen: list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any]]],
) -> list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any], str | None]]:
    """Return segments as (id, p1, p2, wall, dropped_partner_id)."""
    used: set[int] = set()
    merged: list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any], str | None]] = []
    for index, segment in enumerate(chosen):
        if index in used:
            continue
        wall_id, p1, p2, wall = segment
        best: tuple[float, int] | None = None
        this_len = _length(p1, p2)
        this_angle = _angle(p1, p2)
        for other_index in range(index + 1, len(chosen)):
            if other_index in used:
                continue
            other_id, q1, q2, _other = chosen[other_index]
            other_len = _length(q1, q2)
            if not _parallel(this_angle, _angle(q1, q2)):
                continue
            overlap = _axis_overlap((p1, p2), (q1, q2))
            if overlap < max(200.0, 0.45 * min(this_len, other_len)):
                continue
            distance = _line_distance(p1, (
                (p2[0] - p1[0]) / (this_len or 1.0),
                (p2[1] - p1[1]) / (this_len or 1.0),
            ), q1)
            if distance < _DOUBLE_LINE_MIN_MM or distance > _DOUBLE_LINE_MAX_MM:
                continue
            other_thickness = float(_other.get("thickness") or 0.0)
            this_thickness = float(wall.get("thickness") or 0.0)
            # Thin CAD noise beside a thick wall is not a double-line pair; cull later.
            thick = max(
                this_thickness,
                other_thickness,
                _fh_thickness(wall),
                _fh_thickness(_other),
            )
            thin = min(this_thickness or thick, other_thickness or thick)
            if (
                thick >= 100.0
                and thin > 0
                and thin < 0.55 * thick
                and 80.0 <= distance <= thick + 80.0
            ):
                continue
            # Prefer closer partners; break ties toward structural FH layers.
            score = (distance, -_layer_preference(_other)[0])
            prior = (
                None
                if best is None
                else (best[0], -_layer_preference(chosen[best[1]][3])[0])
            )
            if prior is None or score < prior:
                best = (distance, other_index)
                _ = other_id
        if best is None:
            merged.append((wall_id, p1, p2, wall, None))
            continue
        other_index = best[1]
        used.add(other_index)
        other_id, q1, q2, other_wall = chosen[other_index]
        start, end, distance = _centerline((p1, p2), (q1, q2))
        thickness = _resolve_thickness(wall, other_wall, distance)
        # Prefer structural layer identity when merging multi-layer coincidences.
        if _layer_preference(other_wall) > _layer_preference(wall) or (
            _layer_preference(other_wall) == _layer_preference(wall)
            and _length(q1, q2) > this_len
        ):
            updated = dict(other_wall)
            updated["thickness"] = thickness
            if wall.get("cad_layer") and not updated.get("cad_layer"):
                updated["cad_layer"] = wall.get("cad_layer")
            merged.append((other_id, start, end, updated, wall_id))
        else:
            updated = dict(wall)
            updated["thickness"] = thickness
            if other_wall.get("cad_layer") and not updated.get("cad_layer"):
                updated["cad_layer"] = other_wall.get("cad_layer")
            merged.append((wall_id, start, end, updated, other_id))
    return merged


def _cull_redundant_parallels(
    items: list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any], str | None]],
) -> list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any], str | None]]:
    """Drop leftover parallel centerlines that still represent the same physical wall.

    Architectural CAD often draws the same wall on both a drafting layer (0-墙体)
    and a type layer (FH-275). After double-line merge, keep one centerline —
    prefer structural thickness / FH layer, then longer span.
    """
    if len(items) < 2:
        return items
    drop: set[int] = set()
    for i, (wall_id, p1, p2, wall, _partner) in enumerate(items):
        if i in drop:
            continue
        this_len = _length(p1, p2)
        this_angle = _angle(p1, p2)
        this_thickness = float(wall.get("thickness") or 120.0)
        for j in range(i + 1, len(items)):
            if j in drop:
                continue
            other_id, q1, q2, other_wall, _other_partner = items[j]
            other_len = _length(q1, q2)
            if not _parallel(this_angle, _angle(q1, q2)):
                continue
            overlap = _axis_overlap((p1, p2), (q1, q2))
            if overlap < max(150.0, 0.35 * min(this_len, other_len)):
                continue
            direction = (
                (p2[0] - p1[0]) / (this_len or 1.0),
                (p2[1] - p1[1]) / (this_len or 1.0),
            )
            distance = _line_distance(p1, direction, q1)
            other_thickness = float(other_wall.get("thickness") or 120.0)
            half_sum = (this_thickness + other_thickness) / 2.0
            same_layer_family = bool(
                re.search(r"墙|WALL|FH-", _cad_layer_name(wall), re.I)
                and re.search(r"墙|WALL|FH-", _cad_layer_name(other_wall), re.I)
            )
            # Same wall: gap within half-thickness envelope, thin noise beside thick,
            # or multi-layer coincidence still within a typical wall width.
            thin_beside_thick = (
                distance <= max(this_thickness, other_thickness) + 80.0
                and min(this_thickness, other_thickness)
                < 0.55 * max(this_thickness, other_thickness)
            )
            layered_coincidence = same_layer_family and distance <= max(
                120.0, max(this_thickness, other_thickness) * 0.6
            )
            if (
                distance > half_sum + 30.0
                and not thin_beside_thick
                and not layered_coincidence
            ):
                continue
            keep_i = (
                _layer_preference(wall),
                this_thickness,
                this_len,
                wall_id,
            ) >= (
                _layer_preference(other_wall),
                other_thickness,
                other_len,
                other_id,
            )
            drop.add(j if keep_i else i)
            if not keep_i:
                break
    return [item for index, item in enumerate(items) if index not in drop]


def walls_from_interpretation_document(document: dict[str, Any]) -> dict[str, Any]:
    """Turn a source_interpretation wall list into design_model wall payloads."""
    import_id = str(document.get("import_id") or "import_001")
    walls: dict[str, Any] = {}
    raw_walls = document.get("walls")
    if not isinstance(raw_walls, list):
        return walls
    for index, wall in enumerate(raw_walls):
        if not isinstance(wall, dict) or _endpoints(wall.get("path")) is None:
            continue
        wall_id = str(wall.get("wall_id") or wall.get("id") or f"{import_id}_wall_{index + 1:03d}")
        payload = {
            "path": wall["path"],
            "height": float(wall["height"]) if isinstance(wall.get("height"), (int, float)) else None,
            "thickness": float(wall.get("thickness") or 120),
            "alignment": wall.get("alignment") or "center",
            "layer": "Walls",
            "source": {
                "kind": "import_floorplan",
                "import_id": import_id,
                "confidence": float(wall.get("confidence") or 0.7),
            },
        }
        if wall.get("cad_layer"):
            payload["cad_layer"] = wall.get("cad_layer")
        if wall.get("name"):
            payload["name"] = str(wall["name"])
        walls[wall_id] = payload
    return walls


def _source_interpretation_candidates(project_root: Path) -> list[Path]:
    from mcp_server.resources.project_files import imports_path, legacy_imports_path, work_file

    candidates = [work_file(project_root, "source_interpretation.json")]
    for imports_dir in (imports_path(project_root), legacy_imports_path(project_root)):
        if imports_dir.is_dir():
            candidates.extend(sorted(imports_dir.glob("*/extracted/source_interpretation.json")))
    return candidates


def openings_from_interpretation_document(document: dict[str, Any]) -> dict[str, Any]:
    """Turn SI openings list/dict into design_model openings (host_wall required)."""
    import_id = str(document.get("import_id") or "import_001")
    openings: dict[str, Any] = {}
    raw = document.get("openings")
    items: list[tuple[str, dict[str, Any]]] = []
    if isinstance(raw, dict):
        items = [(str(k), v) for k, v in raw.items() if isinstance(v, dict)]
    elif isinstance(raw, list):
        for index, item in enumerate(raw):
            if not isinstance(item, dict):
                continue
            oid = str(
                item.get("opening_id")
                or item.get("id")
                or f"{import_id}_opening_{index + 1:03d}"
            )
            items.append((oid, item))
    for opening_id, opening in items:
        host = opening.get("host_wall")
        if not host:
            continue
        payload = {
            "type": opening.get("type") or "door",
            "host_wall": str(host),
            "offset": float(opening.get("offset") or 0),
            "width": float(opening.get("width") or 900),
            "height": float(opening["height"]) if isinstance(opening.get("height"), (int, float)) else None,
            "sill_height": float(opening.get("sill_height") or 0),
            "source": {
                "kind": "source_interpretation",
                "import_id": import_id,
                "confidence": float(opening.get("confidence") or 0.55),
            },
        }
        if opening.get("name"):
            payload["name"] = str(opening["name"])
        center = opening.get("center") or opening.get("xy") or opening.get("position")
        if isinstance(center, (list, tuple)) and len(center) >= 2:
            try:
                payload["center"] = [float(center[0]), float(center[1]), 0.0]
            except (TypeError, ValueError):
                pass
        openings[opening_id] = payload

    # Backfill centers from door_geometry when older SI lacked them.
    if any("center" not in op for op in openings.values()):
        door_geoms = document.get("door_geometry")
        if isinstance(door_geoms, list):
            unused = []
            for geom in door_geoms:
                if not isinstance(geom, dict):
                    continue
                path = geom.get("path")
                if not isinstance(path, list) or len(path) < 2:
                    continue
                try:
                    mx = (float(path[0][0]) + float(path[1][0])) / 2.0
                    my = (float(path[0][1]) + float(path[1][1])) / 2.0
                except (TypeError, ValueError, IndexError):
                    continue
                unused.append((mx, my, float(geom.get("length_mm") or 900)))
            for opening in openings.values():
                if "center" in opening or not unused:
                    continue
                mx, my, length = unused.pop(0)
                opening["center"] = [round(mx, 1), round(my, 1), 0.0]
                if not opening.get("width"):
                    opening["width"] = max(600.0, min(1200.0, length))
    return openings


def _wall_is_human_locked(wall: dict[str, Any]) -> bool:
    if wall.get("locked") is True:
        return True
    origin = str(wall.get("origin") or "")
    source = wall.get("source")
    if isinstance(source, dict):
        origin = origin or str(source.get("origin") or "")
    if origin in {"designer_correction", "human", "manual"}:
        return True
    return str(wall.get("last_modified_by") or "") in {"designer", "user", "human"}


def prefer_richer_import_walls(project_root: Path, walls: dict[str, Any]) -> dict[str, Any]:
    """Use on-disk source_interpretation when it has more wall segments than design_model.

    design_model often keeps a coarse 6×4 shell (or is empty after init). The
    interpretation file from Toolman vector parse is the fuller geometry and
    must win by segment count so execute_project_model does not replay the shell.
    Human-locked / designer-corrected walls stay authoritative.
    """
    imported = [wall for wall in walls.values() if isinstance(wall, dict) and _is_import_wall(wall)]
    if any(_wall_is_human_locked(wall) for wall in imported):
        return walls
    active_import_ids = {
        str(wall.get("source", {}).get("import_id"))
        for wall in imported
        if isinstance(wall.get("source"), dict) and wall.get("source", {}).get("import_id")
    }
    if len(active_import_ids) > 1:
        # Multiple import generations in current truth are ambiguous. Do not
        # substitute any sidecar interpretation; the model itself remains the
        # only explicit input until an active generation is selected.
        return walls
    from mcp_server.resources.project_files import import_session_path, work_file

    current_handoff = work_file(project_root, "source_interpretation.json")
    if active_import_ids:
        active_import_id = next(iter(active_import_ids))
        active_import_handoff = (
            import_session_path(project_root, active_import_id)
            / "extracted"
            / "source_interpretation.json"
        )
        candidates = [
            active_import_handoff if active_import_handoff.is_file() else current_handoff
        ]
    else:
        candidates = [current_handoff]
    best: dict[str, Any] | None = None
    best_count = len(imported)
    for path in candidates:
        if not path.is_file():
            continue
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(document, dict):
            continue
        document_import_id = str(document.get("import_id") or "")
        # Never let an older import session replace the active design truth merely
        # because its interpretation contains more wall segments. With imported
        # walls present, only their own import_id is eligible. With no active
        # imported truth, only the current desktop handoff is eligible; archived
        # imports are evidence, not implicit execution input.
        if active_import_ids:
            if document_import_id not in active_import_ids:
                continue
        loaded = walls_from_interpretation_document(document)
        if len(loaded) > best_count and len(loaded) >= 4:
            best = loaded
            best_count = len(loaded)
    if best is None:
        return walls
    kept = {
        wall_id: wall
        for wall_id, wall in walls.items()
        if not (isinstance(wall, dict) and _is_import_wall(wall))
    }
    kept.update(best)
    return kept


def prefer_richer_import_openings(
    project_root: Path,
    openings: dict[str, Any],
    walls: dict[str, Any],
) -> dict[str, Any]:
    """Merge hosted openings from SI when design_model openings are empty/thinner."""
    current = openings if isinstance(openings, dict) else {}
    hosted_current = sum(
        1
        for item in current.values()
        if isinstance(item, dict) and item.get("host_wall") in walls
    )
    best: dict[str, Any] | None = None
    best_count = hosted_current
    best_raw: dict[str, Any] | None = None
    for path in _source_interpretation_candidates(project_root):
        if not path.is_file():
            continue
        try:
            document = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(document, dict):
            continue
        loaded = openings_from_interpretation_document(document)
        # Prefer hosts that still exist; keep raw for re-host after cull.
        filtered = {
            oid: op
            for oid, op in loaded.items()
            if isinstance(op, dict) and op.get("host_wall") in walls
        }
        if len(filtered) > best_count:
            best = filtered
            best_count = len(filtered)
        if best_raw is None and loaded:
            best_raw = loaded
        elif loaded and len(loaded) > len(best_raw or {}):
            best_raw = loaded
    if best is not None:
        merged = dict(current)
        merged.update(best)
        return merged
    # Design-model hosts that already sit on current walls stay authoritative.
    # Generation may have repaired a wrong source host; the raw interpretation
    # must not write that host back during execute.
    if hosted_current > 0:
        return current
    # Hosts were culled with wall ids — reattach SI openings onto nearest survivors.
    if best_raw:
        si_walls: dict[str, Any] = {}
        for path in _source_interpretation_candidates(project_root):
            if not path.is_file():
                continue
            try:
                document = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(document, dict):
                si_walls = walls_from_interpretation_document(document)
                if si_walls:
                    break
        return rehost_openings_to_nearest_walls(
            best_raw, walls, prior_walls=si_walls
        )
    return current


def _wall_centerline(
    wall: dict[str, Any],
) -> tuple[float, float, float, float, float] | None:
    path = wall.get("path")
    if not isinstance(path, list) or len(path) < 2:
        return None
    try:
        x1, y1 = float(path[0][0]), float(path[0][1])
        x2, y2 = float(path[1][0]), float(path[1][1])
    except (TypeError, ValueError, IndexError):
        return None
    length = math.hypot(x2 - x1, y2 - y1)
    if length < 1e-6:
        return None
    return x1, y1, x2, y2, length


def rehost_openings_to_nearest_walls(
    openings: dict[str, Any],
    walls: dict[str, Any],
    *,
    prior_walls: dict[str, Any] | None = None,
    max_dist_mm: float = 900.0,
) -> dict[str, Any]:
    """Map openings onto nearest remaining wall centerlines after collapse/cull."""
    if not isinstance(openings, dict) or not isinstance(walls, dict) or not walls:
        return openings if isinstance(openings, dict) else {}

    wall_geoms: list[tuple[str, float, float, float, float, float]] = []
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        geom = _wall_centerline(wall)
        if geom is None:
            continue
        wall_geoms.append((wall_id, *geom))

    prior = prior_walls if isinstance(prior_walls, dict) else {}
    rehosted: dict[str, Any] = {}
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            continue
        host = str(opening.get("host_wall") or "")
        if host in walls:
            rehosted[opening_id] = opening
            continue
        width = float(opening.get("width") or 900)
        offset = float(opening.get("offset") or 0)
        hx = hy = None
        hint = opening.get("position") or opening.get("center") or opening.get("xy")
        if isinstance(hint, (list, tuple)) and len(hint) >= 2:
            try:
                hx, hy = float(hint[0]), float(hint[1])
            except (TypeError, ValueError):
                hx = hy = None
        if hx is None and host in prior:
            geom = _wall_centerline(prior[host])
            if geom is not None:
                x1, y1, x2, y2, length = geom
                t = min(1.0, max(0.0, (offset + width / 2.0) / length))
                hx = x1 + t * (x2 - x1)
                hy = y1 + t * (y2 - y1)
        if hx is None:
            moved = dict(opening)
            moved["unhosted_after_cull"] = True
            rehosted[opening_id] = moved
            continue
        ranked: list[tuple[float, str, float]] = []
        for wall_id, x1, y1, x2, y2, length in wall_geoms:
            dx, dy = x2 - x1, y2 - y1
            t = ((hx - x1) * dx + (hy - y1) * dy) / (length * length)
            t = max(0.0, min(1.0, t))
            px, py = x1 + t * dx, y1 + t * dy
            dist = math.hypot(hx - px, hy - py)
            if dist > max_dist_mm:
                continue
            new_offset = max(
                0.0, min(max(0.0, length - width), t * length - width / 2.0)
            )
            ranked.append((dist, wall_id, new_offset))
        ranked.sort(key=lambda item: item[0])
        if not ranked:
            moved = dict(opening)
            moved["unhosted_after_cull"] = True
            rehosted[opening_id] = moved
            continue
        if len(ranked) > 1 and (ranked[1][0] - ranked[0][0]) <= 80.0:
            moved = dict(opening)
            moved["unhosted_after_cull"] = True
            moved["needs_confirmation"] = True
            moved["host_status"] = "ambiguous"
            moved["host_candidates"] = [item[1] for item in ranked[:3]]
            rehosted[opening_id] = moved
            continue
        moved = dict(opening)
        moved["host_wall"] = ranked[0][1]
        moved["offset"] = round(ranked[0][2], 1)
        moved["rehosted_after_cull"] = True
        moved["host_status"] = "hosted"
        rehosted[opening_id] = moved
    return rehosted


def _path_length(path: Any) -> float:
    if not isinstance(path, list) or len(path) < 2:
        return 0.0
    total = 0.0
    for start, end in zip(path, path[1:]):
        try:
            total += math.hypot(float(end[0]) - float(start[0]), float(end[1]) - float(start[1]))
        except (TypeError, ValueError, IndexError):
            return 0.0
    return total


def extend_hosts_to_fit_openings(
    walls: dict[str, Any],
    openings: dict[str, Any] | None = None,
    *,
    max_extend_mm: float = 200.0,
    tolerance: float = 1.0,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Grow a host just enough that a source opening still fits after corner trim.

    Butt alignment can pull a wall end through a door or window that starts at
    that end. Clipping the opening then loses the drawing width.
    """
    openings = openings if isinstance(openings, dict) else {}
    if not isinstance(walls, dict):
        return walls, openings
    start_extend: dict[str, float] = {}
    end_extend: dict[str, float] = {}
    for opening in openings.values():
        if not isinstance(opening, dict):
            continue
        host = str(opening.get("host_wall") or "")
        wall = walls.get(host)
        ends = _endpoints(wall.get("path")) if isinstance(wall, dict) else None
        if ends is None:
            continue
        length = _length(*ends)
        try:
            offset = float(opening.get("offset") or 0.0)
            width = float(opening.get("width") or 0.0)
        except (TypeError, ValueError):
            continue
        if width <= 0 or length <= tolerance:
            continue
        if offset < -tolerance:
            start_extend[host] = max(start_extend.get(host, 0.0), -offset)
        overflow = offset + width - length
        if overflow > tolerance:
            end_extend[host] = max(end_extend.get(host, 0.0), overflow)
    if not start_extend and not end_extend:
        return walls, openings

    next_walls = dict(walls)
    start_shift: dict[str, float] = {}
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        grow_start = min(max_extend_mm, start_extend.get(wall_id, 0.0))
        grow_end = min(max_extend_mm, end_extend.get(wall_id, 0.0))
        if grow_start <= tolerance and grow_end <= tolerance:
            continue
        ends = _endpoints(wall.get("path"))
        if ends is None:
            continue
        (x0, y0), (x1, y1) = ends
        length = _length((x0, y0), (x1, y1))
        if length <= tolerance:
            continue
        ux, uy = (x1 - x0) / length, (y1 - y0) / length
        # Growing into a neighbouring wall stacks the opening's sill and header
        # inside that wall; the opening is narrowed to the face instead.
        if grow_start > tolerance:
            grow_start = _free_run(walls, wall_id, (x0, y0), (-ux, -uy), grow_start)
        if grow_end > tolerance:
            grow_end = _free_run(walls, wall_id, (x1, y1), (ux, uy), grow_end)
        if grow_start <= tolerance and grow_end <= tolerance:
            continue
        path = [list(point) if isinstance(point, (list, tuple)) else point for point in wall.get("path") or []]
        if len(path) < 2:
            continue
        if grow_start > tolerance:
            path[0] = [x0 - ux * grow_start, y0 - uy * grow_start, path[0][2] if len(path[0]) > 2 else 0.0]
            start_shift[wall_id] = grow_start
        if grow_end > tolerance:
            path[-1] = [x1 + ux * grow_end, y1 + uy * grow_end, path[-1][2] if len(path[-1]) > 2 else 0.0]
        updated = dict(wall)
        updated["path"] = path
        held = []
        if grow_start > tolerance:
            held.append("start")
        if grow_end > tolerance:
            held.append("end")
        source = dict(updated["source"]) if isinstance(updated.get("source"), dict) else {}
        previous = source.get("opening_fit_ends") if isinstance(source.get("opening_fit_ends"), list) else []
        source["opening_fit_ends"] = list(dict.fromkeys([*previous, *held]))
        updated["source"] = source
        updated["opening_fit_ends"] = source["opening_fit_ends"]
        next_walls[wall_id] = updated

    next_openings = {}
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            next_openings[opening_id] = opening
            continue
        host = str(opening.get("host_wall") or "")
        shift = start_shift.get(host, 0.0)
        offset = float(opening.get("offset") or 0.0) + shift
        width = float(opening.get("width") or 0.0)
        host_ends = _endpoints(next_walls[host].get("path")) if isinstance(next_walls.get(host), dict) else None
        host_length = _length(*host_ends) if host_ends is not None else None
        if host not in start_extend and host not in end_extend:
            next_openings[opening_id] = opening
            continue
        if offset < 0:
            width += offset
            offset = 0.0
        if host_length is not None and offset + width > host_length:
            width = host_length - offset
        if width <= tolerance:
            next_openings[opening_id] = opening
            continue
        moved = dict(opening)
        moved["offset"] = round(offset, 1)
        moved["width"] = round(width, 1)
        next_openings[opening_id] = moved
    return next_walls, next_openings


def _inside_wall_body(wall: dict[str, Any], point: tuple[float, float], margin: float = 0.5) -> bool:
    from mcp_server.tools.wall_solid_geometry import wall_offsets

    ends = _endpoints(wall.get("path"))
    if ends is None:
        return False
    (ax, ay), (bx, by) = ends
    length = _length((ax, ay), (bx, by))
    if length <= 1e-9:
        return False
    try:
        left, right = wall_offsets(float(wall.get("thickness") or 0), wall.get("alignment"))
    except (TypeError, ValueError):
        return False
    vx, vy = (bx - ax) / length, (by - ay) / length
    dx, dy = point[0] - ax, point[1] - ay
    along = dx * vx + dy * vy
    across = -dx * vy + dy * vx
    return margin < along < length - margin and -right + margin < across < left - margin


def _free_run(
    walls: dict[str, Any],
    host_id: str,
    end: tuple[float, float],
    outward: tuple[float, float],
    wanted: float,
) -> float:
    """How far a wall end can grow before it enters another wall's body."""
    others = [wall for wall_id, wall in walls.items() if wall_id != host_id and isinstance(wall, dict)]
    step = 1.0
    run = 0.0
    while run + step <= wanted + 1e-9:
        probe = (end[0] + outward[0] * (run + step), end[1] + outward[1] * (run + step))
        if any(_inside_wall_body(wall, probe) for wall in others):
            break
        run += step
    return run


def absorb_short_opening_piers(
    walls: dict[str, Any],
    openings: dict[str, Any] | None = None,
    *,
    min_pier_mm: float = 20.0,
) -> dict[str, Any]:
    """Widen an opening through a leftover sliver shorter than 20mm.

    A 10mm pier cannot be built. A 40mm return beside a door is a real wall
    piece, and widening the door to consume it changes the drawing width.
    """
    openings = openings if isinstance(openings, dict) else {}
    if not isinstance(walls, dict):
        return openings
    by_host: dict[str, list[str]] = {}
    for opening_id, opening in openings.items():
        if isinstance(opening, dict) and opening.get("host_wall") in walls:
            by_host.setdefault(str(opening.get("host_wall")), []).append(opening_id)
    resolved = dict(openings)
    for host, opening_ids in by_host.items():
        length = _path_length(walls[host].get("path"))
        ordered = sorted(
            opening_ids,
            key=lambda opening_id: float(resolved[opening_id].get("offset") or 0.0),
        )
        for index, opening_id in enumerate(ordered):
            opening = dict(resolved[opening_id])
            try:
                offset = float(opening.get("offset") or 0.0)
                width = float(opening.get("width") or 0.0)
            except (TypeError, ValueError):
                continue
            if index == 0 and 0.0 < offset < min_pier_mm:
                width += offset
                offset = 0.0
            end = offset + width
            next_start = length
            if index + 1 < len(ordered):
                next_start = float(resolved[ordered[index + 1]].get("offset") or length)
            gap = next_start - end
            if 0.0 < gap < min_pier_mm:
                width += gap
            if offset != float(opening.get("offset") or 0.0) or width != float(opening.get("width") or 0.0):
                opening["offset"] = round(offset, 1)
                opening["width"] = round(width, 1)
                resolved[opening_id] = opening
    return resolved


def resolve_hosted_opening_overlaps(
    openings: dict[str, Any],
    walls: dict[str, Any],
    *,
    min_opening_width: float = 300.0,
    tolerance: float = 1.0,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Clip openings to their host and drop duplicates that the bridge would reject.

    Double-line CAD walls yield one door per wall face. After the faces merge
    into one wall, both doors land on the same span; SketchUp refuses
    overlapping openings and rolls the whole batch back.
    """
    if not isinstance(openings, dict) or not isinstance(walls, dict):
        return openings if isinstance(openings, dict) else {}, {"status": "unchanged"}

    resolved = dict(openings)
    adjusted: list[dict[str, Any]] = []
    removed: list[dict[str, Any]] = []
    by_host: dict[str, list[str]] = {}
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            continue
        host = str(opening.get("host_wall") or "")
        if host in walls and not opening.get("unhosted_after_cull"):
            by_host.setdefault(host, []).append(opening_id)

    def _priority(opening_id: str) -> tuple:
        opening = openings[opening_id]
        source = opening.get("source") if isinstance(opening.get("source"), dict) else {}
        return (
            0 if str(opening.get("type") or "") == "door" else 1,
            -float(source.get("confidence") or 0.0),
            -float(opening.get("width") or 0.0),
            float(opening.get("offset") or 0.0),
            opening_id,
        )

    for host, opening_ids in sorted(by_host.items()):
        length = _path_length(walls[host].get("path"))
        if length <= tolerance:
            continue
        accepted: list[tuple[float, float]] = []
        for opening_id in sorted(opening_ids, key=_priority):
            opening = dict(openings[opening_id])
            try:
                offset = float(opening.get("offset") or 0.0)
                width = float(opening.get("width") or 0.0)
            except (TypeError, ValueError):
                continue
            start = max(0.0, offset)
            end = min(length, offset + width)
            spans = [(start, end)]
            for taken_start, taken_end in sorted(accepted):
                next_spans: list[tuple[float, float]] = []
                for span_start, span_end in spans:
                    if taken_end <= span_start + tolerance or taken_start >= span_end - tolerance:
                        next_spans.append((span_start, span_end))
                        continue
                    if taken_start - span_start > tolerance:
                        next_spans.append((span_start, taken_start))
                    if span_end - taken_end > tolerance:
                        next_spans.append((taken_end, span_end))
                spans = next_spans
            spans = [span for span in spans if span[1] - span[0] >= min_opening_width]
            if not spans:
                resolved.pop(opening_id, None)
                removed.append(
                    {
                        "opening_id": opening_id,
                        "host_wall": host,
                        "reason": "overlaps another opening on the same wall or does not fit the wall",
                    }
                )
                continue
            chosen_start, chosen_end = max(spans, key=lambda span: (span[1] - span[0], -abs(span[0] - start)))
            if abs(chosen_start - offset) > tolerance or abs((chosen_end - chosen_start) - width) > tolerance:
                opening["offset"] = round(chosen_start, 1)
                opening["width"] = round(chosen_end - chosen_start, 1)
                adjusted.append(
                    {
                        "opening_id": opening_id,
                        "host_wall": host,
                        "from": {"offset": offset, "width": width},
                        "to": {"offset": opening["offset"], "width": opening["width"]},
                    }
                )
            resolved[opening_id] = opening
            accepted.append((chosen_start, chosen_end))

    return resolved, {
        "status": "normalized" if adjusted or removed else "unchanged",
        "adjusted_openings": adjusted,
        "removed_openings": removed,
    }


def normalize_imported_wall_layout(
    walls: dict[str, Any],
    openings: dict[str, Any] | None = None,
    rebase_out: dict[str, float] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Keep one imported plan copy and place it at the local origin.

    Non-import walls are left untouched. Fewer than four import walls is not
    a multi-copy sheet, so the input is returned as-is.
    """
    openings = openings or {}
    if rebase_out is not None:
        rebase_out["origin_x"] = 0.0
        rebase_out["origin_y"] = 0.0
    imported_ids = [wall_id for wall_id, wall in walls.items() if isinstance(wall, dict) and _is_import_wall(wall)]
    if len(imported_ids) < 4:
        return walls, openings

    segments: list[tuple[str, tuple[float, float], tuple[float, float], dict[str, Any]]] = []
    for wall_id in imported_ids:
        wall = walls[wall_id]
        ends = _endpoints(wall.get("path"))
        if ends is None:
            continue
        if _length(ends[0], ends[1]) < _MIN_SEGMENT_MM:
            continue
        segments.append((wall_id, ends[0], ends[1], wall))
    if len(segments) < 4:
        return walls, openings

    groups = _clusters(segments)
    def group_length(indexes: list[int]) -> float:
        return sum(_length(segments[index][1], segments[index][2]) for index in indexes)

    chosen_indexes = max(groups, key=lambda indexes: (group_length(indexes), len(indexes)))
    chosen = [segments[index] for index in chosen_indexes]
    chosen = _filter_non_plan_angles(chosen)
    collapsed = _collapse_double_lines(chosen)
    collapsed = _cull_redundant_parallels(collapsed)
    collapsed = _stitch_collinear(collapsed)
    collapsed = _cull_redundant_parallels(collapsed)
    collapsed = [
        item
        for item in collapsed
        if _length(item[1], item[2]) >= _MIN_SEGMENT_MM
    ]
    if len(collapsed) < 3:
        return walls, openings

    xs = [point[0] for item in collapsed for point in item[1:3]]
    ys = [point[1] for item in collapsed for point in item[1:3]]
    min_x, min_y = min(xs), min(ys)
    rebase = min_x > _REBASE_MARGIN_MM or min_y > _REBASE_MARGIN_MM or min_x < -_REBASE_MARGIN_MM or min_y < -_REBASE_MARGIN_MM
    origin_x = min_x if rebase else 0.0
    origin_y = min_y if rebase else 0.0
    if rebase_out is not None:
        rebase_out["origin_x"] = float(origin_x)
        rebase_out["origin_y"] = float(origin_y)

    kept: dict[str, Any] = {}
    dropped_to_kept: dict[str, str] = {}
    for wall_id, p1, p2, wall, partner in collapsed:
        path = [
            [round(p1[0] - origin_x, 1), round(p1[1] - origin_y, 1), 0.0],
            [round(p2[0] - origin_x, 1), round(p2[1] - origin_y, 1), 0.0],
        ]
        updated = dict(wall)
        updated["path"] = path
        kept[wall_id] = updated
        if partner:
            dropped_to_kept[partner] = wall_id
    for wall_id in imported_ids:
        if wall_id not in kept and wall_id not in dropped_to_kept:
            dropped_to_kept[wall_id] = ""

    normalized = {wall_id: wall for wall_id, wall in walls.items() if wall_id not in imported_ids}
    normalized.update(kept)
    # Orthogonal L/T: short edge butts long face; diagonals unchanged.
    normalized = align_orthogonal_wall_butts_stable(normalized)
    before_corners = normalized
    normalized = close_orthogonal_l_corners(normalized)

    next_openings: dict[str, Any] = {}
    orphan_openings: dict[str, Any] = {}
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            next_openings[opening_id] = opening
            continue
        host = opening.get("host_wall")
        if not isinstance(host, str) or host not in dropped_to_kept:
            next_openings[opening_id] = opening
            continue
        target = dropped_to_kept[host]
        if not target:
            # Host culled — keep for geometric rehost in rebased coordinates.
            orphan_openings[opening_id] = opening
            continue
        moved = dict(opening)
        moved["host_wall"] = target
        next_openings[opening_id] = moved

    if orphan_openings:
        # Rebase opening centers into the kept plan frame, then snap to walls.
        rebased_orphans: dict[str, Any] = {}
        for opening_id, opening in orphan_openings.items():
            moved = dict(opening)
            center = opening.get("center")
            hx = hy = None
            if isinstance(center, (list, tuple)) and len(center) >= 2:
                try:
                    hx = float(center[0]) - origin_x
                    hy = float(center[1]) - origin_y
                except (TypeError, ValueError):
                    hx = hy = None
            if hx is None:
                host = opening.get("host_wall")
                raw = walls.get(host) if isinstance(host, str) else None
                ends = _endpoints(raw.get("path")) if isinstance(raw, dict) else None
                if ends is not None:
                    width = float(opening.get("width") or 900)
                    offset = float(opening.get("offset") or 0)
                    x1, y1 = ends[0]
                    x2, y2 = ends[1]
                    length = _length(ends[0], ends[1])
                    t = min(1.0, max(0.0, (offset + width / 2.0) / max(length, 1.0)))
                    hx = x1 + t * (x2 - x1) - origin_x
                    hy = y1 + t * (y2 - y1) - origin_y
            if hx is not None and hy is not None:
                moved["center"] = [round(hx, 1), round(hy, 1), 0.0]
            rebased_orphans[opening_id] = moved
        recovered = rehost_openings_to_nearest_walls(
            rebased_orphans,
            normalized,
            prior_walls=None,
            max_dist_mm=1500.0,
        )
        # Keep only openings that landed on a kept wall (other plan copies drop).
        for opening_id, opening in recovered.items():
            if isinstance(opening, dict) and opening.get("host_wall") in normalized:
                next_openings[opening_id] = opening

    normalized, next_openings = drop_thickness_spanning_stubs(normalized, next_openings)
    next_openings = shift_openings_for_moved_wall_starts(before_corners, normalized, next_openings)
    return normalized, next_openings


_BUTT_PARALLEL_RAD = math.radians(8.0)
_BUTT_PERP_RAD = math.radians(20.0)  # |angle-90| within this → orthogonal join
_BUTT_ENDPOINT_TOL_MM = 80.0
# After dual-end butt trim, allow short nibs (door jambs); do not use _MIN_SEGMENT_MM.
_BUTT_MIN_REMAINING_MM = 1.0
# CAD often emits a short segment that only spans a host wall's thickness.
_STUB_LENGTH_OVER_HOST_MM = 5.0
_STUB_POINT_IN_HOST_EPS_MM = 2.0


def collapse_and_cull_walls(walls: dict[str, Any]) -> dict[str, Any]:
    """Always merge CAD double-lines / layered parallels, even for a single plan.

    ``normalize_imported_wall_layout`` may early-return the raw sheet (too few
    import walls, failed cluster, etc.). Execute still needs this pass so
    SketchUp does not receive two thick solids for one physical wall.
    """
    if not isinstance(walls, dict) or len(walls) < 2:
        return walls

    segments: list[
        tuple[str, tuple[float, float], tuple[float, float], dict[str, Any]]
    ] = []
    passthrough: dict[str, Any] = {}
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            passthrough[wall_id] = wall
            continue
        ends = _endpoints(wall.get("path"))
        if ends is None:
            passthrough[wall_id] = wall
            continue
        if _length(ends[0], ends[1]) < _MIN_SEGMENT_MM:
            passthrough[wall_id] = wall
            continue
        segments.append((wall_id, ends[0], ends[1], wall))
    if len(segments) < 2:
        return walls

    collapsed = _collapse_double_lines(segments)
    collapsed = _cull_redundant_parallels(collapsed)
    collapsed = _stitch_collinear(collapsed)
    collapsed = _cull_redundant_parallels(collapsed)
    collapsed = [
        item
        for item in collapsed
        if _length(item[1], item[2]) >= _MIN_SEGMENT_MM
    ]
    if len(collapsed) < 1:
        return walls

    kept: dict[str, Any] = dict(passthrough)
    for wall_id, p1, p2, wall, _partner in collapsed:
        updated = dict(wall)
        z0 = 0.0
        z1 = 0.0
        path = wall.get("path")
        if isinstance(path, list) and path:
            if isinstance(path[0], (list, tuple)) and len(path[0]) > 2:
                z0 = float(path[0][2] or 0)
            if isinstance(path[-1], (list, tuple)) and len(path[-1]) > 2:
                z1 = float(path[-1][2] or 0)
            else:
                z1 = z0
        updated["path"] = [
            [round(p1[0], 1), round(p1[1], 1), z0],
            [round(p2[0], 1), round(p2[1], 1), z1],
        ]
        kept[wall_id] = updated
    return kept


def dedupe_parallel_wall_solids(
    walls: dict[str, Any],
    openings: dict[str, Any] | None = None,
    *,
    min_depth_mm: float = 8.0,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Drop parallel walls whose solid footprints still interpenetrate.

    CAD double-lines often survive centerline heuristics when each line already
    carries full wall thickness. Solid overlap is the ground truth for SketchUp.
    """
    from mcp_server.tools.wall_solid_geometry import (
        heights_overlap,
        overlap_depth_mm,
        polygons_overlap,
        wall_footprint,
    )

    openings = openings if isinstance(openings, dict) else {}
    if not isinstance(walls, dict) or len(walls) < 2:
        return walls, openings

    records: list[dict[str, Any]] = []
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        ends = _endpoints(wall.get("path"))
        if ends is None:
            continue
        start, end = ends
        length = _length(start, end)
        if length < 1e-6:
            continue
        dx = end[0] - start[0]
        dy = end[1] - start[1]
        try:
            thickness = float(wall.get("thickness") or 0)
        except (TypeError, ValueError):
            thickness = 0.0
        records.append(
            {
                "wall_id": wall_id,
                "wall": wall,
                "start": start,
                "end": end,
                "length": length,
                "thickness": thickness,
                "angle": _angle(start, end),
                "direction": (dx / length, dy / length),
            }
        )

    drop_ids: set[str] = set()
    drop_host: dict[str, str] = {}
    for i, left in enumerate(records):
        if left["wall_id"] in drop_ids:
            continue
        poly_a = wall_footprint(left["wall"])
        if poly_a is None:
            continue
        for j in range(i + 1, len(records)):
            right = records[j]
            if right["wall_id"] in drop_ids:
                continue
            if not _parallel(left["angle"], right["angle"]):
                continue
            overlap = _axis_overlap(
                (left["start"], left["end"]),
                (right["start"], right["end"]),
            )
            if overlap < max(120.0, 0.3 * min(left["length"], right["length"])):
                continue
            if not heights_overlap(left["wall"], right["wall"]):
                continue
            poly_b = wall_footprint(right["wall"])
            if poly_b is None:
                continue
            if not polygons_overlap(poly_a, poly_b, eps=1e-3):
                continue
            depth = overlap_depth_mm(poly_a, poly_b)
            if depth <= min_depth_mm:
                continue
            shorter, longer = (left, right) if left["length"] <= right["length"] else (right, left)
            shorter_covered = overlap >= 0.8 * shorter["length"]
            both_covered = overlap >= 0.8 * left["length"] and overlap >= 0.8 * right["length"]
            # A short parallel solid sitting on part of a long wall is not the
            # same wall. Dropping the long wall opens the shell; drop the short
            # one only when it mostly lies on the long wall.
            if shorter_covered and longer["length"] >= 1.5 * shorter["length"]:
                loser = shorter
                winner = longer
            elif both_covered:
                keep_left = (
                    _layer_preference(left["wall"]),
                    left["thickness"],
                    left["length"],
                    left["wall_id"],
                ) >= (
                    _layer_preference(right["wall"]),
                    right["thickness"],
                    right["length"],
                    right["wall_id"],
                )
                loser = right if keep_left else left
                winner = left if keep_left else right
            else:
                continue
            drop_ids.add(loser["wall_id"])
            drop_host[loser["wall_id"]] = winner["wall_id"]
            if loser is left:
                break

    if not drop_ids:
        return walls, openings

    kept = {
        wall_id: wall
        for wall_id, wall in walls.items()
        if wall_id not in drop_ids
    }
    next_openings: dict[str, Any] = {}
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            next_openings[opening_id] = opening
            continue
        host = opening.get("host_wall")
        if isinstance(host, str) and host in drop_host:
            moved = dict(opening)
            moved["host_wall"] = drop_host[host]
            next_openings[opening_id] = moved
        elif isinstance(host, str) and host in drop_ids:
            continue
        else:
            next_openings[opening_id] = opening
    return kept, next_openings


def drop_degenerate_walls(
    walls: dict[str, Any],
    openings: dict[str, Any] | None = None,
    *,
    min_length_mm: float = 50.0,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Drop walls that collapsed to a point. SketchUp cannot build them, and verify then fails."""
    openings = openings if isinstance(openings, dict) else {}
    if not isinstance(walls, dict):
        return walls, openings
    kept: dict[str, Any] = {}
    dropped: set[str] = set()
    for wall_id, wall in walls.items():
        ends = _endpoints(wall.get("path")) if isinstance(wall, dict) else None
        if ends is None or _length(*ends) < min_length_mm:
            dropped.add(wall_id)
            continue
        kept[wall_id] = wall
    if not dropped:
        return walls, openings
    next_openings = {
        opening_id: opening
        for opening_id, opening in openings.items()
        if not (isinstance(opening, dict) and str(opening.get("host_wall") or "") in dropped)
    }
    return kept, next_openings


def drop_thickness_spanning_stubs(
    walls: dict[str, Any],
    openings: dict[str, Any] | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Drop short walls whose entire centerline sits inside a longer host wall.

    Import sheets often encode wall thickness as a separate orthogonal stub
    (length ≈ host.thickness). Those stubs cannot be butt-trimmed and falsely
    fail solid-overlap QA as junction_untrimmed.
    """
    from mcp_server.tools.wall_solid_geometry import point_in_polygon, wall_footprint

    openings = openings if isinstance(openings, dict) else {}
    if not isinstance(walls, dict) or len(walls) < 2:
        return walls, openings

    records: list[dict[str, Any]] = []
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        ends = _endpoints(wall.get("path"))
        if ends is None:
            continue
        start, end = ends
        length = _length(start, end)
        if length < 1e-6:
            continue
        try:
            thickness = float(wall.get("thickness") or 0)
        except (TypeError, ValueError):
            thickness = 0.0
        records.append(
            {
                "wall_id": wall_id,
                "wall": wall,
                "start": start,
                "end": end,
                "length": length,
                "thickness": thickness,
            }
        )

    drop_ids: set[str] = set()
    drop_host: dict[str, str] = {}
    for short in records:
        if short["wall_id"] in drop_ids:
            continue
        for host in records:
            if host["wall_id"] == short["wall_id"] or host["wall_id"] in drop_ids:
                continue
            if short["length"] > host["length"] - 1.0:
                continue
            if short["length"] > host["thickness"] + _STUB_LENGTH_OVER_HOST_MM:
                continue
            footprint = wall_footprint(host["wall"])
            if footprint is None:
                continue
            if not point_in_polygon(
                short["start"],
                footprint,
                eps=_STUB_POINT_IN_HOST_EPS_MM,
            ):
                continue
            if not point_in_polygon(
                short["end"],
                footprint,
                eps=_STUB_POINT_IN_HOST_EPS_MM,
            ):
                continue
            drop_ids.add(short["wall_id"])
            drop_host[short["wall_id"]] = host["wall_id"]
            break

    # Some CAD wall layers are drawn as closed wall outlines. Their short
    # perpendicular end caps connect the two long parallel faces and are not
    # independent wall centerlines. Drop only caps whose endpoints coincide
    # with endpoints of a parallel pair and whose length matches the pair gap.
    opening_hosts = {
        str(opening.get("host_wall"))
        for opening in openings.values()
        if isinstance(opening, dict) and opening.get("host_wall")
    }
    for cap in records:
        cap_id = cap["wall_id"]
        if cap_id in drop_ids or cap_id in opening_hosts:
            continue
        if cap["length"] > max(300.0, cap["thickness"] * 1.5):
            continue
        cdx = cap["end"][0] - cap["start"][0]
        cdy = cap["end"][1] - cap["start"][1]
        cap_len = cap["length"]
        cu = (cdx / cap_len, cdy / cap_len)
        neighbors = [
            item
            for item in records
            if item["wall_id"] != cap_id
            and item["wall_id"] not in drop_ids
            and item["length"] >= max(300.0, cap_len * 2.0)
        ]
        for i, left in enumerate(neighbors):
            for right in neighbors[i + 1 :]:
                if abs(left["thickness"] - right["thickness"]) > max(5.0, cap_len * 0.1):
                    continue
                ldx = left["end"][0] - left["start"][0]
                ldy = left["end"][1] - left["start"][1]
                rdx = right["end"][0] - right["start"][0]
                rdy = right["end"][1] - right["start"][1]
                lu = (ldx / left["length"], ldy / left["length"])
                ru = (rdx / right["length"], rdy / right["length"])
                if abs(lu[0] * ru[1] - lu[1] * ru[0]) > 0.02:
                    continue
                if abs(cu[0] * lu[0] + cu[1] * lu[1]) > 0.15:
                    continue
                if cap_len > max(left["thickness"], right["thickness"]) * 1.5:
                    continue
                cap_endpoints = (cap["start"], cap["end"])
                endpoint_pairs = [
                    (left["start"], right["start"]),
                    (left["start"], right["end"]),
                    (left["end"], right["start"]),
                    (left["end"], right["end"]),
                ]
                endpoint_tol = max(3.0, cap_len * 0.02)
                if not any(
                    _length(cap_endpoints[0], pair[0]) <= endpoint_tol
                    and _length(cap_endpoints[1], pair[1]) <= endpoint_tol
                    or _length(cap_endpoints[0], pair[1]) <= endpoint_tol
                    and _length(cap_endpoints[1], pair[0]) <= endpoint_tol
                    for pair in endpoint_pairs
                ):
                    continue
                # The cap must represent the actual centerline separation of
                # the two long runs, not merely happen to touch their ends.
                line_gap = _point_segment_distance(
                    left["start"], right["start"], right["end"]
                )
                if abs(line_gap - cap_len) > max(5.0, cap_len * 0.05):
                    continue
                drop_ids.add(cap_id)
                # A cap is not a valid opening host; no rehost is guessed.
                break
            if cap_id in drop_ids:
                break

    if not drop_ids:
        return walls, openings

    kept = {
        wall_id: wall
        for wall_id, wall in walls.items()
        if wall_id not in drop_ids
    }
    next_openings: dict[str, Any] = {}
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            next_openings[opening_id] = opening
            continue
        host = opening.get("host_wall")
        if isinstance(host, str) and host in drop_host:
            moved = dict(opening)
            moved["host_wall"] = drop_host[host]
            next_openings[opening_id] = moved
        elif isinstance(host, str) and host in drop_ids:
            continue
        else:
            next_openings[opening_id] = opening
    return kept, next_openings


def _butt_inset_mm(long_wall: dict[str, Any]) -> float:
    """How far the short wall baseline retracts from the long wall centerline."""
    from mcp_server.tools.wall_solid_geometry import butt_inset_from_long_wall

    return butt_inset_from_long_wall(long_wall)


def _wall_segment_record(
    wall_id: str,
    wall: dict[str, Any],
) -> dict[str, Any] | None:
    ends = _endpoints(wall.get("path"))
    if ends is None:
        return None
    start, end = ends
    length = _length(start, end)
    if length < _MIN_SEGMENT_MM:
        return None
    dx = end[0] - start[0]
    dy = end[1] - start[1]
    direction = (dx / length, dy / length)
    try:
        thickness = float(wall.get("thickness") or 0)
    except (TypeError, ValueError):
        thickness = 0.0
    return {
        "wall_id": wall_id,
        "wall": wall,
        "start": start,
        "end": end,
        "length": length,
        "direction": direction,
        "thickness": thickness,
        "alignment": wall.get("alignment") or "center",
        "horizontal": abs(dx) >= abs(dy),
    }


def _angle_between_dirs(
    u: tuple[float, float],
    v: tuple[float, float],
) -> float:
    dot = max(-1.0, min(1.0, u[0] * v[0] + u[1] * v[1]))
    return math.acos(dot)


def _prefer_long_wall(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    """Choose the wall that keeps the corner (long face / runs through).

    Matches rectangular room macros: horizontal walls own L corners so vertical
    walls present their short edge. Length is only a tie-breaker when both are
    horizontal or both vertical.
    """
    if a["horizontal"] != b["horizontal"]:
        return a if a["horizontal"] else b
    if a["length"] > b["length"] + 1.0:
        return a
    if b["length"] > a["length"] + 1.0:
        return b
    return a if a["wall_id"] <= b["wall_id"] else b


def _signed_line_distance(
    point: tuple[float, float],
    line_start: tuple[float, float],
    line_end: tuple[float, float],
) -> float:
    """Signed distance from point to the infinite line through line_start→line_end."""
    dx = line_end[0] - line_start[0]
    dy = line_end[1] - line_start[1]
    length = math.hypot(dx, dy)
    if length <= 1e-9:
        return math.hypot(point[0] - line_start[0], point[1] - line_start[1])
    return ((point[0] - line_start[0]) * (-dy) + (point[1] - line_start[1]) * dx) / length


def _butt_retract_needed(
    tip: tuple[float, float],
    free: tuple[float, float],
    long_start: tuple[float, float],
    long_end: tuple[float, float],
    inset: float,
    short_half_thickness: float = 0.0,
) -> float:
    """How far to pull tip toward free so it sits on the long-wall face.

    Places the tip on the face facing the short-wall body (midpoint side), using
    signed distance so through-punched tips retract past the centerline correctly.
    On a skewed meeting the short wall's leading corner, not its centerline,
    must clear the face.
    """
    if inset <= 0:
        return 0.0
    short_length = _length(tip, free)
    long_length = _length(long_start, long_end)
    if short_length > 1e-9 and long_length > 1e-9 and short_half_thickness > 0:
        short_normal = (
            -(free[1] - tip[1]) / short_length,
            (free[0] - tip[0]) / short_length,
        )
        long_normal = (
            -(long_end[1] - long_start[1]) / long_length,
            (long_end[0] - long_start[0]) / long_length,
        )
        inset += short_half_thickness * abs(
            short_normal[0] * long_normal[0] + short_normal[1] * long_normal[1]
        )
    tip_signed = _signed_line_distance(tip, long_start, long_end)
    mid = ((tip[0] + free[0]) * 0.5, (tip[1] + free[1]) * 0.5)
    mid_signed = _signed_line_distance(mid, long_start, long_end)
    if abs(mid_signed) <= 1e-9:
        # Degenerate: fall back to absolute inset gap.
        gap = inset - abs(tip_signed)
        return gap if gap > 0 else 0.0
    desired_signed = math.copysign(inset, mid_signed)
    # Rate of signed-distance change while moving tip → free by 1mm.
    length = _length(tip, free)
    if length <= 1e-9:
        return 0.0
    ux = (free[0] - tip[0]) / length
    uy = (free[1] - tip[1]) / length
    probe = (tip[0] + ux, tip[1] + uy)
    rate = _signed_line_distance(probe, long_start, long_end) - tip_signed
    if abs(rate) <= 1e-9:
        return 0.0
    needed = (desired_signed - tip_signed) / rate
    return needed if needed > 0 else 0.0


def _apply_endpoint_retracts(
    start: tuple[float, float],
    end: tuple[float, float],
    start_inset: float,
    end_inset: float,
    *,
    min_remaining: float = _BUTT_MIN_REMAINING_MM,
) -> tuple[tuple[float, float], tuple[float, float]] | None:
    """Retract both ends, scaling down together if the wall would vanish."""
    length = _length(start, end)
    if length <= min_remaining:
        return None
    start_inset = max(0.0, float(start_inset))
    end_inset = max(0.0, float(end_inset))
    total = start_inset + end_inset
    if total <= 0:
        return start, end
    max_trim = length - min_remaining
    if total > max_trim:
        scale = max_trim / total
        start_inset *= scale
        end_inset *= scale
    ux = (end[0] - start[0]) / length
    uy = (end[1] - start[1]) / length
    new_start = (start[0] + ux * start_inset, start[1] + uy * start_inset)
    new_end = (end[0] - ux * end_inset, end[1] - uy * end_inset)
    if _length(new_start, new_end) < min_remaining:
        return None
    return new_start, new_end


def align_orthogonal_wall_butts(walls: dict[str, Any]) -> dict[str, Any]:
    """Butt short walls onto long walls at orthogonal L/T junctions.

    Diagonal / skewed meetings are left unchanged. Through walls keep full
    baselines; branch/short walls retract using the long wall's real face
    offset from thickness+alignment. Dual-end branches (wall between two
    mains) are trimmed together and may remain as short nibs.
    """
    if not isinstance(walls, dict) or len(walls) < 2:
        return walls

    records = []
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        record = _wall_segment_record(wall_id, wall)
        if record is not None:
            records.append(record)
    if len(records) < 2:
        return walls

    # Collect per-wall endpoint retract amounts (max if multiple junctions).
    retract_start: dict[str, float] = {}
    retract_end: dict[str, float] = {}

    for i in range(len(records)):
        for j in range(i + 1, len(records)):
            a = records[i]
            b = records[j]
            angle = _angle_between_dirs(a["direction"], b["direction"])
            acute = min(angle, math.pi - angle)
            # Skip parallel and diagonal/skew — only near-orthogonal joins.
            if acute <= _BUTT_PARALLEL_RAD:
                continue
            if abs(angle - math.pi / 2) > _BUTT_PERP_RAD:
                continue

            a_start_on_b = _point_segment_distance(a["start"], b["start"], b["end"])
            a_end_on_b = _point_segment_distance(a["end"], b["start"], b["end"])
            b_start_on_a = _point_segment_distance(b["start"], a["start"], a["end"])
            b_end_on_a = _point_segment_distance(b["end"], a["start"], a["end"])

            junction_tol = max(
                (a["thickness"] + b["thickness"]) / 2.0,
                _BUTT_ENDPOINT_TOL_MM,
            ) + 40.0

            a_hits = a_start_on_b <= junction_tol or a_end_on_b <= junction_tol
            b_hits = b_start_on_a <= junction_tol or b_end_on_a <= junction_tol
            if not (a_hits or b_hits):
                continue

            # T: one wall's end meets the other's interior side → continuous = long.
            a_end_interior = (
                min(a_start_on_b, a_end_on_b) <= junction_tol
                and min(b_start_on_a, b_end_on_a) > junction_tol
            )
            b_end_interior = (
                min(b_start_on_a, b_end_on_a) <= junction_tol
                and min(a_start_on_b, a_end_on_b) > junction_tol
            )

            if a_end_interior:
                long_rec, short_rec = b, a
            elif b_end_interior:
                long_rec, short_rec = a, b
            elif a_hits and b_hits:
                # L corner: horizontal owns the corner (through / long face).
                long_rec = _prefer_long_wall(a, b)
                short_rec = b if long_rec is a else a
            else:
                continue

            inset = _butt_inset_mm(long_rec["wall"])
            if inset <= 0:
                continue

            # Which short endpoint is at the junction?
            if short_rec is a:
                start_dist = a_start_on_b
                end_dist = a_end_on_b
            else:
                start_dist = b_start_on_a
                end_dist = b_end_on_a

            slack = 5.0
            wid = short_rec["wall_id"]
            long_start = long_rec["start"]
            long_end = long_rec["end"]
            if start_dist <= end_dist and start_dist <= junction_tol:
                needed = _butt_retract_needed(
                    short_rec["start"],
                    short_rec["end"],
                    long_start,
                    long_end,
                    inset,
                    short_rec["thickness"] / 2.0,
                )
                if needed > slack:
                    retract_start[wid] = max(retract_start.get(wid, 0.0), needed)
            if end_dist < start_dist and end_dist <= junction_tol:
                needed = _butt_retract_needed(
                    short_rec["end"],
                    short_rec["start"],
                    long_start,
                    long_end,
                    inset,
                    short_rec["thickness"] / 2.0,
                )
                if needed > slack:
                    retract_end[wid] = max(retract_end.get(wid, 0.0), needed)
            elif abs(end_dist - start_dist) <= 1e-6 and end_dist <= junction_tol:
                pass

    if not retract_start and not retract_end:
        return walls

    aligned: dict[str, Any] = {}
    for wall_id, wall in walls.items():
        if wall_id not in retract_start and wall_id not in retract_end:
            aligned[wall_id] = wall
            continue
        if not isinstance(wall, dict):
            aligned[wall_id] = wall
            continue
        ends = _endpoints(wall.get("path"))
        if ends is None:
            aligned[wall_id] = wall
            continue
        start, end = ends
        z0 = float(wall["path"][0][2]) if len(wall["path"][0]) > 2 else 0.0
        z1 = float(wall["path"][-1][2]) if len(wall["path"][-1]) > 2 else z0
        start_inset = retract_start.get(wall_id, 0.0)
        end_inset = retract_end.get(wall_id, 0.0)
        retracted = _apply_endpoint_retracts(
            start,
            end,
            start_inset,
            end_inset,
            min_remaining=_BUTT_MIN_REMAINING_MM,
        )
        if retracted is None:
            aligned[wall_id] = wall
            continue
        start, end = retracted
        updated = dict(wall)
        updated["path"] = [
            [round(start[0], 1), round(start[1], 1), z0],
            [round(end[0], 1), round(end[1], 1), z1],
        ]
        source = updated.get("source")
        if isinstance(source, dict):
            source = dict(source)
            source["butt_aligned"] = True
            updated["source"] = source
        else:
            updated["butt_aligned"] = True
        aligned[wall_id] = updated
    return aligned


def shift_openings_for_moved_wall_starts(
    before: dict[str, Any],
    after: dict[str, Any],
    openings: dict[str, Any],
) -> dict[str, Any]:
    """Keep hosted openings at the same place when a wall's start point was trimmed."""
    if not isinstance(openings, dict):
        return openings
    shifted: dict[str, Any] = {}
    for opening_id, opening in openings.items():
        host = opening.get("host_wall") if isinstance(opening, dict) else None
        old = before.get(host) if isinstance(host, str) else None
        new = after.get(host) if isinstance(host, str) else None
        old_ends = _endpoints(old.get("path")) if isinstance(old, dict) else None
        new_ends = _endpoints(new.get("path")) if isinstance(new, dict) else None
        if old_ends is None or new_ends is None or old_ends[0] == new_ends[0]:
            shifted[opening_id] = opening
            continue
        length = _length(*old_ends)
        if length <= 1e-9:
            shifted[opening_id] = opening
            continue
        ux = (old_ends[1][0] - old_ends[0][0]) / length
        uy = (old_ends[1][1] - old_ends[0][1]) / length
        delta = (new_ends[0][0] - old_ends[0][0]) * ux + (new_ends[0][1] - old_ends[0][1]) * uy
        moved = dict(opening)
        moved["offset"] = round(max(0.0, float(opening.get("offset") or 0.0) - delta), 1)
        shifted[opening_id] = moved
    return shifted


def _line_intersection(
    a0: tuple[float, float],
    a1: tuple[float, float],
    b0: tuple[float, float],
    b1: tuple[float, float],
) -> tuple[float, float] | None:
    ax, ay = a1[0] - a0[0], a1[1] - a0[1]
    bx, by = b1[0] - b0[0], b1[1] - b0[1]
    cross = ax * by - ay * bx
    if abs(cross) <= 1e-9:
        return None
    t = ((b0[0] - a0[0]) * by - (b0[1] - a0[1]) * bx) / cross
    return (a0[0] + ax * t, a0[1] + ay * t)


def _face_offset_along(wall: dict[str, Any], direction: tuple[float, float]) -> float:
    """Distance from the wall centerline to the face on the given side."""
    from mcp_server.tools.wall_solid_geometry import wall_offsets

    ends = _endpoints(wall.get("path"))
    if ends is None:
        return 0.0
    length = _length(*ends)
    if length <= 1e-9:
        return 0.0
    ux = (ends[1][0] - ends[0][0]) / length
    uy = (ends[1][1] - ends[0][1]) / length
    left, right = wall_offsets(float(wall.get("thickness") or 0), wall.get("alignment"))
    # Left-hand normal. Positive side of `direction` uses the left face.
    if direction[0] * (-uy) + direction[1] * ux >= 0:
        return left
    return right


def _has_collinear_continuation(
    record: dict[str, Any],
    end_point: tuple[float, float],
    records: list[dict[str, Any]],
    gap_mm: float = 80.0,
) -> bool:
    for other in records:
        if other["wall_id"] == record["wall_id"]:
            continue
        angle = _angle_between_dirs(record["direction"], other["direction"])
        if min(angle, math.pi - angle) > _BUTT_PARALLEL_RAD:
            continue
        if min(
            math.hypot(other["start"][0] - end_point[0], other["start"][1] - end_point[1]),
            math.hypot(other["end"][0] - end_point[0], other["end"][1] - end_point[1]),
        ) <= gap_mm:
            return True
    return False


def close_orthogonal_l_corners(walls: dict[str, Any]) -> dict[str, Any]:
    """Extend the through wall to the far face of an L-corner partner.

    Butt alignment stops the branch on the through wall's side face and leaves
    the through wall ending on the partner centerline. The outer corner is then
    a square gap about half of each thickness. Extending only the through wall
    fills that corner and meets the branch along its end, without overlapping.
    """
    if not isinstance(walls, dict) or len(walls) < 2:
        return walls

    records = []
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        record = _wall_segment_record(wall_id, wall)
        if record is not None:
            records.append(record)
    if len(records) < 2:
        return walls

    # wall_id -> {"start"|"end": (x, y)} farthest required endpoint.
    targets: dict[str, dict[str, tuple[float, float]]] = {}
    retracts: dict[str, dict[str, tuple[float, float]]] = {}

    for i in range(len(records)):
        for j in range(i + 1, len(records)):
            a = records[i]
            b = records[j]
            angle = _angle_between_dirs(a["direction"], b["direction"])
            acute = min(angle, math.pi - angle)
            if acute <= _BUTT_PARALLEL_RAD:
                continue
            if abs(angle - math.pi / 2) > _BUTT_PERP_RAD:
                continue
            hit = _line_intersection(a["start"], a["end"], b["start"], b["end"])
            if hit is None:
                continue
            reach = max(a["thickness"], b["thickness"], 120.0) + 80.0
            a_end = min(
                (("start", a["start"]), ("end", a["end"])),
                key=lambda item: math.hypot(item[1][0] - hit[0], item[1][1] - hit[1]),
            )
            b_end = min(
                (("start", b["start"]), ("end", b["end"])),
                key=lambda item: math.hypot(item[1][0] - hit[0], item[1][1] - hit[1]),
            )
            if math.hypot(a_end[1][0] - hit[0], a_end[1][1] - hit[1]) > reach:
                continue
            if math.hypot(b_end[1][0] - hit[0], b_end[1][1] - hit[1]) > reach:
                continue
            # T joint: the through wall continues past the meeting point.
            a_other = a["end"] if a_end[0] == "start" else a["start"]
            b_other = b["end"] if b_end[0] == "start" else b["start"]
            if math.hypot(a_other[0] - hit[0], a_other[1] - hit[1]) <= reach:
                continue
            if math.hypot(b_other[0] - hit[0], b_other[1] - hit[1]) <= reach:
                continue

            through = _prefer_long_wall(a, b)
            partner = b if through is a else a
            through_end = a_end[1] if through is a else b_end[1]
            partner_end = b_end[1] if through is a else a_end[1]
            # A collinear neighbor means this end is not a free corner. The
            # crossing wall closes the joint instead, so the two collinear
            # pieces do not both grow through each other.
            # After the first close the collinear ends sit on opposite faces,
            # so their gap is the crossing wall thickness and can exceed 80mm.
            continuation_gap = max(
                80.0,
                float(through["thickness"]) + 20.0,
                float(partner["thickness"]) + 20.0,
            )
            switched = False
            if _has_collinear_continuation(
                through, through_end, records, gap_mm=continuation_gap
            ):
                if _has_collinear_continuation(
                    partner, partner_end, records, gap_mm=continuation_gap
                ):
                    continue
                through, partner = partner, through
                switched = True
            end_key = a_end[0] if through is a else b_end[0]
            end_point = a_end[1] if through is a else b_end[1]
            other = a_other if through is a else b_other
            outward_len = math.hypot(end_point[0] - other[0], end_point[1] - other[1])
            if outward_len <= 1e-9:
                continue
            outward = ((end_point[0] - other[0]) / outward_len, (end_point[1] - other[1]) / outward_len)
            far = _face_offset_along(partner["wall"], outward)
            if far <= 1.0:
                continue
            target = (hit[0] + outward[0] * far, hit[1] + outward[1] * far)
            current = (end_point[0] - hit[0]) * outward[0] + (end_point[1] - hit[1]) * outward[1]
            if current >= far - 5.0:
                continue
            if far - current > reach:
                continue
            previous = targets.get(through["wall_id"], {}).get(end_key)
            if previous is not None:
                previous_reach = (previous[0] - hit[0]) * outward[0] + (previous[1] - hit[1]) * outward[1]
                target_reach = (target[0] - hit[0]) * outward[0] + (target[1] - hit[1]) * outward[1]
                if previous_reach >= target_reach:
                    continue
            targets.setdefault(through["wall_id"], {})[end_key] = target
            if switched:
                for piece in records:
                    if piece["wall_id"] == through["wall_id"]:
                        continue
                    angle = _angle_between_dirs(partner["direction"], piece["direction"])
                    if min(angle, math.pi - angle) > _BUTT_PARALLEL_RAD:
                        continue
                    for piece_key, piece_point in (("start", piece["start"]), ("end", piece["end"])):
                        if math.hypot(piece_point[0] - hit[0], piece_point[1] - hit[1]) > 80.0:
                            continue
                        piece_other = piece["end"] if piece_key == "start" else piece["start"]
                        piece_len = math.hypot(piece_point[0] - piece_other[0], piece_point[1] - piece_other[1])
                        if piece_len <= 1e-9:
                            continue
                        piece_out = (
                            (piece_point[0] - piece_other[0]) / piece_len,
                            (piece_point[1] - piece_other[1]) / piece_len,
                        )
                        near = _face_offset_along(through["wall"], (-piece_out[0], -piece_out[1]))
                        retracts.setdefault(piece["wall_id"], {})[piece_key] = (
                            hit[0] - piece_out[0] * near,
                            hit[1] - piece_out[1] * near,
                        )

    if not targets and not retracts:
        return walls

    closed: dict[str, Any] = {}
    for wall_id, wall in walls.items():
        ends_needed = targets.get(wall_id) or {}
        ends_retracted = retracts.get(wall_id) or {}
        if (not ends_needed and not ends_retracted) or not isinstance(wall, dict):
            closed[wall_id] = wall
            continue
        ends = _endpoints(wall.get("path"))
        if ends is None:
            closed[wall_id] = wall
            continue
        start, end = ends
        if "start" in ends_needed:
            start = ends_needed["start"]
        if "end" in ends_needed:
            end = ends_needed["end"]
        if "start" in ends_retracted:
            start = ends_retracted["start"]
        if "end" in ends_retracted:
            end = ends_retracted["end"]
        z0 = float(wall["path"][0][2]) if len(wall["path"][0]) > 2 else 0.0
        z1 = float(wall["path"][-1][2]) if len(wall["path"][-1]) > 2 else z0
        updated = dict(wall)
        updated["path"] = [
            [round(start[0], 1), round(start[1], 1), z0],
            [round(end[0], 1), round(end[1], 1), z1],
        ]
        source = updated.get("source")
        if isinstance(source, dict):
            source = dict(source)
            source["corner_closed"] = True
            updated["source"] = source
        else:
            updated["corner_closed"] = True
        closed[wall_id] = updated
    return closed


def align_orthogonal_wall_butts_stable(
    walls: dict[str, Any],
    *,
    passes: int = 3,
) -> dict[str, Any]:
    """Run butt alignment until paths stabilize (handles through-punch tips)."""
    current = walls
    for _ in range(max(1, passes)):
        nxt = align_orthogonal_wall_butts(current)
        changed = False
        for wall_id, wall in nxt.items():
            prev = current.get(wall_id)
            if not isinstance(wall, dict) or not isinstance(prev, dict):
                continue
            if wall.get("path") != prev.get("path"):
                changed = True
                break
        current = nxt
        if not changed:
            break
    return current


def remove_collinear_contained_wall_segments(
    walls: dict[str, Any],
    *,
    protected_wall_ids: set[str] | None = None,
    tolerance_mm: float = 1.0,
) -> tuple[dict[str, Any], dict[str, str]]:
    """Remove only redundant, fully contained collinear import segments.

    CAD inventories commonly emit a long wall edge and one or more shorter
    edges on the same line. Those shorter edges do not add geometry, but make
    the solid QA report them as duplicate walls. Partial overlaps are retained
    for review. A wall hosting an opening is never removed.
    """
    protected = protected_wall_ids or set()
    records: list[tuple[str, tuple[float, float], tuple[float, float], float, dict[str, Any]]] = []
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        ends = _endpoints(wall.get("path"))
        if ends is None:
            continue
        length = _length(*ends)
        if length <= tolerance_mm:
            continue
        try:
            thickness = float(wall.get("thickness") or 0)
        except (TypeError, ValueError):
            continue
        records.append((wall_id, ends[0], ends[1], thickness, wall))

    drop_to: dict[str, str] = {}
    for i, (left_id, a, b, left_thickness, left_wall) in enumerate(records):
        if left_id in drop_to or left_id in protected:
            continue
        left_length = _length(a, b)
        ux, uy = (b[0] - a[0]) / left_length, (b[1] - a[1]) / left_length
        for right_id, c, d, right_thickness, right_wall in records[i + 1 :]:
            if right_id in drop_to or right_id in protected:
                continue
            right_length = _length(c, d)
            vx, vy = (d[0] - c[0]) / right_length, (d[1] - c[1]) / right_length
            if abs(ux * vy - uy * vx) > 1e-4:
                continue
            if abs(ux * (c[1] - a[1]) - uy * (c[0] - a[0])) > tolerance_mm:
                continue
            if abs(left_thickness - right_thickness) > tolerance_mm:
                continue
            if abs(float(left_wall.get("height", 0) or 0) - float(right_wall.get("height", 0) or 0)) > tolerance_mm:
                continue
            if abs(float(left_wall.get("base_elevation", 0) or 0) - float(right_wall.get("base_elevation", 0) or 0)) > tolerance_mm:
                continue

            t0 = (c[0] - a[0]) * ux + (c[1] - a[1]) * uy
            t1 = (d[0] - a[0]) * ux + (d[1] - a[1]) * uy
            contained = min(t0, t1) >= -tolerance_mm and max(t0, t1) <= left_length + tolerance_mm
            if contained and right_length <= left_length + tolerance_mm:
                # For equal-length duplicates, keep the lexically stable ID.
                if right_length < left_length - tolerance_mm or left_id < right_id:
                    drop_to[right_id] = left_id
                else:
                    drop_to[left_id] = right_id
                    break
                continue

            # Check the inverse containment when the right segment is longer.
            s0 = (a[0] - c[0]) * vx + (a[1] - c[1]) * vy
            s1 = (b[0] - c[0]) * vx + (b[1] - c[1]) * vy
            inverse_contained = min(s0, s1) >= -tolerance_mm and max(s0, s1) <= right_length + tolerance_mm
            if inverse_contained and left_length < right_length - tolerance_mm:
                drop_to[left_id] = right_id
                break

    kept = {wall_id: wall for wall_id, wall in walls.items() if wall_id not in drop_to}
    return kept, drop_to


def fit_import_spaces_to_walls(
    spaces: dict[str, Any],
    walls: dict[str, Any],
) -> dict[str, Any]:
    """Shrink a sheet-sized space footprint down to the kept wall plan."""
    xs: list[float] = []
    ys: list[float] = []
    for wall in walls.values():
        if not isinstance(wall, dict) or not _is_import_wall(wall):
            continue
        ends = _endpoints(wall.get("path"))
        if ends is None:
            continue
        xs.extend((ends[0][0], ends[1][0]))
        ys.extend((ends[0][1], ends[1][1]))
    if not xs:
        return spaces
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    wall_span_x = max_x - min_x
    wall_span_y = max_y - min_y
    fitted: dict[str, Any] = {}
    for space_id, space in spaces.items():
        if not isinstance(space, dict):
            fitted[space_id] = space
            continue
        bounds = space.get("bounds")
        if not isinstance(bounds, dict):
            fitted[space_id] = space
            continue
        low = bounds.get("min")
        high = bounds.get("max")
        if not (isinstance(low, list) and isinstance(high, list) and len(low) >= 2 and len(high) >= 2):
            fitted[space_id] = space
            continue
        span_x = float(high[0]) - float(low[0])
        span_y = float(high[1]) - float(low[1])
        if span_x < 20000 and span_y < 20000:
            fitted[space_id] = space
            continue
        if wall_span_x <= 0 or wall_span_y <= 0 or span_x < wall_span_x * 1.8:
            fitted[space_id] = space
            continue
        height = float(high[2]) if len(high) > 2 and isinstance(high[2], (int, float)) else None
        updated = dict(space)
        updated["bounds"] = {
            "min": [min_x, min_y, 0],
            "max": [max_x, max_y, height],
        }
        updated["center"] = [(min_x + max_x) / 2, (min_y + max_y) / 2, None if height is None else height / 2]
        updated["footprint"] = [
            [min_x, min_y, 0.0],
            [max_x, min_y, 0.0],
            [max_x, max_y, 0.0],
            [min_x, max_y, 0.0],
        ]
        fitted[space_id] = updated
    return fitted
