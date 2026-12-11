"""Golden fixtures for floorplan topology rebuild."""

from __future__ import annotations

import json
from pathlib import Path

from mcp_server.tools.floorplan_topology import (
    apply_topology_to_design_model,
    assess_topology_qa,
    rebuild_floorplan_topology,
)
from mcp_server.tools.furniture_clearance_qa import assess_furniture_clearance

FIXTURES = Path(__file__).parent / "fixtures"


def _load(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def test_golden_rect_room_topology_and_hosted_opening():
    fixture = _load("golden_rect_room.json")
    topology = rebuild_floorplan_topology(
        fixture["walls"],
        fixture["openings"],
    )
    expected = fixture["expected"]
    assert topology["passed"] is True
    assert topology["edge_count"] >= expected["wall_count"]
    assert expected["min_face_count"] <= topology["face_count"] <= expected["max_face_count"]
    area = float(topology["total_face_area_mm2"])
    assert expected["area_mm2_min"] <= area <= expected["area_mm2_max"]
    assert topology["unhosted_openings"] == 0
    assert topology["opening_count"] >= expected.get("opening_count", 1)

    qa = assess_topology_qa(topology, require_authority_validated=True)
    assert qa["passed"] is True
    assert qa["authority_validated"] is True

    design_model = {"walls": fixture["walls"], "openings": fixture["openings"], "spaces": {}}
    apply_topology_to_design_model(design_model, topology)
    assert design_model["metadata"]["topology"]["status"] == "validated"
    assert design_model["metadata"]["authority"]["design_model"] == "authoritative_geometry"
    assert "topology" in design_model["metadata"]["execution_stages"]
    spaces = design_model.get("spaces") or {}
    assert spaces
    first = next(iter(spaces.values()))
    assert isinstance(first.get("footprint"), list) and len(first["footprint"]) >= 3


def test_golden_l_room_closes_without_double_outer_hull_only():
    fixture = _load("golden_l_room.json")
    topology = rebuild_floorplan_topology(fixture["walls"], fixture.get("openings") or {})
    expected = fixture["expected"]
    assert topology["passed"] is True
    assert expected["min_face_count"] <= topology["face_count"] <= expected["max_face_count"]
    area = float(topology["total_face_area_mm2"])
    assert expected["area_mm2_min"] <= area <= expected["area_mm2_max"]
    # Shared corners: edge count tracks segments, not duplicate walls.
    assert topology["edge_count"] == expected["wall_count"]


def test_open_chain_fails_topology():
    walls = {
        "a": {"path": [[0, 0, 0], [4000, 0, 0]], "height": 2800, "thickness": 200},
        "b": {"path": [[4000, 0, 0], [4000, 3000, 0]], "height": 2800, "thickness": 200},
        "c": {"path": [[4000, 3000, 0], [0, 3000, 0]], "height": 2800, "thickness": 200},
        # Missing west wall → open U shape
    }
    topology = rebuild_floorplan_topology(walls, {})
    assert topology["passed"] is False
    assert any(b.get("relation") == "no_closed_faces" for b in topology["blockers"])
    qa = assess_topology_qa(topology)
    assert qa["passed"] is False
    assert qa["status"] == "topology_qa_failed"


def test_unhosted_opening_blocks_authority_but_keeps_faces():
    walls = _load("golden_rect_room.json")["walls"]
    openings = {
        "orphan_door": {
            "type": "door",
            "host_wall": "missing_wall",
            "offset": 100,
            "width": 900,
            "height": 2100,
        }
    }
    topology = rebuild_floorplan_topology(walls, openings)
    assert topology["face_count"] >= 1
    assert topology["unhosted_openings"] == 1
    assert topology["status"] == "openings_incomplete"
    qa_soft = assess_topology_qa(topology, require_authority_validated=False)
    assert qa_soft["passed"] is True  # geometry advisory path
    qa_hard = assess_topology_qa(topology, require_authority_validated=True)
    assert qa_hard["passed"] is False
    assert qa_hard["status"] == "openings_qa_failed"
    assert qa_hard["unhosted_openings"] == 1


def test_golden_t_junction_closes_two_rooms():
    fixture = _load("golden_t_junction.json")
    topology = rebuild_floorplan_topology(fixture["walls"], fixture.get("openings") or {})
    expected = fixture["expected"]
    assert topology["passed"] is True
    assert expected["min_face_count"] <= topology["face_count"] <= expected["max_face_count"]
    area = float(topology["total_face_area_mm2"])
    assert expected["area_mm2_min"] <= area <= expected["area_mm2_max"]
    assert topology["edge_count"] == expected["wall_count"]
    qa = assess_topology_qa(topology, require_authority_validated=True)
    assert qa["passed"] is True


def test_furniture_clearance_outside_space():
    spaces = {
        "room": {
            "bounds": {"min": [0, 0, 0], "max": [4000, 3000, 2800]},
            "footprint": [[0, 0, 0], [4000, 0, 0], [4000, 3000, 0], [0, 3000, 0]],
        }
    }
    components = {
        "sofa": {"position": [9000, 9000, 0]},
        "bed": {"position": [2000, 1500, 0]},
    }
    report = assess_furniture_clearance(components, spaces)
    assert report["checked"] == 2
    assert report["passed"] is False
    assert report["status"] == "furniture_clearance_failed"
    assert any(b["component_id"] == "sofa" for b in report["blockers"])


def test_furniture_pairwise_clearance():
    spaces = {
        "room": {
            "footprint": [[0, 0, 0], [4000, 0, 0], [4000, 3000, 0], [0, 3000, 0]],
        }
    }
    components = {
        "a": {"position": [1000, 1000, 0], "clearance_mm": 500},
        "b": {"position": [1100, 1000, 0], "clearance_mm": 500},
    }
    report = assess_furniture_clearance(components, spaces)
    assert report["passed"] is False
    assert any(b["relation"] == "furniture_pairwise_clearance" for b in report["blockers"])
