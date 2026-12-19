from unittest.mock import Mock

from lean_notebook.interactive import Infoview, RpcExpired, local_edit
from lean_notebook.project import ServerError
from lean_notebook.server import LeanServer


def test_cell_edit_requires_one_local_versioned_range():
    uri = "file:///notebook.lean"
    text = "-- 𝔸\n  simp?"
    span = {"start": {"line": 5, "character": 2}, "end": {"line": 5, "character": 7}}
    change = {"newText": "simp", "range": span}
    doc = {"uri": uri, "version": 7}
    expected = {"title": "Simplify", "from": 8, "to": 13, "insert": "simp"}

    def edit(document=doc, changes=None, **fields):
        return local_edit({
            "title": "Simplify", **fields,
            "edit": {"documentChanges": [{"textDocument": document, "edits": changes or [change]}]},
        }, uri, 7, text, 4)

    assert edit() == expected
    assert edit({**doc, "version": 6}) is None
    assert edit({**doc, "uri": "file:///other.lean"}) is None
    assert edit(changes=[change, change]) is None
    assert edit(changes=[{**change, "annotationId": "confirm"}]) is None
    assert edit(command={"command": "anything"}) is None
    assert edit(disabled={"reason": "stale"}) is None
    assert local_edit({"title": "Simplify", "edit": {"changes": {uri: [change]}}},
                      uri, 7, text, 4) == expected
    assert local_edit({"title": "Simplify", "edit": {"changes": {uri: [change], "other": []}}},
                      uri, 7, text, 4) is None
    for end, line, col in [
        ("start", 3, 1), ("end", 6, 0), ("end", 5, 8), ("start", 4, 4),
        ("start", 5, -1), ("start", 5, 0.5), ("end", 5, 1),
    ]:
        invalid = {**span, end: {"line": line, "character": col}}
        assert edit(changes=[{**change, "range": invalid}]) is None


def test_missing_widget_and_code_action_support_does_not_fail_checks():
    server = Mock(uri="file:///notebook.lean", _diagnostics=[])
    server.infoview = Infoview(server)
    server._request.side_effect = ServerError("unsupported")
    assert LeanServer.proof_details(server, "a", "by", 0, {"line": 0, "character": 2}, ["⊢ True"], None) == {}


def test_widget_restart_invalidates_old_references_and_releases_replaced_goals():
    server = Mock(uri="file:///notebook.lean")
    view = Infoview(server)
    ref = {"p": "42"}
    goals = {"goals": [{"hyps": [], "goalPrefix": "⊢ ", "type": {"tag": [{"info": ref}, {"text": "True"}]}}]}
    server._request.side_effect = [{"sessionId": 1}, goals, RpcExpired(), {"sessionId": 2}, goals]
    try:
        a = view.goals("a", {}, 1, None)
        b = view.goals("b", {}, 1, None)
        assert view.inspect("a", a["token"], 0) is None
        assert view.inspect("b", b["token"], -1) is None
        view.discard("b")
        assert view.inspect("b", b["token"], 0) is None
        server._send.assert_called_once_with(method="$/lean/rpc/release", params={
            "uri": server.uri, "sessionId": 2, "refs": [ref]
        })
    finally:
        view.closed.set()
