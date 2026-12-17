"""FloorPlanCAD vector labels and CubiCasa image heads. Drawing accuracy stays unmeasured."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from floorplan_parse.floorplan_classes import classify_cad_text, cubicasa_icon_class, cubicasa_room_class
from floorplan_parse.raster_multitask import build_cubicasa_heads
from floorplan_parse.vector_symbol_spot import spot_cad_symbols


def test_cad_text_maps_to_floorplancad_classes():
    assert classify_cad_text("0-墙体") == "wall"
    assert classify_cad_text("双开门") == "double_door"
    assert classify_cad_text("推拉门") == "sliding_door"
    assert classify_cad_text("飘窗") == "bay_window"
    assert classify_cad_text("门洞") == "opening_symbol"
    assert classify_cad_text("沙发") == "sofa"
    assert classify_cad_text("尺寸标注") is None


def test_nearby_door_primitives_share_one_instance():
    graph = {
        "entities": [
            {"entity_id": "w1", "entity_type": "LINE", "layer": "0-墙体", "geometry": {"start": [0, 0], "end": [1000, 0]}},
            {"entity_id": "d1", "entity_type": "LINE", "layer": "0-门", "geometry": {"start": [100, 0], "end": [100, 80]}},
            {"entity_id": "d2", "entity_type": "ARC", "layer": "0-门", "geometry": {"center": [100, 0], "samples": [[100, 40], [160, 0]]}},
            {"entity_id": "d3", "entity_type": "LINE", "layer": "0-门", "geometry": {"start": [4000, 0], "end": [4000, 80]}},
            {"entity_id": "a1", "entity_type": "TEXT", "layer": "0-尺寸", "geometry": {"text": "3600", "insert": [10, 10]}},
            {"entity_id": "f1", "entity_type": "INSERT", "layer": "1-家具", "block_path": ["沙发"], "geometry": {"name": "沙发", "insert": [200, 200]}},
        ]
    }
    spotted = spot_cad_symbols(graph, 1.0)
    assert spotted["stuff"]["wall"]["primitive_count"] == 1
    doors = [item for item in spotted["things"] if item["semantic"] == "single_door"]
    assert len(doors) == 2
    assert spotted["unlabeled_count"] == 1
    sofa = [item for item in spotted["things"] if item["semantic"] == "sofa"]
    assert len(sofa) == 1


def test_raster_heads_follow_cubicasa_classes():
    assert cubicasa_room_class("主卧") == "Bed Room"
    assert cubicasa_room_class("卫生间") == "Bath"
    assert cubicasa_icon_class("toilet") == "Toilet"
    assert cubicasa_icon_class("sofa") == "No Icon"
    heads = build_cubicasa_heads(
        {
            "walls": [
                {"wall_id": "w1", "start_point": [0, 0], "end_point": [100, 0]},
                {"wall_id": "w2", "start_point": [100, 0], "end_point": [100, 80]},
            ],
            "rooms": [{"id": "r1", "name": "厨房", "polygon": [[0, 0], [10, 0], [10, 10]]}],
            "openings": [{"type": "door", "center": [40, 0]}],
        },
        {"objects": [{"object_type": "toilet", "bbox": [2, 2, 8, 8], "center": [5, 5]}]},
    )
    assert heads["counts"]["walls"] == 2
    assert heads["heads"]["rooms"][0]["room_class"] == "Kitchen"
    assert heads["counts"]["junctions"] == 1
    assert {item["icon_class"] for item in heads["heads"]["icons"]} == {"Door", "Toilet"}
