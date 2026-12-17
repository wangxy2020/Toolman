"""Place furniture already stored by a floorplan parse."""

from __future__ import annotations

import json
from pathlib import Path

from mcp_server.resources.design_model_schema import create_empty_template, load_design_model, save_design_model
from mcp_server.tools.parsed_furniture import place_parsed_furniture


def _project(tmp_path: Path) -> Path:
    model = create_empty_template("furniture")
    model["walls"] = {
        "wall_south": {"path": [[0, 0, 0], [4000, 0, 0]], "height": 2500, "thickness": 120},
    }
    model["components"] = {
        "furn_001": {
            "type": "table",
            "name": "圆桌",
            "position": [1685.0, 7474.8, 0.0],
            "rotation": 0.0,
            "dimensions": {"width": 1000.0, "depth": 1000.0, "height": 750.0},
            "layer": "Furniture",
            "execution_policy": "preview_only",
            "source": {
                "kind": "import_layout",
                "placement_status": "candidate",
            },
        },
        "furn_002": {
            "type": "cabinet",
            "name": "冰箱",
            "position": [565.0, 6724.8, 0.0],
            "dimensions": {"width": 650.0, "depth": 910.0, "height": 750.0},
            "layer": "Furniture",
            "execution_policy": "preview_only",
            "source": {
                "kind": "import_layout",
                "placement_status": "needs_alignment",
            },
        },
    }
    path = tmp_path / "design_model.json"
    saved, errors = save_design_model(str(path), model)
    assert saved, errors
    return path


def test_place_parsed_furniture_uses_saved_size_and_leaves_walls(tmp_path: Path):
    path = _project(tmp_path)
    seen: list[dict] = []

    def fake_execute(operations, stop_on_error=True):
        seen.extend(operations)
        return {
            "status": "success",
            "results": [
                {
                    "operation_id": op["operation_id"],
                    "ok": True,
                    "status": "success",
                    "result": {"entity_id": "9001"},
                }
                for op in operations
            ],
        }

    result = place_parsed_furniture(str(tmp_path), execute_fn=fake_execute)
    assert result["status"] == "partial"
    assert result["placed_count"] == 1
    assert result["placed"][0]["name"] == "圆桌"
    assert seen[0]["payload"]["name"] == "圆桌"
    assert seen[0]["payload"]["dimensions"]["width"] == 1000.0
    assert seen[0]["payload"]["position"] == [1685.0, 7474.8, 0.0]
    assert seen[0]["payload"]["procedural_fallback"] == "box_component"
    assert all(op["operation_type"] == "place_component" for op in seen)

    loaded, errors = load_design_model(str(path))
    assert errors == []
    assert loaded is not None
    assert loaded["walls"]["wall_south"]["height"] == 2500
    assert loaded["components"]["furn_001"]["entity_id"] == "9001"
    assert loaded["components"]["furn_001"]["execution_policy"] == "execute"
    assert loaded["components"]["furn_002"].get("entity_id") is None
    stored = json.loads((tmp_path / "design_furniture.json").read_text(encoding="utf-8"))
    assert stored["components"]["furn_001"]["name"] == "圆桌"


def test_place_parsed_furniture_does_not_duplicate_placed_items(tmp_path: Path):
    path = _project(tmp_path)
    model, _ = load_design_model(str(path))
    assert model is not None
    model["components"]["furn_001"]["entity_id"] = "9001"
    model["components"]["furn_001"]["execution"] = {"status": "success", "entity_ids": ["9001"]}
    model["components"]["furn_002"]["source"]["placement_status"] = "candidate"
    save_design_model(str(path), model)

    def fake_execute(operations, stop_on_error=True):
        assert [op["operation_id"] for op in operations] == ["place_furn_002"]
        return {
            "status": "success",
            "results": [
                {
                    "operation_id": "place_furn_002",
                    "ok": True,
                    "result": {"entity_id": "9002"},
                }
            ],
        }

    result = place_parsed_furniture(str(tmp_path), execute_fn=fake_execute)
    assert result["status"] == "success"
    assert result["already_placed_count"] == 1
    assert result["placed_count"] == 1


def test_place_parsed_furniture_replaces_after_clear_execution_feedback(tmp_path: Path):
    from mcp_server.tools.import_pipeline import clear_execution_feedback

    path = _project(tmp_path)
    model, _ = load_design_model(str(path))
    assert model is not None
    model["components"]["furn_001"]["entity_id"] = "9001"
    model["components"]["furn_001"]["execution"] = {"status": "success", "entity_ids": ["9001"]}
    model["components"]["furn_002"]["source"]["placement_status"] = "candidate"
    clear_execution_feedback(model)
    save_design_model(str(path), model)

    def fake_execute(operations, stop_on_error=True):
        assert [op["operation_id"] for op in operations] == ["place_furn_001", "place_furn_002"]
        return {
            "status": "success",
            "results": [
                {
                    "operation_id": op["operation_id"],
                    "ok": True,
                    "result": {"entity_id": f"new-{op['operation_id']}"},
                }
                for op in operations
            ],
        }

    result = place_parsed_furniture(str(tmp_path), execute_fn=fake_execute)
    assert result["status"] == "success"
    assert result["already_placed_count"] == 0
    assert result["placed_count"] == 2


def test_place_parsed_furniture_uses_the_latest_import_only(tmp_path: Path):
    path = _project(tmp_path)
    model, _ = load_design_model(str(path))
    assert model is not None
    model["import_sessions"] = {
        "review_old": {
            "status": "imported",
            "source_file": "old.dwg",
            "source_type": "dwg",
        },
        "review_new": {
            "status": "imported",
            "source_file": "new.dwg",
            "source_type": "dwg",
        },
    }
    model.setdefault("metadata", {})["execution_sync"] = {
        "details": {"import_id": "review_new"},
    }
    model["components"]["furn_old"] = {
        "type": "table",
        "name": "旧圆桌",
        "position": [100.0, 100.0, 0.0],
        "dimensions": {"width": 800.0, "depth": 800.0, "height": 750.0},
        "layer": "Furniture",
        "source": {
            "kind": "import_layout",
            "import_id": "review_old",
            "placement_status": "candidate",
        },
    }
    model["components"]["furn_001"]["source"]["import_id"] = "review_new"
    save_design_model(str(path), model)

    seen: list[str] = []

    def fake_execute(operations, stop_on_error=True):
        seen.extend(op["operation_id"] for op in operations)
        return {
            "status": "success",
            "results": [
                {
                    "operation_id": op["operation_id"],
                    "ok": True,
                    "result": {"entity_id": "9003"},
                }
                for op in operations
            ],
        }

    result = place_parsed_furniture(str(tmp_path), execute_fn=fake_execute)
    assert seen == ["place_furn_001"]
    assert result["placed_count"] == 1
    assert any(item["id"] == "furn_old" for item in result["skipped"])
