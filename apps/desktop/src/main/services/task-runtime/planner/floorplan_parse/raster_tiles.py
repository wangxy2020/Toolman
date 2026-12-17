"""Split a page into overlapping tiles and map tile pixels back to the page."""

from __future__ import annotations

from pathlib import Path

from PIL import Image


def tile_page(image_path: Path, output_dir: Path, tile_size: int, overlap: int) -> list[dict]:
    output_dir.mkdir(parents=True, exist_ok=True)
    with Image.open(image_path) as image:
        width, height = image.size
        if max(width, height) <= tile_size:
            return [
                {
                    "tile_id": "tile_000",
                    "path": str(image_path),
                    "x0": 0,
                    "y0": 0,
                    "x1": width,
                    "y1": height,
                    "overlap": 0,
                    "page_width": width,
                    "page_height": height,
                }
            ]
        step = max(1, tile_size - overlap)
        tiles = []
        index = 0
        y0 = 0
        while y0 < height:
            x0 = 0
            y1 = min(height, y0 + tile_size)
            while x0 < width:
                x1 = min(width, x0 + tile_size)
                tile = image.crop((x0, y0, x1, y1))
                path = output_dir / f"tile_{index:03d}.png"
                tile.save(path)
                tiles.append(
                    {
                        "tile_id": f"tile_{index:03d}",
                        "path": str(path),
                        "x0": x0,
                        "y0": y0,
                        "x1": x1,
                        "y1": y1,
                        "overlap": overlap,
                        "page_width": width,
                        "page_height": height,
                    }
                )
                index += 1
                if x1 >= width:
                    break
                x0 += step
            if y1 >= height:
                break
            y0 += step
    return tiles


def map_tile_bbox(bbox: list[float], tile: dict) -> list[float]:
    x0, y0, x1, y1 = bbox
    return [
        round(float(tile["x0"]) + x0, 2),
        round(float(tile["y0"]) + y0, 2),
        round(float(tile["x0"]) + x1, 2),
        round(float(tile["y0"]) + y1, 2),
    ]


def map_tile_point(x: float, y: float, tile: dict) -> tuple[float, float]:
    return float(tile["x0"]) + float(x), float(tile["y0"]) + float(y)
