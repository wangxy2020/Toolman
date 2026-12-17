"""Assemble a BuildingModel from the fused parse result."""

from __future__ import annotations

from .building_geometry_fusion import coordinate_frame, fuse_building_sources, stable_id
from .building_geometry_repair import repair_building
from .building_model_quality import assess_building_quality
from .sketchup_floor_builder import plan_floors
from .sketchup_object_builder import plan_objects
from .sketchup_opening_builder import plan_openings
from .sketchup_wall_builder import plan_walls


def _wall3d(wall: dict, floor_id: str) -> dict:
    wall_id = wall.get("wall_id") or stable_id("wall", {"path": wall.get("path"), "thickness": wall.get("thickness")})
    return {
        **wall,
        "wall_id": wall_id,
        "floor_id": floor_id,
        "centerline": wall.get("path") or wall.get("centerline"),
        "height": wall.get("height"),
        "base_elevation": 0.0,
        "top_elevation": wall.get("height"),
        "wall_type": wall.get("wall_type") or "unknown_wall",
        "material": wall.get("material"),
        "modeling_status": "pending",
        "source": wall.get("source") or wall.get("origin"),
        "confidence": wall.get("confidence"),
        "manually_verified": bool(wall.get("manually_verified") or wall.get("locked")),
    }


def build_building_model(interpretation: dict) -> dict:
    fused = fuse_building_sources(interpretation)
    repaired = repair_building(fused)
    frame = coordinate_frame({**interpretation, "walls": repaired["walls"] or interpretation.get("walls") or []})
    floor_id = "floor_01"
    source = str(interpretation.get("height_source") or "")
    height = interpretation.get("height_mm") if source in {"drawing_dimension", "CAD_geometry", "manual_input", "project_configuration"} else None
    walls = [_wall3d(wall, floor_id) for wall in repaired["walls"]]
    openings = plan_openings(repaired["openings"], walls)
    rooms = plan_floors(repaired["rooms"], floor_id, 50.0 if frame.get("units") == "mm" else None)
    objects = plan_objects(repaired["objects"])
    wall_plan = plan_walls(walls, repaired["openings"], floor_id)
    model = {
        "building_id": stable_id("building", {"source": (interpretation.get("source") or {}), "walls": [wall.get("wall_id") for wall in walls]}),
        "name": "parsed_building",
        "coordinate_system": frame,
        "units": frame.get("units"),
        "scale": interpretation.get("scale_calibration") or interpretation.get("scale"),
        "source_files": ((interpretation.get("source") or {}).get("files")) or [],
        "modeling_status": "pending",
        "conflicts": fused.get("conflicts") or [],
        "repairs": repaired.get("repairs") or [],
        "floors": [
            {
                "floor_id": floor_id,
                "floor_name": "Floor_01",
                "elevation": 0.0,
                "floor_height": height,
                "wall_height": height,
                "slab_thickness": 50.0 if frame.get("units") == "mm" else None,
                "rooms": rooms["rooms"],
                "omitted_rooms": rooms.get("omitted_rooms") or [],
                "walls": wall_plan["walls"],
                "openings": openings["openings"],
                "objects": objects["objects"],
            }
        ],
        "organization": {
            "root": "Building/Floor_01",
            "structure": ["Walls", "Columns", "Beams", "Slabs"],
            "openings": ["Doors", "Windows"],
            "rooms": [room.get("room_id") for room in rooms["rooms"]],
            "objects": ["Furniture", "Sanitary", "Kitchen", "Electrical", "HVAC", "Plumbing"],
            "reference": "Reference",
            "qa": "QA_Issues",
            "existing_layers": {"floors": "01_结构", "ceilings": "Ceilings"},
        },
        "component_requests": objects["component_requests"],
        "builder_issues": wall_plan["issues"] + openings["issues"] + rooms["issues"],
        "sketchup_verified": False,
    }
    quality = assess_building_quality(model)
    model["quality"] = quality
    model["modeling_status"] = quality["validation_status"]
    _attach_permissions(model)
    return model


