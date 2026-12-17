from mcp_server.tools.room_macro import rectangular_room_operations


def test_rectangular_room_operations_names_and_order():
    ops = rectangular_room_operations(
        origin_x=0,
        origin_y=0,
        origin_z=0,
        width=4000,
        depth=5000,
        height=2400,
        thickness=120,
        name="客厅",
    )
    assert len(ops) == 4
    assert [op["operation_type"] for op in ops] == ["create_wall"] * 4
    assert [op["payload"]["name"] for op in ops] == [
        "客厅_南墙",
        "客厅_东墙",
        "客厅_西墙",
        "客厅_北墙",
    ]
    assert all(op["payload"]["alignment"] == "inner" for op in ops)
    # South/north own corners; east/west butt between them (no centerline gaps).
    assert ops[0]["payload"]["start"] == [0, 0, 0]
    assert ops[0]["payload"]["end"] == [4000, 0, 0]
    assert ops[1]["payload"]["start"] == [4000, 120, 0]
    assert ops[1]["payload"]["end"] == [4000, 4880, 0]
    assert ops[2]["payload"]["start"] == [0, 4880, 0]
    assert ops[2]["payload"]["end"] == [0, 120, 0]
    assert ops[3]["payload"]["start"] == [4000, 5000, 0]
    assert ops[3]["payload"]["end"] == [0, 5000, 0]


def test_rectangular_room_with_door_and_window():
    ops = rectangular_room_operations(
        origin_x=0,
        origin_y=0,
        origin_z=0,
        width=5000,
        depth=5000,
        height=3000,
        thickness=120,
        name="Room",
        include_door=True,
        include_window=True,
        door_height=2100,
        window_height=1200,
        window_sill=900,
    )
    assert len(ops) == 4
    assert ops[0]["operation_type"] == "create_wall_with_openings"
    assert ops[0]["payload"]["openings"][0]["type"] == "door"
    assert ops[0]["payload"]["openings"][0]["opening_id"] == "Room_门"
    assert ops[0]["payload"]["openings"][0]["width"] == 900.0
    assert ops[0]["payload"]["alignment"] == "inner"
    assert ops[1]["operation_type"] == "create_wall"
    assert ops[1]["payload"]["start"] == [5000, 120, 0]
    assert ops[1]["payload"]["end"] == [5000, 4880, 0]
    assert ops[2]["operation_type"] == "create_wall"
    assert ops[3]["operation_type"] == "create_wall_with_openings"
    assert ops[3]["payload"]["openings"][0]["type"] == "window"
    assert ops[3]["payload"]["openings"][0]["opening_id"] == "Room_窗"
    assert ops[3]["payload"]["openings"][0]["sill_height"] == 900.0


def test_rectangular_room_does_not_invent_opening_heights():
    ops = rectangular_room_operations(
        origin_x=0,
        origin_y=0,
        origin_z=0,
        width=5000,
        depth=5000,
        height=3000,
        thickness=120,
        include_door=True,
        include_window=True,
    )
    assert [op["operation_type"] for op in ops] == ["create_wall"] * 4
    assert all("openings" not in op["payload"] for op in ops)


def test_rectangular_room_rejects_tiny_footprint():
    try:
        rectangular_room_operations(
            origin_x=0,
            origin_y=0,
            origin_z=0,
            width=100,
            depth=100,
            height=2400,
            thickness=120,
        )
        assert False, "expected ValueError"
    except ValueError:
        pass


def test_rectangular_room_ignores_center_alignment():
    ops = rectangular_room_operations(
        origin_x=0,
        origin_y=0,
        origin_z=0,
        width=4000,
        depth=4000,
        height=2400,
        thickness=100,
        alignment="center",
    )
    assert all(op["payload"]["alignment"] == "inner" for op in ops)
