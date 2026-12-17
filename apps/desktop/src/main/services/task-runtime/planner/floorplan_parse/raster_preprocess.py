"""Non-destructive page preprocessing with a reversible coordinate record."""

from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter, ImageOps

from .raster_geom import append_step, identity_transform


def _save(image: Image.Image, path: Path) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path)
    return str(path)


def _rotate_expand(image: Image.Image, angle: float) -> tuple[Image.Image, dict]:
    src_w, src_h = image.size
    rotated = image.rotate(angle, expand=True, fillcolor=255 if image.mode == "L" else (255, 255, 255))
    return rotated, {
        "kind": "rotate_expand",
        "angle_deg": angle,
        "src_width": src_w,
        "src_height": src_h,
        "dst_width": rotated.size[0],
        "dst_height": rotated.size[1],
    }


def _osd_angle(image: Image.Image) -> tuple[float, str | None]:
    try:
        import pytesseract

        osd = pytesseract.image_to_osd(image)
    except Exception as error:
        return 0.0, f"方向检测未执行：{error}"
    rotate = 0
    for line in osd.splitlines():
        if line.lower().startswith("rotate:"):
            try:
                rotate = int(line.split(":", 1)[1].strip())
            except ValueError:
                rotate = 0
    return float(rotate), None


def estimate_skew_deg(gray: Image.Image, max_deg: float, step: float) -> float:
    array = np.asarray(gray, dtype=np.float32)
    ink = array < 200
    if int(ink.sum()) < 20:
        return 0.0
    best_angle = 0.0
    best_score = -1.0
    angle = -max_deg
    while angle <= max_deg + 1e-6:
        rotated = gray.rotate(angle, expand=False, fillcolor=255)
        rows = (np.asarray(rotated) < 200).sum(axis=1).astype(np.float32)
        score = float(rows.var())
        if score > best_score:
            best_score = score
            best_angle = angle
        angle += step
    return round(best_angle, 2)


def adaptive_threshold(gray: np.ndarray, block: int, c_value: int) -> np.ndarray:
    block = block if block % 2 == 1 else block + 1
    pad = block // 2
    padded = np.pad(gray.astype(np.float32), pad, mode="edge")
    integral = np.pad(padded, ((1, 0), (1, 0)), mode="constant").cumsum(0).cumsum(1)
    height, width = gray.shape
    total = (
        integral[block : block + height, block : block + width]
        - integral[0:height, block : block + width]
        - integral[block : block + height, 0:width]
        + integral[0:height, 0:width]
    )
    mean = total / float(block * block)
    binary = np.where(gray.astype(np.float32) < mean - c_value, 0, 255).astype(np.uint8)
    return binary


def _line_enhance(binary: np.ndarray) -> np.ndarray:
    # Keep dark strokes; fill only single-pixel gaps so thin wall lines stay.
    dark = binary == 0
    up = np.zeros_like(dark)
    down = np.zeros_like(dark)
    left = np.zeros_like(dark)
    right = np.zeros_like(dark)
    up[1:] = dark[:-1]
    down[:-1] = dark[1:]
    left[:, 1:] = dark[:, :-1]
    right[:, :-1] = dark[:, 1:]
    filled = dark | (up & down) | (left & right)
    return np.where(filled, 0, 255).astype(np.uint8)


def _edge_map(gray: np.ndarray) -> np.ndarray:
    gx = np.zeros_like(gray, dtype=np.int16)
    gy = np.zeros_like(gray, dtype=np.int16)
    gx[:, 1:] = np.abs(gray[:, 1:].astype(np.int16) - gray[:, :-1].astype(np.int16))
    gy[1:, :] = np.abs(gray[1:, :].astype(np.int16) - gray[:-1, :].astype(np.int16))
    mag = np.clip(gx + gy, 0, 255).astype(np.uint8)
    return mag


def preprocess_page(source: Path, output_dir: Path, config: dict) -> dict:
    output_dir.mkdir(parents=True, exist_ok=True)
    log = []
    transform = identity_transform()
    try:
        with Image.open(source) as opened:
            original = opened.copy()
            exif_orientation = 1
            try:
                exif_orientation = int(opened.getexif().get(274) or 1)
            except Exception:
                exif_orientation = 1
            oriented = ImageOps.exif_transpose(opened).convert("RGB")
    except Exception as error:
        return {"ok": False, "error": f"无法读取图像：{error}", "log": log, "images": {}}

    src_w, src_h = original.size
    if exif_orientation not in (0, 1):
        transform = append_step(
            transform,
            {"kind": "exif", "orientation": exif_orientation, "src_width": src_w, "src_height": src_h},
        )
        log.append({"step": "exif_orientation", "orientation": exif_orientation})
    transform["page_width"], transform["page_height"] = oriented.size
    images = {"original": _save(oriented, output_dir / "original.png")}

    osd_angle, osd_error = _osd_angle(oriented)
    working = oriented
    if osd_angle:
        working, step = _rotate_expand(working, osd_angle)
        transform = append_step(transform, step)
        log.append({"step": "orientation", "angle_deg": osd_angle})
    elif osd_error:
        log.append({"step": "orientation", "status": "not_run", "reason": osd_error})

    gray = ImageOps.grayscale(working)
    images["gray"] = _save(gray, output_dir / "gray.png")
    log.append({"step": "grayscale"})

    median = int(config.get("denoise_median") or 0)
    if config.get("strategy") == "hand_drawn":
        median = min(median, 3)
    if median >= 3:
        gray = gray.filter(ImageFilter.MedianFilter(size=median if median % 2 else median + 1))
        log.append({"step": "denoise", "median": median})
    gray = ImageOps.autocontrast(gray, cutoff=int(config.get("contrast_cutoff") or 0))
    images["contrast"] = _save(gray, output_dir / "contrast.png")
    log.append({"step": "contrast"})

    skew = estimate_skew_deg(gray, float(config.get("deskew_max_deg") or 0), float(config.get("deskew_step_deg") or 0.5))
    if abs(skew) >= 0.4:
        gray, step = _rotate_expand(gray, skew)
        transform = append_step(transform, step)
        log.append({"step": "deskew", "angle_deg": skew})
    else:
        log.append({"step": "deskew", "angle_deg": 0.0})
    images["deskewed"] = _save(gray, output_dir / "deskewed.png")

    gray_array = np.asarray(gray)
    binary = adaptive_threshold(gray_array, int(config.get("adaptive_block") or 31), int(config.get("adaptive_c") or 8))
    if config.get("line_enhance"):
        binary = _line_enhance(binary)
        log.append({"step": "line_enhance"})
    images["binary"] = _save(Image.fromarray(binary), output_dir / "binary.png")
    log.append({"step": "adaptive_threshold"})
    if config.get("edge_enhance"):
        images["edges"] = _save(Image.fromarray(_edge_map(np.asarray(gray))), output_dir / "edges.png")
        log.append({"step": "edge_enhance"})

    ink = binary == 0
    text_mask = np.where(ink, 255, 0).astype(np.uint8)
    images["line_mask"] = images["binary"]
    images["ink_mask"] = _save(Image.fromarray(text_mask), output_dir / "ink_mask.png")
    return {
        "ok": True,
        "images": images,
        "log": log,
        "transform": transform,
        "width": gray.size[0],
        "height": gray.size[1],
        "page_width": transform["page_width"],
        "page_height": transform["page_height"],
        "ink_ratio": round(float(ink.mean()), 4),
        "strategy": config.get("strategy"),
    }
