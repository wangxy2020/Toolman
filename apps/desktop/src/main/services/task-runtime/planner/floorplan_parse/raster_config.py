"""Conservative raster pipeline settings. CUDA is never required."""

from __future__ import annotations

import json
import os
from pathlib import Path

DEFAULTS = {
    "strategy": "scan",
    "tile_size": 2048,
    "tile_overlap": 128,
    "deskew_max_deg": 8.0,
    "deskew_step_deg": 0.5,
    "denoise_median": 3,
    "contrast_cutoff": 1,
    "adaptive_block": 31,
    "adaptive_c": 8,
    "line_enhance": True,
    "edge_enhance": True,
    "workers": 1,
    "render_dpi": 120,
    "ocr_lang": "chi_sim+eng",
    "cache_dir": ".toolman/su/raster_cache",
    "scale_path": ".toolman/su/raster_scale.json",
    "wall_min_length_px": 40,
    "wall_thickness_min_px": 4,
    "wall_thickness_max_px": 28,
    "wall_merge_gap_px": 3,
    "wall_snap_px": 8,
    "opening_min_gap_px": 8,
    "object_min_pixels": 24,
    "object_max_pixels": 8000,
}


def load_raster_config(path: Path | None = None) -> dict:
    config = dict(DEFAULTS)
    candidates = []
    env_path = os.environ.get("TOOLMAN_RASTER_CONFIG", "").strip()
    if env_path:
        candidates.append(Path(env_path))
    if path is not None:
        candidates.append(path)
    candidates.append(Path(".toolman/su/raster_preprocess.json"))
    for candidate in candidates:
        if not candidate.is_file():
            continue
        try:
            loaded = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(loaded, dict):
            config.update({key: loaded[key] for key in loaded if key in DEFAULTS or key == "strategy"})
            config["config_path"] = str(candidate)
            break
    config["workers"] = max(1, int(config.get("workers") or 1))
    config["tile_size"] = max(256, int(config.get("tile_size") or 2048))
    config["tile_overlap"] = max(0, int(config.get("tile_overlap") or 0))
    return config
