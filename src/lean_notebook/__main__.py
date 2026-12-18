"""Jupyter entry point. The kernel owns one Lean session per notebook."""

from threading import Event, current_thread

from ipykernel.kernelapp import IPKernelApp
from ipykernel.kernelbase import Kernel

from .server import ServerError
from .session import Session


class LeanKernel(Kernel):
    implementation = "lean-proof-notebook"
    implementation_version = "0.1.0"
    language_info = {
        "name": "lean", "version": "4", "mimetype": "text/x-lean",
        "file_extension": ".lean", "pygments_lexer": "lean4",
    }
    banner = "Lean 4 • Live proof cells"

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.lean = Session()

    def init_metadata(self, parent):
        metadata = super().init_metadata(parent)
        metadata["_lean_before"] = tuple(self.lean.cells)
        return metadata

    def finish_metadata(self, parent, metadata, reply_content):
        # Keep editor annotations out of saved notebook outputs.
        diagnostics = reply_content.pop("_lean_diagnostics", None)
        if diagnostics:
            metadata["leanDiagnostics"] = diagnostics
        # An earlier edit or deletion can drop later declarations. Notify their
        # live panels without evaluating any more Lean code.
        before = metadata.pop("_lean_before", ())
        invalidated = [key for key in before if key not in self.lean.cells]
        if invalidated:
            metadata["leanInvalidated"] = invalidated
        return super().finish_metadata(parent, metadata, reply_content)

    async def do_execute(self, code, silent, store_history=True, user_expressions=None,
                         allow_stdin=False, *, cell_meta=None, cell_id=None):
        metadata = cell_meta or {}
        self.lean.discard_deleted(metadata.get("deletedCells", []))
        diagnostics = []
        try:
            cursor = len(code) if metadata.get("leanProof") else None
            result = self.lean.check(code, cell_id, cursor=cursor)
            text = result.text()
            failed = result.failed
            diagnostics = [m for m in result.messages if m["severity"] in (1, 2)]
        except (ServerError, OSError, KeyboardInterrupt) as exc:
            text = str(exc) or "Lean interrupted"
            failed = True

        reply = {"execution_count": self.execution_count, "_lean_diagnostics": diagnostics}
        if failed:
            error = {"ename": "LeanError", "evalue": text, "traceback": [text]}
            if not silent:
                self.send_response(self.iopub_socket, "error", error)
            return {**reply, "status": "error", **error}

        if text and not silent:
            self.send_response(self.iopub_socket, "stream", {"name": "stdout", "text": text + "\n"})
        return {**reply, "status": "ok", "payload": [], "user_expressions": {}}

    async def do_complete(self, code, cursor_pos):
        parent = self.get_parent()
        content = parent["content"]
        cell_id = content.get("lean_cell_id") or parent["metadata"].get("cellId")
        try:
            start, end, items = self.lean.complete(
                code, cell_id, cursor_pos,
                names_only=not cell_id or content.get("lean_names_only", False),
            )
        except (ServerError, OSError, KeyboardInterrupt):
            # An interrupted completion shouldn't turn into a cell error.
            start = end = cursor_pos
            items = {}
        return {
            "status": "ok", "matches": list(items), "cursor_start": start, "cursor_end": end,
            "metadata": {"leanKinds": list(items.values())},
        }

    async def do_inspect(self, code, cursor_pos, detail_level=0, omit_sections=()):
        content = self.get_parent()["content"]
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

        try:
            result = self.lean.check(code, cell_id, preview=True, cursor=cursor_pos)
            data = {
                "goals": result.goals,
                "messages": result.messages,
                "committed": self.lean.cells.get(cell_id) == code,
            }
        except (ServerError, OSError, KeyboardInterrupt) as exc:
            data = {"error": str(exc) or "Lean interrupted"}
        return {"status": "ok", "found": True, "metadata": {},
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
