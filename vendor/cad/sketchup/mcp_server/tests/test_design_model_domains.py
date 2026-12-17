"""The design model is stored as an index plus one file per discipline."""

from __future__ import annotations

import json
from pathlib import Path

from mcp_server.resources.design_model_schema import (
    create_empty_template,
    load_design_model,
    save_design_model,
)
from mcp_server.tools.sheet_layout import merge_sheet_layout_into_design_model

DOMAIN_NAMES = (
    "design_architecture.json",
    "design_furniture.json",
    "design_ceiling.json",
    "design_mep.json",
    "design_elevations.json",
    "design_finishes.json",
    "design_presentation.json",
)


def _walls() -> dict:
    return {
        "wall_south": {"path": [[0, 0, 0], [4000, 0, 0]], "height": 2800, "thickness": 120},
        "wall_east": {"path": [[4000, 0, 0], [4000, 3000, 0]], "height": 2800, "thickness": 120},
        "wall_north": {"path": [[4000, 3000, 0], [0, 3000, 0]], "height": 2800, "thickness": 120},
        "wall_west": {"path": [[0, 3000, 0], [0, 0, 0]], "height": 2800, "thickness": 120},
    }


def test_empty_project_writes_index_without_empty_disciplines(tmp_path: Path):
    saved, errors = save_design_model(str(tmp_path / "design_model.json"), create_empty_template("empty"))
    assert saved is True
    assert errors == []
    stored = json.loads((tmp_path / "design_model.json").read_text(encoding="utf-8"))
    assert stored.get("kind") == "design_model_index"
    assert "walls" not in stored
    for name in DOMAIN_NAMES:
        assert not (tmp_path / name).exists()
    loaded, load_errors = load_design_model(str(tmp_path / "design_model.json"))
    assert load_errors == []
    assert loaded is not None
    assert loaded["walls"] == {}
    assert loaded["components"] == {}


def test_architecture_and_furniture_split_into_discipline_files(tmp_path: Path):
    model = create_empty_template("split")
    model["walls"] = _walls()
    model["spaces"] = {
        "space_001": {
            "type": "living_room",
            "bounds": {"min": [0, 0, 0], "max": [4000, 3000, 2800]},
        }
    }
    model["components"] = {
        "furn_001": {"type": "table", "name": "圆桌", "position": [2000, 1500, 0]}
    }
    model["metadata"]["source_room_ceilings"] = [{"name": "客厅", "ceiling_mm": 2500}]
    model["import_sessions"] = {
        "import_001": {
            "source_file": "plan.dxf",
            "source_type": "dxf",
            "status": "imported",
        }
    }
    saved, errors = save_design_model(str(tmp_path / "design_model.json"), model)
    assert saved is True, errors
    stored = json.loads((tmp_path / "design_model.json").read_text(encoding="utf-8"))
    assert stored["kind"] == "design_model_index"
    assert "walls" not in stored
    assert "import_sessions" not in stored
    architecture = json.loads((tmp_path / "design_architecture.json").read_text(encoding="utf-8"))
    furniture = json.loads((tmp_path / "design_furniture.json").read_text(encoding="utf-8"))
    assert len(architecture["walls"]) == 4
    assert furniture["components"]["furn_001"]["name"] == "圆桌"
    assert not (tmp_path / "design_ceiling.json").exists()
    assert not (tmp_path / "design_mep.json").exists()
    sessions = json.loads((tmp_path / ".toolman" / "su" / "import_sessions.json").read_text(encoding="utf-8"))
    assert sessions["import_sessions"]["import_001"]["status"] == "imported"
    loaded, load_errors = load_design_model(str(tmp_path / "design_model.json"))
    assert load_errors == []
    assert loaded is not None
    assert len(loaded["walls"]) == 4
    assert loaded["components"]["furn_001"]["name"] == "圆桌"
    assert loaded["import_sessions"]["import_001"]["status"] == "imported"
    assert loaded["metadata"]["source_room_ceilings"][0]["ceiling_mm"] == 2500


