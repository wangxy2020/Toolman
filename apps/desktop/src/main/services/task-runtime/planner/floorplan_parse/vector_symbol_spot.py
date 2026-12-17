"""Label CAD primitives the way FloorPlanCAD panoptic symbol spotting does."""

from __future__ import annotations

from .floorplan_classes import FLOORPLANCAD_STUFF, FLOORPLANCAD_THINGS, classify_cad_text

PRIMITIVE_LIMIT = 20000
THING_GAP_MM = 400.0


def _points(geometry: dict) -> list[list[float]]:
    points = []
    for key in ("start", "end", "insert", "center"):
        value = geometry.get(key)
        if isinstance(value, list) and len(value) >= 2:
            points.append(value)
    for key in ("vertices", "samples"):
        for value in geometry.get(key) or []:
            if isinstance(value, list) and len(value) >= 2:
                points.append(value)
    return points


def _bbox(points: list[list[float]]) -> list[float] | None:
    if not points:
        return None
    xs = [float(point[0]) for point in points]
    ys = [float(point[1]) for point in points]
    return [min(xs), min(ys), max(xs), max(ys)]


def _gap(left: list[float], right: list[float]) -> float:
    dx = max(0.0, left[0] - right[2], right[0] - left[2])
    dy = max(0.0, left[1] - right[3], right[1] - left[3])
    return (dx * dx + dy * dy) ** 0.5


def _label(record: dict) -> str | None:
    geometry = record.get("geometry") if isinstance(record.get("geometry"), dict) else {}
    text = " ".join(
        str(part or "")
        for part in (
            record.get("layer"),
            geometry.get("name"),
            geometry.get("text"),
            " ".join(record.get("block_path") or []),
        )
    )
    return classify_cad_text(text)


def spot_cad_symbols(cad_graph: dict | None, cad_to_mm: float | None = None) -> dict:
    records = (cad_graph or {}).get("entities") if isinstance(cad_graph, dict) else []
    records = records if isinstance(records, list) else []
    scale = float(cad_to_mm or 1.0) or 1.0
    gap = THING_GAP_MM / scale
    primitives = []
    for record in records:
        if not isinstance(record, dict):
            continue
        geometry = record.get("geometry") if isinstance(record.get("geometry"), dict) else {}
        semantic = _label(record)
        primitives.append(
            {
                "entity_id": record.get("entity_id"),
                "entity_type": record.get("entity_type"),
                "layer": record.get("layer"),
                "semantic": semantic,
                "kind": "stuff" if semantic in FLOORPLANCAD_STUFF else ("thing" if semantic in FLOORPLANCAD_THINGS else None),
                "bbox": _bbox(_points(geometry)),
            }
        )

    things = []
    for label in FLOORPLANCAD_THINGS:
        members = [item for item in primitives if item["semantic"] == label and item.get("bbox")]
        parent = list(range(len(members)))

        def find(index: int) -> int:
            while parent[index] != index:
                parent[index] = parent[parent[index]]
                index = parent[index]
            return index

        for i, left in enumerate(members):
            for j in range(i + 1, len(members)):
                if _gap(left["bbox"], members[j]["bbox"]) <= gap:
                    parent[find(j)] = find(i)
        groups: dict[int, list[dict]] = {}
        for index, item in enumerate(members):
            groups.setdefault(find(index), []).append(item)
        for group_index, group in enumerate(groups.values(), start=1):
            instance_id = f"{label}_{group_index:03d}"
            boxes = [item["bbox"] for item in group]
            bbox = [
                min(box[0] for box in boxes),
                min(box[1] for box in boxes),
                max(box[2] for box in boxes),
                max(box[3] for box in boxes),
            ]
            for item in group:
                item["instance_id"] = instance_id
            things.append(
                {
                    "instance_id": instance_id,
                    "semantic": label,
                    "primitive_count": len(group),
                    "bbox": [round(value, 3) for value in bbox],
                }
            )

    stuff = {}
    for label in FLOORPLANCAD_STUFF:
        members = [item for item in primitives if item["semantic"] == label]
        stuff[label] = {"primitive_count": len(members)}

    labeled = sum(1 for item in primitives if item.get("semantic"))
    stored = primitives[:PRIMITIVE_LIMIT]
    return {
        "task": "floorplancad_panoptic_symbol_spotting",
        "weights_status": "not_bundled",
        "label_source": "cad_layer_block_text",
        "primitive_count": len(primitives),
        "labeled_count": labeled,
        "unlabeled_count": len(primitives) - labeled,
        "thing_instance_count": len(things),
        "stuff": stuff,
        "things": things,
        "primitives": stored,
        "primitives_truncated": len(primitives) > len(stored),
        "note": "按 FloorPlanCAD 的线段级全景符号任务给图元打语义和实例。类别来自图层、块名和文字。数据集权重未接入。",
    }
