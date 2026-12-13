"""requested_mode vs actual_mode honesty for import_source_pipeline."""

from __future__ import annotations

from pathlib import Path

from mcp_server.project_init import init_project
from mcp_server.tools.import_pipeline import import_source_pipeline


def test_standard_request_reports_quality_gap_when_execution_is_coarse(tmp_path: Path):
    init_project(tmp_path, template="empty")
    source = tmp_path / "plan.dxf"
    # Minimal DXF header so prepare/extract can run; coarse path still used.
    source.write_text(
        "0\nSECTION\n2\nHEADER\n0\nENDSEC\n0\nSECTION\n2\nENTITIES\n0\nENDSEC\n0\nEOF\n",
        encoding="utf-8",
    )
    result = import_source_pipeline(
        str(tmp_path),
        source_path=str(source),
        import_id="import_001",
        mode="standard",
        overwrite=True,
    )
    assert result["requested_mode"] == "standard"
    assert result["actual_mode"] == "coarse"
    assert result["status"] == "imported_quality_gap"
    assert result["executable_for_full_model"] is False
    assert result["modeling_allowed"] is False
    assert result["quality_status"] == "degraded"
    assert result["processing_status"] == "completed"
    assert result["quality_flags"]["quality_gap"] is True
    assert result["quality_flags"]["FALLBACK_TO_COARSE"] is True
    assert result["quality_flags"]["executable_for_full_model"] is False


def test_coarse_request_keeps_imported_status(tmp_path: Path):
    init_project(tmp_path, template="empty")
    source = tmp_path / "plan.dxf"
    source.write_text(
        "0\nSECTION\n2\nHEADER\n0\nENDSEC\n0\nSECTION\n2\nENTITIES\n0\nENDSEC\n0\nEOF\n",
        encoding="utf-8",
    )
    result = import_source_pipeline(
        str(tmp_path),
        source_path=str(source),
        import_id="import_001",
        mode="coarse",
        overwrite=True,
    )
    assert result["status"] == "imported"
    assert result["actual_mode"] == "coarse"
    assert result["quality_flags"]["quality_gap"] is False
    assert result["modeling_allowed"] is False
    assert result["quality_status"] == "degraded"
