"""Pre-bridge wall geometry QA with A/B/C classification.

A: exact/near-duplicate walls — must block dual entities.
B: unexpected body overlaps / untrimmed junction solids — block submit.
C: reasonable architectural junctions whose solids only touch — allow.

Centerline topology alone is not enough: every candidate pair also gets a
2D footprint (path + thickness + alignment) + height-range check. Bounding
boxes are never used as the sole collision verdict.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
from typing import Any

from mcp_server.tools.wall_solid_geometry import (
    heights_overlap,
    overlap_depth_mm,
    polygons_overlap,
    wall_footprint,
)

logger = logging.getLogger(__name__)

_PARALLEL_RAD = math.radians(8.0)
_PERPENDICULAR_RAD = math.radians(20.0)  # |angle-90| within this → junction candidate
_ENDPOINT_TOL_MM = 80.0
_DUP_CENTERLINE_FRAC = 0.55  # of max thickness
_DUP_OVERLAP_FRAC = 0.55  # of shorter length
_BAD_OVERLAP_FRAC = 0.35
_MIN_LENGTH_MM = 1.0
_MAX_HEIGHT_MM = 12000.0
_MAX_THICKNESS_MM = 800.0
_MIN_HEIGHT_MM = 100.0
_MIN_THICKNESS_MM = 20.0
# Footprints may touch after butt trim; deeper penetration is unresolved overlap.
# CAD-derived centerline joins can leave a small sliver after butt alignment,
# especially where a source wall is slightly off square. Treat up to 15 mm as
# a resolved contact; larger interpenetrations still block submission.
_SOLID_CONTACT_DEPTH_MM = 15.0
_JUNCTION_RELATIONS = {
    "L_junction",
    "T_junction",
    "cross_junction",
    "end_to_end",
    "height_offset",
}


def geometry_hash_for_wall(wall: dict[str, Any]) -> str:
    """Stable hash of wall geometry fields used for idempotent create."""
    path = wall.get("path") or []
    payload = {
        "path": [[round(float(v), 3) for v in point] for point in path],
        "height": None if not isinstance(wall.get("height"), (int, float)) else round(float(wall["height"]), 3),
        "thickness": round(float(wall.get("thickness", 0)), 3),
        "alignment": wall.get("alignment", "inner"),
        "base_elevation": round(float(wall.get("base_elevation", 0)), 3),
    }
    if wall.get("end_cuts"):
        payload["end_cuts"] = wall["end_cuts"]
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def enrich_wall_standard_fields(
    wall_id: str,
    wall: dict[str, Any],
    *,
    generation_id: str,
) -> dict[str, Any]:
    """Fill standard Toolman wall fields in-place; return the wall."""
    if not isinstance(wall, dict):
        raise ValueError(f"{wall_id} must be an object.")
    path = wall.get("path")
    if not isinstance(path, list) or len(path) < 2:
        raise ValueError(f"{wall_id}.path must include at least two points.")

    source = wall.get("source") if isinstance(wall.get("source"), dict) else {}
    source_id = wall.get("source_id") or source.get("source_id") or wall_id
    wall["source_id"] = str(source_id)
    wall["generation_id"] = generation_id
    wall["unit"] = "mm"
    wall["coordinate_system"] = "project_world"
    wall["base_elevation"] = float(wall.get("base_elevation", 0) or 0)
    if "alignment" not in wall:
        wall["alignment"] = "inner"
    wall["geometry_hash"] = geometry_hash_for_wall(wall)
    return wall


def _xy(point: Any) -> tuple[float, float]:
    return float(point[0]), float(point[1])


def _length2(a: tuple[float, float], b: tuple[float, float]) -> float:
    return math.hypot(b[0] - a[0], b[1] - a[1])


def _normalize(dx: float, dy: float) -> tuple[float, float]:
    length = math.hypot(dx, dy)
    if length <= 1e-9:
        return 0.0, 0.0
    return dx / length, dy / length


def _angle_between(u: tuple[float, float], v: tuple[float, float]) -> float:
    dot = max(-1.0, min(1.0, u[0] * v[0] + u[1] * v[1]))
    return math.acos(dot)


def _point_segment_distance(
    point: tuple[float, float],
    start: tuple[float, float],
    end: tuple[float, float],
) -> float:
    dx = end[0] - start[0]
    dy = end[1] - start[1]
    length_sq = dx * dx + dy * dy
    if length_sq <= 1e-9:
        return math.hypot(point[0] - start[0], point[1] - start[1])
    t = ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / length_sq
    t = max(0.0, min(1.0, t))
    return math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy))


def _project_scalar(
    point: tuple[float, float],
    origin: tuple[float, float],
    direction: tuple[float, float],
) -> float:
    return (point[0] - origin[0]) * direction[0] + (point[1] - origin[1]) * direction[1]


def _interval_overlap(a0: float, a1: float, b0: float, b1: float) -> float:
    left = max(min(a0, a1), min(b0, b1))
    right = min(max(a0, a1), max(b0, b1))
    return max(0.0, right - left)


def _endpoint_min_distance(
    a_start: tuple[float, float],
    a_end: tuple[float, float],
    b_start: tuple[float, float],
    b_end: tuple[float, float],
) -> float:
    return min(
        _length2(a_start, b_start),
        _length2(a_start, b_end),
        _length2(a_end, b_start),
        _length2(a_end, b_end),
    )


def _wall_segments(walls: dict[str, Any]) -> list[dict[str, Any]]:
    segments: list[dict[str, Any]] = []
    for wall_id in sorted(walls):
        wall = walls[wall_id]
        if not isinstance(wall, dict):
            continue
        path = wall.get("path")
        if not isinstance(path, list) or len(path) < 2:
            continue
        try:
            height = float(wall["height"]) if isinstance(wall.get("height"), (int, float)) else None
            thickness = float(wall.get("thickness", 0))
            base = float(wall.get("base_elevation", 0) or 0)
        except (TypeError, ValueError):
            continue
        for index in range(len(path) - 1):
            try:
                start = _xy(path[index])
                end = _xy(path[index + 1])
            except (TypeError, ValueError, IndexError):
                continue
            length = _length2(start, end)
            if length < _MIN_LENGTH_MM:
                continue
            direction = _normalize(end[0] - start[0], end[1] - start[1])
            segment_id = wall_id if len(path) == 2 else f"{wall_id}_{index + 1:02d}"
            segments.append(
                {
                    "wall_id": wall_id,
                    "segment_id": segment_id,
                    "start": start,
                    "end": end,
                    "length": length,
                    "direction": direction,
                    "height": height,
                    "thickness": thickness,
                    "base_elevation": base,
                    "top_elevation": None if height is None else base + height,
                    "source_id": wall.get("source_id", wall_id),
                    "generation_id": wall.get("generation_id"),
                    "geometry_hash": wall.get("geometry_hash"),
                }
            )
    return segments


def _heights_disjoint(a: dict[str, Any], b: dict[str, Any]) -> bool:
    if a.get("top_elevation") is None or b.get("top_elevation") is None:
        return False
    return a["top_elevation"] <= b["base_elevation"] + 1e-3 or b["top_elevation"] <= a[
        "base_elevation"
    ] + 1e-3


def _classify_pair(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any] | None:
    if a["wall_id"] == b["wall_id"]:
        return None
    if _heights_disjoint(a, b):
        return {
            "level": "C",
            "relation": "height_offset",
            "wall_ids": [a["wall_id"], b["wall_id"]],
            "segment_ids": [a["segment_id"], b["segment_id"]],
            "detail": "Vertical ranges do not overlap.",
        }

    angle = _angle_between(a["direction"], b["direction"])
    acute = min(angle, math.pi - angle)
    parallel = acute <= _PARALLEL_RAD
    perpendicular = abs(angle - math.pi / 2) <= _PERPENDICULAR_RAD

    center_dist = min(
        _point_segment_distance(a["start"], b["start"], b["end"]),
        _point_segment_distance(a["end"], b["start"], b["end"]),
        _point_segment_distance(b["start"], a["start"], a["end"]),
        _point_segment_distance(b["end"], a["start"], a["end"]),
    )
    # Midpoint-to-other for better body separation estimate
    a_mid = ((a["start"][0] + a["end"][0]) / 2, (a["start"][1] + a["end"][1]) / 2)
    b_mid = ((b["start"][0] + b["end"][0]) / 2, (b["start"][1] + b["end"][1]) / 2)
    mid_dist = min(
        _point_segment_distance(a_mid, b["start"], b["end"]),
        _point_segment_distance(b_mid, a["start"], a["end"]),
    )
    center_dist = min(center_dist, mid_dist)

    max_thickness = max(a["thickness"], b["thickness"])
    sum_half = (a["thickness"] + b["thickness"]) / 2.0
    endpoint_gap = _endpoint_min_distance(a["start"], a["end"], b["start"], b["end"])

    # Axial overlap of B onto A's axis
    a_dir = a["direction"]
    a0 = 0.0
    a1 = a["length"]
    b0 = _project_scalar(b["start"], a["start"], a_dir)
    b1 = _project_scalar(b["end"], a["start"], a_dir)
    overlap = _interval_overlap(a0, a1, b0, b1)
    shorter = min(a["length"], b["length"])
    overlap_frac = overlap / shorter if shorter > 0 else 0.0

    if parallel:
        if (
            center_dist <= max(max_thickness * _DUP_CENTERLINE_FRAC, 15.0)
            and overlap_frac >= _DUP_OVERLAP_FRAC
        ):
            return {
                "level": "A",
                "relation": "parallel_duplicate",
                "wall_ids": [a["wall_id"], b["wall_id"]],
                "segment_ids": [a["segment_id"], b["segment_id"]],
                "detail": (
                    f"Parallel duplicate: centerline={center_dist:.1f}mm, "
                    f"overlap_frac={overlap_frac:.2f}"
                ),
                "centerline_mm": center_dist,
                "overlap_frac": overlap_frac,
            }
        # True body interpenetration only (no +slack). Near-adjacent parallel
        # corridors/nibs with a few mm face gap are valid architecture, not B.
        if (
            center_dist < sum_half - 5.0
            and overlap_frac >= _BAD_OVERLAP_FRAC
            and overlap >= 150.0
            and endpoint_gap > _ENDPOINT_TOL_MM
        ):
            return {
                "level": "B",
                "relation": "parallel_bad_overlap",
                "wall_ids": [a["wall_id"], b["wall_id"]],
                "segment_ids": [a["segment_id"], b["segment_id"]],
                "detail": (
                    f"Unexpected parallel body overlap: centerline={center_dist:.1f}mm, "
                    f"overlap_frac={overlap_frac:.2f}"
                ),
                "centerline_mm": center_dist,
                "overlap_frac": overlap_frac,
            }
        # Far / barely-clear parallel walls: no finding (avoid O(n²) C noise).
        if center_dist >= sum_half - 5.0:
            return None
        # Collinear end-to-end
        if center_dist <= max_thickness * 0.6 and overlap_frac < 0.05:
            if endpoint_gap <= _ENDPOINT_TOL_MM * 2:
                return {
                    "level": "C",
                    "relation": "end_to_end",
                    "wall_ids": [a["wall_id"], b["wall_id"]],
                    "segment_ids": [a["segment_id"], b["segment_id"]],
                    "detail": "Collinear end connection.",
                }

    if perpendicular or (not parallel and acute > math.radians(40)):
        # L / T / cross: endpoint near other segment or mid-body T/cross
        a_end_on_b = min(
            _point_segment_distance(a["start"], b["start"], b["end"]),
            _point_segment_distance(a["end"], b["start"], b["end"]),
        )
        b_end_on_a = min(
            _point_segment_distance(b["start"], a["start"], a["end"]),
            _point_segment_distance(b["end"], a["start"], a["end"]),
        )
        junction_dist = min(a_end_on_b, b_end_on_a, endpoint_gap)
        junction_tol = max(sum_half, _ENDPOINT_TOL_MM) + 40.0
        # True interior cross: each wall's midpoint lies on the other segment.
        interior_cross = mid_dist <= max(sum_half, 30.0) and (
            a_end_on_b > junction_tol and b_end_on_a > junction_tol
        )
        if interior_cross:
            return {
                "level": "C",
                "relation": "cross_junction",
                "wall_ids": [a["wall_id"], b["wall_id"]],
                "segment_ids": [a["segment_id"], b["segment_id"]],
                "detail": f"Architectural cross_junction (mid_dist={mid_dist:.1f}mm).",
                "junction_mm": mid_dist,
            }
        if junction_dist <= junction_tol:
            both_ends_near = (
                a_end_on_b <= junction_tol and b_end_on_a <= junction_tol
            )
            one_end_interior = (
                (a_end_on_b <= junction_tol and b_end_on_a > junction_tol)
                or (b_end_on_a <= junction_tol and a_end_on_b > junction_tol)
            )
            if both_ends_near and endpoint_gap <= junction_tol:
                relation = "L_junction"
            elif one_end_interior:
                relation = "T_junction"
            else:
                relation = "cross_junction"
            return {
                "level": "C",
                "relation": relation,
                "wall_ids": [a["wall_id"], b["wall_id"]],
                "segment_ids": [a["segment_id"], b["segment_id"]],
                "detail": f"Architectural {relation} (gap={junction_dist:.1f}mm).",
                "junction_mm": junction_dist,
            }

        # Skew/non-junction pierce at acute angle without endpoint contact.
        if not perpendicular and mid_dist < sum_half and acute < math.radians(70):
            return {
                "level": "B",
                "relation": "unexpected_cross",
                "wall_ids": [a["wall_id"], b["wall_id"]],
                "segment_ids": [a["segment_id"], b["segment_id"]],
                "detail": (
                    f"Non-junction centerline cross: mid_dist={mid_dist:.1f}mm"
                ),
            }

    return None


def _dimension_issues(segment: dict[str, Any]) -> list[dict[str, Any]]:
    issues: list[dict[str, Any]] = []
    if segment["length"] < _MIN_LENGTH_MM:
        issues.append(
            {
                "level": "A",
                "relation": "length_anomaly",
                "wall_ids": [segment["wall_id"]],
                "segment_ids": [segment["segment_id"]],
                "detail": f"Length {segment['length']:.1f}mm too small.",
            }
        )
    if isinstance(segment.get("height"), (int, float)) and (
        segment["height"] < _MIN_HEIGHT_MM or segment["height"] > _MAX_HEIGHT_MM
    ):
        issues.append(
            {
                "level": "B",
                "relation": "height_anomaly",
                "wall_ids": [segment["wall_id"]],
                "segment_ids": [segment["segment_id"]],
                "detail": f"Height {segment['height']:.1f}mm out of range.",
            }
        )
    if (
        segment["thickness"] < _MIN_THICKNESS_MM
        or segment["thickness"] > _MAX_THICKNESS_MM
    ):
        issues.append(
            {
                "level": "B",
                "relation": "thickness_anomaly",
                "wall_ids": [segment["wall_id"]],
                "segment_ids": [segment["segment_id"]],
                "detail": f"Thickness {segment['thickness']:.1f}mm out of range.",
            }
        )
    return issues


def _opening_fit_ends(wall: dict[str, Any]) -> set[str]:
    found: set[str] = set()
    raw = wall.get("opening_fit_ends")
    source = wall.get("source") if isinstance(wall.get("source"), dict) else {}
    if not isinstance(raw, list):
        raw = source.get("opening_fit_ends")
    if isinstance(raw, list):
        found.update(str(item) for item in raw if item in {"start", "end"})
    return found


def _point_near_segment(
    point: tuple[float, float],
    start: tuple[float, float],
    end: tuple[float, float],
    tol: float,
) -> bool:
    dx, dy = end[0] - start[0], end[1] - start[1]
    length2 = dx * dx + dy * dy
    if length2 <= 1e-9:
        return math.hypot(point[0] - start[0], point[1] - start[1]) <= tol
    t = max(0.0, min(1.0, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / length2))
    return math.hypot(point[0] - (start[0] + t * dx), point[1] - (start[1] + t * dy)) <= tol


def _opening_fit_holds_corner(
    wall_a: dict[str, Any],
    wall_b: dict[str, Any],
    left: dict[str, Any],
    right: dict[str, Any],
    depth: float,
) -> bool:
    """A host grown back to keep a drawing opening may meet the corner centerline.

    Butt-trimming that end would clip the opening. The leftover overlap is only
    the corner square, so it stays within half the thicker wall.
    """
    limit = max(float(left.get("thickness") or 0.0), float(right.get("thickness") or 0.0)) / 2.0 + 15.0
    if depth > limit:
        return False
    for wall, segment, other in ((wall_a, left, right), (wall_b, right, left)):
        held = _opening_fit_ends(wall)
        if "start" in held and _point_near_segment(segment["start"], other["start"], other["end"], 80.0):
            return True
        if "end" in held and _point_near_segment(segment["end"], other["start"], other["end"], 80.0):
            return True
    return False


def _solid_pair_verdict(
    walls: dict[str, Any],
    left: dict[str, Any],
    right: dict[str, Any],
    centerline: dict[str, Any] | None,
) -> tuple[dict[str, Any] | None, dict[str, int]]:
    """Combine centerline class with solid footprint overlap."""
    counters = {
        "centerline_intersections": 0,
        "junction_pairs": 0,
        "raw_solid_overlap_pairs": 0,
        "resolved_junction_pairs": 0,
        "unresolved_overlap_pairs": 0,
    }
    wall_a = walls.get(left["wall_id"])
    wall_b = walls.get(right["wall_id"])
    if not isinstance(wall_a, dict) or not isinstance(wall_b, dict):
        return centerline, counters

    if centerline is not None:
        counters["centerline_intersections"] = 1
        if centerline.get("relation") in _JUNCTION_RELATIONS:
            counters["junction_pairs"] = 1

    if not heights_overlap(wall_a, wall_b):
        # Vertical separation: keep centerline C (height_offset) if present.
        return centerline, counters

    poly_a = wall_footprint(wall_a)
    poly_b = wall_footprint(wall_b)
    if poly_a is None or poly_b is None:
        return centerline, counters

    solid_hit = polygons_overlap(poly_a, poly_b, eps=1e-3)
    depth = overlap_depth_mm(poly_a, poly_b) if solid_hit else 0.0
    if solid_hit and depth > _SOLID_CONTACT_DEPTH_MM:
        counters["raw_solid_overlap_pairs"] = 1
    elif solid_hit:
        # Edge contact / hairline penetration after trim — treat as resolved touch.
        solid_hit = False

    relation = (centerline or {}).get("relation")
    is_junction = relation in _JUNCTION_RELATIONS

    if centerline and centerline.get("level") == "A":
        return centerline, counters
    if centerline and centerline.get("level") == "B" and relation == "parallel_bad_overlap":
        counters["unresolved_overlap_pairs"] = 1
        return centerline, counters

    if is_junction and not solid_hit:
        counters["resolved_junction_pairs"] = 1
        return centerline, counters

    if is_junction and solid_hit:
        if relation == "L_junction" and _opening_fit_holds_corner(
            wall_a, wall_b, left, right, depth
        ):
            counters["resolved_junction_pairs"] = 1
            return centerline, counters
        counters["unresolved_overlap_pairs"] = 1
        return (
            {
                "level": "B",
                "relation": "junction_untrimmed",
                "wall_ids": [left["wall_id"], right["wall_id"]],
                "segment_ids": [left["segment_id"], right["segment_id"]],
                "detail": (
                    f"Centerline {relation} still has solid footprint overlap "
                    f"depth={depth:.1f}mm; ends were not butt-trimmed."
                ),
                "overlap_depth_mm": depth,
                "centerline_relation": relation,
            },
            counters,
        )

    if solid_hit and not is_junction:
        counters["unresolved_overlap_pairs"] = 1
        return (
            {
                "level": "B",
                "relation": "solid_overlap",
                "wall_ids": [left["wall_id"], right["wall_id"]],
                "segment_ids": [left["segment_id"], right["segment_id"]],
                "detail": (
                    f"Wall footprints overlap with depth={depth:.1f}mm "
                    f"without a resolved junction trim."
                ),
                "overlap_depth_mm": depth,
            },
            counters,
        )

    return centerline, counters


def assess_wall_geometry(
    walls: dict[str, Any],
    *,
    raw_count: int | None = None,
) -> dict[str, Any]:
    """Run A/B/C geometry QA on a walls dict. Does not mutate walls."""
    if not isinstance(walls, dict):
        walls = {}

    segments = _wall_segments(walls)
    findings: list[dict[str, Any]] = []
    for segment in segments:
        findings.extend(_dimension_issues(segment))

    stats = {
        "centerline_intersections": 0,
        "junction_pairs": 0,
        "raw_solid_overlap_pairs": 0,
        "resolved_junction_pairs": 0,
        "unresolved_overlap_pairs": 0,
    }

    for i in range(len(segments)):
        for j in range(i + 1, len(segments)):
            centerline = _classify_pair(segments[i], segments[j])
            verdict, counters = _solid_pair_verdict(
                walls,
                segments[i],
                segments[j],
                centerline,
            )
            for key, value in counters.items():
                stats[key] += value
            if verdict is not None:
                findings.append(verdict)

    a_findings = [f for f in findings if f["level"] == "A"]
    b_findings = [f for f in findings if f["level"] == "B"]
    c_findings = [f for f in findings if f["level"] == "C"]

    # Deduplicate source_id collisions in the input set
    source_ids: dict[str, list[str]] = {}
    for wall_id, wall in walls.items():
        if not isinstance(wall, dict):
            continue
        sid = str(wall.get("source_id") or wall_id)
        source_ids.setdefault(sid, []).append(wall_id)
    for sid, ids in source_ids.items():
        if len(ids) > 1:
            a_findings.append(
                {
                    "level": "A",
                    "relation": "duplicate_source_id",
                    "wall_ids": ids,
                    "segment_ids": ids,
                    "detail": f"Multiple walls share source_id={sid}.",
                }
            )

    findings = a_findings + b_findings + c_findings
    passed = len(a_findings) == 0 and len(b_findings) == 0
    status = "passed" if passed else "geometry_qa_failed"

    blockers = a_findings + b_findings
    blocked_ids = {
        wid
        for finding in blockers
        for wid in finding.get("wall_ids", [])
    }
    wall_logs: list[dict[str, Any]] = []
    for segment in segments:
        related = [
            f
            for f in findings
            if segment["wall_id"] in f.get("wall_ids", [])
            or segment["segment_id"] in f.get("segment_ids", [])
        ]
        level = "ok"
        if any(f["level"] == "A" for f in related):
            level = "A"
        elif any(f["level"] == "B" for f in related):
            level = "B"
        elif any(f["level"] == "C" for f in related):
            level = "C"
        if segment["wall_id"] not in blocked_ids:
            continue
        entry = {
            "wall_id": segment["wall_id"],
            "source_id": segment["source_id"],
            "generation_id": segment["generation_id"],
            "segment_id": segment["segment_id"],
            "start": list(segment["start"]) + [segment["base_elevation"]],
            "end": list(segment["end"]) + [segment["base_elevation"]],
            "length": round(segment["length"], 3),
            "thickness": segment["thickness"],
            "height": segment["height"],
            "geometry_hash": segment["geometry_hash"],
            "qa_level": level,
            "qa_relations": sorted(
                {f["relation"] for f in related if f["level"] in {"A", "B"}}
            ),
        }
        wall_logs.append(entry)
        logger.debug(
            "wall_qa wall_id=%s qa_level=%s relations=%s",
            entry["wall_id"],
            entry["qa_level"],
            entry["qa_relations"],
        )

    report = {
        "status": status,
        "passed": passed,
        "raw_count": raw_count if raw_count is not None else len(walls),
        "normalized_count": len(walls),
        "segment_count": len(segments),
        "A_dup": len(a_findings),
        "B_bad_overlap": len(b_findings),
        "C_junction": len(c_findings),
        "coord_anomaly": sum(
            1
            for f in findings
            if f.get("relation")
            in {"length_anomaly", "height_anomaly", "thickness_anomaly"}
        ),
        **stats,
        "findings": blockers,
        "wall_logs": wall_logs,
        "blockers": blockers,
    }
    return report
