"""CAD entity walk for inserts, curves, and layouts."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import ezdxf

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("floorplan_vector_parse", ROOT / "floorplan-vector-parse.py")
assert SPEC and SPEC.loader
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def _graph(doc):
    from floorplan_parse.cad_entities import collect_cad_entities

    return collect_cad_entities(doc)


def test_insert_rotation_and_scale_reach_world_coordinates():
    doc = ezdxf.new()
    block = doc.blocks.new("WALL")
    block.add_line((0, 0), (1000, 0))
    doc.modelspace().add_blockref("WALL", (2000, 3000), dxfattribs={"rotation": 90, "xscale": 2, "yscale": 2})
    graph = _graph(doc)
    lines = [item for item in graph["entities"] if item["entity_type"] == "LINE" and item["block_path"] == ["WALL"]]
    assert lines
    end = lines[0]["geometry"]["end"]
    assert abs(end[0] - 2000) < 1
    assert abs(end[1] - 5000) < 1
    assert graph["flattened_entities"]


def test_nested_insert_keeps_block_path_and_world_point():
    doc = ezdxf.new()
    inner = doc.blocks.new("INNER")
    inner.add_line((0, 0), (100, 0))
    outer = doc.blocks.new("OUTER")
    outer.add_blockref("INNER", (50, 0))
    doc.modelspace().add_blockref("OUTER", (1000, 0))
    graph = _graph(doc)
    nested = [
        item
        for item in graph["entities"]
        if item["entity_type"] == "LINE" and item["block_path"] == ["OUTER", "INNER"]
    ]
    assert nested
    start = nested[0]["geometry"]["start"]
    assert abs(start[0] - 1050) < 1
    assert graph["block_definition_count"] >= 2


def test_bulge_arc_circle_and_spline_are_recorded():
    doc = ezdxf.new()
    msp = doc.modelspace()
    msp.add_lwpolyline([(0, 0, 0.5), (1000, 0, 0)], format="xyb")
    msp.add_arc((0, 0), 500, 0, 90)
    msp.add_circle((2000, 0), 300)
    msp.add_spline([(0, 0), (200, 400), (600, 200)])
    graph = _graph(doc)
    by_type = {}
    for item in graph["entities"]:
        by_type.setdefault(item["entity_type"], []).append(item)
    poly = by_type["LWPOLYLINE"][0]
    assert poly["geometry"]["bulges"][0] == 0.5
    assert by_type["ARC"][0]["parse_status"] in {"ok", "degraded"}
    assert by_type["CIRCLE"][0]["geometry"]["radius"] == 300
    assert by_type["SPLINE"][0]["parse_status"] in {"ok", "degraded"}


def test_other_layout_entities_are_recorded():
    doc = ezdxf.new()
    doc.modelspace().add_line((0, 0), (100, 0))
    paper = doc.layouts.new("SheetA")
    paper.add_line((0, 0), (50, 0))
    graph = _graph(doc)
    layouts = {item["layout_name"] for item in graph["entities"]}
    assert "SheetA" in layouts
    assert any(item["layout_name"] == "SheetA" and item["entity_type"] == "LINE" for item in graph["entities"])
