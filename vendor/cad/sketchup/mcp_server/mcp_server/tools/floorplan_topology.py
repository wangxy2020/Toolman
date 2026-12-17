"""Deterministic floorplan topology rebuild (wall segments → faces → spaces).

``source_interpretation`` / raw wall segments are *candidates*.
This module produces topology that can be written into ``design_model`` as
the authority for CAD落模. Uses Shapely polygonize — not LLM coordinate guessing.
"""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

from shapely.geometry import LineString, Point
from shapely.ops import polygonize, unary_union

_SNAP_MM = 50.0
_MIN_EDGE_MM = 80.0
_JUNCTION_TOL_MM = 150.0  # close thickness-gap corners after wall normalize
_MIN_FACE_AREA_MM2 = 50_000.0  # ~0.05 m² — reject slivers
_MAX_INTERIOR_FACES = 64


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _xy(point: Any) -> tuple[float, float] | None:
    if not isinstance(point, (list, tuple)) or len(point) < 2:
        return None
    try:
        return float(point[0]), float(point[1])
    except (TypeError, ValueError):
        return None


def _snap(value: float, tol: float = _SNAP_MM) -> float:
    if tol <= 0:
        return value
    return round(value / tol) * tol


def _snap_point(point: tuple[float, float], tol: float = _SNAP_MM) -> tuple[float, float]:
    return _snap(point[0], tol), _snap(point[1], tol)


def wall_centerline_segments(
    walls: dict[str, Any],
    *,
    snap_tol: float = _SNAP_MM,
) -> list[dict[str, Any]]:
    """Extract snapped XY centerline segments from design_model walls."""
    segments: list[dict[str, Any]] = []
    if not isinstance(walls, dict):
        return segments
    for wall_id, wall in sorted(walls.items()):
        if not isinstance(wall, dict):
            continue
        path = wall.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        for index in range(len(path) - 1):
            start = _xy(path[index])
            end = _xy(path[index + 1])
            if start is None or end is None:
                continue
            a = _snap_point(start, snap_tol)
            b = _snap_point(end, snap_tol)
            length = math.hypot(b[0] - a[0], b[1] - a[1])
            if length < _MIN_EDGE_MM:
                continue
            segments.append(
                {
                    "wall_id": wall_id,
                    "segment_index": index,
                    "start": a,
                    "end": b,
                    "length": length,
                    "thickness": float(wall.get("thickness", 120) or 120),
                    "height": float(wall["height"]) if isinstance(wall.get("height"), (int, float)) else None,
                }
            )
    return segments


def _node_id(point: tuple[float, float]) -> str:
    return f"n_{int(point[0])}_{int(point[1])}"


def _junction_tol_for_walls(
    walls: dict[str, Any],
    *,
    snap_tol: float = _SNAP_MM,
) -> float:
    """Close butt insets plus the grid-snap error that follows wall alignment."""
    max_thickness = 0.0
    if isinstance(walls, dict):
        for wall in walls.values():
            if not isinstance(wall, dict):
                continue
            try:
                max_thickness = max(max_thickness, float(wall.get("thickness") or 0))
            except (TypeError, ValueError):
                continue
    return max(_JUNCTION_TOL_MM, max_thickness + (2.0 * snap_tol))


def _unique_points(
    points: list[tuple[float, float]],
    *,
    tol: float = 1e-6,
) -> list[tuple[float, float]]:
    unique: list[tuple[float, float]] = []
    for point in points:
        if any(math.hypot(point[0] - other[0], point[1] - other[1]) <= tol for other in unique):
            continue
        unique.append(point)
    return unique


