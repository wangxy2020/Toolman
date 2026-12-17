"""Recover object contours. A bounding box stays marked as estimated."""

from __future__ import annotations

import math

import numpy as np


def bbox_of(points: list[list[float]]) -> list[float]:
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    return [min(xs), min(ys), max(xs), max(ys)]


def center_of(bbox: list[float]) -> list[float]:
    return [round((bbox[0] + bbox[2]) / 2.0, 2), round((bbox[1] + bbox[3]) / 2.0, 2)]


def rotation_of(points: list[tuple[int, int]]) -> float | None:
    if len(points) < 6:
        return None
    xs = np.array([point[0] for point in points], dtype=np.float64)
    ys = np.array([point[1] for point in points], dtype=np.float64)
    xs -= xs.mean()
    ys -= ys.mean()
    cov = np.cov(np.vstack((xs, ys)))
    if cov.shape != (2, 2):
        return None
    values, vectors = np.linalg.eigh(cov)
    axis = vectors[:, int(np.argmax(values))]
    return round(math.degrees(math.atan2(float(axis[1]), float(axis[0]))), 2)


def contour_of(mask: np.ndarray) -> list[list[float]]:
    height, width = mask.shape
    points = []
    ys, xs = np.where(mask)
    for x, y in zip(xs.tolist(), ys.tolist()):
        edge = x == 0 or y == 0 or x == width - 1 or y == height - 1
        if not edge:
            edge = not (mask[y, x - 1] and mask[y, x + 1] and mask[y - 1, x] and mask[y + 1, x])
        if edge:
            points.append([float(x), float(y)])
    if len(points) < 3:
        return []
    step = max(1, len(points) // 40)
    return points[::step]


def circle_fit(points: list[list[float]]) -> dict | None:
    if len(points) < 8:
        return None
    cx = sum(point[0] for point in points) / len(points)
    cy = sum(point[1] for point in points) / len(points)
    radii = [math.hypot(point[0] - cx, point[1] - cy) for point in points]
    mean = sum(radii) / len(radii)
    if mean < 3:
        return None
    spread = (sum((radius - mean) ** 2 for radius in radii) / len(radii)) ** 0.5
    if spread / mean > 0.16:
        return None
    return {"geometry_type": "circle", "center": [round(cx, 2), round(cy, 2)], "radius": round(mean, 2)}


def geometry_from_mask(mask: np.ndarray) -> dict:
    contour = contour_of(mask)
    if len(contour) >= 3:
        bbox = bbox_of(contour)
        circle = circle_fit(contour)
        ys, xs = np.where(mask)
        pixels = list(zip(xs.tolist(), ys.tolist()))
        if circle:
            return {
                "geometry_type": "circle",
                "geometry": circle,
                "bbox": bbox,
                "center": circle["center"],
                "rotation": None,
                "estimated": False,
            }
        return {
            "geometry_type": "polygon",
            "geometry": {"points": contour},
            "bbox": bbox,
            "center": center_of(bbox),
            "rotation": rotation_of(pixels),
            "estimated": False,
        }
    ys, xs = np.where(mask)
    if len(xs) == 0:
        return {"geometry_type": "unknown", "geometry": {}, "bbox": None, "center": None, "rotation": None, "estimated": True}
    bbox = [float(xs.min()), float(ys.min()), float(xs.max()), float(ys.max())]
    return {
        "geometry_type": "estimated_bbox",
        "geometry": {"bbox": bbox},
        "bbox": bbox,
        "center": center_of(bbox),
        "rotation": None,
        "estimated": True,
    }
