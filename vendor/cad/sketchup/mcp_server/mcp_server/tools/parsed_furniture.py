"""Place furniture that a previous parse already stored in the design files."""

from __future__ import annotations

from typing import Any

from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.resources.project_files import find_design_model_path
from mcp_server.tools.local_library_search import load_effective_library
from mcp_server.tools.project_executor import (
    bridge_operation_for_component_instance,
    bridge_operation_for_procedural_component,
    resolve_library_component,
)
from mcp_server.tools.trace_executor import execute_bridge_operations


def _dimensions(instance: dict[str, Any]) -> dict[str, float] | None:
    raw = instance.get("dimensions")
    if not isinstance(raw, dict):
        return None
    try:
        width = float(raw["width"])
        depth = float(raw["depth"])
        height = float(raw["height"])
    except (KeyError, TypeError, ValueError):
        return None
    if width <= 0 or depth <= 0 or height <= 0:
        return None
    return {"width": width, "depth": depth, "height": height}


def _position(instance: dict[str, Any]) -> list[float] | None:
    raw = instance.get("position")
    if not isinstance(raw, list) or len(raw) < 3:
        return None
    try:
        return [float(raw[0]), float(raw[1]), float(raw[2])]
    except (TypeError, ValueError):
        return None


def _entity_id(row: dict[str, Any]) -> str | None:
    result = row.get("result") if isinstance(row.get("result"), dict) else {}
    entity_id = result.get("entity_id")
    if entity_id:
        return str(entity_id)
    ids = result.get("entity_ids")
    if isinstance(ids, list) and ids:
        return str(ids[0])
    return None


def _current_import_id(design_model: dict[str, Any]) -> str | None:
    """Prefer the import that last wrote the design files."""
    metadata = design_model.get("metadata") if isinstance(design_model.get("metadata"), dict) else {}
    sync = metadata.get("execution_sync") if isinstance(metadata.get("execution_sync"), dict) else {}
    details = sync.get("details") if isinstance(sync.get("details"), dict) else {}
    import_id = str(details.get("import_id") or "").strip()
    if import_id:
        return import_id
    sessions = design_model.get("import_sessions")
    if isinstance(sessions, dict) and sessions:
        return str(next(reversed(sessions)))
    return None


