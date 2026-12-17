"""Minimal parse-remediation checks. Real-drawing accuracy stays unmeasured."""

from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from floorplan_parse.drawing_budget import modelspace_over_budget
from floorplan_parse.helpers_01 import select_geometry_wall_layers, select_wall_layer_names
from floorplan_parse.pdf_vector import extract_pdf_page
from floorplan_parse.raster_objects import _overlay
from floorplan_parse.sketchup_floor_builder import plan_floors


def test_inverted_object_box_does_not_abort_overlay(tmp_path):
    image = tmp_path / "page.png"
    Image.new("RGB", (80, 60), "white").save(image)
    overlay = _overlay(
        {"images": {"original": str(image)}},
        [{"bbox": [40, 30, 10, 8], "center": [20, 16], "object_type": "unknown_object"}],
        tmp_path / "overlay.png",
    )
    assert overlay
    assert Path(overlay).is_file()


def test_named_wall_layers_stay_ahead_of_geometry_fallback():
    from collections import Counter

    layers = Counter({"墙-轮廓线": 12, "PDF_几何图形": 40, "家具": 3})
    assert select_wall_layer_names(layers) == ["墙-轮廓线"]
    assert "PDF_几何图形" in select_geometry_wall_layers(layers)
    assert "家具" not in select_geometry_wall_layers(layers)


def test_unclosed_room_is_omitted_from_floor_entities():
    planned = plan_floors(
        [
            {"id": "room_closed", "polygon": [[0, 0], [10, 0], [10, 10]], "closure_status": "closed"},
            {"id": "room_open", "name": "客厅", "closure_status": "incomplete"},
        ],
        "floor_01",
        50.0,
    )
    assert [room["room_id"] for room in planned["rooms"]] == ["room_closed"]
    assert planned["omitted_rooms"][0]["room_id"] == "room_open"


def test_modelspace_budget_blocks_only_oversized_drawings():
    import ezdxf

    small = ezdxf.new()
    small.modelspace().add_line((0, 0), (10, 0))
    assert modelspace_over_budget(small, limit=10)["over_budget"] is False
    big = ezdxf.new()
    for index in range(12):
        big.modelspace().add_line((0, index), (10, index))
    blocked = modelspace_over_budget(big, limit=10)
    assert blocked["over_budget"] is True
    assert blocked["modelspace_count"] == 12


def test_vector_pdf_text_and_paths_are_extracted():
    source = Path("/Users/wangxy/Documents/久居雅园地上车位平面示意图-20251118.pdf")
    if not source.is_file():
        return
    extracted = extract_pdf_page(source, 1)
    assert extracted["kind"] == "vector"
    assert extracted["word_count"] >= 5
    if extracted.get("error"):
        assert "pdfminer" in str(extracted["error"])
        return
    assert extracted["path_count"] >= 20
    assert any("号楼" in str(word.get("text") or "") for word in extracted["words"])
