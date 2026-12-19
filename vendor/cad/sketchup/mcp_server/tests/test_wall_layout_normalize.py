"""Imported sheet copies must replay as one plan at the local origin."""

import math

from mcp_server.tools.wall_geometry_qa import assess_wall_geometry
from mcp_server.tools.wall_layout_normalize import (
    align_orthogonal_wall_butts,
    align_orthogonal_wall_butts_stable,
    close_orthogonal_l_corners,
    drop_degenerate_walls,
    drop_thickness_spanning_stubs,
    remove_collinear_contained_wall_segments,
    fit_import_spaces_to_walls,
    normalize_imported_wall_layout,
    resolve_hosted_opening_overlaps,
    shift_openings_for_moved_wall_starts,
    extend_hosts_to_fit_openings,
    absorb_short_opening_piers,
)


def test_face_pair_doors_on_merged_short_wall_keep_one_clipped_door():
    walls = {"w": _wall([[2175, 9060, 0], [2175, 9685, 0]])}
    openings = {
        "door_a": {"type": "door", "host_wall": "w", "offset": 10.0, "width": 675.0},
        "door_b": {"type": "door", "host_wall": "w", "offset": 10.0, "width": 675.0},
        "window": {"type": "window", "host_wall": "elsewhere", "offset": 0.0, "width": 900.0},
    }

    resolved, report = resolve_hosted_opening_overlaps(openings, walls)

    assert report["status"] == "normalized"
    assert set(resolved) == {"door_a", "window"}
    assert resolved["door_a"]["offset"] == 10.0
    assert resolved["door_a"]["width"] == 615.0
    assert [item["opening_id"] for item in report["removed_openings"]] == ["door_b"]
    assert openings["door_a"]["width"] == 675.0


def test_skewed_butt_pulls_the_leading_corner_off_the_host_face():
    from mcp_server.tools.wall_solid_geometry import overlap_depth_mm, wall_footprint

    angle = math.radians(75.8)
    host = _wall(
        [[0, 0, 0], [4000 * math.cos(angle), 4000 * math.sin(angle), 0]], thickness=240.0
    )
    branch = _wall([[-3000, 2000, 0], [2000 / math.tan(angle), 2000, 0]], thickness=280.0)

    aligned = align_orthogonal_wall_butts_stable({"host": host, "branch": branch})

    assert overlap_depth_mm(
        wall_footprint(aligned["host"]), wall_footprint(aligned["branch"])
    ) <= 1.0


def test_openings_stay_put_when_host_start_is_trimmed():
    before = {"w": _wall([[0, 0, 0], [4000, 0, 0]])}
    after = {"w": _wall([[160, 0, 0], [4000, 0, 0]])}
    openings = {"door": {"host_wall": "w", "offset": 1000.0, "width": 900.0}}

    shifted = shift_openings_for_moved_wall_starts(before, after, openings)

    assert shifted["door"]["offset"] == 840.0


def test_trimmed_host_grows_back_to_keep_the_source_opening():
    walls = {"w": _wall([[0, 0, 0], [0, 430, 0]])}
    openings = {"window": {"type": "window", "host_wall": "w", "offset": 0.0, "width": 480.0}}

    grown, fitted = extend_hosts_to_fit_openings(walls, openings)

    assert fitted["window"]["width"] == 480.0
    assert grown["w"]["path"][-1][1] == 480.0
    assert grown["w"]["opening_fit_ends"] == ["end"]


def test_host_does_not_grow_into_the_wall_it_butts_against():
    # Branch was trimmed to the cross wall's face (y=120); the window was drawn to y=60.
    walls = {
        "branch": _wall([[3450, 1190, 0], [3450, 120, 0]], thickness=120.0),
        "cross": _wall([[3510, 60, 0], [1200, 60, 0]], thickness=120.0),
    }
    openings = {"window": {"type": "window", "host_wall": "branch", "offset": 0.0, "width": 1130.0}}

    grown, fitted = extend_hosts_to_fit_openings(walls, openings)

    assert grown["branch"]["path"][-1][1] == 120
    assert fitted["window"]["offset"] == 0.0
    assert fitted["window"]["width"] == 1070.0


