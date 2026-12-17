"""Classify parse completeness without treating wall count as a full model."""

from __future__ import annotations


def _rooms_have_boundaries(rooms: list) -> bool:
    if not rooms:
        return False
    for room in rooms:
        if not isinstance(room, dict):
            return False
        polygon = room.get("polygon") or room.get("footprint") or room.get("boundary")
        if not isinstance(polygon, list) or len(polygon) < 3:
            return False
    return True


def assess_modeling_status(interpretation: dict, cad_graph: dict | None = None, lock_errors: list | None = None) -> dict:
    walls = interpretation.get("walls") if isinstance(interpretation.get("walls"), list) else []
    openings = interpretation.get("openings") if isinstance(interpretation.get("openings"), list) else []
    rooms = interpretation.get("rooms") if isinstance(interpretation.get("rooms"), list) else []
    issues = interpretation.get("quality_issues") if isinstance(interpretation.get("quality_issues"), list) else []
    blockers = [issue for issue in issues if isinstance(issue, dict) and issue.get("severity") == "blocker"]
    dangling = [issue for issue in issues if isinstance(issue, dict) and issue.get("code") == "dangling_wall_end"]
    pending_openings = [
        opening
        for opening in openings
        if isinstance(opening, dict)
        and (
            opening.get("needs_confirmation")
            or opening.get("width") is None
            or not opening.get("width_source")
        )
    ]
    unhosted = [
        opening
        for opening in openings
        if isinstance(opening, dict) and opening.get("host_status") not in (None, "hosted")
    ]
    failed_entities = 0
    entity_count = 0
    if isinstance(cad_graph, dict):
        entity_count = int(cad_graph.get("entity_count") or len(cad_graph.get("entities") or []))
        for entity in cad_graph.get("entities") or []:
            status = str(entity.get("parse_status") or "")
            if status in {"failed", "xref_unavailable"}:
                failed_entities += 1
    extent = interpretation.get("model_frame") or interpretation.get("extent") or {}
    coordinate_bad = False
    if isinstance(extent, dict) and walls:
        width = extent.get("width")
        depth = extent.get("depth")
        if isinstance(width, (int, float)) and isinstance(depth, (int, float)) and (width <= 0 or depth <= 0):
            coordinate_bad = True
    lock_failed = bool(lock_errors)
    source_type = str(((interpretation.get("source") or {}).get("source_type")) or "")
    scale = interpretation.get("scale_calibration") if isinstance(interpretation.get("scale_calibration"), dict) else {}
    scale_unconfirmed = source_type == "raster" and not scale.get("usable_for_engineering_mm")
    metrics = {
        "wall_count": len(walls),
        "opening_count": len(openings),
        "pending_opening_count": len(pending_openings),
        "unhosted_opening_count": len(unhosted),
        "room_count": len(rooms),
        "rooms_have_boundaries": _rooms_have_boundaries(rooms),
        "blocker_count": len(blockers),
        "dangling_wall_end_count": len(dangling),
        "failed_entity_count": failed_entities,
        "entity_count": entity_count,
        "lock_error_count": len(lock_errors or []),
        "scale_unconfirmed": scale_unconfirmed,
    }
    massive_failure = entity_count > 0 and failed_entities >= max(8, entity_count // 2)
    if len(walls) < 4 or blockers or coordinate_bad or lock_failed or massive_failure:
        status = "blocked"
    elif pending_openings or unhosted or dangling or failed_entities:
        status = "review_required"
    elif not metrics["rooms_have_boundaries"]:
        status = "partial"
    else:
        status = "ready"
    if interpretation.get("wall_candidate_source") == "geometry" and status == "ready":
        status = "review_required"
    modeling_allowed = status == "ready" and not scale_unconfirmed and interpretation.get("wall_candidate_source") != "geometry"
    return {
        "modeling_status": status,
        "modeling_allowed": modeling_allowed,
        "quality_metrics": metrics,
        "blockers": [issue.get("message") for issue in blockers if issue.get("message")],
        "warnings": [opening.get("opening_id") or opening.get("type") for opening in pending_openings],
    }
