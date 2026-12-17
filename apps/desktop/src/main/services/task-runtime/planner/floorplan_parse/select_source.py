"""Choose the drawing named by the current parse task."""

from __future__ import annotations

from collections import defaultdict
from pathlib import Path

from .helpers_01 import rel
from .helpers_08 import drawing_matches_request
from .runtime import REQUESTED_SOURCE, root

VECTOR_EXT = {".dwg", ".dxf"}
RASTER_EXT = {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp", ".pdf"}


def select_sources() -> tuple[list[Path], list[Path]]:
    vectors, rasters = [], []
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        if any(
            part.startswith(".") or part in {"node_modules", "__pycache__", "vendor", "raster_cache"}
            for part in path.relative_to(root).parts
        ):
            continue
        suffix = path.suffix.lower()
        if suffix in VECTOR_EXT:
            vectors.append(path)
        elif suffix in RASTER_EXT:
            rasters.append(path)
    vectors = sorted(vectors, key=lambda path: (0 if path.suffix.lower() == ".dxf" else 1, len(str(path)), str(path)))
    rasters = sorted(rasters, key=lambda path: (len(str(path)), str(path)))

    project_vectors = [
        path
        for path in vectors
        if not any(part.casefold() == "imports" for part in path.relative_to(root).parts)
    ]
    if project_vectors:
        vectors = project_vectors

    requested = str(REQUESTED_SOURCE or "").strip()
    requested_rasters = [path for path in rasters if requested and drawing_matches_request(path, requested)]
    requested_vectors = [path for path in vectors if requested and drawing_matches_request(path, requested)]
    if requested_rasters and not requested_vectors:
        rasters = requested_rasters
        vectors = []
    elif requested and not requested_vectors and not requested_rasters and vectors:
        choices = "\n".join(f"- {rel(path)}" for path in [*vectors, *rasters])
        raise SystemExit(
            "ERROR: 消息指定的图纸未在工作区找到："
            + requested
            + "。当前图纸：\n"
            + choices
        )
    elif requested_vectors:
        vectors = requested_vectors
    return vectors, rasters
