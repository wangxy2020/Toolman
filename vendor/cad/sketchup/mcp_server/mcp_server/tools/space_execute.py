"""One-shot rectangular space → design_model → bridge execute."""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mcp_server.project_init import init_project
from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.resources.project_files import find_design_model_path
from mcp_server.tools.project_executor import execute_project_execution_plan

SPACE_TYPES = {
    "bathroom",
    "bedroom",
    "kitchen",
    "living",
    "dining",
    "office",
    "hallway",
    "other",
}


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
    if space_type not in SPACE_TYPES:
        raise ValueError(f"space_type must be one of: {', '.join(sorted(SPACE_TYPES))}")
    if width <= 0 or depth <= 0 or height <= 0:
        raise ValueError("space width, depth, and height must be positive.")

    minimum = [float(origin_x), float(origin_y), float(origin_z)]
    maximum = [
        float(origin_x) + float(width),
        float(origin_y) + float(depth),
        float(origin_z) + float(height),
    ]
    return {
        "type": space_type,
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
    space_type: str = "living",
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
    space_type: str = "living",
    wall_thickness: float = 120.0,
    clean_before_execute: bool = False,
) -> dict[str, Any]:
    """Ensure project, write space into design_model, then execute_project_model."""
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
    execution = execute_project_execution_plan(
        project_path,
        stop_on_error=True,
        allow_partial=False,
        clean_before_execute=clean_before_execute,
        clean_scope="managed",
        include_spaces=True,
        include_walls=True,
        include_openings=True,
        include_components=False,
        include_lighting=False,
        include_scene_info=False,
    )
    return {
        "ensured": ensured,
        "space": space,
        "execution": execution,
        "path": "design_model",
    }
