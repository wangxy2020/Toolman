"""Host-wall scoring for floorplan-vector-parse helpers."""

from __future__ import annotations

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location(
    "floorplan_vector_parse",
    ROOT / "floorplan-vector-parse.py",
)
assert SPEC and SPEC.loader
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def _wall(wall_id: str, path: list) -> dict:
    return {"wall_id": wall_id, "path": path}


def test_door_prefers_parallel_host_over_nearer_perpendicular_wall():
    walls = [
        _wall("east", [[1000, 0, 0], [1000, 4000, 0]]),
        _wall("south", [[0, 80, 0], [4000, 80, 0]]),
    ]
    door = {
        "path": [[1800, 80], [2700, 80]],
        "length_mm": 900,
    }
    hosted = mod.host_openings_from_candidates(walls, [door], [])
    assert hosted
    assert hosted[0]["host_wall"] == "south"


def test_ambiguous_corner_hosts_need_confirmation():
    walls = [
        _wall("south", [[0, 0, 0], [4000, 0, 0]]),
        _wall("west", [[0, 0, 0], [0, 4000, 0]]),
    ]
    win = {"x": 40.0, "y": 40.0}
    hosted = mod.host_openings_from_candidates(walls, [], [win])
    assert hosted
    assert hosted[0]["needs_confirmation"] is True
    assert hosted[0]["host_status"] == "ambiguous"


def _face_room_with_south_door() -> list:
    faces = [
        [[0, 3000], [4000, 3000]],
        [[4000, 0], [4000, 3000]],
        [[0, 0], [0, 3000]],
        [[0, 0], [1500, 0]],
        [[2400, 0], [4000, 0]],
        [[240, 2760], [3760, 2760]],
        [[3760, 240], [3760, 2760]],
        [[240, 240], [240, 2760]],
        [[240, 240], [1500, 240]],
        [[2400, 240], [3760, 240]],
        [[1500, 0], [1500, 240]],
        [[2400, 0], [2400, 240]],
    ]
    return [
        {"wall_id": f"face_{index}", "path": [[*a, 0.0], [*b, 0.0]], "thickness": 120.0}
        for index, (a, b) in enumerate(faces)
    ]


def test_double_line_faces_become_one_wall_with_drawn_thickness():
    walls, report = mod.pair_wall_faces(_face_room_with_south_door())

    assert report["dropped_cap_count"] == 2
    assert report["single_line_wall_count"] == 0
    assert all(wall["thickness"] == 240.0 for wall in walls)
    assert len(walls) == 5
    west = next(w for w in walls if w["path"][0][0] == w["path"][1][0] == 120.0)
    assert sorted(point[1] for point in west["path"]) == [120.0, 2880.0]


def test_door_gap_is_bridged_so_the_door_keeps_its_lintel():
    walls, _report = mod.pair_wall_faces(_face_room_with_south_door())
    doors = [
        {"path": [[1500, 0], [2400, 0]], "length_mm": 900},
        {"path": [[2400, 240], [1500, 240]], "length_mm": 900},
    ]

    assert mod.bridge_door_gaps(walls, doors) == 1
    hosted = mod.host_openings_from_candidates(walls, doors, [])

    assert len(walls) == 4
    assert len(hosted) == 1
    south = next(w for w in walls if w["wall_id"] == hosted[0]["host_wall"])
    (x1, _y1, _z1), (x2, _y2, _z2) = south["path"]
    direction = 1.0 if x2 > x1 else -1.0
    door_xs = sorted(
        (x1 + direction * hosted[0]["offset"], x1 + direction * (hosted[0]["offset"] + hosted[0]["width"]))
    )
    assert door_xs == [1500.0, 2400.0]


def test_window_symbols_host_with_marked_heights_and_bay_bridges_the_gap():
    walls = [
        {"wall_id": "north_a", "path": [[0, 3000, 0], [2000, 3000, 0]], "thickness": 240.0},
        {"wall_id": "north_b", "path": [[3000, 3000, 0], [4000, 3000, 0]], "thickness": 240.0},
    ]
    windows = [
        {"path": [[400, 3000, 0], [1400, 3000, 0]], "vertex_count": 2},
        {"path": [[1800, 3120, 0], [3200, 3120, 0]], "vertex_count": 4},
    ]
    marks = [{"sill_mm": 830, "center_mm": 1320, "head_mm": 350, "x_local": 900, "y_local": 3600, "nearest_room": "次卧"}]

    assert mod.bridge_door_gaps(walls, windows) == 1
    hosted = mod.host_window_spans(walls, windows, marks)

    assert len(walls) == 1
    by_offset = sorted(hosted, key=lambda item: item["offset"])
    assert [(w["offset"], w["width"]) for w in by_offset] == [(400.0, 1000.0), (2000.0, 1000.0)]
    marked, bay = by_offset
    assert (marked["sill_height"], marked["height"], marked["needs_confirmation"]) == (830.0, 1320.0, False)
    assert bay["bay_window"] is True
    assert bay["height_source"] == "default_assumed" and bay["needs_confirmation"] is True


