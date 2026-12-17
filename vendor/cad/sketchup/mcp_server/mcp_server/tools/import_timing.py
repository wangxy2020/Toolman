"""Import timing helpers extracted from import_pipeline."""

from __future__ import annotations

import time
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

IMPORT_TIMING_PHASES: dict[str, dict[str, Any]] = {
    "project_state_read": {
        "label": "Project state read",
        "classification": "deterministic_cli",
        "budget_ms": 500.0,
    },
    "source_registration": {
        "label": "Source registration",
        "classification": "deterministic_cli",
        "budget_ms": 750.0,
    },
    "source_preprocessing_or_extraction": {
        "label": "Source preprocessing or extraction",
        "classification": "model_vision_or_external_extractor",
        "budget_ms": None,
    },
    "source_preprocessing": {
        "label": "Source preprocessing",
        "classification": "deterministic_extractor",
        "budget_ms": 1000.0,
    },
    "source_extraction": {
        "label": "Source extraction",
        "classification": "deterministic_extractor",
        "budget_ms": 2000.0,
    },
    "source_interpretation_generation": {
        "label": "Source interpretation generation",
        "classification": "deterministic_cli",
        "budget_ms": 1000.0,
    },
    "import_pipeline": {
        "label": "Import source pipeline",
        "classification": "deterministic_cli",
        "budget_ms": None,
    },
    "agent_semantic_interpretation": {
        "label": "Agent semantic interpretation",
        "classification": "agent_llm",
        "budget_ms": None,
    },
    "source_interpretation_loading_normalization": {
        "label": "Source interpretation loading and normalization",
        "classification": "deterministic_cli",
        "budget_ms": 1000.0,
    },
    "model_generation": {
        "label": "Model generation",
        "classification": "deterministic_cli",
        "budget_ms": 1500.0,
    },
    "source_constraint_validation": {
        "label": "Source constraint validation",
        "classification": "deterministic_cli",
        "budget_ms": 1000.0,
    },
    "plan_execution": {
        "label": "Plan execution",
        "classification": "deterministic_cli",
        "budget_ms": None,
    },
    "live_sketchup_execution": {
        "label": "Live SketchUp execution",
        "classification": "live_sketchup",
        "budget_ms": None,
    },
    "snapshot_report_generation": {
        "label": "Snapshot/report generation",
        "classification": "deterministic_cli",
        "budget_ms": None,
    },
    "manifest_report_persistence": {
        "label": "Manifest/report persistence",
        "classification": "deterministic_cli",
        "budget_ms": 750.0,
    },
}
IMPORT_TOTAL_BUDGET_MS = 5000.0
PIPELINE_TIMING_SCHEMA_VERSION = "1.0"
RAW_EXTRACTION_SCHEMA_VERSION = "1.0"
SOURCE_INTERPRETATION_SCHEMA_VERSION = "1.0"
IMPORT_REVIEW_SCHEMA_VERSION = "1.0"
IMPORT_CORRECTION_SCHEMA_VERSION = "1.0"
IMPORT_REVIEW_STAGES = {
    "coarse_import",
    "scale_orientation",
    "room_candidates",
    "exterior_shell_negative_regions",
    "openings",
    "source_fidelity",
}
IMPORT_CORRECTION_PROVENANCE_ORIGINS = {
    "designer_correction",
    "manual_validation",
    "agent_review",
    "maintainer_debug",
}


def utc_now() -> str:
    """Return an ISO8601 UTC timestamp."""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


