"""Scene reconciliation and review-stage regressions."""

import json

from mcp_server.tools.import_pipeline import (
    import_floorplan_to_model,
    resolve_import_wall_height,
    review_import_stages,
    review_model_against_import_source,
)
from mcp_server.tools.scene_verify import verify_scene_against_design_model
from mcp_server.project_init import init_project


def _write_model(project, walls):
    path = project / "design_model.json"
    path.write_text(
        json.dumps(
            {
                "walls": walls,
                "openings": {},
                "spaces": {"space_001": {"name": "客厅"}},
                "components": {},
                "metadata": {},
            }
        ),
        encoding="utf-8",
    )


def test_verify_scene_passes_when_named_walls_and_floor_exist(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    _write_model(
        project,
        {
            "wall_001": {
                "path": [[0, 0, 0], [4000, 0, 0]],
                "thickness": 200,
                "name": "墙_001",
            }
        },
    )

    def query_fn(**_kwargs):
        return {
            "entities": [
                {
                    "name": "墙_001",
                    "layer": "Walls",
                    "bounding_box": {"min": [-100, -100, 0], "max": [4100, 100, 2500]},
                },
                {
                    "name": "地面_客厅",
                    "layer": "Floors",
                    "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]},
                },
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["status"] == "passed"
    assert result["missing_count"] == 0


def test_verify_scene_ignores_inferred_mep(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    path = project / "design_model.json"
    path.write_text(
        json.dumps(
            {
                "walls": {"wall_001": {"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200, "name": "墙_001"}},
                "openings": {},
                "spaces": {},
                "components": {},
                "mep": {
                    "devices": {"switch_001": {"name": "开关_客厅", "inferred": True}},
                    "pipes": {"pipe_001": {"name": "管_给水", "inferred": True}},
                },
                "metadata": {},
            }
        ),
        encoding="utf-8",
    )

    def query_fn(**_kwargs):
        return {
            "entities": [
                {
                    "name": "墙_001",
                    "layer": "Walls",
                    "bounding_box": {"min": [-100, -100, 0], "max": [4100, 100, 2500]},
                }
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["status"] == "passed"
    assert result["missing_count"] == 0


def test_verify_scene_ignores_preview_only_furniture(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    path = project / "design_model.json"
    path.write_text(
        json.dumps(
            {
                "walls": {"wall_001": {"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200, "name": "墙_001"}},
                "openings": {},
                "spaces": {},
                "components": {
                    "furn_001": {"name": "沙发", "execution_policy": "preview_only"},
                },
                "metadata": {},
            }
        ),
        encoding="utf-8",
    )

    def query_fn(**_kwargs):
        return {
            "entities": [
                {
                    "name": "墙_001",
                    "layer": "Walls",
                    "bounding_box": {"min": [-100, -100, 0], "max": [4100, 100, 2500]},
                }
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["status"] == "passed"
    assert result["counts"]["preview_components"] == 1


def test_verify_scene_reports_missing_lighting(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    path = project / "design_model.json"
    path.write_text(
        json.dumps(
            {
                "walls": {"wall_001": {"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200, "name": "墙_001"}},
                "openings": {},
                "spaces": {},
                "components": {},
                "lighting": {"light_001": {"name": "客厅筒灯", "type": "spotlight"}},
                "metadata": {},
            }
        ),
        encoding="utf-8",
    )

    def query_fn(**_kwargs):
        return {
            "entities": [
                {
                    "name": "墙_001",
                    "layer": "Walls",
                    "bounding_box": {"min": [-100, -100, 0], "max": [4100, 100, 2500]},
                }
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["status"] == "failed"
    assert result["missing"][0]["kind"] == "lighting"


def test_verify_scene_reports_missing_walls(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    _write_model(
        project,
        {"wall_001": {"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200, "name": "墙_001"}},
    )

    result = verify_scene_against_design_model(project, query_fn=lambda **_k: {"entities": []})
    assert result["status"] == "failed"
    assert result["missing_count"] >= 1


def test_verify_accepts_opening_pieces_and_openings_at_wall_ends(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    path = project / "design_model.json"
    path.write_text(
        json.dumps(
            {
                "walls": {
                    "wall_011": {"path": [[4170, 1190, 0], [4170, 760, 0]], "thickness": 100, "name": "墙_011"},
                    "wall_022": {"path": [[6260, 6890, 0], [1600, 6890, 0]], "thickness": 200, "name": "墙_022"},
                },
                "openings": {
                    "window_004": {"name": "窗_004", "type": "window", "host_wall": "wall_011"},
                    "passage_001": {"name": "梁下洞口_001", "type": "opening", "host_wall": "wall_022"},
                },
                "spaces": {"space_001": {"name": "客厅"}},
                "components": {},
                "metadata": {},
            }
        ),
        encoding="utf-8",
    )

    def query_fn(**_kwargs):
        return {
            "entities": [
                {"name": "窗_004_窗台", "bounding_box": {"min": [4120, 760, 0], "max": [4220, 1190, 900]}},
                {"name": "窗_004_过梁", "bounding_box": {"min": [4120, 760, 2300], "max": [4220, 1190, 2700]}},
                {"name": "墙_022_左段", "bounding_box": {"min": [2740, 6790, 0], "max": [6260, 6990, 2700]}},
                {"name": "梁下洞口_001_过梁", "bounding_box": {"min": [1600, 6790, 2100], "max": [2740, 6990, 2700]}},
                {"name": "地面_客厅", "layer": "Floors", "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]}},
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["missing_count"] == 0
    assert result["bbox_mismatch_count"] == 0
    assert result["status"] == "passed"

    # The window leaf itself is not the wall. Without the sill and header the wall is still missing.
    only_leaf = verify_scene_against_design_model(
        project,
        query_fn=lambda **_k: {
            "entities": [
                {"name": "窗_004", "bounding_box": {"min": [4120, 760, 900], "max": [4220, 1190, 2300]}},
                {"name": "地面_客厅", "layer": "Floors", "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]}},
            ]
        },
    )
    assert any(item["id"] == "wall_011" for item in only_leaf["missing"])


def test_verify_matches_wall_pieces_by_design_id(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    path = project / "design_model.json"
    path.write_text(
        json.dumps(
            {
                "walls": {
                    "wall_011": {"path": [[4170, 1190, 0], [4170, 760, 0]], "thickness": 100, "name": "墙_011"},
                },
                "openings": {
                    "window_004": {"name": "窗_004", "type": "window", "host_wall": "wall_011"},
                },
                "spaces": {"space_001": {"name": "客厅"}},
                "components": {},
                "metadata": {},
            }
        ),
        encoding="utf-8",
    )

    def query_fn(**_kwargs):
        return {
            "entities": [
                {
                    "name": "窗_004_窗台",
                    "toolman_wall_id": "wall_011",
                    "bounding_box": {"min": [4120, 760, 0], "max": [4220, 1190, 900]},
                },
                {
                    "name": "窗_004_过梁",
                    "attributes": {"toolman_wall_id": "wall_011"},
                    "bounding_box": {"min": [4120, 760, 2300], "max": [4220, 1190, 2700]},
                },
                {
                    "name": "地面_客厅",
                    "layer": "Floors",
                    "toolman_floor_id": "space_001",
                    "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]},
                },
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["status"] == "passed"
    assert result["missing_count"] == 0


def test_verify_accepts_mitered_wall_end_cuts(tmp_path):
    """Oblique joints use end_cuts; path+thickness bbox alone false-fails verify."""
    project = tmp_path / "project"
    init_project(project, template="empty")
    path = project / "design_model.json"
    path.write_text(
        json.dumps(
            {
                "walls": {
                    "wall_005": {
                        "name": "墙_005",
                        "path": [[8319.6, 13595.5, 0.0], [7161.3, 9029.5, 0.0]],
                        "thickness": 240,
                        "end_cuts": {
                            "start": [[8554.9, 14035.0], [8203.3, 13625.0]],
                            "end": [[7196.4, 8680.0], [7030.0, 9000.0]],
                        },
                    }
                },
                "openings": {},
                "spaces": {"space_001": {"name": "客厅"}},
                "components": {},
                "metadata": {},
            }
        ),
        encoding="utf-8",
    )

    def query_fn(**_kwargs):
        return {
            "entities": [
                {
                    "name": "墙_005",
                    "bounding_box": {"min": [7030.0, 8680.0, 0], "max": [8554.9, 14035.0, 2500]},
                },
                {
                    "name": "地面_客厅",
                    "layer": "Floors",
                    "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]},
                },
                # Nested floor faces must not inflate the floor count.
                {"name": "", "layer": "Floors", "entity_type": "face"},
                {"name": "", "layer": "Floors", "entity_type": "face"},
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["bbox_mismatch_count"] == 0
    assert result["counts"]["scene_floors"] == 1
    assert result["status"] == "passed"


def test_verify_flags_same_name_overlapping_groups(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    _write_model(project, {"wall_001": {"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200, "name": "墙_001"}})

    def query_fn(**_kwargs):
        box = {"min": [-100, -100, 0], "max": [4100, 100, 2700]}
        return {
            "entities": [
                {"name": "墙_001", "type": "group", "bounding_box": box},
                {"name": "墙_001", "type": "group", "bounding_box": box},
                {"name": "地面_客厅", "type": "group", "layer": "Floors", "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]}},
                {"name": "地面_客厅", "type": "group", "layer": "Floors", "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]}},
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["status"] == "failed"
    assert result["duplicate_count"] == 2
    assert {item["name"] for item in result["duplicates"]} == {"墙_001", "地面_客厅"}


def test_verify_accepts_same_name_wall_pieces_that_do_not_overlap(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    _write_model(
        project,
        {"wall_011": {"path": [[240, 10500, 0], [5260, 10500, 0]], "thickness": 280, "name": "墙_011"}},
    )

    def query_fn(**_kwargs):
        return {
            "entities": [
                {"name": "墙_011_左段", "type": "group", "bounding_box": {"min": [240, 10360, 50], "max": [2335, 10640, 2550]}},
                {"name": "墙_011_左段", "type": "group", "bounding_box": {"min": [3115, 10360, 50], "max": [3776.5, 10640, 2550]}},
                {"name": "墙_011_左段", "type": "group", "bounding_box": {"min": [4601.5, 10360, 50], "max": [5260, 10640, 2550]}},
                {"name": "地面_客厅", "type": "group", "layer": "Floors", "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]}},
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["duplicate_count"] == 0
    assert result["status"] == "passed"


def test_verify_flags_wall_pieces_outside_the_design_wall(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    _write_model(project, {"wall_001": {"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200, "name": "墙_001"}})

    def query_fn(**_kwargs):
        return {
            "entities": [
                {"name": "墙_001", "bounding_box": {"min": [-100, -100, 0], "max": [5200, 100, 2700]}},
                {"name": "地面_客厅", "layer": "Floors", "bounding_box": {"min": [0, 0, -50], "max": [4000, 3000, 0]}},
            ]
        }

    result = verify_scene_against_design_model(project, query_fn=query_fn)
    assert result["bbox_mismatch_count"] == 1


def test_wall_height_defaults_to_interpreted_clear_height():
    # Agreed single room clear height may fill wall height when no explicit value exists.
    assert resolve_import_wall_height(None, {"rooms": [{"ceiling_mm": 2700}]}) == 2700
    assert resolve_import_wall_height(None, {}) is None
    assert resolve_import_wall_height(2800, {"rooms": [{"ceiling_mm": 2700}]}) == 2800
    assert resolve_import_wall_height(None, {"height_mm": 2800, "height_source": "drawing_dimension"}) == 2800


def test_review_openings_needs_review_when_constraints_exist_but_no_opening(tmp_path):
    project = tmp_path / "project"
    init_project(project, template="empty")
    source = tmp_path / "plan.png"
    source.write_bytes(b"\x89PNG\r\n")
    imported = import_floorplan_to_model(project, source_path=source, import_id="import_001")
    constraints = project / ".toolman" / "su" / "imports" / "import_001" / "constraints.json"
    constraints.parent.mkdir(parents=True, exist_ok=True)
    constraints.write_text(
        json.dumps({"opening_constraints": [{"id": "door_1"}]}),
        encoding="utf-8",
    )
    result = review_import_stages(project, imported.get("import_id", "import_001"))
    stages = {stage["stage"]: stage for stage in result["stages"]}
    assert "geometry_qa" in stages
    assert "scene_reconciliation" in stages
    assert result["status"] == result["overall_status"]
    review = review_model_against_import_source(project, imported.get("import_id", "import_001"))
    assert "status" in review
    assert "mismatches" in review
    source = project / ".toolman" / "su" / "imports" / "import_001" / "extracted" / "source_interpretation.json"
    if source.exists():
        interpretation = json.loads(source.read_text(encoding="utf-8"))
        source_walls = interpretation.get("walls") or interpretation.get("wall_segments") or []
        if source_walls:
            assert review["source_counts"]["walls"] == len(source_walls)
        elif review["model_counts"]["walls"]:
            assert review["status"] != "passed"
