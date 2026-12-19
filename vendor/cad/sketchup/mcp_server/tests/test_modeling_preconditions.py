"""Execute gate: a confirmed, QA-passed design_model is built even when the parse had doubts."""

from __future__ import annotations

import json
from pathlib import Path

from mcp_server.tools.modeling_preconditions import modeling_gate_block


def _write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


def _project(tmp_path: Path, *, confirmed: bool) -> Path:
    project = tmp_path / "project"
    work = project / ".toolman" / "su"
    _write(work / "source_interpretation.json", {"modeling_status": "blocked", "walls": [{"path": [[0, 0], [4000, 0]]}]})
    _write(work / "modeling_confirmation.json", {"confirmed": confirmed})
    _write(project / "design_model.json", {"metadata": {"geometry_qa": {"passed": True}}})
    _write(project / "design_architecture.json", {"walls": {"wall_001": {"path": [[0, 0, 0], [4000, 0, 0]]}}})
    return project


def test_confirmed_design_model_is_executed_despite_parse_doubts(tmp_path: Path):
    assert modeling_gate_block(_project(tmp_path, confirmed=True)) is None


def test_unconfirmed_parse_still_waits_for_the_user(tmp_path: Path):
    block = modeling_gate_block(_project(tmp_path, confirmed=False))
    assert block is not None and block["status"] == "not_executed"
