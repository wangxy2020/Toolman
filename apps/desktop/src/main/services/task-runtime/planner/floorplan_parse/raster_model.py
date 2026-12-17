"""Unified raster document that stays compatible with source_interpretation."""

from __future__ import annotations


def empty_interpretation() -> dict:
    return {
        "version": "1.1",
        "import_id": "import_001",
        "strategy": "raster_inventory_only",
        "parse_level": "ocr_inventory",
        "modeling_allowed": False,
        "needs_vision": True,
        "revision": 1,
        "locked": False,
        "source": {
            "source_type": "raster",
            "provenance": {
                "origin": "ocr_extracted",
                "stage": "toolman_raster_inventory",
                "rich_geometry_available": False,
            },
        },
        "walls": [],
        "openings": [],
        "rooms": [],
        "furniture": [],
        "modeling_coverage": {
            "walls": "none",
            "rooms": "ocr_text_only",
            "furniture": "ocr_text_only",
            "hosted_openings": False,
            "room_polygons": False,
            "complete_interior_model": False,
            "note": "OCR 文字和坐标不等于墙段几何；必须视觉读图补全后才能落模。",
        },
    }


def page_document(source: str, page: dict) -> dict:
    scale = page.get("scale") or {}
    return {
        "source": {
            "path": source,
            "page_count": page.get("page_count"),
        },
        "page": {
            "page_index": page.get("page"),
            "width": page.get("page_width") or page.get("width"),
            "height": page.get("page_height") or page.get("height"),
            "render_dpi": page.get("render_dpi"),
            "status": page.get("parse_status"),
            "elapsed_ms": page.get("elapsed_ms"),
            "error": page.get("error"),
            "output": page.get("output"),
        },
        "image": page.get("images") or {},
        "coordinate_system": {
            "name": "page_pixels",
            "origin": "top_left",
            "units": "px",
            "transform": page.get("transform"),
        },
        "scale": scale,
        "tiles": page.get("tiles") or [],
        "annotations": page.get("annotations") or [],
        "preprocessing": page.get("preprocessing") or [],
        "quality": page.get("quality") or {},
        "geometry": {
            "wall_count": len((page.get("geometry") or {}).get("walls") or []),
            "opening_count": len((page.get("geometry") or {}).get("openings") or []),
            "room_count": len((page.get("geometry") or {}).get("rooms") or []),
            "units": (page.get("geometry") or {}).get("units"),
            "overlay": (page.get("geometry") or {}).get("overlay"),
            "validation": (page.get("geometry") or {}).get("validation"),
        },
        "objects": {
            "count": len((page.get("objects") or {}).get("objects") or []),
            "units": (page.get("objects") or {}).get("units"),
            "overlay": (page.get("objects") or {}).get("overlay"),
            "room_geometry_reliable": (page.get("objects") or {}).get("room_geometry_reliable"),
        },
        "provenance": {
            "stage": "phase2b_raster_geometry",
            "geometry_recognition": bool((page.get("quality") or {}).get("geometry_recognition")),
            "resumed": bool(page.get("resumed")),
        },
    }


def attach_compatibility(interpretation: dict, vision: dict) -> dict:
    interpretation["vision"] = vision
    interpretation["annotations"] = vision.get("annotations") or []
    interpretation["ocr_items"] = vision.get("annotations") or []
    interpretation["scale_calibration"] = vision.get("scale") or {}
    interpretation["needs_vision"] = True
    if not interpretation.get("walls"):
        interpretation["modeling_allowed"] = False
    return interpretation
