"""Assemble paired wall faces into centerline walls and a pairing report."""

from __future__ import annotations

import math
from collections import Counter

from .constants import *
from .helpers_03 import _point_on
from .helpers_09 import _near_any_line


def finish_paired_walls(lines, caps, claimed, pieces, absorbed_inner_lines) -> tuple:
    result = []
    kept_single = 0
    dropped_caps = 0
    for index, line in enumerate(lines):
        if claimed[index]:
            continue
        cap = index in caps or line["len"] <= WALL_CAP_MAX_MM and _near_any_line(
            line["p"], lines, line
        ) and _near_any_line(_point_on(line, line["len"]), lines, line)
        if cap:
            dropped_caps += 1
            continue
        kept_single += 1
        single = dict(line["wall"])
        single["thickness_source"] = "single_line_default"
        result.append(single)
    for piece in pieces:
        if math.hypot(piece["end"][0] - piece["start"][0], piece["end"][1] - piece["start"][1]) < 50.0:
            continue
        wall = dict(piece["source"])
        wall["path"] = [
            [round(piece["start"][0], 1), round(piece["start"][1], 1), 0.0],
            [round(piece["end"][0], 1), round(piece["end"][1], 1), 0.0],
        ]
        wall["thickness"] = piece["thickness"]
        wall["thickness_source"] = "double_line_spacing"
        result.append(wall)
    for index, wall in enumerate(result):
        wall["wall_id"] = f"wall_{index + 1:03d}"
    thickness_counts = Counter(
        wall["thickness"] for wall in result if wall.get("thickness_source") == "double_line_spacing"
    )
    return result, {
        "face_line_count": len(lines),
        "paired_wall_count": sum(thickness_counts.values()),
        "single_line_wall_count": kept_single,
        "dropped_cap_count": dropped_caps,
        "absorbed_inner_line_count": len(absorbed_inner_lines),
        "absorbed_inner_lines": [
            {"path": [[round(v, 1) for v in lines[m]["p"]], [round(v, 1) for v in _point_on(lines[m], lines[m]["len"])]]}
            for m in sorted(absorbed_inner_lines)
        ],
        "thickness_mm": [
            {"thickness": thickness, "count": count}
            for thickness, count in sorted(thickness_counts.items())
        ],
    }
