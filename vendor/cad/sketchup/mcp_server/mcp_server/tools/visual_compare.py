"""Lightweight screenshot vs floorplan drawing comparison (P2).

No heavy CV models — edge density / aspect / coarse grid overlap via NumPy.
Supports grayscale ndarray inputs; PNG files via a minimal stdlib decoder when
Pillow is unavailable.
"""

from __future__ import annotations

import struct
import zlib
from pathlib import Path
from typing import Any

import numpy as np

_GRID = 16


def _load_png_gray(path: Path) -> np.ndarray:
    """Load PNG as float32 grayscale [0,1]. Prefers Pillow; falls back to IHDR/IDAT."""
    try:
        from PIL import Image  # type: ignore

        image = Image.open(path).convert("L")
        arr = np.asarray(image, dtype=np.float32) / 255.0
        return arr
    except Exception:
        pass

    data = path.read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"Unsupported image (need PNG): {path}")
    offset = 8
    width = height = None
    idat = bytearray()
    color_type = 0
    bit_depth = 8
    while offset + 8 <= len(data):
        length = struct.unpack(">I", data[offset : offset + 4])[0]
        chunk = data[offset + 4 : offset + 8]
        payload = data[offset + 8 : offset + 8 + length]
        offset += 12 + length
        if chunk == b"IHDR":
            width, height, bit_depth, color_type, *_ = struct.unpack(">IIBBBBB", payload)
        elif chunk == b"IDAT":
            idat.extend(payload)
        elif chunk == b"IEND":
            break
    if width is None or height is None or not idat:
        raise ValueError(f"Invalid PNG: {path}")
    raw = zlib.decompress(bytes(idat))
    channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(color_type, 1)
    stride = width * channels + 1
    rows = []
    for y in range(height):
        start = y * stride
        row = raw[start + 1 : start + stride]
        rows.append(np.frombuffer(row, dtype=np.uint8))
    arr = np.vstack(rows).astype(np.float32)
    if channels >= 3:
        arr = arr.reshape(height, width, channels)
        # ITU-R BT.601 luma from RGB(A)
        arr = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]
    elif channels == 2:
        arr = arr.reshape(height, width, 2)[:, :, 0]
    else:
        arr = arr.reshape(height, width)
    return arr / 255.0


def load_image_gray(path: str | Path) -> np.ndarray:
    path = Path(path).expanduser().resolve()
    if not path.is_file():
        raise FileNotFoundError(str(path))
    suffix = path.suffix.lower()
    if suffix == ".png":
        return _load_png_gray(path)
    if suffix in {".npy", ".npz"}:
        arr = np.load(path)
        arr = np.asarray(arr, dtype=np.float32)
        if arr.ndim == 3:
            arr = arr.mean(axis=2)
        if arr.max() > 1.5:
            arr = arr / 255.0
        return arr
    raise ValueError(f"Unsupported image type: {suffix} (use .png or .npy)")


def _resize(arr: np.ndarray, height: int, width: int) -> np.ndarray:
    """Nearest-neighbor resize without SciPy."""
    ys = (np.linspace(0, arr.shape[0] - 1, height)).astype(np.int32)
    xs = (np.linspace(0, arr.shape[1] - 1, width)).astype(np.int32)
    return arr[ys][:, xs]


def _sobel_edge_mag(gray: np.ndarray) -> np.ndarray:
    """3×3 Sobel magnitude (reflect pad)."""
    padded = np.pad(gray, 1, mode="edge")
    gx = (
        -1 * padded[:-2, :-2]
        + 1 * padded[:-2, 2:]
        - 2 * padded[1:-1, :-2]
        + 2 * padded[1:-1, 2:]
        - 1 * padded[2:, :-2]
        + 1 * padded[2:, 2:]
    )
    gy = (
        -1 * padded[:-2, :-2]
        - 2 * padded[:-2, 1:-1]
        - 1 * padded[:-2, 2:]
        + 1 * padded[2:, :-2]
        + 2 * padded[2:, 1:-1]
        + 1 * padded[2:, 2:]
    )
    return np.sqrt(gx * gx + gy * gy)


def _edge_density(edge: np.ndarray, threshold: float = 0.15) -> float:
    if edge.size == 0:
        return 0.0
    return float(np.mean(edge > threshold))


