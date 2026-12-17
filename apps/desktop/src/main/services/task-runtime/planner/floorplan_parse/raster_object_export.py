"""Prepare SketchUp-facing object records without creating unverified 3D models."""

from __future__ import annotations

from .raster_object_catalog import component_for


def export_objects(objects: list[dict]) -> dict:
    exported = []
    needed = []
    for item in objects:
        mapping = component_for(str(item.get("object_type") or ""))
        status = "review_required"
        if (
            item.get("geometry_type") in {"polygon", "circle"}
            and item.get("dimension_source") in {"cad_geometry", "calibrated_raster", "drawing_dimension", "manual_input"}
            and item.get("room_association") == "inside"
            and item.get("object_type") != "unknown_object"
            and item.get("height") is not None
        ):
            status = "ready"
        record = {
            "object_id": item.get("object_id"),
            "object_type": item.get("object_type"),
            "geometry_type": item.get("geometry_type"),
            "geometry": item.get("geometry"),
            "dimensions": {
                "width": item.get("width"),
                "depth": item.get("depth"),
                "height": item.get("height"),
                "width_px": item.get("width_px"),
                "depth_px": item.get("depth_px"),
                "source": item.get("dimension_source"),
                "units": item.get("units"),
            },
            "rotation": item.get("rotation"),
            "elevation": item.get("elevation"),
            "room_id": item.get("room_id"),
            "material_hint": None,
            "component_category": mapping["component_category"],
            "mapping_status": mapping["mapping_status"],
            "modeling_status": status,
            "confidence": item.get("confidence"),
            "source": item.get("source"),
        }
        item["modeling_status"] = status
        exported.append(record)
        if mapping["mapping_status"] == "component_needed":
            needed.append({"object_id": item.get("object_id"), "object_type": item.get("object_type")})
    return {"objects": exported, "component_requests": needed, "models_created": False}
