"""Jupyter entry point. The kernel owns one Lean session per notebook."""

from contextlib import contextmanager
from dataclasses import dataclass, field
from importlib.metadata import version
from threading import Event, Lock, current_thread

from ipykernel.kernelapp import IPKernelApp
from ipykernel.kernelbase import Kernel

from .server import ServerError, Superseded
from .session import Session


@dataclass
class Draft:
    msg_id: str
    code: str
    cancelled: Event = field(default_factory=Event)


class LeanKernel(Kernel):
    implementation = "lean-notebook"
    implementation_version = version(implementation)
    language_info = {
        "name": "lean", "version": "4", "mimetype": "text/x-lean",
        "file_extension": ".lean", "pygments_lexer": "lean4",
    }
    banner = "Lean 4 • Live proof cells"

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.lean = Session()
        self._draft_lock = Lock()
        self._drafts: dict[tuple[str, str, str], Draft] = {}

    @property
    def kernel_info(self):
        info = super().kernel_info
        # Querying kernel info (including opening a notebook) is passive.
        if active := self.lean.server.version:
            info["language_info"] = {**self.language_info, "version": active}
            info["banner"] = f"Lean {active} • Live proof cells"
        return info

    def _failure(self, exc):
        if isinstance(exc, KeyboardInterrupt):
            self.lean.server.close()
            return "Lean check cancelled. Previous successful declarations are still available."
        return str(exc) or "Lean check failed."

    async def shell_channel_thread_main(self, msg):
        # ipykernel 7 receives messages here even while the shell is blocked
        # in Lean. Peek at the signed envelope without consuming it. Leave
        # dispatch, execution order and all replies to the usual shell loop.
        try:
            _, frames = self.session.feed_identities(msg, copy=False)
            parent = self.session.deserialize(frames, content=False, copy=False)
            kind = parent["msg_type"]
            if kind in ("inspect_request", "complete_request"):
                content = self.session.unpack(parent["content"])
                if cell := content.get("lean_cell_id"):
                    self._supersede(parent, cell, content["code"])
            elif kind == "execute_request" and (cell := parent["metadata"].get("cellId")):
                self._supersede(parent, cell, None)
        except Exception:
            # The normal dispatcher validates and logs malformed requests.
            self.log.debug("Unable to inspect incoming request", exc_info=True)
        await super().shell_channel_thread_main(msg)

    def _supersede(self, parent, cell, code):
        client = parent["header"]["session"]
        kind = parent["msg_type"]
        with self._draft_lock:
            for request in ("inspect_request", "complete_request"):
                old = self._drafts.get((client, cell, request))
                # A completion and a goal query can share the same document.
                if old and (kind == request or code != old.code):
                    old.cancelled.set()
            if code is not None:
                self._drafts[client, cell, kind] = Draft(parent["msg_id"], code)

    @contextmanager
    def _draft(self, parent):
        key = (parent["header"]["session"], parent["content"].get("lean_cell_id"), parent["msg_type"])
        with self._draft_lock:
            draft = self._drafts.get(key)
        if draft is None:
            # An ordinary completion, or a client without a shell receiver thread.
            yield None
            return
        if draft.msg_id != parent["msg_id"]:
            raise Superseded
        try:
            if draft.cancelled.is_set():
                raise Superseded
            yield draft.cancelled
        finally:
            with self._draft_lock:
                if self._drafts.get(key) is draft:
                    del self._drafts[key]

    def init_metadata(self, parent):
        metadata = super().init_metadata(parent)
        metadata["_lean_before"] = tuple(self.lean.cells)
        return metadata

    def finish_metadata(self, parent, metadata, reply_content):
        if self.lean.server.version:
            metadata["leanVersion"] = self.lean.server.version
        # Keep editor annotations out of saved notebook outputs.
        dependencies = reply_content.pop("_lean_dependencies", None)
        if dependencies is not None:
            metadata["leanDependencies"] = dependencies
        diagnostics = reply_content.pop("_lean_diagnostics", None)
        if diagnostics:
            metadata["leanDiagnostics"] = diagnostics
        if state := reply_content.pop("_lean_proof_state", None):
            metadata["leanProofState"] = state
        if rebuilt := reply_content.pop("_lean_rebuild", None):
            metadata["leanRebuild"] = rebuilt
        # A changed declaration can invalidate dependent cells. Notify their
        # live panels without evaluating any more Lean code.
        before = metadata.pop("_lean_before", ())
        invalidated = [key for key in before if key not in self.lean.cells]
        if invalidated:
            metadata["leanInvalidated"] = invalidated
        return super().finish_metadata(parent, metadata, reply_content)

    async def do_execute(self, code, silent, store_history=True, user_expressions=None,
                         allow_stdin=False, *, cell_meta=None, cell_id=None):
        metadata = cell_meta or {}
        # Rebuilds use a silent, empty execute request. A kernel without this
        # protocol must never mistake the source for an ordinary evaluation.
        rebuild = metadata.get("leanRebuild")
        if silent and not code and isinstance(rebuild, dict):
            return self._rebuild(rebuild)
        # Deletion retires hints about missing names, never committed state.
        self.lean.forget_pending(metadata.get("deletedCells", []))
        diagnostics = []
        dependencies = None
        pending = None
        try:
            proof = metadata.get("leanProof") is True
            result = self.lean.check(code, cell_id, proof=proof, cursor=len(code) if proof else None,
                                     first=metadata.get("leanFirstCell"))
            text = result.text()
            dependencies = result.dependencies
            failed = result.failed
            pending = result.pending
            diagnostics = [m for m in result.messages
                           if m["severity"] == 2 or (m["severity"] == 1 and not pending)]
        except (ServerError, OSError, KeyboardInterrupt) as exc:
            text = self._failure(exc)
            failed = True

        reply = {"execution_count": self.execution_count, "_lean_diagnostics": diagnostics,
                 "_lean_dependencies": dependencies}
        if pending:
            # Jupyter aborts queued cells on an error reply. Publish the
            # unfinished state as a saved output and leave the queue intact.
            reply["_lean_proof_state"] = pending
            if not silent:
                self.send_response(self.iopub_socket, "display_data", {
                    "data": {"text/plain": text}, "metadata": {"leanProofState": pending},
                })
        elif failed:
            error = {"ename": "LeanError", "evalue": text, "traceback": [text]}
            if not silent:
                self.send_response(self.iopub_socket, "error", error)
            return {**reply, "status": "error", **error}

        elif text and not silent:
            self.send_response(self.iopub_socket, "stream", {"name": "stdout", "text": text + "\n"})
        return {**reply, "status": "ok", "payload": [], "user_expressions": {}}

    def _rebuild(self, request):
        reply = {"execution_count": self.execution_count}
        try:
            key, source = request.get("id"), request.get("source")
            if not isinstance(key, str) or not key or not isinstance(source, str):
                raise ServerError("Missing cell ID or source for Lean context rebuild.")
            result = self.lean.rebuild(key, source, request.get("proof") is True, first=request.get("first"))
            if result is not None and result.failed:
                raise ServerError(result.text())
        except (ServerError, OSError, KeyboardInterrupt) as exc:
            text = self._failure(exc)
            return {**reply, "status": "error", "ename": "LeanError", "evalue": text, "traceback": [text]}
        return {**reply, "status": "ok", "payload": [], "user_expressions": {},
                "_lean_rebuild": "skipped" if result is None else "restored",
                "_lean_dependencies": result.dependencies if result else ()}

    async def do_complete(self, code, cursor_pos):
        parent = self.get_parent()
        content = parent["content"]
        cell_id = content.get("lean_cell_id") or parent["metadata"].get("cellId")
        try:
            with self._draft(parent) as cancel:
                start, end, items = self.lean.complete(
                    code, cell_id, cursor_pos, cancel=cancel,
                    names_only=not cell_id or content.get("lean_names_only", False),
                )
        except (Superseded, ServerError, OSError, KeyboardInterrupt):
            # An interrupted completion shouldn't turn into a cell error.
            start = end = cursor_pos
            items = {}
        return {
            "status": "ok", "matches": list(items), "cursor_start": start, "cursor_end": end,
            "metadata": {"leanKinds": list(items.values())},
        }

    async def do_inspect(self, code, cursor_pos, detail_level=0, omit_sections=()):
        parent = self.get_parent()
        content = parent["content"]
        if isinstance(term := content.get("lean_goal_info"), dict):
            # Only inspect a reference from an existing live goal. This request
            # must never update the Lean file or elaborate a notebook cell.
            try:
                info = self.lean.server.inspect_term(term.get("cell"), term.get("token"), term.get("index"))
            except (OSError, KeyboardInterrupt):
                info = None
            return {"status": "ok", "found": bool(info), "data": {},
                    "metadata": {"leanGoalInfo": info}}
        if isinstance(keys := content.get("lean_context"), list):
            # Reopening a tab can reconnect to a running kernel. Read its
            # existing declarations without starting Lean or checking source.
            cells = self.lean.cells
            current = [[key, cells[key].source, cells[key].dependencies]
                       for key in keys if isinstance(key, str) and key in cells]
            return {"status": "ok", "found": True, "data": {}, "metadata": {"leanContext": current}}
        hover_id = content.get("lean_hover_id")
        if hover_id:
            try:
                text = self.lean.hover(code, hover_id, cursor_pos)
            except (ServerError, OSError, KeyboardInterrupt):
                text = None
            return {"status": "ok", "found": bool(text), "metadata": {},
                    "data": {"text/markdown": text} if text else {}}

        # Only explicit live proof requests should elaborate edits. A generic
        # tooltip request must not evaluate arbitrary unexecuted notebook code.
        cell_id = content.get("lean_cell_id")
        if not cell_id:
            return {"status": "ok", "found": False, "data": {}, "metadata": {}}

        metadata = {}
        try:
            with self._draft(parent) as cancel:
                result = self.lean.check(code, cell_id, preview=True, cursor=cursor_pos, cancel=cancel,
                                         first=content.get("lean_first_cell"),
                                         interactive=content.get("lean_interactive") is True)
            metadata["leanDependencies"] = result.dependencies
            metadata["leanVersion"] = self.lean.server.version
            data = {
                **(result.details or {}),
                "goals": result.goals,
                "messages": result.messages,
                "committed": self.lean.committed(cell_id, code),
            }
            if self.lean.needs_run(cell_id):
                data["needsRun"] = True
            if result.manual:
                data["manual"] = result.manual
            if result.blocked_by:
                data["blockedBy"] = result.blocked_by
        except Superseded:
            return {"status": "ok", "found": False, "data": {}, "metadata": {}}
        except (ServerError, OSError, KeyboardInterrupt) as exc:
            data = {"error": self._failure(exc)}
        return {"status": "ok", "found": True, "metadata": metadata,
                "data": {"application/vnd.lean.proof+json": data}}

    async def do_shutdown(self, restart):
        self.lean.server.close()
        if current_thread() is self.control_thread:
            # Let an interrupted cell send its reply before ipykernel closes
            # the shell socket. The shell loop is free once dispatch returns.
            idle = Event()
            self.io_loop.add_callback(idle.set)
            idle.wait(timeout=1)
        return {"status": "ok", "restart": restart}


if __name__ == "__main__":
    app = IPKernelApp.instance(kernel_class=LeanKernel)
    app.initialize()
    app.start()
    # The shutdown handler can still be flushing output after the main loop
    # stops. Let it finish before ipykernel's exit hook stops the IOPub thread.
    if app.control_thread is not None:
        app.control_thread.join(timeout=1)
