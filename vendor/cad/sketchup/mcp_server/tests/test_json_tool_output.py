"""MCP primitive tools return JSON objects, including failures."""

import asyncio
import json

from mcp_server import server


class _Bridge:
    def connect(self):
        return None

    def disconnect(self):
        return None

    def send(self, _request):
        return {"result": {"scene_info": {"entity_count": 2, "layers": ["Walls"]}}}


def test_get_scene_info_returns_json(monkeypatch):
    monkeypatch.setattr(server, "SocketBridge", _Bridge)
    content = asyncio.run(server.get_scene_info())
    data = json.loads(content.text)
    assert data["status"] == "ok"
    assert data["entity_count"] == 2


def test_get_scene_info_error_is_json(monkeypatch):
    class Broken(_Bridge):
        def send(self, _request):
            return {"error": {"message": "bridge down"}}

    monkeypatch.setattr(server, "SocketBridge", Broken)
    content = asyncio.run(server.get_scene_info())
    data = json.loads(content.text)
    assert data["status"] == "error"
    assert "bridge down" in data["message"]