class ImportTimingTrace:
    """Collect structured phase timings for one floor-plan import."""

    def __init__(self, *, trace_type: str = "import_floorplan") -> None:
        self.trace_type = trace_type
        self.started_at = utc_now()
        self._started_perf = time.perf_counter()
        self._phases: list[dict[str, Any]] = []

    @contextmanager
    def phase(self, name: str) -> Iterator[dict[str, Any]]:
        """Measure one import phase."""
        spec = IMPORT_TIMING_PHASES.get(name, {})
        phase: dict[str, Any] = {
            "name": name,
            "label": spec.get("label", name.replace("_", " ")),
            "classification": spec.get("classification", "deterministic_cli"),
            "status": "success",
            "started_at": utc_now(),
        }
        budget_ms = spec.get("budget_ms")
        if budget_ms is not None:
            phase["budget_ms"] = float(budget_ms)
        started_perf = time.perf_counter()
        try:
            yield phase
        except Exception as exc:
            phase["status"] = "failed"
            phase["error"] = exc.__class__.__name__
            raise
        finally:
            duration_ms = round((time.perf_counter() - started_perf) * 1000, 3)
            phase["ended_at"] = utc_now()
            phase["duration_ms"] = duration_ms
            if "budget_ms" in phase:
                phase["within_budget"] = duration_ms <= float(phase["budget_ms"])
            self._phases.append(phase)

    def skip_phase(self, name: str, reason: str) -> None:
        """Record a phase that is intentionally outside this command."""
        spec = IMPORT_TIMING_PHASES.get(name, {})
        phase: dict[str, Any] = {
            "name": name,
            "label": spec.get("label", name.replace("_", " ")),
            "classification": spec.get("classification", "deterministic_cli"),
            "status": "skipped",
            "skip_reason": reason,
            "started_at": utc_now(),
            "ended_at": utc_now(),
            "duration_ms": 0.0,
        }
        budget_ms = spec.get("budget_ms")
        if budget_ms is not None:
            phase["budget_ms"] = float(budget_ms)
            phase["within_budget"] = True
        self._phases.append(phase)

    def finish(self) -> dict[str, Any]:
        """Return a JSON-serializable timing trace."""
        ended_at = utc_now()
        total_ms = round((time.perf_counter() - self._started_perf) * 1000, 3)
        over_budget_phases = [
            phase["name"]
            for phase in self._phases
            if phase.get("within_budget") is False
        ]
        measured_phases = [
            phase for phase in self._phases if phase.get("status") != "skipped"
        ]
        slowest_phase = (
            max(measured_phases, key=lambda phase: float(phase.get("duration_ms", 0.0)))
            if measured_phases
            else None
        )
        classification_totals_ms: dict[str, float] = {}
        for phase in measured_phases:
            classification = str(phase.get("classification", "unknown"))
            classification_totals_ms[classification] = round(
                classification_totals_ms.get(classification, 0.0)
                + float(phase.get("duration_ms", 0.0)),
                3,
            )

        within_total_budget = total_ms <= IMPORT_TOTAL_BUDGET_MS
        trace = {
            "schema_version": "1.0",
            "trace_type": self.trace_type,
            "scope": "deterministic_product_pipeline",
            "started_at": self.started_at,
            "ended_at": ended_at,
            "total_ms": total_ms,
            "classification_totals_ms": classification_totals_ms,
            "phases": self._phases,
            "slowest_phase": (
                {
                    "name": slowest_phase["name"],
                    "duration_ms": slowest_phase["duration_ms"],
                    "classification": slowest_phase.get("classification"),
                }
                if slowest_phase is not None
                else None
            ),
            "budget": {
                "total_budget_ms": IMPORT_TOTAL_BUDGET_MS,
                "within_budget": within_total_budget and not over_budget_phases,
                "total_within_budget": within_total_budget,
                "over_budget_phases": over_budget_phases,
            },
        }
        trace["diagnostics"] = import_timing_diagnostics(trace)
        return trace


