"""Tests for wall geometry A/B/C QA and standard field enrichment."""

from __future__ import annotations

from mcp_server.tools.wall_geometry_qa import (
    assess_wall_geometry,
    enrich_wall_standard_fields,
    geometry_hash_for_wall,
)
from mcp_server.tools.wall_layout_normalize import align_orthogonal_wall_butts_stable


def _wall(path, *, height=2800, thickness=200, **extra):
    wall = {
        "path": path,
        "height": height,
        "thickness": thickness,
        "alignment": "center",
    }
    wall.update(extra)
    return wall


def test_single_wall_passes():
    walls = {
        "w1": _wall([[0, 0, 0], [4000, 0, 0]]),
    }
    enrich_wall_standard_fields("w1", walls["w1"], generation_id="gen1")
    report = assess_wall_geometry(walls, raw_count=1)
    assert report["passed"] is True
    assert report["status"] == "passed"
    assert report["normalized_count"] == 1
    assert report["A_dup"] == 0
    assert report["B_bad_overlap"] == 0


def test_parallel_separate_walls_are_not_blockers():
    walls = {
        "w1": _wall([[0, 0, 0], [4000, 0, 0]]),
        "w2": _wall([[0, 3000, 0], [4000, 3000, 0]]),
    }
    for wid, wall in walls.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is True
    assert report["A_dup"] == 0
    assert report["B_bad_overlap"] == 0
    # Far parallel pairs are omitted from findings to keep MCP payloads small.
    assert not any(f.get("relation") == "parallel_separate" for f in report["findings"])


def test_opening_fit_corner_overlap_is_resolved_but_a_bare_corner_still_blocks():
    walls = {
        "through": _wall([[0, 0, 0], [4000, 0, 0]], thickness=100),
        "branch": _wall(
            [[4000, 3000, 0], [4000, 0, 0]],
            thickness=100,
            opening_fit_ends=["end"],
        ),
    }
    for wid, wall in walls.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    held = assess_wall_geometry(walls)
    assert held["passed"] is True
    assert held["resolved_junction_pairs"] >= 1

    bare = {
        "through": _wall([[0, 0, 0], [4000, 0, 0]], thickness=100),
        "branch": _wall([[4000, 3000, 0], [4000, 0, 0]], thickness=100),
    }
    for wid, wall in bare.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    blocked = assess_wall_geometry(bare)
    assert blocked["passed"] is False
    assert any(item.get("relation") == "junction_untrimmed" for item in blocked["blockers"])


def test_l_junction_untrimmed_is_b_then_pass_after_butt():
    walls = {
        "w1": _wall([[0, 0, 0], [4000, 0, 0]]),
        "w2": _wall([[4000, 0, 0], [4000, 3000, 0]]),
    }
    raw = {wid: dict(wall) for wid, wall in walls.items()}
    for wid, wall in raw.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    untrimmed = assess_wall_geometry(raw)
    assert untrimmed["passed"] is False
    assert untrimmed["unresolved_overlap_pairs"] >= 1

    aligned = align_orthogonal_wall_butts_stable(walls)
    for wid, wall in aligned.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(aligned)
    assert report["passed"] is True
    assert report["A_dup"] == 0
    assert report["B_bad_overlap"] == 0
    assert report["resolved_junction_pairs"] >= 1


def test_small_source_tolerance_at_oblique_butt_is_resolved_but_large_overlap_blocks():
    # A slightly off-square CAD corner leaves a 14.8mm sliver after the same
    # butt alignment used by project execution. It is within the 15mm contact
    # tolerance; a materially larger untrimmed overlap remains a blocker.
    walls = {
        "diagonal": _wall(
            [[7319.0, 10139.0, 0], [8188.1, 13565.0, 0]],
            thickness=120,
        ),
        "top": _wall([[6465.0, 13625.0, 0], [8203.3, 13625.0, 0]], thickness=120),
    }
    for wid, wall in walls.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is True
    assert report["resolved_junction_pairs"] >= 1

    too_deep = {
        "main": _wall([[0, 0, 0], [4000, 0, 0]], thickness=200),
        "branch": _wall([[4000, 0, 0], [4000, 500, 0]], thickness=200),
    }
    assert assess_wall_geometry(too_deep)["passed"] is False