def test_sheet_copy_registration_finds_the_exact_offset():
    plan = [(0, 0), (4000, 0), (4000, 3000), (0, 3000), (1500, 0), (2400, 0)]
    copy = [(x + 25693, y - 29061) for x, y in plan] + [(x + 25973, y - 29061) for x, y in plan[:2]]

    assert mod.register_sheet_copy(plan, copy) == (25693.0, -29061.0, 6)
    assert mod.register_sheet_copy(plan, [(1, 1), (5, 9)]) is None


def test_drawn_door_arc_sets_hinge_and_opening_side():
    walls = [{"wall_id": "w", "path": [[0, 6130, 0], [4000, 6130, 0]], "thickness": 280.0}]
    doors = [
        {"type": "door", "host_wall": "w", "offset": 2300.0, "width": 815.0},
        {"type": "door", "host_wall": "w", "offset": 500.0, "width": 800.0},
    ]
    arcs = [
        # Hinge at the east jamb on the south face; the leaf swings south.
        {"hinge": (3075.0, 5990.0), "ends": [(2340.0, 5990.0), (3075.0, 5255.0)], "radius": 735.0, "source": "furniture_scheme_copy"},
        # A chair arc far from any door must not be used.
        {"hinge": (1540.0, 6901.0), "ends": [(1040.0, 6901.0), (1540.0, 7401.0)], "radius": 500.0},
    ]

    assert mod.assign_door_swings(walls, doors, arcs) == 1
    assert (doors[0]["swing_direction"], doors[0]["open_side"]) == ("right", "opposite")
    assert doors[0]["swing_source"] == "furniture_scheme_copy"
    assert "swing_direction" not in doors[1]


def test_door_heights_use_nearest_mark_then_a_drawing_wide_value():
    doors = [
        {"type": "door", "center": [1000.0, 0.0, 0.0]},
        {"type": "door", "center": [9000.0, 0.0, 0.0]},
        {"type": "window", "center": [1000.0, 0.0, 0.0], "height": 1400.0},
    ]
    marks = [{"mm": 1890, "x_local": 1200.0, "y_local": 600.0}, {"mm": 99999, "x_local": 9000.0, "y_local": 0.0}]

    assert mod.assign_door_heights(doors, marks) == 2
    assert (doors[0]["height"], doors[0]["height_source"]) == (1890.0, "door_height_marks")
    assert (doors[1]["height"], doors[1]["height_source"]) == (1890.0, "uniform_door_height_marks")
    assert doors[2]["height"] == 1400.0

    lone = [{"type": "door", "center": [0.0, 0.0, 0.0]}]
    mod.assign_door_heights(lone, [{"mm": 1890, "x_local": 0, "y_local": 0}, {"mm": 2000, "x_local": 0, "y_local": 1}])
    assert lone[0]["height"] == 1890.0
    unmarked = [{"type": "door", "center": [0.0, 0.0, 0.0]}]
    mod.assign_door_heights(unmarked, [])
    assert (unmarked[0]["height"], unmarked[0]["height_source"]) == (2100.0, "default_assumed")


def test_beam_over_wall_gap_becomes_a_passage_with_the_marked_beam_bottom():
    walls = [
        {"wall_id": "a", "path": [[0, 1350, 0], [945, 1350, 0]], "thickness": 360.0},
        {"wall_id": "b", "path": [[2650, 1350, 0], [3400, 1350, 0]], "thickness": 360.0},
        {"wall_id": "c", "path": [[0, 6000, 0], [3400, 6000, 0]], "thickness": 240.0},
    ]
    edge_lines = [
        ((945, 1170), (2650, 1170)), ((2650, 1530), (945, 1530)),
        # A beam drawn over solid wall needs no passage.
        ((500, 5880), (1500, 5880)), ((500, 6120), (1500, 6120)),
        # A lone dashed line is not a beam.
        ((0, 3000), (3000, 3000)),
    ]
    beams = mod.pair_beam_lines(edge_lines)
    assert sorted(b["width"] for b in beams) == [240.0, 360.0]

    mod.bridge_door_gaps(walls, [{"path": b["path"], "max_gap": mod.PASSAGE_GAP_MAX_MM, "full_gap": True} for b in beams])
    marks = [{"mm": 2150, "x_local": 1880.0, "y_local": 2327.0}]
    passages = mod.host_beam_passages(walls, beams, marks, [])

    assert len(passages) == 1
    passage = passages[0]
    assert passage["type"] == "opening" and passage["height"] == 2150.0 and passage["width"] == 1705.0
    assert passage["beam_width"] == 360.0 and passage["needs_confirmation"] is False

    door = {"type": "door", "host_wall": passage["host_wall"], "offset": passage["offset"], "width": 900.0}
    assert mod.host_beam_passages(walls, beams, marks, [door]) == []


