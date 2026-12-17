"""2D plan geometry helpers extracted from import_pipeline."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

DEFAULT_COORDINATE_MATCH_TOLERANCE = 1.0

SOURCE_REFERENCE_TYPES = {"chat_image_attachment"}
INTERPRETATION_SOURCE_TYPES = {
    "image",
    "pdf",
    "dwg",
    "dxf",
    "sketchup",
    *SOURCE_REFERENCE_TYPES,
}
RASTER_INTERPRETATION_SOURCE_TYPES = {"image", "pdf", "chat_image_attachment"}
Y_DOWN_COORDINATE_TOKENS = ("y south", "y_down", "y-down", "y down", "image y")
Y_UP_COORDINATE_TOKENS = ("y north", "y_up", "y-up", "y up", "model y")
POINT_FIELD_KEYS = {
    "anchor",
    "center",
    "end",
    "label_anchor",
    "label_point",
    "max",
    "min",
    "position",
    "source_anchor",
    "source_label_anchor",
    "source_point",
    "start",
    "text_anchor",
}
POINT_SEQUENCE_KEYS = {
    "footprint",
    "outline",
    "path",
    "polygon",
    "polyline",
    "segment",
}


def normalize_3d_point(point: list[Any], *, label: str) -> list[float]:
    """Return one normalized 3D point or raise a ValueError."""
    if not isinstance(point, list) or len(point) != 3:
        raise ValueError(f"{label} must be a 3D point.")
    z = point[2]
    return [float(point[0]), float(point[1]), None if z is None else float(z)]


def wall_axis(path: list[Any], tolerance: float = 1e-6) -> str | None:
    """Return x for vertical walls, y for horizontal walls, else None."""
    if not isinstance(path, list) or len(path) < 2:
        return None
    start = path[0]
    end = path[-1]
    dx = abs(float(start[0]) - float(end[0]))
    dy = abs(float(start[1]) - float(end[1]))
    if dx <= tolerance and dy > tolerance:
        return "x"
    if dy <= tolerance and dx > tolerance:
        return "y"
    return None


def wall_variable_axis(axis: str) -> str:
    """Return the axis that varies along an axis-aligned wall."""
    return "y" if axis == "x" else "x"


def polygon_area_mm2(points: list[list[float]]) -> float:
    """Return the absolute XY area for one footprint polygon."""
    if len(points) < 3:
        return 0.0
    area = 0.0
    for index, start in enumerate(points):
        end = points[(index + 1) % len(points)]
        area += start[0] * end[1] - end[0] * start[1]
    return abs(area) / 2.0


def polygon_bounds(points: list[list[float]]) -> tuple[float, float, float, float]:
    """Return footprint bounds as min_x, max_x, min_y, max_y."""
    if not points:
        raise ValueError("footprint must contain at least one point.")
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    return min(xs), max(xs), min(ys), max(ys)


def bounds_overlap_area_mm2(
    first: tuple[float, float, float, float],
    second: tuple[float, float, float, float],
) -> float:
    """Return axis-aligned bounds overlap area in square millimeters."""
    min_x = max(first[0], second[0])
    max_x = min(first[1], second[1])
    min_y = max(first[2], second[2])
    max_y = min(first[3], second[3])
    if max_x <= min_x or max_y <= min_y:
        return 0.0
    return (max_x - min_x) * (max_y - min_y)


def clip_polygon_to_half_plane(
    points: list[list[float]],
    *,
    boundary: str,
    value: float,
) -> list[list[float]]:
    """Clip an XY polygon to one axis-aligned half-plane."""
    if not points:
        return []

    def inside(point: list[float]) -> bool:
        if boundary == "left":
            return point[0] >= value
        if boundary == "right":
            return point[0] <= value
        if boundary == "bottom":
            return point[1] >= value
        if boundary == "top":
            return point[1] <= value
        raise ValueError(f"unknown clip boundary: {boundary}")

    def intersection(start: list[float], end: list[float]) -> list[float]:
        dx = end[0] - start[0]
        dy = end[1] - start[1]
        if boundary in {"left", "right"}:
            ratio = 0.0 if dx == 0 else (value - start[0]) / dx
            return [value, start[1] + ratio * dy, 0.0]
        ratio = 0.0 if dy == 0 else (value - start[1]) / dy
        return [start[0] + ratio * dx, value, 0.0]

    clipped: list[list[float]] = []
    previous = points[-1]
    previous_inside = inside(previous)
    for current in points:
        current_inside = inside(current)
        if current_inside:
            if not previous_inside:
                clipped.append(intersection(previous, current))
            clipped.append([float(current[0]), float(current[1]), 0.0])
        elif previous_inside:
            clipped.append(intersection(previous, current))
        previous = current
        previous_inside = current_inside
    return clipped


def polygon_overlap_with_bounds_area_mm2(
    footprint: list[list[float]],
    bounds: tuple[float, float, float, float],
) -> float:
    """Return actual polygon overlap area with axis-aligned bounds."""
    min_x, max_x, min_y, max_y = bounds
    clipped = [[float(point[0]), float(point[1]), 0.0] for point in footprint]
    for boundary, value in (
        ("left", min_x),
        ("right", max_x),
        ("bottom", min_y),
        ("top", max_y),
    ):
        clipped = clip_polygon_to_half_plane(
            clipped,
            boundary=boundary,
            value=value,
        )
        if not clipped:
            return 0.0
    return polygon_area_mm2(clipped)


def point_on_segment_2d(
    point: list[float],
    start: list[float],
    end: list[float],
    *,
    tolerance: float = DEFAULT_COORDINATE_MATCH_TOLERANCE,
) -> bool:
    """Return whether a point lies on an XY segment within tolerance."""
    px, py = float(point[0]), float(point[1])
    sx, sy = float(start[0]), float(start[1])
    ex, ey = float(end[0]), float(end[1])
    cross = (px - sx) * (ey - sy) - (py - sy) * (ex - sx)
    if abs(cross) > tolerance * max(abs(ex - sx), abs(ey - sy), 1.0):
        return False
    return (
        min(sx, ex) - tolerance <= px <= max(sx, ex) + tolerance
        and min(sy, ey) - tolerance <= py <= max(sy, ey) + tolerance
    )


def point_in_polygon_2d(
    point: list[float],
    polygon: list[list[float]],
    *,
    tolerance: float = DEFAULT_COORDINATE_MATCH_TOLERANCE,
) -> bool:
    """Return whether an XY point is inside or on a polygon boundary."""
    if len(polygon) < 3:
        return False
    px, py = float(point[0]), float(point[1])
    inside = False
    previous = polygon[-1]
    for current in polygon:
        if point_on_segment_2d(
            point,
            previous,
            current,
            tolerance=tolerance,
        ):
            return True
        y1 = float(previous[1])
        y2 = float(current[1])
        x1 = float(previous[0])
        x2 = float(current[0])
        if (y1 > py) != (y2 > py):
            intersection_x = x1 + (py - y1) * (x2 - x1) / (y2 - y1)
            if intersection_x >= px - tolerance:
                inside = not inside
        previous = current
    return inside


def normalize_label_anchor(value: Any) -> list[float] | None:
    """Return a source label anchor point from a candidate or constraint."""
    raw = (
        value.get("label_anchor")
        or value.get("label_point")
        or value.get("text_anchor")
        or value.get("source_label_anchor")
        if isinstance(value, dict)
        else None
    )
    if isinstance(raw, dict):
        raw = raw.get("point") or raw.get("position")
    if not isinstance(raw, list) or len(raw) < 2:
        return None
    if len(raw) == 2:
        raw = [raw[0], raw[1], 0]
    return normalize_3d_point(raw, label="source label anchor")


def footprint_from_payload(value: Any, *, label: str) -> list[list[float]]:
    """Return a normalized 3D footprint from a source interpretation payload."""
    if not isinstance(value, list) or len(value) < 3:
        raise ValueError(f"{label} must contain at least three points.")
    return [
        normalize_3d_point(point, label=f"{label}[{index}]")
        for index, point in enumerate(value)
    ]


def source_interpretation_quality_flags(source_type: str) -> list[str]:
    """Return base quality flags for interpretation-driven import."""
    flags = ["source_interpretation_used"]
    if source_type in RASTER_INTERPRETATION_SOURCE_TYPES:
        flags.append("raster_or_document_interpretation")
    if source_type in {"dwg", "dxf"}:
        flags.append("cad_layers_not_semantically_verified")
    if source_type == "chat_image_attachment":
        flags.extend(
            [
                "chat_attachment_no_local_source_file",
                "source_file_backed_import_pending",
            ]
        )
    if source_type == "unknown":
        flags.append("unknown_source_type")
    return flags


def load_source_interpretation(path: str | Path) -> dict[str, Any]:
    """Load the optional structured extraction used before truth generation."""
    source_path = Path(path).expanduser().resolve()
    if not source_path.exists() or not source_path.is_file():
        raise FileNotFoundError(f"source interpretation not found: {source_path}")
    try:
        data = json.loads(source_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise ValueError(f"source interpretation is not valid JSON: {error}") from error
    if not isinstance(data, dict):
        raise ValueError("source interpretation must be a JSON object.")
    return data


def require_known_source_for_interpretation(
    source_type: str,
    manifest: dict[str, Any],
) -> None:
    """Reject source interpretations without a recognized source provenance."""
    if source_type in INTERPRETATION_SOURCE_TYPES:
        return
    source = manifest.get("source", {}) if isinstance(manifest, dict) else {}
    filename = source.get("filename") or source.get("stored_path") or "unknown source"
    raise ValueError(
        "source_interpretation_path requires a registered source file or an "
        f"official source_reference with a recognized source type, got {source_type!r} "
        f"for {filename!r}. Do not use text notes or ad hoc placeholders as "
        "image import sources; use source_path for a local file or source_reference "
        "for a chat/CLI attachment that has no local path."
    )


def coordinate_system_text(interpretation: dict[str, Any]) -> str:
    """Return the source interpretation coordinate-system description."""
    scale = interpretation.get("scale", {})
    value = None
    if isinstance(scale, dict):
        value = (
            scale.get("coordinate_system")
            or scale.get("source_coordinate_system")
            or scale.get("orientation")
        )
    value = value or interpretation.get("coordinate_system")
    return str(value or "").strip().lower()


def coordinate_system_is_y_down(interpretation: dict[str, Any]) -> bool:
    """Return whether the interpretation uses image/PDF-style Y-down space."""
    text = coordinate_system_text(interpretation)
    if not text:
        return False
    if any(token in text for token in Y_UP_COORDINATE_TOKENS):
        return False
    return any(token in text for token in Y_DOWN_COORDINATE_TOKENS)


def numeric_point(value: Any) -> list[float] | None:
    """Return a numeric 3D point from a source value when possible."""
    if not isinstance(value, list) or len(value) < 2:
        return None
    try:
        x = float(value[0])
        y = float(value[1])
        z = float(value[2]) if len(value) >= 3 else 0.0
    except (TypeError, ValueError):
        return None
    return [x, y, z]


def collect_plan_points(value: Any, *, key: str | None = None) -> list[list[float]]:
    """Collect source plan points from known geometry fields."""
    points: list[list[float]] = []
    if isinstance(value, dict):
        for child_key, child_value in value.items():
            points.extend(collect_plan_points(child_value, key=str(child_key)))
        return points
    if not isinstance(value, list):
        return points

    if key in POINT_FIELD_KEYS:
        point = numeric_point(value)
        if point is not None:
            return [point]
    if key in POINT_SEQUENCE_KEYS:
        for item in value:
            point = numeric_point(item)
            if point is not None:
                points.append(point)
            elif isinstance(item, (dict, list)):
                points.extend(collect_plan_points(item))
        return points
    for item in value:
        if isinstance(item, dict):
            points.extend(collect_plan_points(item))
    return points


def interpretation_plan_depth(interpretation: dict[str, Any]) -> tuple[float, str]:
    """Return the plan depth used for Y-down to Y-up conversion."""
    scale = interpretation.get("scale", {})
    if isinstance(scale, dict):
        for key in ("depth", "height", "source_depth", "plan_depth"):
            value = scale.get(key)
            if value is not None:
                depth = float(value)
                if depth > 0:
                    return depth, f"scale.{key}"
    points = collect_plan_points(interpretation)
    if points:
        max_y = max(point[1] for point in points)
        if max_y > 0:
            return max_y, "inferred_from_source_geometry"
    raise ValueError(
        "Cannot transform image/PDF Y-down source coordinates without a positive "
        "plan depth in source_interpretation.scale.depth or source geometry."
    )


def transform_y_down_point(point: list[Any], depth: float) -> list[float]:
    """Transform one image-space Y-down point into model-space Y-up coordinates."""
    normalized = numeric_point(point)
    if normalized is None:
        raise ValueError(f"invalid source point for coordinate transform: {point!r}")
    return [normalized[0], depth - normalized[1], normalized[2]]


def transform_y_down_bounds(bounds: Any, depth: float) -> Any:
    """Transform a source bounds payload from Y-down to Y-up coordinates."""
    if isinstance(bounds, dict):
        min_point = bounds.get("min")
        max_point = bounds.get("max")
        if min_point is None or max_point is None:
            return {
                key: transform_y_down_value(key, value, depth)
                for key, value in bounds.items()
            }
        transformed = [
            transform_y_down_point(min_point, depth),
            transform_y_down_point(max_point, depth),
        ]
        min_x = min(point[0] for point in transformed)
        max_x = max(point[0] for point in transformed)
        min_y = min(point[1] for point in transformed)
        max_y = max(point[1] for point in transformed)
        min_z = min(point[2] for point in transformed)
        max_z = max(point[2] for point in transformed)
        result = dict(bounds)
        result["min"] = [min_x, min_y, min_z]
        result["max"] = [max_x, max_y, max_z]
        return result
    if isinstance(bounds, list) and len(bounds) == 4:
        try:
            min_x = min(float(bounds[0]), float(bounds[2]))
            max_x = max(float(bounds[0]), float(bounds[2]))
            first_y = depth - float(bounds[1])
            second_y = depth - float(bounds[3])
            return [min_x, min(first_y, second_y), max_x, max(first_y, second_y)]
        except (TypeError, ValueError):
            return bounds
    return bounds


def transform_y_down_point_sequence(values: Any, depth: float) -> Any:
    """Transform a sequence containing source points or segment objects."""
    if not isinstance(values, list):
        return values
    transformed: list[Any] = []
    for item in values:
        point = numeric_point(item)
        if point is not None:
            transformed.append(transform_y_down_point(item, depth))
        elif isinstance(item, dict):
            transformed.append(
                {
                    key: transform_y_down_value(key, value, depth)
                    for key, value in item.items()
                }
            )
        elif isinstance(item, list):
            transformed.append(transform_y_down_point_sequence(item, depth))
        else:
            transformed.append(item)
    return transformed


def transform_y_down_value(key: str, value: Any, depth: float) -> Any:
    """Transform known coordinate-bearing fields from Y-down to Y-up."""
    if key == "bounds":
        return transform_y_down_bounds(value, depth)
    if key in POINT_FIELD_KEYS:
        if isinstance(value, dict):
            return {
                child_key: transform_y_down_value(child_key, child_value, depth)
                for child_key, child_value in value.items()
            }
        point = numeric_point(value)
        return transform_y_down_point(value, depth) if point is not None else value
    if key in POINT_SEQUENCE_KEYS or key == "segments":
        return transform_y_down_point_sequence(value, depth)
    if isinstance(value, dict):
        return {
            child_key: transform_y_down_value(child_key, child_value, depth)
            for child_key, child_value in value.items()
        }
    if isinstance(value, list):
        return [
            transform_y_down_value("", item, depth) if isinstance(item, dict) else item
            for item in value
        ]
    return value


def source_interval_mode(value: dict[str, Any]) -> str:
    """Return the declared interval semantics for source opening evidence."""
    for key in ("interval_mode", "source_interval_mode", "host_interval_mode"):
        if value.get(key):
            return str(value[key]).strip().lower()
    return "wall_coordinate"


def interval_is_offset_mode(value: dict[str, Any]) -> bool:
    """Return whether an opening interval already represents wall offset."""
    return source_interval_mode(value) in {
        "offset",
        "wall_offset",
        "distance_from_start",
        "distance",
    }


def normalize_interval_values(interval: Any) -> list[float] | None:
    """Return a sorted numeric two-value interval."""
    if not isinstance(interval, (list, tuple)) or len(interval) != 2:
        return None
    try:
        first = float(interval[0])
        second = float(interval[1])
    except (TypeError, ValueError):
        return None
    if first == second:
        return None
    return [min(first, second), max(first, second)]


def transform_y_down_opening_intervals(
    interpretation: dict[str, Any],
    *,
    depth: float,
) -> None:
    """Transform vertical-wall source intervals after Y-down point conversion."""
    walls_by_id = {
        str(wall.get("wall_id") or wall.get("id")): wall
        for wall in interpretation.get("walls", interpretation.get("wall_candidates", []))
        if isinstance(wall, dict) and (wall.get("wall_id") or wall.get("id"))
    }
    for opening in interpretation.get("openings", []):
        if not isinstance(opening, dict) or interval_is_offset_mode(opening):
            continue
        host_wall = walls_by_id.get(str(opening.get("host_wall", "")))
        if not isinstance(host_wall, dict):
            continue
        host_axis = wall_axis(host_wall.get("path", []))
        if host_axis is None or wall_variable_axis(host_axis) != "y":
            continue
        for key in ("source_interval", "interval", "host_interval"):
            interval = normalize_interval_values(opening.get(key))
            if interval is None:
                continue
            transformed = [depth - interval[1], depth - interval[0]]
            opening[key] = [min(transformed), max(transformed)]
        opening["source_interval_mode"] = "wall_coordinate"
        opening["source_interval_coordinate_system"] = "model_y_up"


def normalize_source_interpretation_coordinates(
    interpretation: dict[str, Any],
    *,
    source_type: str,
) -> tuple[dict[str, Any], dict[str, Any] | None, list[str]]:
    """Normalize source interpretation coordinates before truth generation."""
    if not coordinate_system_is_y_down(interpretation):
        return interpretation, None, []
    if source_type not in RASTER_INTERPRETATION_SOURCE_TYPES:
        return interpretation, None, []

    depth, depth_source = interpretation_plan_depth(interpretation)
    transformed = copy.deepcopy(interpretation)
    for key, value in list(transformed.items()):
        transformed[key] = transform_y_down_value(key, value, depth)
    transform_y_down_opening_intervals(transformed, depth=depth)

    scale = transformed.setdefault("scale", {})
    if isinstance(scale, dict):
        original_coordinate_system = coordinate_system_text(interpretation)
        scale["source_coordinate_system"] = original_coordinate_system
        scale["coordinate_system"] = "x east, y north, origin at transformed source south edge"
        scale["coordinate_transform"] = {
            "type": "image_y_down_to_model_y_up",
            "source_depth": depth,
            "source_depth_from": depth_source,
        }
    assumptions = transformed.setdefault("assumptions", [])
    if isinstance(assumptions, list):
        assumptions.append(
            "Image/PDF Y-down source coordinates were transformed into model Y-up coordinates before truth generation."
        )
    transform_info = {
        "type": "image_y_down_to_model_y_up",
        "source_depth": depth,
        "source_depth_from": depth_source,
    }
    return transformed, transform_info, ["source_y_down_coordinates_transformed"]

