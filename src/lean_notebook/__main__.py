"""Jupyter entry point. The kernel owns one Lean session per notebook."""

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

    async def do_execute(self, code, silent, store_history=True, user_expressions=None,
                         allow_stdin=False, *, cell_meta=None, cell_id=None):
        metadata = cell_meta or {}
        self.lean.discard_deleted(metadata.get("deletedCells", []))
        try:
            cursor = len(code) if metadata.get("leanProof") else None
            result = self.lean.check(code, cell_id, cursor=cursor)
            text = result.text()
            failed = result.failed
        except (ServerError, OSError, KeyboardInterrupt) as exc:
            text = str(exc) or "Lean interrupted"
            failed = True

        if failed:
            error = {"ename": "LeanError", "evalue": text, "traceback": [text]}
            if not silent:
                self.send_response(self.iopub_socket, "error", error)
            return {"status": "error", "execution_count": self.execution_count, **error}

        if text and not silent:
            self.send_response(self.iopub_socket, "stream", {"name": "stdout", "text": text + "\n"})
        return {"status": "ok", "execution_count": self.execution_count,
                "payload": [], "user_expressions": {}}

    async def do_inspect(self, code, cursor_pos, detail_level=0, omit_sections=()):
        # Only explicit live proof requests should elaborate edits. A generic
        # tooltip request must not evaluate arbitrary unexecuted notebook code.
        cell_id = self.get_parent()["content"].get("lean_cell_id")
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
        return {"status": "ok", "restart": restart}


if __name__ == "__main__":
    IPKernelApp.launch_instance(kernel_class=LeanKernel)