def test_forty_millimetre_pier_does_not_widen_the_door():
    walls = {"w": _wall([[0, 0, 0], [3710, 0, 0]])}
    openings = {"door": {"type": "door", "host_wall": "w", "offset": 2820.0, "width": 850.0}}

    absorbed = absorb_short_opening_piers(walls, openings)

    assert absorbed["door"]["width"] == 850.0
    assert absorbed["door"]["offset"] == 2820.0


def test_short_pier_beside_an_opening_is_absorbed():
    walls = {"w": _wall([[0, 0, 0], [4660, 0, 0]])}
    openings = {"passage": {"type": "opening", "host_wall": "w", "offset": 3510.0, "width": 1140.0}}

    absorbed = absorb_short_opening_piers(walls, openings)

    assert absorbed["passage"]["offset"] == 3510.0
    assert absorbed["passage"]["width"] == 1150.0


def test_partially_overlapping_openings_are_trimmed_not_dropped():
    walls = {"w": _wall([[0, 0, 0], [4000, 0, 0]])}
    openings = {
        "door": {"type": "door", "host_wall": "w", "offset": 500.0, "width": 900.0},
        "window": {"type": "window", "host_wall": "w", "offset": 1200.0, "width": 1500.0},
    }

    resolved, _ = resolve_hosted_opening_overlaps(openings, walls)

    assert resolved["door"]["offset"] == 500.0
    assert resolved["window"]["offset"] == 1400.0
    assert resolved["window"]["width"] == 1300.0


def _wall(path, thickness=120.0, cad_layer="0-墙体"):
    return {
        "path": path,
        "height": 2500.0,
        "thickness": thickness,
        "alignment": "center",
        "layer": "Walls",
        "cad_layer": cad_layer,
        "source": {"kind": "import_floorplan", "import_id": "import_001"},
    }


def test_side_by_side_copies_collapse_to_one_plan_at_origin():
    # 4m x 5m rectangle, plus the same rectangle 25.7m to the right (second sheet copy).
    # South side is a double line 200mm apart.
    walls = {
        "a_south_outer": _wall([[0, 0, 0], [4000, 0, 0]]),
        "a_south_inner": _wall([[0, 200, 0], [4000, 200, 0]]),
        "a_east": _wall([[4000, 0, 0], [4000, 5000, 0]]),
        "a_north": _wall([[4000, 5000, 0], [0, 5000, 0]]),
        "a_west": _wall([[0, 5000, 0], [0, 0, 0]]),
        "a_tick": _wall([[100, 100, 0], [140, 100, 0]]),
        "b_south_outer": _wall([[25700, 0, 0], [29700, 0, 0]]),
        "b_south_inner": _wall([[25700, 200, 0], [29700, 200, 0]]),
        "b_east": _wall([[29700, 0, 0], [29700, 5000, 0]]),
        "b_north": _wall([[29700, 5000, 0], [25700, 5000, 0]]),
        "b_west": _wall([[25700, 5000, 0], [25700, 0, 0]]),
    }
    openings = {
        "door": {"type": "door", "host_wall": "a_south_inner", "offset": 500, "width": 900, "height": 2100}
    }

    normalized, next_openings = normalize_imported_wall_layout(walls, openings)

    ids = set(normalized)
    assert "b_south_outer" not in ids
    assert "b_east" not in ids
    assert "a_tick" not in ids
    assert "a_east" in ids
    assert "a_north" in ids
    assert "a_west" in ids
    # Double line becomes one centerline. One of the south ids survives.
    south_ids = [wall_id for wall_id in ids if "south" in wall_id]
    assert len(south_ids) == 1
    south = normalized[south_ids[0]]
    path = south["path"]
    ys = {path[0][1], path[1][1]}
    assert ys == {100.0}
    assert south["thickness"] == 200.0
    xs = [point[0] for wall in normalized.values() for point in wall["path"]]
    ys_all = [point[1] for wall in normalized.values() for point in wall["path"]]
    # South double-line collapses to y=100; E/W butt to that face so min Y is the
    # south centerline (not the pre-butt outer y=0).
    # Through walls extend to the outer face of the 120 mm corner walls.
    assert min(xs) == -60.0
    assert min(ys_all) == 100.0
    assert max(xs) < 10000
    assert next_openings["door"]["host_wall"] in south_ids


