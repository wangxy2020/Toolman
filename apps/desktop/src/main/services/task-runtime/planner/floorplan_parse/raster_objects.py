"""Run interior object recognition on one page and keep raw results."""

from __future__ import annotations

import json
import time
from pathlib import Path

from PIL import Image, ImageDraw

from .raster_mep_object_detection import split_mep_objects
from .raster_object_detection import detect_raster_objects
from .raster_object_export import export_objects
from .raster_object_fusion import cad_objects_from_graph, fuse_objects
from .raster_object_room_association import associate_rooms
from .raster_object_validation import validate_objects


def _overlay(page: dict, objects: list[dict], output: Path) -> str | None:
    source = (page.get("images") or {}).get("original") or (page.get("images") or {}).get("deskewed")
    if not source or not Path(source).is_file():
        return None
    with Image.open(source) as image:
        canvas = image.convert("RGB")
    draw = ImageDraw.Draw(canvas)
    for item in objects:
        bbox = item.get("bbox") or []
        if len(bbox) == 4:
            x0, y0, x1, y1 = (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3]))
            if x1 < x0:
                x0, x1 = x1, x0
            if y1 < y0:
                y0, y1 = y1, y0
            if x1 > x0 and y1 > y0:
                draw.rectangle((x0, y0, x1, y1), outline=(30, 90, 180), width=2)
        center = item.get("center") or []
        label = item.get("object_type") or "unknown_object"
        if len(center) >= 2:
            draw.text((center[0] + 2, center[1] + 2), str(label), fill=(20, 40, 120))
    output.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(output)
    return str(output)


def recognize_objects(page: dict, config: dict, cad_graph: dict | None = None) -> dict:
    started = time.perf_counter()
    geometry = page.get("geometry") or {}
    binary = (page.get("images") or {}).get("binary")
    if not binary or not Path(binary).is_file():
        return {"ok": False, "error": "缺少二值图，对象识别未执行", "objects": []}
    detected = detect_raster_objects(
        Path(binary),
        geometry.get("walls") or [],
        page.get("annotations") or [],
        page.get("transform") or {},
        config,
        page.get("scale") or {},
    )
    cad_objects = cad_objects_from_graph(cad_graph)
    fused = fuse_objects(cad_objects, detected["objects"])
    rooms = geometry.get("rooms") or []
    associate_rooms(fused["objects"], rooms, geometry.get("walls") or [])
    mep = split_mep_objects(fused["objects"])
    validation = validate_objects(fused["objects"], geometry.get("walls") or [], geometry.get("openings") or [], rooms)
    exported = export_objects(fused["objects"])
    page_dir = Path(page.get("output") or ".").parent
    result = {
        "ok": True,
        "objects": fused["objects"],
        "legends": detected.get("legends") or [],
        "conflicts": fused.get("conflicts") or [],
        "mep": mep,
        "validation": validation,
        "export": exported,
        "units": detected.get("units"),
        "room_geometry_reliable": bool(rooms) and all(room.get("closure_status") == "closed" for room in rooms),
        "elapsed_ms": int((time.perf_counter() - started) * 1000),
        "raw_preserved": True,
    }
    try:
        result["overlay"] = _overlay(page, fused["objects"], page_dir / "objects_overlay.png")
    except Exception as error:
        result["overlay"] = None
        result["overlay_error"] = str(error)
        result["ok"] = True
    raw_path = page_dir / "objects_raw.json"
    raw_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    result["raw_path"] = str(raw_path)
    return result


def apply_object_corrections(result: dict, corrections: list[dict]) -> dict:
    updated = json.loads(json.dumps(result))
    changes = []
    for correction in corrections:
        op = str(correction.get("op") or "")
        match = correction.get("match") if isinstance(correction.get("match"), dict) else {}
        values = correction.get("values") if isinstance(correction.get("values"), dict) else {}
        target = next((item for item in updated.get("objects") or [] if item.get("object_id") == match.get("object_id")), None)
        if op == "set_object" and target is not None:
            for key in ("object_type", "room_id", "rotation", "width", "depth", "height"):
                if key in values:
                    target[key] = values[key]
            target["manually_verified"] = True
            target["source"] = "manual_verified"
            changes.append({"op": op, "object_id": target.get("object_id"), "by": correction.get("by"), "reason": correction.get("reason"), "at": correction.get("at")})
        elif op == "remove_object":
            before = len(updated.get("objects") or [])
            updated["objects"] = [item for item in updated.get("objects") or [] if item.get("object_id") != match.get("object_id")]
            changes.append({"op": op, "object_id": match.get("object_id"), "removed": before - len(updated["objects"])})
    updated["manual_changes"] = changes
    return updated


def attach_cad_objects(interpretation: dict, cad_graph: dict | None) -> dict:
    objects = cad_objects_from_graph(cad_graph)
    rooms = interpretation.get("rooms") or []
    associate_rooms(objects, rooms, interpretation.get("walls") or [])
    interpretation["interior_objects"] = objects
    interpretation["interior_object_export"] = export_objects(objects)
    interpretation["interior_object_note"] = "CAD 对象使用块内几何范围。房间没有闭合多边形时，room_id 保持空。"
    return interpretation