def test_door_gap_bridge_prefers_merging_the_collinear_piece_over_a_crossing_wall():
    walls = [
        {"wall_id": "east", "path": [[7237, 8840, 0], [3115, 8840, 0]], "thickness": 320.0},
        {"wall_id": "west", "path": [[120, 8840, 0], [2275, 8840, 0]], "thickness": 320.0},
        {"wall_id": "cross", "path": [[2225, 8840, 0], [2225, 10500, 0]], "thickness": 100.0},
    ]
    assert mod.bridge_door_gaps(walls, [{"path": [[3115, 8840, 0], [2335, 8840, 0]], "full_gap": True}]) == 1

    merged = [w for w in walls if w["thickness"] == 320.0]
    assert len(merged) == 1
    xs = sorted(p[0] for p in merged[0]["path"])
    assert xs == [120.0, 7237.0]


def test_human_locked_interpretation_is_detected():
    assert mod.interpretation_is_human_locked({"locked": True}) is True
    assert (
        mod.interpretation_is_human_locked(
            {"walls": [{"locked": True, "path": [[0, 0], [1, 0]]}]}
        )
        is True
    )
    assert mod.interpretation_is_human_locked({"walls": []}) is False


def _mark(kind: str, mm: float, x: float, y: float) -> dict:
    return {"kind": kind, "mm": mm, "x": x, "y": y}


def test_window_marks_group_per_window_even_when_neighbouring_groups_are_close():
    # Two horizontal rows of 上/中/下 at a 236 mm pitch, 840 mm apart (the kitchen case).
    marks = [
        _mark("上", 350, 4376, 0), _mark("中", 1460, 4612, 0), _mark("下", 900, 4848, 0),
        _mark("上", 350, 5688, 0), _mark("中", 1320, 5924, 0), _mark("下", 830, 6160, 0),
    ]
    groups = sorted(mod.cluster_window_marks(marks), key=lambda g: min(m["x"] for m in g))
    assert [sorted(m["mm"] for m in g) for g in groups] == [[350, 900, 1460], [350, 830, 1320]]

    # Same marks stacked vertically: grouping must not depend on sheet rotation.
    rotated = [_mark(m["kind"], m["mm"], 0, m["x"]) for m in marks]
    assert len(mod.cluster_window_marks(rotated)) == 2


def test_leader_moves_the_mark_to_the_window_it_points_at():
    marks = [{"label_points_local": [[5688, 14445], [5924, 14445], [6160, 14445]], "x_local": 5924, "y_local": 14445}]
    leaders = [[(7255, 13843), (7255, 14183), (6279, 14183)]]
    assert mod.anchor_marks_to_leaders(marks, leaders) == 1
    assert (marks[0]["x_local"], marks[0]["y_local"]) == (7255, 13843)

    far = [{"label_points_local": [[0, 0]], "x_local": 0, "y_local": 0}]
    assert mod.anchor_marks_to_leaders(far, leaders) == 0
    assert far[0]["x_local"] == 0


def test_entity_names_are_consecutive_per_kind_and_drop_the_import_prefix():
    walls = [{"wall_id": "wall_017"}]
    openings = [
        {"opening_id": "door_003", "type": "door"},
        {"opening_id": "window_002", "type": "window"},
        {"opening_id": "door_007", "type": "door"},
        {"opening_id": "passage_001", "type": "opening"},
    ]
    mod.finalize_entity_names(walls, openings)
    assert walls[0]["name"] == "墙_017"
    assert [o["opening_id"] for o in openings] == ["door_001", "window_001", "door_002", "passage_001"]
    assert [o["name"] for o in openings] == ["门_001", "窗_001", "门_002", "梁下洞口_001"]
    assert mod.entity_display_name("import_001_wall_087") == "墙_087"
    assert mod.entity_display_name("north_wall") == "north_wall"


