"""Walk layouts, blocks, and nested inserts into world-coordinate records."""

from __future__ import annotations


def _point(value) -> list[float] | None:
    try:
        return [round(float(value.x), 4), round(float(value.y), 4), round(float(getattr(value, "z", 0.0) or 0.0), 4)]
    except Exception:
        return None


def _matrix_values(matrix) -> list[float]:
    try:
        return [round(float(value), 6) for value in matrix]
    except Exception:
        return []


def _apply(matrix, point: list[float] | None) -> list[float] | None:
    if point is None:
        return None
    if matrix is None:
        return point
    try:
        moved = matrix.transform((point[0], point[1], point[2] if len(point) > 2 else 0.0))
        return [round(float(moved.x), 4), round(float(moved.y), 4), round(float(moved.z), 4)]
    except Exception:
        return point


def _polyline_geometry(entity, matrix) -> dict:
    vertices = []
    bulges = []
    if entity.dxftype() == "LWPOLYLINE":
        for point in entity.get_points("xyb"):
            vertices.append(_apply(matrix, [round(float(point[0]), 4), round(float(point[1]), 4), 0.0]))
            bulges.append(round(float(point[2]), 6))
    else:
        for vertex in entity.vertices:
            location = vertex.dxf.location
            vertices.append(_apply(matrix, _point(location)))
            bulges.append(round(float(getattr(vertex.dxf, "bulge", 0.0) or 0.0), 6))
    samples = []
    try:
        for part in entity.virtual_entities():
            if part.dxftype() == "LINE":
                samples.append({"type": "LINE", "start": _apply(matrix, _point(part.dxf.start)), "end": _apply(matrix, _point(part.dxf.end))})
            elif part.dxftype() == "ARC":
                samples.append(
                    {
                        "type": "ARC",
                        "center": _apply(matrix, _point(part.dxf.center)),
                        "radius": round(float(part.dxf.radius), 4),
                        "start_angle": round(float(part.dxf.start_angle), 4),
                        "end_angle": round(float(part.dxf.end_angle), 4),
                    }
                )
    except Exception:
        samples = []
    return {"vertices": [item for item in vertices if item is not None], "bulges": bulges, "segments": samples}


def _curve_samples(entity, kind: str, matrix) -> dict:
    geometry = {"type": kind}
    try:
        if kind == "ARC":
            geometry.update(
                {
                    "center": _apply(matrix, _point(entity.dxf.center)),
                    "radius": round(float(entity.dxf.radius), 4),
                    "start_angle": round(float(entity.dxf.start_angle), 4),
                    "end_angle": round(float(entity.dxf.end_angle), 4),
                }
            )
        elif kind == "CIRCLE":
            geometry.update({"center": _apply(matrix, _point(entity.dxf.center)), "radius": round(float(entity.dxf.radius), 4)})
        points = []
        if hasattr(entity, "flattening"):
            points = [_apply(matrix, _point(point)) for point in entity.flattening(0.5)]
        geometry["samples"] = [point for point in points if point is not None]
        geometry["parse_status"] = "ok" if geometry["samples"] or kind in {"ARC", "CIRCLE"} else "degraded"
    except Exception as error:
        geometry["parse_status"] = "degraded"
        geometry["warning"] = str(error)
    return geometry


def _geometry(entity, matrix) -> tuple[dict, str, list[str]]:
    kind = entity.dxftype()
    warnings: list[str] = []
    try:
        if kind == "LINE":
            return {"start": _apply(matrix, _point(entity.dxf.start)), "end": _apply(matrix, _point(entity.dxf.end))}, "ok", warnings
        if kind in {"LWPOLYLINE", "POLYLINE"}:
            return _polyline_geometry(entity, matrix), "ok", warnings
        if kind in {"ARC", "CIRCLE", "SPLINE", "ELLIPSE"}:
            geometry = _curve_samples(entity, kind, matrix)
            status = str(geometry.pop("parse_status", "ok"))
            if geometry.get("warning"):
                warnings.append(str(geometry["warning"]))
            return geometry, status, warnings
        if kind in {"TEXT", "MTEXT", "ATTRIB"}:
            text = entity.plain_text() if hasattr(entity, "plain_text") else str(getattr(entity.dxf, "text", "") or "")
            insert = getattr(entity.dxf, "insert", None)
            return {"text": text, "insert": _apply(matrix, _point(insert) if insert is not None else None)}, "ok", warnings
        if kind == "INSERT":
            return {"name": str(entity.dxf.name), "insert": _apply(matrix, _point(entity.dxf.insert))}, "ok", warnings
        return {"type": kind}, "unsupported", [f"{kind} 未展开为建模几何"]
    except Exception as error:
        return {"type": kind}, "failed", [str(error)]


