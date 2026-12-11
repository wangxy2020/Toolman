"""Component library match + real .skp execution-rate metrics (P2)."""

from __future__ import annotations

from pathlib import Path
from typing import Any


def _skp_exists(skp_path: str | None) -> bool:
    if not skp_path or not isinstance(skp_path, str):
        return False
    path = Path(skp_path).expanduser()
    try:
        return path.is_file()
    except OSError:
        return False


def summarize_component_execution_metrics(
    *,
    operations: list[dict[str, Any]] | None,
    skipped_instances: list[dict[str, Any]] | None,
    execution_report: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Summarize library match rate and real .skp placement success.

    - library_match: component_ref resolved (not skipped as missing)
    - skp_file_present: place_component payload skp_path exists on disk
    - bridge_placed: place_component ops reported ok in execution_report
    """
    ops = [op for op in (operations or []) if isinstance(op, dict)]
    place_ops = [
        op
        for op in ops
        if op.get("operation_type") in {"place_component", "place_lighting"}
    ]
    skipped = [item for item in (skipped_instances or []) if isinstance(item, dict)]
    missing_lib = [
        item
        for item in skipped
        if item.get("kind") in {"component", "lighting"}
        and "component not found" in str(item.get("reason") or "")
    ]
    planned = len(place_ops) + len(missing_lib)
    matched = len(place_ops)
    skp_present = 0
    skp_missing = 0
    for op in place_ops:
        payload = op.get("payload") if isinstance(op.get("payload"), dict) else {}
        if _skp_exists(str(payload.get("skp_path") or "")):
            skp_present += 1
        else:
            skp_missing += 1

    bridge_ok = 0
    bridge_fail = 0
    results = (execution_report or {}).get("results") or []
    place_ids = {
        str(op.get("operation_id"))
        for op in place_ops
        if op.get("operation_id")
    }
    for result in results:
        if not isinstance(result, dict):
            continue
        if result.get("operation_type") not in {"place_component", "place_lighting"}:
            continue
        op_id = str(result.get("operation_id") or "")
        if place_ids and op_id not in place_ids:
            continue
        if result.get("ok"):
            bridge_ok += 1
        else:
            bridge_fail += 1

    library_match_rate = (matched / planned) if planned else 1.0
    skp_presence_rate = (skp_present / matched) if matched else 1.0
    bridge_success_rate = (
        (bridge_ok / (bridge_ok + bridge_fail)) if (bridge_ok + bridge_fail) else None
    )

    return {
        "status": "ok",
        "planned_components": planned,
        "library_matched": matched,
        "library_missing": len(missing_lib),
        "library_match_rate": round(library_match_rate, 4),
        "skp_file_present": skp_present,
        "skp_file_missing": skp_missing,
        "skp_presence_rate": round(skp_presence_rate, 4),
        "bridge_placed_ok": bridge_ok,
        "bridge_placed_failed": bridge_fail,
        "bridge_skp_success_rate": (
            round(bridge_success_rate, 4) if bridge_success_rate is not None else None
        ),
        "missing_refs": [
            {"id": item.get("id"), "reason": item.get("reason")}
            for item in missing_lib[:20]
        ],
    }
