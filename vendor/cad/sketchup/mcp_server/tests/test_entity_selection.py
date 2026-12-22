import asyncio
import json

from mcp_server import server
from mcp_server.tools import entity_ops


def _run(coro):
    return json.loads(asyncio.run(coro).text)


def test_create_group_selects_direct_contents_of_parent(monkeypatch):
    sent = []

    def fake_send(operation_type, payload):
        sent.append((operation_type, payload))
        if operation_type == "query_entities":
            return {"entities": [{"entityID": "11", "name": "墙_1", "parent": "01_结构"}, {"entityID": "12", "name": "墙_2", "parent": "01_结构"}]}
        return {"status": "success", "entity_ids": ["99"], "parent": "01_结构"}

    monkeypatch.setattr(entity_ops, "_send_operation", fake_send)
    result = _run(server.create_group(name="013_墙", parent_id="10869", name_contains="墙"))

    query = sent[0][1]
    assert query["parent_id"] == "10869"
    assert query["recursive"] is False
    assert query["name_contains"] == "墙"
    assert sent[1] == ("create_group", {"entity_ids": ["11", "12"], "name": "013_墙"})
    assert result["selected_ids"] == ["11", "12"]
    assert result["selected_names"] == ["墙_1", "墙_2"]


def test_explicit_ids_skip_the_selection_query(monkeypatch):
    sent = []

    def fake_send(operation_type, payload):
        sent.append(operation_type)
        return {"status": "success", "entity_ids": payload["entity_ids"]}

    monkeypatch.setattr(entity_ops, "_send_operation", fake_send)
    result = _run(server.delete_entity(entity_ids=["5"], parent_id="1"))

    assert sent == ["delete_entity"]
    assert "selected_ids" not in result


def test_ids_together_with_filters_is_an_error(monkeypatch):
    monkeypatch.setattr(entity_ops, "_send_operation", lambda *_: {})
    result = _run(server.create_group(name="013_墙", entity_ids=["1", "2"], parent_id="10869", name_contains="墙"))

    assert result["status"] == "error"
    assert "not both" in result["message"]


def test_parent_given_by_name_resolves_to_its_id(monkeypatch):
    sent = []

    def fake_send(operation_type, payload):
        sent.append((operation_type, payload))
        if operation_type == "resolve_entities":
            return {"entities": [{"entityID": "10869", "name": "01_结构"}, {"entityID": "7", "name": "01_结构_旧"}]}
        if operation_type == "query_entities":
            return {"entities": [{"entityID": "11", "parent": "01_结构"}]}
        return {"status": "success"}

    monkeypatch.setattr(entity_ops, "_send_operation", fake_send)
    _run(server.create_group(name="013_墙", parent_id="01_结构", name_contains="墙"))

    assert sent[1][1]["parent_id"] == "10869"
    assert sent[2] == ("create_group", {"entity_ids": ["11"], "name": "013_墙"})


def test_unknown_parent_name_is_an_error(monkeypatch):
    monkeypatch.setattr(entity_ops, "_send_operation", lambda *_: {"entities": []})
    result = _run(server.query_entities(parent_id="99_不存在"))

    assert result["status"] == "error"
    assert "99_不存在" in result["message"]


def test_empty_selection_is_an_error_naming_the_filters(monkeypatch):
    monkeypatch.setattr(entity_ops, "_send_operation", lambda *_: {"entities": []})
    result = _run(server.set_layer(layer="Walls", parent_id="10869", name_contains="柱"))

    assert result["status"] == "error"
    assert "10869" in result["message"] and "柱" in result["message"]


def test_no_ids_and_no_filters_is_an_error(monkeypatch):
    monkeypatch.setattr(entity_ops, "_send_operation", lambda *_: {})
    result = _run(server.move_into_group(target_id="1"))

    assert result["status"] == "error"
    assert "entity_ids" in result["message"]


def test_parent_alone_is_refused_without_all_contents(monkeypatch):
    def fake_send(operation_type, payload):
        raise AssertionError(f"must not reach SketchUp: {operation_type}")

    monkeypatch.setattr(entity_ops, "_send_operation", fake_send)
    for coro in (
        server.create_group(name="吊顶_011", parent_id="10869"),
        server.delete_entity(parent_id="10869"),
        server.set_layer(layer="Walls", parent_id="10869"),
        server.move_into_group(target_id="1", parent_id="10869"),
    ):
        result = _run(coro)
        assert result["status"] == "error"
        assert "all_contents" in result["message"]


def test_parent_alone_with_all_contents_takes_everything(monkeypatch):
    sent = []

    def fake_send(operation_type, payload):
        sent.append((operation_type, payload))
        if operation_type == "query_entities":
            return {"entities": [{"entityID": "11", "name": "墙_1", "parent": "01_结构"}, {"entityID": "12", "name": "地面_1", "parent": "01_结构"}]}
        return {"status": "success", "entity_ids": ["99"]}

    monkeypatch.setattr(entity_ops, "_send_operation", fake_send)
    result = _run(server.create_group(name="全部", parent_id="10869", all_contents=True))

    assert sent[-1] == ("create_group", {"entity_ids": ["11", "12"], "name": "全部"})
    assert result["selected_ids"] == ["11", "12"]


def test_a_bridge_that_ignores_parent_id_is_reported(monkeypatch):
    def fake_send(operation_type, payload):
        if operation_type == "query_entities":
            return {"entities": [{"entityID": "10869", "name": "01_结构"}]}
        raise AssertionError("must not group top-level entities")

    monkeypatch.setattr(entity_ops, "_send_operation", fake_send)
    result = _run(server.create_group(name="013_墙", parent_id="10869", layer="Layer0"))

    assert result["status"] == "error"
    assert "restart SketchUp" in result["message"]
