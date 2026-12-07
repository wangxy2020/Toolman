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
        "客厅_South",
        "客厅_East",
        "客厅_North",
        "客厅_West",
    ]
    assert ops[0]["payload"]["start"] == [0, 0, 0]
    assert ops[0]["payload"]["end"] == [4000, 0, 0]
    assert ops[1]["payload"]["end"] == [4000, 5000, 0]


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
