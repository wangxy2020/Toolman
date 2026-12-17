"""Opening width priority for floorplan parse."""

from __future__ import annotations

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("floorplan_vector_parse", ROOT / "floorplan-vector-parse.py")
assert SPEC and SPEC.loader
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def _host(width: float, kind: str = "opening_geometry") -> dict:
    walls = [{"wall_id": "south", "path": [[0, 0, 0], [6000, 0, 0]]}]
    door = {"path": [[1000, 0], [1000 + width, 0]], "length_mm": width, "kind": kind}
    hosted = mod.host_openings_from_candidates(walls, [door], [])
    assert hosted
    return hosted[0]


def test_measured_widths_are_not_clamped():
    for width in (450.0, 800.0, 1500.0, 1800.0, 2400.0):
        opening = _host(width)
        assert opening["width"] == width
        assert opening["measured_width"] == width


def test_wall_gap_beats_mark_and_geometry():
    result = mod.resolve_opening_width(900, gap_width=1500, mark_width=1480, symbol_kind="opening_geometry")
    assert result["width"] == 1500
    assert result["width_source"] == "wall_gap"


def test_door_block_width_beats_a_shorter_wall_gap():
    result = mod.resolve_opening_width(820, gap_width=760, symbol_kind="opening_geometry")
    assert result["width"] == 820
    assert result["measured_width"] == 820
    assert result["gap_width"] == 760
    assert result["width_source"] == "opening_geometry"

    walls = [{"wall_id": "south", "path": [[0, 0, 0], [2000, 0, 0]], "opening_gaps": [[650, 1410]]}]
    door = {"path": [[680, 0], [1500, 0]], "length_mm": 820, "kind": "line"}
    hosted = mod.host_openings_from_candidates(walls, [door], [])
    assert hosted[0]["width"] == 820
    assert hosted[0]["offset"] == 680


def test_mark_is_used_when_it_agrees_with_geometry():
    result = mod.resolve_opening_width(900, mark_width=920, symbol_kind="opening_geometry")
    assert result["width"] == 920
    assert result["width_source"] == "dimension_mark"
    assert result["needs_confirmation"] is False


def test_mark_and_geometry_conflict_keeps_both_values():
    result = mod.resolve_opening_width(900, mark_width=1500, symbol_kind="opening_geometry")
    assert result["width"] == 900
    assert result["measured_width"] == 900
    assert result["mark_width"] == 1500
    assert result["needs_confirmation"] is True
    assert result["width_source"] == "dimension_mark_conflict"


def test_door_leaf_is_not_treated_as_opening_width():
    opening = _host(800, kind="line")
    assert opening["width"] == 800
    assert opening["width_source"] == "door_leaf"
    assert opening["needs_confirmation"] is True


def test_window_point_mark_does_not_default_to_1200():
    walls = [{"wall_id": "south", "path": [[0, 0, 0], [4000, 0, 0]]}]
    hosted = mod.host_openings_from_candidates(walls, [], [{"x": 1200.0, "y": 0.0}])
    assert hosted
    assert hosted[0]["width"] is None
    assert hosted[0]["needs_confirmation"] is True
