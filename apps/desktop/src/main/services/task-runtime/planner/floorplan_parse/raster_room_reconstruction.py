"""Rebuild room polygons from wall barriers and hosted openings. Do not force-close leaks."""

from __future__ import annotations

import math

import numpy as np


def _point_in_polygon(x: float, y: float, polygon: list[list[float]]) -> bool:
    inside = False
    j = len(polygon) - 1
    for i, point in enumerate(polygon):
        xi, yi = point[0], point[1]
        xj, yj = polygon[j][0], polygon[j][1]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-9) + xi:
            inside = not inside
        j = i
    return inside


def _shoelace(polygon: list[list[float]]) -> float:
    area = 0.0
    for i, point in enumerate(polygon):
        nxt = polygon[(i + 1) % len(polygon)]
        area += point[0] * nxt[1] - nxt[0] * point[1]
    return abs(area) / 2.0


def _perimeter(polygon: list[list[float]]) -> float:
    total = 0.0
    for i, point in enumerate(polygon):
        nxt = polygon[(i + 1) % len(polygon)]
        total += math.hypot(nxt[0] - point[0], nxt[1] - point[1])
    return total


def _centroid(polygon: list[list[float]]) -> list[float]:
    if not polygon:
        return [0.0, 0.0]
    return [sum(point[0] for point in polygon) / len(polygon), sum(point[1] for point in polygon) / len(polygon)]


