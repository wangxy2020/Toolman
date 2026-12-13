"""Opening rehost must not silently pick between two equally close walls."""

from pathlib import Path

from mcp_server.tools.wall_layout_normalize import (
    prefer_richer_import_walls,
    rehost_openings_to_nearest_walls,
)


def _wall(path):
    return {
        "path": path,
        "height": 2500.0,
        "thickness": 120.0,
        "source": {"kind": "import_floorplan", "import_id": "import_001"},
    }


def test_rehost_marks_ambiguous_corner_instead_of_nearest_guess():
    walls = {
        "south": _wall([[0, 0, 0], [4000, 0, 0]]),
        "west": _wall([[0, 0, 0], [0, 4000, 0]]),
    }
    openings = {
        "door_1": {
            "host_wall": "missing",
            "width": 900,
            "offset": 0,
            "center": [40.0, 40.0, 0.0],
        }
    }
    result = rehost_openings_to_nearest_walls(openings, walls)
    assert result["door_1"]["needs_confirmation"] is True
    assert result["door_1"]["host_status"] == "ambiguous"
    assert result["door_1"].get("unhosted_after_cull") is True


def test_rehost_keeps_unique_nearest_wall():
    walls = {
        "south": _wall([[0, 0, 0], [4000, 0, 0]]),
        "north": _wall([[0, 3000, 0], [4000, 3000, 0]]),
    }
    openings = {
        "door_1": {
            "host_wall": "missing",
            "width": 900,
            "offset": 0,
            "center": [2000.0, 40.0, 0.0],
        }
    }
    result = rehost_openings_to_nearest_walls(openings, walls)
    assert result["door_1"]["host_wall"] == "south"
    assert result["door_1"].get("rehosted_after_cull") is True


def test_prefer_richer_keeps_designer_corrected_walls(tmp_path: Path):
    walls = {
        "w1": {
            "path": [[0, 0, 0], [4800, 0, 0]],
            "locked": True,
            "source": {"kind": "import_floorplan", "import_id": "import_001"},
        }
    }
    si = tmp_path / "scripts" / "su_phases"
    si.mkdir(parents=True)
    (si / "source_interpretation.json").write_text(
        '{"import_id":"import_001","walls":['
        '{"wall_id":"a","path":[[0,0,0],[5000,0,0]]},'
        '{"wall_id":"b","path":[[5000,0,0],[5000,4000,0]]},'
        '{"wall_id":"c","path":[[5000,4000,0],[0,4000,0]]},'
        '{"wall_id":"d","path":[[0,4000,0],[0,0,0]]}'
        "]}",
        encoding="utf-8",
    )
    kept = prefer_richer_import_walls(tmp_path, walls)
    assert kept["w1"]["path"][1][0] == 4800
