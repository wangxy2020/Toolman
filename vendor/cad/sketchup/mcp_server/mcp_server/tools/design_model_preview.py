"""Render the authoritative design_model geometry as a reviewable SVG."""

from __future__ import annotations

from html import escape
import math
from pathlib import Path
from typing import Any

from mcp_server.tools.wall_solid_geometry import wall_footprint


def _points_for_wall(wall: dict[str, Any]) -> list[list[tuple[float, float]]]:
    path = wall.get("path")
    if not isinstance(path, list) or len(path) < 2:
        return []
    polygons: list[list[tuple[float, float]]] = []
    for index in range(len(path) - 1):
        segment_wall = {**wall, "path": [path[index], path[index + 1]]}
        polygon = wall_footprint(segment_wall)
        if polygon:
            polygons.append(polygon)
    return polygons


def _opening_frame(
    wall: dict[str, Any], opening: dict[str, Any]
) -> tuple[tuple[float, float], tuple[float, float], float, float, float] | None:
    """Locate an opening on its host wall: (start point, wall direction, width, thickness, offset)."""
    points = _valid_xy_points(wall.get("path"))
    try:
        offset = float(opening.get("offset") or 0.0)
        width = float(opening.get("width") or 0.0)
        thickness = float(wall.get("thickness") or 120.0)
    except (TypeError, ValueError):
        return None
    if len(points) < 2 or width <= 0:
        return None
    walked = 0.0
    for (x1, y1), (x2, y2) in zip(points, points[1:]):
        length = math.hypot(x2 - x1, y2 - y1)
        if length <= 1e-6:
            continue
        if offset + width / 2.0 <= walked + length or (x2, y2) == points[-1]:
            ux, uy = (x2 - x1) / length, (y2 - y1) / length
            local = offset - walked
            return (x1 + ux * local, y1 + uy * local), (ux, uy), width, thickness, offset
        walked += length
    return None


def _opening_symbol(
    wall: dict[str, Any], opening: dict[str, Any]
) -> dict[str, Any] | None:
    """Plan symbol in model coordinates, following the bridge's hinge/normal convention."""
    frame = _opening_frame(wall, opening)
    if frame is None:
        return None
    (sx, sy), (ux, uy), width, thickness, _offset = frame
    nx, ny = -uy, ux
    half = thickness / 2.0
    ex, ey = sx + ux * width, sy + uy * width
    gap = [
        (sx + nx * half, sy + ny * half),
        (ex + nx * half, ey + ny * half),
        (ex - nx * half, ey - ny * half),
        (sx - nx * half, sy - ny * half),
    ]
    opening_type = str(opening.get("type") or "").lower()
    if opening_type == "window":
        lines = [
            [(sx + nx * k * half, sy + ny * k * half), (ex + nx * k * half, ey + ny * k * half)]
            for k in (-1.0, -0.3, 0.3, 1.0)
        ]
        return {"kind": "window", "gap": gap, "lines": lines}
    if opening_type == "opening" or opening.get("infill") == "none":
        # Leafless passage: the wall kept above it (beam/lintel) is drawn dashed, as in CAD.
        lines = [
            [(sx + nx * k * half, sy + ny * k * half), (ex + nx * k * half, ey + ny * k * half)]
            for k in (-1.0, 1.0)
        ]
        return {"kind": "passage" if opening_type == "opening" else "empty", "gap": gap, "lines": lines}
    side = -1.0 if opening.get("open_side") == "opposite" else 1.0
    if opening.get("swing_direction") == "right":
        hinge, jamb, along = (ex, ey), (sx, sy), -1.0
    else:
        hinge, jamb, along = (sx, sy), (ex, ey), 1.0
    hx, hy = hinge[0] + nx * side * half, hinge[1] + ny * side * half
    leaf_tip = (hx + nx * side * width, hy + ny * side * width)
    arc = []
    for step in range(13):
        angle = math.pi / 2.0 * step / 12.0
        cos_a, sin_a = math.cos(angle), math.sin(angle)
        arc.append(
            (
                hx + width * (nx * side * cos_a + ux * along * sin_a),
                hy + width * (ny * side * cos_a + uy * along * sin_a),
            )
        )
    jamb_face = (jamb[0] + nx * side * half, jamb[1] + ny * side * half)
    return {
        "kind": "door",
        "gap": gap,
        "lines": [[(hx, hy), leaf_tip], [(hx, hy), jamb_face]],
        "arc": arc,
    }


def _valid_xy_points(value: Any) -> list[tuple[float, float]]:
    if not isinstance(value, list):
        return []
    points: list[tuple[float, float]] = []
    for point in value:
        if not isinstance(point, (list, tuple)) or len(point) < 2:
            continue
        try:
            x, y = float(point[0]), float(point[1])
        except (TypeError, ValueError):
            continue
        if math.isfinite(x) and math.isfinite(y):
            points.append((x, y))
    return points