def _draw_barrier(barrier: np.ndarray, wall: dict) -> None:
    height, width = barrier.shape
    thickness = max(1, int(round(float(wall.get("thickness_px") or 4))))
    x0, y0 = wall["start_point"]
    x1, y1 = wall["end_point"]
    steps = max(int(math.hypot(x1 - x0, y1 - y0)), 1)
    radius = max(1, thickness // 2)
    for step in range(steps + 1):
        t = step / steps
        x = int(round(x0 + (x1 - x0) * t))
        y = int(round(y0 + (y1 - y0) * t))
        barrier[max(0, y - radius) : min(height, y + radius + 1), max(0, x - radius) : min(width, x + radius + 1)] = True


def _draw_opening_barrier(barrier: np.ndarray, opening: dict, walls: list[dict]) -> None:
    host = next((wall for wall in walls if wall.get("wall_id") == opening.get("host_wall_id")), None)
    if host is None:
        return
    span = (opening.get("geometry") or {}).get("span_px") or []
    if len(span) != 2:
        return
    axis = (host.get("provenance") or {}).get("axis")
    thickness = max(1, int(round(float(host.get("thickness_px") or 4))))
    radius = max(1, thickness // 2)
    height, width = barrier.shape
    gap0, gap1 = span
    if axis == "h":
        y = int(round(host["start_point"][1]))
        for x in range(int(gap0), int(gap1) + 1):
            barrier[max(0, y - radius) : min(height, y + radius + 1), max(0, x) : min(width, x + 1)] = True
    elif axis == "v":
        x = int(round(host["start_point"][0]))
        for y in range(int(gap0), int(gap1) + 1):
            barrier[max(0, y) : min(height, y + 1), max(0, x - radius) : min(width, x + radius + 1)] = True


def _components(free: np.ndarray) -> list[np.ndarray]:
    height, width = free.shape
    seen = np.zeros_like(free, dtype=bool)
    components = []
    for y in range(height):
        for x in range(width):
            if not free[y, x] or seen[y, x]:
                continue
            stack = [(x, y)]
            seen[y, x] = True
            pixels = []
            touches_border = False
            while stack:
                cx, cy = stack.pop()
                pixels.append((cx, cy))
                if cx == 0 or cy == 0 or cx == width - 1 or cy == height - 1:
                    touches_border = True
                for nx, ny in ((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)):
                    if 0 <= nx < width and 0 <= ny < height and free[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((nx, ny))
            if touches_border or len(pixels) < 30:
                continue
            mask = np.zeros_like(free, dtype=bool)
            for px, py in pixels:
                mask[py, px] = True
            components.append(mask)
    return components


def _contour(mask: np.ndarray) -> list[list[float]]:
    ys, xs = np.where(mask)
    if len(xs) == 0:
        return []
    start = (int(xs[np.argmin(ys * mask.shape[1] + xs)]), int(ys.min()))
    # Walk the outer boundary with a 4-connected Moore trace, then simplify.
    deltas = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)]
    height, width = mask.shape
    contour = [start]
    cx, cy = start
    prev = 4
    for _ in range(mask.size):
        found = False
        for offset in range(8):
            direction = (prev + offset) % 8
            nx, ny = cx + deltas[direction][0], cy + deltas[direction][1]
            if 0 <= nx < width and 0 <= ny < height and mask[ny, nx]:
                cx, cy = nx, ny
                prev = (direction + 6) % 8
                contour.append((cx, cy))
                found = True
                break
        if not found or ((cx, cy) == start and len(contour) > 3):
            break
    simplified = []
    for point in contour:
        if not simplified or point != simplified[-1]:
            simplified.append(point)
    if len(simplified) > 2 and simplified[0] == simplified[-1]:
        simplified = simplified[:-1]
    return _douglas(simplified, 1.6)


def _douglas(points: list[tuple[int, int]], epsilon: float) -> list[list[float]]:
    if len(points) < 3:
        return [[float(x), float(y)] for x, y in points]

    def dist(point, start, end):
        if start == end:
            return math.hypot(point[0] - start[0], point[1] - start[1])
        num = abs((end[1] - start[1]) * point[0] - (end[0] - start[0]) * point[1] + end[0] * start[1] - end[1] * start[0])
        den = math.hypot(end[1] - start[1], end[0] - start[0]) or 1.0
        return num / den

    stack = [(0, len(points) - 1)]
    keep = {0, len(points) - 1}
    while stack:
        start, end = stack.pop()
        farthest, index = 0.0, None
        for i in range(start + 1, end):
            distance = dist(points[i], points[start], points[end])
            if distance > farthest:
                farthest, index = distance, i
        if index is not None and farthest > epsilon:
            keep.add(index)
            stack.append((start, index))
            stack.append((index, end))
    return [[float(points[i][0]), float(points[i][1])] for i in sorted(keep)]


_ROOM_WORDS = ("主卧", "次卧", "客厅", "餐厅", "厨房", "卫生间", "阳台", "玄关", "书房", "走廊", "门厅")


def _associate_labels(rooms: list[dict], annotations: list[dict]) -> list[dict]:
    unused = []
    for item in annotations:
        text = str(item.get("text") or "").strip()
        bbox = item.get("bbox") or []
        if not text or len(bbox) != 4:
            continue
        if not any(word in text for word in _ROOM_WORDS) and not text.replace(".", "", 1).isdigit():
            unused.append({"text": text, "bbox": bbox, "reason": "not_room_label"})
            continue
        cx, cy = (bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0
        hosts = [room for room in rooms if room.get("polygon") and _point_in_polygon(cx, cy, room["polygon"])]
        if len(hosts) != 1:
            unused.append({"text": text, "bbox": bbox, "reason": "no_unique_room" if not hosts else "ambiguous_room"})
            continue
        room = hosts[0]
        if any(word in text for word in _ROOM_WORDS):
            room.setdefault("label_candidates", []).append(text)
            if not room.get("room_name"):
                room["room_name"] = text
                room["name"] = text
                room["label_evidence"] = {"method": "text_inside_polygon", "bbox": bbox}
        else:
            room.setdefault("area_text_candidates", []).append(text)
    return unused


def reconstruct_rooms(shape: tuple[int, int], walls: list[dict], openings: list[dict], annotations: list[dict], scale: dict | None = None) -> dict:
    height, width = shape
    barrier = np.zeros((height, width), dtype=bool)
    for wall in walls:
        if (wall.get("provenance") or {}).get("axis") == "arc":
            continue
        _draw_barrier(barrier, wall)
    for opening in openings:
        if opening.get("host_status") == "hosted":
            _draw_opening_barrier(barrier, opening, walls)
    rooms = []
    pixel_to_mm = scale.get("pixel_to_mm") if isinstance(scale, dict) and scale.get("usable_for_engineering_mm") else None
    for index, component in enumerate(_components(~barrier), start=1):
        polygon = _contour(component)
        if len(polygon) < 3:
            continue
        area_px = _shoelace(polygon)
        room = {
            "id": f"room_{index:03d}",
            "room_name": None,
            "name": None,
            "room_type": "unknown",
            "polygon": polygon,
            "polygon_px": polygon,
            "area": None,
            "area_px": round(area_px, 2),
            "area_unit": "px2",
            "perimeter": None,
            "perimeter_px": round(_perimeter(polygon), 2),
            "centroid": _centroid(polygon),
            "boundary_walls": [],
            "openings": [],
            "adjacent_rooms": [],
            "closure_status": "closed",
            "confidence": 0.6,
            "source": "raster_vision",
            "provenance": {"method": "free_space_component", "opening_barriers": "hosted_openings_only"},
            "manually_verified": False,
            "units": "px",
            "needs_confirmation": True,
        }
        if pixel_to_mm:
            room["polygon"] = [[round(point[0] * pixel_to_mm, 1), round(point[1] * pixel_to_mm, 1)] for point in polygon]
            room["area"] = round(area_px * pixel_to_mm * pixel_to_mm / 1_000_000.0, 3)
            room["area_unit"] = "m2"
            room["perimeter"] = round(room["perimeter_px"] * pixel_to_mm, 1)
            room["centroid"] = [round(room["centroid"][0] * pixel_to_mm, 1), round(room["centroid"][1] * pixel_to_mm, 1)]
            room["units"] = "mm"
        rooms.append(room)
    unused = _associate_labels(rooms, annotations)
    return {
        "rooms": rooms,
        "unassociated_labels": unused,
        "closure_note": "未托管洞口不会被补墙闭合。开放空间保持为一个连通区域。",
    }
