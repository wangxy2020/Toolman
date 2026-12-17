"""Project files the floorplan pipeline keeps, and where working files live."""

from __future__ import annotations

from pathlib import Path

QA_DIR = Path("scripts/su_phases")
WORK_DIR = Path(".toolman/su")

PARSE_REPORT = WORK_DIR / "floorplan_parse_report.md"
PARSE_JSON = WORK_DIR / "floorplan_parse.json"
INTERPRETATION = WORK_DIR / "source_interpretation.json"
CORRECTIONS = WORK_DIR / "interpretation_corrections.json"
VISION_GEOMETRY = WORK_DIR / "vision_geometry.json"
RASTER_CACHE = WORK_DIR / "raster_cache"
RASTER_SCALE = WORK_DIR / "raster_scale.json"
RASTER_PREPROCESS = WORK_DIR / "raster_preprocess.json"
CUBICASA = WORK_DIR / "cubicasa_multitask.json"
RASTER_FUSION = WORK_DIR / "raster_fusion.json"
BUILDING_MODEL = WORK_DIR / "building_model.json"
BUILDING_QUALITY = WORK_DIR / "building_model_quality.json"
VERIFICATION = WORK_DIR / "sketchup_verification.json"

WALL_OVERLAY = QA_DIR / "floorplan_wall_overlay.png"


def ensure_work_dir() -> Path:
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    return WORK_DIR


def existing_interpretation() -> Path:
    for candidate in (
        INTERPRETATION,
        QA_DIR / "source_interpretation.json",
        Path("source_interpretation.json"),
    ):
        if candidate.is_file():
            return candidate
    return INTERPRETATION
