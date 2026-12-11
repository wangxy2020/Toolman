"""Regression: su-test 68 walls must trim junctions and fail untrimmed solids."""

from __future__ import annotations

import copy
import json
from pathlib import Path

from mcp_server.tools.wall_geometry_qa import assess_wall_geometry, enrich_wall_standard_fields
from mcp_server.tools.wall_layout_normalize import align_orthogonal_wall_butts_stable
from mcp_server.tools.wall_solid_geometry import (
    overlap_depth_mm,
    polygons_overlap,
    wall_footprint,
)

FIXTURE = Path(__file__).parent / "fixtures" / "su_test_walls_68.json"

FOCUS_PAIRS = [
    ("import_001_wall_209", "import_001_wall_212"),
    ("import_001_wall_209", "import_001_wall_217"),
    ("import_001_wall_209", "import_001_wall_218"),
    ("import_001_wall_209", "import_001_wall_219"),
    ("import_001_wall_211", "import_001_wall_212"),
    ("import_001_wall_211", "import_001_wall_217"),
    ("import_001_wall_211", "import_001_wall_218"),
    ("import_001_wall_211", "import_001_wall_219"),
    ("import_001_wall_194", "import_001_wall_193"),
    ("import_001_wall_185", "import_001_wall_184"),
]


def _load_walls() -> dict:
    document = json.loads(FIXTURE.read_text(encoding="utf-8"))
    return copy.deepcopy(document["walls"])


def _count_solid_overlaps(walls: dict) -> list[tuple[str, str, float]]:
    ids = sorted(walls)
    hits = []
    for i, left in enumerate(ids):
        poly_a = wall_footprint(walls[left])
        if poly_a is None:
            continue
        for right in ids[i + 1 :]:
            poly_b = wall_footprint(walls[right])
            if poly_b is None:
                continue
            if polygons_overlap(poly_a, poly_b):
                depth = overlap_depth_mm(poly_a, poly_b)
                if depth > 8.0:
                    hits.append((left, right, depth))
    return hits


def test_fixture_has_expected_untrimmed_overlaps_before_align():
    walls = _load_walls()
    hits = _count_solid_overlaps(walls)
    assert len(hits) >= 10
    pair_set = {(a, b) for a, b, _ in hits} | {(b, a) for a, b, _ in hits}
    for left, right in FOCUS_PAIRS:
        assert (left, right) in pair_set


def test_qa_flags_untrimmed_junction_solids_as_b():
    walls = _load_walls()
    for wall_id, wall in walls.items():
        enrich_wall_standard_fields(wall_id, wall, generation_id="gen-reg")
    report = assess_wall_geometry(walls, raw_count=len(walls))
    assert report["passed"] is False
    assert report["raw_solid_overlap_pairs"] >= 10
    assert report["unresolved_overlap_pairs"] >= 10
    assert report["B_bad_overlap"] >= 10
    assert any(f["relation"] == "junction_untrimmed" for f in report["blockers"])


def test_butt_align_clears_focus_pairs_without_dropping_walls():
    walls = _load_walls()
    before_count = len(walls)
    before_ids = set(walls)
    aligned = align_orthogonal_wall_butts_stable(walls)
    assert len(aligned) == before_count
    assert set(aligned) == before_ids

    # Focus branch walls must move off the through-wall face.
    for branch in (
        "import_001_wall_212",
        "import_001_wall_217",
        "import_001_wall_218",
        "import_001_wall_219",
    ):
        assert aligned[branch]["path"] != walls[branch]["path"]

    hits = _count_solid_overlaps(aligned)
    focus_left = {
        "import_001_wall_209",
        "import_001_wall_211",
        "import_001_wall_193",
        "import_001_wall_185",
    }
    remaining_focus = [
        (a, b, d)
        for a, b, d in hits
        if a in focus_left or b in focus_left
    ]
    assert remaining_focus == []


def test_align_then_qa_passes_for_fixture():
    walls = _load_walls()
    aligned = align_orthogonal_wall_butts_stable(walls)
    for wall_id, wall in aligned.items():
        enrich_wall_standard_fields(wall_id, wall, generation_id="gen-reg")
    report = assess_wall_geometry(aligned, raw_count=len(walls))
    assert report["unresolved_overlap_pairs"] == 0
    assert report["B_bad_overlap"] == 0
    assert report["A_dup"] == 0
    assert report["passed"] is True
    assert report["resolved_junction_pairs"] >= 1
    assert len(aligned) == 68