def test_half_width_door_arc_still_sets_the_swing():
    # Bathroom case: 675 mm opening, leaf drawn 337.5 mm, hinged at the opening end, opening to -x.
    walls = [{"wall_id": "w", "path": [[2225, 8840, 0], [2225, 10500, 0]], "thickness": 100}]
    door = {"type": "door", "host_wall": "w", "offset": 845, "width": 675}
    arcs = [{"hinge": (2235, 10360), "ends": [(1898, 10360), (2235, 10022)], "radius": 337.5, "source": "furniture_scheme_copy"}]
    assert mod.assign_door_swings(walls, [door], arcs) == 1
    assert (door["swing_direction"], door["open_side"]) == ("right", "normal")
    assert door["drawn_leaf_mm"] == 337.5 and not door.get("double_leaf")

    pair = {"type": "door", "host_wall": "w", "offset": 845, "width": 675}
    both = arcs + [{"hinge": (2235, 9685), "ends": [(1898, 9685), (2235, 10022)], "radius": 337.5}]
    mod.assign_door_swings(walls, [pair], both)
    assert pair["double_leaf"] is True


def test_door_swings_drawn_as_polyline_bulges_or_mirrored_arcs_are_read():
    import pytest

    ezdxf = pytest.importorskip("ezdxf")
    doc = ezdxf.new()
    msp = doc.modelspace()
    # Leaf (0,0)→(0,800) then a quarter-circle bulge back to the wall at (800,0).
    msp.add_lwpolyline([(0, 0, 0), (0, 800, -0.41421356), (800, 0, 0)], format="xyb")
    # Arc of a mirrored door block: OCS centre (100, 0) is WCS (-100, 0).
    msp.add_arc((100, 0), 700, 0, 90, dxfattribs={"extrusion": (0, 0, -1)})
    block = doc.blocks.new("DOOR")
    block.add_lwpolyline([(0, 900, -0.41421356), (900, 0, 0)], format="xyb")
    msp.add_blockref("DOOR", (5000, 0))
    msp.add_lwpolyline([(0, 0), (1000, 0)])

    arcs = sorted(
        (round(c.x), round(c.y), round(r), round(sweep), (round(s.x), round(s.y)), (round(e.x), round(e.y)))
        for c, s, e, r, sweep in mod.iter_drawn_arcs(msp)
    )
    assert arcs[0][:4] == (-100, 0, 700, 90)
    assert {p for p in arcs[0][4:]} == {(-800, 0), (-100, 700)}
    assert arcs[1][:4] == (0, 0, 800, 90) and set(arcs[1][4:]) == {(0, 800), (800, 0)}
    assert arcs[2][:4] == (5000, 0, 900, 90)
    assert len(arcs) == 3


def test_meter_marks_convert_to_millimetres():
    assert mod.parse_marked_mm("1.1", "m") == 1100.0
    assert mod.parse_marked_mm("2.7", "m") == 2700.0
    assert mod.parse_marked_mm("900", "mm") == 900.0
    assert mod.drawing_matches_request(Path("JJ2-2_floor plan.dwg"), "JJ2-2_floor plan.dwg")


def test_diagonal_door_leaf_on_wall_layer_is_not_a_wall():
    swing = {"hinge": (1000.0, 1000.0), "ends": [(1850.0, 1000.0), (1000.0, 1850.0)], "radius": 850.0}
    leaf = {"path": [[1000.0, 1000.0, 0.0], [1600.0, 1600.0, 0.0]]}
    facade = {"path": [[0.0, 4000.0, 0.0], [3200.0, 3500.0, 0.0]]}
    assert mod.wall_face_is_door_leaf(leaf, [swing]) is True
    assert mod.wall_face_is_door_leaf(facade, [swing]) is False


def test_swing_creates_a_closed_door_span_on_the_host_wall():
    walls = [{"wall_id": "south", "path": [[0, 0, 0], [4000, 0, 0]], "thickness": 200.0}]
    swings = [
        {
            "hinge": (1500.0, 0.0),
            "ends": [(2400.0, 0.0), (1500.0, 900.0)],
            "radius": 900.0,
            "source": "wall_plan",
        }
    ]
    doors = mod.door_candidates_from_swings(walls, swings)
    assert len(doors) == 1
    assert doors[0]["length_mm"] == 900.0
    leaves = mod.keep_closed_door_leaves(
        [
            {"kind": "line", "path": [[1500.0, 0.0, 0.0], [2400.0, 0.0, 0.0]], "length_mm": 900.0},
            {"kind": "line", "path": [[1500.0, 0.0, 0.0], [1500.0, 900.0, 0.0]], "length_mm": 900.0},
        ],
        swings,
        walls,
    )
    assert len(leaves) == 1
    assert leaves[0]["path"][1][0] == 2400.0