def test_single_room_at_origin_is_unchanged():
    walls = {
        "south": _wall([[0, 0, 0], [4000, 0, 0]]),
        "east": _wall([[4000, 0, 0], [4000, 5000, 0]]),
        "north": _wall([[4000, 5000, 0], [0, 5000, 0]]),
        "west": _wall([[0, 5000, 0], [0, 0, 0]]),
    }
    normalized, openings = normalize_imported_wall_layout(walls, {})
    assert set(normalized) == set(walls)
    # South owns the corners and reaches the outer face of the 120 mm side walls.
    assert normalized["south"]["path"] == [[-60.0, 0.0, 0.0], [4060.0, 0.0, 0.0]]
    assert openings == {}


def test_sheet_sized_space_shrinks_to_wall_bbox():
    walls = {
        "south": _wall([[0, 0, 0], [8000, 0, 0]]),
        "east": _wall([[8000, 0, 0], [8000, 6000, 0]]),
        "north": _wall([[8000, 6000, 0], [0, 6000, 0]]),
        "west": _wall([[0, 6000, 0], [0, 0, 0]]),
    }
    spaces = {
        "import_001_space_001": {
            "type": "other",
            "bounds": {"min": [0, 0, 0], "max": [51385.7, 47109.5, 2500]},
            "source": {"kind": "import_floorplan", "import_id": "import_001"},
        }
    }
    fitted = fit_import_spaces_to_walls(spaces, walls)
    assert fitted["import_001_space_001"]["bounds"]["max"][0] == 8000
    assert fitted["import_001_space_001"]["bounds"]["max"][1] == 6000


def test_hand_built_walls_are_not_rebased():
    walls = {
        "box": {
            "path": [[1000, 2000, 0], [2000, 2000, 0]],
            "height": 1000,
            "thickness": 100,
            "source": {"kind": "primitive"},
        }
    }
    normalized, _openings = normalize_imported_wall_layout(walls, {})
    assert normalized["box"]["path"][0] == [1000, 2000, 0]


def test_near_coincident_pair_keeps_declared_thickness():
    # Two CAD lines 40mm apart with declared 120mm thickness must not become a 40mm wall.
    walls = {
        "south_a": _wall([[0, 0, 0], [4000, 0, 0]], thickness=120.0),
        "south_b": _wall([[0, 40, 0], [4000, 40, 0]], thickness=120.0),
        "east": _wall([[4000, 0, 0], [4000, 5000, 0]]),
        "north": _wall([[4000, 5000, 0], [0, 5000, 0]]),
        "west": _wall([[0, 5000, 0], [0, 0, 0]]),
    }
    normalized, _ = normalize_imported_wall_layout(walls, {})
    south_ids = [wall_id for wall_id in normalized if "south" in wall_id]
    assert len(south_ids) == 1
    assert normalized[south_ids[0]]["thickness"] == 120.0


def test_thin_noise_beside_thick_wall_is_culled():
    # After a thin centerline (60mm) sits 150mm from a 275mm wall, keep only the thick one.
    walls = {
        "thick": _wall([[0, 0, 0], [8000, 0, 0]], thickness=275.0, cad_layer="FH-275C-3F$0$WALL"),
        "thin": _wall([[0, 150, 0], [8000, 150, 0]], thickness=60.0),
        "east": _wall([[8000, 0, 0], [8000, 5000, 0]]),
        "north": _wall([[8000, 5000, 0], [0, 5000, 0]]),
        "west": _wall([[0, 5000, 0], [0, 0, 0]]),
    }
    normalized, _ = normalize_imported_wall_layout(walls, {})
    southish = [
        wall_id
        for wall_id, wall in normalized.items()
        if abs(wall["path"][0][1] - wall["path"][1][1]) < 1.0
        and max(wall["path"][0][1], wall["path"][1][1]) < 500
    ]
    assert len(southish) == 1
    assert normalized[southish[0]]["thickness"] == 275.0


def test_coincident_drafting_and_fh_layers_merge_to_one():
    # Same physical wall drawn on 0-墙体 and FH-275 at distance ≈0.
    walls = {
        "draft": _wall([[0, 0, 0], [6000, 0, 0]], thickness=120.0, cad_layer="0-墙体"),
        "fh": _wall([[0, 0, 0], [6000, 0, 0]], thickness=275.0, cad_layer="FH-275C-3F$0$WALL"),
        "east": _wall([[6000, 0, 0], [6000, 4000, 0]]),
        "north": _wall([[6000, 4000, 0], [0, 4000, 0]]),
        "west": _wall([[0, 4000, 0], [0, 0, 0]]),
    }
    normalized, _ = normalize_imported_wall_layout(walls, {})
    southish = [
        wall_id
        for wall_id, wall in normalized.items()
        if abs(wall["path"][0][1] - wall["path"][1][1]) < 1.0
        and max(abs(wall["path"][0][1]), abs(wall["path"][1][1])) < 1.0
    ]
    assert len(southish) == 1
    assert normalized[southish[0]]["thickness"] == 275.0


