"""FastMCP entry point for SketchUp Agent Harness MCP server."""

import json
import os
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from mcp.server import Server
from mcp.types import Tool, Resource, TextContent
from mcp.server.fastmcp import FastMCP

from mcp_server.tools import placement_tools
from mcp_server.tools.parsed_furniture import place_parsed_furniture as place_parsed_furniture_impl
from mcp_server.bridge_install import launch_bridge
from mcp_server.bridge.socket_bridge import SocketBridge
from mcp_server.protocol.jsonrpc import JsonRpcRequest
from mcp_server.resources.asset_lock_schema import build_assets_lock
from mcp_server.resources.component_manifest_schema import validate_component_library
from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.resources.snapshot_manifest_schema import (
    append_render_artifact_entry,
    append_snapshot_entry,
    append_visual_feedback_entry,
    load_snapshot_manifest,
    render_artifact_entry,
    snapshot_entry,
    snapshot_output_path,
    validate_snapshot_manifest,
    visual_feedback_entry,
)
from mcp_server.resources.design_rules_schema import (
    create_designer_profile,
    create_default_design_rules,
    designer_profile_status,
    effective_design_rules,
    load_design_rules,
    resolve_designer_profile_path,
    save_design_rules,
)
from mcp_server.resources.project_files import (
    assets_lock_path,
    design_rules_path,
    find_design_model_path,
    project_component_library_path,
    snapshot_manifest_path,
)
from mcp_server.project_assets import (
    refresh_project_asset_lock as refresh_project_asset_lock_file,
)
from mcp_server.project_layout import validate_project_layout as validate_layout_file
from mcp_server.project_state import read_project_state
from mcp_server.project_versions import (
    compare_project_versions as compare_project_versions_file,
    list_project_versions as list_project_versions_file,
    restore_project_version as restore_project_version_file,
    save_project_version as save_project_version_file,
)
from mcp_server.smoke import validate_project as run_project_validation
from mcp_server.tools.local_library_search import (
    format_search_results,
    get_categories,
    get_component_by_id,
    load_effective_library,
    load_project_library,
    normalize_category,
    save_project_library,
    search_library,
)
from mcp_server.tools.bathroom_planner import (
    component_dimensions,
    component_dimensions_for_rules,
    plan_bathroom_project,
    save_bathroom_plan,
)
from mcp_server.tools.scene_verify import verify_scene_against_design_model as _verify_scene
from mcp_server.tools.project_executor import (
    bridge_operation_for_component_instance,
    build_project_execution_plan,
    execute_project_execution_plan,
    public_plan_result,
)
from mcp_server.tools.room_macro import execute_rectangular_room
from mcp_server.tools.space_execute import (
    build_and_execute_rectangular_space as run_rectangular_space_pipeline,
    ensure_design_project,
    project_space_payload as build_project_space_payload,
)
from mcp_server.tools.trace_executor import execute_bridge_operations
from mcp_server.tools.organize_entities import (
    organize_project_entities as organize_project_entities_impl,
)
from mcp_server.project_init import init_project
def _json_ok(payload: Any, status: str = "ok") -> TextContent:
    """Structured MCP result: status first, JSON body."""
    if isinstance(payload, dict):
        body = {"status": payload.get("status", status), **{k: v for k, v in payload.items() if k != "status"}}
    else:
        body = {"status": status, "result": payload}
    return TextContent(type="text", text=json.dumps(body, ensure_ascii=False, default=str))


def _json_error(message: Any) -> TextContent:
    return TextContent(
        type="text",
        text=json.dumps({"status": "error", "message": str(message)}, ensure_ascii=False, default=str),
    )

from mcp_server.tools.import_pipeline import (
    extract_floorplan_source as extract_floorplan_source_file,
    generate_source_interpretation as generate_source_interpretation_file,
    get_import_summary as get_import_summary_file,
    import_floorplan_to_model as import_floorplan_to_model_file,
    import_source_pipeline as import_source_pipeline_file,
    list_import_sessions as list_import_sessions_file,
    normalize_imported_wall_alignment as normalize_imported_wall_alignment_file,
    prepare_import_source as prepare_import_source_file,
    record_import_correction as record_import_correction_file,
    merge_sheet_into_design_model as merge_sheet_into_design_model_file,
    apply_design_model_correction_file,
    repair_imported_boundary_coverage as repair_imported_boundary_coverage_file,
    repair_imported_shell_overreach as repair_imported_shell_overreach_file,
    register_import_source as register_import_source_file,
    repair_imported_corner_notch as repair_imported_corner_notch_file,
    repair_imported_region as repair_imported_region_file,
    record_import_stage_timing as record_import_stage_timing_file,
    rescale_imported_model as rescale_imported_model_file,
    review_imported_boundary_coverage as review_imported_boundary_coverage_file,
    review_imported_wall_space_consistency as review_imported_wall_space_consistency_file,
    review_import_stages as review_import_stages_file,
    review_model_against_import_source as review_model_against_import_source_file,
    validate_import_source_constraints as validate_import_source_constraints_file,
)
from mcp_server.tools.render_brief import build_render_brief
from mcp_server.tools.visual_compare import compare_floorplan_files
from mcp_server.tools.export_tools import save_skp_model as save_skp_model_file
from mcp_server.tools.trace_executor import (
    execute_bridge_operations,
    sync_execution_report_to_design_model,
)

# Create FastMCP server
mcp = FastMCP("sketchup-mcp")

SPACE_TYPES = {
    "living_room",
    "bedroom",
    "kitchen",
    "bathroom",
    "dining_room",
    "office",
    "storage",
    "hallway",
    "balcony",
    "garden",
    "other",
}


def project_rules_or_default(project_path: str | None) -> dict[str, Any] | None:
    """Load effective design rules from defaults, profile, and project."""
    rules, errors = effective_design_rules(project_path)
    if errors:
        raise ValueError("; ".join(errors))
    return rules


def load_or_create_project_design_rules(
    project_path: str,
) -> tuple[Path, dict[str, Any], list[str]]:
    """Load project design rules or create default rules in memory."""
    path = design_rules_path(project_path)
    if Path(path).exists():
        rules, errors = load_design_rules(path)
        if errors or rules is None:
            return path, {}, errors
        return path, rules, []

    return path, create_default_design_rules(), []


def load_or_create_designer_profile_rules(
    profile_path: str | None = None,
) -> tuple[Path, dict[str, Any], list[str]]:
    """Load a reusable designer profile or create the default profile."""
    path = resolve_designer_profile_path(profile_path)
    if path.exists():
        rules, errors = load_design_rules(path)
        if errors or rules is None:
            return path, {}, errors
        return path, rules, []

    try:
        result = create_designer_profile(profile_path=path)
    except (OSError, ValueError, FileExistsError) as error:
        return path, {}, [str(error)]

    return path, result["rules"], []


def default_layer_for_component(component: dict[str, Any]) -> str:
    """Return a design model layer for a component manifest category."""
    return {
        "appliance": "Fixtures",
        "decor": "Other",
        "fixture": "Fixtures",
        "furniture": "Furniture",
        "lighting": "Lighting",
        "opening": "Doors",
        "other": "Other",
    }.get(str(component.get("category", "other")), "Other")


def next_component_instance_id(
    design_model: dict[str, Any],
    component: dict[str, Any],
) -> str:
    """Return a deterministic unused instance ID for a manifest component."""
    base = str(component.get("subcategory") or component["id"])
    existing = set(design_model.get("components", {}).keys())
    index = 1
    while True:
        instance_id = f"{base}_{index:03d}"
        if instance_id not in existing:
            return instance_id
        index += 1


def component_instance_bounds(
    position: list[float],
    dimensions: dict[str, float],
    insertion_offset: list[float],
) -> dict[str, list[float]]:
    """Return axis-aligned bounds from insertion point, dimensions, and offset."""
    min_x = position[0] - float(insertion_offset[0])
    min_y = position[1] - float(insertion_offset[1])
    min_z = position[2] - float(insertion_offset[2])
    return {
        "min": [min_x, min_y, min_z],
        "max": [
            min_x + dimensions["width"],
            min_y + dimensions["depth"],
            min_z + dimensions["height"],
        ],
    }


def component_instance_anchors(
    position: list[float],
    bounds: dict[str, list[float]],
    dimensions: dict[str, float],
) -> dict[str, list[float]]:
    """Return generic world-space anchors for a component instance."""
    min_x, min_y, min_z = bounds["min"]
    return {
        "insertion": position,
        "bottom": [
            min_x + dimensions["width"] / 2,
            min_y + dimensions["depth"] / 2,
            min_z,
        ],
        "center": [
            min_x + dimensions["width"] / 2,
            min_y + dimensions["depth"] / 2,
            min_z + dimensions["height"] / 2,
        ],
        "back": [
            min_x + dimensions["width"] / 2,
            bounds["max"][1],
            min_z,
        ],
    }


def wall_back_anchor(
    position: list[float],
    bounds: dict[str, list[float]],
    dimensions: dict[str, float],
    wall_side: str,
) -> list[float]:
    """Return the back anchor on a rectangular space wall side."""
    min_x, min_y, _min_z = bounds["min"]
    max_x, max_y, _max_z = bounds["max"]
    center_x = min_x + dimensions["width"] / 2
    center_y = min_y + dimensions["depth"] / 2
    anchor_z = float(position[2])
    return {
        "north": [center_x, max_y, anchor_z],
        "south": [center_x, min_y, anchor_z],
        "east": [max_x, center_y, anchor_z],
        "west": [min_x, center_y, anchor_z],
    }[wall_side]


def add_component_instance_to_project(
    *,
    project_path: str,
    component_id: str,
    position: list[float],
    instance_id: str | None = None,
    rotation: float = 0,
    layer: str | None = None,
    name: str | None = None,
    source_kind: str = "component_registry",
    source_details: dict[str, Any] | None = None,
    semantic_anchor: str | None = None,
    relative_to: str | None = None,
    anchor_overrides: dict[str, list[float]] | None = None,
    sync_source: str = "add_component_instance",
) -> dict[str, Any]:
    """Write a semantic component instance into project truth."""
    design_model_path = find_design_model_path(project_path)
    design_model, model_errors = load_design_model(str(design_model_path))
    if model_errors or design_model is None:
        raise ValueError("; ".join(model_errors))

    component = get_component_by_id(component_id, project_path=project_path)
    if component is None:
        raise ValueError(f"component not found: {component_id}")

    rules = project_rules_or_default(project_path)
    dimensions = (
        component_dimensions_for_rules(component, rules)
        if rules
        else component_dimensions(component)
    )
    normalized_position = [
        float(position[0]),
        float(position[1]),
        float(position[2]),
    ]
    insertion_offset = component_manifest_insertion_offset(component, dimensions)
    bounds = component_instance_bounds(
        normalized_position,
        dimensions,
        insertion_offset,
    )
    chosen_id = instance_id or next_component_instance_id(design_model, component)
    if chosen_id in design_model.get("components", {}):
        raise ValueError(f"instance already exists: {chosen_id}")

    source = {
        "kind": source_kind,
        "component_id": component["id"],
        "bounds": "axis_aligned_from_insertion_offset",
    }
    if source_details:
        source.update(source_details)

    anchors = component_instance_anchors(
        normalized_position,
        bounds,
        dimensions,
    )
    if anchor_overrides:
        anchors.update(anchor_overrides)

    instance = {
        "type": str(component.get("subcategory") or component.get("category")),
        "name": name or str(component["name"]),
        "component_ref": component["id"],
        "position": normalized_position,
        "dimensions": dimensions,
        "bounds": bounds,
        "anchors": anchors,
        "clearance": component.get("clearance", {}),
        "rotation": float(rotation),
        "layer": layer or default_layer_for_component(component),
        "skp_path": placement_tools.resolve_skp_path(
            placement_tools.component_skp_path(component)
        ),
        "source": source,
    }
    if semantic_anchor:
        instance["semantic_anchor"] = semantic_anchor
    if relative_to is not None:
        instance["relative_to"] = relative_to

    design_model.setdefault("components", {})
    design_model["components"][chosen_id] = instance
    design_model["updated_at"] = utc_now()
    mark_execution_sync_dirty(
        design_model,
        reason="component_instance_added",
        source=sync_source,
        details={
            "instance_id": chosen_id,
            "component_id": component["id"],
        },
    )
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    if not saved:
        raise ValueError("; ".join(save_errors))

    lock_path = refresh_project_assets_lock(project_path, design_model)
    return {
        "project_path": str(Path(project_path).expanduser().resolve()),
        "design_model_path": str(design_model_path),
        "assets_lock_path": str(lock_path),
        "instance_id": chosen_id,
        "component_id": component["id"],
        "instance": instance,
    }


def normalize_semantic_relation(relation: str) -> str:
    """Normalize designer-facing placement relation aliases."""
    value = relation.strip().lower().replace("-", "_").replace(" ", "_")
    if value in {"center", "centered", "centered_in_room", "centered_in_space"}:
        return "centered_in_space"
    if value in {"wall", "against_wall", "against_a_wall", "against_the_wall"}:
        return "against_wall"
    raise ValueError(
        "relation must be one of: centered_in_space, against_wall"
    )


def normalize_wall_side(wall_side: str | None) -> str:
    """Normalize wall side aliases for rectangular project spaces."""
    if wall_side is None:
        raise ValueError("wall_side is required when relation is against_wall")
    value = wall_side.strip().lower().replace("-", "_").replace(" ", "_")
    aliases = {
        "n": "north",
        "north_wall": "north",
        "s": "south",
        "south_wall": "south",
        "e": "east",
        "east_wall": "east",
        "w": "west",
        "west_wall": "west",
    }
    value = aliases.get(value, value)
    if value not in {"north", "south", "east", "west"}:
        raise ValueError("wall_side must be one of: north, south, east, west")
    return value


def rectangular_space_bounds(
    design_model: dict[str, Any],
    space_id: str,
) -> dict[str, list[float]]:
    """Return normalized rectangular bounds for a project space."""
    spaces = design_model.get("spaces", {})
    if space_id not in spaces:
        raise ValueError(f"space not found: {space_id}")
    space = spaces[space_id]
    if not isinstance(space, dict):
        raise ValueError(f"space must be an object: {space_id}")
    bounds = space.get("bounds")
    if not isinstance(bounds, dict):
        raise ValueError(f"space bounds missing: {space_id}")
    minimum = bounds.get("min")
    maximum = bounds.get("max")
    if not isinstance(minimum, list) or not isinstance(maximum, list):
        raise ValueError(f"space bounds must include min and max lists: {space_id}")
    if len(minimum) != 3 or len(maximum) != 3:
        raise ValueError(f"space bounds min and max must be 3D points: {space_id}")

    normalized = {
        "min": [float(minimum[0]), float(minimum[1]), float(minimum[2])],
        "max": [float(maximum[0]), float(maximum[1]), float(maximum[2])],
    }
    if any(normalized["max"][idx] <= normalized["min"][idx] for idx in range(3)):
        raise ValueError(f"space bounds must have positive extents: {space_id}")
    return normalized


def component_fit_errors(
    bounds: dict[str, list[float]],
    space_bounds: dict[str, list[float]],
    *,
    tolerance: float = 0.001,
) -> list[str]:
    """Return readable errors when component bounds exceed a project space."""
    errors: list[str] = []
    axes = ("x", "y", "z")
    for idx, axis in enumerate(axes):
        if bounds["min"][idx] < space_bounds["min"][idx] - tolerance:
            errors.append(
                f"min_{axis} {bounds['min'][idx]} is outside space minimum "
                f"{space_bounds['min'][idx]}"
            )
        if bounds["max"][idx] > space_bounds["max"][idx] + tolerance:
            errors.append(
                f"max_{axis} {bounds['max'][idx]} is outside space maximum "
                f"{space_bounds['max'][idx]}"
            )
    return errors


def semantic_component_placement(
    *,
    design_model: dict[str, Any],
    component: dict[str, Any],
    dimensions: dict[str, float],
    space_id: str,
    relation: str,
    wall_side: str | None,
    offset_along_wall: float | None,
    offset_x: float,
    offset_y: float,
    offset_z: float,
    requested_rotation: float | None,
) -> dict[str, Any]:
    """Resolve a semantic component placement to millimeter coordinates."""
    canonical_relation = normalize_semantic_relation(relation)
    space_bounds = rectangular_space_bounds(design_model, space_id)
    min_x, min_y, min_z = space_bounds["min"]
    max_x, max_y, _max_z = space_bounds["max"]
    space_width = max_x - min_x
    space_depth = max_y - min_y
    insertion_offset = component_manifest_insertion_offset(component, dimensions)

    target_min_x = min_x + (space_width - dimensions["width"]) / 2
    target_min_y = min_y + (space_depth - dimensions["depth"]) / 2
    target_min_z = min_z
    semantic_anchor = "center"
    normalized_wall_side = None
    default_rotation = 0.0

    if canonical_relation == "against_wall":
        normalized_wall_side = normalize_wall_side(wall_side)
        semantic_anchor = "back"
        default_rotation = {
            "north": 180.0,
            "south": 0.0,
            "east": 90.0,
            "west": 270.0,
        }[normalized_wall_side]
        if normalized_wall_side in {"north", "south"}:
            target_min_x = (
                min_x + float(offset_along_wall)
                if offset_along_wall is not None
                else min_x + (space_width - dimensions["width"]) / 2
            )
            target_min_y = (
                max_y - dimensions["depth"]
                if normalized_wall_side == "north"
                else min_y
            )
        else:
            target_min_x = (
                max_x - dimensions["width"]
                if normalized_wall_side == "east"
                else min_x
            )
            target_min_y = (
                min_y + float(offset_along_wall)
                if offset_along_wall is not None
                else min_y + (space_depth - dimensions["depth"]) / 2
            )

    position = [
        target_min_x + insertion_offset[0] + float(offset_x),
        target_min_y + insertion_offset[1] + float(offset_y),
        target_min_z + insertion_offset[2] + float(offset_z),
    ]
    bounds = component_instance_bounds(position, dimensions, insertion_offset)
    fit_errors = component_fit_errors(bounds, space_bounds)
    if fit_errors:
        raise ValueError(
            "component bounds exceed space bounds: " + "; ".join(fit_errors)
        )

    rotation = (
        float(requested_rotation)
        if requested_rotation is not None
        else default_rotation
    )
    semantic = {
        "relation": canonical_relation,
        "space_id": space_id,
        "wall_side": normalized_wall_side,
        "semantic_anchor": semantic_anchor,
        "offset_along_wall": (
            float(offset_along_wall) if offset_along_wall is not None else None
        ),
        "offset": [float(offset_x), float(offset_y), float(offset_z)],
        "assumptions": [
            "axis_aligned_bounds_do_not_rotate_with_component",
            "collision_free_layout_not_verified",
        ],
    }
    anchor_overrides = None
    if normalized_wall_side is not None:
        anchor_overrides = {
            "back": wall_back_anchor(
                position,
                bounds,
                dimensions,
                normalized_wall_side,
            )
        }
    return {
        "position": position,
        "rotation": rotation,
        "bounds": bounds,
        "space_bounds": space_bounds,
        "semantic_anchor": semantic_anchor,
        "semantic_placement": semantic,
        "anchor_overrides": anchor_overrides,
    }


def normalize_component_relative_relation(relation: str) -> str:
    """Normalize component-to-component placement relation aliases."""
    value = relation.strip().lower().replace("-", "_").replace(" ", "_")
    if value in {"above", "over", "on_top_of"}:
        return "above"
    if value in {"beside", "next_to"}:
        return "beside"
    raise ValueError("relation must be one of: above, beside")


