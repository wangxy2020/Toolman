"""First-class entity query / mutate helpers for SketchUp bridge."""

from __future__ import annotations

import json
from typing import Any

from mcp_server.bridge.socket_bridge import SocketBridge
from mcp_server.protocol.jsonrpc import JsonRpcRequest


def _send_operation(operation_type: str, payload: dict[str, Any]) -> dict[str, Any]:
    bridge = SocketBridge()
    try:
        bridge.connect()
        request = JsonRpcRequest(
            method="execute_operation",
            params={
                "operation_id": f"{operation_type}_{id(payload)}",
                "operation_type": operation_type,
                "payload": payload,
                "rollback_on_failure": operation_type
                not in {"query_entities", "resolve_entities", "measure_clearance", "get_selection_info"},
            },
        )
        response = bridge.send(request.to_dict())
        if "error" in response:
            raise RuntimeError(response["error"].get("message", str(response["error"])))
        result = response.get("result", {})
        return result if isinstance(result, dict) else {"result": result}
    finally:
        bridge.disconnect()


def query_entities(
    *,
    entity_type: str | None = None,
    layer: str | None = None,
    name_contains: str | None = None,
    limit: int = 100,
    recursive: bool = True,
    include_components: bool = False,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "limit": limit,
        "recursive": recursive,
        "include_components": include_components,
    }
    if entity_type:
        payload["entity_type"] = entity_type
    if layer:
        payload["layer"] = layer
    if name_contains:
        payload["name_contains"] = name_contains
    return _send_operation("query_entities", payload)


def resolve_entities(
    *,
    name: str | None = None,
    name_regex: str | None = None,
    outliner_path: str | None = None,
    limit: int = 50,
    include_components: bool = True,
) -> dict[str, Any]:
    return _send_operation(
        "resolve_entities",
        {
            "name": name,
            "name_regex": name_regex,
            "outliner_path": outliner_path,
            "limit": limit,
            "include_components": include_components,
        },
    )


def rename_entity(*, entity_ids: list[str], name: str, rename_definition: bool = False) -> dict[str, Any]:
    return _send_operation(
        "rename_entity",
        {
            "entity_ids": entity_ids,
            "entity_id": entity_ids[0] if entity_ids else None,
            "name": name,
            "rename_definition": rename_definition,
        },
    )


def delete_entity(*, entity_ids: list[str]) -> dict[str, Any]:
    return _send_operation("delete_entity", {"entity_ids": entity_ids})


def set_layer(*, entity_ids: list[str], layer: str) -> dict[str, Any]:
    return _send_operation("set_layer", {"entity_ids": entity_ids, "layer": layer})


def create_group(*, entity_ids: list[str], name: str | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {"entity_ids": entity_ids}
    if name:
        payload["name"] = name
    return _send_operation("create_group", payload)


def measure_clearance(
    *,
    entity_id_a: str,
    entity_id_b: str,
) -> dict[str, Any]:
    return _send_operation(
        "measure_clearance",
        {"entity_id_a": entity_id_a, "entity_id_b": entity_id_b},
    )


def dumps_result(result: dict[str, Any]) -> str:
    return json.dumps(result, ensure_ascii=False, default=str)
