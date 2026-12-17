"""Extract wall bands and pair thin parallel faces."""

from __future__ import annotations

import numpy as np


def ink_mask(binary: np.ndarray) -> np.ndarray:
    return binary < 128


def horizontal_runs(mask: np.ndarray, min_len: int) -> list[dict]:
    runs = []
    height, width = mask.shape
    for y in range(height):
        x = 0
        row = mask[y]
        while x < width:
            if not row[x]:
                x += 1
                continue
            start = x
            while x < width and row[x]:
                x += 1
            if x - start >= min_len:
                runs.append({"x0": start, "x1": x - 1, "y": y})
    return runs


def vertical_runs(mask: np.ndarray, min_len: int) -> list[dict]:
    runs = []
    height, width = mask.shape
    for x in range(width):
        y = 0
        col = mask[:, x]
        while y < height:
            if not col[y]:
                y += 1
                continue
            start = y
            while y < height and col[y]:
                y += 1
            if y - start >= min_len:
                runs.append({"y0": start, "y1": y - 1, "x": x})
    return runs


def _overlap(a0: int, a1: int, b0: int, b1: int) -> int:
    return min(a1, b1) - max(a0, b0)


def cluster_horizontal(runs: list[dict], y_tol: int = 2) -> list[dict]:
    clusters = []
    for run in sorted(runs, key=lambda item: (item["y"], item["x0"])):
        placed = False
        for cluster in clusters:
            if abs(run["y"] - cluster["y1"]) <= y_tol and _overlap(run["x0"], run["x1"], cluster["x0"], cluster["x1"]) > 0:
                cluster["x0"] = min(cluster["x0"], run["x0"])
                cluster["x1"] = max(cluster["x1"], run["x1"])
                cluster["y0"] = min(cluster["y0"], run["y"])
                cluster["y1"] = max(cluster["y1"], run["y"])
                placed = True
                break
        if not placed:
            clusters.append({"x0": run["x0"], "x1": run["x1"], "y0": run["y"], "y1": run["y"]})
    return clusters


def cluster_vertical(runs: list[dict], x_tol: int = 2) -> list[dict]:
    clusters = []
    for run in sorted(runs, key=lambda item: (item["x"], item["y0"])):
        placed = False
        for cluster in clusters:
            if abs(run["x"] - cluster["x1"]) <= x_tol and _overlap(run["y0"], run["y1"], cluster["y0"], cluster["y1"]) > 0:
                cluster["y0"] = min(cluster["y0"], run["y0"])
                cluster["y1"] = max(cluster["y1"], run["y1"])
                cluster["x0"] = min(cluster["x0"], run["x"])
                cluster["x1"] = max(cluster["x1"], run["x"])
                placed = True
                break
        if not placed:
            clusters.append({"y0": run["y0"], "y1": run["y1"], "x0": run["x"], "x1": run["x"]})
    return clusters


def bands_and_faces(clusters: list[dict], axis: str, min_thickness: int, max_thickness: int) -> tuple[list[dict], list[dict]]:
    bands, faces = [], []
    for cluster in clusters:
        thickness = (cluster["y1"] - cluster["y0"] + 1) if axis == "h" else (cluster["x1"] - cluster["x0"] + 1)
        if min_thickness <= thickness <= max_thickness:
            bands.append({**cluster, "thickness": thickness, "axis": axis, "kind": "band"})
        elif thickness < min_thickness:
            faces.append({**cluster, "thickness": thickness, "axis": axis, "kind": "face"})
    return bands, faces


def pair_faces(faces: list[dict], axis: str, min_thickness: int, max_thickness: int) -> list[dict]:
    walls = []
    used = set()
    key = "y0" if axis == "h" else "x0"
    ordered = sorted(enumerate(faces), key=lambda item: item[1][key])
    for index, (i, left) in enumerate(ordered):
        if i in used:
            continue
        best = None
        for j, right in ordered[index + 1 :]:
            if j in used:
                continue
            gap = (right["y0"] - left["y1"]) if axis == "h" else (right["x0"] - left["x1"])
            outer = (right["y1"] - left["y0"] + 1) if axis == "h" else (right["x1"] - left["x0"] + 1)
            if gap < 1:
                continue
            if outer > max_thickness:
                break
            if outer < min_thickness:
                continue
            if axis == "h":
                overlap = _overlap(left["x0"], left["x1"], right["x0"], right["x1"])
                span = max(left["x1"] - left["x0"], right["x1"] - right["x0"], 1)
            else:
                overlap = _overlap(left["y0"], left["y1"], right["y0"], right["y1"])
                span = max(left["y1"] - left["y0"], right["y1"] - right["y0"], 1)
            if overlap < 0.6 * span:
                continue
            best = (j, outer)
            break
        if best is None:
            continue
        j, outer = best
        used.add(i)
        used.add(j)
        right = faces[j]
        if axis == "h":
            walls.append(
                {
                    "axis": "h",
                    "kind": "paired_faces",
                    "x0": max(left["x0"], right["x0"]),
                    "x1": min(left["x1"], right["x1"]),
                    "y0": left["y0"],
                    "y1": right["y1"],
                    "thickness": outer,
                }
            )
        else:
            walls.append(
                {
                    "axis": "v",
                    "kind": "paired_faces",
                    "y0": max(left["y0"], right["y0"]),
                    "y1": min(left["y1"], right["y1"]),
                    "x0": left["x0"],
                    "x1": right["x1"],
                    "thickness": outer,
                }
            )
    return walls


def pieces_from_mask(mask: np.ndarray, min_len: int, min_thickness: int, max_thickness: int) -> list[dict]:
    horizontal_bands, horizontal_faces = bands_and_faces(
        cluster_horizontal(horizontal_runs(mask, min_len)), "h", min_thickness, max_thickness
    )
    vertical_bands, vertical_faces = bands_and_faces(
        cluster_vertical(vertical_runs(mask, min_len)), "v", min_thickness, max_thickness
    )
    pieces = horizontal_bands + vertical_bands
    pieces.extend(pair_faces(horizontal_faces, "h", min_thickness, max_thickness))
    pieces.extend(pair_faces(vertical_faces, "v", min_thickness, max_thickness))
    return pieces
