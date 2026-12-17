"""Map parsed types to existing SketchUp component categories. Missing stays reported."""

from __future__ import annotations

REGISTRY = {
    "exterior_wall": {"component_type": "wall", "component_path": None, "fallback_geometry": "extruded_footprint"},
    "interior_wall": {"component_type": "wall", "component_path": None, "fallback_geometry": "extruded_footprint"},
    "partition_wall": {"component_type": "wall", "component_path": None, "fallback_geometry": "extruded_footprint"},
    "unknown_wall": {"component_type": "wall", "component_path": None, "fallback_geometry": "extruded_footprint"},
    "door": {"component_type": "door", "component_path": "Openings/Door", "fallback_geometry": "opening_cut"},
    "sliding_door": {"component_type": "door", "component_path": "Openings/SlidingDoor", "fallback_geometry": "opening_cut"},
    "window": {"component_type": "window", "component_path": "Openings/Window", "fallback_geometry": "opening_cut"},
    "floor_slab": {"component_type": "slab", "component_path": None, "fallback_geometry": "room_contour_slab"},
    "ceiling": {"component_type": "ceiling", "component_path": None, "fallback_geometry": "room_contour_ceiling"},
    "bed": {"component_type": "furniture", "component_path": "Furniture/Bed", "fallback_geometry": "placeholder_or_2d"},
    "wardrobe": {"component_type": "furniture", "component_path": "Furniture/Wardrobe", "fallback_geometry": "placeholder_or_2d"},
    "sofa": {"component_type": "furniture", "component_path": "Furniture/Sofa", "fallback_geometry": "placeholder_or_2d"},
    "dining_table": {"component_type": "furniture", "component_path": "Furniture/DiningTable", "fallback_geometry": "placeholder_or_2d"},
    "desk": {"component_type": "furniture", "component_path": "Furniture/Desk", "fallback_geometry": "placeholder_or_2d"},
    "cabinet": {"component_type": "furniture", "component_path": "Furniture/Cabinet", "fallback_geometry": "placeholder_or_2d"},
    "toilet": {"component_type": "sanitary", "component_path": "Sanitary/Toilet", "fallback_geometry": "placeholder_or_2d"},
    "washbasin": {"component_type": "sanitary", "component_path": "Sanitary/Washbasin", "fallback_geometry": "placeholder_or_2d"},
    "bathtub": {"component_type": "sanitary", "component_path": "Sanitary/Bathtub", "fallback_geometry": "placeholder_or_2d"},
    "shower": {"component_type": "sanitary", "component_path": "Sanitary/Shower", "fallback_geometry": "placeholder_or_2d"},
    "refrigerator": {"component_type": "kitchen", "component_path": "Kitchen/Refrigerator", "fallback_geometry": "placeholder_or_2d"},
    "cooker": {"component_type": "kitchen", "component_path": "Kitchen/Cooker", "fallback_geometry": "placeholder_or_2d"},
    "indoor_unit": {"component_type": "hvac", "component_path": "HVAC/IndoorUnit", "fallback_geometry": "placeholder_or_2d"},
    "light_fixture": {"component_type": "electrical", "component_path": "Electrical/Light", "fallback_geometry": "placeholder_or_2d"},
    "distribution_board": {"component_type": "electrical", "component_path": "Electrical/Panel", "fallback_geometry": "placeholder_or_2d"},
}


def lookup_component(object_type: str) -> dict:
    mapped = REGISTRY.get(object_type)
    if mapped is None:
        return {
            "object_type": object_type,
            "component_type": "unknown",
            "component_path": None,
            "mapping_status": "component_needed",
            "fallback_geometry": "placeholder_or_2d",
            "default_dimensions": None,
        }
    return {
        "object_type": object_type,
        **mapped,
        "mapping_status": "mapped" if mapped.get("component_path") or mapped.get("fallback_geometry") else "component_needed",
        "default_dimensions": None,
        "material": None,
        "insertion_point": "center",
        "rotation_rule": "drawing_rotation_or_unconfirmed",
        "scaling_rule": "use_sourced_dimensions_only",
        "origin_rule": "building_mm",
    }