def _grid_hist(edge: np.ndarray, grid: int = _GRID) -> np.ndarray:
    h, w = edge.shape
    ys = np.linspace(0, h, grid + 1).astype(int)
    xs = np.linspace(0, w, grid + 1).astype(int)
    hist = np.zeros((grid, grid), dtype=np.float32)
    for i in range(grid):
        for j in range(grid):
            tile = edge[ys[i] : ys[i + 1], xs[j] : xs[j + 1]]
            hist[i, j] = float(np.mean(tile)) if tile.size else 0.0
    norm = np.linalg.norm(hist)
    if norm < 1e-8:
        return hist
    return hist / norm


def compare_floorplan_images(
    drawing: np.ndarray | str | Path,
    screenshot: np.ndarray | str | Path,
    *,
    size: tuple[int, int] = (256, 256),
) -> dict[str, Any]:
    """Compare drawing vs scene screenshot; returns scores + pass/fail hints.

    Manual review still recommended; this is a light gate for gross mismatch.
    """
    draw = (
        load_image_gray(drawing)
        if not isinstance(drawing, np.ndarray)
        else np.asarray(drawing, dtype=np.float32)
    )
    shot = (
        load_image_gray(screenshot)
        if not isinstance(screenshot, np.ndarray)
        else np.asarray(screenshot, dtype=np.float32)
    )
    if draw.max() > 1.5:
        draw = draw / 255.0
    if shot.max() > 1.5:
        shot = shot / 255.0

    target_h, target_w = size
    draw_r = _resize(draw, target_h, target_w)
    shot_r = _resize(shot, target_h, target_w)
    draw_e = _sobel_edge_mag(draw_r)
    shot_e = _sobel_edge_mag(shot_r)

    aspect_draw = draw.shape[1] / max(draw.shape[0], 1)
    aspect_shot = shot.shape[1] / max(shot.shape[0], 1)
    aspect_ratio_error = abs(aspect_draw - aspect_shot) / max(aspect_draw, aspect_shot, 1e-6)

    dens_draw = _edge_density(draw_e)
    dens_shot = _edge_density(shot_e)
    density_ratio = dens_shot / dens_draw if dens_draw > 1e-6 else 0.0

    g_draw = _grid_hist(draw_e)
    g_shot = _grid_hist(shot_e)
    overlap = float(np.sum(g_draw * g_shot))  # cosine since normalized

    # Heuristic thresholds for gross mismatch (not survey-grade).
    blockers: list[dict[str, Any]] = []
    if aspect_ratio_error > 0.35:
        blockers.append(
            {
                "relation": "aspect_mismatch",
                "detail": f"Aspect ratio error {aspect_ratio_error:.2f} > 0.35",
            }
        )
    if dens_draw > 0.02 and (density_ratio < 0.25 or density_ratio > 4.0):
        blockers.append(
            {
                "relation": "edge_density_mismatch",
                "detail": (
                    f"Edge density ratio shot/draw={density_ratio:.2f} "
                    f"(draw={dens_draw:.3f}, shot={dens_shot:.3f})"
                ),
            }
        )
    if overlap < 0.35:
        blockers.append(
            {
                "relation": "grid_overlap_low",
                "detail": f"Edge grid cosine overlap {overlap:.2f} < 0.35",
            }
        )

    passed = len(blockers) == 0
    return {
        "status": "passed" if passed else "visual_compare_failed",
        "passed": passed,
        "level": "L5_light",
        "aspect_ratio_error": round(aspect_ratio_error, 4),
        "edge_density_drawing": round(dens_draw, 4),
        "edge_density_screenshot": round(dens_shot, 4),
        "edge_density_ratio": round(density_ratio, 4),
        "grid_overlap": round(overlap, 4),
        "blockers": blockers,
        "note": "Lightweight CV only; use human review for final acceptance.",
    }


def compare_floorplan_files(
    drawing_path: str | Path,
    screenshot_path: str | Path,
) -> dict[str, Any]:
    """File-path wrapper for MCP / desktop tooling."""
    report = compare_floorplan_images(drawing_path, screenshot_path)
    report["drawing_path"] = str(drawing_path)
    report["screenshot_path"] = str(screenshot_path)
    return report