def import_timing_diagnostics(timing: dict[str, Any]) -> dict[str, Any]:
    """Build concise diagnostic hints from a timing trace."""
    phases = timing.get("phases", [])
    extraction_phase = next(
        (
            phase
            for phase in phases
            if phase.get("name") == "source_preprocessing_or_extraction"
        ),
        None,
    )
    over_budget = timing.get("budget", {}).get("over_budget_phases", [])
    if over_budget:
        slow_stage_hint = "Inspect over-budget deterministic product phases first."
    elif extraction_phase and extraction_phase.get("status") == "skipped":
        slow_stage_hint = (
            "If the user experienced a slow import, latency likely happened before "
            "this command in agent-side vision/OCR/CAD extraction."
        )
    else:
        slow_stage_hint = "Deterministic import phases stayed inside the baseline budget."

    return {
        "mcp_tool_overhead_timed": False,
        "model_vision_extraction_timed": (
            extraction_phase is not None and extraction_phase.get("status") != "skipped"
        ),
        "live_sketchup_execution_timed": any(
            phase.get("name") == "live_sketchup_execution"
            and phase.get("status") != "skipped"
            for phase in phases
        ),
        "slow_stage_hint": slow_stage_hint,
    }


def compact_import_timing(timing: dict[str, Any] | None) -> dict[str, Any] | None:
    """Return a compact timing summary safe for list responses."""
    if not isinstance(timing, dict):
        return None
    return {
        "total_ms": timing.get("total_ms"),
        "within_budget": timing.get("budget", {}).get("within_budget"),
        "slowest_phase": timing.get("slowest_phase"),
        "diagnostics": timing.get("diagnostics", {}),
    }


def format_import_timing_summary(timing: dict[str, Any]) -> str:
    """Return a concise human-readable timing summary."""
    lines = [
        (
            f"Import timing: {timing.get('total_ms', 0)} ms "
            f"(budget {timing.get('budget', {}).get('total_budget_ms', 0)} ms, "
            f"within_budget={timing.get('budget', {}).get('within_budget')})"
        )
    ]
    for phase in timing.get("phases", []):
        budget = (
            f", budget={phase['budget_ms']} ms, within_budget={phase.get('within_budget')}"
            if "budget_ms" in phase
            else ""
        )
        reason = (
            f", skipped={phase.get('skip_reason')}"
            if phase.get("status") == "skipped"
            else ""
        )
        lines.append(
            "- "
            f"{phase.get('name')}: {phase.get('duration_ms')} ms "
            f"[{phase.get('classification')}, {phase.get('status')}{budget}{reason}]"
        )
    diagnostics = timing.get("diagnostics", {})
    if diagnostics.get("slow_stage_hint"):
        lines.append(f"Hint: {diagnostics['slow_stage_hint']}")
    return "\n".join(lines)


def append_pipeline_timing(
    manifest: dict[str, Any],
    timing_trace: dict[str, Any],
) -> dict[str, Any]:
    """Append one stage timing trace to an import-level pipeline trace."""
    pipeline = manifest.setdefault(
        "pipeline_timing",
        {
            "schema_version": PIPELINE_TIMING_SCHEMA_VERSION,
            "stage_traces": [],
        },
    )
    pipeline.setdefault("schema_version", PIPELINE_TIMING_SCHEMA_VERSION)
    pipeline.setdefault("stage_traces", []).append(timing_trace)
    stage_traces = [
        trace
        for trace in pipeline.get("stage_traces", [])
        if isinstance(trace, dict)
    ]
    classification_totals_ms: dict[str, float] = {}
    for trace in stage_traces:
        for classification, duration in trace.get(
            "classification_totals_ms",
            {},
        ).items():
            classification_totals_ms[str(classification)] = round(
                classification_totals_ms.get(str(classification), 0.0)
                + float(duration),
                3,
            )
    pipeline["stage_count"] = len(stage_traces)
    pipeline["total_ms"] = round(
        sum(float(trace.get("total_ms", 0.0)) for trace in stage_traces),
        3,
    )
    pipeline["classification_totals_ms"] = classification_totals_ms
    pipeline["latest_trace_type"] = timing_trace.get("trace_type")
    pipeline["updated_at"] = utc_now()
    return pipeline
