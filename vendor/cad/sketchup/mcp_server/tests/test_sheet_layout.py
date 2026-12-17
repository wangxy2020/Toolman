"""Furniture/MEP sheet merge, preview overlay, and structured corrections."""

from __future__ import annotations

import json
from pathlib import Path

from mcp_server.resources.design_model_schema import create_empty_template, save_design_model
from mcp_server.tools.design_model_preview import render_design_model_preview
from mcp_server.tools.project_executor import build_project_execution_plan
from mcp_server.tools.sheet_layout import (
    align_layout_points,
    apply_design_model_correction,
    is_preview_only_instance,
    merge_sheet_layout_into_design_model,
)
from mcp_server.tools.import_pipeline import (
    apply_design_model_correction_file,
    merge_sheet_into_design_model,
)
from design_model_io import read_saved_design_model


def _walls() -> dict:
    return {
        "wall_south": {"path": [[0, 0, 0], [4000, 0, 0]], "height": 2800, "thickness": 120},
        "wall_east": {"path": [[4000, 0, 0], [4000, 3000, 0]], "height": 2800, "thickness": 120},
        "wall_north": {"path": [[4000, 3000, 0], [0, 3000, 0]], "height": 2800, "thickness": 120},
        "wall_west": {"path": [[0, 3000, 0], [0, 0, 0]], "height": 2800, "thickness": 120},
    }


def test_offset_furniture_aligns_onto_wall_plan():
    items = [
        {"id": "furn_001", "name": "圆桌", "nearest_room": "餐厅", "x": 12000, "y": 8000},
        {"id": "furn_002", "name": "冰箱", "nearest_room": "厨房", "x": 12800, "y": 8600},
    ]
    rooms = [
        {"name": "餐厅", "x_local": 1500, "y_local": 1200},
        {"name": "厨房", "x_local": 2500, "y_local": 1800},
    ]
    alignment = align_layout_points(items, walls=_walls(), rooms=rooms)
    assert alignment["status"] == "aligned"
    assert alignment["method"] == "room_centroid"
    shifted = (items[0]["x"] + alignment["dx"], items[0]["y"] + alignment["dy"])
    assert 0 <= shifted[0] <= 4000
    assert 0 <= shifted[1] <= 3000


def test_merge_writes_preview_only_components_without_touching_walls():
    model = create_empty_template("sheet")
    model["walls"] = _walls()
    interpretation = {
        "rooms": [{"name": "餐厅", "x_local": 2000, "y_local": 1500}],
        "furniture": [
            {
                "id": "furn_001",
                "name": "圆桌",
                "nearest_room": "餐厅",
                "x": 9000,
                "y": 7000,
                "width_mm": 1000,
                "depth_mm": 1000,
            }
        ],
        "mep": {"items": []},
    }
    before_walls = json.dumps(model["walls"], sort_keys=True)
    result = merge_sheet_layout_into_design_model(
        model,
        interpretation,
        import_id="import_furn",
        sheet_role="furniture",
    )
    assert result["component_count"] == 1
    assert json.dumps(model["walls"], sort_keys=True) == before_walls
    component = next(iter(model["components"].values()))
    assert is_preview_only_instance(component) is True
    assert component["source"]["placement_status"] == "candidate"
    assert 0 <= component["position"][0] <= 4000


def test_preview_draws_furniture_labels(tmp_path: Path):
    model = create_empty_template("preview")
    model["walls"] = _walls()
    model["components"] = {
        "furn_001": {
            "type": "table",
            "name": "圆桌",
            "position": [2000, 1500, 0],
            "dimensions": {"width": 1000, "depth": 1000, "height": 750},
            "bounds": {"min": [1500, 1000, 0], "max": [2500, 2000, 750]},
        }
    }
    preview = render_design_model_preview(model, tmp_path / "preview.svg")
    svg = (tmp_path / "preview.svg").read_text(encoding="utf-8")
    assert preview["component_count"] == 1
    assert "圆桌" in svg
    assert "家具 1" in svg


def test_preview_draws_doors_and_windows_on_their_host_walls(tmp_path: Path):
    model = create_empty_template("openings")
    model["walls"] = _walls()
    model["openings"] = {
        "door_001": {"type": "door", "host_wall": "wall_south", "offset": 500, "width": 900, "swing_direction": "right"},
        "window_001": {"type": "window", "host_wall": "wall_north", "offset": 1000, "width": 1500, "sill_height": 900},
        "orphan": {"type": "window", "host_wall": "missing", "offset": 0, "width": 900},
    }
    render_design_model_preview(model, tmp_path / "preview.svg")
    svg = (tmp_path / "preview.svg").read_text(encoding="utf-8")
    assert "门 1" in svg and "窗 1" in svg
    assert svg.count('stroke="#7c3aed"') == 3
    assert svg.count('stroke="#0284c7"') == 4


