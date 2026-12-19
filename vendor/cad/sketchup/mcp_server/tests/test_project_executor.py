"""Tests for project truth to bridge execution planning."""

import json

import pytest

from mcp_server.project_init import init_project
from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.tools.project_executor import (
    build_project_execution_plan,
    execute_project_execution_plan,
    resolve_project_skp_path,
)
from mcp_server.tools.import_pipeline import import_floorplan_to_model
from design_model_io import read_saved_design_model


def test_build_project_execution_plan_from_bathroom_project(tmp_path):
    init_project(tmp_path, template="bathroom")

    plan = build_project_execution_plan(tmp_path)
    operation_types = [operation["operation_type"] for operation in plan["bridge_operations"]]
    component_ids = [
        operation["payload"].get("component_id")
        for operation in plan["bridge_operations"]
        if operation["operation_type"] == "place_component"
    ]

    assert plan["operation_count"] == 10
    assert plan["skipped_instances"] == []
    assert operation_types[:4] == ["create_wall"] * 4
    assert plan["bridge_operations"][0]["payload"]["space_id"] == "bathroom_001"
    assert plan["bridge_operations"][0]["payload"]["wall_side"] == "south"
    assert "bathroom_door_700" in component_ids
    assert "toilet_floor_mounted_basic" in component_ids
    assert "vanity_wall_600" in component_ids
    assert "mirror_wall_500" in component_ids
    assert "ceiling_light_basic" in component_ids
    assert operation_types[-1] == "get_scene_info"


