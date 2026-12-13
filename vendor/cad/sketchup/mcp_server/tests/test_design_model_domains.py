"""Domain split for architecture, furniture, ceiling, MEP, and elevations."""

from __future__ import annotations

import json
from pathlib import Path

from mcp_server.resources.design_model_schema import (
    create_empty_template,
    load_design_model,
    save_design_model,
)
from mcp_server.tools.sheet_layout import merge_sheet_layout_into_design_model


def _walls() -> dict:
    return {
        "wall_south": {"path": [[0, 0, 0], [4000, 0, 0]], "height": 2800, "thickness": 120},
        "wall_east": {"path": [[4000, 0, 0], [4000, 3000, 0]], "height": 2800, "thickness": 120},
        "wall_north": {"path": [[4000, 3000, 0], [0, 3000, 0]], "height": 2800, "thickness": 120},
        "wall_west": {"path": [[0, 3000, 0], [0, 0, 0]], "height": 2800, "thickness": 120},
    }


def test_empty_project_writes_index_without_domain_files(tmp_path: Path):
    saved, errors = save_design_model(str(tmp_path / "design_model.json"), create_empty_template("empty"))
    assert saved is True
    assert errors == []
    index = json.loads((tmp_path / "design_model.json").read_text(encoding="utf-8"))
    assert index["kind"] == "design_model_index"
    assert "walls" not in index
    assert index["domains"] == {}
    for name in (
        "design_architecture.json",
        "design_furniture.json",
        "design_ceiling.json",
        "design_mep.json",
        "design_elevations.json",
    ):
        assert not (tmp_path / name).exists()
    loaded, load_errors = load_design_model(str(tmp_path / "design_model.json"))
    assert load_errors == []
    assert loaded is not None
    assert loaded["walls"] == {}
    assert loaded["components"] == {}


def test_architecture_and_furniture_create_only_present_domains(tmp_path: Path):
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
    saved, errors = save_design_model(str(tmp_path / "design_model.json"), model)
    assert saved is True, errors
    assert (tmp_path / "design_architecture.json").exists()
    assert (tmp_path / "design_furniture.json").exists()
    assert not (tmp_path / "design_ceiling.json").exists()
    assert not (tmp_path / "design_mep.json").exists()
    assert not (tmp_path / "design_elevations.json").exists()
    architecture = json.loads((tmp_path / "design_architecture.json").read_text(encoding="utf-8"))
    furniture = json.loads((tmp_path / "design_furniture.json").read_text(encoding="utf-8"))
    assert len(architecture["walls"]) == 4
    assert furniture["components"]["furn_001"]["name"] == "圆桌"
    loaded, load_errors = load_design_model(str(tmp_path / "design_model.json"))
    assert load_errors == []
    assert loaded is not None
    assert len(loaded["walls"]) == 4
    assert loaded["components"]["furn_001"]["name"] == "圆桌"
    assert loaded["metadata"]["source_room_ceilings"][0]["ceiling_mm"] == 2500


def test_plan_height_marks_create_elevations_file_without_ceiling_or_mep(tmp_path: Path):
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
    assert (tmp_path / "design_architecture.json").exists()
    assert (tmp_path / "design_elevations.json").exists()
    assert not (tmp_path / "design_ceiling.json").exists()
    assert not (tmp_path / "design_mep.json").exists()
    elevations = json.loads((tmp_path / "design_elevations.json").read_text(encoding="utf-8"))
    assert elevations["elevations"]["marks"]["door_height_marks"][0]["mm"] == 1890


def test_ceiling_and_mep_files_appear_only_when_those_domains_have_content(tmp_path: Path):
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


def test_saving_raw_index_keeps_existing_domain_files(tmp_path: Path):
    model = create_empty_template("index-save")
    model["walls"] = _walls()
    model["components"] = {
        "furn_001": {"type": "table", "name": "圆桌", "position": [2000, 1500, 0]}
    }
    path = tmp_path / "design_model.json"
    saved, errors = save_design_model(str(path), model)
    assert saved is True, errors
    index = json.loads(path.read_text(encoding="utf-8"))
    saved, errors = save_design_model(str(path), index)
    assert saved is True, errors
    assert (tmp_path / "design_architecture.json").exists()
    assert (tmp_path / "design_furniture.json").exists()
    loaded, load_errors = load_design_model(str(path))
    assert load_errors == []
    assert loaded is not None
    assert len(loaded["walls"]) == 4
    assert loaded["components"]["furn_001"]["name"] == "圆桌"


def test_saving_index_with_missing_domain_file_does_not_delete_the_others(tmp_path: Path):
    model = create_empty_template("missing-domain")
    model["walls"] = _walls()
    model["components"] = {
        "furn_001": {"type": "table", "name": "圆桌", "position": [2000, 1500, 0]}
    }
    path = tmp_path / "design_model.json"
    saved, errors = save_design_model(str(path), model)
    assert saved is True, errors
    (tmp_path / "design_architecture.json").unlink()
    index = json.loads(path.read_text(encoding="utf-8"))
    saved, errors = save_design_model(str(path), index)
    assert saved is False
    assert any("design_architecture.json" in error for error in errors)
    assert (tmp_path / "design_furniture.json").exists()
    furniture = json.loads((tmp_path / "design_furniture.json").read_text(encoding="utf-8"))
    assert furniture["components"]["furn_001"]["name"] == "圆桌"


def test_legacy_single_file_still_loads(tmp_path: Path):
    model = create_empty_template("legacy")
    model["walls"] = _walls()
    path = tmp_path / "design_model.json"
    path.write_text(json.dumps(model), encoding="utf-8")
    loaded, errors = load_design_model(str(path))
    assert errors == []
    assert loaded is not None
    assert len(loaded["walls"]) == 4
