"""D2 acceptance tests. Assertions only; SketchUp itself is not opened."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MCP = ROOT.parents[6] / "vendor" / "cad" / "sketchup" / "mcp_server"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(MCP) not in sys.path:
    sys.path.insert(0, str(MCP))

from floorplan_parse.building_heights import collect_heights
from floorplan_parse.building_model import build_building_model, modeling_plan
from floorplan_parse.cad_room_reconstruction import reconstruct_cad_rooms
from floorplan_parse.helpers_11 import write_interpretation_preserving_lock
from floorplan_parse.sketchup_component_audit import audit_components
from floorplan_parse.sketchup_model_sync import diff_models
from floorplan_parse.sketchup_verify_model import verification_report
from mcp_server.project_init import init_project
from mcp_server.tools.import_pipeline import import_floorplan_to_model, resolve_import_wall_height
from mcp_server.tools.modeling_preconditions import object_permission, validate_modeling_preconditions
from mcp_server.tools.project_executor import execute_project_execution_plan


def _walls(closed: bool = True) -> list[dict]:
    walls = [
        {"wall_id": "wall_s", "path": [[0, 0, 0], [6000, 0, 0]], "thickness": 200, "height": 2800},
        {"wall_id": "wall_e", "path": [[6000, 0, 0], [6000, 3000, 0]], "thickness": 200, "height": 2800},
        {"wall_id": "wall_n", "path": [[6000, 3000, 0], [0, 3000, 0]], "thickness": 200, "height": 2800},
        {"wall_id": "wall_w", "path": [[0, 3000, 0], [0, 0, 0]], "thickness": 200, "height": 2800},
        {"wall_id": "wall_mid", "path": [[3000, 0, 0], [3000, 3000, 0]], "thickness": 120, "height": 2800},
    ]
    if not closed:
        walls = walls[:3]
    return walls


def _sample(**overrides) -> dict:
    document = {
        "source": {"source_type": "vector"},
        "confirmed": True,
        "modeling_status": "ready",
        "height_mm": 2800,
        "height_source": "drawing_dimension",
        "scale": {"width": 6000, "depth": 3000},
        "space_candidates": [
            {
                "id": "space_candidate",
                "type": "other",
                "footprint": [[0, 0, 0], [6000, 0, 0], [6000, 3000, 0], [0, 3000, 0]],
            }
        ],
        "walls": _walls(),
        "openings": [
            {"opening_id": "door_001", "type": "door", "host_wall": "wall_mid", "width": 900, "height": 2100, "offset": 800},
            {"opening_id": "window_001", "type": "window", "host_wall": "wall_s", "width": 1200, "height": 1400, "sill_height": 900, "offset": 600},
        ],
        "rooms": [
            {"id": "room_a", "name": "卧室", "x": 1500, "y": 1500, "polygon": [[200, 200], [2800, 200], [2800, 2800], [200, 2800]], "closure_status": "closed"},
            {"id": "room_b", "name": "书房", "x": 4500, "y": 1500, "polygon": [[3200, 200], [5800, 200], [5800, 2800], [3200, 2800]], "closure_status": "closed"},
        ],
        "furniture": [
            {"id": "sofa_001", "object_type": "sofa", "room_id": "room_a", "height": 800, "width": 1800, "geometry": [[400, 400], [2200, 400], [2200, 1200], [400, 1200]]},
            {"id": "toilet_001", "object_type": "toilet", "room_id": "room_b", "height": 780, "width": 400, "geometry": [[5000, 400], [5400, 400], [5400, 1100], [5000, 1100]]},
        ],
        "interior_objects": [
            {"object_id": "sofa_001", "object_type": "sofa", "room_id": "room_a", "height": 800, "source": "cad_vector"},
            {"object_id": "toilet_001", "object_type": "toilet", "room_id": "room_b", "height": 780, "source": "cad_vector"},
        ],
    }
    document.update(overrides)
    return document


def test_standard_sample_can_plan_complete_objects():
    model = build_building_model(_sample())
    walls = model["floors"][0]["walls"]
    assert walls and all(wall["height"] == 2800 for wall in walls)
    assert all(wall.get("blocking_reasons") is not None for wall in walls)
    ready = [wall for wall in walls if wall["modeling_status"] == "ready"]
    assert ready
    plan = modeling_plan(model)
    assert plan["execute"] is False
    assert plan["sketchup_verified"] is False


def test_missing_wall_height_blocks_complete_3d_wall():
    document = _sample(height_mm=None, height_source="unknown")
    for wall in document["walls"]:
        wall["height"] = None
    model = build_building_model(document)
    assert all(wall["height"] is None for wall in model["floors"][0]["walls"])
    assert all(wall["modeling_status"] != "ready" for wall in model["floors"][0]["walls"])
    assert not any(step.get("tool") in {"create_wall", "create_wall_with_openings"} for step in modeling_plan(model)["steps"])
    assert resolve_import_wall_height(None, document) is None
    assert resolve_import_wall_height(None, {"rooms": [{"ceiling_mm": 2700}]}) == 2700
    assert resolve_import_wall_height(None, {"rooms": [{"ceiling_mm": 2700}, {"ceiling_mm": 2800}]}) is None


def test_missing_door_height_blocks_complete_door():
    document = _sample()
    document["openings"][0]["height"] = None
    model = build_building_model(document)
    door = model["floors"][0]["openings"][0]
    assert door["height"] is None
    assert door["modeling_status"] != "ready"
    assert "height" in door["missing_dimensions"]


def test_unclosed_room_blocks_complete_floor():
    rebuilt = reconstruct_cad_rooms(_walls(closed=False), [{"name": "客厅", "x": 1500, "y": 1500}])
    assert rebuilt["forced_closure"] is False
    assert rebuilt["rooms"][0]["closure_status"] in {"open_space", "incomplete"}
    assert rebuilt["rooms"][0]["polygon"] is None
    document = _sample()
    document["rooms"] = [{"id": "room_open", "name": "客厅", "closure_status": "incomplete"}]
    model = build_building_model(document)
    assert model["floors"][0]["rooms"] == []
    assert model["floors"][0]["omitted_rooms"][0]["room_id"] == "room_open"
    assert not any(step.get("room_id") == "room_open" for step in modeling_plan(model)["steps"])


def test_cad_rooms_rectangle_adjacent_corridor_open_and_irregular():
    rectangle = reconstruct_cad_rooms(
        [
            {"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200},
            {"path": [[4000, 0, 0], [4000, 3000, 0]], "thickness": 200},
            {"path": [[4000, 3000, 0], [0, 3000, 0]], "thickness": 200},
            {"path": [[0, 3000, 0], [0, 0, 0]], "thickness": 200},
        ],
        [{"name": "卧室", "x": 2000, "y": 1500}],
    )
    assert rectangle["rooms"][0]["closure_status"] == "closed"
    assert len(rectangle["rooms"][0]["polygon"]) >= 3
    assert rectangle["rooms"][0]["boundary_source"] == "cad_wall_segments"

    adjacent = reconstruct_cad_rooms(_walls(), [{"name": "卧室", "x": 1500, "y": 1500}, {"name": "书房", "x": 4500, "y": 1500}])
    assert [room["closure_status"] for room in adjacent["rooms"]] == ["closed", "closed"]
    assert adjacent["rooms"][0]["polygon"] != adjacent["rooms"][1]["polygon"]

    corridor_walls = [
        {"path": [[0, 0, 0], [8000, 0, 0]], "thickness": 200},
        {"path": [[8000, 0, 0], [8000, 1200, 0]], "thickness": 200},
        {"path": [[8000, 1200, 0], [0, 1200, 0]], "thickness": 200},
        {"path": [[0, 1200, 0], [0, 0, 0]], "thickness": 200},
    ]
    corridor = reconstruct_cad_rooms(corridor_walls, [{"name": "走廊", "x": 4000, "y": 600}])
    assert corridor["rooms"][0]["closure_status"] == "closed"

    opened = reconstruct_cad_rooms(
        [
            {"path": [[0, 0, 0], [5000, 0, 0]], "thickness": 200},
            {"path": [[5000, 0, 0], [5000, 4000, 0]], "thickness": 200},
            {"path": [[0, 4000, 0], [0, 0, 0]], "thickness": 200},
        ],
        [{"name": "客餐厅", "x": 2000, "y": 2000}],
    )
    assert opened["rooms"][0]["closure_status"] in {"open_space", "incomplete"}
    assert opened["rooms"][0]["polygon"] is None

    irregular_walls = [
        {"path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200},
        {"path": [[4000, 0, 0], [4000, 1500, 0]], "thickness": 200},
        {"path": [[4000, 1500, 0], [2000, 1500, 0]], "thickness": 200},
        {"path": [[2000, 1500, 0], [2000, 3000, 0]], "thickness": 200},
        {"path": [[2000, 3000, 0], [0, 3000, 0]], "thickness": 200},
        {"path": [[0, 3000, 0], [0, 0, 0]], "thickness": 200},
    ]
    irregular = reconstruct_cad_rooms(irregular_walls, [{"name": "异形", "x": 1000, "y": 1000}])
    assert irregular["rooms"][0]["closure_status"] == "closed"
    xs = [point[0] for point in irregular["rooms"][0]["polygon"]]
    ys = [point[1] for point in irregular["rooms"][0]["polygon"]]
    assert max(xs) - min(xs) > 1000
    assert max(ys) - min(ys) > 1000
    assert len(irregular["rooms"][0]["polygon"]) >= 4


def test_missing_components_are_reported():
    report = audit_components([ROOT])
    assert report["component_load_verified"] is False
    assert report["missing_components"]
    assert all(item["reason"] == "skp_not_found" for item in report["missing_components"])


def test_blocked_old_entry_cannot_execute(tmp_path):
    init_project(tmp_path, template="empty")
    phases = tmp_path / "scripts" / "su_phases"
    phases.mkdir(parents=True)
    (phases / "source_interpretation.json").write_text(json.dumps(_sample(confirmed=False, modeling_status="blocked")), encoding="utf-8")
    (phases / "building_model_quality.json").write_text(json.dumps({"validation_status": "blocked"}), encoding="utf-8")
    result = execute_project_execution_plan(tmp_path, execute_fn=lambda **_kwargs: {"status": "success"})
    assert result["status"] == "not_executed"
    assert result["sketchup_verified"] is False
    gate = validate_modeling_preconditions(tmp_path, require_confirmation=True)
    assert gate["execute_allowed"] is False


def test_locked_interpretation_is_not_overwritten(tmp_path):
    path = tmp_path / "source_interpretation.json"
    original = {"locked": True, "walls": [{"wall_id": "wall_s", "locked": True, "height": 2800}]}
    path.write_text(json.dumps(original), encoding="utf-8")
    written = write_interpretation_preserving_lock(path, {"walls": [{"wall_id": "wall_s", "height": 2500}]})
    assert written.name == "source_interpretation.reparse.json"
    assert json.loads(path.read_text(encoding="utf-8"))["walls"][0]["height"] == 2800


def test_partial_permission_is_object_level():
    ready = object_permission("wall", {"path": [[0, 0, 0], [1000, 0, 0]], "thickness": 200, "height": 2800})
    partial = object_permission("wall", {"path": [[0, 0, 0], [1000, 0, 0]], "thickness": 200, "height": None})
    blocked = object_permission("wall", {"thickness": 200, "height": 2800})
    assert ready["modeling_status"] == "ready"
    assert partial["modeling_status"] == "partial"
    assert blocked["modeling_status"] == "blocked"
    document = _sample(modeling_status="partial")
    document["walls"][0]["height"] = None
    model = build_building_model(document)
    statuses = {wall["wall_id"]: wall["modeling_status"] for wall in model["floors"][0]["walls"]}
    assert statuses["wall_s"] != "ready"
    assert any(wall["height"] == 2800 and wall["modeling_status"] != "blocked" for wall in model["floors"][0]["walls"] if wall["wall_id"] != "wall_s")


def test_incremental_sync_does_not_duplicate():
    first = build_building_model(_sample())
    second = build_building_model(_sample())
    sync = diff_models(first, second)
    assert sync["added"] == []
    assert sync["unchanged"]


def test_sketchup_stays_unverified():
    report = verification_report()
    assert report["sketchup_verified"] is False
    assert report["states"]["sketchup_opened"] is False
    assert report["states"]["sketchup_reopened"] is False
    assert report["states"]["solid_validated"] is False
    heights = collect_heights({"rooms": [{"name": "客厅", "ceiling_mm": 2700}]})
    assert heights["records"]["wall_height"]["value"] is None
    assert heights["room_clear_heights"][0]["clear_height"] == 2700


def test_rescale_keeps_unknown_wall_height(tmp_path):
    from mcp_server.tools.import_pipeline import rescale_imported_model

    init_project(tmp_path, template="empty")
    source = tmp_path / "plan.png"
    source.write_bytes(b"\x89PNG\r\n")
    import_floorplan_to_model(tmp_path, source_path=source, import_id="import_001", width=6000, depth=4000)
    result = rescale_imported_model(tmp_path, "import_001", target_width=8000)
    from mcp_server.resources.design_model_schema import load_design_model

    model, errors = load_design_model(str(tmp_path / "design_model.json"))
    assert errors == []
    assert result["status"] == "rescaled"
    assert all(wall.get("height") is None for wall in model["walls"].values())
    assert 2500 not in [wall.get("height") for wall in model["walls"].values()]


def test_import_records_preconditions_without_inventing_height(tmp_path):
    init_project(tmp_path, template="empty")
    source = tmp_path / "plan.png"
    source.write_bytes(b"\x89PNG\r\n")
    phases = tmp_path / "scripts" / "su_phases"
    phases.mkdir(parents=True)
    interpretation = phases / "source_interpretation.json"
    interpretation.write_text(json.dumps(_sample(height_mm=None, height_source="unknown", confirmed=False)), encoding="utf-8")
    result = import_floorplan_to_model(
        tmp_path,
        source_path=source,
        import_id="import_001",
        source_interpretation_path=interpretation,
        overwrite=True,
    )
    assert result["sketchup_verified"] is False
    assert "modeling_preconditions" in result
    if (tmp_path / "design_model.json").is_file():
        from mcp_server.resources.design_model_schema import load_design_model

        model, _errors = load_design_model(str(tmp_path / "design_model.json"))
        heights = [wall.get("height") for wall in ((model or {}).get("walls") or {}).values()]
        assert 2500 not in heights
