"""High-level room macros compiled to SuBridge batch operations."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import uuid4

from mcp_server.tools.trace_executor import execute_bridge_operations

if TYPE_CHECKING:
    from mcp_server.bridge.socket_bridge import SocketBridge


def rectangular_room_operations(
    *,
    origin_x: float,
    origin_y: float,
    origin_z: float,
    width: float,
    depth: float,
    height: float,
    thickness: float = 120.0,
    name: str = "Room",
    alignment: str = "inner",
    include_door: bool = False,
    include_window: bool = False,
    door_width: float = 900.0,
    door_height: float | None = None,
    window_width: float = 1200.0,
    window_height: float | None = None,
    window_sill: float | None = None,
) -> list[dict[str, Any]]:
    """Build four wall ops for a rectangular room shell (mm, Z-up).

    Path is the **outer** rectangle. Default ``alignment="inner"`` grows walls
    inward. South/north run the full outer length (they own the corner blocks);
    east/west are shortened by ``thickness`` so corners butt-join — no exterior
    notch and no interior thickness overlap from centerline ``center`` walls.

    When include_door/include_window are set, south wall gets a door and/or
    north wall gets a window via create_wall_with_openings.
    """
    if width <= thickness * 2 or depth <= thickness * 2:
        raise ValueError("width/depth must be larger than twice the wall thickness")
    if height <= 0 or thickness <= 0:
        raise ValueError("height and thickness must be positive")

    # Keep caller override, but never use center for closed rooms (corner gaps).
    join_alignment = "center" if alignment == "center" else (alignment or "inner")
    if join_alignment == "center":
        join_alignment = "inner"

    t = float(thickness)
    x0, y0, z0 = float(origin_x), float(origin_y), float(origin_z)
    x1, y1 = x0 + float(width), y0 + float(depth)
    room = name.strip() or "Room"

    # Butt-joint: long walls (S/N) take corners; short walls (E/W) sit between them.
    walls: list[tuple[str, str, list[float], list[float], list[dict[str, Any]] | None]] = [
        ("south", "南墙", [x0, y0, z0], [x1, y0, z0], None),
        ("east", "东墙", [x1, y0 + t, z0], [x1, y1 - t, z0], None),
        ("west", "西墙", [x0, y1 - t, z0], [x0, y0 + t, z0], None),
        ("north", "北墙", [x1, y1, z0], [x0, y1, z0], None),
    ]

    if include_door and isinstance(door_height, (int, float)) and float(door_height) > 0:
        door_w = min(float(door_width), max(600.0, width - 400.0))
        door_h = min(float(door_height), max(1800.0, height - 100.0))
        offset = max(200.0, (width - door_w) / 2.0)
        walls[0] = (
            "south",
            "南墙",
            [x0, y0, z0],
            [x1, y0, z0],
            [
                {
                    "opening_id": f"{room}_门",
                    "type": "door",
                    "offset": offset,
                    "width": door_w,
                    "height": door_h,
                    "sill_height": 0,
                    "swing_direction": "left",
                    "layer": "Doors",
                }
            ],
        )

    if (
        include_window
        and isinstance(window_height, (int, float))
        and float(window_height) > 0
        and isinstance(window_sill, (int, float))
        and float(window_sill) >= 0
    ):
        win_w = min(float(window_width), max(600.0, width - 400.0))
        win_h = min(float(window_height), max(600.0, height - float(window_sill) - 100.0))
        offset = max(200.0, (width - win_w) / 2.0)
        walls[3] = (
            "north",
            "北墙",
            [x1, y1, z0],
            [x0, y1, z0],
            [
                {
                    "opening_id": f"{room}_窗",
                    "type": "window",
                    "offset": offset,
                    "width": win_w,
                    "height": win_h,
                    "sill_height": float(window_sill),
                    "layer": "Windows",
                }
            ],
        )

    operations: list[dict[str, Any]] = []
    for side, side_label, start, end, openings in walls:
        wall_name = f"{room}_{side_label}"
        payload: dict[str, Any] = {
            "start": start,
            "end": end,
            "height": height,
            "thickness": thickness,
            "alignment": join_alignment,
            "name": wall_name,
            "wall_id": wall_name,
            "wall_side": side,
            "space_id": room,
            "layer": "Walls",
        }
        if openings:
            payload["openings"] = openings
            operation_type = "create_wall_with_openings"
        else:
            operation_type = "create_wall"
        operations.append(
            {
                "operation_id": f"room_{uuid4().hex[:8]}_{side}",
                "operation_type": operation_type,
                "payload": payload,
                "rollback_on_failure": True,
            }
        )
    return operations


def execute_rectangular_room(
    *,
    origin_x: float,
    origin_y: float,
    origin_z: float,
    width: float,
    depth: float,
    height: float,
    thickness: float = 120.0,
    name: str = "Room",
    alignment: str = "inner",
    include_door: bool = False,
    include_window: bool = False,
    door_width: float = 900.0,
    door_height: float | None = None,
    window_width: float = 1200.0,
    window_height: float | None = None,
    window_sill: float | None = None,
    bridge: SocketBridge | None = None,
) -> dict[str, Any]:
    """Create a rectangular room via one execute_operations batch when possible."""
    operations = rectangular_room_operations(
        origin_x=origin_x,
        origin_y=origin_y,
        origin_z=origin_z,
        width=width,
        depth=depth,
        height=height,
        thickness=thickness,
        name=name,
        alignment=alignment,
        include_door=include_door,
        include_window=include_window,
        door_width=door_width,
        door_height=door_height,
        window_width=window_width,
        window_height=window_height,
        window_sill=window_sill,
    )
    return execute_bridge_operations(operations, bridge=bridge, stop_on_error=True)