def place_parsed_furniture(
    project_path: str,
    *,
    execute_fn=execute_bridge_operations,
) -> dict[str, Any]:
    """Confirm aligned parsed furniture and place it without touching walls."""
    from mcp_server.tools.modeling_preconditions import modeling_gate_block

    blocked = modeling_gate_block(project_path)
    if blocked is not None:
        return blocked
    design_model_path = find_design_model_path(project_path)
    design_model, errors = load_design_model(str(design_model_path))
    if errors or design_model is None:
        return {"status": "failed", "error": f"Invalid design model: {'; '.join(errors)}"}

    components = design_model.get("components")
    if not isinstance(components, dict) or not components:
        return {"status": "failed", "error": "设计文件里没有已解析的家具"}

    operations: list[dict[str, Any]] = []
    pending_ids: list[str] = []
    already: list[dict[str, Any]] = []
    skipped: list[dict[str, str]] = []

    current_import = _current_import_id(design_model)
    library, library_errors = load_effective_library(project_path)
    for instance_id in sorted(components):
        instance = components[instance_id]
        if not isinstance(instance, dict):
            skipped.append({"id": instance_id, "reason": "家具记录不是对象"})
            continue
        source = instance.get("source") if isinstance(instance.get("source"), dict) else {}
        if source.get("kind") != "import_layout" and instance.get("layer") != "Furniture":
            continue
        source_import = str(source.get("import_id") or "").strip()
        if current_import and source_import and source_import != current_import:
            skipped.append({"id": instance_id, "reason": "属于更早一次导入，未重复放置"})
            continue
        existing_id = instance.get("entity_id")
        execution = instance.get("execution") if isinstance(instance.get("execution"), dict) else {}
        if existing_id and execution.get("status") == "success":
            already.append(
                {
                    "id": instance_id,
                    "name": instance.get("name"),
                    "entity_id": str(existing_id),
                }
            )
            continue
        if source.get("placement_status") == "needs_alignment":
            skipped.append({"id": instance_id, "reason": "家具位置尚未对齐，未放置"})
            continue
        position = _position(instance)
        dimensions = _dimensions(instance)
        if position is None or dimensions is None:
            skipped.append({"id": instance_id, "reason": "缺少位置或尺寸"})
            continue
        component = None if library_errors else resolve_library_component(instance, library)
        if component is not None:
            operation = bridge_operation_for_component_instance(
                instance_id,
                {**instance, "dimensions": dimensions, "position": position},
                component,
                project_path=project_path,
                default_layer=str(instance.get("layer") or "Furniture"),
            )
        else:
            operation = bridge_operation_for_procedural_component(
                instance_id,
                {**instance, "dimensions": dimensions, "position": position, "layer": instance.get("layer") or "Furniture"},
            )
        operations.append(operation)
        pending_ids.append(instance_id)

    if not operations and not already:
        return {
            "status": "failed",
            "error": "没有可放置的已解析家具",
            "skipped": skipped,
            "placed_count": 0,
            "already_placed_count": 0,
        }

    placed: list[dict[str, Any]] = []
    if operations:
        result = execute_fn(operations, stop_on_error=False)
        rows = result.get("results") if isinstance(result, dict) else None
        if not isinstance(rows, list):
            return {
                "status": "failed",
                "error": "家具放置没有返回逐项结果",
                "bridge": result,
                "skipped": skipped,
                "placed_count": 0,
                "already_placed_count": len(already),
            }
        by_id = {
            str(row.get("operation_id")): row
            for row in rows
            if isinstance(row, dict) and row.get("operation_id")
        }
        for instance_id in pending_ids:
            row = by_id.get(f"place_{instance_id}") or {}
            entity_id = _entity_id(row)
            ok = row.get("ok") is True or row.get("status") == "success"
            if not ok or not entity_id:
                skipped.append(
                    {
                        "id": instance_id,
                        "reason": str(row.get("error") or "放置失败"),
                    }
                )
                continue
            instance = components[instance_id]
            source = instance.setdefault("source", {})
            if not isinstance(source, dict):
                source = {}
                instance["source"] = source
            source["placement_status"] = "confirmed"
            instance["execution_policy"] = "execute"
            instance["entity_id"] = entity_id
            instance["execution"] = {
                "operation_id": f"place_{instance_id}",
                "entity_ids": [entity_id],
                "status": "success",
            }
            placed.append(
                {
                    "id": instance_id,
                    "name": instance.get("name"),
                    "entity_id": entity_id,
                }
            )

    saved, save_errors = save_design_model(str(design_model_path), design_model)
    if not saved:
        return {
            "status": "partial" if placed or already else "failed",
            "error": "家具已处理，但设计文件没有写回：" + "; ".join(save_errors),
            "placed": placed,
            "already_placed": already,
            "skipped": skipped,
            "placed_count": len(placed),
            "already_placed_count": len(already),
        }

    status = "success" if not skipped else "partial"
    if not placed and not already:
        status = "failed"
    # Keep counts + a short sample; full instance lists flood the model context.
    def _sample(rows: list[dict[str, Any]], limit: int = 5) -> list[dict[str, Any]]:
        return [
            {
                "id": row.get("id"),
                "name": row.get("name"),
                **({"reason": row.get("reason")} if "reason" in row else {}),
            }
            for row in rows[:limit]
        ]

    return {
        "status": status,
        "project_path": str(design_model_path.parent),
        "placed": _sample(placed),
        "already_placed": _sample(already),
        "skipped": _sample(skipped),
        "placed_count": len(placed),
        "already_placed_count": len(already),
        "skipped_count": len(skipped),
        "note": "家具按解析尺寸做成占位体，名称和位置来自已解析数据。墙体未改动。",
    }