def test_plan_height_marks_go_to_elevations(tmp_path: Path):
    model = create_empty_template("elev")
    model["walls"] = _walls()
    merge_sheet_layout_into_design_model(
        model,
        {
            "rooms": [{"name": "餐厅", "x_local": 2000, "y_local": 1500, "ceiling_mm": 2500}],
            "furniture": [],
            "mep": {"items": []},
            "door_height_marks": [{"mm": 1890, "text": "门洞高1890mm"}],
            "beam_height_marks": [{"mm": 2150, "text": "梁下2150mm"}],
        },
        import_id="sheet_arch",
        sheet_role="architectural",
    )
    saved, errors = save_design_model(str(tmp_path / "design_model.json"), model)
    assert saved is True, errors
    stored = json.loads((tmp_path / "design_model.json").read_text(encoding="utf-8"))
    assert "elevations" not in stored
    elevations = json.loads((tmp_path / "design_elevations.json").read_text(encoding="utf-8"))
    assert elevations["elevations"]["marks"]["door_height_marks"][0]["mm"] == 1890


def test_ceiling_and_mep_split_when_they_have_content(tmp_path: Path):
    model = create_empty_template("later")
    model["walls"] = _walls()
    model["lighting"] = {"light_001": {"type": "recessed_light", "position": [2000, 1500, 2500]}}
    model["mep"] = {"sock_001": {"domain": "electrical", "position": [1200, 800, 300]}}
    saved, errors = save_design_model(str(tmp_path / "design_model.json"), model)
    assert saved is True, errors
    assert (tmp_path / "design_ceiling.json").exists()
    assert (tmp_path / "design_mep.json").exists()
    loaded, load_errors = load_design_model(str(tmp_path / "design_model.json"))
    assert load_errors == []
    assert loaded is not None
    assert "light_001" in loaded["lighting"]
    assert "sock_001" in loaded["mep"]


def test_saving_a_legacy_index_keeps_discipline_files(tmp_path: Path):
    model = create_empty_template("index-save")
    model["walls"] = _walls()
    model["components"] = {
        "furn_001": {"type": "table", "name": "圆桌", "position": [2000, 1500, 0]}
    }
    path = tmp_path / "design_model.json"
    index = {
        "kind": "design_model_index",
        "version": "1.0",
        "project_name": "index-save",
        "domains": {
            "architecture": {"file": "design_architecture.json"},
            "furniture": {"file": "design_furniture.json"},
        },
        "metadata": {},
    }
    (tmp_path / "design_architecture.json").write_text(
        json.dumps({"walls": model["walls"], "spaces": {}, "openings": {}}),
        encoding="utf-8",
    )
    (tmp_path / "design_furniture.json").write_text(
        json.dumps({"components": model["components"]}),
        encoding="utf-8",
    )
    path.write_text(json.dumps(index), encoding="utf-8")
    saved, errors = save_design_model(str(path), index)
    assert saved is True, errors
    stored = json.loads(path.read_text(encoding="utf-8"))
    assert stored["kind"] == "design_model_index"
    architecture = json.loads((tmp_path / "design_architecture.json").read_text(encoding="utf-8"))
    furniture = json.loads((tmp_path / "design_furniture.json").read_text(encoding="utf-8"))
    assert len(architecture["walls"]) == 4
    assert furniture["components"]["furn_001"]["name"] == "圆桌"


def test_legacy_index_with_missing_domain_file_is_refused(tmp_path: Path):
    path = tmp_path / "design_model.json"
    (tmp_path / "design_furniture.json").write_text(
        json.dumps({"components": {"furn_001": {"type": "table", "name": "圆桌"}}}),
        encoding="utf-8",
    )
    index = {
        "kind": "design_model_index",
        "domains": {
            "architecture": {"file": "design_architecture.json"},
            "furniture": {"file": "design_furniture.json"},
        },
    }
    path.write_text(json.dumps(index), encoding="utf-8")
    saved, errors = save_design_model(str(path), index)
    assert saved is False
    assert any("design_architecture.json" in error for error in errors)
    assert (tmp_path / "design_furniture.json").exists()


def test_legacy_single_file_still_loads(tmp_path: Path):
    model = create_empty_template("legacy")
    model["walls"] = _walls()
    path = tmp_path / "design_model.json"
    path.write_text(json.dumps(model), encoding="utf-8")
    loaded, errors = load_design_model(str(path))
    assert errors == []
    assert loaded is not None
    assert len(loaded["walls"]) == 4