def _attach_permissions(model: dict) -> None:
    floor = (model.get("floors") or [{}])[0]
    for kind, items, id_key in (
        ("wall", floor.get("walls") or [], "wall_id"),
        ("opening", floor.get("openings") or [], "opening_id"),
        ("room", floor.get("rooms") or [], "room_id"),
        ("object", floor.get("objects") or [], "object_id"),
    ):
        for item in items:
            permission = _permission(kind, item)
            current = item.get("modeling_status")
            if current in {None, "pending", "ready"}:
                item["modeling_status"] = permission["modeling_status"]
            elif permission["modeling_status"] == "blocked":
                item["modeling_status"] = "blocked"
            item["blocking_reasons"] = permission["blocking_reasons"]
            item["missing_dimensions"] = permission["missing_dimensions"]
            item["dimension_source"] = permission["dimension_source"]
            item["quality_check_result"] = permission["quality_check_result"]
            item.setdefault("id", item.get(id_key))


def _permission(kind: str, item: dict) -> dict:
    reasons = []
    missing = []
    status = "ready"
    if kind == "wall":
        if not (item.get("centerline") or item.get("path")):
            status = "blocked"
            reasons.append("missing_geometry")
        if item.get("height") is None:
            missing.append("height")
            status = "partial" if status == "ready" else status
            reasons.append("wall_height_unknown")
    elif kind == "opening":
        if not item.get("host_wall_id"):
            status = "review_required"
            reasons.append("host_wall_missing")
        if item.get("height") is None:
            missing.append("height")
            status = "partial" if status == "ready" else status
            reasons.append("opening_height_unknown")
    elif kind == "room":
        if len(item.get("boundary") or []) < 3:
            status = "partial"
            missing.append("boundary")
            reasons.append("room_boundary_incomplete")
    elif kind == "object" and (item.get("dimensions") or {}).get("height") is None:
        status = "partial"
        missing.append("height")
        reasons.append("object_height_unknown")
    if item.get("modeling_status") == "review_required":
        status = "review_required"
    return {
        "modeling_status": status,
        "blocking_reasons": reasons,
        "missing_dimensions": missing,
        "dimension_source": item.get("source") or item.get("dimension_source"),
        "quality_check_result": "pass" if status == "ready" else status,
    }


def modeling_plan(model: dict) -> dict:
    status = model.get("modeling_status")
    steps = []
    if status == "blocked" or not (model.get("coordinate_system") or {}).get("sketchUp_ready"):
        return {
            "confirmation_required": True,
            "execute": False,
            "reason": "坐标系或几何门禁未通过，不生成三维建模步骤",
            "steps": [],
            "sketchup_verified": False,
        }
    floor = model["floors"][0]
    for wall in floor.get("walls") or []:
        if wall.get("modeling_status") != "ready" or not wall.get("operation"):
            continue
        path = wall.get("centerline") or []
        if len(path) < 2:
            continue
        steps.append(
            {
                "tool": wall["operation"],
                "wall_id": wall.get("wall_id"),
                "start": path[0],
                "end": path[-1],
                "height": wall.get("height"),
                "thickness": wall.get("thickness"),
                "openings": wall.get("openings") or [],
                "group": "Building/Floor_01/Structure/Walls",
            }
        )
    for room in floor.get("rooms") or []:
        if room.get("modeling_status") != "ready":
            continue
        steps.append(
            {
                "tool": "create_line+push_pull",
                "room_id": room.get("room_id"),
                "points": room.get("boundary"),
                "thickness": room.get("thickness_mm"),
                "direction": "down",
                "layer": "01_结构",
                "group": "Building/Floor_01/Rooms",
            }
        )
    return {
        "confirmation_required": True,
        "execute": False,
        "reason": "建模步骤已准备，须用户确认后才可由现有 SketchUp 流程执行",
        "preferred_entry": "import_floorplan_to_model + execute_project_model",
        "steps": steps,
        "sketchup_verified": False,
    }
