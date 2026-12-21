"""create_box builds several boxes in one call."""

import json

from mcp_server import server


def _fake_send(sent):
    def send(payload):
        sent.append(payload)
        if payload.get("name") == "坏的":
            return {"error": {"message": "bridge refused"}}
        return {"result": {"status": "success", "entity_ids": [f"e{len(sent)}"]}}

    return send


async def test_single_box_keeps_plain_result(monkeypatch):
    sent = []
    monkeypatch.setattr(server, "_send_box", _fake_send(sent))
    response = await server.create_box(0, 0, 0, 900, 40, 2100, name="门")
    data = json.loads(response.text)
    assert data["status"] == "success"
    assert data["entity_ids"] == ["e1"]
    assert sent == [{"corner": [0.0, 0.0, 0.0], "width": 900.0, "depth": 40.0, "height": 2100.0, "name": "门"}]


async def test_extra_boxes_are_built_in_the_same_call(monkeypatch):
    sent = []
    monkeypatch.setattr(server, "_send_box", _fake_send(sent))
    response = await server.create_box(
        0, 0, 0, 900, 40, 2100,
        name="门",
        boxes=[
            {"corner_x": -30, "corner_y": -10, "corner_z": 0, "width": 960, "depth": 60, "height": 2130, "name": "门套"},
            {"corner_x": 800, "corner_y": 40, "corner_z": 1000, "width": 30, "depth": 60, "height": 120, "name": "坏的"},
            {"corner_x": 1, "name": "缺尺寸"},
        ],
    )
    data = json.loads(response.text)
    assert data["status"] == "partial"
    assert data["created"] == 2
    assert data["failed"] == 2
    assert [item["box"] for item in data["boxes"]] == ["门", "门套", "坏的", "缺尺寸"]
    assert data["boxes"][2]["message"] == "bridge refused"
    assert len(sent) == 3
