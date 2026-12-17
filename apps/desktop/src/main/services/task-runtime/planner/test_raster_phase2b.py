"""Phase 2B geometry tests on generated drawings. Real-drawing accuracy stays unmeasured."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from floorplan_parse.raster_geometry import apply_manual_geometry, fuse_with_cad, recognize_page
from floorplan_parse.raster_geometry_fusion import fuse_geometry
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
        "wall_merge_gap_px": 3,
        "wall_snap_px": 10,
        "opening_min_gap_px": 8,
    }


def _draw_rect_room(path: Path, door: bool = False, furniture: bool = False, noise: bool = False) -> None:
    image = Image.new("L", (360, 280), 255)
    draw = ImageDraw.Draw(image)
    draw.rectangle((40, 40, 320, 48), fill=0)
    draw.rectangle((40, 232, 320, 240), fill=0)
    draw.rectangle((40, 40, 48, 240), fill=0)
    draw.rectangle((312, 40, 320, 240), fill=0)
    if door:
        draw.rectangle((160, 232, 200, 240), fill=255)
    if furniture:
        draw.rectangle((90, 90, 150, 130), outline=0, width=2)
        draw.line((40, 20, 320, 20), fill=0, width=1)
        draw.text((70, 120), "3600", fill=0)
    if noise:
        image = image.filter(ImageFilter.GaussianBlur(0.6))
    image.save(path)


def _recognize(tmp_path: Path, source: Path, scale: dict | None = None) -> dict:
    prepared = preprocess_page(source, tmp_path / "prep", _config(tmp_path))
    assert prepared["ok"] is True
    page = {
        "images": prepared["images"],
        "transform": prepared["transform"],
        "annotations": [],
        "scale": scale or {"usable_for_engineering_mm": False, "pixel_to_mm": None},
        "output": str(tmp_path / "prep" / "page.json"),
    }
    return recognize_page(page, _config(tmp_path))


def test_rectangle_room_has_walls_and_closed_polygon(tmp_path):
    source = tmp_path / "rect.png"
    _draw_rect_room(source)
    geometry = _recognize(tmp_path, source)
    assert geometry["ok"] is True
    assert len(geometry["walls"]) >= 4
    assert geometry["units"] == "px"
    assert all(wall.get("thickness") is None for wall in geometry["walls"])
    assert all(wall.get("length") is None for wall in geometry["walls"])
    assert geometry["rooms"]
    room = geometry["rooms"][0]
    assert room["closure_status"] == "closed"
    assert len(room["polygon_px"]) >= 3
    assert room["area_unit"] == "px2"
    assert room.get("area") is None
    assert Path(geometry["overlay"]).is_file()
    assert Path(geometry["raw_path"]).is_file()


def test_door_gap_is_an_opening_and_rooms_stay_separate(tmp_path):
    source = tmp_path / "two.png"
    image = Image.new("L", (420, 280), 255)
    draw = ImageDraw.Draw(image)
    draw.rectangle((30, 30, 390, 38), fill=0)
    draw.rectangle((30, 242, 390, 250), fill=0)
    draw.rectangle((30, 30, 38, 250), fill=0)
    draw.rectangle((382, 30, 390, 250), fill=0)
    draw.rectangle((206, 30, 214, 120), fill=0)
    draw.rectangle((206, 160, 214, 250), fill=0)
    image.save(source)
    geometry = _recognize(tmp_path, source)
    assert len(geometry["rooms"]) >= 2
    assert geometry["openings"]
    opening = geometry["openings"][0]
    assert opening["host_status"] == "hosted"
    assert opening["width_px"] >= 8
    assert opening["width"] is None
    relations = geometry["topology"]["room_adjacency"]
    assert relations
    assert all(item["same_room"] is False for item in relations)


def test_oblique_wall_is_marked_for_confirmation(tmp_path):
    source = tmp_path / "oblique.png"
    image = Image.new("L", (320, 240), 255)
    draw = ImageDraw.Draw(image)
    draw.line((40, 180, 260, 60), fill=0, width=8)
    image.save(source)
    geometry = _recognize(tmp_path, source)
    oblique = [wall for wall in geometry["walls"] if (wall.get("provenance") or {}).get("axis") == "oblique"]
    assert oblique
    assert all(wall["needs_confirmation"] for wall in oblique)
    assert all(wall["wall_type"] == "unknown_wall" for wall in geometry["walls"])


def test_arc_is_not_treated_as_confirmed_wall(tmp_path):
    source = tmp_path / "arc.png"
    image = Image.new("L", (280, 280), 255)
    draw = ImageDraw.Draw(image)
    draw.arc((60, 60, 220, 220), 200, 340, fill=0, width=6)
    image.save(source)
    geometry = _recognize(tmp_path, source)
    arcs = [wall for wall in geometry["walls"] if (wall.get("provenance") or {}).get("axis") == "arc"]
    if arcs:
        assert all(wall["needs_confirmation"] and wall["wall_type"] == "unknown_wall" for wall in arcs)
    else:
        assert geometry["validation"]["modeling_allowed"] is False


def test_furniture_and_dimension_line_do_not_replace_room_walls(tmp_path):
    source = tmp_path / "furniture.png"
    _draw_rect_room(source, furniture=True)
    geometry = _recognize(tmp_path, source)
    assert len(geometry["walls"]) >= 4
    assert geometry["rooms"]


def test_low_resolution_and_noise_keep_pixel_units(tmp_path):
    source = tmp_path / "noise.png"
    _draw_rect_room(source, noise=True)
    small = tmp_path / "small.png"
    with Image.open(source) as image:
        image.resize((180, 140)).save(small)
    geometry = _recognize(tmp_path, small)
    assert geometry["units"] == "px"
    assert geometry["validation"]["scale"]["usable_for_engineering_mm"] is False
    assert geometry["validation"]["modeling_allowed"] is False


def test_calibrated_scale_writes_mm_without_inventing_when_missing(tmp_path):
    source = tmp_path / "rect.png"
    _draw_rect_room(source)
    uncalibrated = _recognize(tmp_path, source)
    assert uncalibrated["rooms"][0]["area_unit"] == "px2"
    calibrated = _recognize(
        tmp_path,
        source,
        {"usable_for_engineering_mm": True, "pixel_to_mm": 10.0, "calibration_status": "calibrated"},
    )
    assert calibrated["units"] == "mm"
    assert calibrated["walls"][0]["thickness"] is not None
    assert calibrated["rooms"][0]["area_unit"] == "m2"


def test_cad_fusion_keeps_vector_walls():
    cad = {"walls": [{"wall_id": "cad_1", "path": [[0, 0, 0], [1000, 0, 0]], "thickness": 200, "source": "cad_vector"}]}
    raster = {"walls": [{"wall_id": "wall_001", "path": [[10, 4, 0], [980, 4, 0]], "path_px": [[10, 4, 0], [980, 4, 0]]}]}
    fused = fuse_geometry(cad, raster)
    assert fused["cad_retained"] is True
    assert fused["walls"][0]["wall_id"] == "cad_1"
    assert fused["source"] == "cad_vector"
    empty = fuse_with_cad(None, raster)
    assert empty["cad_retained"] is False


def test_manual_edit_does_not_overwrite_raw_record(tmp_path):
    source = tmp_path / "rect.png"
    _draw_rect_room(source)
    geometry = _recognize(tmp_path, source)
    raw = json.loads(Path(geometry["raw_path"]).read_text(encoding="utf-8"))
    edited = apply_manual_geometry(geometry, [{"op": "remove_wall", "match": {"wall_id": geometry["walls"][0]["wall_id"]}}])
    assert len(edited["walls"]) == len(geometry["walls"]) - 1
    assert len(raw["walls"]) == len(geometry["walls"])
    assert edited["manual_changes"]


def test_pipeline_records_geometry_and_resume_keeps_it(tmp_path):
    source = tmp_path / "rect.png"
    _draw_rect_room(source)
    first = process_rasters([source], _config(tmp_path))
    assert first["pages"][0]["geometry"]["ok"] is True
    assert first["pages"][0]["quality"]["geometry_recognition"] is True
    second = process_rasters([source], _config(tmp_path))
    assert second["pages"][0]["resumed"] is True
    assert second["pages"][0]["geometry"]["walls"]


def test_real_drawing_accuracy_is_unmeasured():
    metrics = {
        "wall_f1": None,
        "opening_recall": None,
        "room_iou": None,
        "status": "尚未测量",
    }
    assert metrics["wall_f1"] is None
    assert metrics["status"] == "尚未测量"