def test_sized_furniture_without_library_ref_is_placed_as_a_box(tmp_path):
    init_project(tmp_path, template="empty")
    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert errors == []
    design_model["components"]["furn_box"] = {
        "type": "sofa",
        "name": "现场沙发",
        "position": [1000, 800, 0],
        "dimensions": {"width": 1800, "depth": 900, "height": 800},
        "layer": "Furniture",
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    plan = build_project_execution_plan(tmp_path)
    placed = [
        operation
        for operation in plan["bridge_operations"]
        if operation["payload"].get("instance_id") == "furn_box"
    ]
    assert plan["skipped_instances"] == []
    assert placed[0]["payload"]["procedural_fallback"] == "box_component"
    assert placed[0]["payload"]["dimensions"]["width"] == 1800


def test_lighting_without_skp_keeps_fallback_dimensions(tmp_path):
    init_project(tmp_path, template="empty")
    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert errors == []
    design_model["metadata"]["ceiling_height"] = 2800
    design_model["lighting"]["light_001"] = {
        "type": "spotlight",
        "name": "客厅筒灯",
        "position": [1200, 900, 2800],
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    plan = build_project_execution_plan(tmp_path)
    lights = [
        operation
        for operation in plan["bridge_operations"]
        if operation["operation_type"] == "place_lighting"
    ]
    assert lights[0]["payload"]["procedural_fallback"] == "box_light"
    assert lights[0]["payload"]["dimensions"]["width"] == 150
    assert lights[0]["payload"]["anchor"] == "ceiling"
    assert lights[0]["payload"]["name"] == "客厅筒灯"


def test_registered_project_skp_is_used_on_the_next_plan(tmp_path):
    from mcp_server.tools.local_library_search import save_project_library

    init_project(tmp_path, template="empty")
    asset = tmp_path / "assets" / "components" / "project_sofa.skp"
    asset.parent.mkdir(parents=True, exist_ok=True)
    asset.write_text("skp", encoding="utf-8")
    saved_library, library_errors = save_project_library(
        tmp_path,
        {
            "version": "1.0",
            "components": [
                {
                    "id": "project_sofa",
                    "name": "现场沙发",
                    "category": "furniture",
                    "dimensions": {"width": 1800, "depth": 900, "height": 800},
                    "bounds": {"min": [0, 0, 0], "max": [1800, 900, 800]},
                    "insertion_point": {
                        "offset": [900, 450, 0],
                        "description": "Center bottom",
                    },
                    "anchors": {"bottom": "floor"},
                    "clearance": {},
                    "assets": {
                        "skp_path": "assets/components/project_sofa.skp",
                        "procedural_fallback": "box_component",
                    },
                    "license": {"type": "unknown", "source": "project_local"},
                    "aliases": {"zh-CN": ["现场沙发"]},
                }
            ],
        },
    )
    assert saved_library, library_errors

    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert errors == []
    design_model["components"]["furn_box"] = {
        "type": "sofa",
        "name": "现场沙发",
        "component_ref": "project_sofa",
        "position": [1000, 800, 0],
        "dimensions": {"width": 1800, "depth": 900, "height": 800},
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    plan = build_project_execution_plan(tmp_path)
    placed = next(
        operation
        for operation in plan["bridge_operations"]
        if operation["payload"].get("instance_id") == "furn_box"
    )
    assert placed["payload"]["skp_path"].endswith("assets/components/project_sofa.skp")
    assert placed["payload"]["component_id"] == "project_sofa"


def test_build_project_execution_plan_reports_missing_component_ref(tmp_path):
    init_project(tmp_path, template="empty")
    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert errors == []
    assert design_model is not None
    design_model["components"]["missing_001"] = {
        "type": "fixture",
        "name": "Missing fixture",
        "component_ref": "missing_component",
        "position": [0, 0, 0],
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    plan = build_project_execution_plan(tmp_path)

    assert plan["skipped_count"] == 1
    assert plan["skipped_instances"] == [
        {
            "kind": "component",
            "id": "missing_001",
            "reason": "component not found: missing_component",
        }
    ]


def test_build_project_execution_plan_from_imported_floorplan(tmp_path):
    init_project(tmp_path, template="empty")
    source = tmp_path / "floorplan.pdf"
    source.write_bytes(b"floorplan")
    import_floorplan_to_model(
        tmp_path,
        source_path=source,
        import_id="import_001",
        width=5000,
        depth=3000,
            wall_height=2800,
    )

    plan = build_project_execution_plan(tmp_path)
    operation_types = [operation["operation_type"] for operation in plan["bridge_operations"]]

    assert plan["skipped_count"] == 0
    assert plan["operation_count"] == 5
    assert operation_types.count("create_wall") == 2
    assert operation_types.count("create_wall_with_openings") == 2
    assert operation_types.count("create_box") == 0
    assert operation_types[-1] == "get_scene_info"
    assert plan["bridge_operations"][0]["payload"]["wall_id"] == "import_001_wall_east"
    south_wall = next(
        operation
        for operation in plan["bridge_operations"]
        if operation["payload"].get("wall_id") == "import_001_wall_south"
    )
    assert south_wall["operation_type"] == "create_wall_with_openings"
    assert south_wall["payload"]["openings"][0]["type"] == "door"
    assert south_wall["payload"]["openings"][0]["height"] == 2100


def test_resolve_project_skp_path_makes_project_relative_paths_absolute(tmp_path):
    resolved = resolve_project_skp_path("assets/components/custom.skp", tmp_path)

    assert resolved == str((tmp_path / "assets" / "components" / "custom.skp").resolve())


def test_execute_project_execution_plan_accepts_injected_executor(tmp_path):
    init_project(tmp_path, template="bathroom")

    def fake_execute(operations, stop_on_error=True):
        results = []
        for operation in operations:
            payload = operation.get("payload", {})
            result = {
                "status": "success",
                "entity_ids": [f"su-{operation['operation_id']}"],
                "spatial_delta": {},
            }
            if operation["operation_type"] == "create_wall_with_openings":
                result["entity_ids"] = [
                    f"su-{operation['operation_id']}-wall-1",
                    f"su-{operation['operation_id']}-wall-2",
                ]
                result["opening_results"] = [
                    {
                        "opening_id": opening["opening_id"],
                        "entity_ids": [f"su-opening_{opening['opening_id']}"],
                        "spatial_delta": {},
                        "status": "success",
                    }
                    for opening in payload.get("openings", [])
                ]
            results.append(
                {
                    "operation_id": operation["operation_id"],
                    "operation_type": operation["operation_type"],
                    "request": {"params": {"payload": payload}},
                    "response": {"result": result},
                    "ok": True,
                }
            )
        return {
            "status": "success",
            "executed_count": len(operations),
            "requested_count": len(operations),
            "results": results,
        }

    result = execute_project_execution_plan(tmp_path, execute_fn=fake_execute)
    design_model = read_saved_design_model(tmp_path / "design_model.json")

    assert result["status"] == "success"
    assert result["execution_sync"]["saved"] is True
    assert result["execution_sync"]["updated_space_walls"] == [
        "bathroom_001.south",
        "bathroom_001.east",
        "bathroom_001.north",
        "bathroom_001.west",
    ]
    assert design_model["spaces"]["bathroom_001"]["execution"]["walls"]["south"][
        "entity_ids"
    ] == ["su-wall_bathroom_001_south"]
    assert design_model["components"]["toilet_001"]["entity_id"] == "su-place_toilet_001"
    assert design_model["metadata"]["execution_sync"]["status"] == "synced"
    assert design_model["metadata"]["execution_sync"]["operation_count"] == 10


def test_execute_project_execution_plan_syncs_imported_walls_and_openings(tmp_path):
    init_project(tmp_path, template="empty")
    source = tmp_path / "floorplan.pdf"
    source.write_bytes(b"floorplan")
    import_floorplan_to_model(tmp_path, source_path=source, import_id="import_001", wall_height=2800)

    def fake_execute(operations, stop_on_error=True):
        results = []
        for operation in operations:
            payload = operation.get("payload", {})
            result = {
                "status": "success",
                "entity_ids": [f"su-{operation['operation_id']}"],
                "spatial_delta": {},
            }
            if operation["operation_type"] == "create_wall_with_openings":
                result["entity_ids"] = [
                    f"su-{operation['operation_id']}-wall-1",
                    f"su-{operation['operation_id']}-wall-2",
                ]
                result["opening_results"] = [
                    {
                        "opening_id": opening["opening_id"],
                        "entity_ids": [f"su-opening_{opening['opening_id']}"],
                        "spatial_delta": {},
                        "status": "success",
                    }
                    for opening in payload.get("openings", [])
                ]
            results.append(
                {
                    "operation_id": operation["operation_id"],
                    "operation_type": operation["operation_type"],
                    "request": {"params": {"payload": payload}},
                    "response": {"result": result},
                    "ok": True,
                }
            )
        return {
            "status": "success",
            "executed_count": len(operations),
            "requested_count": len(operations),
            "results": results,
        }

    result = execute_project_execution_plan(tmp_path, execute_fn=fake_execute)
    design_model = read_saved_design_model(tmp_path / "design_model.json")

    assert result["execution_sync"]["updated_walls"] == [
        "import_001_wall_east",
        "import_001_wall_north",
        "import_001_wall_south",
        "import_001_wall_west",
    ]
    assert result["execution_sync"]["updated_openings"] == [
        "import_001_window_001",
        "import_001_door_001",
    ]
    assert design_model["openings"]["import_001_door_001"]["height"] == 2100
    assert design_model["openings"]["import_001_window_001"]["height"] == 1500
    assert design_model["openings"]["import_001_window_001"]["sill_height"] == 900
    assert design_model["walls"]["import_001_wall_south"]["execution"]["entity_ids"] == [
        "su-wall_import_001_wall_south_with_openings-wall-1",
        "su-wall_import_001_wall_south_with_openings-wall-2",
    ]
    assert design_model["walls"]["import_001_wall_south"]["execution"]["operation_ids"] == [
        "wall_import_001_wall_south_with_openings",
    ]


def test_execute_project_execution_plan_can_clean_before_replay(tmp_path):
    init_project(tmp_path, template="bathroom")
    calls = []

    def fake_execute(operations, stop_on_error=True):
        calls.append([operation["operation_type"] for operation in operations])
        results = []
        for operation in operations:
            payload = operation.get("payload", {})
            results.append(
                {
                    "operation_id": operation["operation_id"],
                    "operation_type": operation["operation_type"],
                    "request": {"params": {"payload": payload}},
                    "response": {
                        "result": {
                            "status": "success",
                            "entity_ids": [f"su-{operation['operation_id']}"],
                            "spatial_delta": {},
                        },
                    },
                    "ok": True,
                }
            )
        return {
            "status": "success",
            "executed_count": len(operations),
            "requested_count": len(operations),
            "results": results,
        }

    result = execute_project_execution_plan(
        tmp_path,
        clean_before_execute=True,
        execute_fn=fake_execute,
    )

    assert result["status"] == "success"
    cleanup_idx = next(i for i, call in enumerate(calls) if call == ["cleanup_model"])
    assert cleanup_idx >= 1
    assert calls[cleanup_idx + 1][0] == "create_wall"
    assert result["pre_execution_cleanup"]["status"] == "success"
    cleanup_info = result["pre_execution_cleanup"]["cleanup_info"]
    # managed: Toolman attrs + AI layers (clears legacy same-named walls).
    assert cleanup_info["toolman_generated"] is True
    assert cleanup_info["layer_names"] == [
        "Walls",
        "Doors",
        "Windows",
        "Fixtures",
        "Furniture",
        "Lighting",
        "Materials",
    ]
    assert result.get("stale_execution_feedback") is not None
    assert "design_model" not in result
    assert "bridge_operations" not in result
    assert "execution_qa" in result
    assert result["generation_id"]


def test_execute_project_execution_plan_can_clean_all_before_replay(tmp_path):
    init_project(tmp_path, template="bathroom")
    cleanup_payloads = []

    def fake_execute(operations, stop_on_error=True):
        if operations[0]["operation_type"] == "cleanup_model":
            cleanup_payloads.append(operations[0]["payload"])
        results = []
        for operation in operations:
            payload = operation.get("payload", {})
            results.append(
                {
                    "operation_id": operation["operation_id"],
                    "operation_type": operation["operation_type"],
                    "request": {"params": {"payload": payload}},
                    "response": {
                        "result": {
                            "status": "success",
                            "entity_ids": [f"su-{operation['operation_id']}"],
                            "spatial_delta": {},
                        },
                    },
                    "ok": True,
                }
            )
        return {
            "status": "success",
            "executed_count": len(operations),
            "requested_count": len(operations),
            "results": results,
        }

    result = execute_project_execution_plan(
        tmp_path,
        clean_before_execute=True,
        clean_scope="all",
        execute_fn=fake_execute,
    )

    assert result["status"] == "success"
    assert cleanup_payloads == [
        {
            "layer_names": None,
            "tag": None,
            "all_entities": True,
            "toolman_generated": False,
        }
    ]
    assert result["post_execution_audit"]["status"] == "passed"


def test_execute_project_execution_plan_fails_when_clean_replay_leaves_layer0(tmp_path):
    init_project(tmp_path, template="bathroom")
    calls = []

    def fake_execute(operations, stop_on_error=True):
        calls.append([operation["operation_type"] for operation in operations])
        results = []
        for operation in operations:
            payload = operation.get("payload", {})
            result = {
                "status": "success",
                "entity_ids": [f"su-{operation['operation_id']}"],
                "spatial_delta": {},
            }
            if operation["operation_type"] == "query_entities":
                result["entities"] = [
                    {
                        "entityID": "stale-001",
                        "type": "group",
                        "layer": "Layer0",
                        "bounding_box": {
                            "min": [0, 0, 0],
                            "max": [500, 500, 300],
                        },
                    }
                ]
            results.append(
                {
                    "operation_id": operation["operation_id"],
                    "operation_type": operation["operation_type"],
                    "request": {"params": {"payload": payload}},
                    "response": {"result": result},
                    "ok": True,
                }
            )
        return {
            "status": "success",
            "executed_count": len(operations),
            "requested_count": len(operations),
            "results": results,
        }

    result = execute_project_execution_plan(
        tmp_path,
        clean_before_execute=True,
        clean_scope="all",
        execute_fn=fake_execute,
    )
    design_model = read_saved_design_model(tmp_path / "design_model.json")

    cleanup_idx = next(i for i, call in enumerate(calls) if call == ["cleanup_model"])
    assert cleanup_idx >= 1
    assert calls[cleanup_idx + 1][0] == "create_wall"
    assert calls[cleanup_idx + 2] == ["query_entities"]
    assert result["status"] == "post_execution_audit_failed"
    assert result["post_execution_audit"]["summary"]["unexpected_entity_count"] == 1
    assert result["post_execution_audit"]["summary"]["unexpected_entities"][0][
        "entityID"
    ] == "stale-001"
    assert not result.get("execution_sync")
    assert "execution_sync" not in design_model["metadata"]


def test_execute_project_execution_plan_stops_when_cleanup_fails(tmp_path):
    init_project(tmp_path, template="bathroom")
    calls = []

    def fake_execute(operations, stop_on_error=True):
        calls.append([operation["operation_type"] for operation in operations])
        return {
            "status": "failed",
            "executed_count": 1,
            "requested_count": 1,
            "results": [
                {
                    "operation_id": operations[0]["operation_id"],
                    "operation_type": operations[0]["operation_type"],
                    "request": {"params": {"payload": operations[0].get("payload", {})}},
                    "response": {"error": {"message": "cleanup failed"}},
                    "ok": False,
                }
            ],
        }

    result = execute_project_execution_plan(
        tmp_path,
        clean_before_execute=True,
        execute_fn=fake_execute,
    )

    assert result["status"] == "cleanup_failed"
    assert ["cleanup_model"] in calls
    assert calls[-1] == ["cleanup_model"]
    assert "execution_report" not in result


@pytest.mark.asyncio
async def test_plan_project_execution_tool_returns_bridge_trace(tmp_path):
    from mcp_server.server import plan_project_execution

    init_project(tmp_path, template="bathroom")

    response = await plan_project_execution(str(tmp_path))
    data = json.loads(response.text)

    assert data["operation_count"] == 10
    assert data["skipped_count"] == 0
    assert data["operation_types"]["create_wall"] >= 4
    assert "bridge_operations" not in data
    assert "design_model" not in data


@pytest.mark.asyncio
async def test_execute_project_model_syncs_entity_ids_to_project(monkeypatch, tmp_path):
    from mcp_server import server

    init_project(tmp_path, template="bathroom")

    def fake_execute(operations, stop_on_error=True):
        results = []
        for operation in operations:
            payload = operation.get("payload", {})
            results.append(
                {
                    "operation_id": operation["operation_id"],
                    "operation_type": operation["operation_type"],
                    "request": {"params": {"payload": payload}},
                    "response": {
                        "result": {
                            "status": "success",
                            "entity_ids": [f"su-{operation['operation_id']}"],
                            "spatial_delta": {},
                        },
                    },
                    "ok": True,
                }
            )
        return {
            "status": "success",
            "executed_count": len(operations),
            "requested_count": len(operations),
            "results": results,
        }

    monkeypatch.setattr(server, "execute_bridge_operations", fake_execute)

    response = await server.execute_project_model(str(tmp_path))
    data = json.loads(response.text)
    design_model = read_saved_design_model(tmp_path / "design_model.json")

    assert data["status"] == "success"
    assert data["execution_sync"]["saved"] is True
    assert data["execution_sync"]["updated_spaces"] == ["bathroom_001"]
    assert "toilet_001" in data["execution_sync"]["updated_components"]
    assert "ceiling_light_001" in data["execution_sync"]["updated_lighting"]
    assert design_model["components"]["toilet_001"]["entity_id"] == "su-place_toilet_001"
    assert design_model["lighting"]["ceiling_light_001"]["entity_id"] == (
        "su-place_ceiling_light_001"
    )
    assert design_model["spaces"]["bathroom_001"]["execution"]["walls"]["west"][
        "entity_ids"
    ] == ["su-wall_bathroom_001_west"]
    assert "wall_bathroom_001_south" in design_model["execution"]["bridge_operations"]
    assert design_model["metadata"]["execution_sync"]["status"] == "synced"


@pytest.mark.asyncio
async def test_execute_project_model_clean_before_execute(monkeypatch, tmp_path):
    from mcp_server import server

    init_project(tmp_path, template="bathroom")
    calls = []

    def fake_execute(operations, stop_on_error=True):
        calls.append([operation["operation_type"] for operation in operations])
        results = []
        for operation in operations:
            payload = operation.get("payload", {})
            results.append(
                {
                    "operation_id": operation["operation_id"],
                    "operation_type": operation["operation_type"],
                    "request": {"params": {"payload": payload}},
                    "response": {
                        "result": {
                            "status": "success",
                            "entity_ids": [f"su-{operation['operation_id']}"],
                            "spatial_delta": {},
                        },
                    },
                    "ok": True,
                }
            )
        return {
            "status": "success",
            "executed_count": len(operations),
            "requested_count": len(operations),
            "results": results,
        }

    monkeypatch.setattr(server, "execute_bridge_operations", fake_execute)

    response = await server.execute_project_model(
        str(tmp_path),
        clean_before_execute=True,
    )
    data = json.loads(response.text)

    assert data["status"] == "success"
    cleanup_idx = next(i for i, call in enumerate(calls) if call == ["cleanup_model"])
    assert cleanup_idx >= 1
    assert calls[cleanup_idx + 1][0] == "create_wall"
    assert data["pre_execution_cleanup"]["status"] == "success"


@pytest.mark.asyncio
async def test_execute_project_model_refuses_skipped_instances_by_default(
    monkeypatch,
    tmp_path,
):
    from mcp_server import server

    init_project(tmp_path, template="empty")
    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert errors == []
    assert design_model is not None
    design_model["components"]["missing_001"] = {
        "type": "fixture",
        "name": "Missing fixture",
        "component_ref": "missing_component",
        "position": [0, 0, 0],
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    called = False

    def fake_execute(operations, stop_on_error=True):
        nonlocal called
        called = True
        return {"status": "success", "executed_count": 0, "requested_count": 0, "results": []}

    monkeypatch.setattr(server, "execute_bridge_operations", fake_execute)

    response = await server.execute_project_model(str(tmp_path))
    data = json.loads(response.text)

    assert data["status"] == "not_executed"
    assert data["skipped_count"] == 1
    assert called is False


def test_cli_plan_execution_outputs_bridge_trace(tmp_path, capsys):
    from mcp_server.cli import main

    init_project(tmp_path, template="bathroom")

    exit_code = main(["plan-execution", str(tmp_path)])
    captured = capsys.readouterr()
    data = json.loads(captured.out)

    assert exit_code == 0
    assert data["operation_count"] == 10
    assert data["skipped_count"] == 0


def test_cli_execute_project_outputs_json(monkeypatch, tmp_path, capsys):
    from mcp_server import cli

    init_project(tmp_path, template="bathroom")

    def fake_execute_project_execution_plan(project_path, **kwargs):
        return {
            "project_path": str(tmp_path.resolve()),
            "status": "success",
            "operation_count": 10,
            "skipped_count": 0,
        }

    monkeypatch.setattr(
        cli,
        "execute_project_execution_plan",
        fake_execute_project_execution_plan,
    )

    exit_code = cli.main(["execute-project", str(tmp_path)])
    captured = capsys.readouterr()
    data = json.loads(captured.out)

    assert exit_code == 0
    assert data["status"] == "success"


def test_build_plan_enriches_wall_standard_fields(tmp_path):
    init_project(tmp_path, template="empty")
    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert errors == []
    assert design_model is not None
    design_model["walls"] = {
        "wall_a": {
            "path": [[0, 0, 0], [3000, 0, 0]],
            "height": 2800,
            "thickness": 200,
            "alignment": "center",
        }
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    plan = build_project_execution_plan(tmp_path)
    wall = plan["design_model"]["walls"]["wall_a"]
    assert wall["unit"] == "mm"
    assert wall["coordinate_system"] == "project_world"
    assert wall["generation_id"] == plan["generation_id"]
    assert wall["geometry_hash"]
    assert plan["geometry_qa"]["passed"] is True
    payload = plan["bridge_operations"][0]["payload"]
    assert payload["toolman_wall_id"] == "wall_a"
    assert payload["toolman_generation_id"] == plan["generation_id"]
    assert payload["toolman_geometry_hash"] == wall["geometry_hash"]


def test_execute_blocks_on_geometry_qa_failure(tmp_path):
    init_project(tmp_path, template="empty")
    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert design_model is not None
    # Non-overlapping walls sharing source_id → A_dup (not auto-culled as solids).
    design_model["walls"] = {
        "w1": {
            "path": [[0, 0, 0], [4000, 0, 0]],
            "height": 2800,
            "thickness": 200,
            "alignment": "center",
            "source_id": "dup_source",
        },
        "w2": {
            "path": [[0, 5000, 0], [4000, 5000, 0]],
            "height": 2800,
            "thickness": 200,
            "alignment": "center",
            "source_id": "dup_source",
        },
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    called = []

    def fake_execute(operations, stop_on_error=True):
        called.append(operations)
        return {"status": "success", "executed_count": 0, "results": []}

    result = execute_project_execution_plan(tmp_path, execute_fn=fake_execute)
    assert result["status"] == "geometry_qa_failed"
    assert called == []
    assert result["execution_qa"]["A_dup"] >= 1
    assert "design_model" not in result  # keep agent payload slim
    assert "blockers" in result["geometry_qa"]
    saved_model, _ = load_design_model(str(design_model_path))
    assert saved_model is not None
    assert saved_model["metadata"]["execution_qa"]["A_dup"] >= 1


def test_execute_rolls_back_generation_on_bridge_failure(tmp_path):
    init_project(tmp_path, template="empty")
    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert design_model is not None
    design_model["walls"] = {
        "wall_a": {
            "path": [[0, 0, 0], [3000, 0, 0]],
            "height": 2800,
            "thickness": 200,
            "alignment": "center",
        }
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    calls = []

    def fake_execute(operations, stop_on_error=True):
        calls.append([op["operation_type"] for op in operations])
        if operations[0]["operation_type"] == "cleanup_model":
            return {
                "status": "success",
                "executed_count": 1,
                "results": [
                    {
                        "operation_id": "cleanup",
                        "operation_type": "cleanup_model",
                        "ok": True,
                        "request": {"params": {"payload": operations[0]["payload"]}},
                        "response": {"result": {"status": "success"}},
                    }
                ],
            }
        return {
            "status": "failed",
            "executed_count": 0,
            "results": [
                {
                    "operation_id": operations[0]["operation_id"],
                    "operation_type": operations[0]["operation_type"],
                    "ok": False,
                    "request": {"params": {"payload": operations[0].get("payload", {})}},
                    "response": {"error": "boom"},
                }
            ],
        }

    result = execute_project_execution_plan(
        tmp_path,
        clean_before_execute=True,
        execute_fn=fake_execute,
    )
    assert result["status"] == "failed"
    # explode query → cleanup (toolman) → create attempt → generation rollback cleanup
    cleanup_idx = next(i for i, call in enumerate(calls) if call == ["cleanup_model"])
    assert cleanup_idx >= 1
    assert "create_wall" in calls[cleanup_idx + 1]
    assert calls[cleanup_idx + 2] == ["cleanup_model"]
    assert result["generation_rollback"]["status"] == "success"
    assert result["generation_id"]
    assert "design_model" not in result


def test_second_plan_same_geometry_hash_is_stable(tmp_path):
    init_project(tmp_path, template="empty")
    design_model_path = tmp_path / "design_model.json"
    design_model, errors = load_design_model(str(design_model_path))
    assert design_model is not None
    design_model["walls"] = {
        "wall_a": {
            "path": [[0, 0, 0], [3000, 0, 0]],
            "height": 2800,
            "thickness": 200,
            "alignment": "center",
        }
    }
    saved, save_errors = save_design_model(str(design_model_path), design_model)
    assert saved, save_errors

    plan1 = build_project_execution_plan(tmp_path)
    hash1 = plan1["design_model"]["walls"]["wall_a"]["geometry_hash"]
    # Persist enriched walls then rebuild — hash must stay stable across generations.
    save_design_model(str(design_model_path), plan1["design_model"])
    plan2 = build_project_execution_plan(tmp_path)
    hash2 = plan2["design_model"]["walls"]["wall_a"]["geometry_hash"]
    assert hash1 == hash2
    assert plan1["generation_id"] != plan2["generation_id"]


def test_wall_outliner_name_strips_import_prefix():
    from mcp_server.tools.project_executor import wall_outliner_name

    assert wall_outliner_name("import_001_wall_087") == "墙_087"
    assert wall_outliner_name("import_002_wall_12") == "墙_12"
    assert wall_outliner_name("wall_003") == "墙_003"
    assert wall_outliner_name("custom", {"name": "客厅_南墙"}) == "客厅_南墙"


def test_full_height_opening_keeps_the_wall_height():
    from mcp_server.tools.project_executor import resolve_opening_verticals

    height, sill, assumed = resolve_opening_verticals(
        {"type": "opening", "height": 2800.0, "sill_height": 0.0},
        {"height": 2800.0},
    )
    assert (height, sill, assumed) == (2800.0, 0.0, [])


def test_low_wall_window_keeps_a_usable_height():
    from mcp_server.tools.project_executor import resolve_opening_verticals

    height, sill, assumed = resolve_opening_verticals(
        {"type": "window"},
        {"height": 1030.0},
    )
    assert height >= 900.0
    assert sill + height <= 1030.0
    assert "height" in assumed
    assert "sill_height" in assumed


def test_execute_project_model_rejects_empty_design_without_walls(tmp_path):
    init_project(tmp_path)
    called = False

    def fake_execute(*_args, **_kwargs):
        nonlocal called
        called = True
        return {"status": "success", "executed_count": 0, "requested_count": 0, "results": []}

    result = execute_project_execution_plan(
        tmp_path,
        clean_before_execute=True,
        execute_fn=fake_execute,
    )

    assert result["status"] == "not_executed"
    assert "还没有墙" in str(result.get("reason") or "")
    assert called is False