def _handle(entity) -> str:
    try:
        return str(entity.dxf.handle or "")
    except Exception:
        return ""


def _record(entity, layout_name: str, block_path: list[str], entity_id: str, matrix) -> dict:
    geometry, status, warnings = _geometry(entity, matrix)
    return {
        "entity_id": entity_id,
        "entity_handle": _handle(entity),
        "entity_type": entity.dxftype(),
        "layer": str(getattr(entity.dxf, "layer", "") or ""),
        "layout_name": layout_name,
        "block_path": list(block_path),
        "transform": _matrix_values(matrix) if matrix is not None else [],
        "geometry": geometry,
        "source_coordinate_system": "world",
        "parse_status": status,
        "warnings": warnings,
    }


def _xref_warning(doc, block_name: str) -> str | None:
    try:
        block = doc.blocks.get(block_name)
    except Exception:
        return f"块 {block_name} 无法读取"
    if block is None:
        return f"块 {block_name} 不存在"
    flags = int(getattr(block.block.dxf, "flags", 0) or 0)
    if flags & 4 or flags & 8:
        xref_path = str(getattr(block.block.dxf, "xref_path", "") or "")
        return f"外部参照 {block_name} 未解析，路径 {xref_path or '未知'}"
    return None


def _block_entities(doc, name: str, cache: dict) -> list:
    if name in cache:
        return cache[name]
    try:
        block = doc.blocks.get(name)
        entities = list(block) if block is not None else []
    except Exception:
        entities = []
    cache[name] = entities
    return entities


def collect_cad_entities(doc) -> dict:
    records: list[dict] = []
    warnings: list[str] = []
    flattened = []
    block_cache: dict[str, list] = {}

    def walk(entities, layout_name: str, block_path: list[str], matrix, depth: int, collect_flat: bool) -> None:
        for entity in entities:
            entity_id = f"{layout_name}:{len(records) + 1}"
            record = _record(entity, layout_name, block_path, entity_id, matrix)
            records.append(record)
            warnings.extend(record["warnings"])
            if entity.dxftype() != "INSERT":
                if collect_flat and block_path:
                    flattened.append(entity)
                continue
            for attrib in list(getattr(entity, "attribs", []) or []):
                walk([attrib], layout_name, block_path, matrix, depth, False)
            name = str(getattr(entity.dxf, "name", "") or "")
            xref = _xref_warning(doc, name)
            if xref:
                record["parse_status"] = "xref_unavailable"
                record["warnings"].append(xref)
                warnings.append(xref)
                continue
            if depth >= 8:
                warnings.append(f"块 {name} 嵌套超过 8 层，停止展开")
                continue
            _block_entities(doc, name, block_cache)
            try:
                children = list(entity.virtual_entities())
            except Exception as error:
                message = f"块 {name} 展开失败：{error}"
                record["parse_status"] = "failed"
                record["warnings"].append(message)
                warnings.append(message)
                continue
            walk(children, layout_name, [*block_path, name], None, depth + 1, collect_flat)

    model_name = str(getattr(doc.modelspace(), "name", "") or "Model")
    for layout in doc.layouts:
        layout_name = str(getattr(layout, "name", "") or "Model")
        collect_flat = layout_name == model_name or layout_name.lower() in {"model", "modelspace"}
        try:
            walk(layout, layout_name, [], None, 0, collect_flat)
        except Exception as error:
            warnings.append(f"布局 {layout_name} 读取失败：{error}")

    return {
        "entities": records,
        "warnings": warnings,
        "flattened_entities": flattened,
        "block_definition_count": len(block_cache),
        "entity_count": len(records),
    }
