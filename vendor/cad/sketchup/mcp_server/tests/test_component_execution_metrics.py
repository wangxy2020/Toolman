"""Component library / .skp execution metrics (P2)."""

from __future__ import annotations

from mcp_server.tools.component_execution_metrics import (
    summarize_component_execution_metrics,
)


def test_metrics_library_match_and_skp_missing():
    operations = [
        {
            "operation_id": "place_a",
            "operation_type": "place_component",
            "payload": {"skp_path": "/nonexistent/path/a.skp"},
        }
    ]
    skipped = [
        {
            "kind": "component",
            "id": "missing_001",
            "reason": "component not found: missing_component",
        }
    ]
    report = summarize_component_execution_metrics(
        operations=operations,
        skipped_instances=skipped,
        execution_report={
            "results": [
                {
                    "operation_id": "place_a",
                    "operation_type": "place_component",
                    "ok": True,
                }
            ]
        },
    )
    assert report["planned_components"] == 2
    assert report["library_matched"] == 1
    assert report["library_missing"] == 1
    assert report["library_match_rate"] == 0.5
    assert report["skp_file_missing"] == 1
    assert report["bridge_placed_ok"] == 1
    assert report["bridge_skp_success_rate"] == 1.0
