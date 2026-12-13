"""Oblique wall joints get exact end cuts instead of wedge gaps or overlaps."""

from __future__ import annotations

import math

from mcp_server.tools.wall_geometry_qa import geometry_hash_for_wall
from mcp_server.tools.wall_solid_geometry import (
    apply_oblique_end_cuts,
    overlap_depth_mm,
    point_in_polygon,
    valid_end_cuts,
    wall_footprint,
)


def _wall(start, end, thickness):
    return {"path": [[*start, 0.0], [*end, 0.0]], "thickness": thickness, "alignment": "center"}


def _slanted_l_corner() -> dict:
    # The slanted wall ends short of the joint, as butt alignment leaves it.
    return {
        "top": _wall((0.0, 13830.0), (8502.9, 13830.0), 410.0),
        "slant": _wall((8319.4, 13595.5), (7161.3, 9029.5), 240.0),
    }


def test_oblique_l_corner_shares_one_cut_and_closes_the_wedge():
    walls, report = apply_oblique_end_cuts(_slanted_l_corner())

    assert report == {"cut_wall_count": 2, "cut_end_count": 2}
    top_cut = walls["top"]["end_cuts"]["end"]
    slant_cut = walls["slant"]["end_cuts"]["start"]
    assert sorted(map(tuple, top_cut)) == sorted(map(tuple, slant_cut))
    top, slant = wall_footprint(walls["top"]), wall_footprint(walls["slant"])
    assert overlap_depth_mm(top, slant) < 1.0
    # The outer corner both walls meet at lies on the top wall's outer face.
    assert any(abs(y - 14035.0) < 0.5 for _x, y in top_cut)


def test_oblique_t_joint_cuts_the_branch_on_the_near_face():
    walls, _report = apply_oblique_end_cuts(
        {
            "through": _wall((7113.2, 8840.0), (8378.9, 13830.1), 240.0),
            "branch": _wall((240.0, 10500.0), (7374.9, 10500.0), 280.0),
        }
    )

    assert "end_cuts" not in walls["through"]
    left, right = walls["branch"]["end_cuts"]["end"]
    assert math.isclose(left[1], 10640.0, abs_tol=0.1) and math.isclose(right[1], 10360.0, abs_tol=0.1)
    assert math.isclose(left[0], 7446.0, abs_tol=1.0) and math.isclose(right[0], 7375.0, abs_tol=1.0)
    assert overlap_depth_mm(wall_footprint(walls["branch"]), wall_footprint(walls["through"])) < 1.0


def test_square_and_parallel_joints_are_left_to_butt_alignment():
    walls, report = apply_oblique_end_cuts(
        {
            "south": _wall((0.0, 0.0), (4000.0, 0.0), 240.0),
            "east": _wall((4000.0, 0.0), (4000.0, 3000.0), 240.0),
            "next": _wall((4000.0, 0.0), (6000.0, 0.0), 240.0),
        }
    )
    assert report["cut_wall_count"] == 0
    assert all("end_cuts" not in wall for wall in walls.values())


def test_stale_and_malformed_cuts_are_ignored():
    wall = _wall((0.0, 0.0), (1000.0, 0.0), 200.0)
    square = wall_footprint(wall)
    for bad in (
        {"end": [[1000.0, 100.0]]},
        {"end": [["x", 1.0], [1000.0, -100.0]]},
        {"end": [[90000.0, 100.0], [1000.0, -100.0]]},
        "not-a-dict",
    ):
        assert wall_footprint({**wall, "end_cuts": bad}) == square
        assert valid_end_cuts({**wall, "end_cuts": bad}) == {}

    cleaned, _report = apply_oblique_end_cuts({"w": {**wall, "end_cuts": {"end": [[1100.0, 100.0], [1000.0, -100.0]]}}})
    assert "end_cuts" not in cleaned["w"]


def test_cut_footprint_and_hash_follow_the_cut():
    wall = _wall((0.0, 0.0), (1000.0, 0.0), 200.0)
    cut = {**wall, "end_cuts": {"end": [[1100.0, 100.0], [1000.0, -100.0]]}}

    assert point_in_polygon((1080.0, 60.0), wall_footprint(cut))
    assert geometry_hash_for_wall(cut) != geometry_hash_for_wall(wall)
