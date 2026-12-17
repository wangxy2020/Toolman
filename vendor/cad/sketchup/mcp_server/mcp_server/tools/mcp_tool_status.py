"""Canonical MCP tool status strings for SketchUp tools.

Desktop soft-failure detection mirrors FAILURE_STATUSES in
`apps/desktop/.../soft-tool-failure.ts`. Prefer these constants when returning
JSON from MCP tools so callers can classify outcomes without scraping prose.
"""

from __future__ import annotations

# Successful or informative completed calls (not soft-failures).
SUCCESS_STATUSES: frozenset[str] = frozenset(
    {
        "ok",
        "success",
        "passed",
        "complete",
        "completed",
        "imported",
        "prepared",
        "extracted",
        "registered",
        "recorded",
        "applied",
        "merged",
        "normalized",
        "repaired",
        "unchanged",
        "skipped",
        "no_constraints",
        "needs_confirmation",
        "covered",
        "consistent",
        "proposed",
        "correction_recorded",
        "review_recorded",
        "kept",
        "source_interpretation_generated",
        "not_required",
    }
)

# Invocation failed — desktop marks the task step as failed.
FAILURE_STATUSES: frozenset[str] = frozenset(
    {
        "failed",
        "error",
        "blocked",
        "blocked_by_qa",
        "geometry_qa_failed",
        "topology_qa_failed",
        "openings_qa_failed",
        "furniture_clearance_failed",
        "visual_compare_failed",
        "cleanup_failed",
        "not_executed",
        "post_execution_audit_failed",
        "incomplete",
        "rejected",
        "invalid",
    }
)


def is_failure_status(status: object) -> bool:
    if not isinstance(status, str):
        return False
    return status.strip().lower() in FAILURE_STATUSES


def is_success_status(status: object) -> bool:
    if not isinstance(status, str):
        return False
    return status.strip().lower() in SUCCESS_STATUSES