def test_preview_reviews_openings_clipped_below_the_drawing_width(tmp_path: Path):
    model = create_empty_template("clipped")
    model["walls"] = _walls()
    model["openings"] = {
        "window_001": {
            "type": "window",
            "host_wall": "wall_north",
            "offset": 1000,
            "width": 868.5,
            "source": {"opening_evidence": {"measured_width": 900.0, "width_source": "opening_geometry"}},
        }
    }
    model["metadata"] = {
        "topology": {"status": "validated", "passed": True},
        "geometry_qa": {"status": "passed", "passed": True},
        "opening_resolution": {
            "execute_conflicts": {
                "adjusted_openings": [
                    {"opening_id": "window_001", "from": {"width": 900.0}, "to": {"width": 868.5}}
                ]
            }
        },
    }
    render_design_model_preview(model, tmp_path / "preview.svg")
    svg = (tmp_path / "preview.svg").read_text(encoding="utf-8")
    assert "QA REVIEW" in svg
    assert "QA PASSED" not in svg


def test_preview_draws_beam_passages_without_a_door_leaf(tmp_path: Path):
    model = create_empty_template("passage")
    model["walls"] = _walls()
    model["openings"] = {
        "passage_001": {"type": "opening", "host_wall": "wall_south", "offset": 500, "width": 1700, "height": 2150},
    }
    render_design_model_preview(model, tmp_path / "preview.svg")
    svg = (tmp_path / "preview.svg").read_text(encoding="utf-8")
    assert "梁下洞口 1" in svg and "门 0" in svg
    assert svg.count('stroke="#475569" stroke-width="1.6" stroke-dasharray') == 2
    assert "<polyline" not in svg


def test_preview_only_furniture_does_not_block_wall_execute(tmp_path: Path):
    model = create_empty_template("exec")
    model["walls"] = _walls()
    model["components"] = {
        "furn_001": {
            "type": "table",
            "name": "圆桌",
            "position": [2000, 1500, 0],
            "execution_policy": "preview_only",
            "source": {"placement_status": "candidate", "kind": "import_layout"},
        }
    }
    save_design_model(str(tmp_path / "design_model.json"), model)
    plan = build_project_execution_plan(tmp_path, hydrate_from_source_interpretation=False)
    assert plan.get("skipped_instances") == []
    assert not any(
        operation.get("operation_type") == "place_component"
        for operation in plan.get("bridge_operations") or []
    )


def test_structured_correction_moves_furniture_and_logs_revision(tmp_path: Path):
    model = create_empty_template("edit")
    model["walls"] = _walls()
    model["components"] = {
        "furn_001": {
            "type": "table",
            "name": "圆桌",
            "position": [2000, 1500, 0],
            "dimensions": {"width": 1000, "depth": 1000, "height": 750},
        }
    }
    save_design_model(str(tmp_path / "design_model.json"), model)
    result = apply_design_model_correction_file(
        tmp_path,
        target_kind="component",
        target_id="furn_001",
        patch={"position": [1800, 1400, 0]},
        summary="把圆桌往左移",
    )
    saved = read_saved_design_model(tmp_path / "design_model.json")
    assert result["status"] == "applied"
    assert saved["components"]["furn_001"]["position"] == [1800, 1400, 0]
    assert saved["metadata"]["revisions"][0]["summary"] == "把圆桌往左移"
    assert saved["metadata"]["execution_sync"]["status"] == "dirty"


def test_merge_sheet_tool_preserves_existing_walls(tmp_path: Path):
    model = create_empty_template("merge")
    model["walls"] = _walls()
    save_design_model(str(tmp_path / "design_model.json"), model)
    interpretation = {
        "version": "1.1",
        "rooms": [{"name": "餐厅", "x_local": 2000, "y_local": 1500}],
        "furniture": [
            {"id": "furn_001", "name": "沙发", "nearest_room": "餐厅", "x": 2000, "y": 1500}
        ],
        "space_candidates": [],
    }
    path = tmp_path / "furniture_si.json"
    path.write_text(json.dumps(interpretation), encoding="utf-8")
    result = merge_sheet_into_design_model(
        tmp_path,
        source_interpretation_path=path,
        import_id="sheet_furn",
        sheet_role="furniture",
    )
    saved = read_saved_design_model(tmp_path / "design_model.json")
    assert result["walls_preserved"] is True
    assert len(saved["walls"]) == 4
    assert saved["components"]
