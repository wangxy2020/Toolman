"""Phase 2D building-model tests. SketchUp itself is not opened here."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from floorplan_parse.building_geometry_fusion import coordinate_frame, fuse_building_sources
from floorplan_parse.building_geometry_repair import repair_building
from floorplan_parse.building_model import build_building_model, modeling_plan
from floorplan_parse.building_model_quality import assess_building_quality
from floorplan_parse.sketchup_component_registry import lookup_component
from floorplan_parse.sketchup_model_sync import diff_models
from floorplan_parse.sketchup_wall_builder import plan_walls, wall_footprint


def _rect_interpretation(**overrides) -> dict:
    walls = [
        {"wall_id": "wall_001", "path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200, "height": 2800, "source": "cad_vector"},
        {"wall_id": "wall_002", "path": [[4000, 0, 0], [4000, 3000, 0]], "thickness": 200, "height": 2800, "source": "cad_vector"},
        {"wall_id": "wall_003", "path": [[4000, 3000, 0], [0, 3000, 0]], "thickness": 200, "height": 2800, "source": "cad_vector"},
        {"wall_id": "wall_004", "path": [[0, 3000, 0], [0, 0, 0]], "thickness": 200, "height": 2800, "source": "cad_vector"},
    ]
    document = {
        "source": {"source_type": "vector"},
        "height_mm": 2800,
        "walls": walls,
        "openings": [
            {
                "opening_id": "door_001",
                "type": "door",
                "host_wall": "wall_001",
                "host_status": "hosted",
                "width": 900,
                "height": 2100,
                "sill_height": 0,
                "offset": 1200,
                "width_source": "dimension_mark",
            }
        ],
        "rooms": [
            {
                "id": "room_001",
                "polygon": [[100, 100], [3900, 100], [3900, 2900], [100, 2900]],
                "boundary_walls": ["wall_001", "wall_002", "wall_003", "wall_004"],
                "area_m2": 10.64,
            }
        ],
        "interior_objects": [
            {
                "object_id": "obj_001",
                "object_type": "bed",
                "room_id": "room_001",
                "width": 1500,
                "depth": 2000,
                "height": 500,
                "rotation": 0,
                "dimension_source": "cad_geometry",
                "source": "cad_vector",
            }
        ],
        "scale_calibration": {"usable_for_engineering_mm": True, "pixel_to_mm": 1},
    }
    document.update(overrides)
    return document


def test_rectangle_model_keeps_mm_and_opening_cut():
    model = build_building_model(_rect_interpretation())
    assert model["units"] == "mm"
    wall = model["floors"][0]["walls"][0]
    assert wall["footprint"]
    assert wall["openings"]
    assert wall["openings"][0]["width"] == 900
    assert wall["height"] == 2800
    assert model["sketchup_verified"] is False
    plan = modeling_plan(model)
    assert plan["confirmation_required"] is True
    assert plan["execute"] is False
    assert plan["sketchup_verified"] is False


def test_pixel_coordinates_block_3d_plan():
    document = _rect_interpretation(source={"source_type": "raster"}, scale_calibration={"usable_for_engineering_mm": False})
    frame = coordinate_frame(document)
    assert frame["units"] == "px"
    assert frame["sketchUp_ready"] is False
    model = build_building_model(document)
    assert model["modeling_status"] == "blocked"
    plan = modeling_plan(model)
    assert plan["steps"] == []


def test_missing_height_stays_unknown():
    document = _rect_interpretation()
    document["height_mm"] = None
    for wall in document["walls"]:
        wall["height"] = None
    document["openings"][0]["height"] = None
    document["interior_objects"][0]["height"] = None
    model = build_building_model(document)
    assert model["floors"][0]["wall_height"] is None
    assert model["floors"][0]["walls"][0]["height"] is None
    assert model["floors"][0]["openings"][0]["modeling_status"] == "incomplete"
    assert model["floors"][0]["objects"][0]["geometry_mode"] in {"2d_contour", "placeholder_unconfirmed"}
    assert model["modeling_status"] != "ready"


def test_repair_does_not_bridge_opening_gap():
    fused = {
        "walls": [
            {"wall_id": "wall_a", "path": [[0, 0, 0], [1000, 0, 0]], "thickness": 200},
            {"wall_id": "wall_b", "path": [[1006, 0, 0], [2000, 0, 0]], "thickness": 200},
        ],
        "openings": [{"opening_id": "door_001", "host_wall": "wall_a", "width": 900}],
        "rooms": [],
        "objects": [],
    }
    repaired = repair_building(fused, snap=8)
    assert repaired["walls"][0]["path"][-1][0] == 1000
    assert any(item["repair_type"] == "endpoint_snap_skipped" for item in repaired["repairs"])


def test_duplicate_wall_keeps_higher_priority():
    document = _rect_interpretation()
    document["walls"].append({"wall_id": "wall_dup", "path": [[0, 0, 0], [4000, 0, 0]], "thickness": 180, "source": "raster_vision"})
    fused = fuse_building_sources(document)
    ids = [wall["wall_id"] for wall in fused["walls"]]
    assert "wall_001" in ids
    assert "wall_dup" not in ids
    assert fused["conflicts"]


def test_component_registry_reports_missing_mapping():
    mapped = lookup_component("bed")
    assert mapped["component_path"] == "Furniture/Bed"
    missing = lookup_component("unknown_object")
    assert missing["mapping_status"] == "component_needed"
    assert missing["default_dimensions"] is None


def test_locked_object_is_not_overwritten():
    previous = build_building_model(_rect_interpretation())
    previous["floors"][0]["objects"][0]["manually_verified"] = True
    previous["floors"][0]["objects"][0]["dimensions"]["width"] = 1600
    current = build_building_model(_rect_interpretation())
    sync = diff_models(previous, current)
    assert "obj_001" in sync["locked"]
    assert sync["conflict"]


def test_incremental_diff_detects_unchanged_and_added():
    first = build_building_model(_rect_interpretation())
    second = build_building_model(_rect_interpretation())
    sync = diff_models(first, second)
    assert sync["unchanged"]
    document = _rect_interpretation()
    document["interior_objects"].append(
        {"object_id": "obj_002", "object_type": "sofa", "room_id": "room_001", "height": None, "source": "cad_vector"}
    )
    third = build_building_model(document)
    added = diff_models(first, third)
    assert "obj_002" in added["added"]


def test_quality_is_itemized_and_not_a_single_score():
    model = build_building_model(_rect_interpretation())
    quality = assess_building_quality(model)
    assert "geometry_quality" in quality
    assert "dimension_quality" in quality
    assert "topology_quality" in quality
    assert "score" not in quality
    assert quality["validation_status"] in {"ready", "partial", "review_required", "blocked"}


def test_wall_footprint_uses_thickness():
    footprint = wall_footprint({"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200})
    assert footprint
    ys = [point[1] for point in footprint]
    assert max(ys) - min(ys) == 200
    planned = plan_walls(
        [{"wall_id": "wall_001", "path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200, "height": None}],
        [],
        "floor_01",
    )
    assert planned["walls"][0]["modeling_status"] == "incomplete"
    assert planned["walls"][0]["operation"] is None


def test_stage_writes_report_without_claiming_sketchup(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    interp = tmp_path / "scripts" / "su_phases" / "source_interpretation.json"
    interp.parent.mkdir(parents=True)
    interp.write_text(json.dumps(_rect_interpretation()), encoding="utf-8")
    from floorplan_parse import building_model_stage

    result = building_model_stage.run_building_model_stage(interp)
    assert (tmp_path / ".toolman" / "su" / "building_model.json").is_file()
    assert (tmp_path / ".toolman" / "su" / "building_model_quality.json").is_file()
    assert not (tmp_path / "scripts" / "su_phases" / "building_model_report.html").exists()
    assert result["plan"]["sketchup_verified"] is False
    assert result["model"]["sketchup_verified"] is False


def test_real_sketchup_metrics_are_unmeasured():
    metrics = {"wall_size_error": None, "entity_valid_ratio": None, "status": "尚未测量"}
    assert metrics["status"] == "尚未测量"
    assert metrics["entity_valid_ratio"] is None
