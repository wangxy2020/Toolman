"""Phase 2A raster infrastructure tests."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from floorplan_parse.raster_dimension import calibrate_page
from floorplan_parse.raster_ocr import available_ocr_langs, chinese_ocr_status
from floorplan_parse.quality_gate import assess_modeling_status
from floorplan_parse.raster_geom import map_processed_to_page
from floorplan_parse.raster_pipeline import process_rasters
from floorplan_parse.raster_preprocess import preprocess_page
from floorplan_parse.raster_tiles import map_tile_point, tile_page
from floorplan_parse.helpers_11 import write_interpretation_preserving_lock


def _config(tmp_path: Path) -> dict:
    return {
        "strategy": "scan",
        "tile_size": 128,
        "tile_overlap": 32,
        "deskew_max_deg": 8.0,
        "deskew_step_deg": 1.0,
        "denoise_median": 3,
        "contrast_cutoff": 1,
        "adaptive_block": 15,
        "adaptive_c": 8,
        "line_enhance": True,
        "edge_enhance": True,
        "workers": 1,
        "render_dpi": 120,
        "ocr_lang": "eng",
        "cache_dir": str(tmp_path / "raster_cache"),
        "scale_path": str(tmp_path / "raster_scale.json"),
    }


def test_rotation_uses_exif_and_keeps_original(tmp_path):
    source = tmp_path / "rot.jpg"
    image = Image.new("RGB", (40, 20), "white")
    ImageDraw.Draw(image).rectangle((2, 2, 8, 8), fill="black")
    exif = image.getexif()
    exif[274] = 6
    image.save(source, exif=exif)
    before = source.read_bytes()
    result = preprocess_page(source, tmp_path / "prep", _config(tmp_path))
    assert result["ok"] is True
    assert source.read_bytes() == before
    with Image.open(result["images"]["original"]) as oriented:
        assert oriented.size == (20, 40)
    assert Path(result["images"]["binary"]).is_file()
    assert Path(result["images"]["gray"]).is_file()


def test_deskew_keeps_drawing_body(tmp_path):
    source = tmp_path / "skew.png"
    image = Image.new("L", (180, 80), 255)
    ImageDraw.Draw(image).rectangle((20, 30, 160, 42), fill=0)
    image.rotate(5, expand=True, fillcolor=255).save(source)
    result = preprocess_page(source, tmp_path / "prep", _config(tmp_path))
    assert result["ok"] is True
    deskew = next(step for step in result["log"] if step["step"] == "deskew")
    assert abs(deskew["angle_deg"]) >= 1
    with Image.open(result["images"]["deskewed"]) as deskewed:
        dark = sum(1 for pixel in deskewed.get_flattened_data() if pixel < 80)
    assert dark > 50


def test_tiles_map_back_to_page(tmp_path):
    source = tmp_path / "page.png"
    Image.new("L", (300, 90), 255).save(source)
    tiles = tile_page(source, tmp_path / "tiles", 128, 32)
    assert len(tiles) > 1
    tile = tiles[1]
    x, y = map_tile_point(4, 6, tile)
    assert x == tile["x0"] + 4
    assert y == tile["y0"] + 6
    assert tile["x1"] <= tile["page_width"]


def test_ocr_keeps_page_coordinates(tmp_path):
    if not shutil.which("tesseract"):
        pytest.skip("not_run: 本机没有 tesseract")
    source = tmp_path / "label.png"
    image = Image.new("RGB", (400, 120), "white")
    font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 48)
    ImageDraw.Draw(image).text((40, 30), "3600", fill="black", font=font)
    image.save(source)
    config = _config(tmp_path)
    config["tile_size"] = 512
    result = process_rasters([source], config)
    texts = [item["text"] for item in result["annotations"]]
    assert any("3600" in text for text in texts)
    item = next(entry for entry in result["annotations"] if "3600" in entry["text"])
    assert item["bbox"][2] > item["bbox"][0]
    assert item["coordinate_system"] == "page_pixels"
    assert item["page_index"] == 1
    assert item["confidence_source"] in {"tesseract", "missing"}


def test_scale_uses_multiple_constraints_and_reports_conflict():
    agreed = calibrate_page(
        1,
        [],
        {"reference_dimensions": [
            {"page": 1, "pixel_span": 100, "length_mm": 1000, "confidence": 0.8},
            {"page": 1, "pixel_span": 200, "length_mm": 2000, "confidence": 0.8},
        ]},
        120,
    )
    assert agreed["calibration_status"] == "calibrated"
    assert agreed["pixel_to_mm"] == 10
    conflict = calibrate_page(
        1,
        [],
        {"reference_dimensions": [
            {"page": 1, "pixel_span": 100, "length_mm": 1000, "confidence": 0.8},
            {"page": 1, "pixel_span": 100, "length_mm": 1800, "confidence": 0.8},
        ]},
        120,
    )
    assert conflict["calibration_status"] == "conflict"
    assert conflict["pixel_to_mm"] is None
    assert conflict["dimension_conflicts"]
    missing = calibrate_page(1, [{"text": "3600", "bbox": [0, 0, 10, 10], "page_index": 1}], {}, 120)
    assert missing["calibration_status"] == "uncalibrated"
    assert missing["pixel_to_mm"] is None
    assert missing["usable_for_engineering_mm"] is False
    assert missing["coordinate_transform"]["units"] == "px"


def test_multipage_pdf_resume_and_page_failure(tmp_path, monkeypatch):
    if not shutil.which("pdftoppm") or not shutil.which("pdfinfo"):
        pytest.skip("not_run: 本机没有 pdfinfo 或 pdftoppm")
    source = tmp_path / "two.pdf"
    subprocess.check_call(
        ["python3", "-c", "from PIL import Image; a=Image.new('RGB',(80,60),'white'); b=Image.new('RGB',(90,70),'white'); a.save(r'''%s''', save_all=True, append_images=[b])" % source]
    )
    config = _config(tmp_path)
    first = process_rasters([source], config)
    assert [page["page"] for page in first["pages"]] == [1, 2]
    assert all(page["parse_status"] == "ok" for page in first["pages"])
    second = process_rasters([source], config)
    assert all(page.get("resumed") for page in second["pages"])

    import floorplan_parse.raster_pipeline as pipeline

    original = pipeline.render_pdf_page

    def fail_first(path, page, preview_dir):
        if page == 1:
            return None, "第 1 页渲染失败"
        return original(path, page, preview_dir)

    monkeypatch.setattr(pipeline, "render_pdf_page", fail_first)
    failed = process_rasters([source], {**config, "cache_dir": str(tmp_path / "other_cache")})
    assert failed["pages"][0]["parse_status"] == "failed"
    assert failed["pages"][1]["parse_status"] == "ok"


def test_missing_chinese_ocr_is_not_run():
    status = chinese_ocr_status(available_ocr_langs())
    if "chi_sim" in available_ocr_langs():
        assert status["status"] == "available"
    else:
        assert status["status"] == "not_run"
        assert "chi_sim" in status["reason"]


def test_uncalibrated_raster_cannot_model():
    gate = assess_modeling_status(
        {
            "source": {"source_type": "raster"},
            "scale_calibration": {"usable_for_engineering_mm": False, "pixel_to_mm": None},
            "walls": [{"wall_id": f"w{i}"} for i in range(4)],
            "openings": [],
            "rooms": [{"name": "客厅", "polygon": [[0, 0], [1, 0], [1, 1]]}],
            "quality_issues": [],
        }
    )
    assert gate["modeling_allowed"] is False
    assert gate["quality_metrics"]["scale_unconfirmed"] is True


def test_lock_and_legacy_fields(tmp_path):
    locked = tmp_path / "source_interpretation.json"
    locked.write_text(json.dumps({"locked": True, "walls": [{"wall_id": "manual", "path": [[0, 0], [1000, 0]], "thickness": 200}]}), encoding="utf-8")
    written = write_interpretation_preserving_lock(locked, {"walls": [], "strategy": "raster_inventory_only"})
    assert written.name == "source_interpretation.reparse.json"
    kept = json.loads(locked.read_text(encoding="utf-8"))
    assert kept["walls"][0]["wall_id"] == "manual"
    legacy = {"walls": kept["walls"], "scale": {"width": 6000, "depth": 4000}}
    assert legacy["walls"][0]["path"][1][0] == 1000
    assert map_processed_to_page(3, 4, {"steps": []}) == (3.0, 4.0)
