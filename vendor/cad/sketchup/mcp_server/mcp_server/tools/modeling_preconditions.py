"""Shared modeling gate for import, execute, and the D-stage plan."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from mcp_server.resources.project_files import work_file


def _load(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return loaded if isinstance(loaded, dict) else {}


def _confirmed(project: Path, interpretation: dict[str, Any]) -> bool:
    if interpretation.get("confirmed") is True or interpretation.get("user_confirmed") is True:
        return True
    confirmation = _load(work_file(project, "modeling_confirmation.json"))
    return confirmation.get("confirmed") is True


def _height_source(interpretation: dict[str, Any], project: Path) -> dict[str, Any]:
    heights = _load(work_file(project, "project_heights.json"))
    if heights.get("confirmed") is True and isinstance(heights.get("wall_height"), (int, float)) and heights["wall_height"] > 0:
        return {"value": float(heights["wall_height"]), "source": "project_configuration", "confirmed": True}
    if isinstance(interpretation.get("height_mm"), (int, float)) and interpretation["height_mm"] > 0:
        source = str(interpretation.get("height_source") or "drawing_dimension")
        if source in {"drawing_dimension", "CAD_geometry", "manual_input", "project_configuration"}:
            return {"value": float(interpretation["height_mm"]), "source": source, "confirmed": True}
    rooms = interpretation.get("rooms") if isinstance(interpretation.get("rooms"), list) else []
    ceilings = [
        float(room["ceiling_mm"])
        for room in rooms
        if isinstance(room, dict) and isinstance(room.get("ceiling_mm"), (int, float)) and float(room["ceiling_mm"]) > 0
    ]
    if ceilings and len(set(ceilings)) == 1:
        return {"value": ceilings[0], "source": "drawing_dimension", "confirmed": True}
    model = _load(project / "design_model.json")
    metadata = model.get("metadata") if isinstance(model.get("metadata"), dict) else {}
    ceiling = metadata.get("ceiling_height")
    if isinstance(ceiling, (int, float)) and ceiling > 0:
        return {"value": float(ceiling), "source": "drawing_dimension", "confirmed": True}
    return {"value": None, "source": "unknown", "confirmed": False}


def object_permission(kind: str, item: dict[str, Any]) -> dict[str, Any]:
    reasons: list[str] = []
    missing: list[str] = []
    status = "ready"
    if kind == "wall":
        if not item.get("path") and not item.get("centerline"):
            status = "blocked"
            reasons.append("missing_geometry")
        if item.get("thickness") is None:
            missing.append("thickness")
            status = "blocked" if status != "blocked" else status
        if item.get("height") is None:
            missing.append("height")
            if status == "ready":
                status = "partial"
            reasons.append("wall_height_unknown")
    elif kind == "opening":
        if not (item.get("host_wall") or item.get("host_wall_id")):
            status = "review_required"
            reasons.append("host_wall_missing")
        if item.get("width") is None:
            missing.append("width")
            status = "review_required"
        if item.get("height") is None:
            missing.append("height")
            if status == "ready":
                status = "partial"
            reasons.append("opening_height_unknown")
    elif kind == "room":
        polygon = item.get("polygon") or item.get("boundary") or item.get("footprint")
        if not isinstance(polygon, list) or len(polygon) < 3 or item.get("closure_status") in {"incomplete", "unresolved", "open_space"}:
            status = "partial"
            reasons.append("room_boundary_incomplete")
            missing.append("boundary")
    elif kind == "object":
        if item.get("height") is None and (item.get("dimensions") or {}).get("height") is None:
            missing.append("height")
            status = "partial"
            reasons.append("object_height_unknown")
        if item.get("room_id") is None and item.get("room_association") in {None, "unresolved", "ambiguous"}:
            if status == "ready":
                status = "review_required"
            reasons.append("room_unresolved")
    return {
        "modeling_status": status,
        "blocking_reasons": reasons,
        "missing_dimensions": missing,
        "dimension_source": item.get("dimension_source") or item.get("height_source") or item.get("width_source"),
        "quality_check_result": "pass" if status == "ready" else status,
    }


def _generated_preview_source(project: Path, interpretation: dict[str, Any]) -> bool:
    parse = _load(work_file(project, "floorplan_parse.json"))
    source = interpretation.get("source") if isinstance(interpretation.get("source"), dict) else {}
    vision = interpretation.get("vision") if isinstance(interpretation.get("vision"), dict) else {}
    vision_source = vision.get("source") if isinstance(vision.get("source"), dict) else {}
    files = vision_source.get("files") if isinstance(vision_source.get("files"), list) else []
    text = " ".join(
        str(value)
        for value in (parse.get("source_file"), source.get("path"), source.get("source_file"), *files)
        if value
    )
    return "su_phases" in text or "floorplan_wall_overlay" in text


def _design_model_ready(project: Path) -> bool:
    index = _load(project / "design_model.json")
    metadata = index.get("metadata") if isinstance(index.get("metadata"), dict) else {}
    qa = metadata.get("geometry_qa") if isinstance(metadata.get("geometry_qa"), dict) else {}
    architecture = _load(project / "design_architecture.json")
    walls = architecture.get("walls") if isinstance(architecture.get("walls"), dict) else index.get("walls")
    return isinstance(walls, dict) and len(walls) > 0 and qa.get("passed") is True


def validate_modeling_preconditions(
    project_path: str | Path,
    interpretation: dict[str, Any] | None = None,
    *,
    require_confirmation: bool = True,
) -> dict[str, Any]:
    project = Path(project_path).expanduser().resolve()
    loaded = interpretation if isinstance(interpretation, dict) else _load(work_file(project, "source_interpretation.json"))
    quality = _load(work_file(project, "building_model_quality.json"))
    status = str(quality.get("validation_status") or loaded.get("modeling_status") or "")
    scale = loaded.get("scale_calibration") if isinstance(loaded.get("scale_calibration"), dict) else {}
    source_type = str(((loaded.get("source") or {}).get("source_type")) or "")
    scale_ok = source_type != "raster" or bool(scale.get("usable_for_engineering_mm"))
    height = _height_source(loaded, project)
    confirmed = _confirmed(project, loaded)
    walls = loaded.get("walls") if isinstance(loaded.get("walls"), list) else []
    openings = loaded.get("openings") if isinstance(loaded.get("openings"), list) else []
    rooms = loaded.get("rooms") if isinstance(loaded.get("rooms"), list) else []
    objects = loaded.get("interior_objects") if isinstance(loaded.get("interior_objects"), list) else loaded.get("furniture") or []
    permissions = {
        "walls": [object_permission("wall", item) | {"id": item.get("wall_id")} for item in walls if isinstance(item, dict)],
        "openings": [object_permission("opening", item) | {"id": item.get("opening_id")} for item in openings if isinstance(item, dict)],
        "rooms": [object_permission("room", item) | {"id": item.get("id") or item.get("name")} for item in rooms if isinstance(item, dict)],
        "objects": [object_permission("object", item) | {"id": item.get("object_id") or item.get("id")} for item in objects if isinstance(item, dict)],
    }
    locked = bool(loaded.get("locked")) or any(isinstance(wall, dict) and wall.get("locked") for wall in walls)
    reasons = []
    if require_confirmation and loaded and not confirmed:
        reasons.append("user_confirmation_missing")
    if loaded and not scale_ok:
        reasons.append("scale_unreliable")
    if status == "blocked":
        reasons.append("quality_blocked")
    if status == "review_required":
        reasons.append("review_required")
    if height["value"] is None and walls:
        reasons.append("wall_height_unknown")
    if any(item.get("modeling_status") != "ready" for item in permissions["rooms"]) and rooms:
        reasons.append("room_geometry_incomplete")
    conflicts = loaded.get("conflicts") or quality.get("unresolved_issues") or []
    if conflicts and status == "blocked":
        reasons.append("unresolved_conflicts")
    allowed_status = status or ("review_required" if loaded or quality else "")
    hard = []
    if require_confirmation and (loaded or quality) and not confirmed:
        hard.append("user_confirmation_missing")
    if loaded and not scale_ok:
        hard.append("scale_unreliable")
    if allowed_status == "blocked":
        hard.append("quality_blocked")
    if allowed_status == "review_required" and not confirmed:
        hard.append("review_required")
    legacy = not loaded and not quality
    execute = legacy or (not hard and allowed_status in {"ready", "partial", "review_required"})
    # Once the user asked for modeling, design_model is the truth to build. Parse
    # doubts stay in `reasons` for the agent; they do not refuse the build.
    if not execute and confirmed and _design_model_ready(project):
        execute = True
        hard = []
        if _generated_preview_source(project, loaded):
            reasons = [reason for reason in reasons if reason not in {"scale_unreliable", "quality_blocked", "unresolved_conflicts"}]
    partial_only = allowed_status == "partial" or any(
        item.get("modeling_status") != "ready"
        for group in permissions.values()
        for item in group
    )
    return {
        "validation_status": allowed_status or "legacy",
        "execute_allowed": execute,
        "partial_only": partial_only,
        "reasons": reasons,
        "user_confirmed": confirmed,
        "scale_ok": scale_ok if loaded else True,
        "wall_height": height,
        "locked_present": locked,
        "object_permissions": permissions,
        "sketchup_verified": False,
    }


def modeling_gate_block(project_path: str | Path) -> dict[str, Any] | None:
    """Return a refusal when gated project files exist and modeling is not allowed."""
    project = Path(project_path).expanduser().resolve()
    interpretation = work_file(project, "source_interpretation.json")
    quality = work_file(project, "building_model_quality.json")
    preconditions = validate_modeling_preconditions(project, require_confirmation=True)
    if (interpretation.is_file() or quality.is_file()) and not preconditions.get("execute_allowed"):
        return {
            "status": "not_executed",
            "reason": "modeling preconditions failed",
            "modeling_preconditions": preconditions,
            "sketchup_verified": False,
        }
    return None
