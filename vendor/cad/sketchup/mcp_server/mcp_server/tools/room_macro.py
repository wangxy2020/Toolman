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
    alignment: str = "center",
) -> list[dict[str, Any]]:
    """Build four create_wall ops for a rectangular room shell (mm, Z-up)."""
    if width <= thickness * 2 or depth <= thickness * 2:
        raise ValueError("width/depth must be larger than twice the wall thickness")
    if height <= 0 or thickness <= 0:
        raise ValueError("height and thickness must be positive")

    x0, y0, z0 = origin_x, origin_y, origin_z
    x1, y1 = origin_x + width, origin_y + depth
    room = name.strip() or "Room"

    walls = [
        ("south", "南墙", [x0, y0, z0], [x1, y0, z0]),
        ("east", "东墙", [x1, y0, z0], [x1, y1, z0]),
        ("west", "西墙", [x0, y1, z0], [x0, y0, z0]),
        ("north", "北墙", [x1, y1, z0], [x0, y1, z0]),
    ]

    operations: list[dict[str, Any]] = []
    for side, side_label, start, end in walls:
        wall_name = f"{room}_{side_label}"
        operations.append(
            {
                "operation_id": f"room_{uuid4().hex[:8]}_{side}",
                "operation_type": "create_wall",
                "payload": {
                    "start": start,
                    "end": end,
                    "height": height,
                    "thickness": thickness,
                    "alignment": alignment,
                    "name": wall_name,
                    "wall_id": wall_name,
                    "wall_side": side,
                    "space_id": room,
                    "layer": "Walls",
                },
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
    alignment: str = "center",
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
    )
    return execute_bridge_operations(operations, bridge=bridge, stop_on_error=True)