def test_leader_like_diagonals_dropped_when_plan_is_orthogonal():
    walls = {
        "south": _wall([[0, 0, 0], [5000, 0, 0]]),
        "east": _wall([[5000, 0, 0], [5000, 4000, 0]]),
        "north": _wall([[5000, 4000, 0], [0, 4000, 0]]),
        "west": _wall([[0, 4000, 0], [0, 0, 0]]),
        "leader": _wall([[100, 100, 0], [4200, 900, 0]], thickness=120.0),
    }
    normalized, _ = normalize_imported_wall_layout(walls, {})
    assert "leader" not in normalized
    assert len(normalized) == 4


def test_collinear_abutting_segments_stitch_into_one():
    walls = {
        "a": _wall([[0, 0, 0], [2000, 0, 0]], thickness=120.0),
        "b": _wall([[2000, 0, 0], [5000, 0, 0]], thickness=120.0),
        "east": _wall([[5000, 0, 0], [5000, 4000, 0]]),
        "north": _wall([[5000, 4000, 0], [0, 4000, 0]]),
        "west": _wall([[0, 4000, 0], [0, 0, 0]]),
    }
    normalized, _ = normalize_imported_wall_layout(walls, {})
    southish = [
        wall_id
        for wall_id, wall in normalized.items()
        if abs(wall["path"][0][1] - wall["path"][1][1]) < 1.0
        and max(abs(wall["path"][0][1]), abs(wall["path"][1][1])) < 1.0
    ]
    assert len(southish) == 1
    xs = [normalized[southish[0]]["path"][0][0], normalized[southish[0]]["path"][1][0]]
    assert min(xs) == -60.0
    assert max(xs) == 5060.0


def test_orthogonal_l_corner_short_butts_long():
    # Horizontal south is longer; east retracts at the shared corner.
    walls = {
        "south": _wall([[0, 0, 0], [5000, 0, 0]], thickness=200.0),
        "east": _wall([[5000, 0, 0], [5000, 3000, 0]], thickness=200.0),
    }
    aligned = align_orthogonal_wall_butts(walls)
    south = aligned["south"]["path"]
    east = aligned["east"]["path"]
    assert south[0][:2] == [0.0, 0.0]
    assert south[1][:2] == [5000.0, 0.0]
    # center alignment → inset = thickness/2 = 100
    ys = sorted([east[0][1], east[1][1]])
    assert ys[0] == 100.0
    assert ys[1] == 3000.0


def test_orthogonal_rectangle_ew_sit_between_sn():
    walls = {
        "south": _wall([[0, 0, 0], [4000, 0, 0]], thickness=120.0),
        "east": _wall([[4000, 0, 0], [4000, 5000, 0]], thickness=120.0),
        "north": _wall([[4000, 5000, 0], [0, 5000, 0]], thickness=120.0),
        "west": _wall([[0, 5000, 0], [0, 0, 0]], thickness=120.0),
    }
    aligned = align_orthogonal_wall_butts(walls)
    # S/N keep full length (longer / horizontal preference).
    assert aligned["south"]["path"][0][:2] == [0.0, 0.0]
    assert aligned["south"]["path"][1][:2] == [4000.0, 0.0]
    assert aligned["north"]["path"][0][:2] == [4000.0, 5000.0]
    assert aligned["north"]["path"][1][:2] == [0.0, 5000.0]
    # E/W retract by 60mm at both ends.
    east_ys = sorted([aligned["east"]["path"][0][1], aligned["east"]["path"][1][1]])
    west_ys = sorted([aligned["west"]["path"][0][1], aligned["west"]["path"][1][1]])
    assert east_ys == [60.0, 4940.0]
    assert west_ys == [60.0, 4940.0]