def _close_butt_junctions_once(
    segments: list[dict[str, Any]],
    *,
    junction_tol: float,
) -> tuple[list[dict[str, Any]], bool]:
    """Project near-miss endpoints onto host centerlines and split those hosts.

    Projected coordinates stay exact. Re-snapping them to the 50 mm grid used
    to lift the endpoint back off the host and leave every room open.
    """
    lines = [LineString([seg["start"], seg["end"]]) for seg in segments]
    moved: list[tuple[tuple[float, float], tuple[float, float]]] = []
    host_splits: dict[int, list[tuple[float, float]]] = {index: [] for index in range(len(segments))}
    changed = False

    for index, segment in enumerate(segments):
        coords = [segment["start"], segment["end"]]
        for end_i in (0, 1):
            point = Point(coords[end_i])
            best: tuple[float, int, tuple[float, float]] | None = None
            for other_i, other in enumerate(lines):
                if other_i == index:
                    continue
                dist = float(point.distance(other))
                if dist <= 1e-6 or dist > junction_tol:
                    continue
                projected = other.interpolate(other.project(point))
                xy = (float(projected.x), float(projected.y))
                if best is None or dist < best[0]:
                    best = (dist, other_i, xy)
            if best is None:
                continue
            if math.hypot(best[2][0] - coords[end_i][0], best[2][1] - coords[end_i][1]) > 1e-6:
                changed = True
            coords[end_i] = best[2]
            host_splits[best[1]].append(best[2])
        moved.append((coords[0], coords[1]))

    closed: list[dict[str, Any]] = []
    for index, segment in enumerate(segments):
        start, end = moved[index]
        points = _unique_points([start, end, *host_splits[index]])
        dx = end[0] - start[0]
        dy = end[1] - start[1]
        points.sort(key=lambda point: (point[0] - start[0]) * dx + (point[1] - start[1]) * dy)
        pieces = 0
        for piece_i in range(len(points) - 1):
            a = points[piece_i]
            b = points[piece_i + 1]
            length = math.hypot(b[0] - a[0], b[1] - a[1])
            # Keep short butt stubs. Dropping them reopens the room loop.
            if length < 1.0:
                continue
            updated = dict(segment)
            updated["segment_index"] = int(segment.get("segment_index", 0)) * 100 + pieces
            updated["start"] = a
            updated["end"] = b
            updated["length"] = length
            closed.append(updated)
            pieces += 1
    return closed, changed


def _stitch_near_junctions(
    segments: list[dict[str, Any]],
    *,
    junction_tol: float = _JUNCTION_TOL_MM,
) -> list[dict[str, Any]]:
    """Extend near-miss endpoints onto neighboring walls (thickness butt gaps).

    After butt alignment, orthogonal centerlines stop about half a wall
    thickness short of the host. Topology must close those gaps before
    polygonize without inventing spans beyond ``junction_tol``.
    """
    if len(segments) < 2 or junction_tol <= 0:
        return segments

    current = segments
    for _ in range(3):
        current, changed = _close_butt_junctions_once(current, junction_tol=junction_tol)
        if not changed:
            break
    return current


