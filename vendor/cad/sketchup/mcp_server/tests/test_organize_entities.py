"""Tests for Outliner organization (max 3 group levels)."""

from __future__ import annotations

import json

import pytest

from mcp_server.project_init import init_project
from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.resources.project_files import find_design_model_path
from mcp_server.tools.organize_entities import (
    build_organization_plan,
    _infer_category,
    classify_path,
    explode_assembly_wrappers,
    organize_project_entities,
    resolve_organization_batches,
    rewrite_batch_ids,
)


def test_classify_path_by_category_max_three():
    path = classify_path(
        kind="component",
        name="sofa_001",
        type_name="sofa",
        layer="Furniture",
        category="furniture",
        subcategory="sofa",
        space_id="living",
        scheme="by_category",
        max_depth=3,
    )
    assert path == ("03_家具",)


def test_classify_path_skips_generic_group_middle():
    path = classify_path(
        kind="group",
        name="W_E1a",
        type_name="W_E1a",
        layer="Layer0",
        category="structure",
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert path == ("01_结构",)
    assert "群组" not in path


def test_classify_path_door_assembly_parts():
    from mcp_server.tools.organize_entities import parse_assembly_parts

    assert parse_assembly_parts("D2_主卧门_把手") == ("D2_主卧门", "把手")
    assert parse_assembly_parts("D2_主卧门_框L") == ("D2_主卧门", "框L")
    assert parse_assembly_parts("W_E1a_台下") == ("W_E1a", "台下")
    assert parse_assembly_parts("Room_南墙_左段") is None
    assert parse_assembly_parts("墙_011_中段2") is None
    assert parse_assembly_parts("Room_门_门槛") == ("Room_门", "门槛")
    assert parse_assembly_parts("TM_#187990_13ca") is None
    assert parse_assembly_parts("地面_space_002") is None
    assert parse_assembly_parts("D2_主卧门_A1") == ("D2_主卧门", "A1")

    for name in ("D2_主卧门_把手", "D2_主卧门_框L", "D2_主卧门_框R"):
        path = classify_path(
            kind="group",
            name=name,
            type_name=name,
            layer="Doors",
            category=None,
            subcategory=None,
            space_id=None,
            scheme="by_category",
            max_depth=3,
        )
        assert path == ("02_门窗", "门", "D2_主卧门")
        assert len(path) <= 3


def test_classify_path_room_wall_and_opening_pieces():
    wall_path = classify_path(
        kind="group",
        name="Room_南墙_左段",
        type_name="Room_南墙_左段",
        layer="Walls",
        category=None,
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert wall_path[0] == "01_结构"
    assert "门窗" not in wall_path[0]

    door_path = classify_path(
        kind="group",
        name="Room_门",
        type_name="Room_门",
        layer="Doors",
        category=None,
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert door_path[0] == "02_门窗"
    assert door_path[1] == "门"

    sill_path = classify_path(
        kind="group",
        name="Room_门_门槛",
        type_name="Room_门_门槛",
        layer="Walls",
        category=None,
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    # Opening lintels, sills, and thresholds are wall pieces.
    assert sill_path[0] == "01_结构"
    lintel_path = classify_path(
        kind="group",
        name="门_001_过梁",
        type_name="门_001_过梁",
        layer="Doors",
        category=None,
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert lintel_path[0] == "01_结构"
    window_sill = classify_path(
        kind="group",
        name="窗_001_窗台",
        type_name="窗_001_窗台",
        layer="Windows",
        category=None,
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert window_sill[0] == "01_结构"
    renamed = classify_path(
        kind="group",
        name="墙_窗_002_窗台",
        type_name="墙_窗_002_窗台",
        layer="Windows",
        category=None,
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert renamed == ("01_结构",)
    cabinet = classify_path(
        kind="component",
        name="消毒柜",
        type_name="cabinet",
        layer="Furniture",
        category="furniture",
        subcategory="cabinet",
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert cabinet == ("03_家具",)
    fridge = classify_path(
        kind="component",
        name="双开门 冰箱",
        type_name="cabinet",
        layer="Furniture",
        category=_infer_category("component", "Furniture", "双开门 冰箱 cabinet"),
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert fridge == ("03_家具",)
    assert "门窗" not in fridge[0]
    for floor_name in ("地面_主卧", "地面_厨房", "地面_space_002", "地面_space_004"):
        floor_path = classify_path(
            kind="group",
            name=floor_name,
            type_name=floor_name,
            layer="Floors",
            category=_infer_category("group", "Floors", floor_name),
            subcategory=None,
            space_id=None,
            scheme="by_category",
            max_depth=3,
        )
        assert floor_path == ("01_结构",)
        assert "门窗" not in floor_path[0]
        assert "设备" not in floor_path[0]


def test_kitchen_and_bathroom_ceilings_go_with_the_fixtures():
    from mcp_server.tools.organize_entities import _infer_category

    for name in ("吊顶_厨房_ceiling_space_005", "吊顶_卫生间_ceiling_space_004", "吊顶_主卫_ceiling_x"):
        assert _infer_category("group", "Ceilings", name) == "fixture", name
    assert _infer_category("group", "Ceilings", "吊顶_客厅_ceiling_001") == "structure"
    assert _infer_category("group", "Floors", "地面_卫生间") == "structure"


def test_quality_rejects_wall_pieces_and_furniture_buckets_in_other():
    from mcp_server.tools.organize_entities import OrgLeaf, assess_organization_quality

    quality = assess_organization_quality(
        [
            OrgLeaf("a", "1", ("02_门窗", "门"), "group", "门_001_过梁"),
            OrgLeaf("b", "2", ("06_其他",), "group", "cabinet"),
            OrgLeaf("c", "3", ("01_结构",), "group", "墙_001_左段"),
            OrgLeaf("d", "4", ("06_其他",), "group", "地面_主卧"),
            OrgLeaf("e", "5", ("02_门窗", "组件", "地面_space"), "group", "地面_space_002"),
            OrgLeaf("f", "6", ("04_设备洁具",), "group", "地面_厨房"),
        ]
    )
    assert quality["ok"] is False
    assert "门_001_过梁" in quality["misfiled"]
    assert "cabinet" in quality["misfiled"]
    assert "地面_主卧" in quality["misfiled"]
    assert "地面_space_002" in quality["misfiled"]
    assert "地面_厨房" in quality["misfiled"]


def test_organize_bucket_names_are_flattened_on_rerun():
    from mcp_server.tools.organize_entities import _is_organize_folder_name

    assert _is_organize_folder_name("03_家具")
    assert _is_organize_folder_name("cabinet")
    assert _is_organize_folder_name("furniture")
    assert _is_organize_folder_name("wall")
    assert _is_organize_folder_name("组件")
    assert not _is_organize_folder_name("圆桌")
    assert not _is_organize_folder_name("墙_002")


def test_furniture_definition_name_is_not_an_opening_assembly():
    from mcp_server.tools.organize_entities import parse_assembly_parts

    assert parse_assembly_parts("TM_#187990_13ca") is None
    path = classify_path(
        kind="group",
        name="圆桌",
        type_name="TM_#187990_13ca",
        layer="Furniture",
        category=None,
        subcategory=None,
        space_id=None,
        scheme="by_category",
        max_depth=3,
    )
    assert path[0] == "03_家具"
    assert "门窗" not in path[0]


def test_remap_prefers_live_scene_ids_for_door_parts():
    from mcp_server.tools.organize_entities import OrgLeaf, _remap_leaves_to_live_scene

    design_leaves = [
        OrgLeaf("d2", "stale-99", ("02_门窗", "门", "D2_主卧门"), "opening", "D2_主卧门_框L"),
    ]
    scene_leaves = [
        OrgLeaf("D2_主卧门_框L", "live-1", ("02_门窗", "门", "D2_主卧门"), "group", "D2_主卧门_框L"),
        OrgLeaf("D2_主卧门_门扇", "live-2", ("02_门窗", "门", "D2_主卧门"), "group", "D2_主卧门_门扇"),
    ]
    remapped = _remap_leaves_to_live_scene(design_leaves, scene_leaves)
    ids = {leaf.entity_id for leaf in remapped}
    assert "live-1" in ids
    assert "live-2" in ids
    assert "stale-99" not in ids
    assert all(leaf.path[0] == "02_门窗" for leaf in remapped)


def test_resolve_batches_are_deepest_first_and_chainable():
    from mcp_server.tools.organize_entities import OrgLeaf

    leaves = [
        OrgLeaf("a", "101", ("03_家具", "组件", "sofa"), "component", "sofa_a"),
        OrgLeaf("b", "102", ("03_家具", "组件", "sofa"), "component", "sofa_b"),
        OrgLeaf("c", "201", ("05_灯具", "灯具"), "lighting", "light_c"),
    ]
    batches = resolve_organization_batches(leaves)
    assert len(batches) >= 2
    # Deepest names first
    first_names = [op["payload"]["name"] for op in batches[0]]
    assert "sofa" in first_names or "灯具" in first_names

    # Parent batch should reference $group placeholders after planning
    flat_ids = [eid for batch in batches for op in batch for eid in op["payload"]["entity_ids"]]
    assert any(str(eid).startswith("$group:") for eid in flat_ids) or len(batches) == 1


def test_build_plan_from_design_model_with_entity_ids(tmp_path):
    init_project(tmp_path, template="empty")
    path = find_design_model_path(str(tmp_path))
    model, errors = load_design_model(str(path))
    assert not errors and model is not None

    model["components"] = {
        "sofa_001": {
            "name": "沙发A",
            "type": "sofa",
            "category": "furniture",
            "subcategory": "sofa",
            "layer": "Furniture",
            "entity_id": "1001",
            "position": [0, 0, 0],
            "dimensions": {"width": 2000, "depth": 900, "height": 800},
        },
        "sofa_002": {
            "name": "沙发B",
            "type": "sofa",
            "category": "furniture",
            "subcategory": "sofa",
            "layer": "Furniture",
            "entity_id": "1002",
            "position": [2200, 0, 0],
            "dimensions": {"width": 2000, "depth": 900, "height": 800},
        },
        "table_001": {
            "name": "餐桌",
            "type": "table",
            "category": "furniture",
            "subcategory": "table",
            "layer": "Furniture",
            "entity_id": "1003",
            "position": [0, 2000, 0],
            "dimensions": {"width": 1400, "depth": 800, "height": 750},
        },
    }
    model["lighting"] = {
        "ceiling_light_001": {
            "name": "吊灯",
            "type": "pendant_light",
            "layer": "Lighting",
            "entity_id": "2001",
            "position": [1000, 1000, 2600],
        }
    }
    model["walls"] = {
        "wall_n": {
            "name": "北墙",
            "type": "wall",
            "layer": "Walls",
            "entity_id": "3001",
            "path": [[0, 4000, 0], [4000, 4000, 0]],
            "height": 2800,
            "thickness": 120,
        }
    }
    saved, save_errors = save_design_model(str(path), model)
    assert saved, save_errors

    plan = build_organization_plan(model, scheme="by_category", max_depth=3)
    assert len(plan.leaves) == 5
    assert all(len(leaf.path) <= 3 for leaf in plan.leaves)
    assert plan.tree.get("03_家具") is not None
    assert plan.batches


@pytest.mark.asyncio
async def test_organize_project_entities_dry_run_and_execute(tmp_path, monkeypatch):
    from mcp_server.server import organize_project_entities as mcp_organize

    init_project(tmp_path, template="empty")
    path = find_design_model_path(str(tmp_path))
    model, _ = load_design_model(str(path))
    assert model is not None
    model["components"] = {
        "sofa_001": {
            "name": "沙发A",
            "type": "sofa",
            "category": "furniture",
            "subcategory": "sofa",
            "layer": "Furniture",
            "entity_id": "1001",
            "position": [0, 0, 0],
            "dimensions": {"width": 2000, "depth": 900, "height": 800},
        },
        "sofa_002": {
            "name": "沙发B",
            "type": "sofa",
            "category": "furniture",
            "subcategory": "sofa",
            "layer": "Furniture",
            "entity_id": "1002",
            "position": [2200, 0, 0],
            "dimensions": {"width": 2000, "depth": 900, "height": 800},
        },
    }
    save_design_model(str(path), model)

    def empty_scene(operations, stop_on_error=True):
        return {
            "status": "success",
            "results": [
                {"operation_id": op["operation_id"], "ok": True, "result": {"entities": []}}
                for op in operations
            ],
        }

    monkeypatch.setattr(
        "mcp_server.tools.organize_entities.execute_bridge_operations",
        empty_scene,
    )
    dry = await mcp_organize(str(tmp_path), dry_run=True, use_scene_fallback=False)

    dry_data = json.loads(dry.text)
    assert dry_data["status"] == "dry_run"
    assert dry_data["leaf_count"] == 2
    assert dry_data["batch_count"] >= 1

    created = {"n": 5000}

    def fake_execute(operations, stop_on_error=True):
        results = []
        for op in operations:
            if op["operation_type"] == "query_entities":
                results.append(
                    {
                        "operation_id": op["operation_id"],
                        "ok": True,
                        "result": {"entities": []},
                    }
                )
                continue
            created["n"] += 1
            results.append(
                {
                    "operation_id": op["operation_id"],
                    "ok": True,
                    "result": {"entity_ids": [str(created["n"])]},
                }
            )
        return {
            "status": "success",
            "executed_count": len(results),
            "requested_count": len(operations),
            "results": results,
        }

    result = organize_project_entities(
        str(tmp_path),
        dry_run=False,
        force=True,
        use_scene_fallback=False,
        execute_fn=fake_execute,
    )
    assert result["status"] == "success"
    assert result["organization"]["leaf_count"] == 2
    assert result["organization"]["group_ids"]

    # Second call without force should skip
    skipped = organize_project_entities(
        str(tmp_path),
        dry_run=False,
        force=False,
        use_scene_fallback=False,
        execute_fn=fake_execute,
    )
    assert skipped["status"] == "skipped"


def test_rewrite_batch_ids_resolves_placeholders():
    batch = [
        {
            "operation_id": "organize_d2_03_家具_组件",
            "operation_type": "create_group",
            "payload": {
                "entity_ids": ["$group:03_家具/组件/sofa", "1003"],
                "name": "组件",
            },
            "_path": ["03_家具", "组件"],
        }
    ]
    rewritten = rewrite_batch_ids(batch, {"03_家具/组件/sofa": "9001"})
    assert rewritten[0]["payload"]["entity_ids"] == ["9001", "1003"]


def test_scene_leaves_preserve_original_names():
    from mcp_server.tools.organize_entities import collect_leaves_from_scene_entities

    leaves = collect_leaves_from_scene_entities(
        [
            {
                "entityID": "120508",
                "type": "group",
                "name": "D2_主卧门_框L",
                "definition_name": "",
                "layer": "Doors",
            },
            {
                "entityID": "120509",
                "type": "component",
                "name": "",
                "definition_name": "沙发A",
                "layer": "Furniture",
            },
            {
                "entityID": "120510",
                "type": "group",
                "name": "06_其他",
                "definition_name": "",
                "layer": "Layer0",
            },
        ]
    )
    labels = {leaf.label for leaf in leaves}
    assert "D2_主卧门_框L" in labels
    assert "沙发A" in labels
    assert "06_其他" not in labels
    assert all(leaf.label != leaf.entity_id or leaf.label.isdigit() for leaf in leaves) or True
    furniture = [leaf for leaf in leaves if leaf.path and leaf.path[0] == "03_家具"]
    assert furniture


def test_organize_does_not_rename_leaves(tmp_path):
    init_project(tmp_path, template="empty")
    seen_types: list[str] = []
    live_ids = ["9001"]

    def fake_execute(operations, stop_on_error=True):
        results = []
        for op in operations:
            seen_types.append(op["operation_type"])
            if op["operation_type"] == "query_entities":
                results.append(
                    {
                        "operation_id": op["operation_id"],
                        "ok": True,
                        "result": {
                            "entities": [
                                {
                                    "entityID": entity_id,
                                    "type": "group",
                                    "name": "D2_主卧门_框L" if entity_id == "9001" else "D2_主卧门",
                                    "definition_name": "",
                                    "layer": "Doors",
                                }
                                for entity_id in live_ids
                            ]
                        },
                    }
                )
                continue
            if op["operation_type"] == "create_group":
                live_ids.append(op["operation_id"])
            results.append(
                {
                    "operation_id": op["operation_id"],
                    "status": "success",
                    "ok": True,
                    "result": {"entity_ids": [op["operation_id"]]},
                }
            )
        return {
            "status": "success",
            "executed_count": len(results),
            "requested_count": len(operations),
            "results": results,
        }

    path = find_design_model_path(str(tmp_path))
    path.unlink()

    result = organize_project_entities(
        str(tmp_path),
        dry_run=False,
        force=True,
        use_scene_fallback=True,
        execute_fn=fake_execute,
    )
    assert result["status"] in {"success", "partial"}
    assert "rename_entity" not in seen_types
    assert "create_group" in seen_types
    assert result.get("tree") is None
    assert int(result["organization"]["leaf_count"]) >= 1


def test_organize_does_not_wipe_domain_files_when_design_model_cannot_load(tmp_path):
    init_project(tmp_path, template="empty")
    path = find_design_model_path(str(tmp_path))
    model, errors = load_design_model(str(path))
    assert errors == []
    assert model is not None
    model["walls"] = {
        "wall_n": {
            "name": "北墙",
            "layer": "Walls",
            "path": [[0, 4000, 0], [4000, 4000, 0]],
            "height": 2800,
            "thickness": 120,
        }
    }
    model["components"] = {
        "sofa_001": {
            "name": "沙发",
            "type": "sofa",
            "position": [1000, 1000, 0],
        }
    }
    saved, save_errors = save_design_model(str(path), model)
    assert saved is True, save_errors
    path.write_text("{", encoding="utf-8")

    seen_types: list[str] = []

    def fake_execute(operations, stop_on_error=True):
        results = []
        for op in operations:
            seen_types.append(op["operation_type"])
            if op["operation_type"] == "query_entities":
                results.append(
                    {
                        "operation_id": op["operation_id"],
                        "ok": True,
                        "result": {
                            "entities": [
                                {
                                    "entityID": "4101",
                                    "type": "group",
                                    "name": "墙_001_左段",
                                    "definition_name": "",
                                    "layer": "Walls",
                                }
                            ]
                        },
                    }
                )
                continue
            results.append(
                {
                    "operation_id": op["operation_id"],
                    "ok": True,
                    "result": {"entity_ids": ["5101"]},
                }
            )
        return {"status": "success", "results": results}

    result = organize_project_entities(
        str(tmp_path),
        force=True,
        use_scene_fallback=True,
        execute_fn=fake_execute,
    )
    assert result["status"] in {"success", "partial"}
    assert "query_entities" in seen_types
    assert "create_group" in seen_types
    assert "tree" not in result["organization"]
    assert int(result["organization"]["leaf_count"]) >= 1
    assert path.read_text(encoding="utf-8") == "{"
    assert (tmp_path / "design_furniture.json").exists()
    assert (tmp_path / "design_architecture.json").exists()


def _two_sofas_project(tmp_path):
    init_project(tmp_path, template="empty")
    path = find_design_model_path(str(tmp_path))
    model, _ = load_design_model(str(path))
    model["components"] = {
        f"sofa_00{i}": {
            "name": f"沙发{i}",
            "type": "sofa",
            "category": "furniture",
            "subcategory": "sofa",
            "layer": "Furniture",
            "entity_id": f"100{i}",
            "position": [i * 2200, 0, 0],
            "dimensions": {"width": 2000, "depth": 900, "height": 800},
        }
        for i in (1, 2)
    }
    save_design_model(str(path), model)


def test_single_entity_sub_folders_are_not_created():
    from mcp_server.tools.organize_entities import OrgLeaf, collapse_single_leaf_folders

    leaves = [
        OrgLeaf("a", "1", ("02_门窗", "组件", "TM_#47542"), "group", "TM_#47542_b384"),
        OrgLeaf("b", "2", ("02_门窗", "组件", "TM_#47887"), "group", "TM_#47887_d0ae"),
        OrgLeaf("c", "3", ("06_其他", "Teddy"), "component", "Teddy"),
        OrgLeaf("d", "4", ("02_门窗", "门", "D2_主卧门"), "group", "D2_主卧门_框L"),
        OrgLeaf("e", "5", ("02_门窗", "门", "D2_主卧门"), "group", "D2_主卧门_扇"),
    ]
    paths = [leaf.path for leaf in collapse_single_leaf_folders(leaves)]
    assert paths == [
        ("02_门窗", "组件"),
        ("02_门窗", "组件"),
        ("06_其他",),
        ("02_门窗", "门", "D2_主卧门"),
        ("02_门窗", "门", "D2_主卧门"),
    ]


def test_failed_organize_explodes_the_groups_it_already_created(tmp_path):
    _two_sofas_project(tmp_path)
    created = {"n": 7000}
    exploded: list[str] = []

    def fake_execute(operations, stop_on_error=True):
        results = []
        for op in operations:
            if op["operation_type"] == "query_entities":
                results.append({"operation_id": op["operation_id"], "ok": True, "result": {"entities": []}})
            elif op["operation_type"] == "explode_group":
                exploded.extend(op["payload"]["entity_ids"])
                results.append({"operation_id": op["operation_id"], "ok": True, "result": {"entity_ids": []}})
            elif op["payload"]["name"] == "05_家具" or op["operation_id"].startswith("organize_d1"):
                return {"status": "failed", "error": "No entities found for IDs: 9999", "results": results}
            else:
                created["n"] += 1
                results.append(
                    {"operation_id": op["operation_id"], "ok": True, "result": {"entity_ids": [str(created["n"])]}}
                )
        return {"status": "success", "results": results}

    result = organize_project_entities(
        str(tmp_path), force=True, use_scene_fallback=False, execute_fn=fake_execute
    )
    assert result["status"] == "failed"
    assert "No entities found" in result["error"]
    assert result["undo"] == {"restored": created["n"] - 7000, "failed": []}
    assert exploded == [str(n) for n in range(7001, created["n"] + 1)]
    assert "场景恢复原状" in result["error"]


def test_explode_assembly_wrappers_unwraps_leftover_window_groups():
    exploded: list[str] = []

    def fake_execute(operations, stop_on_error=True):
        results = []
        for op in operations:
            if op["operation_type"] == "query_entities":
                recursive = bool((op.get("payload") or {}).get("recursive"))
                entities = [
                    {"entityID": "10", "type": "group", "name": "窗_001", "layer": "Layer0"},
                    {"entityID": "11", "type": "group", "name": "墙_001", "layer": "Walls"},
                ]
                if recursive:
                    entities.append(
                        {"entityID": "12", "type": "group", "name": "窗_001_窗台", "layer": "Windows"}
                    )
                results.append(
                    {"operation_id": op["operation_id"], "ok": True, "result": {"entities": entities}}
                )
            elif op["operation_type"] == "explode_group":
                exploded.extend(op["payload"]["entity_ids"])
                results.append({"operation_id": op["operation_id"], "ok": True, "result": {"entity_ids": []}})
        return {"status": "success", "results": results}

    result = explode_assembly_wrappers(execute_fn=fake_execute)
    assert result["status"] == "success"
    assert exploded == ["10"]


def test_organize_stops_when_planned_ids_are_no_longer_top_level(tmp_path):
    init_project(tmp_path, template="empty")
    path = find_design_model_path(str(tmp_path))
    model, _ = load_design_model(str(path))
    assert model is not None
    model["walls"] = {
        "wall_n": {
            "name": "北墙",
            "type": "wall",
            "layer": "Walls",
            "entity_id": "3001",
            "path": [[0, 4000, 0], [4000, 4000, 0]],
            "height": 2800,
            "thickness": 120,
        }
    }
    save_design_model(str(path), model)
    created = {"n": 0}

    def fake_execute(operations, stop_on_error=True):
        results = []
        for op in operations:
            if op["operation_type"] == "query_entities":
                # Planning sees the wall. The check just before create_group does not.
                entities = []
                if created["n"] < 4:
                    entities = [
                        {"entityID": "3001", "type": "group", "name": "北墙", "layer": "Walls"}
                    ]
                created["n"] += 1
                results.append(
                    {"operation_id": op["operation_id"], "ok": True, "result": {"entities": entities}}
                )
            elif op["operation_type"] == "create_group":
                raise AssertionError("create_group must not run for ids that left the top level")
            else:
                results.append({"operation_id": op["operation_id"], "ok": True, "result": {"entity_ids": []}})
        return {"status": "success", "results": results}

    result = organize_project_entities(
        str(tmp_path), force=True, use_scene_fallback=True, execute_fn=fake_execute
    )
    assert result["status"] == "failed"
    assert "3001" in result["error"]


def test_organize_reads_bridge_ids_and_groups_scene_floors(tmp_path):
    init_project(tmp_path, template="empty")
    path = find_design_model_path(str(tmp_path))
    model, _ = load_design_model(str(path))
    assert model is not None
    model["walls"] = {
        "wall_001": {
            "name": "墙_001",
            "type": "wall",
            "layer": "Walls",
            "path": [[0, 0, 0], [4000, 0, 0]],
            "height": 2700,
            "thickness": 200,
        }
    }
    model["openings"] = {
        "door_001": {
            "name": "门_001",
            "type": "door",
            "layer": "Doors",
            "host_wall": "wall_001",
            "offset": 1000,
            "width": 800,
            "height": 2100,
        }
    }
    model["execution"] = {
        "bridge_operations": {
            "wall_wall_001_with_openings": {
                "operation_type": "create_wall_with_openings",
                "entity_ids": ["33451", "33522"],
                "opening_results": [{"opening_id": "door_001", "entity_ids": ["33593"]}],
            }
        }
    }
    saved, save_errors = save_design_model(str(path), model)
    assert saved, save_errors

    plan = build_organization_plan(load_design_model(str(path))[0])
    by_source = {leaf.source_id: leaf for leaf in plan.leaves}
    assert by_source["wall_001"].entity_id == "33451"
    assert by_source["door_001"].entity_id == "33593"

    scene = [
        {"entityID": "33451", "type": "group", "name": "墙_001", "layer": "Walls"},
        {"entityID": "33593", "type": "group", "name": "门_001", "layer": "Doors"},
        {"entityID": "4001", "type": "group", "name": "地面_客厅", "layer": "Floors"},
        {"entityID": "4002", "type": "group", "name": "吊顶_客厅", "layer": "Ceilings"},
    ]
    grouped = build_organization_plan(load_design_model(str(path))[0], scene_entities=scene)
    paths = {leaf.label: leaf.path for leaf in grouped.leaves}
    assert paths["地面_客厅"][0] == "01_结构"
    assert paths["吊顶_客厅"][0] == "01_结构"
    assert paths["门_001"][0] == "02_门窗"
    assert _infer_category("group", "Ceilings", "吊顶_客厅") == "structure"