def test_l_corner_through_wall_fills_outer_corner():
    walls = {
        "south": _wall([[0, 0, 0], [5000, 0, 0]], thickness=200.0),
        "east": _wall([[5000, 0, 0], [5000, 3000, 0]], thickness=200.0),
    }
    aligned = align_orthogonal_wall_butts(walls)
    closed = close_orthogonal_l_corners(aligned)
    south_xs = sorted([closed["south"]["path"][0][0], closed["south"]["path"][1][0]])
    assert south_xs == [0.0, 5100.0]
    east_ys = sorted([closed["east"]["path"][0][1], closed["east"]["path"][1][1]])
    assert east_ys == [100.0, 3000.0]
    again = close_orthogonal_l_corners(closed)
    assert again["south"]["path"] == closed["south"]["path"]


def test_collinear_corner_close_stays_put_on_second_pass():
    # Two 50mm pieces meet a 120mm crossing wall. The first close parks them
    # on opposite faces, 120mm apart. A second close must not pull them
    # through the joint.
    walls = {
        "cross": _wall([[2740, 4210, 0], [2740, 3750, 0]], thickness=120.0),
        "left": _wall([[1200, 4185, 0], [2680, 4185, 0]], thickness=50.0),
        "right": _wall([[2800, 4185, 0], [3390, 4185, 0]], thickness=50.0),
    }
    closed = close_orthogonal_l_corners(walls)
    again = close_orthogonal_l_corners(closed)
    assert again["left"]["path"] == closed["left"]["path"]
    assert again["right"]["path"] == closed["right"]["path"]
    assert again["cross"]["path"] == closed["cross"]["path"]
    assert assess_wall_geometry(again)["passed"] is True
    left_end = max(again["left"]["path"][0][0], again["left"]["path"][1][0])
    right_start = min(again["right"]["path"][0][0], again["right"]["path"][1][0])
    assert left_end <= 2680.0
    assert right_start >= 2800.0


def test_t_junction_branch_butts_main():
    walls = {
        "main": _wall([[0, 0, 0], [6000, 0, 0]], thickness=200.0),
        "branch": _wall([[3000, 0, 0], [3000, 2500, 0]], thickness=120.0),
    }
    aligned = align_orthogonal_wall_butts(walls)
    assert aligned["main"]["path"][0][:2] == [0.0, 0.0]
    assert aligned["main"]["path"][1][:2] == [6000.0, 0.0]
    branch_ys = sorted([aligned["branch"]["path"][0][1], aligned["branch"]["path"][1][1]])
    assert branch_ys[0] == 100.0  # inset = main thickness/2
    assert branch_ys[1] == 2500.0


def test_diagonal_junction_left_unchanged():
    walls = {
        "a": _wall([[0, 0, 0], [4000, 0, 0]], thickness=200.0),
        "diag": _wall([[4000, 0, 0], [7000, 3000, 0]], thickness=200.0),
    }
    aligned = align_orthogonal_wall_butts(walls)
    assert aligned["a"]["path"] == walls["a"]["path"]
    assert aligned["diag"]["path"] == walls["diag"]["path"]


def test_butt_align_is_idempotent():
    walls = {
        "south": _wall([[0, 0, 0], [5000, 0, 0]], thickness=200.0),
        "east": _wall([[5000, 0, 0], [5000, 3000, 0]], thickness=200.0),
    }
    once = align_orthogonal_wall_butts(walls)
    twice = align_orthogonal_wall_butts(once)
    assert twice["east"]["path"] == once["east"]["path"]
    assert twice["south"]["path"] == once["south"]["path"]


def test_normalize_applies_butt_align_on_rectangle():
    walls = {
        "south": _wall([[0, 0, 0], [5000, 0, 0]], thickness=200.0),
        "east": _wall([[5000, 0, 0], [5000, 4000, 0]], thickness=200.0),
        "north": _wall([[5000, 4000, 0], [0, 4000, 0]], thickness=200.0),
        "west": _wall([[0, 4000, 0], [0, 0, 0]], thickness=200.0),
    }
    normalized, _ = normalize_imported_wall_layout(walls, {})
    east_ys = sorted(
        [normalized["east"]["path"][0][1], normalized["east"]["path"][1][1]]
    )
    assert east_ys[0] == 100.0
    assert east_ys[1] == 3900.0


