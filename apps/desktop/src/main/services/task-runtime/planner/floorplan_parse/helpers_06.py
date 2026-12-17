from __future__ import annotations

import json
import math
from pathlib import Path
from .constants import *

from .helpers_05 import _xy

def _match_wall(walls: list, match: dict):
    near = match.get("near")
    if isinstance(near, list) and len(near) >= 2 and _xy(near[0]) and _xy(near[1]):
        a, b = _xy(near[0]), _xy(near[1])
        best = None
        for wall in walls:
            path = wall.get("path") or []
            if len(path) < 2:
                continue
            p, q = _xy(path[0]), _xy(path[-1])
            score = min(
                max(math.dist(a, p), math.dist(b, q)),
                max(math.dist(a, q), math.dist(b, p)),
            )
            if score <= CORRECTION_WALL_MATCH_MM and (best is None or score < best[0]):
                best = (score, wall)
        return best[1] if best else None
    wall_id = match.get("wall_id")
    return next((wall for wall in walls if wall.get("wall_id") == wall_id), None) if wall_id else None

def _match_point_item(items: list, match: dict, point_key: str, id_key: str):
    near = _xy(match.get("near"))
    if near is not None:
        best = None
        for item in items:
            point = _xy(item.get(point_key))
            if point is None:
                continue
            dist = math.dist(near, point)
            if dist <= CORRECTION_POINT_MATCH_MM and (best is None or dist < best[0]):
                best = (dist, item)
        return best[1] if best else None
    item_id = match.get(id_key)
    return next((item for item in items if item.get(id_key) == item_id), None) if item_id else None

def _issue_matches(issue: dict, match: dict) -> bool:
    if match.get("code") and issue.get("code") != match["code"]:
        return False
    if match.get("text") and issue.get("text") != match["text"]:
        return False
    if match.get("wall_id") and issue.get("wall_id") != match["wall_id"]:
        return False
    near, point = _xy(match.get("near")), _xy(issue.get("point"))
    if near is not None and (point is None or math.dist(near, point) > CORRECTION_POINT_MATCH_MM):
        return False
    return True

JSON_IO_ERRORS: list[str] = []


def read_json_object(path: Path) -> tuple[dict, str | None]:
    if not path.is_file():
        return {}, f"{path} 不存在"
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, TypeError) as error:
        message = f"{path} 无法读取：{error}"
        JSON_IO_ERRORS.append(message)
        return {}, message
    if not isinstance(loaded, dict):
        message = f"{path} 不是 JSON 对象"
        JSON_IO_ERRORS.append(message)
        return {}, message
    return loaded, None


def load_json_object(path: Path) -> dict:
    document, _error = read_json_object(path) if path.is_file() else ({}, None)
    return document

def _existing_work_file(path: Path, legacy_name: str) -> Path:
    if path.is_file():
        return path
    legacy = Path("scripts/su_phases") / legacy_name
    return legacy if legacy.is_file() else path


def correction_source_key(value: object) -> str:
    text = str(value or "").strip().replace("\\", "/")
    return Path(text).name.casefold() if text else ""


def load_corrections(path: Path = CORRECTIONS_PATH, source_file: str = "") -> list:
    """Replay corrections only for the drawing they were recorded on.

    A project keeps one corrections file. Replaying another drawing's added
    walls puts stray solids on the new plan and can delete a real wall that
    the stray solid overlaps.
    """
    document = load_json_object(_existing_work_file(path, "interpretation_corrections.json"))
    corrections = document.get("corrections")
    items = [item for item in corrections if isinstance(item, dict)] if isinstance(corrections, list) else []
    recorded = correction_source_key(document.get("source_file"))
    current = correction_source_key(source_file)
    if not recorded or not current or recorded != current:
        return []
    return items

def vision_geometry_corrections(path: Path = VISION_GEOMETRY_PATH) -> list:
    """Turn one full vision write into the same corrections the parser already replays."""
    document = load_json_object(_existing_work_file(path, "vision_geometry.json"))
    if not document:
        return []
    corrections = []
    height = document.get("story_height")
    if isinstance(height, (int, float)) and float(height) > 0:
        corrections.append({"id": "vision_story", "op": "set_story", "values": {"height": float(height)}})
    for index, wall in enumerate(document.get("walls") or [], start=1):
        if isinstance(wall, dict):
            corrections.append({"id": f"vision_wall_{index:03d}", "op": "add_wall", "values": wall})
    for index, room in enumerate(document.get("rooms") or [], start=1):
        if isinstance(room, dict):
            corrections.append({"id": f"vision_room_{index:03d}", "op": "add_room", "values": room})
    for index, opening in enumerate(document.get("openings") or [], start=1):
        if isinstance(opening, dict):
            corrections.append({"id": f"vision_opening_{index:03d}", "op": "add_opening", "values": opening})
    for index, item in enumerate(document.get("furniture") or [], start=1):
        if isinstance(item, dict):
            corrections.append({"id": f"vision_furniture_{index:03d}", "op": "add_furniture", "values": item})
    return corrections

def _nearest_wall(walls: list, center: tuple[float, float]):
    best = None
    best_dist = None
    for wall in walls:
        path = wall.get("path") or []
        if len(path) < 2 or not _xy(path[0]) or not _xy(path[-1]):
            continue
        ax, ay = _xy(path[0])
        bx, by = _xy(path[-1])
        dx, dy = bx - ax, by - ay
        length2 = dx * dx + dy * dy
        t = 0.0 if length2 <= 1e-6 else max(0.0, min(1.0, ((center[0] - ax) * dx + (center[1] - ay) * dy) / length2))
        dist = math.hypot(center[0] - (ax + t * dx), center[1] - (ay + t * dy))
        if best_dist is None or dist < best_dist:
            best, best_dist = wall, dist
    return best