def normalize_component_relative_side(side: str | None) -> str:
    """Normalize side aliases for component-to-component placement."""
    if side is None:
        raise ValueError("side is required when relation is beside")
    value = side.strip().lower().replace("-", "_").replace(" ", "_")
    aliases = {
        "left": "west",
        "right": "east",
        "front": "south",
        "back": "north",
        "n": "north",
        "s": "south",
        "e": "east",
        "w": "west",
    }
    value = aliases.get(value, value)
    if value not in {"north", "south", "east", "west"}:
        raise ValueError("side must be one of: north, south, east, west")
    return value


def component_bounds_from_instance(
    instance: dict[str, Any],
    instance_id: str,
) -> dict[str, list[float]]:
    """Return normalized bounds from an existing component instance."""
    bounds = instance.get("bounds")
    if not isinstance(bounds, dict):
        raise ValueError(f"reference instance bounds missing: {instance_id}")
    minimum = bounds.get("min")
    maximum = bounds.get("max")
    if not isinstance(minimum, list) or not isinstance(maximum, list):
        raise ValueError(
            f"reference instance bounds must include min and max lists: {instance_id}"
        )
    if len(minimum) != 3 or len(maximum) != 3:
        raise ValueError(
            f"reference instance bounds min and max must be 3D points: {instance_id}"
        )
    normalized = {
        "min": [float(minimum[0]), float(minimum[1]), float(minimum[2])],
        "max": [float(maximum[0]), float(maximum[1]), float(maximum[2])],
    }
    if any(normalized["max"][idx] <= normalized["min"][idx] for idx in range(3)):
        raise ValueError(f"reference instance bounds must be positive: {instance_id}")
    return normalized


def inferred_reference_space_id(
    design_model: dict[str, Any],
    reference: dict[str, Any],
    space_id: str | None,
) -> str | None:
    """Return explicit or inherited target space ID for fit checking."""
    if space_id:
        return space_id
    relative_to = reference.get("relative_to")
    spaces = design_model.get("spaces", {})
    if isinstance(relative_to, str) and relative_to in spaces:
        return relative_to
    return None


def inferred_reference_wall_side(reference: dict[str, Any]) -> str | None:
    """Return wall side provenance from a semantic reference component."""
    source = reference.get("source", {})
    if not isinstance(source, dict):
        return None
    semantic = source.get("semantic_placement", {})
    if not isinstance(semantic, dict):
        return None
    wall_side = semantic.get("wall_side")
    if not isinstance(wall_side, str):
        return None
    try:
        return normalize_wall_side(wall_side)
    except ValueError:
        return None


def relative_component_placement(
    *,
    design_model: dict[str, Any],
    component: dict[str, Any],
    dimensions: dict[str, float],
    reference_instance_id: str,
    relation: str,
    side: str | None,
    gap: float,
    offset_x: float,
    offset_y: float,
    offset_z: float,
    requested_rotation: float | None,
    space_id: str | None,
) -> dict[str, Any]:
    """Resolve a component-to-component relation to millimeter coordinates."""
    components = design_model.get("components", {})
    if reference_instance_id not in components:
        raise ValueError(f"reference instance not found: {reference_instance_id}")
    if gap < 0:
        raise ValueError("gap must be non-negative")
    reference = components[reference_instance_id]
    if not isinstance(reference, dict):
        raise ValueError(f"reference instance must be an object: {reference_instance_id}")

    canonical_relation = normalize_component_relative_relation(relation)
    ref_bounds = component_bounds_from_instance(reference, reference_instance_id)
    ref_min_x, ref_min_y, ref_min_z = ref_bounds["min"]
    ref_max_x, ref_max_y, ref_max_z = ref_bounds["max"]
    ref_center_x = (ref_min_x + ref_max_x) / 2
    ref_center_y = (ref_min_y + ref_max_y) / 2
    ref_wall_side = inferred_reference_wall_side(reference)
    insertion_offset = component_manifest_insertion_offset(component, dimensions)

    target_min_x = ref_center_x - dimensions["width"] / 2
    target_min_y = ref_center_y - dimensions["depth"] / 2
    target_min_z = ref_min_z
    normalized_side = None
    semantic_anchor = canonical_relation
    anchor_overrides = None

    if canonical_relation == "above":
        target_min_z = ref_max_z + float(gap)
        if ref_wall_side is not None and component.get("anchors", {}).get("back"):
            reference_back = reference.get("anchors", {}).get("back")
            if isinstance(reference_back, list) and len(reference_back) == 3:
                if ref_wall_side in {"north", "south"}:
                    target_min_y = (
                        float(reference_back[1]) - dimensions["depth"]
                        if ref_wall_side == "north"
                        else float(reference_back[1])
                    )
                else:
                    target_min_x = (
                        float(reference_back[0]) - dimensions["width"]
                        if ref_wall_side == "east"
                        else float(reference_back[0])
                    )
        normalized_side = ref_wall_side
    elif canonical_relation == "beside":
        normalized_side = normalize_component_relative_side(side)
        if normalized_side == "north":
            target_min_y = ref_max_y + float(gap)
        elif normalized_side == "south":
            target_min_y = ref_min_y - float(gap) - dimensions["depth"]
        elif normalized_side == "east":
            target_min_x = ref_max_x + float(gap)
        else:
            target_min_x = ref_min_x - float(gap) - dimensions["width"]

    position = [
        target_min_x + insertion_offset[0] + float(offset_x),
        target_min_y + insertion_offset[1] + float(offset_y),
        target_min_z + insertion_offset[2] + float(offset_z),
    ]
    bounds = component_instance_bounds(position, dimensions, insertion_offset)
    if ref_wall_side is not None and component.get("anchors", {}).get("back"):
        anchor_overrides = {
            "back": wall_back_anchor(position, bounds, dimensions, ref_wall_side)
        }

    resolved_space_id = inferred_reference_space_id(
        design_model,
        reference,
        space_id,
    )
    space_bounds = None
    if resolved_space_id is not None:
        space_bounds = rectangular_space_bounds(design_model, resolved_space_id)
        fit_errors = component_fit_errors(bounds, space_bounds)
        if fit_errors:
            raise ValueError(
                "component bounds exceed space bounds: " + "; ".join(fit_errors)
            )

    rotation = (
        float(requested_rotation)
        if requested_rotation is not None
        else float(reference.get("rotation", 0))
    )
    semantic = {
        "relation": canonical_relation,
        "reference_instance_id": reference_instance_id,
        "side": normalized_side,
        "gap": float(gap),
        "offset": [float(offset_x), float(offset_y), float(offset_z)],
        "space_id": resolved_space_id,
        "assumptions": [
            "axis_aligned_bounds_do_not_rotate_with_component",
            "collision_free_layout_not_verified",
        ],
    }
    return {
        "position": position,
        "rotation": rotation,
        "bounds": bounds,
        "space_bounds": space_bounds,
        "semantic_anchor": semantic_anchor,
        "relative_to": reference_instance_id,
        "semantic_placement": semantic,
        "anchor_overrides": anchor_overrides,
    }


