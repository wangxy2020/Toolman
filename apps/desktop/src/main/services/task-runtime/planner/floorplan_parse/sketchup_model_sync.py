"""Diff building models by stable id. Locked objects stay unchanged."""

from __future__ import annotations

import json


def _index(model: dict) -> dict:
    floor = (model.get("floors") or [{}])[0]
    items = {}
    for key, id_key in (("walls", "wall_id"), ("openings", "opening_id"), ("rooms", "room_id"), ("objects", "object_id")):
        for item in floor.get(key) or []:
            items[str(item.get(id_key))] = item
    return items


def _signature(item: dict) -> str:
    payload = {key: item.get(key) for key in ("footprint", "centerline", "boundary", "dimensions", "width", "height", "thickness", "rotation", "source")}
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, default=str)


def diff_models(previous: dict | None, current: dict) -> dict:
    if not previous:
        ids = list(_index(current))
        return {"added": ids, "modified": [], "deleted": [], "unchanged": [], "conflict": [], "locked": [], "version_action": "initial"}
    old = _index(previous)
    new = _index(current)
    added, modified, deleted, unchanged, locked, conflict = [], [], [], [], [], []
    for object_id, item in new.items():
        if object_id not in old:
            added.append(object_id)
            continue
        if old[object_id].get("manually_verified") or old[object_id].get("locked"):
            locked.append(object_id)
            if _signature(old[object_id]) != _signature(item):
                conflict.append({"object_id": object_id, "reason": "人工锁定对象与新解析不一致，保持锁定结果"})
            continue
        if _signature(old[object_id]) == _signature(item):
            unchanged.append(object_id)
        else:
            modified.append(object_id)
    for object_id in old:
        if object_id not in new:
            if old[object_id].get("manually_verified") or old[object_id].get("locked"):
                locked.append(object_id)
                conflict.append({"object_id": object_id, "reason": "锁定对象未出现在新结果中，不自动删除"})
            else:
                deleted.append(object_id)
    return {
        "added": added,
        "modified": modified,
        "deleted": deleted,
        "unchanged": unchanged,
        "conflict": conflict,
        "locked": locked,
        "version_action": "incremental",
    }
