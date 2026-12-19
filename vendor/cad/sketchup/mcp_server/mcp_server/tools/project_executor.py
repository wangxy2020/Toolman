"""Build bridge execution traces from project design_model.json truth."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timezone
import json
import logging
import math
import re
import uuid
from pathlib import Path
from typing import Any

from mcp_server.resources.design_model_schema import (
    create_empty_template,
    load_design_model,
    save_design_model,
)
from mcp_server.resources.project_files import find_design_model_path
from mcp_server.tools import placement_tools
from mcp_server.tools.local_library_search import (
    get_component_by_id,
    load_effective_library,
)
from mcp_server.tools.trace_executor import (
    execute_bridge_operations,
    sync_execution_report_to_design_model,
)
from mcp_server.tools.wall_geometry_qa import (
    assess_wall_geometry,
    enrich_wall_standard_fields,
    geometry_hash_for_wall,
)
from mcp_server.tools.floorplan_topology import (
    apply_topology_to_design_model,
    assess_topology_qa,
    rebuild_floorplan_topology,
)
from mcp_server.tools.furniture_clearance_qa import assess_furniture_clearance
from mcp_server.tools.sheet_layout import is_preview_only_instance
from mcp_server.tools.wall_solid_geometry import apply_oblique_end_cuts, valid_end_cuts
from mcp_server.tools.wall_layout_normalize import (
    align_orthogonal_wall_butts_stable,
    close_orthogonal_l_corners,
    collapse_and_cull_walls,
    dedupe_parallel_wall_solids,
    absorb_short_opening_piers,
    drop_degenerate_walls,
    drop_thickness_spanning_stubs,
    extend_hosts_to_fit_openings,
    fit_import_spaces_to_walls,
    normalize_imported_wall_layout,
    prefer_richer_import_openings,
    prefer_richer_import_walls,
    remove_collinear_contained_wall_segments,
    rehost_openings_to_nearest_walls,
    resolve_hosted_opening_overlaps,
    shift_openings_for_moved_wall_starts,
    walls_from_interpretation_document,
)
from mcp_server.tools.component_execution_metrics import (
    summarize_component_execution_metrics,
)
from mcp_server.tools.organize_entities import explode_organize_folders

logger = logging.getLogger(__name__)


DEFAULT_WALL_THICKNESS = 100.0
MIN_WALL_SEGMENT_LENGTH = 1.0
DEFAULT_CLEAN_LAYERS = [
    "Walls",
    "Doors",
    "Windows",
    "Fixtures",
    "Furniture",
    "Lighting",
    "Materials",
    # Floors and ceilings are rebuilt by their own recipes, which wipe those
    # layers first. A wall replay must leave them in the scene.
]
POST_CLEAN_AUDIT_LAYER = "Layer0"
POST_CLEAN_AUDIT_LIMIT = 1000
_IMPORT_WALL_ID_RE = re.compile(
    r"^(?P<prefix>import_\d+_)?(?P<body>wall_(?P<num>\d+)|.+)$",
    re.IGNORECASE,
)


def _walls_require_closed_topology(walls: dict[str, Any] | None) -> bool:
    """Hard topology gate only for CAD-scale / import-provenance shells."""
    if not isinstance(walls, dict) or not walls:
        return False
    for wall in walls.values():
        if not isinstance(wall, dict):
            continue
        source = wall.get("source")
        if isinstance(source, dict) and source.get("import_id"):
            return True
        source_id = str(wall.get("source_id") or "")
        if source_id.startswith("import_"):
            return True
        wall_id_hint = str(wall.get("id") or "")
        if wall_id_hint.startswith("import_") or source_id.startswith("import"):
            return True
    return len(walls) >= 4


def utc_now() -> str:
    """Return an ISO8601 UTC timestamp."""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def wall_outliner_name(wall_id: str, wall: dict[str, Any] | None = None) -> str:
    """Human Outliner label without useless import_001_ prefix.

    ``import_001_wall_087`` → ``墙_087``; explicit wall['name'] wins when set
    and not itself an import-prefixed id.
    """
    if isinstance(wall, dict):
        explicit = wall.get("name")
        if isinstance(explicit, str) and explicit.strip():
            explicit = explicit.strip()
            if not re.match(r"^import_\d+_", explicit, re.I):
                return explicit
    text = str(wall_id or "").strip()
    match = _IMPORT_WALL_ID_RE.match(text)
    if match:
        body = match.group("body")
        num = match.group("num")
        if num:
            return f"墙_{num}"
        if body.lower().startswith("wall_"):
            return f"墙_{body.split('_', 1)[-1]}"
        return body
    return text or "墙"


def _xyz(value: Any, field_name: str) -> list[float]:
    """Return a three-number coordinate list."""
    if not isinstance(value, list) or len(value) != 3:
        raise ValueError(f"{field_name} must be a three-number list.")
    return [float(value[0]), float(value[1]), float(value[2])]


def _segment_length(start: list[float], end: list[float]) -> float:
    """Return the length of a wall baseline segment in millimeters."""
    return math.dist(start, end)


def _wall_path_length(path: list[Any], wall_id: str) -> float:
    """Return total baseline length for a wall path."""
    length = 0.0
    for index in range(len(path) - 1):
        start = _xyz(path[index], f"{wall_id}.path[{index}]")
        end = _xyz(path[index + 1], f"{wall_id}.path[{index + 1}]")
        length += _segment_length(start, end)
    return length


DEFAULT_WINDOW_SILL_MM = 900.0
DEFAULT_WINDOW_HEIGHT_MM = 1500.0
DEFAULT_DOOR_HEIGHT_MM = 2100.0
_OPENING_HEAD_CLEARANCE_MM = 40.0
_MIN_OPENING_HEIGHT_MM = 300.0


def resolve_opening_verticals(
    opening: dict[str, Any],
    wall: dict[str, Any] | None,
) -> tuple[float, float, list[str]]:
    """Return (height, sill, assumed_fields) for a hosted opening.

    Parse often leaves window height and sill unconfirmed. Those openings still
    have to be cut, so missing values use a residential default and are marked
    for confirmation. A short wall lowers the sill so the opening still fits.
    """
    kind = str(opening.get("type") or "opening")
    try:
        wall_height = float(wall.get("height")) if isinstance(wall, dict) and isinstance(wall.get("height"), (int, float)) else 2700.0
    except (TypeError, ValueError):
        wall_height = 2700.0
    if wall_height <= 0:
        wall_height = 2700.0
    assumed: list[str] = []
    raw_height = opening.get("height")
    raw_sill = opening.get("sill_height")
    height = float(raw_height) if isinstance(raw_height, (int, float)) and float(raw_height) > 0 else None
    sill = float(raw_sill) if isinstance(raw_sill, (int, float)) else None
    floor_opening = kind in {"door", "passage"} or (
        kind == "opening" and (sill is None or sill <= 0)
    )
    if floor_opening:
        if sill is None:
            sill = 0.0
        if height is None:
            height = min(DEFAULT_DOOR_HEIGHT_MM, max(_MIN_OPENING_HEIGHT_MM, wall_height - _OPENING_HEAD_CLEARANCE_MM))
            assumed.append("height")
    else:
        if sill is None:
            sill = DEFAULT_WINDOW_SILL_MM
            assumed.append("sill_height")
        if height is None:
            height = DEFAULT_WINDOW_HEIGHT_MM
            assumed.append("height")
    # An explicit opening may reach the wall top. The 40 mm head clearance is
    # only for a height the parser left blank.
    available = wall_height
    if sill + height > available:
        # Keep a usable opening. A low wall lowers the sill before the height
        # collapses to the minimum slot.
        height = min(height, max(_MIN_OPENING_HEIGHT_MM, available))
        sill = max(0.0, min(sill, available - height))
        if sill + height > available:
            height = max(_MIN_OPENING_HEIGHT_MM, available - sill)
        if "sill_height" not in assumed:
            assumed.append("sill_height")
        if "height" not in assumed:
            assumed.append("height")
    return round(height, 1), round(sill, 1), assumed


def fill_pending_opening_verticals(
    openings: dict[str, Any],
    walls: dict[str, Any],
) -> dict[str, Any]:
    """Write assumed sill and height onto openings that parse left unconfirmed."""
    if not isinstance(openings, dict):
        return openings
    filled: dict[str, Any] = {}
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            filled[opening_id] = opening
            continue
        host = walls.get(str(opening.get("host_wall") or "")) if isinstance(walls, dict) else None
        height, sill, assumed = resolve_opening_verticals(opening, host if isinstance(host, dict) else None)
        if not assumed and isinstance(opening.get("height"), (int, float)) and isinstance(opening.get("sill_height"), (int, float)):
            filled[opening_id] = opening
            continue
        updated = dict(opening)
        updated["height"] = height
        updated["sill_height"] = sill
        if assumed:
            source = dict(updated["source"]) if isinstance(updated.get("source"), dict) else {}
            assumptions = list(source.get("assumptions") or [])
            note = "窗台和窗高图纸未确认，落模使用推定尺寸" if str(updated.get("type") or "") == "window" else "洞口高度图纸未确认，落模使用推定尺寸"
            if note not in assumptions:
                assumptions.append(note)
            source["assumptions"] = assumptions
            updated["source"] = source
            updated["verticals_assumed"] = assumed
        filled[opening_id] = updated
    return filled


def _opening_intervals_for_wall(
    wall_id: str,
    wall: dict[str, Any],
    openings: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    """Return hosted opening intervals measured along the wall path."""
    if not openings:
        return []

    path = wall.get("path")
    if not isinstance(path, list) or len(path) < 2:
        return []

    wall_length = _wall_path_length(path, wall_id)
    intervals: list[dict[str, Any]] = []
    for opening_id in sorted(openings):
        opening = openings[opening_id]
        if not isinstance(opening, dict) or opening.get("host_wall") != wall_id:
            continue
        height, sill, _assumed = resolve_opening_verticals(opening, wall)
        if height <= 0:
            continue
        opening = {**opening, "height": height, "sill_height": sill}
        try:
            offset = float(opening.get("offset", 0))
            width = float(opening.get("width", 0))
        except (TypeError, ValueError):
            continue
        if width <= 0:
            continue
        start = max(offset, 0.0)
        end = min(offset + width, wall_length)
        if end - start <= MIN_WALL_SEGMENT_LENGTH:
            continue
        interval = {
            "opening_id": opening_id,
            "start": start,
            "end": end,
            "opening": opening,
        }
        intervals.append(interval)

    intervals.sort(key=lambda interval: (interval["start"], interval["end"]))
    return intervals


def _openings_for_wall_span(
    span_start: float,
    span_end: float,
    opening_intervals: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Return hosted openings that overlap one wall segment span."""
    span_openings: list[dict[str, Any]] = []
    for interval in opening_intervals:
        opening_start = max(float(interval["start"]), span_start)
        opening_end = min(float(interval["end"]), span_end)
        if opening_end <= span_start or opening_start >= span_end:
            continue
        if opening_end - opening_start <= MIN_WALL_SEGMENT_LENGTH:
            continue

        opening = interval["opening"]
        opening_type = str(opening.get("type") or "opening")
        raw_sill = opening.get("sill_height")
        if isinstance(raw_sill, (int, float)):
            sill_height = float(raw_sill)
        elif opening_type in {"door", "passage"}:
            sill_height = 0.0
        else:
            sill_height = DEFAULT_WINDOW_SILL_MM
        raw_height = opening.get("height")
        opening_height = float(raw_height) if isinstance(raw_height, (int, float)) and float(raw_height) > 0 else (
            DEFAULT_DOOR_HEIGHT_MM if opening_type in {"door", "passage"} else DEFAULT_WINDOW_HEIGHT_MM
        )
        hosted_opening: dict[str, Any] = {
            "opening_id": interval["opening_id"],
            "type": opening_type,
            "offset": opening_start - span_start,
            "width": opening_end - opening_start,
            "height": opening_height,
            "sill_height": sill_height,
            "layer": opening.get("layer"),
        }
        if opening.get("name"):
            hosted_opening["name"] = str(opening["name"])
        if opening.get("infill") == "none":
            hosted_opening["infill"] = "none"
        if opening.get("swing_direction"):
            hosted_opening["swing_direction"] = opening["swing_direction"]
        if opening.get("open_side"):
            hosted_opening["open_side"] = opening["open_side"]
        if opening_type == "door" and isinstance(opening.get("leaf_thickness_mm"), (int, float)):
            hosted_opening["leaf_thickness_mm"] = float(opening["leaf_thickness_mm"])
        if opening.get("open_to_space"):
            hosted_opening["open_to_space"] = opening["open_to_space"]
        span_openings.append(hosted_opening)
    return span_openings


