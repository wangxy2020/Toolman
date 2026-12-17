"""Plan furniture and equipment. Missing height stays a 2D or placeholder record."""

from __future__ import annotations

from .sketchup_component_registry import lookup_component


def plan_objects(objects: list[dict]) -> dict:
    planned = []
    missing = []
    for item in objects:
        mapping = lookup_component(str(item.get("object_type") or "unknown_object"))
        height = item.get("height")
        if height is None and isinstance(item.get("dimensions"), dict):
            height = item["dimensions"].get("height")
        status = "ready"
        geometry_mode = "component"
        if mapping.get("mapping_status") == "component_needed":
            missing.append({"object_id": item.get("object_id") or item.get("id"), "object_type": item.get("object_type")})
            status = "review_required"
        if height is None:
            status = "incomplete"
            geometry_mode = "2d_contour" if item.get("geometry") else "placeholder_unconfirmed"
        planned.append(
            {
                "object_id": item.get("object_id") or item.get("id"),
                "room_id": item.get("room_id"),
                "object_type": item.get("object_type") or "unknown_object",
                "geometry": item.get("geometry") or item.get("bbox"),
                "dimensions": {
                    "width": item.get("width") or item.get("width_mm"),
                    "depth": item.get("depth") or item.get("depth_mm"),
                    "height": height,
                    "source": item.get("dimension_source") or item.get("source"),
                },
                "rotation": item.get("rotation") if item.get("rotation") is not None else item.get("rotation_deg"),
                "elevation": item.get("elevation"),
                "component_definition": mapping.get("component_path"),
                "material": None,
                "modeling_status": status,
                "geometry_mode": geometry_mode,
                "source": item.get("source"),
                "confidence": item.get("confidence"),
                "manually_verified": bool(item.get("manually_verified")),
            }
        )
    return {"objects": planned, "component_requests": missing, "models_created": False}