def test_drop_thickness_spanning_stubs_clears_false_b():
    # Live failure: short stubs only span host wall thickness (280mm).
    walls = {
        "host": _wall([[6130.0, 8162.3, 0.0], [6130.0, 6314.8, 0.0]], thickness=280.0),
        "stub_a": _wall([[6270.0, 7674.8, 0.0], [5990.0, 7674.8, 0.0]], thickness=120.0),
        "stub_b": _wall([[6270.0, 6834.8, 0.0], [5990.0, 6834.8, 0.0]], thickness=120.0),
    }
    assert assess_wall_geometry(walls)["B_bad_overlap"] == 2
    kept, _ = drop_thickness_spanning_stubs(walls)
    assert set(kept) == {"host"}
    assert assess_wall_geometry(kept)["passed"] is True


def test_dedupe_keeps_long_wall_when_a_short_parallel_only_covers_part():
    from mcp_server.tools.wall_layout_normalize import dedupe_parallel_wall_solids

    walls = {
        "east": _wall([[6360.0, 1290.0, 0.0], [6360.0, 12410.0, 0.0]], thickness=200.0),
        "stray": _wall([[6355.0, 10640.0, 0.0], [6355.0, 13400.0, 0.0]], thickness=220.0),
    }
    kept, _ = dedupe_parallel_wall_solids(walls)
    assert "east" in kept
    assert kept["east"]["path"][0][1] == 1290.0


def test_dedupe_drops_a_short_solid_covered_by_the_long_wall():
    from mcp_server.tools.wall_layout_normalize import dedupe_parallel_wall_solids

    walls = {
        "short": _wall([[200.0, 0.0, 0.0], [1000.0, 0.0, 0.0]], thickness=200.0),
        "long": _wall([[0.0, 0.0, 0.0], [4000.0, 0.0, 0.0]], thickness=200.0),
    }
    kept, openings = dedupe_parallel_wall_solids(walls)
    assert set(kept) == {"long"}
    assert openings == {}


def test_dedupe_parallel_wall_solids_drops_double_line_bodies():
    from mcp_server.tools.wall_layout_normalize import dedupe_parallel_wall_solids

    # Two centerlines 120mm apart, each thickened 200mm → solid interpenetration.
    walls = {
        "outer": _wall([[0, 0, 0], [4000, 0, 0]], thickness=200.0),
        "inner": _wall([[0, 120, 0], [4000, 120, 0]], thickness=200.0),
    }
    kept, _ = dedupe_parallel_wall_solids(walls)
    assert len(kept) == 1
    assert assess_wall_geometry(kept)["passed"] is True


def test_remove_only_fully_contained_collinear_import_segments():
    walls = {
        "long": _wall([[0, 0, 0], [4000, 0, 0]], thickness=120.0),
        "contained": _wall([[1000, 0, 0], [2000, 0, 0]], thickness=120.0),
        "partial": _wall([[3500, 0, 0], [4500, 0, 0]], thickness=120.0),
        "protected": _wall([[2500, 0, 0], [3000, 0, 0]], thickness=120.0),
    }
    kept, removed = remove_collinear_contained_wall_segments(
        walls,
        protected_wall_ids={"protected"},
    )
    assert set(kept) == {"long", "partial", "protected"}
    assert removed == {"contained": "long"}


def test_drop_degenerate_walls_removes_zero_length_caps():
    walls = {
        "host": _wall([[3490.0, 1290.0, 0.0], [3490.0, 5160.0, 0.0]], thickness=200.0),
        "cap": _wall([[3490.0, 5060.0, 0.0], [3490.0, 5060.0, 0.0]], thickness=120.0),
    }
    openings = {"door": {"host_wall": "cap", "offset": 0.0, "width": 700.0}}
    kept, kept_openings = drop_degenerate_walls(walls, openings)
    assert set(kept) == {"host"}
    assert kept_openings == {}


def test_drop_wall_outline_end_cap_between_parallel_faces():
    walls = {
        "face_a": _wall([[0, 0, 0], [0, 2000, 0]], thickness=120.0),
        "face_b": _wall([[100, 0, 0], [100, 2000, 0]], thickness=120.0),
        "cap": _wall([[0, 2000, 0], [100, 2000, 0]], thickness=120.0),
    }
    kept, _ = drop_thickness_spanning_stubs(walls)
    assert set(kept) == {"face_a", "face_b"}