def rebuild_floorplan_topology(
    walls: dict[str, Any],
    openings: dict[str, Any] | None = None,
    *,
    snap_tol: float = _SNAP_MM,
    junction_tol: float = _JUNCTION_TOL_MM,
    existing_spaces: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Rebuild junction graph + closed faces from wall centerlines.

    Returns a topology payload suitable for ``design_model.metadata.topology``
    and optional ``spaces`` updates (footprint + wall_ids).
    """
    openings = openings if isinstance(openings, dict) else {}
    segments = wall_centerline_segments(walls, snap_tol=snap_tol)
    close_tol = junction_tol
    if junction_tol == _JUNCTION_TOL_MM:
        close_tol = _junction_tol_for_walls(walls, snap_tol=snap_tol)
    segments = _stitch_near_junctions(segments, junction_tol=close_tol)
    nodes: dict[str, dict[str, Any]] = {}
    edges: list[dict[str, Any]] = []
    lines: list[LineString] = []

    for segment in segments:
        a = segment["start"]
        b = segment["end"]
        na = _node_id(a)
        nb = _node_id(b)
        nodes.setdefault(na, {"id": na, "xy": [a[0], a[1]]})
        nodes.setdefault(nb, {"id": nb, "xy": [b[0], b[1]]})
        edge_id = f"e_{segment['wall_id']}_{segment['segment_index']}"
        edges.append(
            {
                "id": edge_id,
                "wall_id": segment["wall_id"],
                "start_node": na,
                "end_node": nb,
                "length": round(segment["length"], 3),
            }
        )
        lines.append(LineString([a, b]))

    faces: list[dict[str, Any]] = []
    spaces_out: dict[str, Any] = {}
    blockers: list[dict[str, Any]] = []

    if len(lines) < 3:
        blockers.append(
            {
                "level": "L2",
                "relation": "insufficient_edges",
                "detail": f"Need ≥3 wall edges for faces; got {len(lines)}.",
            }
        )
        return _topology_result(
            status="failed",
            nodes=nodes,
            edges=edges,
            faces=faces,
            spaces=spaces_out,
            blockers=blockers,
            openings=openings,
            walls=walls,
        )

    # Reject junk micro-loops relative to the wall sheet extent (e.g. 0.18 m²
    # faces inside a ~100 m² plan that would invent fake space_000 shells).
    xs = [c for seg in segments for c in (seg["start"][0], seg["end"][0])]
    ys = [c for seg in segments for c in (seg["start"][1], seg["end"][1])]
    bbox_area = 0.0
    if xs and ys:
        bbox_area = max(0.0, (max(xs) - min(xs)) * (max(ys) - min(ys)))
    min_face_area = _MIN_FACE_AREA_MM2
    if bbox_area >= 5_000_000:  # ≥ ~5 m² sheet
        min_face_area = max(_MIN_FACE_AREA_MM2, bbox_area * 0.015)

    merged = unary_union(lines)
    polygons = list(polygonize(merged))
    # Prefer interior faces (exclude the unbounded exterior if present as huge hull).
    polygons = sorted(polygons, key=lambda poly: poly.area)
    kept = 0
    for index, poly in enumerate(polygons):
        if not poly.is_valid or poly.is_empty:
            continue
        area = float(poly.area)
        if area < min_face_area:
            continue
        # Drop absurdly large outer envelopes relative to median later if needed.
        coords = list(poly.exterior.coords)
        if len(coords) < 4:
            continue
        footprint = [[float(x), float(y), 0.0] for x, y in coords[:-1]]
        wall_ids = _walls_touching_polygon(walls, poly, snap_tol=snap_tol)
        face_id = f"face_{index:03d}"
        space_id = f"space_{index:03d}"
        # Reuse existing space ids when a prior space center falls inside this face.
        if isinstance(existing_spaces, dict):
            for sid, space in existing_spaces.items():
                if not isinstance(space, dict):
                    continue
                center = space.get("center")
                cxy = _xy(center)
                if cxy and poly.contains(Point(cxy[0], cxy[1])):
                    space_id = sid
                    break
        minx, miny, maxx, maxy = poly.bounds
        height = _median_wall_height(walls, wall_ids)
        faces.append(
            {
                "id": face_id,
                "space_id": space_id,
                "area_mm2": round(area, 1),
                "wall_ids": wall_ids,
            }
        )
        spaces_out[space_id] = {
            "type": _infer_space_type(existing_spaces, space_id),
            "bounds": {
                "min": [minx, miny, 0.0],
                "max": [maxx, maxy, height],
            },
            "center": [
                (minx + maxx) / 2.0,
                (miny + maxy) / 2.0,
                None if height is None else height / 2.0,
            ],
            "footprint": footprint,
            "wall_ids": wall_ids,
            "source": {
                "generator": "floorplan_topology",
                "confidence": 0.85,
            },
        }
        kept += 1
        if kept >= _MAX_INTERIOR_FACES:
            break

    if kept == 0 and len(segments) >= 3:
        blockers.append(
            {
                "level": "L2",
                "relation": "no_closed_faces",
                "detail": (
                    f"Polygonize produced 0 closed rooms from {len(segments)} "
                    f"wall segments (gaps/open chains or faces < {min_face_area:.0f} mm²)."
                ),
            }
        )
    elif kept > 0 and bbox_area >= 5_000_000:
        total_area = sum(float(f.get("area_mm2", 0) or 0) for f in faces)
        if total_area < bbox_area * 0.08:
            blockers.append(
                {
                    "level": "L2",
                    "relation": "faces_too_small_vs_extent",
                    "detail": (
                        f"Closed face area {total_area:.0f} mm² is <8% of wall "
                        f"extent {bbox_area:.0f} mm² — topology not authoritative."
                    ),
                }
            )
            # Demote junk micro-spaces so execute won't invent dual shells.
            faces.clear()
            spaces_out.clear()
            kept = 0

    # L3: openings must host on a known wall when present.
    unhosted = 0
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            continue
        host = opening.get("host_wall")
        if not host or host not in walls:
            unhosted += 1
            blockers.append(
                {
                    "level": "L3",
                    "relation": "unhosted_opening",
                    "opening_id": opening_id,
                    "detail": f"Opening {opening_id} missing host_wall in walls.",
                }
            )

    status = "validated" if not blockers else "failed"
    # Faces closed but openings unhosted: geometry usable for footprints, yet NOT
    # authority-validated for full CAD落模 (execute requires status==validated).
    if blockers and kept > 0 and all(b.get("relation") == "unhosted_opening" for b in blockers):
        status = "openings_incomplete"

    return _topology_result(
        status=status,
        nodes=nodes,
        edges=edges,
        faces=faces,
        spaces=spaces_out,
        blockers=blockers,
        openings=openings,
        walls=walls,
        unhosted_openings=unhosted,
    )


def _infer_space_type(existing: dict[str, Any] | None, space_id: str) -> str:
    if isinstance(existing, dict) and isinstance(existing.get(space_id), dict):
        raw = existing[space_id].get("type")
        if isinstance(raw, str) and raw.strip():
            return raw.strip()
    return "other"


def _median_wall_height(walls: dict[str, Any], wall_ids: list[str]) -> float | None:
    heights: list[float] = []
    for wall_id in wall_ids:
        wall = walls.get(wall_id)
        if isinstance(wall, dict) and isinstance(wall.get("height"), (int, float)):
            heights.append(float(wall["height"]))
    if not heights:
        return None
    heights.sort()
    return heights[len(heights) // 2]


def _walls_touching_polygon(
    walls: dict[str, Any],
    poly: Any,
    *,
    snap_tol: float,
) -> list[str]:
    """Return wall ids whose centerline intersects or touches the face boundary."""
    boundary = poly.boundary.buffer(max(snap_tol, 1.0))
    hits: list[str] = []
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        path = wall.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        points = [_xy(p) for p in path]
        if any(p is None for p in points):
            continue
        line = LineString(points)  # type: ignore[arg-type]
        if line.intersects(boundary) or poly.touches(line) or boundary.intersects(line):
            hits.append(wall_id)
    return sorted(set(hits))


def reconcile_room_labels(
    rooms: list[Any],
    spaces: dict[str, Any],
    *,
    tolerance_mm: float = 50.0,
) -> dict[str, Any]:
    """Map source room-label anchors to topology faces without inventing rooms."""
    def contains_or_near(point: tuple[float, float], polygon: list[Any]) -> bool:
        vertices = [_xy(vertex) for vertex in polygon]
        vertices = [vertex for vertex in vertices if vertex is not None]
        if len(vertices) < 3:
            return False
        x, y = point
        inside = False
        for index, (x1, y1) in enumerate(vertices):
            x2, y2 = vertices[(index + 1) % len(vertices)]
            dx, dy = x2 - x1, y2 - y1
            denom = dx * dx + dy * dy
            if denom > 1e-9:
                t = max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / denom))
                if math.hypot(x - (x1 + t * dx), y - (y1 + t * dy)) <= tolerance_mm:
                    return True
            if (y1 > y) != (y2 > y):
                cross_x = (x2 - x1) * (y - y1) / (y2 - y1) + x1
                if x < cross_x:
                    inside = not inside
        return inside

    mapped: list[dict[str, Any]] = []
    unmapped: list[str] = []
    unlocated: list[str] = []
    for room in rooms:
        if not isinstance(room, dict):
            continue
        label = str(room.get("name") or "未命名房间")
        point = _xy(
            [room.get("x_local"), room.get("y_local")]
            if room.get("x_local") is not None and room.get("y_local") is not None
            else room.get("anchor") or room.get("center")
        )
        if point is None:
            unlocated.append(label)
            continue
        matches = [
            space_id
            for space_id, space in spaces.items()
            if isinstance(space, dict)
            and isinstance(space.get("footprint"), list)
            and contains_or_near(point, space["footprint"])
        ]
        if matches:
            mapped.append({"label": label, "space_ids": sorted(matches)})
        else:
            unmapped.append(label)
    return {
        "source_label_count": len(mapped) + len(unmapped) + len(unlocated),
        "mapped_count": len(mapped),
        "unmapped_count": len(unmapped),
        "unlocated_count": len(unlocated),
        "mapped": mapped,
        "unmapped_labels": unmapped,
        "unlocated_labels": unlocated,
    }


def _topology_result(
    *,
    status: str,
    nodes: dict[str, Any],
    edges: list[dict[str, Any]],
    faces: list[dict[str, Any]],
    spaces: dict[str, Any],
    blockers: list[dict[str, Any]],
    openings: dict[str, Any],
    walls: dict[str, Any],
    unhosted_openings: int = 0,
) -> dict[str, Any]:
    total_area = sum(float(f.get("area_mm2", 0) or 0) for f in faces)
    return {
        "status": status,
        # Geometry faces ok; full authority only when status==validated.
        "passed": status in {"validated", "openings_incomplete"},
        "geometry_passed": status in {"validated", "openings_incomplete"} or (
            status != "failed" and len(faces) > 0
        ),
        "authority_validated": status == "validated",
        "authority": "design_model",
        "candidate_source": "source_interpretation_or_walls",
        "node_count": len(nodes),
        "edge_count": len(edges),
        "face_count": len(faces),
        "space_count": len(spaces),
        "wall_count": len(walls) if isinstance(walls, dict) else 0,
        "opening_count": len(openings),
        "unhosted_openings": unhosted_openings,
        "total_face_area_mm2": round(total_area, 1),
        "nodes": list(nodes.values()),
        "edges": edges,
        "faces": faces,
        "spaces": spaces,
        "blockers": blockers,
        "updated_at": utc_now(),
    }


def apply_topology_to_design_model(
    design_model: dict[str, Any],
    topology: dict[str, Any],
    *,
    merge_spaces: bool = True,
    candidate_import_id: str | None = None,
) -> dict[str, Any]:
    """Write topology metadata; optionally replace/merge spaces with footprints."""
    metadata = design_model.setdefault("metadata", {})
    metadata["authority"] = {
        "design_model": "authoritative_geometry",
        "source_interpretation": "candidate_only",
        "updated_at": topology.get("updated_at") or utc_now(),
    }
    metadata["topology"] = {
        "status": topology.get("status"),
        "passed": topology.get("passed"),
        "node_count": topology.get("node_count"),
        "edge_count": topology.get("edge_count"),
        "face_count": topology.get("face_count"),
        "space_count": topology.get("space_count"),
        "unhosted_openings": topology.get("unhosted_openings", 0),
        "total_face_area_mm2": topology.get("total_face_area_mm2"),
        "blockers": topology.get("blockers") or [],
        "authority": "design_model",
        "candidate_role": "source_interpretation_is_candidate_only",
        "updated_at": topology.get("updated_at") or utc_now(),
    }
    # Stage ledger (P1): topology stage checkpoint.
    stages = metadata.setdefault("execution_stages", {})
    stages["topology"] = {
        "status": topology.get("status"),
        "passed": topology.get("passed"),
        "updated_at": topology.get("updated_at") or utc_now(),
        "face_count": topology.get("face_count"),
        "blocker_count": len(topology.get("blockers") or []),
    }

    if merge_spaces and topology.get("passed") and isinstance(topology.get("spaces"), dict):
        existing = design_model.get("spaces")
        if not isinstance(existing, dict) or not existing:
            design_model["spaces"] = dict(topology["spaces"])
        else:
            # Prefer topology footprints; keep prior type/source (esp. import_id)
            # so CAD shells still skip duplicate space→wall expansion.
            merged = dict(existing)
            # The import pipeline's bounding-box extent is only a coarse
            # candidate. Once topology has closed faces, it must not remain in
            # the authoritative room collection or inflate the room count.
            for space_id, prior in list(merged.items()):
                if not isinstance(prior, dict):
                    continue
                source = prior.get("source")
                if not isinstance(source, dict):
                    continue
                stale_topology_space = (
                    candidate_import_id is not None
                    and source.get("generator") == "floorplan_topology"
                )
                matching_extent_candidate = bool(
                    candidate_import_id
                    and source.get("candidate_id")
                    and source.get("import_id") == candidate_import_id
                )
                if stale_topology_space or matching_extent_candidate:
                    merged.pop(space_id, None)
            for space_id, space in topology["spaces"].items():
                prior = merged.get(space_id) if isinstance(merged.get(space_id), dict) else {}
                combined = {**prior, **space}
                prior_source = prior.get("source") if isinstance(prior, dict) else None
                if isinstance(prior_source, dict) and prior_source.get("import_id"):
                    combined["source"] = prior_source
                elif isinstance(prior_source, dict) and not isinstance(
                    combined.get("source"), dict
                ):
                    combined["source"] = prior_source
                if isinstance(prior, dict) and prior.get("type") and not space.get("type"):
                    combined["type"] = prior["type"]
                merged[space_id] = combined
            design_model["spaces"] = merged
    return design_model


def assess_topology_qa(
    topology: dict[str, Any],
    *,
    require_authority_validated: bool = False,
) -> dict[str, Any]:
    """L2/L3 topology QA summary for geometry_qa merge / execute gate.

    When ``require_authority_validated`` (CAD full落模), only
    ``metadata.topology.status == validated`` passes — unhosted openings hard-fail.
    """
    blockers = list(topology.get("blockers") or [])
    unhosted = [b for b in blockers if b.get("relation") == "unhosted_opening"]
    structural = [b for b in blockers if b.get("relation") != "unhosted_opening"]
    status_raw = str(topology.get("status") or "")
    if require_authority_validated:
        hard = list(blockers)
        soft: list[dict[str, Any]] = []
        passed = status_raw == "validated" and len(hard) == 0
        fail_status = (
            "openings_qa_failed"
            if unhosted and not structural
            else "topology_qa_failed"
        )
    else:
        hard = structural
        soft = unhosted
        passed = bool(topology.get("geometry_passed") or topology.get("passed")) and len(hard) == 0
        fail_status = "topology_qa_failed"
    return {
        "status": "passed" if passed else fail_status,
        "passed": passed,
        "level": "L2_L3",
        "topology_status": status_raw,
        "authority_validated": status_raw == "validated",
        "face_count": topology.get("face_count", 0),
        "unhosted_openings": topology.get("unhosted_openings", 0),
        "hard_blockers": hard,
        "soft_blockers": soft,
        "blockers": hard,
    }
