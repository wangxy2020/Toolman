"""One-shot rectangular space → design_model → bridge execute."""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mcp_server.project_init import init_project
from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.resources.project_files import find_design_model_path
from mcp_server.tools.project_executor import execute_project_execution_plan

# Must match design_model_schema spaces.*.type enum.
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

_SPACE_TYPE_ALIASES = {
    "living": "living_room",
    "dining": "dining_room",
    "lounge": "living_room",
    "toilet": "bathroom",
    "wc": "bathroom",
}


def normalize_space_type(space_type: str) -> str:
    raw = (space_type or "").strip().lower()
    mapped = _SPACE_TYPE_ALIASES.get(raw, raw)
    if mapped not in SPACE_TYPES:
        raise ValueError(f"space_type must be one of: {', '.join(sorted(SPACE_TYPES))}")
    return mapped


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def mark_execution_sync_dirty(
    design_model: dict[str, Any],
    *,
    reason: str,
    source: str,
    details: dict[str, Any],
) -> None:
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
    normalized_type = normalize_space_type(space_type)
    if width <= 0 or depth <= 0 or height <= 0:
        raise ValueError("space width, depth, and height must be positive.")

    minimum = [float(origin_x), float(origin_y), float(origin_z)]
    maximum = [
        float(origin_x) + float(width),
        float(origin_y) + float(depth),
        float(origin_z) + float(height),
    ]
    return {
        "type": normalized_type,
        "bounds": {"min": minimum, "max": maximum},
        "center": [
            minimum[0] + float(width) / 2,
            minimum[1] + float(depth) / 2,
            minimum[2] + float(height) / 2,
        ],
    }


def ensure_design_project(project_path: str, project_name: str | None = None) -> dict[str, Any]:
    """Create an empty designer project if design_model.json is missing."""
    root = Path(project_path).expanduser().resolve()
    design_model = root / "design_model.json"
    created = False
    if not design_model.exists():
        init_project(root, project_name=project_name or root.name, template="empty", overwrite=False)
        created = True
    return {
        "project_path": str(root),
        "design_model_path": str(design_model),
        "created": created,
    }


def upsert_rectangular_space(
    project_path: str,
    *,
    space_id: str,
    width: float,
    depth: float,
    height: float = 2400.0,
    origin_x: float = 0.0,
    origin_y: float = 0.0,
    origin_z: float = 0.0,
    space_type: str = "living_room",
    wall_thickness: float = 120.0,
) -> dict[str, Any]:
    """Write/update a rectangular space and wall_thickness metadata."""
    design_model_path = find_design_model_path(project_path)
    design_model, model_errors = load_design_model(str(design_model_path))
    if model_errors or design_model is None:
        raise ValueError("; ".join(model_errors or ["design_model missing"]))

    spaces = design_model.setdefault("spaces", {})
    previous = spaces.get(space_id, {}) if isinstance(spaces.get(space_id), dict) else {}
    space = project_space_payload(
        space_type=space_type,
        origin_x=origin_x,
        origin_y=origin_y,
        origin_z=origin_z,
        width=width,
        depth=depth,
        height=height,
    )
    preserved = {
        key: value
        for key, value in previous.items()
        if key not in {"type", "bounds", "center", "execution"}
    }
    spaces[space_id] = {**preserved, **space}

    metadata = design_model.setdefault("metadata", {})
    metadata["wall_thickness"] = float(wall_thickness)
    metadata["ceiling_height"] = float(height)
    design_model["updated_at"] = utc_now()
    mark_execution_sync_dirty(
        design_model,
        reason="space_bounds_changed",
        source="upsert_rectangular_space",
        details={"space_id": space_id},
    )

    saved, save_errors = save_design_model(str(design_model_path), design_model)
    if not saved:
        raise ValueError("; ".join(save_errors))

    return {
        "project_path": str(Path(project_path).expanduser().resolve()),
        "design_model_path": str(design_model_path),
        "space_id": space_id,
        "space": spaces[space_id],
    }


def isolate_rectangular_room_truth(
    project_path: str,
    *,
    space_id: str,
) -> dict[str, Any]:
    """Drop leftover CAD walls/openings so a room shell cannot replay a prior floorplan.

    Keeps only ``space_id`` in ``spaces``. Does not touch source_interpretation on disk.
    """
    design_model_path = find_design_model_path(project_path)
    design_model, model_errors = load_design_model(str(design_model_path))
    if model_errors or design_model is None:
        raise ValueError("; ".join(model_errors or ["design_model missing"]))

    spaces = design_model.get("spaces", {})
    target = spaces.get(space_id) if isinstance(spaces, dict) else None
    if not isinstance(target, dict):
        raise ValueError(f"space_id not found: {space_id}")

    prior_wall_count = len(design_model.get("walls") or {})
    prior_opening_count = len(design_model.get("openings") or {})
    design_model["spaces"] = {space_id: target}
    design_model["walls"] = {}
    design_model["openings"] = {}
    design_model["updated_at"] = utc_now()
    mark_execution_sync_dirty(
        design_model,
        reason="rectangular_room_isolated",
        source="isolate_rectangular_room_truth",
        details={
            "space_id": space_id,
            "cleared_walls": prior_wall_count,
            "cleared_openings": prior_opening_count,
        },
    )
    metadata = design_model.setdefault("metadata", {})
    for key in (
        "wall_layout_prepared",
        "geometry_qa",
        "execution_report",
        "generation_id",
    ):
        metadata.pop(key, None)

    saved, save_errors = save_design_model(str(design_model_path), design_model)
    if not saved:
        raise ValueError("; ".join(save_errors))

    return {
        "space_id": space_id,
        "cleared_walls": prior_wall_count,
        "cleared_openings": prior_opening_count,
    }


def build_and_execute_rectangular_space(
    project_path: str,
    *,
    space_id: str = "living_room",
    width: float,
    depth: float,
    height: float = 2400.0,
    origin_x: float = 0.0,
    origin_y: float = 0.0,
    origin_z: float = 0.0,
    space_type: str = "living_room",
    wall_thickness: float = 120.0,
    clean_before_execute: bool = True,
) -> dict[str, Any]:
    """Ensure project, write space into design_model, then execute that room only.

    Must not hydrate leftover ``source_interpretation`` CAD walls — a plain
    「画一个房间」must not rebuild the whole floorplan from a prior parse.
    """
    ensured = ensure_design_project(project_path)
    space = upsert_rectangular_space(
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
    )
    isolated = isolate_rectangular_room_truth(project_path, space_id=space_id)
    execution = execute_project_execution_plan(
        project_path,
        stop_on_error=True,
        allow_partial=False,
        clean_before_execute=clean_before_execute,
        clean_scope="managed",
        include_spaces=True,
        # Only the rectangular space shell — never replay CAD import walls.
        include_walls=False,
        include_openings=False,
        include_components=False,
        include_lighting=False,
        include_scene_info=False,
        hydrate_from_source_interpretation=False,
    )
    return {
        "ensured": ensured,
        "space": space,
        "isolated": isolated,
        "execution": execution,
        "path": "design_model",
    }