def _manifest_dimensions(component: dict[str, Any]) -> dict[str, float]:
    """Return normalized dimensions from a component manifest."""
    dimensions = component.get("dimensions")
    if isinstance(dimensions, dict):
        return {
            "width": float(dimensions["width"]),
            "depth": float(dimensions["depth"]),
            "height": float(dimensions["height"]),
        }

    bounds = component.get("bounds")
    if isinstance(bounds, dict):
        min_point = _xyz(bounds.get("min"), "component.bounds.min")
        max_point = _xyz(bounds.get("max"), "component.bounds.max")
        return {
            "width": max_point[0] - min_point[0],
            "depth": max_point[1] - min_point[1],
            "height": max_point[2] - min_point[2],
        }

    raise ValueError(f"Component dimensions are missing: {component.get('id')}")


def _instance_dimensions(
    instance: dict[str, Any],
    component: dict[str, Any],
) -> dict[str, float]:
    """Return instance dimensions, falling back to manifest dimensions."""
    dimensions = instance.get("dimensions")
    if isinstance(dimensions, dict):
        return {
            "width": float(dimensions["width"]),
            "depth": float(dimensions["depth"]),
            "height": float(dimensions["height"]),
        }
    return _manifest_dimensions(component)


def resolve_project_skp_path(
    skp_path: str,
    project_path: str | Path | None = None,
) -> str:
    """Resolve environment and project-relative SKP paths for bridge payloads."""
    resolved = placement_tools.resolve_skp_path(str(skp_path))
    path = Path(resolved).expanduser()
    if path.is_absolute():
        return str(path)
    if project_path is None:
        return resolved
    return str((Path(project_path).expanduser().resolve() / path).resolve())


def resolve_library_component(
    instance: dict[str, Any],
    library: dict[str, Any],
) -> dict[str, Any] | None:
    """Resolve a library entry by component_ref, then by an exact instance name."""
    component_ref = instance.get("component_ref")
    if component_ref:
        return get_component_by_id(str(component_ref), library_data=library)
    name = str(instance.get("name") or "").strip()
    if not name:
        return None
    name_lower = name.lower()
    for component in library.get("components", []):
        if not isinstance(component, dict):
            continue
        terms = placement_tools.component_search_terms(component)
        if any(name_lower == str(term).lower() for term in terms):
            return component
    return None


def bridge_operation_for_procedural_component(
    instance_id: str,
    instance: dict[str, Any],
    *,
    default_layer: str = "Furniture",
) -> dict[str, Any]:
    """Place a sized box when the instance has no library model."""
    dimensions = instance.get("dimensions")
    if not isinstance(dimensions, dict):
        raise ValueError(f"{instance_id}.dimensions are missing")
    normalized = {
        "width": float(dimensions["width"]),
        "depth": float(dimensions["depth"]),
        "height": float(dimensions["height"]),
    }
    if min(normalized.values()) <= 0:
        raise ValueError(f"{instance_id}.dimensions must be positive")
    return {
        "operation_id": f"place_{instance_id}",
        "operation_type": "place_component",
        "payload": {
            "component_id": instance_id,
            "instance_id": instance_id,
            "name": instance.get("name") or instance_id,
            "skp_path": "",
            "procedural_fallback": "box_component",
            "dimensions": normalized,
            "layer": instance.get("layer", default_layer),
            "position": _xyz(instance.get("position"), f"{instance_id}.position"),
            "rotation": float(instance.get("rotation", 0)),
            "scale": float(instance.get("scale", 1)),
        },
        "rollback_on_failure": True,
    }


def bridge_operation_for_component_instance(
    instance_id: str,
    instance: dict[str, Any],
    component: dict[str, Any],
    project_path: str | Path | None = None,
    *,
    default_layer: str = "Other",
) -> dict[str, Any]:
    """Build one place_component operation from a design model instance."""
    raw_skp_path = instance.get("skp_path") or placement_tools.component_skp_path(component)
    assets = component.get("assets", {})
    dimensions = _instance_dimensions(instance, component)

    return {
        "operation_id": f"place_{instance_id}",
        "operation_type": "place_component",
        "payload": {
            "component_id": component["id"],
            "instance_id": instance_id,
            "name": instance.get("name") or component.get("name") or instance_id,
            "skp_path": resolve_project_skp_path(raw_skp_path, project_path),
            "procedural_fallback": assets.get("procedural_fallback") or "box_component",
            "dimensions": dimensions,
            "layer": instance.get("layer", default_layer),
            "position": _xyz(instance.get("position"), f"{instance_id}.position"),
            "rotation": float(instance.get("rotation", 0)),
            "scale": float(instance.get("scale", 1)),
        },
        "rollback_on_failure": True,
    }


def bridge_operation_for_lighting_instance(
    instance_id: str,
    instance: dict[str, Any],
    component: dict[str, Any] | None,
    project_path: str | Path | None = None,
    *,
    ceiling_height: float,
) -> dict[str, Any]:
    """Build a bridge operation for a design model lighting instance."""
    if component is not None:
        return bridge_operation_for_component_instance(
            instance_id=instance_id,
            instance={
                **instance,
                "name": instance.get("name") or component.get("name") or instance_id,
                "layer": instance.get("layer", "Lighting"),
            },
            component=component,
            project_path=project_path,
            default_layer="Lighting",
        )

    position = _xyz(instance.get("position"), f"{instance_id}.position")
    lighting_type = str(instance.get("type") or "other")
    dimensions = placement_tools.lighting_fallback_dimensions(
        lighting_type,
        instance.get("dimensions") if isinstance(instance.get("dimensions"), dict) else None,
    )
    anchor = "ceiling" if lighting_type in placement_tools.CEILING_LIGHTING_TYPES else "floor"
    return {
        "operation_id": f"place_{instance_id}",
        "operation_type": "place_lighting",
        "payload": {
            "instance_id": instance_id,
            "name": instance.get("name") or instance_id,
            "layer": instance.get("layer", "Lighting"),
            "lighting_type": lighting_type,
            "position": position,
            "ceiling_height": ceiling_height,
            "mount_height": position[2],
            "rotation": float(instance.get("rotation", 0)),
            "scale": float(instance.get("scale", 1)),
            "procedural_fallback": "box_light",
            "dimensions": dimensions,
            "anchor": anchor,
        },
        "rollback_on_failure": True,
    }


