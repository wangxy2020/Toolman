from __future__ import annotations

import math
from pathlib import Path
from .constants import *
from .runtime import save_stage_locals, root, REQUESTED_SOURCE, out_md, out_json
from .helpers_01 import rel
from .helpers_05 import _issue
from .helpers_08 import accept_corrected_issues
from .helpers_07 import apply_interpretation_corrections
from .helpers_05 import collect_quality_issues
from .helpers_02 import finalize_entity_names
from .helpers_06 import load_corrections
from .helpers_01 import write_wall_overlay_preview
from .helpers_09 import join_wall_ends_to_crossing_walls
from .helpers_09 import refresh_hosted_opening_offsets
from .helpers_11 import write_interpretation_preserving_lock

def run(ctx: dict) -> None:
    absorbed_sliver_walls = ctx['absorbed_sliver_walls']
    aligned_opening_walls = ctx['aligned_opening_walls']
    beam_marks = ctx['beam_marks']
    beams = ctx['beams']
    cad_to_mm = ctx['cad_to_mm']
    ceiling_marks = ctx['ceiling_marks']
    ceiling_outlines = ctx['ceiling_outlines']
    ceiling_zones = ctx['ceiling_zones']
    chosen_scheme = ctx['chosen_scheme']
    depth_mm = ctx['depth_mm']
    design_notes = ctx['design_notes']
    door_geoms = ctx['door_geoms']
    door_marks = ctx['door_marks']
    dx = ctx['dx']
    dy = ctx['dy']
    extent = ctx['extent']
    furn_points = ctx['furn_points']
    furniture_alignment = ctx['furniture_alignment']
    furniture_items = ctx['furniture_items']
    hosted_openings = ctx['hosted_openings']
    insunits = ctx['insunits']
    item = ctx['item']
    layer_domains = ctx['layer_domains']
    layers = ctx['layers']
    low_walls = ctx['low_walls']
    mep_items = ctx['mep_items']
    mep_present = ctx['mep_present']
    name = ctx['name']
    north_confidence = ctx['north_confidence']
    north_cos = ctx['north_cos']
    north_rotation_rad = ctx['north_rotation_rad']
    north_sin = ctx['north_sin']
    north_status = ctx['north_status']
    north_vector = ctx['north_vector']
    p = ctx['p']
    room = ctx['room']
    room_ceilings = ctx['room_ceilings']
    scale = ctx['scale']
    scheme_registration = ctx['scheme_registration']
    scheme_summaries = ctx['scheme_summaries']
    src = ctx['src']
    texts = ctx['texts']
    wall = ctx['wall']
    wall_face_pairing = ctx['wall_face_pairing']
    wall_layer_set = ctx['wall_layer_set']
    walls = ctx['walls']
    width_mm = ctx['width_mm']
    win_openings = ctx['win_openings']
    window_geoms = ctx['window_geoms']
    x = ctx['x']
    y = ctx['y']
    from .cad_room_reconstruction import reconstruct_cad_rooms

    room_labels_for_cad = []
    for index, room in enumerate(room_ceilings, start=1):
        if not isinstance(room, dict):
            continue
        room_id = room.get("id") or f"room_{index:03d}"
        room["id"] = room_id
        local_x = room.get("x_local") if room.get("x_local") is not None else room.get("x")
        local_y = room.get("y_local") if room.get("y_local") is not None else room.get("y")
        room_labels_for_cad.append({"id": room_id, "name": room.get("name"), "x": local_x, "y": local_y})
    join_wall_ends_to_crossing_walls(walls)
    refresh_hosted_opening_offsets(walls, hosted_openings)
    cad_rooms = reconstruct_cad_rooms(walls, room_labels_for_cad, hosted_openings)
    rebuilt_rooms = list(cad_rooms.get("rooms") or [])
    for index, room in enumerate(room_ceilings):
        rebuilt = rebuilt_rooms[index] if index < len(rebuilt_rooms) else None
        if not rebuilt:
            room["closure_status"] = room.get("closure_status") or "incomplete"
            room["geometry_status"] = "boundary_missing"
            room["needs_confirmation"] = True
            continue
        room["closure_status"] = rebuilt.get("closure_status")
        room["boundary_source"] = rebuilt.get("boundary_source")
        room["needs_confirmation"] = True
        if rebuilt.get("polygon") and rebuilt.get("closure_status") == "closed":
            room["polygon"] = rebuilt["polygon"]
            room["geometry_status"] = "closed"
        else:
            room.pop("polygon", None)
            room["geometry_status"] = rebuilt.get("closure_status") or "incomplete"
    if furn_points and extent:
        plan_w = float(extent.get("width") or 0)
        plan_d = float(extent.get("depth") or 0)
        inside = sum(
            1
            for x, y in furn_points
            if -800 <= x <= plan_w + 800 and -800 <= y <= plan_d + 800
        )
        if inside < max(1, math.ceil(len(furn_points) * 0.6)):
            room_pts = [
                (float(room["x_local"]), float(room["y_local"]))
                for room in room_ceilings
                if room.get("x_local") is not None and room.get("y_local") is not None
            ]
            fcx = sum(p[0] for p in furn_points) / len(furn_points)
            fcy = sum(p[1] for p in furn_points) / len(furn_points)
            registration = scheme_registration
            if registration is not None:
                # Furniture sits at copy = plan + offset; rotate the offset into the local frame.
                rdx, rdy, votes = registration
                dx = -(rdx * north_cos - rdy * north_sin) * scale
                dy = -(rdx * north_sin + rdy * north_cos) * scale
                method = f"wall_endpoint_registration ({votes} votes)"
            elif room_pts:
                rcx = sum(p[0] for p in room_pts) / len(room_pts)
                rcy = sum(p[1] for p in room_pts) / len(room_pts)
                dx, dy = rcx - fcx, rcy - fcy
                method = "room_centroid"
            else:
                dx = (plan_w / 2.0) - fcx
                dy = (plan_d / 2.0) - fcy
                method = "wall_bbox_center"
            shifted_inside = sum(
                1
                for x, y in furn_points
                if -800 <= x + dx <= plan_w + 800 and -800 <= y + dy <= plan_d + 800
            )
            furniture_alignment = {
                "status": "aligned" if shifted_inside >= max(1, math.ceil(len(furn_points) * 0.6)) else "needs_alignment",
                "method": method,
                "dx": round(dx, 1),
                "dy": round(dy, 1),
                "inside_count": shifted_inside,
                "item_count": len(furn_points),
                "scheme_id": (chosen_scheme or {}).get("scheme_id"),
            }
            if furniture_alignment["status"] == "aligned":
                for item in furniture_items:
                    if item.get("x") is None or item.get("y") is None:
                        continue
                    item["sheet_x"] = item["x"]
                    item["sheet_y"] = item["y"]
                    item["x"] = round(float(item["x"]) + dx, 1)
                    item["y"] = round(float(item["y"]) + dy, 1)
                    item["x_local"] = item["x"]
                    item["y_local"] = item["y"]
        else:
            furniture_alignment = {
                "status": "aligned",
                "method": "already_on_wall_plan",
                "dx": 0.0,
                "dy": 0.0,
                "inside_count": inside,
                "item_count": len(furn_points),
                "scheme_id": (chosen_scheme or {}).get("scheme_id"),
            }
            for item in furniture_items:
                if item.get("x") is not None and item.get("y") is not None:
                    item["x_local"] = item["x"]
                    item["y_local"] = item["y"]
    finalize_entity_names(walls, hosted_openings)
    wall_names = {wall["wall_id"]: wall["name"] for wall in walls}
    ambiguous_openings = [item for item in hosted_openings if item.get("needs_confirmation")]
    interpretation = {
        "version": "1.1",
        "import_id": "import_001",
        "strategy": "vector_full_inventory",
        "parse_level": "vector_geometry",
        "modeling_allowed": bool(walls) and len(walls) >= 4,
        "revision": 1,
        "locked": False,
        "source": {
            "file": rel(src),
            "source_type": "dwg" if src.suffix.lower() == ".dwg" else "dxf",
            "provenance": {
                "origin": "cad_extracted",
                "stage": "toolman_vector_parse",
                "rich_geometry_available": bool(walls),
            },
        },
        "scale": {
            "units": "mm",
            "source": "cad_extents",
            "confidence": 0.7 if walls else 0.35,
            "width": width_mm,
            "depth": depth_mm,
            "source_insunits": insunits,
            "source_to_mm_factor": cad_to_mm,
            "unit_assumption": "unitless_small_drawing_assumed_meters" if insunits == 0 and cad_to_mm == 1000.0 else ("unitless_assumed_mm" if insunits == 0 else "dxf_insunits"),
            "coordinate_system": (
                "x east, y north, origin at transformed source south-west"
                if north_vector is not None
                else "CAD XY preserved; +Y north assumed but not verified"
            ),
            "north_arrow_status": north_status,
            "north_arrow_confidence": north_confidence,
            "source_north_vector": north_vector,
            "source_north_angle_deg": (
                round(math.degrees(math.atan2(north_vector[1], north_vector[0])), 3)
                if north_vector is not None
                else None
            ),
            "coordinate_transform": (
                {
                    "type": "rotate_source_north_to_model_positive_y",
                    "rotation_degrees": round(math.degrees(north_rotation_rad), 3),
                }
                if north_vector is not None
                else None
            ),
        },
        "assumptions": [
            "Wall paths from CAD wall layers via ezdxf.",
            "Furniture from labels + furniture-layer footprints/blocks; multi-copy sheets keep densest label scheme.",
            "Door/window hosts use wall projection, opening direction, and width fit; ambiguous hosts stay needs_confirmation.",
            "MEP extracted when layers/texts exist; otherwise reported as absent.",
            (
                "North arrow detected; all extracted plan coordinates were rotated so model +Y is north."
                if north_vector is not None
                else "North arrow was not reliably detected; CAD +Y is assumed to be north and must be reviewed."
            ),
            "Not a survey-grade BIM reconstruction.",
        ],
        "space_candidates": [
            {
                "id": "import_001_space_candidate",
                "space_id": "import_001_space_001",
                "type": "other",
                "confidence": 0.65 if walls else 0.3,
                "footprint": [
                    [0.0, 0.0, 0.0],
                    [width_mm, 0.0, 0.0],
                    [width_mm, depth_mm, 0.0],
                    [0.0, depth_mm, 0.0],
                ],
                "source": {
                    "kind": "import_floorplan",
                    "import_id": "import_001",
                    "assumptions": ["Footprint from CAD extents of wall layers."],
                },
            }
        ],
        "rooms": room_ceilings,
        "height_mm": ctx.get("height_mm"),
        "height_source": ctx.get("height_source") or "unknown",
        "clear_height_mm": ctx.get("clear_height_mm"),
        "clear_height_source": ctx.get("clear_height_source") or "unknown",
        "cad_room_reconstruction": {
            "forced_closure": False,
            "gap_candidates": cad_rooms.get("gap_candidates") or [],
            "boundary_source": "cad_wall_segments",
            "rooms": cad_rooms.get("rooms") or [],
            "coordinate_frame": "wall_local",
        },
        "wall_candidate_source": ctx.get("wall_candidate_source") or "layer_name",
        "walls": walls,
        "wall_face_pairing": wall_face_pairing,
        "openings": hosted_openings,
        "door_height_marks": door_marks,
        "window_opening_marks": win_openings,
        "beam_height_marks": beam_marks,
        "door_geometry": door_geoms,
        "window_geometry": window_geoms,
        "furniture": furniture_items,
        "furniture_schemes": scheme_summaries,
        "selected_furniture_scheme": chosen_scheme,
        "furniture_alignment": furniture_alignment,
        "design_notes": design_notes,
        "mep": {"summary": mep_present, "items": mep_items},
        "layer_domains": layer_domains,
        "modeling_coverage": {
            "walls": "segment_paths",
            "rooms": "name_and_ceiling_points",
            "furniture": "labels_and_footprints",
            "door_geometry": "layer_lines",
            "hosted_openings": bool(hosted_openings),
            "hosted_opening_count": len(hosted_openings),
            "ambiguous_opening_count": len(ambiguous_openings),
            "room_polygons": any(
                isinstance(room, dict) and isinstance(room.get("polygon"), list) and len(room.get("polygon") or []) >= 3
                for room in room_ceilings
            ),
            "mep": bool(mep_items)
            or bool(layer_domains["electrical"] or layer_domains["plumbing"] or layer_domains["hvac"]),
            "complete_interior_model": False,
            "note": "报告尽量一次抽全墙/房间/家具/宿主洞口/水电图层；家具组件替换仍需后续步骤。",
        },
    }
    from .raster_objects import attach_cad_objects

    attach_cad_objects(interpretation, ctx.get("cad_graph"))
    interpretation["ceiling_zones"] = ceiling_zones
    interpretation["ceiling_marks"] = ceiling_marks
    interpretation["low_walls"] = low_walls
    corrections = load_corrections(source_file=rel(src))
    correction_results = apply_interpretation_corrections(interpretation, corrections)
    walls = interpretation["walls"]
    join_wall_ends_to_crossing_walls(walls)
    refresh_hosted_opening_offsets(walls, interpretation.get("openings") or [])
    interpretation["walls"] = walls

    def from_local(x, y):
        scale_value = float(ctx.get("scale") or 1.0) or 1.0
        rx = float(x) / scale_value + float(ctx.get("rotated_min_x") or 0.0)
        ry = float(y) / scale_value + float(ctx.get("rotated_min_y") or 0.0)
        north_cos = float(ctx.get("north_cos") or 1.0)
        north_sin = float(ctx.get("north_sin") or 0.0)
        dx = rx * north_cos + ry * north_sin
        dy = -rx * north_sin + ry * north_cos
        return dx + float(ctx.get("ox") or 0.0), dy + float(ctx.get("oy") or 0.0)

    overlay_segments = []
    for wall in walls:
        path = wall.get("path") if isinstance(wall, dict) else None
        if not isinstance(path, list) or len(path) < 2:
            continue
        x1, y1 = from_local(path[0][0], path[0][1])
        x2, y2 = from_local(path[-1][0], path[-1][1])
        overlay_segments.append({"x1": x1, "y1": y1, "x2": x2, "y2": y2})
    wall_overlay_preview, wall_overlay_png, wall_overlay_error = write_wall_overlay_preview(
        ctx.get("doc"),
        overlay_segments,
        ctx.get("source_wall_extent"),
        float(ctx.get("cad_to_mm") or 1.0),
        (ctx.get("cad_graph") or {}).get("flattened_entities"),
    )
    ctx["wall_overlay_preview"] = wall_overlay_preview
    ctx["wall_overlay_png"] = wall_overlay_png
    ctx["wall_overlay_error"] = wall_overlay_error
    hosted_openings = interpretation["openings"]
    ceiling_zones = interpretation["ceiling_zones"]
    wall_names = {wall["wall_id"]: wall.get("name") or wall["wall_id"] for wall in walls}
    ceiling_layer_entity_count = sum(
        count for name, count in layers.items() if CEILING_LAYER_RE.search(name) and name not in wall_layer_set
    )
    quality_issues = collect_quality_issues(
        walls,
        hosted_openings,
        absorbed_sliver_walls,
        aligned_opening_walls,
        ceiling_zones,
        ceiling_layer_entity_count if not beams and not ceiling_outlines else 0,
        texts,
        wall_face_pairing.get("absorbed_inner_lines"),
    )
    accept_corrected_issues(quality_issues, corrections)
    blocker_count = sum(1 for issue in quality_issues if issue["severity"] == "blocker")
    interpretation["quality_issues"] = quality_issues
    interpretation["corrections_applied"] = correction_results
    from .vector_symbol_spot import spot_cad_symbols

    interpretation["panoptic_symbols"] = spot_cad_symbols(ctx.get("cad_graph"), ctx.get("cad_to_mm"))
    from .helpers_06 import JSON_IO_ERRORS
    from .quality_gate import assess_modeling_status

    for room in interpretation.get("rooms") or []:
        if isinstance(room, dict):
            polygon = room.get("polygon") or room.get("footprint") or room.get("boundary")
            if not isinstance(polygon, list) or len(polygon) < 3:
                room["needs_confirmation"] = True
                if room.get("geometry_status") not in {"open_space", "incomplete", "duplicate", "unresolved"}:
                    room["geometry_status"] = "boundary_missing"
    gate = assess_modeling_status(interpretation, ctx.get("cad_graph"), JSON_IO_ERRORS)
    interpretation["modeling_status"] = gate["modeling_status"]
    interpretation["quality_metrics"] = gate["quality_metrics"]
    interpretation["modeling_allowed"] = gate["modeling_allowed"]
    room_heights = [
        float(room["ceiling_mm"])
        for room in (interpretation.get("rooms") or [])
        if isinstance(room, dict) and isinstance(room.get("ceiling_mm"), (int, float)) and float(room["ceiling_mm"]) > 0
    ]
    if interpretation.get("height_mm") in (None, 0) and room_heights and len(set(room_heights)) == 1:
        interpretation["height_mm"] = room_heights[0]
        interpretation["height_source"] = "drawing_dimension"
        interpretation["wall_height_pending"] = False
        for wall in interpretation.get("walls") or []:
            if isinstance(wall, dict) and not isinstance(wall.get("height"), (int, float)):
                wall["height"] = room_heights[0]
                wall["height_source"] = "drawing_dimension"
    if not any(isinstance(room, dict) and room.get("ceiling_mm") for room in room_ceilings):
        quality_issues.append(
            _issue(
                "missing_clear_height",
                "warning",
                "图纸没有标注室内净高，墙高待用户确认，不使用未标注的默认高度冒充图纸数据。",
            )
        )
        interpretation["quality_issues"] = quality_issues
        interpretation["wall_height_pending"] = True
    interp_path = Path(".toolman/su/source_interpretation.json")
    interp_path.parent.mkdir(parents=True, exist_ok=True)
    written_interp = write_interpretation_preserving_lock(interp_path, interpretation)
    gate = assess_modeling_status(interpretation, ctx.get("cad_graph"), JSON_IO_ERRORS)
    interpretation["modeling_status"] = gate["modeling_status"]
    interpretation["quality_metrics"] = gate["quality_metrics"]
    interpretation["modeling_allowed"] = gate["modeling_allowed"]
    interpretation["json_io_errors"] = list(JSON_IO_ERRORS)
    save_stage_locals(ctx, locals(), (
        'ambiguous_openings',
        'blocker_count',
        'ceiling_layer_entity_count',
        'ceiling_zones',
        'correction_results',
        'corrections',
        'count',
        'dx',
        'dy',
        'fcx',
        'fcy',
        'furniture_alignment',
        'hosted_openings',
        'inside',
        'interp_path',
        'interpretation',
        'issue',
        'item',
        'method',
        'name',
        'p',
        'plan_d',
        'plan_w',
        'quality_issues',
        'rcx',
        'rcy',
        'rdx',
        'rdy',
        'registration',
        'room',
        'room_pts',
        'shifted_inside',
        'votes',
        'wall',
        'wall_names',
        'walls',
        'written_interp',
        'x',
        'y',
    ))

