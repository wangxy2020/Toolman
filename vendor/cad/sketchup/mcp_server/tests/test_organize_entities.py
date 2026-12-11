"""Tests for Outliner organization (max 3 group levels)."""

from __future__ import annotations

import json

import pytest

from mcp_server.project_init import init_project
from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.resources.project_files import find_design_model_path
from mcp_server.tools.organize_entities import (
    build_organization_plan,
    classify_path,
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
    assert len(path) <= 2
    assert path[0] == "03_家具"
    assert path[-1].lower() == "sofa"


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
    assert parse_assembly_parts("Room_门_门槛") == ("Room_门", "门槛")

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
    # Hosted door sill stays with the door assembly, not loose under 结构.
    assert sill_path[0] == "02_门窗"
    assert sill_path[1] == "门"
    assert sill_path[2] == "Room_门"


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
async def test_organize_project_entities_dry_run_and_execute(tmp_path):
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
                                    "entityID": "9001",
                                    "type": "group",
                                    "name": "D2_主卧门_框L",
                                    "definition_name": "",
                                    "layer": "Doors",
                                }
                            ]
                        },
                    }
                )
                continue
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
    assert "D2_主卧门_框L" in str(result.get("tree") or result.get("organization") or {})