def refresh_project_assets_lock(
    project_path: str,
    design_model: dict[str, Any],
) -> Path:
    """Refresh assets.lock.json from current design model component refs."""
    library, library_errors = load_effective_library(project_path)
    if library_errors:
        raise ValueError("; ".join(library_errors))
    lock_path = assets_lock_path(project_path)
    lock_path.write_text(
        json.dumps(
            build_assets_lock(design_model, library, project_path=project_path),
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    return lock_path


def selection_info_from_bridge(limit: int = 100) -> dict[str, Any]:
    """Read current SketchUp selection metadata from the Ruby bridge."""
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"selection_{id(selection_info_from_bridge)}",
                "operation_type": "get_selection_info",
                "payload": {"limit": limit},
                "rollback_on_failure": False,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            raise RuntimeError(response["error"]["message"])
        result = response.get("result", {})
        selection_info = result.get("selection_info")
        if not isinstance(selection_info, dict):
            raise RuntimeError("Bridge response did not include selection_info.")
        return selection_info
    finally:
        bridge.disconnect()


def component_asset_paths(
    project_path: str,
    component_id: str,
    skp_path: str | None = None,
) -> tuple[str, str]:
    """Return manifest and absolute output paths for a project-local SKP asset."""
    manifest_path = skp_path or f"assets/components/{component_id}.skp"
    output_path = Path(manifest_path).expanduser()
    if not output_path.is_absolute():
        output_path = Path(project_path).expanduser().resolve() / manifest_path
    return manifest_path, str(output_path)


def save_selected_component_asset_to_bridge(
    output_path: str,
    selection_index: int = 0,
    selection_entity_id: str | None = None,
    definition_name: str | None = None,
) -> dict[str, Any]:
    """Ask the SketchUp bridge to save the selected component as a SKP asset."""
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": (
                    "save_selected_component_"
                    f"{id(save_selected_component_asset_to_bridge)}"
                ),
                "operation_type": "save_selected_component",
                "payload": {
                    "output_path": output_path,
                    "selection_index": selection_index,
                    "entity_id": selection_entity_id,
                    "definition_name": definition_name,
                },
                "rollback_on_failure": False,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            raise RuntimeError(response["error"]["message"])
        result = response.get("result")
        if not isinstance(result, dict):
            raise RuntimeError("Bridge response did not include result.")
        return result
    finally:
        bridge.disconnect()


def bounds_dimensions(bounds: dict[str, Any]) -> dict[str, float]:
    """Return positive dimensions from a SketchUp bounding box in millimeters."""
    minimum = bounds.get("min")
    maximum = bounds.get("max")
    if not isinstance(minimum, list) or not isinstance(maximum, list):
        raise ValueError("selection bounding_box must include min and max lists.")
    if len(minimum) != 3 or len(maximum) != 3:
        raise ValueError("selection bounding_box min and max must be 3D points.")

    width = float(maximum[0]) - float(minimum[0])
    depth = float(maximum[1]) - float(minimum[1])
    height = float(maximum[2]) - float(minimum[2])
    if width <= 0 or depth <= 0 or height <= 0:
        raise ValueError(
            "selected entity bounds are degenerate; select a 3D group or "
            "component, or register dimensions explicitly."
        )
    return {"width": width, "depth": depth, "height": height}


def select_entity_summary(
    selection_info: dict[str, Any],
    selection_index: int = 0,
    selection_entity_id: str | None = None,
) -> dict[str, Any]:
    """Pick one entity summary from bridge selection metadata."""
    entities = selection_info.get("entities", [])
    if not isinstance(entities, list) or not entities:
        raise ValueError("no SketchUp entities selected.")

    if selection_entity_id:
        for entity in entities:
            if str(entity.get("entityID")) == str(selection_entity_id):
                return entity
        raise ValueError(f"selected entity not found: {selection_entity_id}")

    if selection_index < 0 or selection_index >= len(entities):
        raise ValueError(
            f"selection_index out of range: {selection_index}; "
            f"selected_count={len(entities)}"
        )
    entity = entities[selection_index]
    if not isinstance(entity, dict):
        raise ValueError("selection entity summary must be an object.")
    return entity


def selected_visual_feedback_action(
    manifest: dict[str, Any],
    review_id: str,
    action_index: int,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, str | None]:
    """Return one visual feedback review/action pair or an error message."""
    review = next(
        (item for item in manifest.get("reviews", []) if item.get("id") == review_id),
        None,
    )
    if review is None:
        return None, None, f"review not found: {review_id}"

    actions = review.get("actions", [])
    if action_index < 0 or action_index >= len(actions):
        return review, None, f"action_index out of range: {action_index}"

    action = actions[action_index]
    if not isinstance(action, dict):
        return review, None, "visual feedback action must be an object."
    return review, action, None


def utc_now() -> str:
    """Return an ISO8601 UTC timestamp."""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def mark_execution_sync_dirty(
    design_model: dict[str, Any],
    *,
    reason: str,
    source: str,
    details: dict[str, Any],
) -> None:
    """Mark live SketchUp execution feedback stale after project truth changes."""
    design_model.setdefault("metadata", {})
    design_model["metadata"]["execution_sync"] = {
        "status": "dirty",
        "reason": reason,
        "source": source,
        "updated_at": utc_now(),
        "details": details,
    }


def project_space_payload(
    *,
    space_type: str,
    origin_x: float,
    origin_y: float,
    origin_z: float,
    width: float,
    depth: float,
    height: float,
) -> dict[str, Any]:
    """Build a normalized rectangular design_model space payload.

    Accepts aliases like living → living_room via normalize_space_type.
    """
    return build_project_space_payload(
        space_type=space_type,
        origin_x=origin_x,
        origin_y=origin_y,
        origin_z=origin_z,
        width=width,
        depth=depth,
        height=height,
    )


def component_manifest_insertion_offset(
    component: dict[str, Any] | None,
    dimensions: dict[str, float],
) -> list[float]:
    """Return insertion offset for component bounds recalculation."""
    if component:
        offset = component.get("insertion_point", {}).get("offset")
        if isinstance(offset, list) and len(offset) == 3:
            return [float(offset[0]), float(offset[1]), float(offset[2])]
    return [float(dimensions["width"]) / 2, 0.0, 0.0]


def apply_component_visual_action(
    project_path: str,
    design_model: dict[str, Any],
    target: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    """Apply one structured visual feedback action to a component instance."""
    components = design_model.setdefault("components", {})
    if target not in components:
        raise ValueError(f"component target not found: {target}")

    instance = components[target]
    manifest = None
    if payload.get("component_ref"):
        manifest = get_component_by_id(
            str(payload["component_ref"]),
            project_path=project_path,
        )
        if manifest is None:
            raise ValueError(f"component manifest not found: {payload['component_ref']}")
        instance["component_ref"] = manifest["id"]
        instance["type"] = str(manifest.get("subcategory") or manifest.get("category"))
        instance["name"] = str(payload.get("name") or manifest["name"])
        instance["dimensions"] = component_dimensions(manifest)
        instance["clearance"] = manifest.get("clearance", {})
        instance["layer"] = str(
            payload.get("layer") or default_layer_for_component(manifest)
        )
        instance["skp_path"] = placement_tools.resolve_skp_path(
            placement_tools.component_skp_path(manifest)
        )

    for key, value in payload.items():
        if key in {"component_ref"}:
            continue
        if key in {
            "position",
            "rotation",
            "layer",
            "name",
            "dimensions",
            "clearance",
            "semantic_anchor",
            "relative_to",
            "materials",
        }:
            instance[key] = value

    dimensions = instance.get("dimensions")
    if not isinstance(dimensions, dict):
        raise ValueError(f"component target has invalid dimensions: {target}")
    normalized_dimensions = {
        "width": float(dimensions["width"]),
        "depth": float(dimensions["depth"]),
        "height": float(dimensions["height"]),
    }
    instance["dimensions"] = normalized_dimensions

    position = instance.get("position")
    if not isinstance(position, list) or len(position) != 3:
        raise ValueError(f"component target has invalid position: {target}")
    normalized_position = [
        float(position[0]),
        float(position[1]),
        float(position[2]),
    ]
    instance["position"] = normalized_position

    if manifest is None and instance.get("component_ref"):
        manifest = get_component_by_id(
            str(instance["component_ref"]),
            project_path=project_path,
        )
    insertion_offset = component_manifest_insertion_offset(manifest, normalized_dimensions)
    bounds = component_instance_bounds(
        normalized_position,
        normalized_dimensions,
        insertion_offset,
    )
    instance["bounds"] = bounds
    instance["anchors"] = component_instance_anchors(
        normalized_position,
        bounds,
        normalized_dimensions,
    )
    instance.setdefault("source", {})
    instance["source"]["visual_feedback"] = {
        "kind": "structured_visual_action",
    }
    return instance


def apply_lighting_visual_action(
    design_model: dict[str, Any],
    target: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    """Apply one structured visual feedback action to a lighting instance."""
    lighting = design_model.setdefault("lighting", {})
    if target not in lighting:
        raise ValueError(f"lighting target not found: {target}")
    lighting[target].update(payload)
    lighting[target].setdefault("source", {})
    lighting[target]["source"]["visual_feedback"] = {
        "kind": "structured_visual_action",
    }
    return lighting[target]


def apply_material_visual_action(
    design_model: dict[str, Any],
    target: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    """Apply one structured material action to project metadata or a component."""
    if target in design_model.get("components", {}):
        component = design_model["components"][target]
        component.setdefault("materials", {})
        component["materials"].update(payload)
        return component["materials"]

    metadata = design_model.setdefault("metadata", {})
    metadata.setdefault("materials", {})
    metadata["materials"][target] = payload
    return metadata["materials"]


def apply_rule_visual_action(
    project_path: str,
    payload: dict[str, Any],
) -> dict[str, Any]:
    """Apply one structured visual feedback action to project design rules."""
    path, rules, errors = load_or_create_project_design_rules(project_path)
    if errors:
        raise ValueError("; ".join(errors))

    rule_kind = str(payload.get("rule_kind") or payload.get("kind") or "")
    rules["source"] = str(payload.get("source") or "visual_feedback_override")

    if rule_kind == "clearance":
        rule_set = str(payload.get("rule_set") or "")
        clearance_name = str(payload.get("clearance_name") or "")
        if not rule_set or not clearance_name or "value" not in payload:
            raise ValueError(
                "rule payload must include rule_set, clearance_name, and value."
            )
        value = float(payload["value"])
        if value < 0:
            raise ValueError("clearance value must be non-negative.")
        rules.setdefault("rule_sets", {})
        rules["rule_sets"].setdefault(
            rule_set,
            {
                "description": f"Project-local {rule_set} rules.",
                "clearances": {},
            },
        )
        rules["rule_sets"][rule_set].setdefault("clearances", {})
        rules["rule_sets"][rule_set]["clearances"][clearance_name] = value
        applied = {
            "rule_kind": rule_kind,
            "rule_set": rule_set,
            "clearance_name": clearance_name,
            "value": value,
            "units": "mm",
        }
    elif rule_kind == "fixture_dimension":
        rule_set = str(payload.get("rule_set") or "")
        fixture_name = str(payload.get("fixture_name") or "")
        dimensions = payload.get("dimensions")
        if not rule_set or not fixture_name or not isinstance(dimensions, dict):
            raise ValueError(
                "rule payload must include rule_set, fixture_name, and dimensions."
            )
        normalized_dimensions = {
            "width": float(dimensions["width"]),
            "depth": float(dimensions["depth"]),
            "height": float(dimensions["height"]),
        }
        if any(value < 0 for value in normalized_dimensions.values()):
            raise ValueError("fixture dimensions must be non-negative.")
        rules.setdefault("rule_sets", {})
        rules["rule_sets"].setdefault(
            rule_set,
            {
                "description": f"Project-local {rule_set} rules.",
                "clearances": {},
            },
        )
        rules["rule_sets"][rule_set].setdefault("fixture_dimensions", {})
        rules["rule_sets"][rule_set]["fixture_dimensions"][fixture_name] = (
            normalized_dimensions
        )
        applied = {
            "rule_kind": rule_kind,
            "rule_set": rule_set,
            "fixture_name": fixture_name,
            "dimensions": normalized_dimensions,
            "units": "mm",
        }
    elif rule_kind == "preference":
        preference_name = str(payload.get("preference_name") or "")
        if not preference_name or "value" not in payload:
            raise ValueError(
                "rule payload must include preference_name and value."
            )
        value = str(payload["value"])
        rules.setdefault("preferences", {})
        rules["preferences"][preference_name] = value
        applied = {
            "rule_kind": rule_kind,
            "preference_name": preference_name,
            "value": value,
        }
    else:
        raise ValueError(
            "rule payload must set rule_kind to clearance, fixture_dimension, "
            "or preference."
        )

    saved, save_errors = save_design_rules(path, rules)
    if not saved:
        raise ValueError("; ".join(save_errors))

    applied["design_rules_path"] = str(path)
    applied["source"] = rules["source"]
    return applied


@mcp.tool()
async def launch_sketchup_bridge(
    sketchup_version: str | None = None,
    app_path: str | None = None,
    model_path: str | None = None,
    socket_path: str = "/tmp/su_bridge.sock",
    timeout: float = 90.0,
    clear_quarantine: bool = False,
    suppress_update_check: bool = False,
) -> TextContent:
    """Open SketchUp with a model window and wait for the Ruby bridge socket."""
    try:
        result = launch_bridge(
            sketchup_version=sketchup_version,
            app_path=app_path,
            model_path=model_path,
            socket_path=socket_path,
            timeout=timeout,
            clear_app_quarantine=clear_quarantine,
            suppress_app_update_check=suppress_update_check,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"SketchUp bridge launch failed: {str(e)}")


@mcp.tool()
async def get_bridge_info() -> TextContent:
    """Get live SketchUp bridge version and supported operation metadata."""
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"bridge_info_{id(get_bridge_info)}",
                "operation_type": "get_bridge_info",
                "payload": {},
                "rollback_on_failure": False,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        result = response.get("result", {})
        return TextContent(
            type="text",
            text=json.dumps(
                result.get("bridge_info", {}),
                ensure_ascii=False,
                indent=2,
            ),
        )
    finally:
        bridge.disconnect()


@mcp.tool()
async def get_scene_info() -> TextContent:
    """Get current SketchUp scene information.

    Returns model bounding box, top-level entity counts by type, layers, and the
    materials already in the model (name, color, opacity; opacity below 1 is see-through).
    """
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"query_{id(get_scene_info)}",
                "operation_type": "get_scene_info",
                "payload": {},
                "rollback_on_failure": False,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        result = response.get("result", {})
        return _json_ok(result.get("scene_info", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def get_selection_info(limit: int = 100) -> TextContent:
    """Get current SketchUp selection information for component registration."""
    try:
        selection_info = selection_info_from_bridge(limit=limit)
        return TextContent(
            type="text",
            text=json.dumps(
                selection_info,
                ensure_ascii=False,
                indent=2,
            ),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Selection info failed: {str(e)}")


@mcp.tool()
async def get_design_rules(project_path: str) -> TextContent:
    """Read project-local design rules."""
    try:
        path = design_rules_path(project_path)
        rules, errors = load_design_rules(path)
        if errors:
            return TextContent(type="text", text=f"Design rules failed: {'; '.join(errors)}")
        return TextContent(
            type="text",
            text=json.dumps(rules, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Design rules failed: {str(e)}")


@mcp.tool()
async def get_designer_profile_status(profile_path: str | None = None) -> TextContent:
    """Read reusable designer profile status without mutating it."""
    try:
        status = designer_profile_status(profile_path=profile_path)
        return TextContent(
            type="text",
            text=json.dumps(status, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Designer profile failed: {str(e)}",
        )


@mcp.tool()
async def init_designer_profile(
    profile_path: str | None = None,
    force: bool = False,
) -> TextContent:
    """Create a reusable designer profile for future project defaults."""
    try:
        result = create_designer_profile(profile_path=profile_path, force=force)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Designer profile failed: {str(e)}",
        )


@mcp.tool()
async def set_design_clearance(
    project_path: str,
    rule_set: str,
    clearance_name: str,
    value: float,
    source: str = "project_user_override",
) -> TextContent:
    """Set one project-local clearance value in millimeters."""
    try:
        path, rules, errors = load_or_create_project_design_rules(project_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Design rules failed: {'; '.join(errors)}",
            )

        rules["source"] = source
        rules.setdefault("rule_sets", {})
        rules["rule_sets"].setdefault(
            rule_set,
            {
                "description": f"Project-local {rule_set} rules.",
                "clearances": {},
            },
        )
        rules["rule_sets"][rule_set].setdefault("clearances", {})
        rules["rule_sets"][rule_set]["clearances"][clearance_name] = value

        saved, save_errors = save_design_rules(path, rules)
        if not saved:
            return TextContent(
                type="text",
                text=f"Design rules failed: {'; '.join(save_errors)}",
            )

        response = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "design_rules_path": str(path),
            "rule_set": rule_set,
            "clearance_name": clearance_name,
            "value": value,
            "units": "mm",
            "source": source,
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Design rules failed: {str(e)}")


@mcp.tool()
async def set_designer_profile_clearance(
    rule_set: str,
    clearance_name: str,
    value: float,
    profile_path: str | None = None,
    source: str = "designer_profile",
) -> TextContent:
    """Set one reusable designer profile clearance value in millimeters."""
    try:
        path, rules, errors = load_or_create_designer_profile_rules(profile_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Designer profile failed: {'; '.join(errors)}",
            )

        rules["source"] = source
        rules.setdefault("rule_sets", {})
        rules["rule_sets"].setdefault(
            rule_set,
            {
                "description": f"Reusable designer {rule_set} rules.",
                "clearances": {},
            },
        )
        rules["rule_sets"][rule_set].setdefault("clearances", {})
        rules["rule_sets"][rule_set]["clearances"][clearance_name] = value

        saved, save_errors = save_design_rules(path, rules)
        if not saved:
            return TextContent(
                type="text",
                text=f"Designer profile failed: {'; '.join(save_errors)}",
            )

        response = {
            "profile_path": str(path),
            "rule_set": rule_set,
            "clearance_name": clearance_name,
            "value": value,
            "units": "mm",
            "source": source,
            "scope": "designer_profile",
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Designer profile failed: {str(e)}",
        )


@mcp.tool()
async def set_fixture_dimension(
    project_path: str,
    rule_set: str,
    fixture_name: str,
    width: float,
    depth: float,
    height: float,
    source: str = "project_user_override",
) -> TextContent:
    """Set one project-local fixture dimension in millimeters."""
    try:
        path, rules, errors = load_or_create_project_design_rules(project_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Design rules failed: {'; '.join(errors)}",
            )

        rules["source"] = source
        rules.setdefault("rule_sets", {})
        rules["rule_sets"].setdefault(
            rule_set,
            {
                "description": f"Project-local {rule_set} rules.",
                "clearances": {},
            },
        )
        rules["rule_sets"][rule_set].setdefault("fixture_dimensions", {})
        rules["rule_sets"][rule_set]["fixture_dimensions"][fixture_name] = {
            "width": width,
            "depth": depth,
            "height": height,
        }

        saved, save_errors = save_design_rules(path, rules)
        if not saved:
            return TextContent(
                type="text",
                text=f"Design rules failed: {'; '.join(save_errors)}",
            )

        response = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "design_rules_path": str(path),
            "rule_set": rule_set,
            "fixture_name": fixture_name,
            "dimensions": {
                "width": width,
                "depth": depth,
                "height": height,
            },
            "units": "mm",
            "source": source,
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Design rules failed: {str(e)}")


@mcp.tool()
async def set_designer_profile_fixture_dimension(
    rule_set: str,
    fixture_name: str,
    width: float,
    depth: float,
    height: float,
    profile_path: str | None = None,
    source: str = "designer_profile",
) -> TextContent:
    """Set one reusable designer profile fixture dimension in millimeters."""
    try:
        path, rules, errors = load_or_create_designer_profile_rules(profile_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Designer profile failed: {'; '.join(errors)}",
            )

        rules["source"] = source
        rules.setdefault("rule_sets", {})
        rules["rule_sets"].setdefault(
            rule_set,
            {
                "description": f"Reusable designer {rule_set} rules.",
                "clearances": {},
            },
        )
        rules["rule_sets"][rule_set].setdefault("fixture_dimensions", {})
        rules["rule_sets"][rule_set]["fixture_dimensions"][fixture_name] = {
            "width": width,
            "depth": depth,
            "height": height,
        }

        saved, save_errors = save_design_rules(path, rules)
        if not saved:
            return TextContent(
                type="text",
                text=f"Designer profile failed: {'; '.join(save_errors)}",
            )

        response = {
            "profile_path": str(path),
            "rule_set": rule_set,
            "fixture_name": fixture_name,
            "dimensions": {
                "width": width,
                "depth": depth,
                "height": height,
            },
            "units": "mm",
            "source": source,
            "scope": "designer_profile",
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Designer profile failed: {str(e)}",
        )


@mcp.tool()
async def set_design_preference(
    project_path: str,
    preference_name: str,
    value: str,
    source: str = "project_user_override",
) -> TextContent:
    """Set one project-local free-form design preference."""
    try:
        path, rules, errors = load_or_create_project_design_rules(project_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Design rules failed: {'; '.join(errors)}",
            )

        rules["source"] = source
        rules.setdefault("preferences", {})
        rules["preferences"][preference_name] = value

        saved, save_errors = save_design_rules(path, rules)
        if not saved:
            return TextContent(
                type="text",
                text=f"Design rules failed: {'; '.join(save_errors)}",
            )

        response = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "design_rules_path": str(path),
            "preference_name": preference_name,
            "value": value,
            "source": source,
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Design rules failed: {str(e)}")


@mcp.tool()
async def set_designer_profile_preference(
    preference_name: str,
    value: str,
    profile_path: str | None = None,
    source: str = "designer_profile",
) -> TextContent:
    """Set one reusable designer profile free-form design preference."""
    try:
        path, rules, errors = load_or_create_designer_profile_rules(profile_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Designer profile failed: {'; '.join(errors)}",
            )

        rules["source"] = source
        rules.setdefault("preferences", {})
        rules["preferences"][preference_name] = value

        saved, save_errors = save_design_rules(path, rules)
        if not saved:
            return TextContent(
                type="text",
                text=f"Designer profile failed: {'; '.join(save_errors)}",
            )

        response = {
            "profile_path": str(path),
            "preference_name": preference_name,
            "value": value,
            "source": source,
            "scope": "designer_profile",
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Designer profile failed: {str(e)}",
        )


@mcp.tool()
async def get_project_state(
    project_path: str,
    include_rules: bool = True,
    include_assets: bool = True,
    include_imports: bool = True,
    include_visual_feedback: bool = True,
    include_versions: bool = True,
    include_execution: bool = True,
) -> TextContent:
    """Read the project truth plus compact supporting project state."""
    try:
        response = read_project_state(
            project_path,
            include_rules=include_rules,
            include_assets=include_assets,
            include_imports=include_imports,
            include_visual_feedback=include_visual_feedback,
            include_versions=include_versions,
            include_execution=include_execution,
        )
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project state failed: {str(e)}")


@mcp.tool()
async def register_import_source(
    project_path: str,
    source_path: str,
    import_id: str | None = None,
    label: str | None = None,
    overwrite: bool = False,
) -> TextContent:
    """Register a DWG, DXF, PDF, image, or other source file for import."""
    try:
        result = register_import_source_file(
            project_path,
            source_path,
            import_id=import_id,
            label=label,
            overwrite=overwrite,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Import source failed: {str(e)}")


@mcp.tool()
async def prepare_import_source(
    project_path: str,
    source_path: str | None = None,
    source_reference: str | None = None,
    source_reference_type: str = "chat_image_attachment",
    import_id: str | None = None,
    label: str | None = None,
    overwrite: bool = False,
) -> TextContent:
    """Register and preprocess a floor-plan source without writing model truth."""
    try:
        result = prepare_import_source_file(
            project_path,
            source_path=source_path,
            source_reference=source_reference,
            source_reference_type=source_reference_type,
            import_id=import_id,
            label=label,
            overwrite=overwrite,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Prepare import failed: {str(e)}")


@mcp.tool()
async def extract_floorplan_source(
    project_path: str,
    import_id: str,
    overwrite: bool = False,
) -> TextContent:
    """Extract deterministic source metadata into raw_extraction.json."""
    try:
        result = extract_floorplan_source_file(
            project_path,
            import_id,
            overwrite=overwrite,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Extract floorplan source failed: {str(e)}")


@mcp.tool()
async def generate_source_interpretation(
    project_path: str,
    import_id: str,
    raw_extraction_path: str | None = None,
    width: float | None = None,
    depth: float | None = None,
    strategy: str = "coarse",
    overwrite: bool = False,
) -> TextContent:
    """Generate source_interpretation.json from raw extraction evidence."""
    try:
        result = generate_source_interpretation_file(
            project_path,
            import_id,
            raw_extraction_path=raw_extraction_path,
            width=width,
            depth=depth,
            strategy=strategy,
            overwrite=overwrite,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Generate source interpretation failed: {str(e)}",
        )


@mcp.tool()
async def record_import_stage_timing(
    project_path: str,
    import_id: str,
    stage_name: str,
    duration_ms: float,
    classification: str = "agent_llm",
    status: str = "success",
) -> TextContent:
    """Record externally measured import stage timing in the manifest."""
    try:
        result = record_import_stage_timing_file(
            project_path,
            import_id,
            stage_name=stage_name,
            duration_ms=duration_ms,
            classification=classification,
            status=status,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Record import stage timing failed: {str(e)}",
        )


@mcp.tool()
async def import_source_pipeline(
    project_path: str,
    source_path: str | None = None,
    source_reference: str | None = None,
    source_reference_type: str = "chat_image_attachment",
    import_id: str | None = None,
    label: str | None = None,
    width: float | None = None,
    depth: float | None = None,
    mode: str = "coarse",
    wall_height: float | None = None,
    wall_thickness: float = 120,
    overwrite: bool = False,
) -> TextContent:
    """Run prepare, extraction, interpretation, and deterministic model generation."""
    try:
        result = import_source_pipeline_file(
            project_path,
            source_path=source_path,
            source_reference=source_reference,
            source_reference_type=source_reference_type,
            import_id=import_id,
            label=label,
            width=width,
            depth=depth,
            mode=mode,
            wall_height=wall_height,
            wall_thickness=wall_thickness,
            overwrite=overwrite,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Import source pipeline failed: {str(e)}")


@mcp.tool()
async def import_floorplan_to_model(
    project_path: str,
    source_path: str | None = None,
    source_reference: str | None = None,
    source_reference_type: str = "chat_image_attachment",
    import_id: str | None = None,
    label: str | None = None,
    width: float | None = None,
    depth: float | None = None,
    source_interpretation_path: str | None = None,
    area_tolerance_ratio: float = 0.35,
    negative_space_overlap_tolerance_m2: float = 0.05,
    wall_height: float | None = None,
    wall_thickness: float = 120,
    overwrite: bool = False,
    sheet_role: str = "architectural",
) -> TextContent:
    """Import a floor plan source directly into editable design_model.json truth.

    wall_height is used only when the caller or a confirmed source provides it.
    """
    try:
        result = import_floorplan_to_model_file(
            project_path,
            source_path=source_path,
            source_reference=source_reference,
            source_reference_type=source_reference_type,
            import_id=import_id,
            label=label,
            width=width,
            depth=depth,
            source_interpretation_path=source_interpretation_path,
            area_tolerance_ratio=area_tolerance_ratio,
            negative_space_overlap_tolerance_m2=negative_space_overlap_tolerance_m2,
            wall_height=wall_height,
            wall_thickness=wall_thickness,
            overwrite=overwrite,
            sheet_role=sheet_role,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Floorplan import failed: {str(e)}")


@mcp.tool()
async def get_import_summary(
    project_path: str,
    import_id: str | None = None,
) -> TextContent:
    """Read import manifests plus design_model import session summaries."""
    try:
        result = get_import_summary_file(project_path, import_id=import_id)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Import summary failed: {str(e)}")


@mcp.tool()
async def validate_import_source_constraints(
    project_path: str,
    import_id: str,
    constraints_path: str | None = None,
    tolerance: float = 80,
    require_executed: bool = False,
    require_extracted_evidence: bool = False,
) -> TextContent:
    """Validate imported truth against project-local source-fidelity constraints."""
    try:
        result = validate_import_source_constraints_file(
            project_path,
            import_id,
            constraints_path=constraints_path,
            tolerance=tolerance,
            require_executed=require_executed,
            require_extracted_evidence=require_extracted_evidence,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Import source constraint validation failed: {str(e)}",
        )


@mcp.tool()
async def list_import_sessions(
    project_path: str,
) -> TextContent:
    """List import sessions registered under the project imports directory."""
    try:
        result = {
            "project_path": project_path,
            "imports": list_import_sessions_file(project_path),
        }
        result["count"] = len(result["imports"])
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Import session list failed: {str(e)}")


@mcp.tool()
async def rescale_imported_model(
    project_path: str,
    import_id: str,
    scale_factor: float | None = None,
    target_width: float | None = None,
    target_depth: float | None = None,
) -> TextContent:
    """Rescale imported working truth after the designer gives a better dimension."""
    try:
        result = rescale_imported_model_file(
            project_path,
            import_id,
            scale_factor=scale_factor,
            target_width=target_width,
            target_depth=target_depth,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Import rescale failed: {str(e)}")


@mcp.tool()
async def normalize_imported_wall_alignment(
    project_path: str,
    import_id: str,
    tolerance: float = 250,
    coordinate_match_tolerance: float = 1,
    min_wall_length: float = 20,
    notes: str | None = None,
) -> TextContent:
    """Snap near-boundary imported wall segments onto shared exterior lines."""
    try:
        result = normalize_imported_wall_alignment_file(
            project_path,
            import_id,
            tolerance=tolerance,
            coordinate_match_tolerance=coordinate_match_tolerance,
            min_wall_length=min_wall_length,
            notes=notes,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Import alignment normalization failed: {str(e)}",
        )


@mcp.tool()
async def repair_imported_corner_notch(
    project_path: str,
    import_id: str,
    corner: str,
    horizontal_offset: float,
    vertical_offset: float,
    target_space_id: str | None = None,
    coordinate_match_tolerance: float = 1,
    min_wall_length: float = 20,
    notes: str | None = None,
) -> TextContent:
    """Restore a missing source-backed exterior corner notch in imported truth."""
    try:
        result = repair_imported_corner_notch_file(
            project_path,
            import_id,
            corner=corner,
            horizontal_offset=horizontal_offset,
            vertical_offset=vertical_offset,
            target_space_id=target_space_id,
            coordinate_match_tolerance=coordinate_match_tolerance,
            min_wall_length=min_wall_length,
            notes=notes,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Import corner notch repair failed: {str(e)}",
        )


@mcp.tool()
async def review_imported_boundary_coverage(
    project_path: str,
    import_id: str,
    min_gap_length: float = 50,
    max_opening_gap_length: float = 1200,
    infer_source_evidence_short_gaps: bool = True,
    max_source_evidence_gap_length: float = 900,
    coordinate_match_tolerance: float = 1,
    require_structural_endpoints: bool = True,
) -> TextContent:
    """Review imported footprint edges for missing explicit wall coverage."""
    try:
        result = review_imported_boundary_coverage_file(
            project_path,
            import_id,
            min_gap_length=min_gap_length,
            max_opening_gap_length=max_opening_gap_length,
            infer_source_evidence_short_gaps=infer_source_evidence_short_gaps,
            max_source_evidence_gap_length=max_source_evidence_gap_length,
            coordinate_match_tolerance=coordinate_match_tolerance,
            require_structural_endpoints=require_structural_endpoints,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Import boundary coverage review failed: {str(e)}",
        )


@mcp.tool()
async def repair_imported_boundary_coverage(
    project_path: str,
    import_id: str,
    min_gap_length: float = 50,
    max_opening_gap_length: float = 1200,
    infer_source_evidence_short_gaps: bool = True,
    max_source_evidence_gap_length: float = 900,
    coordinate_match_tolerance: float = 1,
    require_structural_endpoints: bool = True,
    max_repairs: int = 20,
    notes: str | None = None,
) -> TextContent:
    """Add walls for high-confidence imported footprint boundary gaps."""
    try:
        result = repair_imported_boundary_coverage_file(
            project_path,
            import_id,
            min_gap_length=min_gap_length,
            max_opening_gap_length=max_opening_gap_length,
            infer_source_evidence_short_gaps=infer_source_evidence_short_gaps,
            max_source_evidence_gap_length=max_source_evidence_gap_length,
            coordinate_match_tolerance=coordinate_match_tolerance,
            require_structural_endpoints=require_structural_endpoints,
            max_repairs=max_repairs,
            notes=notes,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Import boundary coverage repair failed: {str(e)}",
        )


@mcp.tool()
async def review_imported_wall_space_consistency(
    project_path: str,
    import_id: str,
    min_segment_length: float = 250,
    coordinate_match_tolerance: float = 1,
) -> TextContent:
    """Review imported walls for segments outside imported space footprints."""
    try:
        result = review_imported_wall_space_consistency_file(
            project_path,
            import_id,
            min_segment_length=min_segment_length,
            coordinate_match_tolerance=coordinate_match_tolerance,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Import wall-space consistency review failed: {str(e)}",
        )


@mcp.tool()
async def repair_imported_shell_overreach(
    project_path: str,
    import_id: str,
    min_segment_length: float = 250,
    coordinate_match_tolerance: float = 1,
    min_wall_length: float = 20,
    fill_resulting_boundary_gaps: bool = True,
    max_repairs: int = 20,
    notes: str | None = None,
) -> TextContent:
    """Trim imported walls that enclose area outside imported space footprints."""
    try:
        result = repair_imported_shell_overreach_file(
            project_path,
            import_id,
            min_segment_length=min_segment_length,
            coordinate_match_tolerance=coordinate_match_tolerance,
            min_wall_length=min_wall_length,
            fill_resulting_boundary_gaps=fill_resulting_boundary_gaps,
            max_repairs=max_repairs,
            notes=notes,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Import shell overreach repair failed: {str(e)}",
        )


@mcp.tool()
async def review_model_against_import_source(
    project_path: str,
    import_id: str,
    target_id: str | None = None,
) -> TextContent:
    """Review imported model entities against retained source evidence."""
    try:
        result = review_model_against_import_source_file(
            project_path,
            import_id,
            target_id=target_id,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2, default=str),
        )
    except Exception as e:
        return _json_error(f"Import source review failed: {e}")


@mcp.tool()
async def review_import_stages(
    project_path: str,
    import_id: str,
) -> TextContent:
    """Review staged import progress and recommended correction tools."""
    try:
        result = review_import_stages_file(project_path, import_id)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2, default=str),
        )
    except Exception as e:
        return _json_error(f"Import stage review failed: {e}")


@mcp.tool()
async def record_import_correction(
    project_path: str,
    import_id: str,
    stage: str,
    correction_type: str,
    summary: str,
    details: dict[str, Any] | None = None,
    target_id: str | None = None,
    provenance_origin: str = "designer_correction",
    confidence: float | None = None,
    correction_id: str | None = None,
    update_dynamic_skill: bool = True,
) -> TextContent:
    """Record structured import correction evidence without mutating truth."""
    try:
        result = record_import_correction_file(
            project_path,
            import_id,
            stage=stage,
            correction_type=correction_type,
            summary=summary,
            details=details,
            target_id=target_id,
            provenance_origin=provenance_origin,
            confidence=confidence,
            correction_id=correction_id,
            update_dynamic_skill=update_dynamic_skill,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Import correction recording failed: {str(e)}",
        )


@mcp.tool()
async def merge_sheet_into_design_model(
    project_path: str,
    source_interpretation_path: str,
    import_id: str,
    sheet_role: str = "furniture",
) -> TextContent:
    """Merge furniture, ceiling, or MEP candidates from one sheet into design_model.json."""
    try:
        result = merge_sheet_into_design_model_file(
            project_path,
            source_interpretation_path=source_interpretation_path,
            import_id=import_id,
            sheet_role=sheet_role,
        )
        return TextContent(type="text", text=json.dumps(result, ensure_ascii=False, indent=2))
    except Exception as e:
        return TextContent(type="text", text=f"Sheet merge failed: {str(e)}")


@mcp.tool()
async def apply_design_model_correction(
    project_path: str,
    target_kind: str,
    target_id: str,
    patch: dict[str, Any],
    summary: str,
) -> TextContent:
    """Apply a structured user edit to design_model.json and refresh the preview."""
    try:
        result = apply_design_model_correction_file(
            project_path,
            target_kind=target_kind,
            target_id=target_id,
            patch=patch,
            summary=summary,
        )
        return TextContent(type="text", text=json.dumps(result, ensure_ascii=False, indent=2))
    except Exception as e:
        return TextContent(type="text", text=f"Design model correction failed: {str(e)}")


@mcp.tool()
async def repair_imported_region(
    project_path: str,
    import_id: str,
    target_width: float | None = None,
    target_depth: float | None = None,
    wall_thickness: float | None = None,
    notes: str | None = None,
) -> TextContent:
    """Patch imported working truth using retained source evidence and user notes."""
    try:
        result = repair_imported_region_file(
            project_path,
            import_id,
            target_width=target_width,
            target_depth=target_depth,
            wall_thickness=wall_thickness,
            notes=notes,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Import repair failed: {str(e)}")


@mcp.tool()
async def init_design_project(
    project_path: str,
    project_name: str | None = None,
    overwrite: bool = False,
) -> TextContent:
    """Initialize a designer project directory with empty design_model.json."""
    try:
        root = Path(project_path).expanduser().resolve()
        if (root / "design_model.json").exists() and not overwrite:
            ensured = ensure_design_project(str(root), project_name=project_name)
            return TextContent(type="text", text=json.dumps(ensured, ensure_ascii=False))
        result = init_project(
            root,
            project_name=project_name or root.name,
            template="empty",
            overwrite=overwrite,
        )
        return TextContent(type="text", text=json.dumps(result, ensure_ascii=False, default=str))
    except Exception as e:
        return _json_error(e)


@mcp.tool()
async def build_and_execute_rectangular_space(
    project_path: str,
    width: float,
    depth: float,
    height: float,
    origin_x: float = 0,
    origin_y: float = 0,
    origin_z: float = 0,
    space_id: str = "living_room",
    space_type: str = "living_room",
    wall_thickness: float = 120,
    clean_before_execute: bool = True,
) -> TextContent:
    """Preferred room path: ensure design_model → write space → execute room shell only.

    Use this for living/bedroom shells when a project directory is available.
    Does not hydrate source_interpretation / leftover CAD walls into SketchUp.
    space_type must match design_model enum (e.g. living_room, not living).
    """
    try:
        result = run_rectangular_space_pipeline(
            project_path,
            space_id=space_id,
            width=width,
            depth=depth,
            height=height,
            origin_x=origin_x,
            origin_y=origin_y,
            origin_z=origin_z,
            space_type=space_type,
            wall_thickness=wall_thickness,
            clean_before_execute=clean_before_execute,
        )
        status = (result.get("execution") or {}).get("status")
        if status and status != "success":
            return TextContent(
                type="text",
                text=f"Error: design_model execute failed: {json.dumps(result, ensure_ascii=False, default=str)}",
            )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, default=str),
        )
    except Exception as e:
        return _json_error(e)


@mcp.tool()
async def set_project_space(
    project_path: str,
    space_id: str,
    width: float,
    depth: float,
    height: float,
    space_type: str = "other",
    origin_x: float = 0,
    origin_y: float = 0,
    origin_z: float = 0,
) -> TextContent:
    """Create or update a rectangular project space in design_model.json."""
    try:
        if not space_id.replace("_", "").isalnum():
            return TextContent(
                type="text",
                text="Project space failed: space_id must contain only letters, numbers, and underscores.",
            )

        design_model_path = find_design_model_path(project_path)
        design_model, model_errors = load_design_model(str(design_model_path))
        if model_errors or design_model is None:
            return TextContent(
                type="text",
                text=f"Project space failed: {'; '.join(model_errors)}",
            )

        spaces = design_model.setdefault("spaces", {})
        previous_space = spaces.get(space_id, {})
        previous_execution = (
            previous_space.get("execution")
            if isinstance(previous_space, dict)
            else None
        )
        space = project_space_payload(
            space_type=space_type,
            origin_x=origin_x,
            origin_y=origin_y,
            origin_z=origin_z,
            width=width,
            depth=depth,
            height=height,
        )
        if isinstance(previous_space, dict):
            preserved = {
                key: value
                for key, value in previous_space.items()
                if key not in {"type", "bounds", "center", "execution"}
            }
            space = {**preserved, **space}
        spaces[space_id] = space
        design_model["updated_at"] = utc_now()
        mark_execution_sync_dirty(
            design_model,
            reason="space_bounds_changed",
            source="set_project_space",
            details={
                "space_id": space_id,
                "space_type": space_type,
                "width": float(width),
                "depth": float(depth),
                "height": float(height),
            },
        )

        saved, save_errors = save_design_model(str(design_model_path), design_model)
        if not saved:
            return TextContent(
                type="text",
                text=f"Project space failed: {'; '.join(save_errors)}",
            )

        response = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "design_model_path": str(design_model_path),
            "space_id": space_id,
            "space": space,
            "previous_execution_cleared": previous_execution is not None,
            "execution_sync": design_model["metadata"]["execution_sync"],
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project space failed: {str(e)}")


@mcp.tool()
async def place_parsed_furniture(project_path: str) -> TextContent:
    """Place furniture already stored by a previous floorplan parse.

    Uses the saved name, size, and position. Does not re-parse the drawing
    and does not rebuild walls. Parsed pieces without a library model are
    placed as named boxes of the parsed size.
    """
    try:
        result = place_parsed_furniture_impl(project_path)
        return TextContent(type="text", text=json.dumps(result, ensure_ascii=False, indent=2))
    except Exception as e:
        return TextContent(type="text", text=f"Place parsed furniture failed: {str(e)}")


@mcp.tool()
async def organize_project_entities(
    project_path: str,
    scheme: str = "by_category",
    max_depth: int = 3,
    include_structure: bool = True,
    force: bool = False,
    dry_run: bool = False,
    use_scene_fallback: bool = True,
) -> TextContent:
    """Group model entities into Outliner folders by type (max 3 levels).

    Default hierarchy (by_category):
      L1 大类（01_结构 / 02_门窗 / 03_家具 / …）
      L2 仅门窗分门/窗。过梁、窗台按名称末段归结构。家具不再按 cabinet/furniture 拆组。
      L3 仅真实门窗零件装配。

    Other schemes: by_layer, by_space. Run after execute_project_model.
    Each level is a SketchUp Group so later ops can target a folder.
    """
    try:
        if scheme not in {"by_category", "by_layer", "by_space"}:
            return TextContent(
                type="text",
                text="Error: scheme must be by_category, by_layer, or by_space",
            )
        depth = max(1, min(int(max_depth), 3))
        result = organize_project_entities_impl(
            project_path,
            scheme=scheme,  # type: ignore[arg-type]
            max_depth=depth,
            include_structure=include_structure,
            force=force,
            dry_run=dry_run,
            # Group the live scene by type and name. Floors and ceilings are not
            # design_model records, so a false fallback would leave them ungrouped.
            use_scene_fallback=True,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Organize entities failed: {str(e)}")


@mcp.tool()
async def list_project_components(
    project_path: str,
    include_lighting: bool = True,
) -> TextContent:
    """List component-like instances currently referenced by a project."""
    try:
        path = find_design_model_path(project_path)
        design_model, errors = load_design_model(str(path))
        if errors or design_model is None:
            return TextContent(
                type="text",
                text=f"Project components failed: {'; '.join(errors)}",
            )

        components = [
            {**component, "id": component_id, "kind": "component"}
            for component_id, component in design_model.get("components", {}).items()
        ]
        if include_lighting:
            components.extend(
                {**lighting, "id": lighting_id, "kind": "lighting"}
                for lighting_id, lighting in design_model.get("lighting", {}).items()
            )

        response = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "design_model_path": str(path),
            "count": len(components),
            "components": components,
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project components failed: {str(e)}")


@mcp.tool()
async def validate_design_project(project_path: str) -> TextContent:
    """Validate core project files using the same checks as the CLI."""
    try:
        result = run_project_validation(project_path)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project validation failed: {str(e)}")


@mcp.tool()
async def validate_project_layout(project_path: str) -> TextContent:
    """Validate component containment, overlaps, and simple clearances."""
    try:
        result = validate_layout_file(project_path)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Layout validation failed: {str(e)}")


@mcp.tool()
async def refresh_project_asset_lock(project_path: str) -> TextContent:
    """Regenerate assets.lock.json from current project truth and components."""
    try:
        result = refresh_project_asset_lock_file(project_path)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project asset lock failed: {str(e)}")


@mcp.tool()
async def create_wall(
    start_x: float,
    start_y: float,
    start_z: float,
    end_x: float,
    end_y: float,
    end_z: float,
    height: float,
    thickness: float,
    alignment: str = "center",
    name: str | None = None,
    wall_id: str | None = None,
) -> TextContent:
    """Create a wall in SketchUp.

    Args:
        start_x, start_y, start_z: Start point coordinates in mm
        end_x, end_y, end_z: End point coordinates in mm
        height: Wall height in mm
        thickness: Wall thickness in mm
        alignment: Wall alignment - "center", "inner", or "outer"
        name: Optional Outliner group name

    Returns:
        JSON string with entity_id and spatial_delta of created wall.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()
        payload: dict[str, Any] = {
            "start": [start_x, start_y, start_z],
            "end": [end_x, end_y, end_z],
            "height": height,
            "thickness": thickness,
            "alignment": alignment,
        }
        if name and name.strip():
            payload["name"] = name.strip()
        if wall_id and wall_id.strip():
            payload["wall_id"] = wall_id.strip()
        elif name and name.strip():
            payload["wall_id"] = name.strip()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"wall_{id(create_wall)}",
                "operation_type": "create_wall",
                "payload": payload,
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def create_rectangular_room(
    origin_x: float,
    origin_y: float,
    origin_z: float,
    width: float,
    depth: float,
    height: float,
    thickness: float = 120.0,
    name: str = "Room",
    alignment: str = "inner",
    include_door: bool = False,
    include_window: bool = False,
    door_width: float = 900.0,
    door_height: float | None = None,
    window_width: float = 1200.0,
    window_height: float | None = None,
    window_sill: float | None = None,
) -> TextContent:
    """Create a rectangular room shell (4 walls) in one batch when possible.

    Prefer this over four separate create_wall calls for empty rooms.
    Coordinates are mm, Z-up. origin is the south-west outer corner on the floor.
    Walls use inner alignment with butt-joined corners (not centerline gaps).
    Set include_door / include_window to cut a south door and/or north window.
    """
    try:
        result = execute_rectangular_room(
            origin_x=origin_x,
            origin_y=origin_y,
            origin_z=origin_z,
            width=width,
            depth=depth,
            height=height,
            thickness=thickness,
            name=name,
            alignment=alignment,
            include_door=include_door,
            include_window=include_window,
            door_width=door_width,
            door_height=door_height,
            window_width=window_width,
            window_height=window_height,
            window_sill=window_sill,
        )
        if result.get("status") != "success":
            return TextContent(
                type="text",
                text=f"Error: rectangular room failed: {json.dumps(result, ensure_ascii=False)}",
            )
        return TextContent(type="text", text=json.dumps(result, ensure_ascii=False))
    except Exception as e:
        return _json_error(e)


@mcp.tool()
async def execute_bridge_operation_batch(
    operations_json: str,
    stop_on_error: bool = True,
) -> TextContent:
    """Execute a JSON array of SuBridge operations in one batch when supported.

    operations_json example:
    [{"operation_type":"create_wall","payload":{"start":[0,0,0],"end":[4000,0,0],"height":2400,"thickness":120}}]
    """
    try:
        operations = json.loads(operations_json)
        if not isinstance(operations, list) or not operations:
            return TextContent(type="text", text="Error: operations_json must be a non-empty JSON array")
        normalized: list[dict[str, Any]] = []
        for index, item in enumerate(operations):
            if not isinstance(item, dict) or not item.get("operation_type"):
                return TextContent(type="text", text=f"Error: operations[{index}] missing operation_type")
            normalized.append(
                {
                    "operation_id": item.get("operation_id") or f"batch_{index}",
                    "operation_type": item["operation_type"],
                    "payload": item.get("payload") or {},
                    "rollback_on_failure": item.get("rollback_on_failure", True),
                }
            )
        result = execute_bridge_operations(normalized, stop_on_error=stop_on_error)
        if result.get("status") != "success":
            return TextContent(
                type="text",
                text=f"Error: batch failed: {json.dumps(result, ensure_ascii=False)}",
            )
        return TextContent(type="text", text=json.dumps(result, ensure_ascii=False))
    except Exception as e:
        return _json_error(e)


@mcp.tool()
async def create_line(
    points: list[list[float]],
    closed: bool = True,
    layer: str | None = None,
    name: str | None = None,
    toolman_floor_id: str | None = None,
    toolman_ceiling_id: str | None = None,
    toolman_space_id: str | None = None,
    toolman_source_id: str | None = None,
) -> TextContent:
    """Draw a line loop. A closed loop becomes a face that push_pull can extrude."""
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"line_{id(create_line)}",
                "operation_type": "create_line",
                "payload": {
                    "points": points,
                    "closed": closed,
                    "layer": layer,
                    "name": name,
                    "toolman_floor_id": toolman_floor_id,
                    "toolman_ceiling_id": toolman_ceiling_id,
                    "toolman_space_id": toolman_space_id,
                    "toolman_source_id": toolman_source_id,
                },
                "rollback_on_failure": True,
            },
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return TextContent(type="text", text=json.dumps(response.get("result", {}), ensure_ascii=False))
    finally:
        bridge.disconnect()


@mcp.tool()
async def push_pull(entity_ids: list[str], distance: float) -> TextContent:
    """Extrude a face, or the face inside a group, by distance millimeters."""
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"push_pull_{id(push_pull)}",
                "operation_type": "push_pull",
                "payload": {"entity_ids": entity_ids, "distance": distance},
                "rollback_on_failure": True,
            },
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return TextContent(type="text", text=json.dumps(response.get("result", {}), ensure_ascii=False))
    finally:
        bridge.disconnect()


@mcp.tool()
async def create_face(vertices: list[list[float]], layer: str | None = None) -> TextContent:
    """Create a face from vertices."""
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"face_{id(create_face)}",
                "operation_type": "create_face",
                "payload": {"vertices": vertices, "layer": layer},
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


def _box_payload(spec: dict[str, Any]) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "corner": [float(spec["corner_x"]), float(spec["corner_y"]), float(spec["corner_z"])],
        "width": float(spec["width"]),
        "depth": float(spec["depth"]),
        "height": float(spec["height"]),
    }
    for key in ("name", "layer", "material_id"):
        if spec.get(key):
            payload[key] = spec[key]
    if spec.get("parent_id"):
        from mcp_server.tools.entity_ops import resolve_container_id

        payload["parent_id"] = resolve_container_id(str(spec["parent_id"]))
    return payload


def _send_box(payload: dict[str, Any]) -> dict[str, Any]:
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"box_{id(payload)}",
                "operation_type": "create_box",
                "payload": payload,
                "rollback_on_failure": True,
            }
        )
        return bridge.send(request.to_dict())
    finally:
        bridge.disconnect()


@mcp.tool()
async def create_box(
    corner_x: float,
    corner_y: float,
    corner_z: float,
    width: float,
    depth: float,
    height: float,
    name: str | None = None,
    layer: str | None = None,
    parent_id: str | None = None,
    material_id: str | None = None,
    boxes: list[dict[str, Any]] | None = None,
) -> TextContent:
    """Create a box (as its own group) from a corner and sizes, all in world mm.

    Simple custom parts (a handle, a shelf, a skirting board, a placeholder) can be built
    from boxes when the component library has nothing suitable.

    Args:
        corner_x, corner_y, corner_z: the box's minimum corner in world coordinates (mm)
        width, depth, height: sizes along x, y, z (mm)
        name: name of the new group
        layer: tag/layer name
        parent_id: put the box inside this group or component (e.g. the door it belongs to);
            the box keeps its world position
        material_id: name of a material already in the model; use apply_material for a new one
        boxes: more boxes built in the same call, each an object with the same keys as above
            (e.g. a door leaf, its frame and its handle in one call)
    """
    first = {
        "corner_x": corner_x, "corner_y": corner_y, "corner_z": corner_z,
        "width": width, "depth": depth, "height": height,
        "name": name, "layer": layer, "parent_id": parent_id, "material_id": material_id,
    }
    if not boxes:
        response = _send_box(_box_payload(first))
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    results: list[dict[str, Any]] = []
    for index, spec in enumerate([first, *boxes]):
        label = spec.get("name") or f"#{index}"
        try:
            response = _send_box(_box_payload(spec))
        except (KeyError, TypeError, ValueError) as exc:
            results.append({"box": label, "status": "error", "message": f"参数不全或无效: {exc}"})
            continue
        if "error" in response:
            results.append({"box": label, "status": "error", "message": response["error"]["message"]})
        else:
            results.append({"box": label, "status": "ok", **response.get("result", {})})
    failed = sum(1 for item in results if item["status"] == "error")
    return _json_ok(
        {"created": len(results) - failed, "failed": failed, "boxes": results},
        status="ok" if failed == 0 else ("partial" if failed < len(results) else "error"),
    )


@mcp.tool()
async def place_component(
    component_name: str,
    position_x: float = 0,
    position_y: float = 0,
    position_z: float = 0,
    rotation: float = 0,
    scale: float = 1,
    project_path: str | None = None,
    parent_id: str | None = None,
) -> TextContent:
    """Place a component from the component library (search_components finds them).

    Args:
        component_name: id or name of the component, as search_components returns it
        position_x, position_y, position_z: insertion point in world mm
        rotation: Rotation angle in degrees
        scale: Scale factor (1.0 = default size)
        project_path: Optional project root so a registered local .skp can be used
        parent_id: put the placed component inside this group or component; it keeps
            its world position
    """
    bridge = SocketBridge()
    try:
        bridge.connect()

        # Project library wins over the packaged seed library.
        component = placement_tools.find_component_by_name(component_name, project_path)
        if not component:
            return _json_error(f'Component not found: {component_name}')

        raw_skp = placement_tools.component_skp_path(component)
        skp_path = placement_tools.resolve_skp_path(raw_skp)
        if project_path and skp_path and not Path(skp_path).expanduser().is_absolute():
            skp_path = str((Path(project_path).expanduser().resolve() / skp_path).resolve())
        dimensions = placement_tools.component_dimensions_payload(component)
        payload = {
            "skp_path": skp_path,
            "position": [position_x, position_y, position_z],
            "rotation": rotation,
            "scale": scale,
            "component_id": component["id"],
            "name": component.get("name") or component_name,
            "procedural_fallback": placement_tools.component_fallback_name(component),
        }
        if parent_id:
            from mcp_server.tools.entity_ops import resolve_container_id

            payload["parent_id"] = resolve_container_id(parent_id)
        if dimensions:
            payload["dimensions"] = dimensions

        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"place_{id(place_component)}",
                "operation_type": "place_component",
                "payload": payload,
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def apply_material(
    entity_ids: list[str],
    color: str | None = None,
    material_id: str | None = None,
    texture_scale_x: int | None = None,
    texture_scale_y: int | None = None,
    all_instances: bool = False,
    opacity: float | None = None,
    nested: str = "keep",
) -> TextContent:
    """Apply a material to entities (nested faces included).

    material_id names the material. A material of that name already in the model
    (get_scene_info lists them) is reused unchanged; otherwise a new one is created
    from color and opacity, so a new material needs color.

    Painting a group/component works like SketchUp's paint bucket (nested="keep"):
    the group takes the material, and only parts without a material of their own show
    it; parts with their own material (e.g. a window frame) stay, and the result lists
    them in nested_kept_materials. nested="replace" repaints every nested part (listed
    in nested_replaced_materials); a definition shared with copies is then made unique
    first unless all_instances=true. To change one part only (e.g. the glass of a
    window), find it with query_entities(parent_id=...) and pass its id. A face is
    painted on both sides; faces_in_shared_definition says how many copies share it.
    The result also reports applied_ids, not_found, made_unique and the material used
    (material_name, material_reused, material_color, material_opacity).

    Args:
        entity_ids: ids of the entities to paint
        color: "#RRGGBB" color for a new material
        material_id: material name, e.g. the user's word for it
        texture_scale_x: Texture scale X in mm
        texture_scale_y: Texture scale Y in mm
        all_instances: Change every copy that shares the definition. Default false
        opacity: 0-1 for a new material; below 1 is see-through (1 = opaque)
        nested: "keep" (default) or "replace", see above
    """
    bridge = SocketBridge()
    try:
        bridge.connect()

        texture_scale = None
        if texture_scale_x and texture_scale_y:
            texture_scale = [texture_scale_x, texture_scale_y]

        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"material_{id(apply_material)}",
                "operation_type": "apply_material",
                "payload": {
                    "entity_ids": entity_ids,
                    "color": color,
                    "material_id": material_id,
                    "texture_scale": texture_scale,
                    "all_instances": all_instances,
                    "opacity": opacity,
                    "nested": nested,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def apply_style(
    style_name: str,
    entity_ids: list[str] | None = None,
) -> TextContent:
    """Apply a complete style preset to the model or specific entities.

    Args:
        style_name: Style preset name.
                    Options: "japandi_cream", "modern_industrial", "scandinavian",
                             "mediterranean", "bohemian", "contemporary_minimalist"
        entity_ids: Optional list of entity IDs to apply style to.
                    If None, applies to all faces in the model.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()

        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"style_{id(apply_style)}",
                "operation_type": "apply_style",
                "payload": {
                    "style_name": style_name,
                    "entity_ids": entity_ids,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def place_lighting(
    lighting_type: str,
    position_x: float,
    position_y: float,
    ceiling_height: float,
    position_z: float = 0,
    mount_height: float = 2000,
    rotation: float = 0,
) -> TextContent:
    """Place a lighting fixture.

    Args:
        lighting_type: Type - "spotlight", "chandelier", "floor_lamp"
        position_x, position_y, position_z: Position in mm
        ceiling_height: Ceiling height for spotlight placement
        mount_height: Mount height for chandelier
        rotation: Rotation angle in degrees
    """
    bridge = SocketBridge()
    try:
        bridge.connect()

        library_component = placement_tools.find_component_by_name(lighting_type, exact_only=True)
        dimensions = placement_tools.lighting_fallback_dimensions(
            lighting_type,
            placement_tools.component_dimensions_payload(library_component) if library_component else None,
        )
        anchor = "ceiling" if lighting_type in placement_tools.CEILING_LIGHTING_TYPES else "floor"
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"light_{id(place_lighting)}",
                "operation_type": "place_lighting",
                "payload": {
                    "lighting_type": lighting_type,
                    "name": (library_component or {}).get("name") or lighting_type,
                    "layer": "Lighting",
                    "position": [position_x, position_y, position_z],
                    "ceiling_height": ceiling_height,
                    "mount_height": mount_height,
                    "rotation": rotation,
                    "procedural_fallback": "box_light",
                    "dimensions": dimensions,
                    "anchor": anchor,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def set_camera_view(
    view_preset: str | None = None,
    eye_x: float | None = None,
    eye_y: float | None = None,
    eye_z: float | None = None,
    target_x: float | None = None,
    target_y: float | None = None,
    target_z: float | None = None,
    up_x: float | None = None,
    up_y: float | None = None,
    up_z: float | None = None,
    coordinate_units: str = "mm",
) -> TextContent:
    """Set the camera view position.

    Args:
        view_preset: Preset name - "top", "panoramic", "living_room_birdseye",
                     "master_bedroom", "dining_area", "front_entrance"
        eye_x/y/z: Custom camera eye position in coordinate_units
        target_x/y/z: Custom camera target position in coordinate_units
        up_x/y/z: Optional camera up vector
        coordinate_units: "mm" by default. Use "sketchup_internal" or "inches"
                          only when sending raw SketchUp internal coordinates.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()

        payload = {"view_preset": view_preset}

        if view_preset is None and eye_x is not None:
            if coordinate_units not in {"mm", "sketchup_internal", "inches"}:
                return TextContent(
                    type="text",
                    text=(
                        "Error: coordinate_units must be 'mm', "
                        "'sketchup_internal', or 'inches'."
                    ),
                )
            scale = 1 / 25.4 if coordinate_units == "mm" else 1
            payload["eye"] = [
                eye_x * scale,
                (eye_y or 0) * scale,
                (eye_z or 0) * scale,
            ]
            payload["target"] = [
                (target_x or 0) * scale,
                (target_y or 0) * scale,
                (target_z or 0) * scale,
            ]
            if up_x is not None or up_y is not None or up_z is not None:
                payload["up"] = [up_x or 0, up_y or 0, up_z or 0]

        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"camera_{id(set_camera_view)}",
                "operation_type": "set_camera_view",
                "payload": payload,
                "rollback_on_failure": False,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}).get("view_info", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def capture_design(
    output_path: str,
    view_preset: str | None = None,
    width: int = 1920,
    height: int = 1080,
    return_base64: bool = False,
) -> TextContent:
    """Capture the current design view to an image file.

    Args:
        output_path: Full path to output image file
        view_preset: Optional view preset to set before capture
        width: Image width in pixels
        height: Image height in pixels
        return_base64: If True, return base64 encoded image for Claude vision

    Returns:
        Capture info including base64 image if requested.
    """
    parent = os.path.dirname(os.path.abspath(output_path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    bridge = SocketBridge()
    try:
        bridge.connect()

        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"capture_{id(capture_design)}",
                "operation_type": "capture_design",
                "payload": {
                    "output_path": output_path,
                    "view_preset": view_preset,
                    "width": width,
                    "height": height,
                    "return_base64": return_base64,
                },
                "rollback_on_failure": False,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])

        result = response.get("result", {})
        capture_info = result.get("capture_info", {})

        # If base64 requested, read the file and encode
        if return_base64:
            import base64
            try:
                with open(output_path, "rb") as f:
                    img_data = base64.b64encode(f.read()).decode("utf-8")
                capture_info["image_base64"] = img_data
            except Exception as e:
                capture_info["image_base64_error"] = str(e)

        capture_info.setdefault("output_path", output_path)
        return _json_ok(capture_info)
    finally:
        bridge.disconnect()


@mcp.tool()
async def capture_project_snapshot(
    project_path: str,
    view_preset: str | None = "top",
    label: str | None = None,
    width: int = 1920,
    height: int = 1080,
    return_base64: bool = False,
    prompt: str | None = None,
) -> TextContent:
    """Capture a project snapshot and record provenance.

    Args:
        project_path: Designer project directory containing design_model.json.
        view_preset: Optional SketchUp camera preset.
        label: Optional filename-safe label. Defaults to view preset.
        width: Image width in pixels.
        height: Image height in pixels.
        return_base64: If True, return base64 encoded image for vision review.
        prompt: Optional user prompt that requested this visual artifact.

    Returns:
        JSON string with capture info and the snapshot manifest entry.
    """
    output_path = snapshot_output_path(
        project_path=project_path,
        view_preset=view_preset,
        label=label,
    )
    output_path.parent.mkdir(parents=True, exist_ok=True)

    bridge = SocketBridge()
    try:
        bridge.connect()

        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"snapshot_{id(capture_project_snapshot)}",
                "operation_type": "capture_design",
                "payload": {
                    "output_path": str(output_path),
                    "view_preset": view_preset,
                    "width": width,
                    "height": height,
                    "return_base64": return_base64,
                },
                "rollback_on_failure": False,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])

        result = response.get("result", {})
        capture_info = result.get("capture_info", {})

        if return_base64:
            import base64
            try:
                with open(output_path, "rb") as f:
                    img_data = base64.b64encode(f.read()).decode("utf-8")
                capture_info["image_base64"] = img_data
            except Exception as e:
                capture_info["image_base64_error"] = str(e)

        entry = snapshot_entry(
            project_path=project_path,
            output_path=output_path,
            view_preset=view_preset,
            width=width,
            height=height,
            prompt=prompt,
        )
        append_snapshot_entry(project_path, entry)

        response_payload = {
            "capture_info": capture_info,
            "snapshot": entry,
            "manifest_path": str(snapshot_manifest_path(project_path)),
        }
        return TextContent(
            type="text",
            text=json.dumps(response_payload, ensure_ascii=False),
        )
    finally:
        bridge.disconnect()


@mcp.tool()
async def compare_floorplan_to_screenshot(
    drawing_path: str,
    screenshot_path: str,
) -> TextContent:
    """Lightweight L5 check: floorplan drawing vs SketchUp screenshot.

    Uses edge density / aspect / grid overlap only — not a heavy CV model.
    Failures should soft-fail the task; still recommend human review.
    """
    try:
        report = compare_floorplan_files(drawing_path, screenshot_path)
        report["advisory_only"] = True
        report["note"] = "边缘密度比对仅供参考；落模是否正确以场景对账和看图为准。"
        return TextContent(
            type="text",
            text=json.dumps(report, ensure_ascii=False),
        )
    except Exception as error:
        return TextContent(
            type="text",
            text=json.dumps(
                {
                    "status": "visual_compare_failed",
                    "passed": False,
                    "error": str(error),
                },
                ensure_ascii=False,
            ),
        )


@mcp.tool()
async def prepare_render_brief(
    project_path: str,
    render_goal: str,
    style_intent: str | None = None,
    source_snapshot_id: str | None = None,
    source_snapshot_file: str | None = None,
    renderer_tool: str = "image_renderer",
    renderer_model: str | None = None,
    width: int = 1024,
    height: int = 1024,
) -> TextContent:
    """Prepare a renderer prompt from project truth and snapshot provenance."""
    try:
        brief = build_render_brief(
            project_path=project_path,
            render_goal=render_goal,
            style_intent=style_intent,
            source_snapshot_id=source_snapshot_id,
            source_snapshot_file=source_snapshot_file,
            renderer_tool=renderer_tool,
            renderer_model=renderer_model,
            width=width,
            height=height,
        )
        return TextContent(
            type="text",
            text=json.dumps(brief, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Render brief failed: {str(e)}")


@mcp.tool()
async def record_render_artifact(
    project_path: str,
    artifact_path: str,
    prompt: str,
    renderer_tool: str,
    renderer_model: str | None = None,
    source_snapshot_id: str | None = None,
    source_snapshot_file: str | None = None,
    width: int | None = None,
    height: int | None = None,
    label: str | None = None,
) -> TextContent:
    """Record an advisory generated or rendered visual artifact."""
    try:
        entry = render_artifact_entry(
            project_path=project_path,
            artifact_path=artifact_path,
            prompt=prompt,
            renderer_tool=renderer_tool,
            renderer_model=renderer_model,
            source_snapshot_id=source_snapshot_id,
            source_snapshot_file=source_snapshot_file,
            width=width,
            height=height,
            label=label,
        )
        append_render_artifact_entry(project_path, entry)
        response_payload = {
            "render_artifact": entry,
            "manifest_path": str(snapshot_manifest_path(project_path)),
            "advisory": True,
        }
        return TextContent(
            type="text",
            text=json.dumps(response_payload, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Render artifact failed: {str(e)}")


@mcp.tool()
async def record_visual_feedback(
    project_path: str,
    summary: str,
    actions: list[dict[str, Any]],
    source_snapshot_id: str | None = None,
    source_snapshot_file: str | None = None,
    prompt: str | None = None,
    reviewer: str = "agent",
    renderer_tool: str | None = None,
    renderer_model: str | None = None,
) -> TextContent:
    """Record advisory visual feedback as structured proposed actions.

    This tool does not mutate design_model.json. It stores the interpretation
    step that must happen between visual review and structured model changes.
    """
    try:
        entry = visual_feedback_entry(
            summary=summary,
            actions=actions,
            source_snapshot_id=source_snapshot_id,
            source_snapshot_file=source_snapshot_file,
            prompt=prompt,
            reviewer=reviewer,
            renderer_tool=renderer_tool,
            renderer_model=renderer_model,
        )
        append_visual_feedback_entry(project_path, entry)
        response_payload = {
            "visual_feedback": entry,
            "manifest_path": str(snapshot_manifest_path(project_path)),
            "advisory": True,
        }
        return TextContent(
            type="text",
            text=json.dumps(response_payload, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Visual feedback failed: {str(e)}")


@mcp.tool()
async def list_visual_feedback(project_path: str) -> TextContent:
    """List advisory visual feedback reviews for a project."""
    try:
        manifest_path = snapshot_manifest_path(project_path)
        manifest, errors = load_snapshot_manifest(manifest_path)
        if errors or manifest is None:
            return TextContent(
                type="text",
                text=f"Visual feedback failed: {'; '.join(errors)}",
            )
        response_payload = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "manifest_path": str(manifest_path),
            "reviews": manifest.get("reviews", []),
        }
        return TextContent(
            type="text",
            text=json.dumps(response_payload, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Visual feedback failed: {str(e)}")


@mcp.tool()
async def update_visual_feedback_action_status(
    project_path: str,
    review_id: str,
    action_index: int,
    status: str,
) -> TextContent:
    """Update one visual feedback action status without mutating design truth."""
    try:
        if status not in {"proposed", "accepted", "rejected", "applied"}:
            return TextContent(
                type="text",
                text=(
                    "Visual feedback failed: status must be one of proposed, "
                    "accepted, rejected, applied."
                ),
            )

        manifest_path = snapshot_manifest_path(project_path)
        manifest, errors = load_snapshot_manifest(manifest_path)
        if errors or manifest is None:
            return TextContent(
                type="text",
                text=f"Visual feedback failed: {'; '.join(errors)}",
            )

        reviews = manifest.get("reviews", [])
        review = next(
            (item for item in reviews if item.get("id") == review_id),
            None,
        )
        if review is None:
            return TextContent(
                type="text",
                text=f"Visual feedback failed: review not found: {review_id}",
            )

        actions = review.get("actions", [])
        if action_index < 0 or action_index >= len(actions):
            return TextContent(
                type="text",
                text=(
                    "Visual feedback failed: action_index out of range: "
                    f"{action_index}"
                ),
            )

        actions[action_index]["status"] = status
        is_valid, validation_errors = validate_snapshot_manifest(manifest)
        if not is_valid:
            return TextContent(
                type="text",
                text=f"Visual feedback failed: {'; '.join(validation_errors)}",
            )

        manifest_path.write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        response_payload = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "manifest_path": str(manifest_path),
            "review_id": review_id,
            "action_index": action_index,
            "status": status,
            "action": actions[action_index],
            "advisory": True,
        }
        return TextContent(
            type="text",
            text=json.dumps(response_payload, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Visual feedback failed: {str(e)}")


@mcp.tool()
async def apply_visual_feedback_action(
    project_path: str,
    review_id: str,
    action_index: int,
) -> TextContent:
    """Apply one supported visual feedback action to structured project truth."""
    try:
        manifest_path = snapshot_manifest_path(project_path)
        manifest, manifest_errors = load_snapshot_manifest(manifest_path)
        if manifest_errors or manifest is None:
            return TextContent(
                type="text",
                text=f"Visual feedback apply failed: {'; '.join(manifest_errors)}",
            )

        review, action, action_error = selected_visual_feedback_action(
            manifest,
            review_id,
            action_index,
        )
        if action_error or action is None:
            return TextContent(
                type="text",
                text=f"Visual feedback apply failed: {action_error}",
            )

        action_type = str(action.get("type"))
        target = str(action.get("target"))
        payload = action.get("payload", {})
        if payload is None:
            payload = {}
        if not isinstance(payload, dict):
            return TextContent(
                type="text",
                text="Visual feedback apply failed: action payload must be an object.",
            )

        design_model_path = find_design_model_path(project_path)
        design_model, model_errors = load_design_model(str(design_model_path))
        if model_errors or design_model is None:
            return TextContent(
                type="text",
                text=f"Visual feedback apply failed: {'; '.join(model_errors)}",
            )

        applied: dict[str, Any]
        refresh_lock = False
        rules_path = None
        if action_type == "component":
            applied = apply_component_visual_action(
                project_path,
                design_model,
                target,
                payload,
            )
            refresh_lock = True
        elif action_type == "lighting":
            applied = apply_lighting_visual_action(design_model, target, payload)
            refresh_lock = bool(payload.get("component_ref"))
        elif action_type == "material":
            applied = apply_material_visual_action(design_model, target, payload)
        elif action_type == "rule":
            applied = apply_rule_visual_action(project_path, payload)
            rules_path = applied.get("design_rules_path")
        elif action_type == "style":
            style = (
                payload.get("style")
                or payload.get("style_name")
                or payload.get("value")
            )
            if not style:
                return TextContent(
                    type="text",
                    text="Visual feedback apply failed: style payload must include style.",
                )
            design_model.setdefault("metadata", {})["style"] = str(style)
            applied = {"style": str(style)}
        elif action_type == "note":
            applied = {"note": action.get("intent", "")}
        else:
            return TextContent(
                type="text",
                text=(
                    "Visual feedback apply failed: action type is not supported "
                    f"for automatic application: {action_type}"
                ),
            )

        design_model.setdefault("metadata", {})
        design_model["metadata"].setdefault("visual_feedback", {})
        design_model["metadata"]["visual_feedback"]["last_applied"] = {
            "review_id": review_id,
            "action_index": action_index,
            "type": action_type,
            "target": target,
        }
        mark_execution_sync_dirty(
            design_model,
            reason="visual_feedback_action_applied",
            source="apply_visual_feedback_action",
            details={
                "review_id": review_id,
                "action_index": action_index,
                "type": action_type,
                "target": target,
            },
        )

        saved, save_errors = save_design_model(str(design_model_path), design_model)
        if not saved:
            return TextContent(
                type="text",
                text=f"Visual feedback apply failed: {'; '.join(save_errors)}",
            )

        lock_path = None
        if refresh_lock:
            lock_path = refresh_project_assets_lock(project_path, design_model)

        action["status"] = "applied"
        is_valid, validation_errors = validate_snapshot_manifest(manifest)
        if not is_valid:
            return TextContent(
                type="text",
                text=f"Visual feedback apply failed: {'; '.join(validation_errors)}",
            )
        manifest_path.write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

        response_payload = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "design_model_path": str(design_model_path),
            "design_rules_path": str(rules_path) if rules_path else None,
            "assets_lock_path": str(lock_path) if lock_path else None,
            "manifest_path": str(manifest_path),
            "review_id": review_id,
            "action_index": action_index,
            "action": action,
            "applied": applied,
            "status": "applied",
            "source_review": review,
        }
        return TextContent(
            type="text",
            text=json.dumps(response_payload, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Visual feedback apply failed: {str(e)}")


@mcp.tool()
async def cleanup_model(
    layer_names: list[str] | None = None,
    tag: str | None = None,
    all_entities: bool = False,
) -> TextContent:
    """Clean up AI-generated content from the model.

    Args:
        layer_names: Specific layer names to clean. If None, cleans all AI layers.
                     Options include "Walls", "Doors", "Windows", "Fixtures",
                     "Furniture", "Lighting", and "Materials".
        tag: Alternative cleanup by component definition name containing tag.
        all_entities: If true, clean the whole current SketchUp scene.

    Returns:
        Cleanup summary with deleted count and entity IDs.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()

        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"cleanup_{id(cleanup_model)}",
                "operation_type": "cleanup_model",
                "payload": {
                    "layer_names": layer_names,
                    "tag": tag,
                    "all_entities": all_entities,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])

        result = response.get("result", {})
        cleanup_info = result.get("cleanup_info", {})

        return _json_ok(cleanup_info)
    finally:
        bridge.disconnect()


@mcp.tool()
async def create_door(
    wall_id: str,
    position_x: float = 1000,
    position_y: float = 0,
    width: float = 900,
    height: float | None = None,
    swing_direction: str = "left",
    offset: float | None = None,
    left_offset: float | None = None,
) -> TextContent:
    """Create a door in a SketchUp wall with frame and swing panel.

    Args:
        wall_id: Entity ID of the wall to place door in
        position_x: Position along the wall from start in mm (default 1000)
        position_y: Position from wall face in mm (default 0)
        width: Door width in mm (default 900mm)
        height: Door height in mm. Required; missing height is not filled.
        swing_direction: "left" or "right" swing
        offset / left_offset: Aliases for position_x when agents omit it

    Returns:
        JSON string with entity_id and spatial_delta of created door.
    """
    if not isinstance(height, (int, float)) or float(height) <= 0:
        return _json_error("Door height is required and must be positive.")
    along = next(
        (float(v) for v in (left_offset, offset, position_x) if v is not None),
        1000.0,
    )
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"door_{id(create_door)}",
                "operation_type": "create_door",
                "payload": {
                    "wall_id": wall_id,
                    "position_x": along,
                    "position_y": position_y,
                    "width": width,
                    "height": height,
                    "swing_direction": swing_direction,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def create_window(
    wall_id: str,
    position_x: float = 1000,
    position_y: float = 0,
    width: float = 1200,
    height: float | None = None,
    sill_height: float | None = None,
    offset: float | None = None,
    left_offset: float | None = None,
) -> TextContent:
    """Create a window in a SketchUp wall with frame and glass.

    Args:
        wall_id: Entity ID of the wall to place window in
        position_x: Position along the wall from start in mm (default 1000)
        position_y: Position from wall face in mm (default 0)
        width: Window width in mm (default 1200mm)
        height: Window height in mm. Required; missing height is not filled.
        sill_height: Height from floor to windowsill in mm. Required; missing sill is not filled.
        offset / left_offset: Aliases for position_x when agents omit it

    Returns:
        JSON string with entity_id and spatial_delta of created window.
    """
    if not isinstance(height, (int, float)) or float(height) <= 0:
        return _json_error("Window height is required and must be positive.")
    if not isinstance(sill_height, (int, float)) or float(sill_height) < 0:
        return _json_error("Window sill height is required.")
    along = next(
        (float(v) for v in (left_offset, offset, position_x) if v is not None),
        1000.0,
    )
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"window_{id(create_window)}",
                "operation_type": "create_window",
                "payload": {
                    "wall_id": wall_id,
                    "position_x": along,
                    "position_y": position_y,
                    "width": width,
                    "height": height,
                    "sill_height": sill_height,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def create_stairs(
    start_x: float,
    start_y: float,
    start_z: float,
    end_x: float,
    end_y: float,
    end_z: float,
    width: float = 1000,
    num_steps: int | None = None,
) -> TextContent:
    """Create a staircase between two levels in SketchUp.

    Args:
        start_x, start_y, start_z: Start position (bottom of stairs) in mm
        end_x, end_y, end_z: End position (top of stairs) in mm
        width: Stair width in mm (default 1000mm)
        num_steps: Number of steps (calculated from rise if not provided)

    Returns:
        JSON string with entity_id, spatial_delta, and stairs_info of created stairs.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"stairs_{id(create_stairs)}",
                "operation_type": "create_stairs",
                "payload": {
                    "start_x": start_x,
                    "start_y": start_y,
                    "start_z": start_z,
                    "end_x": end_x,
                    "end_y": end_y,
                    "end_z": end_z,
                    "width": width,
                    "num_steps": num_steps,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def search_local_library(
    query: str,
    category: str | None = None,
    limit: int = 10,
    project_path: str | None = None,
) -> TextContent:
    """Search local component library for matching components.

    Use this to find furniture, fixtures, and lighting from the user's
    local SketchUp component library before using place_component.

    Args:
        query: Search query (e.g., "sofa", "dining table", "北欧风格")
        category: Optional category filter - "furniture", "fixture", "lighting"
        limit: Maximum number of results (default 10)

    Returns:
        List of matching components with IDs and paths for place_component.
    """
    try:
        library, errors = load_effective_library(project_path)
        if errors:
            return TextContent(type="text", text=f"Search failed: {'; '.join(errors)}")
        results = search_library(
            query,
            category=category,
            limit=limit,
            library_data=library,
        )
        formatted = format_search_results(results)
        return TextContent(type="text", text=formatted)
    except Exception as e:
        return TextContent(type="text", text=f"Search failed: {str(e)}")


@mcp.tool()
async def search_components(
    query: str,
    category: str | None = None,
    limit: int = 10,
    project_path: str | None = None,
) -> TextContent:
    """Search the component library (packaged and project-local) by name, alias or tag.

    Each result carries _match_score: 2 = the query equals a name or alias, 1.5 = the
    query is part of one, below 1 = only some of the query's words matched (e.g.
    "door handle" matching a door). count 0 means the library has no such component;
    simple parts can then be built with create_box.
    """
    try:
        library, errors = load_effective_library(project_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Component search failed: {'; '.join(errors)}",
            )
        results = search_library(
            query,
            category=category,
            limit=limit,
            library_data=library,
        )
        response = {
            "query": query,
            "category": category,
            "limit": limit,
            "project_path": project_path,
            "count": len(results),
            "components": results,
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Component search failed: {str(e)}")


@mcp.tool()
async def get_component_manifest(
    component_id: str,
    project_path: str | None = None,
) -> TextContent:
    """Read one component manifest entry by canonical registry ID."""
    try:
        component = get_component_by_id(component_id, project_path=project_path)
        if component is None:
            return TextContent(
                type="text",
                text=f"Component not found: {component_id}",
            )
        response = {
            "component_id": component_id,
            "project_path": project_path,
            "component": component,
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Component manifest failed: {str(e)}")


@mcp.tool()
async def register_project_component(
    project_path: str,
    component_id: str,
    name: str,
    category: str,
    width: float,
    depth: float,
    height: float,
    subcategory: str | None = None,
    skp_path: str | None = None,
    procedural_fallback: str | None = "box_component",
    insertion_offset_x: float | None = None,
    insertion_offset_y: float = 0,
    insertion_offset_z: float = 0,
    anchor_back: str | None = None,
    anchor_bottom: str | None = "floor",
    clearance_front: float | None = None,
    clearance_left: float | None = None,
    clearance_right: float | None = None,
    aliases_en: list[str] | None = None,
    aliases_zh_cn: list[str] | None = None,
    tags: list[str] | None = None,
    license_type: str = "unknown",
    license_source: str = "project_local",
    license_author: str | None = None,
    license_url: str | None = None,
    redistribution: str = "Project-local component metadata.",
    overwrite: bool = False,
) -> TextContent:
    """Register one project-local semantic component manifest entry."""
    try:
        if width <= 0 or depth <= 0 or height <= 0:
            return TextContent(
                type="text",
                text="Project component failed: dimensions must be positive.",
            )

        category_value = normalize_category(category) or category
        project_library, errors = load_project_library(project_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Project component failed: {'; '.join(errors)}",
            )

        packaged = get_component_by_id(component_id)
        project_existing = get_component_by_id(component_id, library_data=project_library)
        if packaged is not None and project_existing is None:
            return TextContent(
                type="text",
                text=(
                    "Project component failed: component ID already exists in "
                    f"packaged registry: {component_id}"
                ),
            )
        if project_existing is not None and not overwrite:
            return TextContent(
                type="text",
                text=f"Project component failed: component already exists: {component_id}",
            )

        anchors = {}
        if anchor_bottom:
            anchors["bottom"] = anchor_bottom
        if anchor_back:
            anchors["back"] = anchor_back
        if not anchors:
            anchors["center"] = "free"

        clearance = {}
        for key, value in (
            ("front", clearance_front),
            ("left", clearance_left),
            ("right", clearance_right),
        ):
            if value is not None:
                clearance[key] = value

        assets = {"skp_path": skp_path or f"assets/components/{component_id}.skp"}
        if procedural_fallback:
            assets["procedural_fallback"] = procedural_fallback

        license_info = {
            "type": license_type,
            "source": license_source,
            "redistribution": redistribution,
        }
        if license_author:
            license_info["author"] = license_author
        if license_url:
            license_info["url"] = license_url

        component = {
            "id": component_id,
            "name": name,
            "category": category_value,
            "dimensions": {
                "width": width,
                "depth": depth,
                "height": height,
            },
            "bounds": {
                "min": [0, 0, 0],
                "max": [width, depth, height],
            },
            "insertion_point": {
                "offset": [
                    insertion_offset_x if insertion_offset_x is not None else width / 2,
                    insertion_offset_y,
                    insertion_offset_z,
                ],
                "description": "Project-local insertion point.",
            },
            "anchors": anchors,
            "clearance": clearance,
            "assets": assets,
            "license": license_info,
            "aliases": {
                "en": aliases_en or [],
                "zh-CN": aliases_zh_cn or [],
            },
        }
        if subcategory:
            component["subcategory"] = subcategory
        if tags:
            component["tags"] = tags

        if overwrite:
            project_library["components"] = [
                item
                for item in project_library.get("components", [])
                if item.get("id") != component_id
            ]
        project_library.setdefault("components", []).append(component)

        is_valid, validation_errors = validate_component_library(project_library)
        if not is_valid:
            return TextContent(
                type="text",
                text=f"Project component failed: {'; '.join(validation_errors)}",
            )

        saved, save_errors = save_project_library(project_path, project_library)
        if not saved:
            return TextContent(
                type="text",
                text=f"Project component failed: {'; '.join(save_errors)}",
            )

        response = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "component_library_path": str(project_component_library_path(project_path)),
            "component_id": component_id,
            "component": component,
            "overwritten": project_existing is not None and overwrite,
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project component failed: {str(e)}")


@mcp.tool()
async def import_project_component_asset(
    project_path: str,
    source_path: str,
    component_id: str,
    name: str,
    category: str,
    width: float,
    depth: float,
    height: float,
    subcategory: str | None = None,
    asset_filename: str | None = None,
    procedural_fallback: str | None = "box_component",
    insertion_offset_x: float | None = None,
    insertion_offset_y: float = 0,
    insertion_offset_z: float = 0,
    anchor_back: str | None = None,
    anchor_bottom: str | None = "floor",
    clearance_front: float | None = None,
    clearance_left: float | None = None,
    clearance_right: float | None = None,
    aliases_en: list[str] | None = None,
    aliases_zh_cn: list[str] | None = None,
    tags: list[str] | None = None,
    license_type: str = "unknown",
    license_source: str = "local_file",
    license_author: str | None = None,
    license_url: str | None = None,
    redistribution: str = (
        "Project-local asset copied into project cache. Verify upstream license "
        "before sharing."
    ),
    overwrite: bool = False,
) -> TextContent:
    """Copy a local .skp asset into the project cache and register metadata."""
    try:
        source = Path(source_path).expanduser().resolve()
        if not source.exists() or not source.is_file():
            return TextContent(
                type="text",
                text=f"Project asset import failed: source file not found: {source}",
            )
        if source.suffix.lower() != ".skp":
            return TextContent(
                type="text",
                text="Project asset import failed: source asset must be a .skp file.",
            )

        project_root = Path(project_path).expanduser().resolve()
        safe_asset_name = asset_filename or f"{component_id}.skp"
        if Path(safe_asset_name).name != safe_asset_name:
            return TextContent(
                type="text",
                text="Project asset import failed: asset_filename must be a filename.",
            )
        if Path(safe_asset_name).suffix.lower() != ".skp":
            return TextContent(
                type="text",
                text="Project asset import failed: asset_filename must end with .skp.",
            )

        relative_skp_path = f"assets/components/{safe_asset_name}"
        destination = project_root / relative_skp_path
        destination_existed = destination.exists()
        if destination_existed and not overwrite:
            return TextContent(
                type="text",
                text=(
                    "Project asset import failed: cached asset already exists: "
                    f"{relative_skp_path}"
                ),
            )
        destination.parent.mkdir(parents=True, exist_ok=True)
        if source != destination:
            shutil.copyfile(source, destination)

        registration = await register_project_component(
            project_path=project_path,
            component_id=component_id,
            name=name,
            category=category,
            width=width,
            depth=depth,
            height=height,
            subcategory=subcategory,
            skp_path=relative_skp_path,
            procedural_fallback=procedural_fallback,
            insertion_offset_x=insertion_offset_x,
            insertion_offset_y=insertion_offset_y,
            insertion_offset_z=insertion_offset_z,
            anchor_back=anchor_back,
            anchor_bottom=anchor_bottom,
            clearance_front=clearance_front,
            clearance_left=clearance_left,
            clearance_right=clearance_right,
            aliases_en=aliases_en,
            aliases_zh_cn=aliases_zh_cn,
            tags=tags,
            license_type=license_type,
            license_source=license_source,
            license_author=license_author,
            license_url=license_url,
            redistribution=redistribution,
            overwrite=overwrite,
        )
        if registration.text.startswith("Project component failed:"):
            if source != destination and destination.exists() and not destination_existed:
                destination.unlink()
            return TextContent(
                type="text",
                text=registration.text.replace(
                    "Project component failed:",
                    "Project asset import failed:",
                    1,
                ),
            )

        data = json.loads(registration.text)
        data["asset_import"] = {
            "source_path": str(source),
            "cached_asset_path": str(destination),
            "skp_path": relative_skp_path,
            "copied": source != destination,
        }
        return TextContent(
            type="text",
            text=json.dumps(data, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project asset import failed: {str(e)}")


@mcp.tool()
async def register_selected_component(
    project_path: str,
    component_id: str,
    category: str = "other",
    name: str | None = None,
    subcategory: str | None = None,
    selection_index: int = 0,
    selection_entity_id: str | None = None,
    skp_path: str | None = None,
    procedural_fallback: str | None = "box_component",
    anchor_back: str | None = None,
    anchor_bottom: str | None = "floor",
    clearance_front: float | None = None,
    clearance_left: float | None = None,
    clearance_right: float | None = None,
    aliases_en: list[str] | None = None,
    aliases_zh_cn: list[str] | None = None,
    tags: list[str] | None = None,
    export_asset: bool = False,
    license_type: str = "project_local",
    license_author: str | None = None,
    license_url: str | None = None,
    redistribution: str = "Project-local metadata inferred from SketchUp selection.",
    overwrite: bool = False,
) -> TextContent:
    """Register a project-local component from the current SketchUp selection."""
    try:
        selection_info = selection_info_from_bridge(limit=max(selection_index + 1, 100))
        entity = select_entity_summary(
            selection_info,
            selection_index=selection_index,
            selection_entity_id=selection_entity_id,
        )
        dimensions = bounds_dimensions(entity.get("bounding_box", {}))
        inferred_name = (
            name
            or entity.get("definition_name")
            or entity.get("name")
            or component_id.replace("_", " ").title()
        )
        merged_tags = list(tags or [])
        for tag in ("project-local", "sketchup-selection"):
            if tag not in merged_tags:
                merged_tags.append(tag)

        manifest_skp_path = skp_path
        asset_export = None
        if export_asset:
            project_library, errors = load_project_library(project_path)
            if errors:
                return TextContent(
                    type="text",
                    text=(
                        "Project component from selection failed: "
                        f"{'; '.join(errors)}"
                    ),
                )
            packaged = get_component_by_id(component_id)
            project_existing = get_component_by_id(
                component_id,
                library_data=project_library,
            )
            if packaged is not None and project_existing is None:
                return TextContent(
                    type="text",
                    text=(
                        "Project component from selection failed: component ID "
                        f"already exists in packaged registry: {component_id}"
                    ),
                )
            if project_existing is not None and not overwrite:
                return TextContent(
                    type="text",
                    text=(
                        "Project component from selection failed: component already "
                        f"exists: {component_id}"
                    ),
                )
            manifest_skp_path, output_path = component_asset_paths(
                project_path,
                component_id,
                skp_path,
            )
            asset_export = save_selected_component_asset_to_bridge(
                output_path=output_path,
                selection_index=selection_index,
                selection_entity_id=selection_entity_id,
                definition_name=str(inferred_name),
            )

        response = await register_project_component(
            project_path=project_path,
            component_id=component_id,
            name=str(inferred_name),
            category=category,
            width=dimensions["width"],
            depth=dimensions["depth"],
            height=dimensions["height"],
            subcategory=subcategory,
            skp_path=manifest_skp_path,
            procedural_fallback=procedural_fallback,
            insertion_offset_x=dimensions["width"] / 2,
            insertion_offset_y=0,
            insertion_offset_z=0,
            anchor_back=anchor_back,
            anchor_bottom=anchor_bottom,
            clearance_front=clearance_front,
            clearance_left=clearance_left,
            clearance_right=clearance_right,
            aliases_en=aliases_en or [str(inferred_name)],
            aliases_zh_cn=aliases_zh_cn,
            tags=merged_tags,
            license_type=license_type,
            license_source="sketchup_selection",
            license_author=license_author,
            license_url=license_url,
            redistribution=redistribution,
            overwrite=overwrite,
        )

        try:
            data = json.loads(response.text)
        except json.JSONDecodeError:
            return TextContent(
                type="text",
                text=response.text.replace(
                    "Project component failed:",
                    "Project component from selection failed:",
                    1,
                ),
            )

        data["source_selection"] = {
            "entity_id": str(entity.get("entityID", "")),
            "type": entity.get("type"),
            "name": entity.get("name"),
            "definition_name": entity.get("definition_name"),
            "layer": entity.get("layer"),
            "bounding_box": entity.get("bounding_box"),
        }
        data["selection_count"] = selection_info.get("selected_count")
        if asset_export is not None:
            data["asset_export"] = asset_export
        return TextContent(
            type="text",
            text=json.dumps(data, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Project component from selection failed: {str(e)}",
        )


@mcp.tool()
async def add_component_instance(
    project_path: str,
    component_id: str,
    position_x: float,
    position_y: float,
    position_z: float = 0,
    instance_id: str | None = None,
    rotation: float = 0,
    layer: str | None = None,
    name: str | None = None,
) -> TextContent:
    """Add a semantic component instance to design_model.json and assets.lock.json."""
    try:
        response = add_component_instance_to_project(
            project_path=project_path,
            component_id=component_id,
            position=[position_x, position_y, position_z],
            instance_id=instance_id,
            rotation=rotation,
            layer=layer,
            name=name,
        )
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Component instance failed: {str(e)}")


@mcp.tool()
async def add_component_instance_semantic(
    project_path: str,
    component_id: str,
    space_id: str,
    relation: str = "centered_in_space",
    wall_side: str | None = None,
    offset_along_wall: float | None = None,
    offset_x: float = 0,
    offset_y: float = 0,
    offset_z: float = 0,
    instance_id: str | None = None,
    rotation: float | None = None,
    layer: str | None = None,
    name: str | None = None,
) -> TextContent:
    """Add a registry component by resolving a semantic placement relation."""
    try:
        design_model_path = find_design_model_path(project_path)
        design_model, model_errors = load_design_model(str(design_model_path))
        if model_errors or design_model is None:
            return TextContent(
                type="text",
                text=f"Semantic component placement failed: {'; '.join(model_errors)}",
            )

        component = get_component_by_id(component_id, project_path=project_path)
        if component is None:
            return TextContent(
                type="text",
                text=(
                    "Semantic component placement failed: "
                    f"component not found: {component_id}"
                ),
            )

        rules = project_rules_or_default(project_path)
        dimensions = (
            component_dimensions_for_rules(component, rules)
            if rules
            else component_dimensions(component)
        )
        placement = semantic_component_placement(
            design_model=design_model,
            component=component,
            dimensions=dimensions,
            space_id=space_id,
            relation=relation,
            wall_side=wall_side,
            offset_along_wall=offset_along_wall,
            offset_x=offset_x,
            offset_y=offset_y,
            offset_z=offset_z,
            requested_rotation=rotation,
        )
        response = add_component_instance_to_project(
            project_path=project_path,
            component_id=component_id,
            position=placement["position"],
            instance_id=instance_id,
            rotation=placement["rotation"],
            layer=layer,
            name=name,
            source_kind="semantic_component_registry",
            source_details={
                "semantic_placement": placement["semantic_placement"],
            },
            semantic_anchor=placement["semantic_anchor"],
            relative_to=space_id,
            anchor_overrides=placement["anchor_overrides"],
            sync_source="add_component_instance_semantic",
        )
        response["semantic_placement"] = placement["semantic_placement"]
        response["space_bounds"] = placement["space_bounds"]
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Semantic component placement failed: {str(e)}",
        )


@mcp.tool()
async def add_component_instance_relative(
    project_path: str,
    component_id: str,
    reference_instance_id: str,
    relation: str = "above",
    side: str | None = None,
    gap: float = 0,
    space_id: str | None = None,
    offset_x: float = 0,
    offset_y: float = 0,
    offset_z: float = 0,
    instance_id: str | None = None,
    rotation: float | None = None,
    layer: str | None = None,
    name: str | None = None,
) -> TextContent:
    """Add a registry component by resolving a component-relative relation."""
    try:
        design_model_path = find_design_model_path(project_path)
        design_model, model_errors = load_design_model(str(design_model_path))
        if model_errors or design_model is None:
            return TextContent(
                type="text",
                text=f"Relative component placement failed: {'; '.join(model_errors)}",
            )

        component = get_component_by_id(component_id, project_path=project_path)
        if component is None:
            return TextContent(
                type="text",
                text=(
                    "Relative component placement failed: "
                    f"component not found: {component_id}"
                ),
            )

        rules = project_rules_or_default(project_path)
        dimensions = (
            component_dimensions_for_rules(component, rules)
            if rules
            else component_dimensions(component)
        )
        placement = relative_component_placement(
            design_model=design_model,
            component=component,
            dimensions=dimensions,
            reference_instance_id=reference_instance_id,
            relation=relation,
            side=side,
            gap=gap,
            offset_x=offset_x,
            offset_y=offset_y,
            offset_z=offset_z,
            requested_rotation=rotation,
            space_id=space_id,
        )
        response = add_component_instance_to_project(
            project_path=project_path,
            component_id=component_id,
            position=placement["position"],
            instance_id=instance_id,
            rotation=placement["rotation"],
            layer=layer,
            name=name,
            source_kind="relative_component_registry",
            source_details={
                "semantic_placement": placement["semantic_placement"],
            },
            semantic_anchor=placement["semantic_anchor"],
            relative_to=placement["relative_to"],
            anchor_overrides=placement["anchor_overrides"],
            sync_source="add_component_instance_relative",
        )
        response["semantic_placement"] = placement["semantic_placement"]
        if placement["space_bounds"] is not None:
            response["space_bounds"] = placement["space_bounds"]
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(
            type="text",
            text=f"Relative component placement failed: {str(e)}",
        )


@mcp.tool()
async def execute_component_instance(
    project_path: str,
    instance_id: str,
    stop_on_error: bool = True,
) -> TextContent:
    """Execute one project component instance against the SketchUp bridge."""
    try:
        design_model_path = find_design_model_path(project_path)
        design_model, model_errors = load_design_model(str(design_model_path))
        if model_errors or design_model is None:
            return TextContent(
                type="text",
                text=f"Component execution failed: {'; '.join(model_errors)}",
            )

        instance = design_model.get("components", {}).get(instance_id)
        if instance is None:
            return TextContent(
                type="text",
                text=f"Component execution failed: instance not found: {instance_id}",
            )

        component_id = instance.get("component_ref")
        component = get_component_by_id(component_id, project_path=project_path)
        if component is None:
            return TextContent(
                type="text",
                text=f"Component execution failed: component not found: {component_id}",
            )

        operation = bridge_operation_for_component_instance(
            instance_id=instance_id,
            instance=instance,
            component=component,
            project_path=project_path,
        )
        execution_report = execute_bridge_operations(
            [operation],
            stop_on_error=stop_on_error,
        )

        entity_id = None
        if execution_report.get("status") == "success":
            first_result = execution_report["results"][0]["response"].get("result", {})
            entity_ids = first_result.get("entity_ids", [])
            if entity_ids:
                entity_id = str(entity_ids[0])
                design_model["components"][instance_id]["entity_id"] = entity_id
                saved, save_errors = save_design_model(str(design_model_path), design_model)
                if not saved:
                    return TextContent(
                        type="text",
                        text=f"Component execution failed: {'; '.join(save_errors)}",
                    )

        response = {
            "project_path": str(Path(project_path).expanduser().resolve()),
            "design_model_path": str(design_model_path),
            "instance_id": instance_id,
            "component_id": component_id,
            "entity_id": entity_id,
            "operation": operation,
            "execution_report": execution_report,
        }
        return TextContent(
            type="text",
            text=json.dumps(response, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Component execution failed: {str(e)}")


@mcp.tool()
async def plan_project_execution(
    project_path: str,
    include_spaces: bool = True,
    include_walls: bool = True,
    include_openings: bool = True,
    include_components: bool = True,
    include_lighting: bool = True,
    include_scene_info: bool = True,
) -> TextContent:
    """Build a bridge operation trace from current design_model.json truth."""
    try:
        plan = build_project_execution_plan(
            project_path,
            include_spaces=include_spaces,
            include_walls=include_walls,
            include_openings=include_openings,
            include_components=include_components,
            include_lighting=include_lighting,
            include_scene_info=include_scene_info,
        )
        return TextContent(
            type="text",
            text=json.dumps(public_plan_result(plan), ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project execution failed: {str(e)}")


@mcp.tool()
async def execute_project_model(
    project_path: str,
    stop_on_error: bool = True,
    allow_partial: bool = False,
    clean_before_execute: bool = True,
    clean_scope: str = "managed",
    include_spaces: bool = True,
    include_walls: bool = True,
    include_openings: bool = True,
    include_components: bool = True,
    include_lighting: bool = True,
    include_scene_info: bool = True,
) -> TextContent:
    """Execute current design_model.json truth against the SketchUp bridge."""
    try:
        plan = execute_project_execution_plan(
            project_path,
            stop_on_error=stop_on_error,
            allow_partial=allow_partial,
            clean_before_execute=clean_before_execute,
            clean_scope=clean_scope,
            include_spaces=include_spaces,
            include_walls=include_walls,
            include_openings=include_openings,
            include_components=include_components,
            include_lighting=include_lighting,
            include_scene_info=include_scene_info,
            execute_fn=execute_bridge_operations,
        )
        plan_status = str((plan or {}).get("status", "")).lower() if isinstance(plan, dict) else ""
        if plan_status in {"success", "completed", "passed", "executed", "ok", "partial_success"}:
            # Grouping is opened by the clean replay. Floors and ceilings stay.
            # Verify after surfaces and grouping are in place.
            plan["scene_reconciliation"] = {
                "status": "deferred",
                "reason": "场景核对在地面、吊顶和分组完成之后进行",
            }
        return TextContent(
            type="text",
            text=json.dumps(plan, ensure_ascii=False, indent=2, default=str),
        )
    except Exception as e:
        return _json_error(f"Project execution failed: {e}")



@mcp.tool()
async def verify_scene_against_design_model(project_path: str) -> TextContent:
    """Check that SketchUp entities match design_model walls, components and floors.

    Returns status (passed/failed/error), missing, extra and bbox_mismatch.
    """
    try:
        result = _verify_scene(project_path)
        return TextContent(type="text", text=json.dumps(result, ensure_ascii=False, indent=2, default=str))
    except Exception as e:  # noqa: BLE001
        return _json_error(e)


@mcp.tool()
async def save_sketchup_model(
    output_path: str,
    require_clean_scene: bool = False,
) -> TextContent:
    """Save the active live SketchUp model as a .skp file."""
    try:
        result = await save_skp_model_file(
            output_path,
            require_clean_scene=require_clean_scene,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"SketchUp model save failed: {str(e)}")


@mcp.tool()
async def list_local_library_categories(project_path: str | None = None) -> TextContent:
    """List all available categories in the local component library.

    Returns:
        List of categories like "furniture", "fixture", "lighting".
    """
    try:
        library, errors = load_effective_library(project_path)
        if errors:
            return TextContent(
                type="text",
                text=f"Failed to load categories: {'; '.join(errors)}",
            )
        categories = get_categories(library)
        if not categories:
            return TextContent(type="text", text="No categories found in library.")
        return TextContent(
            type="text",
            text="Available categories:\n- " + "\n- ".join(categories),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Failed to load categories: {str(e)}")


@mcp.tool()
async def plan_bathroom(
    ceiling_height: float,
    project_name: str = "bathroom_mvp",
    width: float = 2000,
    depth: float = 1800,
    project_path: str | None = None,
) -> TextContent:
    """Plan a small bathroom without requiring a live SketchUp bridge.

    Generates a design_model, design_rules, validation report, and bridge
    operation trace for the first vertical slice. If project_path is provided,
    design_model.json and design_rules.json are written into that directory.
    """
    try:
        plan = plan_bathroom_project(
            project_name=project_name,
            width=width,
            depth=depth,
            ceiling_height=ceiling_height,
            rules=project_rules_or_default(project_path),
        )
        if project_path:
            plan["written_files"] = save_bathroom_plan(project_path, plan)
        return TextContent(
            type="text",
            text=json.dumps(plan, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Bathroom planning failed: {str(e)}")


@mcp.tool()
async def execute_bathroom_plan(
    ceiling_height: float,
    project_name: str = "bathroom_mvp",
    width: float = 2000,
    depth: float = 1800,
    project_path: str | None = None,
    stop_on_error: bool = True,
) -> TextContent:
    """Plan and execute the seed bathroom operation trace in SketchUp."""
    try:
        plan = plan_bathroom_project(
            project_name=project_name,
            width=width,
            depth=depth,
            ceiling_height=ceiling_height,
            rules=project_rules_or_default(project_path),
        )
        if project_path:
            from mcp_server.tools.modeling_preconditions import modeling_gate_block

            blocked = modeling_gate_block(project_path)
            if blocked is not None:
                return TextContent(type="text", text=json.dumps(blocked, ensure_ascii=False, indent=2))
            plan["written_files"] = save_bathroom_plan(project_path, plan)
        plan["execution_report"] = execute_bridge_operations(
            plan["bridge_operations"],
            stop_on_error=stop_on_error,
        )
        if project_path and plan["execution_report"].get("status") == "success":
            sync_report = sync_execution_report_to_design_model(
                plan["design_model"],
                plan["execution_report"],
            )
            design_model_path = find_design_model_path(project_path)
            saved, save_errors = save_design_model(str(design_model_path), plan["design_model"])
            sync_report["saved"] = saved
            sync_report["errors"] = save_errors
            plan["execution_sync"] = sync_report
        return TextContent(
            type="text",
            text=json.dumps(plan, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Bathroom execution failed: {str(e)}")

@mcp.tool()
async def generate_report(project_name: str, project_dir: str = "./designs") -> TextContent:
    """Generate a design report with snapshots and component list.

    Args:
        project_name: Name of the project
        project_dir: Base directory for designs

    Returns:
        Path to generated report and summary.
    """
    try:
        from mcp_server.tools.report_tools import generate_design_report

        result = generate_design_report(project_name, project_dir)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Error generating report: {str(e)}")


@mcp.tool()
async def generate_project_report(
    project_path: str,
    output_path: str | None = None,
) -> TextContent:
    """Generate an English-first Markdown report from a project workspace."""
    try:
        from mcp_server.tools.report_tools import generate_project_report as generate

        result = generate(project_path, output_path=output_path)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Error generating project report: {str(e)}")


@mcp.tool()
async def save_project_version(
    project_path: str,
    version_tag: str,
    description: str = "",
    overwrite: bool = False,
) -> TextContent:
    """Save current structured project truth into a project-local version."""
    try:
        result = save_project_version_file(
            project_path,
            version_tag=version_tag,
            description=description,
            overwrite=overwrite,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project version failed: {str(e)}")


@mcp.tool()
async def list_project_versions(project_path: str) -> TextContent:
    """List project-local structured truth versions."""
    try:
        result = list_project_versions_file(project_path)
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project versions failed: {str(e)}")


@mcp.tool()
async def compare_project_versions(
    project_path: str,
    base_version: str,
    head_version: str = "current",
) -> TextContent:
    """Compare two structured project truth versions or a version to current."""
    try:
        result = compare_project_versions_file(
            project_path,
            base_version=base_version,
            head_version=head_version,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project version compare failed: {str(e)}")


@mcp.tool()
async def restore_project_version(
    project_path: str,
    version_tag: str,
    overwrite_current: bool = False,
) -> TextContent:
    """Restore a project-local structured truth version into current files."""
    try:
        result = restore_project_version_file(
            project_path,
            version_tag=version_tag,
            overwrite_current=overwrite_current,
        )
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project version restore failed: {str(e)}")


@mcp.tool()
async def save_version(
    project_name: str,
    version_tag: str,
    description: str = "",
    project_dir: str = "./designs",
    overwrite: bool = False,
) -> TextContent:
    """Compatibility alias for saving structured project truth as a version.

    Args:
        project_name: Name of the project
        version_tag: Version identifier (e.g., "v1.0", "draft_2")
        description: Brief description of this version
        project_dir: Base directory for designs
        overwrite: Whether to replace an existing version tag

    Returns:
        JSON summary for the saved project version.
    """
    try:
        result = save_project_version_file(
            Path(project_dir).expanduser() / project_name,
            version_tag=version_tag,
            description=description,
            overwrite=overwrite,
        )
        result["compatibility_alias"] = "save_version"
        result["preferred_tool"] = "save_project_version"
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project version failed: {str(e)}")


@mcp.tool()
async def list_versions(project_name: str, project_dir: str = "./designs") -> TextContent:
    """Compatibility alias for listing structured project truth versions.

    Args:
        project_name: Name of the project
        project_dir: Base directory for designs

    Returns:
        JSON summary for saved project versions.
    """
    try:
        result = list_project_versions_file(Path(project_dir).expanduser() / project_name)
        result["compatibility_alias"] = "list_versions"
        result["preferred_tool"] = "list_project_versions"
        return TextContent(
            type="text",
            text=json.dumps(result, ensure_ascii=False, indent=2),
        )
    except Exception as e:
        return TextContent(type="text", text=f"Project versions failed: {str(e)}")


@mcp.tool()
async def search_sketchfab_models(
    query: str,
    count: int = 10,
    sort: str = "relevance",
) -> TextContent:
    """Search Sketchfab for 3D models.

    Use this to find furniture, fixtures, and decorative objects from
    Sketchfab's library of Creative Commons licensed 3D models.

    Args:
        query: Search query (e.g., "modern sofa", "floor lamp", "potted plant")
        count: Number of results to return (max 50)
        sort: Sort order - "relevance", "newest", "likes", "views"

    Returns:
        List of matching 3D models with download links and metadata.
    """
    from mcp_server.tools.sketchfab_tools import search_models

    try:
        results = search_models(
            query=query,
            count=count,
            sort=sort,
        )
        return TextContent(type="text", text=str(results))
    except Exception as e:
        return TextContent(type="text", text=f"Search failed: {str(e)}")


@mcp.tool()
async def get_sketchfab_model(model_uid: str) -> TextContent:
    """Get detailed information about a Sketchfab model.

    Args:
        model_uid: Sketchfab model UID (from search results)

    Returns:
        Detailed model information including download formats and links.
    """
    from mcp_server.tools.sketchfab_tools import get_model_info

    try:
        info = get_model_info(model_uid)
        return TextContent(type="text", text=str(info))
    except Exception as e:
        return TextContent(type="text", text=f"Failed to get model info: {str(e)}")


@mcp.tool()
async def download_sketchfab_model(
    model_uid: str,
    format_hint: str | None = "obj",
    output_dir: str | None = None,
) -> TextContent:
    """Download a Sketchfab 3D model.

    Downloads the model in the specified format (OBJ recommended for SketchUp).
    After download, models can be imported into SketchUp.

    Args:
        model_uid: Sketchfab model UID (from search results)
        format_hint: Preferred format - "obj" (recommended for SketchUp), "gltf", "glb"
        output_dir: Output directory (defaults to ~/SketchUp/SCC/downloaded_models/)

    Returns:
        Download status and file path.
    """
    from pathlib import Path
    from mcp_server.tools.sketchfab_tools import download_model

    try:
        output_path = Path(output_dir) if output_dir else None
        result = download_model(
            uid=model_uid,
            format_hint=format_hint,
            output_dir=output_path,
        )
        return TextContent(type="text", text=str(result))
    except Exception as e:
        return TextContent(type="text", text=f"Download failed: {str(e)}")


@mcp.tool()
async def search_and_download_sketchfab(
    query: str,
    format_hint: str = "obj",
) -> TextContent:
    """Search Sketchfab and download the top result in one step.

    Convenience function that searches for models and downloads the
    first downloadable result.

    Args:
        query: Search query (e.g., "minimalist coffee table")
        format_hint: Preferred format - "obj" (recommended for SketchUp), "gltf", "glb"

    Returns:
        Search results and download status.
    """
    from pathlib import Path
    from mcp_server.tools.sketchfab_tools import search_and_download

    try:
        result = search_and_download(
            query=query,
            format_hint=format_hint,
        )
        return TextContent(type="text", text=str(result))
    except Exception as e:
        return TextContent(type="text", text=f"Search and download failed: {str(e)}")


@mcp.tool()
async def search_warehouse(query: str) -> TextContent:
    """Get a SketchUp 3D Warehouse search URL.

    Opens the 3D Warehouse search page in your browser where you can
    browse and download 3D models.

    Note: 3D Warehouse does not have a public API, so this tool provides
    a search URL that you can open in your browser.

    Args:
        query: Search query (e.g., "modern sofa", "floor lamp")

    Returns:
        URL to open in browser for searching 3D Warehouse.
    """
    from mcp_server.tools.warehouse_tool import search_warehouse_url

    url = search_warehouse_url(query)
    return TextContent(type="text", text=f"Open this URL in your browser to search 3D Warehouse:\n\n{url}")


@mcp.tool()
async def download_from_warehouse(warehouse_url: str) -> TextContent:
    """Get guidance for downloading a model from SketchUp 3D Warehouse URL.

    Note: 3D Warehouse does not have a public API. This tool provides
    guidance for the manual download process.

    Args:
        warehouse_url: Full URL to a 3D Warehouse model page
                       (e.g., https://3dwarehouse.sketchup.com/model/abc123/...)

    Returns:
        Instructions for downloading the model.
    """
    from mcp_server.tools.warehouse_tool import download_from_warehouse

    result = download_from_warehouse(warehouse_url)
    return TextContent(type="text", text=result.message)


@mcp.tool()
async def get_warehouse_model_info(warehouse_url: str) -> TextContent:
    """Extract model information from a SketchUp 3D Warehouse URL.

    Note: 3D Warehouse does not have a public API. This tool does
    best-effort extraction of model ID from the URL pattern.

    Args:
        warehouse_url: Full URL to a 3D Warehouse model page

    Returns:
        Model ID and URL extracted from the link.
    """
    from mcp_server.tools.warehouse_tool import get_model_info_from_url

    info = get_model_info_from_url(warehouse_url)
    return TextContent(type="text", text=str(info))


@mcp.tool()
async def boolean_operation(
    target_id: str,
    tool_id: str,
    operation: str,
) -> TextContent:
    """Boolean two solid groups or component instances. operation is union, difference, or intersection.

    difference keeps target minus tool. Dimensions in the result bbox are millimeters.
    """
    from mcp_server.tools.entity_ops import _send_operation, dumps_result

    try:
        if operation not in {"union", "difference", "intersection"}:
            return _json_error("operation must be union, difference, or intersection")
        result = _send_operation(
            "boolean_operation",
            {"target_id": target_id, "tool_id": tool_id, "operation": operation},
        )
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def query_entities(
    entity_type: str | None = None,
    layer: str | None = None,
    name_contains: str | None = None,
    limit: int = 100,
    recursive: bool = True,
    include_components: bool = True,
    parent_id: str | None = None,
) -> TextContent:
    """Query scene entities with optional filters (layer / type / name substring).

    Each row carries entityID, bounding_box, material (with material_opacity when
    see-through) and, for nested entities, parent (the containing group's name).
    Faces also carry area_m2.

    Args:
        parent_id: look only inside this group or component (id or exact name; its own
            parts: sub-groups, faces). Use it to see what an object is made of, e.g. frame and glass of a window.
    """
    from mcp_server.tools.entity_ops import dumps_result, query_entities as _query

    try:
        result = _query(
            entity_type=entity_type,
            layer=layer,
            name_contains=name_contains,
            limit=limit,
            recursive=recursive,
            include_components=include_components,
            parent_id=parent_id,
        )
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def resolve_entities(
    name: str | None = None,
    name_regex: str | None = None,
    outliner_path: str | None = None,
    limit: int = 50,
    include_components: bool = True,
) -> TextContent:
    """Resolve entity IDs by name / regex / Outliner path (searches groups; optionally component defs).

    Each row carries entityID, bounding_box and, for nested entities, parent.
    """
    from mcp_server.tools.entity_ops import dumps_result, resolve_entities as _resolve

    try:
        result = _resolve(
            name=name,
            name_regex=name_regex,
            outliner_path=outliner_path,
            limit=limit,
            include_components=include_components,
        )
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def rename_entity(
    name: str,
    entity_ids: list[str] | None = None,
    entity_id: str | None = None,
    rename_definition: bool = False,
) -> TextContent:
    """Rename a group/component instance by entity id(s)."""
    from mcp_server.tools.entity_ops import dumps_result, rename_entity as _rename

    ids = list(entity_ids or [])
    if entity_id and entity_id not in ids:
        ids.insert(0, entity_id)
    if not ids:
        return TextContent(type="text", text="Error: entity_ids or entity_id required")
    try:
        result = _rename(entity_ids=ids, name=name, rename_definition=rename_definition)
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


def _ids_or_selection(
    entity_ids: list[str] | None,
    parent_id: str | None,
    layer: str | None,
    name_contains: str | None,
    entity_type: str | None,
    all_contents: bool = False,
) -> tuple[list[str], dict[str, Any]]:
    """Explicit ids win; otherwise the filters pick the direct contents of parent_id."""
    ids = [str(i) for i in entity_ids or [] if str(i).strip()]
    if ids and any([layer, name_contains, entity_type]):
        raise ValueError(
            "pass entity_ids or the filters (layer / name_contains / entity_type), not both; "
            "to take everything that matches, leave entity_ids out"
        )
    if ids:
        return ids, {}
    if not any([parent_id, layer, name_contains, entity_type]):
        raise ValueError(
            "pass entity_ids, or select by parent_id / layer / name_contains / entity_type"
        )
    if parent_id and not any([layer, name_contains, entity_type]) and not all_contents:
        raise ValueError(
            f"parent_id only limits where the selection looks; it is not where a new group goes. "
            f"parent_id alone would take everything inside {parent_id}, so pass all_contents=true if "
            f"that is meant, or narrow it with name_contains / layer / entity_type "
            f"(e.g. parent_id={parent_id!r}, name_contains=\"吊顶\"), or pass entity_ids. "
            "A group always needs members: SketchUp cannot keep an empty group"
        )
    from mcp_server.tools.entity_ops import select_entity_ids

    picked = select_entity_ids(
        parent_id=parent_id, entity_type=entity_type, layer=layer, name_contains=name_contains
    )
    filters = {
        k: v
        for k, v in {
            "parent_id": parent_id,
            "layer": layer,
            "name_contains": name_contains,
            "entity_type": entity_type,
        }.items()
        if v
    }
    if not picked:
        raise ValueError(
            f"nothing directly inside {parent_id or 'the model top level'} matches {filters}; "
            "query_entities with parent_id shows what is there"
        )
    return [row["id"] for row in picked], {
        "selected_by": filters,
        "selected_ids": [row["id"] for row in picked],
        "selected_names": [row["name"] for row in picked],
    }


def _with_selection(result: dict[str, Any], selection: dict[str, Any]) -> dict[str, Any]:
    return {**result, **selection} if selection and isinstance(result, dict) else result


@mcp.tool()
async def delete_entity(
    entity_ids: list[str] | None = None,
    parent_id: str | None = None,
    layer: str | None = None,
    name_contains: str | None = None,
    entity_type: str | None = None,
    all_contents: bool = False,
) -> TextContent:
    """Delete entities (nested ones included). The result lists deleted ids and not_deleted (missing, or gone with a deleted parent).

    Deleting a group deletes everything inside it. To delete a group itself, pass its id in entity_ids.

    Args:
        entity_ids: ids to delete.
        parent_id / layer / name_contains / entity_type: instead of entity_ids (the last three
            not together with them), act on every entity directly inside parent_id (id or exact name; the
            model's top level when omitted) that matches all given filters.
            E.g. parent_id="01_结构", name_contains="墙". The result's ``selected_names`` lists what was picked.
        all_contents: with parent_id and no other filter, delete everything inside that group
            (the group itself stays). Without it, parent_id alone is refused.
    """
    from mcp_server.tools.entity_ops import dumps_result, delete_entity as _delete

    try:
        ids, selection = _ids_or_selection(
            entity_ids, parent_id, layer, name_contains, entity_type, all_contents
        )
        result = _with_selection(_delete(entity_ids=ids), selection)
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def set_layer(
    layer: str,
    entity_ids: list[str] | None = None,
    parent_id: str | None = None,
    from_layer: str | None = None,
    name_contains: str | None = None,
    entity_type: str | None = None,
    all_contents: bool = False,
) -> TextContent:
    """Assign entities to a layer/tag (creates the layer if missing).

    Args:
        layer: target layer.
        entity_ids: ids to move to the layer.
        parent_id / from_layer / name_contains / entity_type: instead of entity_ids (not together
            with them), pick every entity directly inside parent_id (id or exact name; the model's top level when omitted) matching
            all given filters; from_layer matches the current layer.
            The result's ``selected_names`` lists what was picked.
        all_contents: with parent_id and no other filter, take everything inside that group.
            Without it, parent_id alone is refused.
    """
    from mcp_server.tools.entity_ops import dumps_result, set_layer as _set_layer

    try:
        ids, selection = _ids_or_selection(
            entity_ids, parent_id, from_layer, name_contains, entity_type, all_contents
        )
        result = _with_selection(_set_layer(entity_ids=ids, layer=layer), selection)
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def create_group(
    name: str | None = None,
    entity_ids: list[str] | None = None,
    parent_id: str | None = None,
    layer: str | None = None,
    name_contains: str | None = None,
    entity_type: str | None = None,
    all_contents: bool = False,
) -> TextContent:
    """Group existing entities under a named group (select + Make Group in SketchUp).

    A group is made from its members; SketchUp cannot hold an empty group. Members must
    share one parent, and the new group sits in that parent: members inside 01_结构 become
    a sub-group of 01_结构 (a second-level group). The members move (no copies are left
    behind). The result's ``parent`` is where the new group sits. Example: the ceilings of
    group 01_结构 into a sub-group 吊顶_011 ->
    create_group(name="吊顶_011", parent_id="01_结构", name_contains="吊顶").

    Args:
        name: name of the new group.
        entity_ids: ids of the members (not the parent group's id).
        parent_id / layer / name_contains / entity_type: instead of entity_ids (the last three
            not together with them), the members are every entity directly inside parent_id
            (id or exact name; the model's top level when omitted) that matches all given filters.
            parent_id is where the members are looked up, not a destination.
            The result's ``selected_names`` lists what was picked.
        all_contents: with parent_id and no other filter, wrap everything inside that group.
            Without it, parent_id alone is refused.
    """
    from mcp_server.tools.entity_ops import create_group as _group, dumps_result

    try:
        ids, selection = _ids_or_selection(
            entity_ids, parent_id, layer, name_contains, entity_type, all_contents
        )
        result = _with_selection(_group(entity_ids=ids, name=name), selection)
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def measure_clearance(entity_id_a: str, entity_id_b: str) -> TextContent:
    """Measure axis-aligned clearance (mm) between two entity bounding boxes."""
    from mcp_server.tools.entity_ops import dumps_result, measure_clearance as _measure

    try:
        result = _measure(entity_id_a=entity_id_a, entity_id_b=entity_id_b)
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def move_into_group(
    target_id: str,
    entity_ids: list[str] | None = None,
    parent_id: str | None = None,
    layer: str | None = None,
    name_contains: str | None = None,
    entity_type: str | None = None,
    all_contents: bool = False,
) -> TextContent:
    """Move groups/components into another group or component (the Outliner drag).

    They keep their place in the world. SketchUp gives the moved objects new ids:
    ``entity_ids`` in the result are the new ids, ``replaced_ids`` the old ones.
    Loose faces/edges must be grouped first. To wrap entities that already sit in a
    group into a new sub-group of that group, use create_group instead.

    Args:
        target_id: the group or component they go into.
        entity_ids: ids to move.
        parent_id / layer / name_contains / entity_type: instead of entity_ids (the last three
            not together with them), act on every entity directly inside parent_id (id or exact name; the
            model's top level when omitted) that matches all given filters. parent_id is where they
            are looked up; target_id is where they go. E.g. parent_id="01_结构", name_contains="墙".
            The result's ``selected_names`` lists what was picked.
        all_contents: with parent_id and no other filter, move everything inside that group.
            Without it, parent_id alone is refused.
    """
    from mcp_server.tools.entity_ops import dumps_result, move_into_group as _move_into

    try:
        ids, selection = _ids_or_selection(
            entity_ids, parent_id, layer, name_contains, entity_type, all_contents
        )
        result = _with_selection(_move_into(entity_ids=ids, target_id=target_id), selection)
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def explode_group(entity_ids: list[str]) -> TextContent:
    """Explode groups: their content goes back into the group's parent. Returns the released ids."""
    from mcp_server.tools.entity_ops import dumps_result, explode_group as _explode

    try:
        result = _explode(entity_ids=entity_ids)
        return TextContent(type="text", text=dumps_result(result))
    except Exception as exc:  # noqa: BLE001
        return _json_error(exc)


@mcp.tool()
async def move_entity(
    entity_ids: list[str],
    delta_x: float,
    delta_y: float,
    delta_z: float,
) -> TextContent:
    """Move entities by a world-space delta in mm, at any nesting depth (groups, components, loose geometry).

    Args:
        entity_ids: List of entity IDs to move
        delta_x: Delta X in mm
        delta_y: Delta Y in mm
        delta_z: Delta Z in mm

    Returns:
        JSON string with entity_ids and status of moved entities.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"move_{id(move_entity)}",
                "operation_type": "move_entity",
                "payload": {
                    "entity_ids": entity_ids,
                    "delta": [delta_x, delta_y, delta_z],
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def rotate_entity(
    entity_ids: list[str],
    center_x: float,
    center_y: float,
    center_z: float,
    axis: str,
    angle: float,
) -> TextContent:
    """Rotate entities around a world-space center point (mm) and axis, at any nesting depth.

    Args:
        entity_ids: List of entity IDs to rotate
        center_x: Center X coordinate in mm
        center_y: Center Y coordinate in mm
        center_z: Center Z coordinate in mm
        axis: Rotation axis - "+x", "-x", "+y", "-y", "+z", "-z"
        angle: Rotation angle in degrees

    Returns:
        JSON string with entity_ids and status of rotated entities.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"rotate_{id(rotate_entity)}",
                "operation_type": "rotate_entity",
                "payload": {
                    "entity_ids": entity_ids,
                    "center": [center_x, center_y, center_z],
                    "axis": axis,
                    "angle": angle,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def scale_entity(
    entity_ids: list[str],
    center_x: float,
    center_y: float,
    center_z: float,
    scale: float | list[float],
) -> TextContent:
    """Scale entities uniformly or non-uniformly around a world-space center point (mm), at any nesting depth.

    Args:
        entity_ids: List of entity IDs to scale
        center_x: Center X coordinate in mm
        center_y: Center Y coordinate in mm
        center_z: Center Z coordinate in mm
        scale: Uniform scale factor (float) or [sx, sy, sz] for non-uniform scaling

    Returns:
        JSON string with entity_ids and status of scaled entities.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"scale_{id(scale_entity)}",
                "operation_type": "scale_entity",
                "payload": {
                    "entity_ids": entity_ids,
                    "center": [center_x, center_y, center_z],
                    "scale": scale,
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


@mcp.tool()
async def copy_entity(
    entity_ids: list[str],
    delta_x: float,
    delta_y: float,
    delta_z: float,
) -> TextContent:
    """Copy groups/components beside the originals (same parent) and move the copies by a world-space delta in mm.

    Args:
        entity_ids: List of entity IDs to copy
        delta_x: Delta X in mm
        delta_y: Delta Y in mm
        delta_z: Delta Z in mm

    Returns:
        JSON string with entity_ids of the new copies.
    """
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"copy_{id(copy_entity)}",
                "operation_type": "copy_entity",
                "payload": {
                    "entity_ids": entity_ids,
                    "delta": [delta_x, delta_y, delta_z],
                },
                "rollback_on_failure": True,
            }
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            return _json_error(response['error']['message'])
        return _json_ok(response.get("result", {}))
    finally:
        bridge.disconnect()


def main() -> None:
    """Run the MCP server after all tools have been registered."""
    mcp.run()


if __name__ == "__main__":
    main()
