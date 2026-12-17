"""Reconcile the live SketchUp scene with design_model truth.

Name-based: execute_project_model names every wall/floor/component, and
``query_entities`` returns Outliner names with bounding boxes, so the check
works without a dedicated bridge operation.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Callable

from mcp_server.resources.design_model_schema import load_design_model
from mcp_server.resources.project_files import find_design_model_path
from mcp_server.tools.entity_ops import query_entities
from mcp_server.tools.project_executor import wall_outliner_name
from mcp_server.tools.sheet_layout import is_preview_only_instance

BBOX_TOLERANCE_MM = 30.0
FLOOR_NAME_PREFIX = "地面_"
FLOOR_LAYER = "Floors"
CEILING_NAME_PREFIX = "吊顶_"
OPENING_WALL_SUFFIXES = ("_窗台", "_过梁", "_门槛")


def _identity(entity: dict[str, Any], key: str) -> str:
    raw = entity.get(key)
    if raw is None and isinstance(entity.get("attributes"), dict):
        raw = entity["attributes"].get(key)
    return str(raw or "").strip()


def _query_all(query_fn: Callable[..., dict[str, Any]]) -> list[dict[str, Any]]:
    result = query_fn(limit=5000, recursive=True, include_components=True)
    entities = result.get("entities") if isinstance(result, dict) else None
    return [item for item in (entities or []) if isinstance(item, dict)]


def _bbox(entity: dict[str, Any]) -> tuple[list[float], list[float]] | None:
    box = entity.get("bounding_box")
    if not isinstance(box, dict):
        return None
    low, high = box.get("min"), box.get("max")
    if not (isinstance(low, list) and isinstance(high, list) and len(low) >= 2 and len(high) >= 2):
        return None
    return [float(low[0]), float(low[1])], [float(high[0]), float(high[1])]


def _wall_bbox(wall: dict[str, Any]) -> tuple[list[float], list[float]] | None:
    path = wall.get("path")
    if not isinstance(path, list) or len(path) < 2:
        return None
    xs = [float(p[0]) for p in path if isinstance(p, list) and len(p) >= 2]
    ys = [float(p[1]) for p in path if isinstance(p, list) and len(p) >= 2]
    # Built walls replace square ends with end_cuts (oblique / mitered joints).
    # Those corners sit outside the centerline bbox and are the real solid outline.
    cuts = wall.get("end_cuts")
    if isinstance(cuts, dict):
        for side in ("start", "end"):
            pair = cuts.get(side)
            if not isinstance(pair, list):
                continue
            for point in pair:
                if isinstance(point, list) and len(point) >= 2:
                    try:
                        xs.append(float(point[0]))
                        ys.append(float(point[1]))
                    except (TypeError, ValueError):
                        continue
    if not xs:
        return None
    half = float(wall.get("thickness", 120) or 120) / 2.0 + BBOX_TOLERANCE_MM
    return [min(xs) - half, min(ys) - half], [max(xs) + half, max(ys) + half]


def _overlaps(a: tuple[list[float], list[float]], b: tuple[list[float], list[float]]) -> bool:
    return not (a[1][0] < b[0][0] or b[1][0] < a[0][0] or a[1][1] < b[0][1] or b[1][1] < a[0][1])


def verify_scene_against_design_model(
    project_path: str | Path,
    *,
    query_fn: Callable[..., dict[str, Any]] = query_entities,
    bbox_tolerance_mm: float = BBOX_TOLERANCE_MM,
) -> dict[str, Any]:
    """Return status/missing/extra/bbox_mismatch for walls, components, floors."""
    root = Path(project_path).expanduser().resolve()
    model_path = find_design_model_path(root)
    design_model, errors = load_design_model(str(model_path))
    if design_model is None and model_path.exists():
        try:
            import json

            raw = json.loads(model_path.read_text(encoding="utf-8"))
            design_model = raw if isinstance(raw, dict) else None
        except (OSError, ValueError):
            design_model = None
    if design_model is None:
        return {"status": "error", "message": "; ".join(errors) or "design_model unreadable"}

    try:
        entities = _query_all(query_fn)
    except Exception as exc:  # noqa: BLE001
        return {"status": "error", "message": f"bridge query failed: {exc}"}

    by_name: dict[str, list[dict[str, Any]]] = {}
    named_instances: dict[str, list[dict[str, Any]]] = {}
    for entity in entities:
        name = str(entity.get("name") or "").strip()
        if name:
            by_name.setdefault(name, []).append(entity)
            kind = str(entity.get("entity_type") or entity.get("type") or "").strip().lower()
            # Faces inside a wall can repeat an empty or inherited name. Overlap
            # shows up as two groups or component instances with the same Outliner name.
            if kind in {"", "group", "component", "componentinstance"}:
                named_instances.setdefault(name, []).append(entity)
        definition = str(entity.get("definition_name") or "").strip()
        if definition and definition != name:
            by_name.setdefault(definition, []).append(entity)

    def _same_name_overlap(items: list[dict[str, Any]]) -> bool:
        boxes = [_bbox(entity) for entity in items]
        # A missing box cannot prove the pieces sit apart, so keep the name check.
        if any(box is None for box in boxes):
            return True
        for index, left in enumerate(boxes):
            for right in boxes[index + 1 :]:
                if left is not None and right is not None and _overlaps(left, right):
                    return True
        return False

    # Same Outliner name is not a duplicate when the pieces occupy different places.
    # A wall with several openings used to label every left solid「左段」.
    duplicates = [
        {"name": name, "count": len(items)}
        for name, items in sorted(named_instances.items())
        if len(items) > 1 and _same_name_overlap(items)
    ]

    missing: list[dict[str, str]] = []
    bbox_mismatch: list[dict[str, Any]] = []
    expected_wall_names: set[str] = set()

    walls = design_model.get("walls", {})
    walls = walls if isinstance(walls, dict) else {}
    openings = design_model.get("openings", {})
    openings = openings if isinstance(openings, dict) else {}
    # A wall with openings is built as pieces: 墙_011_左段, then 中段2… between
    # later openings, then 右段, plus the wall above and below each opening.
    # The installed bridge names those pieces 窗_004_窗台 / 门_002_过梁; a newer
    # bridge prefixes 墙_. A wall that is one full-length window has only the
    # sill and header pieces.
    piece_prefixes: dict[str, list[str]] = {}
    for opening_id, opening in openings.items():
        if not isinstance(opening, dict):
            continue
        host = str(opening.get("host_wall") or "")
        label = str(opening.get("name") or opening_id)
        piece_prefixes.setdefault(host, []).extend(
            [f"{label}_", f"{opening_id}_", f"墙_{label}_", f"墙_{opening_id}_"]
        )

    for wall_id, wall in walls.items():
        wall = wall if isinstance(wall, dict) else {}
        name = wall_outliner_name(str(wall_id), wall)
        expected_wall_names.add(name)
        wall_prefix = f"{name}_"
        opening_prefixes = tuple(piece_prefixes.get(str(wall_id), []))
        found = [
            entity
            for entity in entities
            if _identity(entity, "toolman_wall_id") == str(wall_id)
        ]
        if not found:
            found = list(by_name.get(name, []))
            found += [
                e
                for key, items in by_name.items()
                if key != name
                and (
                    key.startswith(wall_prefix)
                    or (key.startswith(opening_prefixes) and key.endswith(OPENING_WALL_SUFFIXES))
                )
                for e in items
            ]
        if not found:
            missing.append({"kind": "wall", "id": str(wall_id), "name": name})
            continue
        expected_box = _wall_bbox(wall)
        if expected_box is None:
            continue
        boxes = [box for box in (_bbox(entity) for entity in found) if box]
        if not boxes:
            continue
        scene_box = (
            [min(b[0][0] for b in boxes), min(b[0][1] for b in boxes)],
            [max(b[1][0] for b in boxes), max(b[1][1] for b in boxes)],
        )
        drift = max(
            abs(scene_box[0][0] - expected_box[0][0]),
            abs(scene_box[0][1] - expected_box[0][1]),
            abs(scene_box[1][0] - expected_box[1][0]),
            abs(scene_box[1][1] - expected_box[1][1]),
        )
        # Pieces never stick out past the wall, so only outward drift counts;
        # a shorter box (opening at the wall end, end cuts) is fine if it overlaps.
        limit = bbox_tolerance_mm + float(wall.get("thickness", 120) or 120)
        outward = max(
            expected_box[0][0] - scene_box[0][0],
            expected_box[0][1] - scene_box[0][1],
            scene_box[1][0] - expected_box[1][0],
            scene_box[1][1] - expected_box[1][1],
        )
        if not _overlaps(scene_box, expected_box) or outward > limit:
            bbox_mismatch.append(
                {
                    "kind": "wall",
                    "id": str(wall_id),
                    "name": name,
                    "expected_bbox": expected_box,
                    "scene_bbox": scene_box,
                    "drift_mm": round(max(drift, outward), 1),
                }
            )

    components = design_model.get("components", {})
    components = components if isinstance(components, dict) else {}
    preview_components = 0
    for component_id, component in components.items():
        component = component if isinstance(component, dict) else {}
        if is_preview_only_instance(component):
            preview_components += 1
            continue
        name = str(component.get("name") or component_id)
        if name not in by_name and str(component_id) not in by_name:
            missing.append({"kind": "component", "id": str(component_id), "name": name})

    lighting = design_model.get("lighting", {})
    lighting = lighting if isinstance(lighting, dict) else {}
    for lighting_id, fixture in lighting.items():
        fixture = fixture if isinstance(fixture, dict) else {}
        if is_preview_only_instance(fixture):
            continue
        name = str(fixture.get("name") or lighting_id)
        if name not in by_name and str(lighting_id) not in by_name:
            missing.append({"kind": "lighting", "id": str(lighting_id), "name": name})

    mep = design_model.get("mep", {})
    mep = mep if isinstance(mep, dict) else {}
    for collection, kind in (("devices", "mep_device"), ("pipes", "mep_pipe")):
        items = mep.get(collection)
        if not isinstance(items, dict):
            continue
        for item_id, item in items.items():
            item = item if isinstance(item, dict) else {}
            # Inferred switches and pipes are layout guesses. A walls/floors/
            # doors/windows task does not model them, so they must not fail verify.
            if item.get("inferred") is True:
                continue
            name = str(item.get("name") or item_id)
            if name not in by_name and str(item_id) not in by_name:
                missing.append({"kind": kind, "id": str(item_id), "name": name})

    spaces = design_model.get("spaces", {})
    spaces = spaces if isinstance(spaces, dict) else {}
    # Count named floor groups / ids only. Nested faces on the Floors layer
    # inflated scene_floors (e.g. 121) and sent the agent into repair loops.
    floor_entities = [
        entity
        for entity in entities
        if str(entity.get("name") or "").startswith(FLOOR_NAME_PREFIX)
        or (
            _identity(entity, "toolman_floor_id")
            and str(entity.get("entity_type") or entity.get("type") or "group").lower()
            in {"", "group", "componentinstance", "component"}
        )
    ]
    if spaces and not floor_entities:
        missing.append({"kind": "floor", "id": "*", "name": f"{FLOOR_NAME_PREFIX}*"})
    elif any(_identity(entity, "toolman_floor_id") for entity in floor_entities):
        present = {_identity(entity, "toolman_floor_id") for entity in floor_entities}
        for space_id, space in spaces.items():
            space = space if isinstance(space, dict) else {}
            if str(space_id) not in present:
                label = str(space.get("name") or space_id)
                missing.append({"kind": "floor", "id": str(space_id), "name": f"{FLOOR_NAME_PREFIX}{label}"})

    ceiling_zones = design_model.get("ceiling_zones", {})
    ceiling_zones = ceiling_zones if isinstance(ceiling_zones, dict) else {}
    if ceiling_zones:
        ceiling_entities = [
            entity
            for entity in entities
            if _identity(entity, "toolman_ceiling_id")
            or str(entity.get("name") or "").startswith(CEILING_NAME_PREFIX)
            or str(entity.get("layer") or "") == "Ceilings"
        ]
        if not ceiling_entities:
            missing.append({"kind": "ceiling", "id": "*", "name": f"{CEILING_NAME_PREFIX}*"})
        elif any(_identity(entity, "toolman_ceiling_id") for entity in ceiling_entities):
            present = {_identity(entity, "toolman_ceiling_id") for entity in ceiling_entities}
            for ceiling_id, zone in ceiling_zones.items():
                zone = zone if isinstance(zone, dict) else {}
                if str(ceiling_id) not in present:
                    label = str(zone.get("name") or ceiling_id)
                    missing.append({"kind": "ceiling", "id": str(ceiling_id), "name": f"{CEILING_NAME_PREFIX}{label}"})

    extra = [
        {"name": name, "count": len(items)}
        for name, items in sorted(by_name.items())
        if name.startswith("墙_") and name.split("_0")[0].rstrip("_") not in expected_wall_names and name not in expected_wall_names
        and not any(name.startswith(f"{expected}_") for expected in expected_wall_names)
    ]

    status = "passed" if not missing and not bbox_mismatch and not duplicates else "failed"
    return {
        "status": status,
        "project_path": str(root),
        "counts": {
            "design_walls": len(walls),
            "design_components": len(components),
            "preview_components": preview_components,
            "design_spaces": len(spaces),
            "scene_entities": len(entities),
            "scene_floors": len(floor_entities),
        },
        "missing": missing[:100],
        "missing_count": len(missing),
        "extra": extra[:100],
        "extra_count": len(extra),
        "duplicates": duplicates[:100],
        "duplicate_count": len(duplicates),
        "bbox_mismatch": bbox_mismatch[:100],
        "bbox_mismatch_count": len(bbox_mismatch),
        "note": "场景实体按 Outliner 名称和包围盒核对；门窗洞口随宿主墙一起落模。只有同名且包围盒重叠的群组或组件才记为 duplicate。位置不同的同名墙段不算重叠。",
    }