def bridge_operations_for_space(
    space_id: str,
    space: dict[str, Any],
    *,
    wall_thickness: float = DEFAULT_WALL_THICKNESS,
) -> list[dict[str, Any]]:
    """Build rectangular wall operations from a space bounds object."""
    bounds = space.get("bounds", {})
    min_point = _xyz(bounds.get("min"), f"{space_id}.bounds.min")
    max_point = _xyz(bounds.get("max"), f"{space_id}.bounds.max")
    min_x, min_y, min_z = min_point
    max_x, max_y, max_z = max_point
    height = max(max_z - min_z, 0)
    if height <= 0:
        raise ValueError(f"{space_id}.bounds height must be positive.")

    # Outer rectangle path + inner alignment; S/N own corners, E/W butt between them.
    t = float(wall_thickness)
    walls = [
        ("south", [min_x, min_y, min_z], [max_x, min_y, min_z]),
        ("east", [max_x, min_y + t, min_z], [max_x, max_y - t, min_z]),
        ("north", [max_x, max_y, min_z], [min_x, max_y, min_z]),
        ("west", [min_x, max_y - t, min_z], [min_x, min_y + t, min_z]),
    ]
    side_names = {
        "south": "南墙",
        "east": "东墙",
        "north": "北墙",
        "west": "西墙",
    }
    # Space-derived walls still get Toolman ids so idempotent create/cleanup works.
    return [
        {
            "operation_id": f"wall_{space_id}_{side}",
            "operation_type": "create_wall",
            "payload": {
                "space_id": space_id,
                "wall_side": side,
                "wall_id": f"{space_id}_{side}",
                "name": f"{space_id}_{side_names.get(side, side)}",
                "start": start,
                "end": end,
                "height": height,
                "thickness": wall_thickness,
                "alignment": "inner",
                "toolman_wall_id": f"{space_id}_{side}",
                "toolman_source_id": f"{space_id}_{side}",
                "toolman_generated": True,
                "unit": "mm",
                "coordinate_system": "project_world",
            },
            "rollback_on_failure": True,
        }
        for side, start, end in walls
    ]


