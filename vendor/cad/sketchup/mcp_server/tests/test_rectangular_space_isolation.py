"""Rectangular room must not replay leftover CAD walls from a prior parse."""

from __future__ import annotations

import json
from pathlib import Path

from mcp_server.project_init import init_project
from mcp_server.resources.design_model_schema import save_design_model
from mcp_server.tools.project_executor import build_project_execution_plan
from mcp_server.tools.space_execute import (
    build_and_execute_rectangular_space,
    isolate_rectangular_room_truth,
    upsert_rectangular_space,
)


def _seed_leftover_cad_walls(root: Path, wall_count: int = 12) -> None:
    design_model_path = root / "design_model.json"
    design_model = json.loads(design_model_path.read_text(encoding="utf-8"))
    walls: dict[str, object] = {}
    for index in range(wall_count):
        wall_id = f"import_001_wall_{index:03d}"
        x0 = float(index * 1000)
        walls[wall_id] = {
            "path": [[x0, 0.0, 0.0], [x0 + 900.0, 0.0, 0.0]],
            "height": 2800.0,
            "thickness": 200.0,
            "source": {"import_id": "import_001"},
        }
    design_model["walls"] = walls
    design_model["openings"] = {
        "import_001_door_001": {
            "host_wall": "import_001_wall_000",
            "type": "door",
            "width": 900,
            "height": 2100,
            "offset": 100,
        }
    }
    design_model["spaces"]["old_bedroom"] = {
        "type": "bedroom",
        "bounds": {"min": [0, 0, 0], "max": [3000, 3000, 2800]},
        "center": [1500, 1500, 1400],
        "source": {"import_id": "import_001"},
    }
    saved, errors = save_design_model(str(design_model_path), design_model)
    assert saved, errors


def test_isolate_rectangular_room_truth_clears_cad_walls(tmp_path: Path) -> None:
    init_project(tmp_path, template="empty")
    _seed_leftover_cad_walls(tmp_path)
    upsert_rectangular_space(
        str(tmp_path),
        space_id="living_room",
        width=4460,
        depth=3030,
        height=2500,
        wall_thickness=260,
    )
    isolated = isolate_rectangular_room_truth(str(tmp_path), space_id="living_room")
    design_model = json.loads((tmp_path / "design_model.json").read_text(encoding="utf-8"))

    assert isolated["cleared_walls"] == 12
    assert design_model["walls"] == {}
    assert design_model["openings"] == {}
    assert list(design_model["spaces"].keys()) == ["living_room"]


def test_rectangular_execute_emits_only_space_shell_walls(tmp_path: Path) -> None:
    init_project(tmp_path, template="empty")
    _seed_leftover_cad_walls(tmp_path, wall_count=20)

    ops_seen: list[dict] = []

    def fake_execute(operations, stop_on_error=True):  # noqa: ARG001
        ops_seen.extend(operations)
        return {
            "status": "success",
            "executed_count": len(operations),
            "requested_count": len(operations),
            "results": [
                {
                    "operation_id": op["operation_id"],
                    "operation_type": op["operation_type"],
                    "ok": True,
                    "request": {"params": {"payload": op.get("payload", {})}},
                    "response": {
                        "result": {
                            "status": "success",
                            "entity_ids": [f"su-{op['operation_id']}"],
                            "spatial_delta": {},
                        }
                    },
                }
                for op in operations
            ],
        }

    # Call through plan builder flags that build_and_execute uses, after isolation.
    upsert_rectangular_space(
        str(tmp_path),
        space_id="living_room",
        width=4000,
        depth=5000,
        height=3000,
    )
    isolate_rectangular_room_truth(str(tmp_path), space_id="living_room")
    plan = build_project_execution_plan(
        tmp_path,
        include_spaces=True,
        include_walls=False,
        include_openings=False,
        include_components=False,
        include_lighting=False,
        include_scene_info=False,
        hydrate_from_source_interpretation=False,
    )
    from mcp_server.tools.project_executor import execute_project_execution_plan

    result = execute_project_execution_plan(
        tmp_path,
        clean_before_execute=False,
        include_spaces=True,
        include_walls=False,
        include_openings=False,
        include_components=False,
        include_lighting=False,
        include_scene_info=False,
        hydrate_from_source_interpretation=False,
        execute_fn=fake_execute,
    )

    wall_ops = [op for op in ops_seen if op["operation_type"] == "create_wall"]
    wall_ids = [
        op["payload"].get("wall_id") or op["payload"].get("name") for op in wall_ops
    ]
    design_model = json.loads((tmp_path / "design_model.json").read_text(encoding="utf-8"))

    assert result["status"] == "success"
    assert plan["operation_count"] == 4
    assert len(wall_ops) == 4
    assert all(isinstance(wid, str) and "import_001" not in wid for wid in wall_ids)
    assert design_model["walls"] == {}
    assert list(design_model["spaces"].keys()) == ["living_room"]


def test_build_and_execute_rectangular_space_isolates_before_bridge(tmp_path: Path, monkeypatch) -> None:
    init_project(tmp_path, template="empty")
    _seed_leftover_cad_walls(tmp_path, wall_count=8)

    captured: dict[str, object] = {}

    def fake_execute(project_path, **kwargs):
        captured["kwargs"] = kwargs
        design_model = json.loads(
            (Path(project_path) / "design_model.json").read_text(encoding="utf-8")
        )
        captured["walls"] = design_model.get("walls")
        captured["spaces"] = list((design_model.get("spaces") or {}).keys())
        return {"status": "success", "operation_count": 4, "results": []}

    monkeypatch.setattr(
        "mcp_server.tools.space_execute.execute_project_execution_plan",
        fake_execute,
    )

    result = build_and_execute_rectangular_space(
        str(tmp_path),
        width=4460,
        depth=3030,
        height=2500,
        wall_thickness=260,
        clean_before_execute=True,
    )

    assert result["isolated"]["cleared_walls"] == 8
    assert captured["walls"] == {}
    assert captured["spaces"] == ["living_room"]
    assert captured["kwargs"]["include_walls"] is False
    assert captured["kwargs"]["hydrate_from_source_interpretation"] is False
