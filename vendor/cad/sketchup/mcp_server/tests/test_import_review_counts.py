"""Review counts and source-constraint path handling for split design models."""

from __future__ import annotations

import json
from pathlib import Path

from mcp_server.project_init import init_project
from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.tools.import_pipeline import (
    CORNER_CLOSE_EXTENSION_MM,
    imported_generated_counts,
    load_import_constraints,
    validate_import_source_constraints,
    wall_path_matches_source_constraint,
)


def test_relative_constraints_path_resolves_against_project(tmp_path: Path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    constraints = project / ".toolman" / "su" / "imports" / "import_001" / "constraints.json"
    constraints.parent.mkdir(parents=True, exist_ok=True)
    constraints.write_text(
        json.dumps({"version": "1.0", "import_id": "import_001", "wall_constraints": []}) + "\n",
        encoding="utf-8",
    )

    loaded, path = load_import_constraints(
        project,
        "import_001",
        constraints_path=".toolman/su/imports/import_001/constraints.json",
    )

    assert loaded is not None
    assert path == constraints.resolve()


def test_butt_trimmed_wall_still_matches_source_centerline():
    assert wall_path_matches_source_constraint(
        [[2020.0, 1565.0, 0.0], [1400.0, 1565.0, 0.0]],
        [[2020.0, 1565.0, 0.0], [1300.0, 1565.0, 0.0]],
        tolerance=80,
    )
    assert not wall_path_matches_source_constraint(
        [[2020.0, 1700.0, 0.0], [1400.0, 1700.0, 0.0]],
        [[2020.0, 1565.0, 0.0], [1300.0, 1565.0, 0.0]],
        tolerance=80,
    )
    assert wall_path_matches_source_constraint(
        [[8319.6, 13595.5, 0.0], [7161.3, 9029.5, 0.0]],
        [[8379.1, 13830.0, 0.0], [7113.2, 8840.0, 0.0]],
        tolerance=80,
    )
    assert not wall_path_matches_source_constraint(
        [[8519.6, 13595.5, 0.0], [7361.3, 9029.5, 0.0]],
        [[8379.1, 13830.0, 0.0], [7113.2, 8840.0, 0.0]],
        tolerance=80,
    )


def test_corner_closed_wall_may_extend_past_source_end():
    # Source ends on the partner centerline; corner closing reaches its far face.
    source = [[3490.0, 4210.0, 0.0], [1460.0, 4210.0, 0.0]]
    closed = [[3390.0, 4210.0, 0.0], [1200.0, 4210.0, 0.0]]
    assert not wall_path_matches_source_constraint(closed, source, tolerance=80)
    assert wall_path_matches_source_constraint(
        closed, source, tolerance=80, extension=CORNER_CLOSE_EXTENSION_MM
    )
    assert not wall_path_matches_source_constraint(
        [[3390.0, 4600.0, 0.0], [1200.0, 4600.0, 0.0]],
        source,
        tolerance=80,
        extension=CORNER_CLOSE_EXTENSION_MM,
    )


def test_topology_spaces_count_toward_import_review(tmp_path: Path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    model, errors = load_design_model(str(project / "design_model.json"))
    assert errors == []
    assert model is not None
    model["walls"] = {
        "wall_001": {
            "path": [[0, 0, 0], [4000, 0, 0]],
            "height": 2700,
            "thickness": 200,
            "source": {"import_id": "import_001"},
        }
    }
    model["spaces"] = {
        "space_003": {
            "type": "other",
            "bounds": {"min": [0, 0, 0], "max": [4000, 3000, 2700]},
            "wall_ids": ["wall_001"],
            "source": {"generator": "floorplan_topology"},
        }
    }
    saved, save_errors = save_design_model(str(project / "design_model.json"), model)
    assert saved is True
    assert save_errors == []

    loaded, load_errors = load_design_model(str(project / "design_model.json"))
    assert load_errors == []
    assert loaded is not None
    counts = imported_generated_counts(loaded, "import_001")
    assert counts["walls"] == 1
    assert counts["spaces"] == 1


def test_cleanup_removed_wall_does_not_fail_source_constraints(tmp_path: Path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    model, errors = load_design_model(str(project / "design_model.json"))
    assert errors == []
    assert model is not None
    model["walls"] = {
        "wall_034": {
            "path": [[2790, 1290, 0], [4220, 1290, 0]],
            "height": 2700,
            "thickness": 200,
            "source": {"import_id": "import_001"},
        }
    }
    model["openings"] = {
        "door_006": {
            "type": "door",
            "host_wall": "wall_034",
            "offset": 100,
            "width": 720,
            "height": 2100,
            "source": {"import_id": "import_001"},
        }
    }
    model.setdefault("metadata", {})["source_wall_cleanup"] = {
        "removed": {"wall_004": "wall_034"}
    }
    model["import_sessions"] = {
        "import_001": {
            "source_file": "plan.dwg",
            "source_type": "dwg",
            "status": "imported",
        }
    }
    saved, save_errors = save_design_model(str(project / "design_model.json"), model)
    assert saved is True
    assert save_errors == []
    constraints = project / ".toolman" / "su" / "imports" / "import_001" / "constraints.json"
    constraints.parent.mkdir(parents=True, exist_ok=True)
    constraints.write_text(
        json.dumps(
            {
                "version": "1.0",
                "import_id": "import_001",
                "wall_constraints": [
                    {
                        "id": "wall_004",
                        "path": [[1300, 1215, 0], [3490, 1215, 0]],
                        "path_tolerance": 80,
                    },
                    {
                        "id": "wall_034",
                        "path": [[2790, 1290, 0], [4320, 1290, 0]],
                        "path_tolerance": 80,
                    },
                ],
                "opening_constraints": [
                    {"id": "door_006", "type": "door", "host_wall": "wall_004"}
                ],
            }
        )
        + "\n",
        encoding="utf-8",
    )

    result = validate_import_source_constraints(
        project,
        "import_001",
        constraints_path=".toolman/su/imports/import_001/constraints.json",
        update_state=False,
    )
    assert result["status"] == "passed"
    assert result["failure_count"] == 0