def render_design_model_preview(
    design_model: dict[str, Any], output_path: str | Path
) -> dict[str, Any]:
    """Write an SVG from design_model walls/spaces and its stored QA verdict."""
    walls = design_model.get("walls")
    walls = walls if isinstance(walls, dict) else {}
    spaces = design_model.get("spaces")
    spaces = spaces if isinstance(spaces, dict) else {}
    wall_polygons: list[tuple[str, list[tuple[float, float]]]] = []
    for wall_id, wall in sorted(walls.items()):
        if isinstance(wall, dict):
            wall_polygons.extend(
                (str(wall_id), polygon) for polygon in _points_for_wall(wall)
            )

    space_polygons: list[tuple[str, list[tuple[float, float]]]] = []
    for space_id, space in sorted(spaces.items()):
        if isinstance(space, dict):
            polygon = _valid_xy_points(space.get("footprint"))
            if len(polygon) >= 3:
                space_polygons.append((str(space.get("name") or space_id), polygon))

    openings = design_model.get("openings")
    openings = openings if isinstance(openings, dict) else {}
    opening_symbols: list[dict[str, Any]] = []
    for _opening_id, opening in sorted(openings.items()):
        if not isinstance(opening, dict):
            continue
        host = walls.get(str(opening.get("host_wall") or ""))
        symbol = _opening_symbol(host, opening) if isinstance(host, dict) else None
        if symbol is not None:
            opening_symbols.append(symbol)

    components = design_model.get("components")
    components = components if isinstance(components, dict) else {}
    furniture_boxes: list[tuple[str, list[tuple[float, float]]]] = []
    for component_id, component in sorted(components.items()):
        if not isinstance(component, dict):
            continue
        bounds = component.get("bounds")
        if isinstance(bounds, dict):
            polygon = _valid_xy_points(
                [
                    bounds.get("min"),
                    [bounds.get("max", [None, None])[0], bounds.get("min", [None, None])[1]]
                    if isinstance(bounds.get("min"), list) and isinstance(bounds.get("max"), list)
                    else None,
                    bounds.get("max"),
                    [bounds.get("min", [None, None])[0], bounds.get("max", [None, None])[1]]
                    if isinstance(bounds.get("min"), list) and isinstance(bounds.get("max"), list)
                    else None,
                ]
            )
            if len(polygon) >= 3:
                furniture_boxes.append((str(component.get("name") or component_id), polygon))
                continue
        position = component.get("position")
        dimensions = component.get("dimensions") if isinstance(component.get("dimensions"), dict) else {}
        if isinstance(position, (list, tuple)) and len(position) >= 2:
            try:
                cx, cy = float(position[0]), float(position[1])
                width = float(dimensions.get("width") or 600)
                depth = float(dimensions.get("depth") or 600)
            except (TypeError, ValueError):
                continue
            furniture_boxes.append(
                (
                    str(component.get("name") or component_id),
                    [
                        (cx - width / 2.0, cy - depth / 2.0),
                        (cx + width / 2.0, cy - depth / 2.0),
                        (cx + width / 2.0, cy + depth / 2.0),
                        (cx - width / 2.0, cy + depth / 2.0),
                    ],
                )
            )

    mep = design_model.get("mep")
    mep = mep if isinstance(mep, dict) else {}
    mep_points: list[tuple[str, tuple[float, float]]] = []
    for mep_id, item in sorted(mep.items()):
        if not isinstance(item, dict):
            continue
        position = item.get("position")
        if isinstance(position, (list, tuple)) and len(position) >= 2:
            try:
                mep_points.append((str(item.get("name") or mep_id), (float(position[0]), float(position[1]))))
            except (TypeError, ValueError):
                continue

    all_points = [point for _, polygon in wall_polygons + space_polygons + furniture_boxes for point in polygon]
    all_points.extend(point for _, point in mep_points)
    if not all_points:
        all_points = [(0.0, 0.0), (1000.0, 1000.0)]
    min_x = min(point[0] for point in all_points)
    max_x = max(point[0] for point in all_points)
    min_y = min(point[1] for point in all_points)
    max_y = max(point[1] for point in all_points)
    span_x = max(max_x - min_x, 1.0)
    span_y = max(max_y - min_y, 1.0)
    width, height = 1600, 1100
    margin = 90
    plot_width, plot_height = width - margin * 2, height - margin * 2 - 70
    scale = min(plot_width / span_x, plot_height / span_y)
    drawn_width, drawn_height = span_x * scale, span_y * scale
    left = margin + (plot_width - drawn_width) / 2
    top = margin + (plot_height - drawn_height) / 2

    def xy(point: tuple[float, float]) -> tuple[float, float]:
        return left + (point[0] - min_x) * scale, top + (max_y - point[1]) * scale

    metadata = design_model.get("metadata")
    metadata = metadata if isinstance(metadata, dict) else {}
    topology = metadata.get("topology")
    topology = topology if isinstance(topology, dict) else {}
    geometry_qa = metadata.get("geometry_qa")
    geometry_qa = geometry_qa if isinstance(geometry_qa, dict) else {}
    geometry_topology = geometry_qa.get("topology")
    geometry_topology = geometry_topology if isinstance(geometry_topology, dict) else {}
    authority = metadata.get("authority")
    authority = authority if isinstance(authority, dict) else {}
    topology_status = str(
        topology.get("status") or geometry_topology.get("status") or "not_recorded"
    )
    geometry_status = str(geometry_qa.get("status") or "not_recorded")
    topology_passed = (
        topology_status == "validated"
        if authority.get("topology_gate") == "validated_required"
        else topology.get("passed") is True or topology_status == "validated"
    )
    geometry_passed = geometry_qa.get("passed") is True or geometry_status == "passed"
    gate_required = authority.get("topology_gate") == "validated_required"
    passed = geometry_passed and (topology_passed or not gate_required)
    opening_resolution = metadata.get("opening_resolution")
    opening_resolution = opening_resolution if isinstance(opening_resolution, dict) else {}
    clipped_openings = 0
    for key in ("conflicts", "execute_conflicts"):
        block = opening_resolution.get(key)
        if not isinstance(block, dict):
            continue
        for item in block.get("adjusted_openings") or []:
            if not isinstance(item, dict):
                continue
            before = item.get("from") if isinstance(item.get("from"), dict) else {}
            after = item.get("to") if isinstance(item.get("to"), dict) else {}
            try:
                if abs(float(before.get("width")) - float(after.get("width"))) > 1.0:
                    clipped_openings += 1
            except (TypeError, ValueError):
                continue
    openings = design_model.get("openings")
    openings = openings if isinstance(openings, dict) else {}
    for opening in openings.values():
        if not isinstance(opening, dict):
            continue
        evidence = opening.get("source") if isinstance(opening.get("source"), dict) else {}
        recorded = evidence.get("opening_evidence") if isinstance(evidence.get("opening_evidence"), dict) else {}
        if str(recorded.get("width_source") or opening.get("width_source") or "") == "door_leaf":
            continue
        measured = recorded.get("measured_width", opening.get("measured_width"))
        try:
            if isinstance(measured, (int, float)) and isinstance(opening.get("width"), (int, float)):
                if float(measured) - float(opening["width"]) > 20.0:
                    clipped_openings += 1
        except (TypeError, ValueError):
            continue
    if clipped_openings:
        passed = False
    if passed:
        badge = "QA PASSED"
    elif clipped_openings and geometry_passed and (topology_passed or not gate_required):
        badge = "QA REVIEW"
    elif geometry_qa or topology:
        badge = "QA BLOCKED"
    else:
        badge = "QA NOT RUN"
    badge_color = "#15803d" if passed else "#b45309" if badge == "QA REVIEW" else "#b91c1c" if badge == "QA BLOCKED" else "#64748b"
    blockers = geometry_qa.get("blockers")
    try:
        blocker_count = (
            len(blockers)
            if isinstance(blockers, list)
            else int(geometry_qa.get("blocker_count") or 0)
        )
    except (TypeError, ValueError):
        blocker_count = 0
    wall_levels: dict[str, str] = {}
    for blocker in blockers if isinstance(blockers, list) else []:
        if not isinstance(blocker, dict):
            continue
        level = str(blocker.get("level") or "B")
        for wall_id in blocker.get("wall_ids") or []:
            wall_levels[str(wall_id)] = level
    title = escape(str(design_model.get("project_name") or "design_model.json"))
    generation_id = escape(str(metadata.get("generation_id") or "未记录"))
    labels: list[str] = []
    for label, value in (
        ("墙体", len(walls)),
        ("空间", len(spaces)),
        ("门", sum(1 for symbol in opening_symbols if symbol["kind"] == "door")),
        ("窗", sum(1 for symbol in opening_symbols if symbol["kind"] == "window")),
        ("梁下洞口", sum(1 for symbol in opening_symbols if symbol["kind"] == "passage")),
        ("已删门窗的洞口", sum(1 for symbol in opening_symbols if symbol["kind"] == "empty")),
        ("家具", len(furniture_boxes)),
        ("水电", len(mep_points)),
    ):
        labels.append(f"{label} {value}")
    labels.extend(
        [
            f"Topology {escape(topology_status)}",
            f"Geometry QA {escape(geometry_status)} · 阻断 {blocker_count}",
            f"Generation {generation_id}",
        ]
    )

    elements = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">',
        '<rect width="100%" height="100%" fill="#f8fafc"/>',
        f'<text x="{margin}" y="42" font-family="Arial,sans-serif" font-size="25" font-weight="700" fill="#0f172a">design_model.json · {title}</text>',
        f'<rect x="{width - 290}" y="18" width="200" height="42" rx="21" fill="{badge_color}"/>',
        f'<text x="{width - 190}" y="46" text-anchor="middle" font-family="Arial,sans-serif" font-size="19" font-weight="700" fill="#fff">{badge}</text>',
        f'<rect x="{margin - 16}" y="{margin - 16}" width="{plot_width + 32}" height="{plot_height + 32}" fill="#fff" stroke="#cbd5e1"/>',
    ]
    # Space footprints are topology estimates, not floor outlines; drawing them
    # reads as floors with stray diagonals, so only the room names are shown.
    for space_id, polygon in space_polygons:
        cx = sum(point[0] for point in polygon) / len(polygon)
        cy = sum(point[1] for point in polygon) / len(polygon)
        lx, ly = xy((cx, cy))
        elements.append(
            f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="middle" font-family="Arial,sans-serif" font-size="13" fill="#475569">{escape(space_id)}</text>',
        )
    for wall_id, polygon in wall_polygons:
        coords = " ".join(f"{x:.1f},{y:.1f}" for x, y in map(xy, polygon))
        level = wall_levels.get(wall_id)
        fill = (
            "#dc2626"
            if level in {"A", "B"}
            else "#d97706"
            if level == "C"
            else "#334155"
        )
        elements.append(
            f'<polygon points="{coords}" fill="{fill}" stroke="#0f172a" stroke-width="1.2"/>',
        )
    for symbol in opening_symbols:
        color = {"window": "#0284c7", "passage": "#475569", "empty": "#94a3b8"}.get(symbol["kind"], "#7c3aed")
        dash = ' stroke-dasharray="6 4"' if symbol["kind"] in {"passage", "empty"} else ""
        coords = " ".join(f"{x:.1f},{y:.1f}" for x, y in map(xy, symbol["gap"]))
        elements.append(f'<polygon points="{coords}" fill="#ffffff" stroke="none"/>')
        for start, end in symbol["lines"]:
            (x1, y1), (x2, y2) = xy(start), xy(end)
            elements.append(
                f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="{color}" stroke-width="1.6"{dash}/>',
            )
        if symbol.get("arc"):
            coords = " ".join(f"{x:.1f},{y:.1f}" for x, y in map(xy, symbol["arc"]))
            elements.append(
                f'<polyline points="{coords}" fill="none" stroke="{color}" stroke-width="1.1" stroke-dasharray="4 3"/>',
            )
    for name, polygon in furniture_boxes:
        coords = " ".join(f"{x:.1f},{y:.1f}" for x, y in map(xy, polygon))
        elements.append(
            f'<polygon points="{coords}" fill="#f59e0b" fill-opacity="0.28" stroke="#b45309" stroke-width="1.4"/>',
        )
        cx = sum(point[0] for point in polygon) / len(polygon)
        cy = sum(point[1] for point in polygon) / len(polygon)
        lx, ly = xy((cx, cy))
        elements.append(
            f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="middle" font-family="Arial,sans-serif" font-size="11" fill="#92400e">{escape(name)}</text>',
        )
    for name, point in mep_points:
        lx, ly = xy(point)
        elements.append(
            f'<circle cx="{lx:.1f}" cy="{ly:.1f}" r="5" fill="#2563eb" stroke="#1e3a8a" stroke-width="1"/>',
        )
        elements.append(
            f'<text x="{lx + 7:.1f}" y="{ly - 7:.1f}" font-family="Arial,sans-serif" font-size="10" fill="#1e3a8a">{escape(name)}</text>',
        )
    footer = "   ·   ".join(labels)
    elements.extend(
        [
            f'<text x="{margin}" y="{height - 28}" font-family="Arial,sans-serif" font-size="16" fill="#334155">{footer}</text>',
            '<text x="1500" y="105" text-anchor="middle" font-family="Arial,sans-serif" font-size="16" font-weight="700" fill="#334155">+Y ↑  ·  +X →</text>',
            "</svg>",
        ]
    )
    target = Path(output_path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("\n".join(elements), encoding="utf-8")
    return {
        "path": str(target),
        "wall_count": len(walls),
        "space_count": len(spaces),
        "opening_count": len(design_model.get("openings") or {}),
        "component_count": len(furniture_boxes),
        "mep_count": len(mep_points),
        "geometry_qa_status": geometry_status,
        "topology_status": topology_status,
        "passed": passed,
        "blocker_count": blocker_count,
        "generation_id": metadata.get("generation_id"),
    }