def bridge_operations_for_wall(
    wall_id: str,
    wall: dict[str, Any],
    openings: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Build wall operations from explicit design_model walls.

    Hosted openings are compiled into a single wall operation with opening
    metadata so the SketchUp bridge can build side wall pieces, sill/header
    pieces, and thin door/window markers without using solid placeholder boxes.
    """
    path = wall.get("path")
    if not isinstance(path, list) or len(path) < 2:
        raise ValueError(f"{wall_id}.path must include at least two points.")
    height = float(wall["height"]) if isinstance(wall.get("height"), (int, float)) else 0.0
    thickness = float(wall.get("thickness", 0))
    if height <= 0 or thickness <= 0:
        raise ValueError(f"{wall_id}.height and thickness must be positive.")

    opening_intervals = _opening_intervals_for_wall(wall_id, wall, openings)
    operations: list[dict[str, Any]] = []
    cumulative_distance = 0.0
    for index in range(len(path) - 1):
        segment_start = _xyz(path[index], f"{wall_id}.path[{index}]")
        segment_end = _xyz(path[index + 1], f"{wall_id}.path[{index + 1}]")
        segment_length = _segment_length(segment_start, segment_end)
        if segment_length <= MIN_WALL_SEGMENT_LENGTH:
            cumulative_distance += segment_length
            continue

        span_start = cumulative_distance
        span_end = cumulative_distance + segment_length
        segment_openings = _openings_for_wall_span(
            span_start,
            span_end,
            opening_intervals,
        )
        segment_id = wall_id if len(path) == 2 else f"{wall_id}_{index + 1:02d}"
        base_elevation = float(wall.get("base_elevation", 0) or 0)
        # Elevate Z by base_elevation so SketchUp receives world-mm coords once.
        if abs(base_elevation) > 1e-9:
            segment_start = [
                segment_start[0],
                segment_start[1],
                segment_start[2] + base_elevation,
            ]
            segment_end = [
                segment_end[0],
                segment_end[1],
                segment_end[2] + base_elevation,
            ]
        display_name = wall_outliner_name(segment_id, wall)
        payload = {
            "wall_id": wall_id,
            "wall_segment_id": segment_id,
            "name": display_name,
            "entity_name": display_name,
            "start": segment_start,
            "end": segment_end,
            "height": height,
            "thickness": thickness,
            "alignment": wall.get("alignment", "inner"),
            "layer": wall.get("layer", "Walls"),
            "source_id": wall.get("source_id", wall_id),
            "generation_id": wall.get("generation_id"),
            "geometry_hash": wall.get("geometry_hash"),
            "toolman_wall_id": segment_id,
            "toolman_source_id": wall.get("source_id", wall_id),
            "toolman_generation_id": wall.get("generation_id"),
            "toolman_geometry_hash": wall.get("geometry_hash"),
            "toolman_generated": True,
            "unit": wall.get("unit", "mm"),
            "coordinate_system": wall.get(
                "coordinate_system", "project_world"
            ),
            "base_elevation": base_elevation,
        }
        end_cuts = valid_end_cuts(wall) if len(path) == 2 else {}
        if end_cuts:
            payload["end_cuts"] = {
                key: [[round(x, 3), round(y, 3)] for x, y in corners]
                for key, corners in end_cuts.items()
            }
        if segment_openings:
            payload["openings"] = segment_openings
            operations.append(
                {
                    "operation_id": f"wall_{segment_id}_with_openings",
                    "operation_type": "create_wall_with_openings",
                    "payload": payload,
                    "rollback_on_failure": True,
                }
            )
        else:
            operations.append(
                {
                    "operation_id": f"wall_{segment_id}",
                    "operation_type": "create_wall",
                    "payload": payload,
                    "rollback_on_failure": True,
                }
            )
        cumulative_distance = span_end

    return operations


def _opening_box_for_wall(
    opening_id: str,
    opening: dict[str, Any],
    wall: dict[str, Any],
) -> dict[str, Any]:
    """Return an axis-aligned placeholder box payload for an opening."""
    path = wall.get("path", [])
    if not isinstance(path, list) or len(path) < 2:
        raise ValueError(f"{opening_id}.host_wall path is missing.")
    start = _xyz(path[0], f"{opening_id}.host_wall.path[0]")
    end = _xyz(path[1], f"{opening_id}.host_wall.path[1]")
    offset = float(opening.get("offset", 0))
    width = float(opening.get("width", 0))
    thickness = max(float(wall.get("thickness", DEFAULT_WALL_THICKNESS)), 1.0)
    height, sill_height, _assumed = resolve_opening_verticals(opening, wall)
    if width <= 0 or height <= 0:
        raise ValueError(f"{opening_id}.width and height must be positive.")

    dx = end[0] - start[0]
    dy = end[1] - start[1]
    horizontal = abs(dx) >= abs(dy)
    if horizontal:
        direction = 1.0 if dx >= 0 else -1.0
        x = start[0] + direction * offset
        if direction < 0:
            x -= width
        y = min(start[1], end[1])
        return {
            "corner": [x, y, sill_height],
            "width": width,
            "depth": thickness,
            "height": height,
        }

    direction = 1.0 if dy >= 0 else -1.0
    y = start[1] + direction * offset
    if direction < 0:
        y -= width
    x = min(start[0], end[0])
    return {
        "corner": [x, y, sill_height],
        "width": thickness,
        "depth": width,
        "height": height,
    }


def bridge_operation_for_opening(
    opening_id: str,
    opening: dict[str, Any],
    walls: dict[str, Any],
) -> dict[str, Any]:
    """Build a placeholder operation for an imported door or window opening."""
    host_wall_id = opening.get("host_wall")
    wall = walls.get(host_wall_id)
    if wall is None:
        raise ValueError(f"{opening_id}.host_wall not found: {host_wall_id}")
    box = _opening_box_for_wall(opening_id, opening, wall)
    layer = opening.get("layer")
    if not layer:
        layer = "Windows" if opening.get("type") == "window" else "Doors"
    return {
        "operation_id": f"opening_{opening_id}",
        "operation_type": "create_box",
        "payload": {
            "opening_id": opening_id,
            "host_wall": host_wall_id,
            "opening_type": opening.get("type", "opening"),
            "corner": box["corner"],
            "width": box["width"],
            "depth": box["depth"],
            "height": box["height"],
            "layer": layer,
        },
        "rollback_on_failure": True,
    }


def space_import_has_explicit_walls(
    space: dict[str, Any],
    walls: dict[str, Any],
) -> bool:
    """Return true when imported explicit walls should drive shell execution."""
    source = space.get("source", {}) if isinstance(space, dict) else {}
    import_id = source.get("import_id") if isinstance(source, dict) else None
    if not import_id:
        return False
    for wall in walls.values():
        wall_source = wall.get("source", {}) if isinstance(wall, dict) else {}
        if isinstance(wall_source, dict) and wall_source.get("import_id") == import_id:
            return True
    return False


def build_project_execution_plan(
    project_path: str | Path,
    *,
    include_spaces: bool = True,
    include_walls: bool = True,
    include_openings: bool = True,
    include_components: bool = True,
    include_lighting: bool = True,
    include_scene_info: bool = True,
    hydrate_from_source_interpretation: bool = True,
) -> dict[str, Any]:
    """Build a deterministic bridge operation trace from current project truth.

    ``hydrate_from_source_interpretation`` must stay True for CAD confirm→落模.
    Rectangular-room macros set it False so a leftover source_interpretation
    cannot replace a simple room shell with the whole floorplan.
    """
    root = Path(project_path).expanduser().resolve()
    design_model_path = find_design_model_path(root)
    if not design_model_path.is_file():
        # Confirm→execute may run before import; create an empty truth file so
        # prefer_richer_import_walls can hydrate walls from source_interpretation.
        design_model_path.parent.mkdir(parents=True, exist_ok=True)
        empty = create_empty_template(root.name)
        design_model_path.write_text(
            json.dumps(empty, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    design_model, model_errors = load_design_model(str(design_model_path))
    if model_errors or design_model is None:
        raise ValueError("; ".join(model_errors))

    library, library_errors = load_effective_library(root)
    if library_errors:
        raise ValueError("; ".join(library_errors))

    metadata = design_model.get("metadata", {})
    wall_thickness = float(metadata.get("wall_thickness", DEFAULT_WALL_THICKNESS))
    raw_ceiling = metadata.get("ceiling_height")
    ceiling_height = float(raw_ceiling) if isinstance(raw_ceiling, (int, float)) and raw_ceiling > 0 else None
    operations: list[dict[str, Any]] = []
    skipped_instances: list[dict[str, str]] = []
    walls = design_model.get("walls", {})
    openings = design_model.get("openings", {})
    generation_id = str(uuid.uuid4())
    geometry_qa: dict[str, Any] | None = None
    if isinstance(walls, dict) and hydrate_from_source_interpretation:
        raw_wall_count = len(walls)
        from mcp_server.resources.project_files import work_file

        si_path = work_file(root, "source_interpretation.json")
        si_document: dict[str, Any] = {}
        if si_path.is_file():
            try:
                loaded_si = json.loads(si_path.read_text(encoding="utf-8"))
                if isinstance(loaded_si, dict):
                    si_document = loaded_si
            except (OSError, json.JSONDecodeError, TypeError):
                si_document = {}
        modeling_coverage = si_document.get("modeling_coverage")
        parser_selected_plan = (
            si_document.get("strategy") == "vector_full_inventory"
            and isinstance(modeling_coverage, dict)
            and modeling_coverage.get("walls") == "segment_paths"
        )
        prepared_layout = metadata.get("wall_layout_prepared", {})
        expected_hashes = (
            prepared_layout.get("geometry_hashes")
            if isinstance(prepared_layout, dict)
            else None
        )
        prepared_matches = (
            parser_selected_plan
            and isinstance(prepared_layout, dict)
            and prepared_layout.get("source") == "vector_full_inventory_geometry_qa_v1"
            and isinstance(expected_hashes, dict)
            and set(expected_hashes) == set(walls)
            and all(
                isinstance(walls.get(wall_id), dict)
                and geometry_hash_for_wall(walls[wall_id]) == expected_hash
                for wall_id, expected_hash in expected_hashes.items()
            )
        )
        openings = openings if isinstance(openings, dict) else {}
        if prepared_matches:
            # The import stage already wrote the exact execution geometry and
            # QA'd it. Re-normalizing a parser-selected segment inventory here
            # used to collapse valid wall loops into a disconnected cloud.
            pass
        elif parser_selected_plan:
            protected_hosts = {
                str(opening.get("host_wall"))
                for opening in openings.values()
                if isinstance(opening, dict) and opening.get("host_wall")
            }
            walls, _removed = remove_collinear_contained_wall_segments(
                walls,
                protected_wall_ids=protected_hosts,
            )
            walls, openings = drop_thickness_spanning_stubs(walls, openings)
            walls, openings = dedupe_parallel_wall_solids(walls, openings)
            unaligned_walls = walls
            walls = align_orthogonal_wall_butts_stable(walls)
            openings = shift_openings_for_moved_wall_starts(unaligned_walls, walls, openings)
            before_corners = walls
            walls = close_orthogonal_l_corners(walls)
            openings = shift_openings_for_moved_wall_starts(before_corners, walls, openings)
        else:
            walls = prefer_richer_import_walls(root, walls)
            openings = prefer_richer_import_openings(root, openings, walls)
            walls, openings = normalize_imported_wall_layout(walls, openings)
            # Generic/legacy imports still use the full normalization path.
            walls = collapse_and_cull_walls(walls)
            walls = align_orthogonal_wall_butts_stable(walls)
            walls, openings = drop_thickness_spanning_stubs(walls, openings)
            walls, openings = dedupe_parallel_wall_solids(walls, openings)
            before_corners = walls
            walls = close_orthogonal_l_corners(walls)
            openings = shift_openings_for_moved_wall_starts(before_corners, walls, openings)
        # prepared_matches already carries the import-time corner close.
        # Closing those joints again pulls collinear pieces through the
        # crossing wall and fails geometry QA before any wall is created.
        walls, openings = extend_hosts_to_fit_openings(walls, openings if isinstance(openings, dict) else {})
        openings = absorb_short_opening_piers(walls, openings if isinstance(openings, dict) else {})
        walls, openings = drop_degenerate_walls(walls, openings if isinstance(openings, dict) else {})
        openings = fill_pending_opening_verticals(openings if isinstance(openings, dict) else {}, walls)
        walls, _end_cut_report = apply_oblique_end_cuts(walls)
        # Wall ids change across collapse/cull — reattach SI openings by geometry.
        prior_si_walls: dict[str, Any] = {}
        if si_document:
            try:
                prior_si_walls = walls_from_interpretation_document(si_document)
            except (TypeError, ValueError):
                prior_si_walls = {}
        if not prepared_matches:
            openings = rehost_openings_to_nearest_walls(
                openings if isinstance(openings, dict) else {},
                walls,
                prior_walls=prior_si_walls,
            )
        for wall_id in list(walls.keys()):
            try:
                enrich_wall_standard_fields(
                    wall_id,
                    walls[wall_id],
                    generation_id=generation_id,
                )
            except Exception as error:
                skipped_instances.append(
                    {
                        "kind": "wall",
                        "id": wall_id,
                        "reason": f"invalid wall fields: {error}",
                    }
                )
                walls.pop(wall_id, None)
        openings, execute_opening_conflicts = resolve_hosted_opening_overlaps(
            openings if isinstance(openings, dict) else {},
            walls,
        )
        if execute_opening_conflicts["status"] == "normalized":
            opening_resolution = design_model.setdefault("metadata", {}).setdefault(
                "opening_resolution", {}
            )
            if isinstance(opening_resolution, dict):
                opening_resolution["execute_conflicts"] = execute_opening_conflicts
                opening_resolution["modeled_count"] = len(openings)
        # Persist the geometry that will actually be replayed. Previously the
        # richer/normalized walls lived only in memory, so design_model.json
        # stayed a 4-wall coarse shell while SketchUp showed 100+ walls.
        walls, openings = restore_locked_import_entities(
            design_model,
            walls,
            openings if isinstance(openings, dict) else {},
        )
        design_model["walls"] = walls
        design_model["openings"] = openings if isinstance(openings, dict) else {}
        spaces = design_model.get("spaces", {})
        if isinstance(spaces, dict) and spaces:
            design_model["spaces"] = fit_import_spaces_to_walls(spaces, walls)

        # Authority contract: SI/walls are candidates until topology validates.
        # Rebuild on the walls that will be written. Import may have stored a
        # pre-align pass, and a failed retry may have left a failed topology.
        topology = rebuild_floorplan_topology(
            walls,
            openings if isinstance(openings, dict) else {},
            existing_spaces=spaces if isinstance(spaces, dict) else {},
        )
        apply_topology_to_design_model(design_model, topology, merge_spaces=True)
        # CAD full落模: require metadata.topology.status == validated.
        require_closed = _walls_require_closed_topology(walls)
        topology_qa = assess_topology_qa(
            topology,
            require_authority_validated=require_closed,
        )
        geometry_qa = assess_wall_geometry(walls, raw_count=raw_wall_count)
        geometry_qa = dict(geometry_qa)
        geometry_qa["topology"] = topology_qa
        # Imported CAD walls must not be replayed as a "successful" model when
        # topology is unvalidated. A wall-only fallback hid missing/fragmented
        # plan geometry and allowed spatially incorrect wall clouds downstream.
        if require_closed and not topology_qa.get("passed", True):
            geometry_qa["passed"] = False
            geometry_qa["status"] = str(
                topology_qa.get("status") or "topology_qa_failed"
            )
            merged_blockers = list(geometry_qa.get("blockers") or [])
            for blocker in topology_qa.get("hard_blockers") or []:
                merged_blockers.append(
                    {
                        "level": "B",
                        "relation": blocker.get("relation", "topology"),
                        "wall_ids": [],
                        "detail": blocker.get("detail", "topology failed"),
                    }
                )
            geometry_qa["blockers"] = merged_blockers
            geometry_qa["findings"] = merged_blockers

        design_model.setdefault("metadata", {})
        design_model["metadata"]["generation_id"] = generation_id
        design_model["metadata"]["authority"] = {
            "design_model": "authoritative_geometry",
            "source_interpretation": "candidate_only",
            "topology_gate": "validated_required" if require_closed else "advisory",
            "updated_at": utc_now(),
        }
        prepared_source = (
            "vector_full_inventory_geometry_qa_v1"
            if parser_selected_plan
            else "prefer_richer_import_walls+normalize+topology"
        )
        design_model["metadata"]["wall_layout_prepared"] = {
            "status": "prepared",
            "wall_count": len(walls) if isinstance(walls, dict) else 0,
            "opening_count": len(design_model["openings"]),
            "source": prepared_source,
            "geometry_hashes": {
                wall_id: geometry_hash_for_wall(wall)
                for wall_id, wall in (walls.items() if isinstance(walls, dict) else [])
                if isinstance(wall, dict)
            },
            "generation_id": generation_id,
            "updated_at": utc_now(),
        }
        design_model["metadata"]["geometry_qa"] = {
            "status": geometry_qa["status"],
            "passed": geometry_qa["passed"],
            "raw_count": geometry_qa["raw_count"],
            "normalized_count": geometry_qa["normalized_count"],
            "A_dup": geometry_qa["A_dup"],
            "B_bad_overlap": geometry_qa["B_bad_overlap"],
            "C_junction": geometry_qa["C_junction"],
            "coord_anomaly": geometry_qa["coord_anomaly"],
            "centerline_intersections": geometry_qa.get(
                "centerline_intersections", 0
            ),
            "junction_pairs": geometry_qa.get("junction_pairs", 0),
            "raw_solid_overlap_pairs": geometry_qa.get(
                "raw_solid_overlap_pairs", 0
            ),
            "resolved_junction_pairs": geometry_qa.get(
                "resolved_junction_pairs", 0
            ),
            "unresolved_overlap_pairs": geometry_qa.get(
                "unresolved_overlap_pairs", 0
            ),
            "blocker_count": len(geometry_qa.get("blockers") or []),
            "topology": {
                "status": topology_qa.get("status"),
                "passed": topology_qa.get("passed"),
                "face_count": topology_qa.get("face_count", 0),
                "unhosted_openings": topology_qa.get("unhosted_openings", 0),
            },
            "updated_at": utc_now(),
        }
        # Stage ledger after wall prepare.
        design_model["metadata"].setdefault("execution_stages", {})["walls"] = {
            "status": "prepared",
            "wall_count": len(walls) if isinstance(walls, dict) else 0,
            "updated_at": utc_now(),
        }
        design_model["metadata"]["execution_stages"]["openings"] = {
            "status": (
                "incomplete"
                if int(topology.get("unhosted_openings") or 0) > 0
                else "prepared"
            ),
            "opening_count": len(design_model.get("openings") or {}),
            "unhosted_openings": topology.get("unhosted_openings", 0),
            "updated_at": utc_now(),
        }
        if include_components:
            components = design_model.get("components")
            executable_components = {
                component_id: component
                for component_id, component in (components.items() if isinstance(components, dict) else [])
                if isinstance(component, dict) and not is_preview_only_instance(component)
            }
            furniture_qa = assess_furniture_clearance(
                executable_components,
                design_model.get("spaces")
                if isinstance(design_model.get("spaces"), dict)
                else {},
            )
            design_model["metadata"]["furniture_clearance_qa"] = furniture_qa
            design_model["metadata"]["execution_stages"]["furniture"] = {
                "status": furniture_qa.get("status"),
                "passed": furniture_qa.get("passed"),
                "checked": furniture_qa.get("checked", 0),
                "updated_at": utc_now(),
            }
            # L3/L4: CAD shells soft-fail when furniture is outside rooms or
            # pairwise clearance is below semantic minimum.
            if (
                require_closed
                and furniture_qa.get("checked", 0) > 0
                and not furniture_qa.get("passed", True)
            ):
                geometry_qa["passed"] = False
                if geometry_qa.get("status") in {None, "passed", "ok"}:
                    geometry_qa["status"] = "furniture_clearance_failed"
                merged_blockers = list(geometry_qa.get("blockers") or [])
                for blocker in furniture_qa.get("blockers") or []:
                    merged_blockers.append(
                        {
                            "level": "C",
                            "relation": blocker.get(
                                "relation", "furniture_clearance"
                            ),
                            "wall_ids": [],
                            "detail": blocker.get("detail", "furniture QA failed"),
                        }
                    )
                geometry_qa["blockers"] = merged_blockers
                geometry_qa["findings"] = merged_blockers
                geometry_qa["furniture"] = furniture_qa

    if include_spaces:
        # CAD import walls already define the shell — never also expand topology
        # footprints into duplicate space_* walls (was inventing 0.18㎡ shells).
        has_explicit_cad_walls = _walls_require_closed_topology(
            walls if isinstance(walls, dict) else {}
        )
        for space_id in sorted(design_model.get("spaces", {})):
            space = design_model["spaces"][space_id]
            if space_import_has_explicit_walls(space, walls):
                continue
            source = space.get("source") if isinstance(space, dict) else None
            if has_explicit_cad_walls and isinstance(source, dict):
                if source.get("generator") == "floorplan_topology":
                    continue
            if has_explicit_cad_walls and str(space_id).startswith("space_"):
                continue
            try:
                operations.extend(
                    bridge_operations_for_space(
                        space_id,
                        space,
                        wall_thickness=wall_thickness,
                    )
                )
            except Exception as error:
                skipped_instances.append(
                    {
                        "kind": "space",
                        "id": space_id,
                        "reason": str(error),
                    }
                )

    if include_walls:
        for wall_id in sorted(walls):
            try:
                operations.extend(
                    bridge_operations_for_wall(
                        wall_id,
                        walls[wall_id],
                        openings=openings if include_openings else None,
                    )
                )
            except Exception as error:
                skipped_instances.append(
                    {
                        "kind": "wall",
                        "id": wall_id,
                        "reason": str(error),
                    }
                )

    if include_openings:
        for opening_id in sorted(openings):
            host_wall_id = openings[opening_id].get("host_wall")
            if include_walls and host_wall_id in walls:
                continue
            try:
                operations.append(
                    bridge_operation_for_opening(
                        opening_id,
                        openings[opening_id],
                        walls,
                    )
                )
            except Exception as error:
                skipped_instances.append(
                    {
                        "kind": "opening",
                        "id": opening_id,
                        "reason": str(error),
                    }
                )

    if include_components:
        for instance_id in sorted(design_model.get("components", {})):
            instance = design_model["components"][instance_id]
            if is_preview_only_instance(instance):
                continue
            component_ref = instance.get("component_ref")
            component = resolve_library_component(instance, library)
            if component is None and component_ref:
                skipped_instances.append(
                    {
                        "kind": "component",
                        "id": instance_id,
                        "reason": f"component not found: {component_ref}",
                    }
                )
                continue
            try:
                if component is None:
                    operations.append(
                        bridge_operation_for_procedural_component(instance_id, instance)
                    )
                else:
                    operations.append(
                        bridge_operation_for_component_instance(
                            instance_id,
                            instance,
                            component,
                            project_path=root,
                        )
                    )
            except Exception as error:
                skipped_instances.append(
                    {
                        "kind": "component",
                        "id": instance_id,
                        "reason": str(error),
                    }
                )

    if include_lighting:
        for instance_id in sorted(design_model.get("lighting", {})):
            instance = design_model["lighting"][instance_id]
            component_ref = instance.get("component_ref")
            component = resolve_library_component(instance, library) if component_ref or instance.get("name") else None
            if component_ref and component is None:
                skipped_instances.append(
                    {
                        "kind": "lighting",
                        "id": instance_id,
                        "reason": f"component not found: {component_ref}",
                    }
                )
                continue
            try:
                if ceiling_height is None:
                    raise ValueError(f"{instance_id}.ceiling_height is missing")
                operations.append(
                    bridge_operation_for_lighting_instance(
                        instance_id,
                        instance,
                        component,
                        project_path=root,
                        ceiling_height=ceiling_height,
                    )
                )
            except Exception as error:
                skipped_instances.append(
                    {
                        "kind": "lighting",
                        "id": instance_id,
                        "reason": str(error),
                    }
                )

    if include_scene_info:
        operations.append(
            {
                "operation_id": "scene_info_after_project_execution",
                "operation_type": "get_scene_info",
                "payload": {},
                "rollback_on_failure": False,
            }
        )

    # Stamp generation_id onto every wall create so Ruby attributes stay consistent
    # even for space-derived walls that never lived in design_model.walls.
    for operation in operations:
        if operation.get("operation_type") not in {
            "create_wall",
            "create_wall_with_openings",
        }:
            continue
        payload = operation.setdefault("payload", {})
        payload.setdefault("generation_id", generation_id)
        payload.setdefault("toolman_generation_id", generation_id)
        payload.setdefault("toolman_generated", True)
        if not payload.get("geometry_hash") and not payload.get(
            "toolman_geometry_hash"
        ):
            # Deterministic hash for space-derived walls from payload geometry.
            synthetic = {
                "path": [payload.get("start"), payload.get("end")],
                "height": payload.get("height"),
                "thickness": payload.get("thickness"),
                "alignment": payload.get("alignment", "inner"),
                "base_elevation": payload.get("base_elevation", 0),
            }
            geo_hash = geometry_hash_for_wall(synthetic)
            payload["geometry_hash"] = geo_hash
            payload["toolman_geometry_hash"] = geo_hash

    result: dict[str, Any] = {
        "project_path": str(root),
        "design_model_path": str(design_model_path),
        "project_name": design_model.get("project_name"),
        "operation_count": len(operations),
        "skipped_count": len(skipped_instances),
        "skipped_instances": skipped_instances,
        "bridge_operations": operations,
        "design_model": design_model,
        "generation_id": generation_id,
    }
    if geometry_qa is not None:
        result["geometry_qa"] = geometry_qa
    return result


def cleanup_operation(
    *,
    layer_names: list[str] | None = None,
    tag: str | None = None,
    clean_scope: str = "managed",
    toolman_generated: bool | None = None,
    generation_id: str | None = None,
    keep_generation_id: str | None = None,
) -> dict[str, Any]:
    """Build a bridge cleanup operation for managed SketchUp entities.

    When clean_scope is managed, prefer deleting Toolman-generated walls so
    user-authored entities on Layer0 are preserved. generation_id deletes only
    that generation (rollback); keep_generation_id deletes other generations.
    """
    if clean_scope not in {"managed", "all", "toolman", "generation"}:
        raise ValueError(
            "clean_scope must be 'managed', 'all', 'toolman', or 'generation'."
        )
    use_toolman = toolman_generated
    if use_toolman is None:
        use_toolman = clean_scope in {"managed", "toolman", "generation"}
    # managed/toolman: clear Toolman attrs AND AI layers so pre-attribute legacy
    # walls cannot stack as same-named Outliner duplicates on replay.
    if clean_scope == "all":
        clean_layers = None
    elif clean_scope == "generation":
        clean_layers = None
    else:
        clean_layers = layer_names or DEFAULT_CLEAN_LAYERS
    payload: dict[str, Any] = {
        "layer_names": clean_layers,
        "tag": tag,
        "all_entities": clean_scope == "all",
        "toolman_generated": bool(use_toolman) and clean_scope != "all",
    }
    if generation_id:
        payload["generation_id"] = generation_id
    if keep_generation_id:
        payload["keep_generation_id"] = keep_generation_id
    return {
        "operation_id": "cleanup_before_project_execution",
        "operation_type": "cleanup_model",
        "payload": payload,
        "rollback_on_failure": True,
    }


def clean_scene_audit_operation(
    *,
    layer_name: str = POST_CLEAN_AUDIT_LAYER,
    limit: int = POST_CLEAN_AUDIT_LIMIT,
) -> dict[str, Any]:
    """Build a query operation that detects stale top-level scene entities."""
    return {
        "operation_id": f"audit_after_clean_replay_{layer_name.lower()}",
        "operation_type": "query_entities",
        "payload": {
            "entity_type": None,
            "layer": layer_name,
            "limit": limit,
        },
        "rollback_on_failure": False,
    }


def _query_result_payload(result: dict[str, Any]) -> dict[str, Any]:
    response = result.get("response")
    if not isinstance(response, dict):
        return {}
    payload = response.get("result")
    return payload if isinstance(payload, dict) else {}


def summarize_clean_scene_audit(
    audit_report: dict[str, Any],
    *,
    layer_name: str = POST_CLEAN_AUDIT_LAYER,
) -> dict[str, Any]:
    """Return a compact pass/fail summary for a post clean-replay scene audit."""
    unexpected_entities: list[dict[str, Any]] = []
    failed_operations: list[dict[str, Any]] = []

    for result in audit_report.get("results", []):
        if not isinstance(result, dict):
            continue
        if not result.get("ok", False):
            failed_operations.append(
                {
                    "operation_id": result.get("operation_id"),
                    "operation_type": result.get("operation_type"),
                    "error": result.get("response", {}).get("error"),
                }
            )
            continue

        payload = _query_result_payload(result)
        entities = payload.get("entities")
        if not isinstance(entities, list):
            continue
        for entity in entities:
            if not isinstance(entity, dict):
                continue
            if entity.get("layer") != layer_name:
                continue
            unexpected_entities.append(
                {
                    "entityID": entity.get("entityID"),
                    "type": entity.get("type"),
                    "layer": entity.get("layer"),
                    "bounding_box": entity.get("bounding_box"),
                }
            )

    status = "passed"
    reason = None
    if audit_report.get("status") != "success":
        status = "failed"
        reason = "Scene audit query failed."
    elif failed_operations:
        status = "failed"
        reason = "Scene audit operation failed."
    elif unexpected_entities:
        status = "failed"
        reason = f"Unexpected top-level {layer_name} entities remain after clean replay."

    return {
        "status": status,
        "reason": reason,
        "layer": layer_name,
        "unexpected_entity_count": len(unexpected_entities),
        "unexpected_entities": unexpected_entities,
        "failed_operations": failed_operations,
    }


def execute_project_clean_scene_audit(
    *,
    layer_name: str = POST_CLEAN_AUDIT_LAYER,
    stop_on_error: bool = True,
    execute_fn: Callable[..., dict[str, Any]] = execute_bridge_operations,
) -> dict[str, Any]:
    """Query the live scene after a full clean replay and summarize leftovers."""
    audit_report = execute_fn(
        [clean_scene_audit_operation(layer_name=layer_name)],
        stop_on_error=stop_on_error,
    )
    audit_summary = summarize_clean_scene_audit(
        audit_report,
        layer_name=layer_name,
    )
    return {
        "status": audit_summary["status"],
        "summary": audit_summary,
        "query_report": audit_report,
    }


def _slim_geometry_qa_for_client(geometry_qa: dict[str, Any] | None) -> dict[str, Any]:
    """Keep QA payload small enough for agent transcripts (no full wall dumps)."""
    if not isinstance(geometry_qa, dict):
        return {}
    blockers = list(geometry_qa.get("blockers") or [])[:8]
    wall_logs = list(geometry_qa.get("wall_logs") or [])[:8]
    return {
        "status": geometry_qa.get("status"),
        "passed": geometry_qa.get("passed"),
        "raw_count": geometry_qa.get("raw_count"),
        "normalized_count": geometry_qa.get("normalized_count"),
        "A_dup": geometry_qa.get("A_dup"),
        "B_bad_overlap": geometry_qa.get("B_bad_overlap"),
        "C_junction": geometry_qa.get("C_junction"),
        "coord_anomaly": geometry_qa.get("coord_anomaly"),
        "blocker_count": len(geometry_qa.get("blockers") or []),
        "blockers": blockers,
        "wall_logs": wall_logs,
    }


def _slim_cleanup_for_client(cleanup: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(cleanup, dict):
        return cleanup
    info = {}
    results = cleanup.get("results") or []
    if results and isinstance(results[0], dict):
        payload = ((results[0].get("request") or {}).get("params") or {}).get(
            "payload"
        ) or {}
        result_body = results[0].get("result") or {}
        cleanup_info = result_body.get("cleanup_info") or {}
        info = {
            "deleted_count": cleanup_info.get("deleted_count"),
            "toolman_generated": payload.get("toolman_generated"),
            "layer_names": payload.get("layer_names"),
        }
    return {
        "status": cleanup.get("status"),
        "cleanup_info": info,
    }


def _slim_stale_execution_feedback(feedback: Any) -> dict[str, Any] | None:
    """Counts only — cleared entity id lists are huge and unused by the agent."""
    if not isinstance(feedback, dict):
        return None
    if feedback.get("status") == "failed":
        return {"status": "failed", "error": str(feedback.get("error") or "")[:300]}
    cleared = feedback.get("cleared_entities")
    counts: dict[str, int] = {}
    if isinstance(cleared, dict):
        for key, value in cleared.items():
            if isinstance(value, list):
                counts[str(key)] = len(value)
    return {
        "cleared_counts": counts,
        "removed_bridge_operations": len(feedback.get("removed_bridge_operations") or []),
    }


def public_plan_result(plan: dict[str, Any]) -> dict[str, Any]:
    """Agent/MCP-facing plan payload — counts only, no full walls/ops dump."""
    ops = plan.get("bridge_operations") or []
    op_types: dict[str, int] = {}
    for operation in ops:
        if not isinstance(operation, dict):
            continue
        key = str(operation.get("operation_type") or "unknown")
        op_types[key] = op_types.get(key, 0) + 1
    return {
        "project_path": plan.get("project_path"),
        "design_model_path": plan.get("design_model_path"),
        "project_name": plan.get("project_name"),
        "generation_id": plan.get("generation_id"),
        "operation_count": plan.get("operation_count") or len(ops),
        "operation_types": op_types,
        "skipped_count": plan.get("skipped_count"),
        "skipped_instances": list(plan.get("skipped_instances") or [])[:20],
        "geometry_qa": _slim_geometry_qa_for_client(plan.get("geometry_qa")),
    }


def _entity_locked_for_replay(entity: Any) -> bool:
    if not isinstance(entity, dict):
        return False
    if entity.get("locked") is True:
        return True
    source = entity.get("source") if isinstance(entity.get("source"), dict) else {}
    origin = str(entity.get("origin") or source.get("origin") or "")
    if origin in {"designer_correction", "human", "manual"}:
        return True
    return str(entity.get("last_modified_by") or "") in {"designer", "user", "human"}


def restore_locked_import_entities(
    design_model: dict[str, Any],
    walls: dict[str, Any],
    openings: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Replay locked walls and openings from the current model, not a later rewrite."""
    locked_walls = {
        wall_id: wall
        for wall_id, wall in (design_model.get("walls") or {}).items()
        if _entity_locked_for_replay(wall)
    }
    locked_openings = {
        opening_id: opening
        for opening_id, opening in (design_model.get("openings") or {}).items()
        if _entity_locked_for_replay(opening)
    }
    if locked_walls:
        walls = dict(walls)
        walls.update(locked_walls)
    if locked_openings:
        openings = dict(openings)
        openings.update(locked_openings)
    return walls, openings


def public_execution_result(plan: dict[str, Any]) -> dict[str, Any]:
    """Agent/MCP-facing execute payload — never echo full design_model or ops."""
    return {
        "status": plan.get("status"),
        "reason": plan.get("reason"),
        "generation_id": plan.get("generation_id"),
        "project_path": plan.get("project_path"),
        "design_model_path": plan.get("design_model_path"),
        "project_name": plan.get("project_name"),
        "operation_count": plan.get("operation_count")
        or len(plan.get("bridge_operations") or []),
        "skipped_count": plan.get("skipped_count"),
        "skipped_instances": list(plan.get("skipped_instances") or [])[:20],
        "execution_qa": plan.get("execution_qa"),
        "geometry_qa": _slim_geometry_qa_for_client(plan.get("geometry_qa")),
        "preparation_sync": plan.get("preparation_sync"),
        "pre_execution_cleanup": _slim_cleanup_for_client(
            plan.get("pre_execution_cleanup")
        ),
        "stale_execution_feedback": _slim_stale_execution_feedback(
            plan.get("stale_execution_feedback")
        ),
        "execution_sync": plan.get("execution_sync"),
        "generation_rollback": _slim_cleanup_for_client(
            plan.get("generation_rollback")
        )
        if plan.get("generation_rollback")
        else None,
        "post_execution_audit": plan.get("post_execution_audit"),
        "component_execution_metrics": (
            (plan.get("design_model") or {})
            .get("metadata", {})
            .get("component_execution_metrics")
        ),
        "execution_stages": (
            (plan.get("design_model") or {}).get("metadata", {}).get("execution_stages")
        ),
        "modeling_preconditions": plan.get("modeling_preconditions"),
        "sketchup_verified": False,
    }


def _summarize_wall_execution(
    execution_report: dict[str, Any] | None,
    geometry_qa: dict[str, Any] | None,
) -> dict[str, Any]:
    """Build execution_qa counters from bridge results + pre-bridge QA."""
    created = 0
    updated = 0
    skipped_dup = 0
    failed = 0
    results = (execution_report or {}).get("results") or []
    for result in results:
        if not isinstance(result, dict):
            continue
        op_type = result.get("operation_type")
        if op_type not in {"create_wall", "create_wall_with_openings"}:
            continue
        if not result.get("ok", False):
            failed += 1
            continue
        payload = _query_result_payload(result)
        action = payload.get("idempotent_action") or payload.get("create_action")
        if action == "skipped":
            skipped_dup += 1
        elif action == "updated":
            updated += 1
        else:
            created += 1

    qa = geometry_qa or {}
    return {
        "raw_count": qa.get("raw_count", 0),
        "normalized_count": qa.get("normalized_count", 0),
        "created": created,
        "updated": updated,
        "skipped_dup": skipped_dup,
        "failed": failed,
        "A_dup": qa.get("A_dup", 0),
        "B_bad_overlap": qa.get("B_bad_overlap", 0),
        "C_junction": qa.get("C_junction", 0),
        "coord_anomaly": qa.get("coord_anomaly", 0),
        "geometry_qa_status": qa.get("status"),
        "updated_at": utc_now(),
    }


def execute_project_cleanup(
    *,
    layer_names: list[str] | None = None,
    tag: str | None = None,
    clean_scope: str = "managed",
    generation_id: str | None = None,
    keep_generation_id: str | None = None,
    stop_on_error: bool = True,
    execute_fn: Callable[..., dict[str, Any]] = execute_bridge_operations,
) -> dict[str, Any]:
    """Clean managed SketchUp entities before replaying project truth."""
    return execute_fn(
        [
            cleanup_operation(
                layer_names=layer_names,
                tag=tag,
                clean_scope=clean_scope,
                generation_id=generation_id,
                keep_generation_id=keep_generation_id,
            )
        ],
        stop_on_error=stop_on_error,
    )


def apply_drawing_wall_heights(project_path: str | Path) -> float | None:
    """Write the drawing's agreed room height onto walls that still have no height."""
    from mcp_server.tools.import_pipeline import resolve_import_wall_height
    from mcp_server.resources.project_files import work_file

    root = Path(project_path).expanduser().resolve()
    interpretation_path = work_file(root, "source_interpretation.json")
    interpretation: dict[str, Any] = {}
    if interpretation_path.is_file():
        try:
            loaded = json.loads(interpretation_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                interpretation = loaded
        except (OSError, json.JSONDecodeError):
            interpretation = {}
    height = resolve_import_wall_height(None, interpretation)
    design_model_path = find_design_model_path(root)
    model, errors = load_design_model(str(design_model_path))
    if height is None and not errors and isinstance(model, dict):
        metadata = model.get("metadata") if isinstance(model.get("metadata"), dict) else {}
        ceiling = metadata.get("ceiling_height")
        if isinstance(ceiling, (int, float)) and ceiling > 0:
            height = float(ceiling)
    if height is None:
        return None
    if interpretation and interpretation_path.is_file():
        changed = False
        if not isinstance(interpretation.get("height_mm"), (int, float)):
            interpretation["height_mm"] = height
            interpretation["height_source"] = "drawing_dimension"
            changed = True
        for wall in interpretation.get("walls") or []:
            if isinstance(wall, dict) and not isinstance(wall.get("height"), (int, float)):
                wall["height"] = height
                wall["height_source"] = "drawing_dimension"
                changed = True
        if changed:
            interpretation_path.write_text(json.dumps(interpretation, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if errors or not isinstance(model, dict):
        return height
    walls = model.get("walls")
    if isinstance(walls, dict):
        dirty = False
        for wall in walls.values():
            if isinstance(wall, dict) and not isinstance(wall.get("height"), (int, float)):
                wall["height"] = height
                dirty = True
        if dirty:
            save_design_model(str(design_model_path), model)
    return height


def execute_project_execution_plan(
    project_path: str | Path,
    *,
    stop_on_error: bool = True,
    allow_partial: bool = False,
    clean_before_execute: bool = False,
    clean_layer_names: list[str] | None = None,
    clean_tag: str | None = None,
    clean_scope: str = "managed",
    include_spaces: bool = True,
    include_walls: bool = True,
    include_openings: bool = True,
    include_components: bool = True,
    include_lighting: bool = True,
    include_scene_info: bool = True,
    hydrate_from_source_interpretation: bool = True,
    execute_fn: Callable[..., dict[str, Any]] = execute_bridge_operations,
) -> dict[str, Any]:
    """Execute the current project truth and sync successful bridge feedback."""
    from mcp_server.tools.modeling_preconditions import validate_modeling_preconditions

    apply_drawing_wall_heights(project_path)
    preconditions = validate_modeling_preconditions(project_path, require_confirmation=True)
    from mcp_server.resources.project_files import work_file

    project_root = Path(project_path).expanduser().resolve()
    interpretation_path = work_file(project_root, "source_interpretation.json")
    quality_path = work_file(project_root, "building_model_quality.json")
    gated = interpretation_path.is_file() or quality_path.is_file()
    if gated and not preconditions.get("execute_allowed"):
        # "not_executed" is listed in mcp_tool_status.FAILURE_STATUSES (desktop soft-failure).
        return {
            "status": "not_executed",
            "reason": "modeling preconditions failed",
            "modeling_preconditions": preconditions,
            "sketchup_verified": False,
        }

    plan_preconditions = preconditions
    plan = build_project_execution_plan(
        project_path,
        include_spaces=include_spaces,
        include_walls=include_walls,
        include_openings=include_openings,
        include_components=include_components,
        include_lighting=include_lighting,
        include_scene_info=include_scene_info,
        hydrate_from_source_interpretation=hydrate_from_source_interpretation,
    )
    plan["modeling_preconditions"] = plan_preconditions
    generation_id = plan.get("generation_id")
    geometry_qa = plan.get("geometry_qa")
    prepared_walls = (plan.get("design_model") or {}).get("walls")
    planned_ops = [
        op
        for op in (plan.get("bridge_operations") or [])
        if isinstance(op, dict) and op.get("operation_type") not in {"get_scene_info", "query_entities"}
    ]
    if include_walls and not (isinstance(prepared_walls, dict) and prepared_walls) and not planned_ops:
        plan["status"] = "not_executed"
        plan["reason"] = "design_model 还没有墙或可创建的几何。先解析并导入图纸，再调用 execute_project_model。"
        return public_execution_result(plan)
    # Write richer/normalized walls to disk before bridge replay so
    # design_model.json matches what SketchUp will receive.
    prepared = (plan.get("design_model") or {}).get("metadata", {}).get("wall_layout_prepared")
    if prepared:
        saved_prep, prep_errors = save_design_model(
            plan["design_model_path"],
            plan["design_model"],
        )
        plan["preparation_sync"] = {"saved": saved_prep, "errors": prep_errors}

    if geometry_qa is not None and not geometry_qa.get("passed", True):
        execution_qa = _summarize_wall_execution(None, geometry_qa)
        plan["execution_qa"] = execution_qa
        meta = plan.setdefault("design_model", {}).setdefault("metadata", {})
        meta["execution_qa"] = execution_qa
        stages = meta.setdefault("execution_stages", {})
        qa_status = str(geometry_qa.get("status") or "geometry_qa_failed")
        failed_stage = "topology"
        if "furniture" in qa_status:
            failed_stage = "furniture"
        elif "opening" in qa_status:
            failed_stage = "openings"
        elif "geometry" in qa_status:
            failed_stage = "walls"
        stages["execute"] = {
            "status": "blocked_by_qa",
            "failed_stage": failed_stage,
            "qa_status": qa_status,
            "updated_at": utc_now(),
        }
        stages["rollback"] = {
            "status": "not_required",
            "policy": f"fix_{failed_stage}_then_retry_execute",
            "generation_id": generation_id,
            "updated_at": utc_now(),
        }
        # Persist counters on disk; do not echo full design_model to the agent.
        save_design_model(plan["design_model_path"], plan["design_model"])
        logger.warning(
            "geometry_qa_failed generation_id=%s A=%s B=%s blockers=%s",
            generation_id,
            geometry_qa.get("A_dup"),
            geometry_qa.get("B_bad_overlap"),
            len(geometry_qa.get("blockers") or []),
        )
        plan["status"] = qa_status if qa_status.endswith("_failed") else "geometry_qa_failed"
        topo = geometry_qa.get("topology") if isinstance(geometry_qa.get("topology"), dict) else {}
        plan["reason"] = (
            "Wall/topology QA failed before bridge execution. "
            f"A_dup={geometry_qa.get('A_dup', 0)} "
            f"B_bad_overlap={geometry_qa.get('B_bad_overlap', 0)} "
            f"faces={topo.get('face_count', '?')}."
        )
        return public_execution_result(plan)

    dimension_skips = [
        item
        for item in plan.get("skipped_instances") or []
        if "height" in str(item.get("reason") or "")
    ]
    partial_ok = bool(preconditions.get("partial_only")) and dimension_skips and len(dimension_skips) == len(plan.get("skipped_instances") or [])
    if plan["skipped_instances"] and not allow_partial and not partial_ok:
        plan["status"] = "not_executed"
        plan["reason"] = (
            "Project execution plan has skipped instances. Pass "
            "allow_partial=True to execute only planned operations."
        )
        return public_execution_result(plan)

    if clean_before_execute:
        # Organize folders hide Toolman walls from top-level cleanup / idempotency.
        try:
            plan["pre_execution_explode"] = explode_organize_folders(execute_fn=execute_fn)
        except Exception as exc:
            plan["pre_execution_explode"] = {"status": "failed", "error": str(exc)}
        # Prefer Toolman-attribute cleanup so user handmade objects survive.
        effective_scope = clean_scope
        if clean_scope == "managed":
            effective_scope = "toolman"
        cleanup_report = execute_project_cleanup(
            layer_names=clean_layer_names,
            tag=clean_tag,
            clean_scope=effective_scope,
            keep_generation_id=None,
            stop_on_error=True,
            execute_fn=execute_fn,
        )
        plan["pre_execution_cleanup"] = cleanup_report
        if cleanup_report.get("status") != "success":
            plan["status"] = "cleanup_failed"
            plan["reason"] = (
                "Pre-execution cleanup failed; project truth was not replayed."
            )
            return public_execution_result(plan)
        # Walls and furniture were deleted; drop stale entity_id marks so
        # place_parsed_furniture does not report already_placed for missing IDs.
        # Floors and ceilings stay in the scene.
        # Also clear organization metadata — otherwise organize returns already_organized
        # from a prior run and new floors/walls never get regrouped.
        try:
            from mcp_server.tools.import_pipeline import clear_execution_feedback

            plan["stale_execution_feedback"] = clear_execution_feedback(plan["design_model"])
            meta = plan["design_model"].setdefault("metadata", {})
            if isinstance(meta, dict):
                meta.pop("organization", None)
                meta.pop("organization_sync", None)
            save_design_model(plan["design_model_path"], plan["design_model"])
        except Exception as exc:
            plan["stale_execution_feedback"] = {"status": "failed", "error": str(exc)}

    execution_report = execute_fn(
        plan["bridge_operations"],
        stop_on_error=stop_on_error,
    )
    plan["execution_report"] = execution_report
    plan["status"] = execution_report.get("status")
    execution_qa = _summarize_wall_execution(execution_report, geometry_qa)
    plan["execution_qa"] = execution_qa

    if execution_report.get("status") != "success":
        # Roll back this generation's half-built Toolman entities; stage ledger
        # records which phase to retry after cleanup.
        rollback_report: dict[str, Any] | None = None
        if generation_id:
            rollback_report = execute_project_cleanup(
                clean_scope="generation",
                generation_id=generation_id,
                stop_on_error=False,
                execute_fn=execute_fn,
            )
            plan["generation_rollback"] = rollback_report
        # Surface first bridge error so soft-fail is not just "failed · A=0 B=0 C=N".
        fail_reasons: list[str] = []
        for result in execution_report.get("results") or []:
            if not isinstance(result, dict) or result.get("ok"):
                continue
            payload = _query_result_payload(result)
            response = result.get("response")
            response_error = (
                response.get("error") if isinstance(response, dict) else None
            )
            detail = (
                payload.get("error")
                or payload.get("message")
                or result.get("error")
                or response_error
            )
            op_type = result.get("operation_type") or "operation"
            fail_reasons.append(
                f"{op_type}: {detail}" if detail else f"{op_type} failed"
            )
            if len(fail_reasons) >= 3:
                break
        if fail_reasons:
            plan["reason"] = "; ".join(fail_reasons)
            plan["error"] = fail_reasons[0]
        meta = plan["design_model"].setdefault("metadata", {})
        meta["execution_qa"] = execution_qa
        stages = meta.setdefault("execution_stages", {})
        stages["execute"] = {
            "status": "failed",
            "failed_stage": "bridge",
            "bridge_errors": fail_reasons[:5],
            "updated_at": utc_now(),
        }
        stages["rollback"] = {
            "status": (rollback_report or {}).get("status", "skipped"),
            "policy": "retry_from_walls",
            "scope": "generation",
            "generation_id": generation_id,
            "updated_at": utc_now(),
        }
        meta["component_execution_metrics"] = summarize_component_execution_metrics(
            operations=plan.get("bridge_operations"),
            skipped_instances=plan.get("skipped_instances"),
            execution_report=execution_report,
        )
        save_design_model(plan["design_model_path"], plan["design_model"])
        return public_execution_result(plan)

    if clean_before_execute and clean_scope == "all":
        audit_report = execute_project_clean_scene_audit(execute_fn=execute_fn)
        plan["post_execution_audit"] = audit_report
        if audit_report["status"] != "passed":
            if generation_id:
                rollback_report = execute_project_cleanup(
                    clean_scope="generation",
                    generation_id=generation_id,
                    stop_on_error=False,
                    execute_fn=execute_fn,
                )
                plan["generation_rollback"] = rollback_report
            plan["status"] = "post_execution_audit_failed"
            plan["reason"] = audit_report["summary"].get("reason")
            plan["design_model"].setdefault("metadata", {})[
                "execution_qa"
            ] = execution_qa
            save_design_model(plan["design_model_path"], plan["design_model"])
            return public_execution_result(plan)

    sync_report = sync_execution_report_to_design_model(
        plan["design_model"],
        execution_report,
    )
    plan["design_model"].setdefault("metadata", {})
    plan["design_model"]["metadata"]["execution_sync"] = {
        "status": "synced",
        "source": "execute_project_execution_plan",
        "updated_at": utc_now(),
        "operation_count": execution_report.get("executed_count", 0),
        "generation_id": generation_id,
    }
    plan["design_model"]["metadata"]["execution_qa"] = execution_qa
    plan["design_model"]["metadata"].setdefault("execution_stages", {})[
        "execute"
    ] = {
        "status": "success",
        "updated_at": utc_now(),
        "generation_id": generation_id,
    }
    plan["design_model"]["metadata"]["component_execution_metrics"] = (
        summarize_component_execution_metrics(
            operations=plan.get("bridge_operations"),
            skipped_instances=plan.get("skipped_instances"),
            execution_report=execution_report,
        )
    )
    design_model_path = find_design_model_path(project_path)
    saved, save_errors = save_design_model(
        str(design_model_path),
        plan["design_model"],
    )
    sync_report["saved"] = saved
    sync_report["errors"] = save_errors
    plan["execution_sync"] = sync_report

    return public_execution_result(plan)
