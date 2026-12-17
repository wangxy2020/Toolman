"""Phase 2C object tests on generated drawings. Real-drawing accuracy stays unmeasured."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from floorplan_parse.cad_entities import collect_cad_entities
from floorplan_parse.raster_geometry import recognize_page
from floorplan_parse.raster_object_fusion import cad_objects_from_graph, fuse_objects
from floorplan_parse.raster_object_room_association import associate_rooms
from floorplan_parse.raster_objects import apply_object_corrections, recognize_objects
from floorplan_parse.raster_pipeline import process_rasters
from floorplan_parse.raster_preprocess import preprocess_page


def _config(tmp_path: Path) -> dict:
    return {
        "strategy": "scan",
        "tile_size": 512,
        "tile_overlap": 32,
        "deskew_max_deg": 0.0,
        "deskew_step_deg": 1.0,
        "denoise_median": 0,
        "contrast_cutoff": 0,
        "adaptive_block": 15,
        "adaptive_c": 8,
        "line_enhance": False,
        "edge_enhance": False,
        "workers": 1,
        "render_dpi": 120,
        "ocr_lang": "eng",
        "cache_dir": str(tmp_path / "raster_cache"),
        "scale_path": str(tmp_path / "raster_scale.json"),
        "wall_min_length_px": 40,
        "wall_thickness_min_px": 4,
        "wall_thickness_max_px": 28,
        "object_min_pixels": 20,
        "object_max_pixels": 4000,
    }


def _room_with_symbol(path: Path, kind: str) -> None:
    image = Image.new("L", (360, 280), 255)
    draw = ImageDraw.Draw(image)
    draw.rectangle((40, 40, 320, 48), fill=0)
    draw.rectangle((40, 232, 320, 240), fill=0)
    draw.rectangle((40, 40, 48, 240), fill=0)
    draw.rectangle((312, 40, 320, 240), fill=0)
    if kind == "bed":
        draw.rectangle((80, 80, 180, 150), outline=0, width=2)
        draw.rectangle((80, 80, 180, 96), outline=0, width=2)
    elif kind == "sofa":
        draw.rectangle((90, 170, 210, 210), outline=0, width=2)
        draw.rectangle((90, 170, 210, 184), fill=0)
    elif kind == "kitchen":
        draw.rectangle((70, 70, 250, 100), outline=0, width=2)
        draw.ellipse((100, 76, 140, 96), outline=0, width=2)
    elif kind == "toilet":
        draw.ellipse((150, 90, 190, 140), outline=0, width=2)
        draw.rectangle((156, 78, 184, 96), outline=0, width=2)
    elif kind == "desk":
        draw.rectangle((100, 100, 200, 150), outline=0, width=2)
    elif kind == "light":
        draw.ellipse((160, 120, 184, 144), outline=0, width=2)
        draw.line((172, 112, 172, 152), fill=0, width=1)
        draw.line((152, 132, 192, 132), fill=0, width=1)
    elif kind == "hvac":
        draw.rectangle((120, 60, 200, 84), outline=0, width=2)
    elif kind == "drain":
        draw.ellipse((168, 128, 188, 148), outline=0, width=2)
    image.save(path)


def _page(tmp_path: Path, source: Path, annotations: list[dict], scale: dict | None = None) -> dict:
    prepared = preprocess_page(source, tmp_path / "prep", _config(tmp_path))
    page = {
        "images": prepared["images"],
        "transform": prepared["transform"],
        "annotations": annotations,
        "scale": scale or {"usable_for_engineering_mm": False, "pixel_to_mm": None},
        "output": str(tmp_path / "prep" / "page.json"),
    }
    page["geometry"] = recognize_page(page, _config(tmp_path))
    return page


def test_labeled_bed_keeps_contour_and_pixel_size(tmp_path):
    source = tmp_path / "bed.png"
    _room_with_symbol(source, "bed")
    page = _page(tmp_path, source, [{"text": "床", "bbox": [110, 110, 140, 130]}])
    result = recognize_objects(page, _config(tmp_path))
    beds = [item for item in result["objects"] if item["object_type"] == "bed"]
    assert beds
    bed = beds[0]
    assert bed["geometry_type"] in {"polygon", "circle"}
    assert bed["width"] is None
    assert bed["width_px"] > 0
    assert bed["height"] is None
    assert bed["dimension_source"] == "unknown"
    assert bed["units"] == "px"
    assert Path(result["overlay"]).is_file()
    assert Path(result["raw_path"]).is_file()


def test_unlabeled_symbol_stays_unknown(tmp_path):
    source = tmp_path / "plain.png"
    _room_with_symbol(source, "bed")
    page = _page(tmp_path, source, [])
    result = recognize_objects(page, _config(tmp_path))
    symbols = [item for item in result["objects"] if item.get("width_px", 0) > 20]
    assert symbols
    assert all(item["object_type"] == "unknown_object" for item in symbols)


def test_room_association_uses_polygon_not_nearest_name(tmp_path):
    source = tmp_path / "bed.png"
    _room_with_symbol(source, "bed")
    page = _page(tmp_path, source, [{"text": "床", "bbox": [110, 110, 140, 130]}])
    result = recognize_objects(page, _config(tmp_path))
    bed = next(item for item in result["objects"] if item["object_type"] == "bed")
    assert page["geometry"]["rooms"]
    assert bed["room_association"] == "inside"
    assert bed["room_id"] == page["geometry"]["rooms"][0]["id"]
    unresolved = associate_rooms([{"center": [10, 10], "bbox": [8, 8, 12, 12]}], [])
    assert unresolved[0]["room_id"] is None
    assert unresolved[0]["room_association"] == "unresolved"


def test_kitchen_toilet_light_and_drain_labels(tmp_path):
    cases = [
        ("kitchen", "橱柜", "kitchen_cabinet", [120, 78, 160, 96]),
        ("toilet", "马桶", "toilet", [150, 100, 190, 120]),
        ("light", "灯具", "light_fixture", [150, 124, 190, 142]),
        ("drain", "地漏", "floor_drain", [160, 128, 196, 148]),
        ("hvac", "空调", "indoor_unit", [130, 62, 180, 82]),
        ("desk", "书桌", "desk", [120, 110, 160, 130]),
        ("sofa", "沙发", "sofa", [120, 180, 170, 200]),
    ]
    for kind, label, expected, box in cases:
        source = tmp_path / f"{kind}.png"
        _room_with_symbol(source, kind)
        page = _page(tmp_path / kind, source, [{"text": label, "bbox": box}])
        result = recognize_objects(page, _config(tmp_path))
        assert any(item["object_type"] == expected for item in result["objects"]), kind


def test_legend_is_recorded_when_present(tmp_path):
    source = tmp_path / "legend.png"
    _room_with_symbol(source, "light")
    page = _page(
        tmp_path,
        source,
        [
            {"text": "图例", "bbox": [10, 250, 40, 268]},
            {"text": "灯具", "bbox": [48, 250, 80, 268]},
            {"text": "灯具", "bbox": [150, 150, 180, 168]},
        ],
    )
    result = recognize_objects(page, _config(tmp_path))
    assert result["legends"]
    light = next(item for item in result["objects"] if item["object_type"] == "light_fixture")
    assert any(entry.get("kind") == "legend" for entry in light["provenance"]["evidence"])


def test_calibrated_size_does_not_invent_height(tmp_path):
    source = tmp_path / "bed.png"
    _room_with_symbol(source, "bed")
    page = _page(tmp_path, source, [{"text": "床", "bbox": [110, 110, 140, 130]}], {"usable_for_engineering_mm": True, "pixel_to_mm": 10})
    result = recognize_objects(page, _config(tmp_path))
    bed = next(item for item in result["objects"] if item["object_type"] == "bed")
    assert bed["width"] is not None
    assert bed["dimension_source"] == "calibrated_raster"
    assert bed["height"] is None
    assert bed["modeling_status"] == "review_required"


def test_cad_insert_uses_block_geometry_not_only_insert_point():
    import ezdxf

    doc = ezdxf.new()
    block = doc.blocks.new("BED")
    block.add_lwpolyline([(0, 0), (2000, 0), (2000, 1500), (0, 1500)], close=True)
    doc.modelspace().add_blockref("BED", (1000, 2000))
    objects = cad_objects_from_graph(collect_cad_entities(doc))
    bed = next(item for item in objects if item["object_name"] == "BED")
    assert bed["geometry_type"] != "insert_point_only"
    assert bed["width"] and bed["width"] > 1000
    assert bed["depth"] and bed["depth"] > 1000
    assert bed["dimension_source"] == "cad_geometry"
    assert bed["height"] is None
    assert bed["room_id"] is None


def test_fusion_keeps_cad_and_records_conflict():
    cad = [{"object_id": "cad_obj_001", "center": [100, 100], "object_type": "bed", "width": 2000, "source": "cad_vector"}]
    raster = [{"object_id": "obj_001", "center": [108, 104], "object_type": "sofa", "width": 900, "source": "raster_vision"}]
    fused = fuse_objects(cad, raster)
    assert fused["objects"][0]["object_id"] == "cad_obj_001"
    assert fused["conflicts"]
    assert fused["conflicts"][0]["type_conflict"] is True
    assert fused["objects"][0]["alternate_sources"]


def test_manual_correction_keeps_raw_objects(tmp_path):
    source = tmp_path / "bed.png"
    _room_with_symbol(source, "bed")
    page = _page(tmp_path, source, [{"text": "床", "bbox": [110, 110, 140, 130]}])
    result = recognize_objects(page, _config(tmp_path))
    raw = json.loads(Path(result["raw_path"]).read_text(encoding="utf-8"))
    edited = apply_object_corrections(result, [{"op": "set_object", "match": {"object_id": result["objects"][0]["object_id"]}, "values": {"object_type": "wardrobe"}, "by": "tester", "reason": "核对", "at": "2026-12-14"}])
    assert edited["objects"][0]["object_type"] == "wardrobe"
    assert raw["objects"][0]["object_type"] != "wardrobe" or raw["objects"][0]["manually_verified"] is False
    assert edited["manual_changes"][0]["by"] == "tester"


def test_low_resolution_objects_stay_in_pixels(tmp_path):
    source = tmp_path / "small.png"
    _room_with_symbol(source, "desk")
    small = tmp_path / "desk_small.png"
    with Image.open(source) as image:
        image.resize((180, 140)).save(small)
    page = _page(tmp_path, small, [{"text": "书桌", "bbox": [50, 70, 80, 86]}])
    result = recognize_objects(page, _config(tmp_path))
    assert result["units"] == "px"
    assert all(item.get("width") is None for item in result["objects"])


def test_pipeline_resume_keeps_objects(tmp_path):
    source = tmp_path / "bed.png"
    _room_with_symbol(source, "bed")
    first = process_rasters([source], _config(tmp_path))
    assert first["pages"][0]["objects"]["ok"] is True
    second = process_rasters([source], _config(tmp_path))
    assert second["pages"][0]["resumed"] is True
    assert second["pages"][0]["objects"]["objects"] is not None


def test_real_object_accuracy_is_unmeasured():
    assert {"precision": None, "recall": None, "status": "尚未测量"}["precision"] is None
