"""Optional Lean widget data and local edits for an already checked proof."""

from collections import OrderedDict
from threading import Event, Thread
from uuid import uuid4

from .project import ServerError


class RpcExpired(ServerError):
    """A Lean file worker was replaced, for example after changing imports."""


def _refs(value):
    # The default Lean RPC format represents a remote reference as {"p": "…"}.
    if isinstance(value, dict):
        if value.keys() == {"p"}:
            yield value
        else:
            for child in value.values():
                yield from _refs(child)
    elif isinstance(value, list):
        for child in value:
            yield from _refs(child)


def _expression(tree, refs=None):
    """Preserve nested terms for the view, or strip all markup for a type popup."""
    if "text" in tree:
        return tree["text"]
    if "append" in tree:
        parts = [_expression(child, refs) for child in tree["append"]]
        return "".join(parts) if refs is None else parts
    meta, child = tree["tag"]
    body = _expression(child, refs)
    if refs is None or "info" not in meta:
        return body
    # Never forward Lean's RPC capabilities or accept arbitrary RPC parameters
    # from a notebook. Only these indices can be inspected for this snapshot.
    refs.append(meta["info"])
    return {"index": len(refs) - 1, "body": body}


def _goal(goal, refs):
    hypotheses = []
    for hyp in goal["hyps"]:
        item = {"names": hyp["names"], "type": _expression(hyp["type"], refs)}
        if hyp.get("val") is not None:
            item["value"] = _expression(hyp["val"], refs)
        hypotheses.append(item)
    return {"case": goal.get("userName"), "hypotheses": hypotheses,
            "prefix": goal["goalPrefix"], "target": _expression(goal["type"], refs)}


class Infoview:
    """Keep a bounded set of independent goal snapshots in one Lean RPC session."""

    def __init__(self, server):
        self.server = server
        self.session = None
        self.views = OrderedDict()
        self.closed = Event()
        self._thread = None

    def _notify(self, method, **params):
        self.server._send(method="$/lean/rpc/" + method, params={
            "uri": self.server.uri, "sessionId": self.session, **params,
        })

    def _keep_alive(self):
        # RPC references expire when a writer pauses to read a proof.
        while not self.closed.wait(10):
            with self.server._write_lock:
                if self.closed.is_set() or not self.server._process:
                    return
                if self.views:
                    try:
                        self._notify("keepAlive")
                    except ServerError:
                        return

    def _call(self, location, method, params, cancel=None):
        return self.server._request("$/lean/rpc/call", {
            **location, "sessionId": self.session, "method": "Lean.Widget." + method,
            "params": params,
        }, cancel)

    def discard(self, cell):
        if previous := self.views.pop(cell, None):
            if not self.closed.is_set():
                try:
                    self._notify("release", refs=previous["release"])
                except ServerError:
                    # A dead worker no longer holds any references. Let the
                    # next document query handle restarting it as usual.
                    pass

    def goals(self, cell, position, count, cancel):
        if not count:
            return None
        doc = {"uri": self.server.uri}
        loc = {"textDocument": doc, "position": position}
        if self.session is not None:
            try:
                result = self._call(loc, "getInteractiveGoals", loc, cancel)
            except RpcExpired:
                self.session = None
                self.views.clear()
        if self.session is None:
            self.session = self.server._request("$/lean/rpc/connect", doc, cancel)["sessionId"]
            if self._thread is None:
                self._thread = Thread(target=self._keep_alive, daemon=True)
                self._thread.start()
            result = self._call(loc, "getInteractiveGoals", loc, cancel)

        release = list(_refs(result))
        try:
            if not result or len(result["goals"]) != count:
                return None
            refs = []
            goals = [_goal(g, refs) for g in result["goals"]]
            if len(self.views) >= 16:
                self.discard(next(iter(self.views)))
            token = uuid4().hex
            self.views[cell] = {"token": token, "loc": loc, "refs": refs, "release": release}
            return {"token": token, "goals": goals}
        finally:
            if cell not in self.views and release:
                self._notify("release", refs=release)

    def inspect(self, cell, token, index):
        view = self.views.get(cell)
        if not view or token != view["token"] or not 0 <= index < len(view["refs"]):
            return None
        result = self._call(view["loc"], "InteractiveDiagnostics.infoToInteractive", view["refs"][index])
        try:
            return {k: _expression(result[k]) for k in ("type", "exprExplicit") if result.get(k)}
        finally:
            self._notify("release", refs=list(_refs(result)))


def local_edit(action, uri, version, code, offset):
    """Accept one complete text edit to this cell. Never run commands or partial edits."""
    edit = action.get("edit")
    if (not edit or "disabled" in action or "command" in action
            or not isinstance(action.get("title"), str)):
        return None
    if "documentChanges" in edit and "changes" not in edit:
        changes = edit["documentChanges"]
        if len(changes) != 1 or "textDocument" not in changes[0]:
            return None
        doc = changes[0]["textDocument"]
        if doc.get("uri") != uri or doc.get("version") not in (None, version):
            return None
        edits = changes[0]["edits"]
    elif "documentChanges" not in edit and set(edit.get("changes", {})) == {uri}:
        edits = edit["changes"][uri]
    else:
        return None
    if len(edits) != 1:
        return None
    change = edits[0]
    if "annotationId" in change or not isinstance(change.get("newText"), str):
        return None
    lines = code.split("\n")

    def index(pos):
        if type(pos.get("line")) is not int or type(pos.get("character")) is not int:
            return None
        row, col = pos["line"] - offset, pos["character"]
        if not 0 <= row < len(lines):
            return None
        line = lines[row].encode("utf-16-le")
        # Reject positions between the halves of an astral Unicode character.
        if not 0 <= col <= len(line) // 2 or (col and 0xD8 <= line[2 * col - 1] <= 0xDB):
            return None
        return sum(len(s.encode("utf-16-le")) // 2 + 1 for s in lines[:row]) + col

    start = index(change["range"]["start"])
    end = index(change["range"]["end"])
    if start is None or end is None or start > end:
        return None
    return {"title": action["title"], "from": start, "to": end, "insert": change["newText"]}


def code_actions(server, position, code, offset, cancel):
    doc = {"uri": server.uri}
    # Lean's TryThis provider selects by line. Include suggestions above the
    # cursor, even when it has already moved past the suggested tactic.
    ranges = {position["line"]: {"start": position, "end": position}}
    diagnostics = []
    for d in server._diagnostics:
        line = d["range"]["start"]["line"]
        if line >= offset and 1 not in (d.get("leanTags") or []):
            diagnostics.append(d)
            if len(ranges) < 6:
                ranges.setdefault(line, d["range"])
    actions = []
    for row, span in ranges.items():
        result = server._request("textDocument/codeAction", {
            "textDocument": doc, "range": span,
            "context": {"diagnostics": [d for d in diagnostics if d["range"]["start"]["line"] == row]},
        }, cancel)
        for action in result or []:
            if not action.get("edit") and action.get("data") and not action.get("command"):
                action = server._request("codeAction/resolve", action, cancel)
            item = local_edit(action, server.uri, server._version, code, offset)
            if item and item not in actions:
                actions.append(item)
    return actions
