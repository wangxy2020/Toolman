"""Keep CAD vectors primary. Raster results may supplement, never silently replace CAD."""

from __future__ import annotations

import math


def _mid(wall: dict) -> tuple[float, float] | None:
    path = wall.get("path") or []
    if len(path) < 2:
        return None
    return ((float(path[0][0]) + float(path[-1][0])) / 2.0, (float(path[0][1]) + float(path[-1][1])) / 2.0)


def fuse_geometry(cad: dict | None, raster: dict) -> dict:
    raster_walls = list(raster.get("walls") or [])
    if not cad or not cad.get("walls"):
        return {
            "walls": raster_walls,
            "openings": list(raster.get("openings") or []),
            "rooms": list(raster.get("rooms") or []),
            "conflicts": [],
            "source": "raster_vision",
            "cad_retained": False,
        }
    cad_walls = list(cad.get("walls") or [])
    conflicts = []
    supplements = []
    for wall in raster_walls:
        mid = _mid({"path": wall.get("path_px") or wall.get("path")})
        matched = None
        if mid is not None:
            for cad_wall in cad_walls:
                cad_mid = _mid(cad_wall)
                if cad_mid and math.hypot(mid[0] - cad_mid[0], mid[1] - cad_mid[1]) <= 30:
                    matched = cad_wall
                    break
        if matched is None:
            supplements.append({**wall, "source": "raster_vision", "fusion_role": "supplement_candidate", "needs_confirmation": True})
            continue
        conflicts.append(
            {
                "kind": "wall_overlap",
                "cad_wall_id": matched.get("wall_id"),
                "raster_wall_id": wall.get("wall_id"),
                "kept": "cad_vector",
                "reason": "CAD 原生墙段优先，视觉结果只作对照",
            }
        )
    return {
        "walls": cad_walls,
        "openings": list(cad.get("openings") or []),
        "rooms": list(cad.get("rooms") or []),
        "raster_supplements": supplements,
        "conflicts": conflicts,
        "source": "cad_vector",
        "cad_retained": True,
        "note": "冲突时保留双方来源，低置信视觉结果不覆盖 CAD。",
    }
