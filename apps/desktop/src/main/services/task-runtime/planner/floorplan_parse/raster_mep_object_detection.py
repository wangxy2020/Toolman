"""Keep MEP symbols as objects. Full circuit topology stays out of this stage."""

from __future__ import annotations

MEP_CATEGORIES = {"electrical", "hvac", "plumbing", "sanitary"}


def split_mep_objects(objects: list[dict]) -> dict:
    mep = []
    other = []
    for item in objects:
        if item.get("object_category") in MEP_CATEGORIES:
            item["mep"] = True
            item["connections"] = item.get("connections") or []
            item["connection_status"] = "not_reconstructed"
            mep.append(item)
        else:
            other.append(item)
    return {"mep_objects": mep, "other_objects": other, "circuit_topology": "deferred"}