def test_t_junction_passes_after_butt():
    walls = {
        "main": _wall([[0, 0, 0], [6000, 0, 0]]),
        "branch": _wall([[3000, 0, 0], [3000, 2500, 0]]),
    }
    aligned = align_orthogonal_wall_butts_stable(walls)
    for wid, wall in aligned.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(aligned)
    assert report["passed"] is True
    assert report["resolved_junction_pairs"] >= 1


def test_cross_junction_untrimmed_is_blocked():
    # Independent full-length cross keeps overlapping volume; do not auto-boolean.
    walls = {
        "h": _wall([[0, 1500, 0], [6000, 1500, 0]]),
        "v": _wall([[3000, 0, 0], [3000, 3000, 0]]),
    }
    for wid, wall in walls.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is False
    assert report["unresolved_overlap_pairs"] >= 1


def test_exact_duplicate_is_a():
    walls = {
        "w1": _wall([[0, 0, 0], [4000, 0, 0]]),
        "w2": _wall([[0, 0, 0], [4000, 0, 0]]),
    }
    for wid, wall in walls.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is False
    assert report["status"] == "geometry_qa_failed"
    assert report["A_dup"] >= 1
    assert any(f["relation"] == "parallel_duplicate" for f in report["findings"])


def test_partial_parallel_overlap_is_b():
    walls = {
        "w1": _wall([[0, 0, 0], [5000, 0, 0]], thickness=200),
        "w2": _wall([[1000, 50, 0], [4000, 50, 0]], thickness=200),
    }
    for wid, wall in walls.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is False
    assert report["B_bad_overlap"] >= 1 or report["A_dup"] >= 1


def test_near_adjacent_parallel_nibs_are_not_b():
    """Face-clear parallel stubs must not block whole-building execute."""
    walls = {
        "w1": _wall([[9230, 6479.9, 0], [9520, 6479.9, 0]], thickness=275),
        "w2": _wall([[9105, 6834.9, 0], [9340, 6834.9, 0]], thickness=400),
    }
    for wid, wall in walls.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is True
    assert report["B_bad_overlap"] == 0


def test_different_heights_allowed():
    walls = {
        "low": _wall([[0, 0, 0], [4000, 0, 0]], height=1200, base_elevation=0),
        "high": _wall(
            [[0, 0, 0], [4000, 0, 0]],
            height=1200,
            base_elevation=2000,
        ),
    }
    for wid, wall in walls.items():
        enrich_wall_standard_fields(wid, wall, generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is True
    assert report["A_dup"] == 0
    assert report["B_bad_overlap"] == 0
    assert report["C_junction"] >= 1


def test_height_anomaly_blocks():
    walls = {"w1": _wall([[0, 0, 0], [4000, 0, 0]], height=50)}
    enrich_wall_standard_fields("w1", walls["w1"], generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is False
    assert report["coord_anomaly"] >= 1


def test_unknown_wall_height_is_not_treated_as_zero():
    walls = {"w1": _wall([[0, 0, 0], [4000, 0, 0]], height=None)}
    enrich_wall_standard_fields("w1", walls["w1"], generation_id="gen1")
    report = assess_wall_geometry(walls)
    assert report["passed"] is True
    assert all(item.get("relation") != "height_anomaly" for item in report.get("blockers") or [])


def test_geometry_hash_stable_and_sensitive():
    a = _wall([[0, 0, 0], [1000, 0, 0]], height=2800, thickness=200)
    b = _wall([[0, 0, 0], [1000, 0, 0]], height=2800, thickness=200)
    c = _wall([[0, 0, 0], [1000, 0, 0]], height=2800, thickness=240)
    assert geometry_hash_for_wall(a) == geometry_hash_for_wall(b)
    assert geometry_hash_for_wall(a) != geometry_hash_for_wall(c)


def test_enrich_sets_standard_fields():
    wall = _wall([[0, 0, 0], [2000, 0, 0]])
    enrich_wall_standard_fields("wall_a", wall, generation_id="gen-xyz")
    assert wall["source_id"] == "wall_a"
    assert wall["generation_id"] == "gen-xyz"
    assert wall["unit"] == "mm"
    assert wall["coordinate_system"] == "project_world"
    assert wall["base_elevation"] == 0.0
    assert isinstance(wall["geometry_hash"], str)
    assert len(wall["geometry_hash"]) == 16
