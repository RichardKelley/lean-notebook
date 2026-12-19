"""A single, incremental Lean document over the language server's stdio channel."""

from collections import deque
import json
import math
import os
from pathlib import Path
from queue import Empty, Queue
import signal
import subprocess
from threading import Event, RLock, Thread
from time import monotonic
from typing import BinaryIO

from .interactive import Infoview, RpcExpired, code_actions
from .project import Project, ServerError


class ServerStopped(ServerError):
    """A check cannot proceed, even if it was requesting optional metadata."""


def _timeout() -> float:
    try:
        seconds = float(os.environ.get("LEAN_NOTEBOOK_TIMEOUT", "90"))
        if math.isfinite(seconds) and seconds > 0:
            return seconds
    except ValueError:
        pass
    raise ServerError("Set LEAN_NOTEBOOK_TIMEOUT to a positive number of seconds "
                      "or unset it for the 90-second default, then restart the kernel.")


class Superseded(Exception):
    """An editor request has been replaced. Keep the Lean process alive."""


def _read_messages(stream: BinaryIO, inbox: Queue) -> None:
    # Lean can also send notifications while the kernel is idle. Drain stdout
    # continuously, leaving the shell thread free to time out or be interrupted.
    try:
        while True:
            headers = {}
            while (line := stream.readline()) not in (b"\r\n", b"\n"):
                if not line:
                    raise EOFError("Lean closed its output stream.")
                key, value = line.split(b":", 1)
                headers[key.lower()] = value
            body = stream.read(int(headers[b"content-length"]))
            inbox.put(json.loads(body))
    except (EOFError, OSError, ValueError, KeyError) as exc:
        inbox.put(ServerStopped(str(exc)))


def _read_errors(stream: BinaryIO, errors: deque[str]) -> None:
    # Lake reports configuration failures on stderr. Drain it independently
    # so a verbose build cannot stall the server or fill the notebook output.
    for line in stream:
        errors.append(line.decode(errors="replace").rstrip()[-500:])


class LeanServer:
    def __init__(self):
        self.project = Project.discover(Path.cwd())
        self.uri = (self.project.directory / "Notebook.lean").as_uri()
        self.version: str | None = None
        self._process = None
        self._write_lock = RLock()
        self._request_id = 0
        self.infoview = None

    def _start(self):
        if self.infoview:
            self.infoview.closed.set()
        self.infoview = Infoview(self)
        self.timeout = _timeout()
        self.version = self.project.version(self.timeout)
        command = self.project.command
        try:
            self._process = subprocess.Popen(
                command, cwd=self.project.root,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                # Jupyter interrupts the kernel's process group before shutdown.
                # Let the kernel close Lean and its worker together over LSP.
                start_new_session=os.name == "posix",
            )
        except OSError as exc:
            raise ServerError(f"Could not start {command[0]} in {self.project.root}. "
                              f"Check `{command[0]} --version` and PATH, then restart JupyterLab.") from exc
        self._inbox = Queue()
        self._errors = deque(maxlen=8)
        Thread(target=_read_errors, args=(self._process.stderr, self._errors), daemon=True).start()
        Thread(target=_read_messages, args=(self._process.stdout, self._inbox), daemon=True).start()
        self._version = 0
        self._source = None
        self._checked = False
        self._diagnostics = []
        self._request("initialize", {
            "processId": os.getpid(),
            "rootUri": self.project.root.as_uri(),
            "capabilities": {},
        })
        self._send(method="initialized", params={})

    def _exit_error(self, method: str, cause: Exception) -> ServerStopped:
        detail = "\n".join(self._errors)
        return ServerStopped(f"Lean {self.version} server exited during {method}. "
                             f"Check the toolchain in {self.project.root} and rerun the cell.\n"
                             f"{detail or cause}")

    def _send(self, **message):
        body = json.dumps({"jsonrpc": "2.0", **message}, ensure_ascii=False).encode()
        with self._write_lock:
            if self._process is None:
                raise ServerStopped("Lean server closed. Rerun the cell to restart Lean.")
            stream = self._process.stdin
            try:
                stream.write(f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
                stream.flush()
            except (OSError, ValueError) as exc:
                raise self._exit_error(message.get("method", "a request"), exc) from exc

    def _request(self, method, params, cancel: Event | None = None):
        if cancel is not None and cancel.is_set():
            raise Superseded
        self._request_id += 1
        self._send(method=method, params=params, id=self._request_id)
        deadline = monotonic() + self.timeout
        while True:
            # Lean may finish a cancelled request asynchronously. The ID and
            # document version checks below keep late replies out of new work.
            if cancel is not None and cancel.is_set():
                self._send(method="$/cancelRequest", params={"id": self._request_id})
                raise Superseded
            remaining = deadline - monotonic()
            if remaining <= 0:
                self.close()
                raise ServerStopped(f"Lean timed out after {self.timeout:g} seconds ({method}). "
                                    "Increase LEAN_NOTEBOOK_TIMEOUT before starting JupyterLab "
                                    "for slow imports or proofs, then retry.")
            try:
                # Bounded waits also let Jupyter interrupts reach the main
                # thread on platforms where a blocking queue masks SIGINT.
                msg = self._inbox.get(timeout=min(remaining, 0.025 if cancel is not None else 0.1))
            except Empty:
                continue
            if isinstance(msg, ServerError):
                self.close()
                raise self._exit_error(method, msg) from msg
            if "method" in msg:
                if "id" in msg:
                    # Server-initiated registration and UI refresh requests.
                    self._send(id=msg["id"], result=None)
                elif msg["method"] == "textDocument/publishDiagnostics":
                    report = msg["params"]
                    if report["uri"] == self.uri and report.get("version") == self._version:
                        self._diagnostics = report["diagnostics"]
            elif msg.get("id") == self._request_id:
                if "error" in msg:
                    if msg["error"].get("code") == -32900:
                        raise RpcExpired(msg["error"]["message"])
                    if msg["error"].get("code") == -32601:
                        raise ServerError(self._unsupported(method))
                    raise ServerError(msg["error"]["message"])
                return msg["result"]

    def _unsupported(self, method: str) -> str:
        return (f"Lean {self.version} does not support the required {method} request. "
                "Check the project's lean-toolchain, use a compatible Lean 4 version "
                "and restart the kernel.")

    def _update(self, source: str):
        if self._source == source:
            return
        self._version += 1
        doc = {"uri": self.uri, "version": self._version}
        self._diagnostics = []
        if self._source is None:
            self._send(method="textDocument/didOpen", params={
                "textDocument": {**doc, "languageId": "lean4", "text": source}
            })
        else:
            self._send(method="textDocument/didChange", params={
                "textDocument": doc, "contentChanges": [{"text": source}]
            })
        # Cancelling the wait doesn't undo didOpen/didChange. A cursor move
        # in the same source can wait again without replaying any commands.
        self._source = source
        self._checked = False

    def _query(self, source: str, method: str, position: dict | None, cancel: Event | None,
               *, rerun_from: str | None = None):
        try:
            if self._process is None or self._process.poll() is not None:
                self._start()
            if cancel is not None and cancel.is_set():
                raise Superseded
            # Lean caches an unchanged command, even across explicit runs.
            # Withdraw the old evaluation before submitting it again.
            if rerun_from is not None and self._source and self._source.startswith(rerun_from):
                self._update(rerun_from)
            self._update(source)
            if not self._checked:
                doc = {"uri": self.uri, "version": self._version}
                self._request("textDocument/waitForDiagnostics", doc, cancel)
                self._checked = True
            if position is not None:
                return self._request(method, {
                    "textDocument": {"uri": self.uri}, "position": position,
                }, cancel)
        except (ServerError, OSError, KeyboardInterrupt):
            # The next check rebuilds the document from committed cells.
            self.close()
            raise

    def check(self, source: str, position: dict | None, cancel: Event | None = None,
              *, rerun_from: str | None = None):
        goal = self._query(source, "$/lean/plainGoal", position, cancel, rerun_from=rerun_from)
        if goal is None:
            return self._diagnostics, None
        if not isinstance(goal, dict) or not isinstance(goal.get("goals"), list) or not all(
            isinstance(g, str) for g in goal["goals"]
        ):
            raise ServerError(self._unsupported("$/lean/plainGoal"))
        return self._diagnostics, goal["goals"]

    def proof_details(self, cell, code, offset, position, goals, cancel):
        # Both capabilities are optional. Keep plain goals/diagnostics even
        # with a Lean version or project that doesn't provide one of them.
        details = {}
        for name, query in (
            ("interactive", lambda: self.infoview.goals(cell, position, len(goals or []), cancel)),
            ("actions", lambda: code_actions(self, position, code, offset, cancel)),
        ):
            try:
                if result := query():
                    details[name] = result
            except ServerStopped:
                raise
            except (ServerError, KeyError, TypeError, ValueError, AttributeError):
                pass
        return details

    def inspect_term(self, cell, token, index):
        if (self.infoview and self._process and self._process.poll() is None
                and isinstance(cell, str) and isinstance(token, str) and type(index) is int):
            try:
                return self.infoview.inspect(cell, token, index)
            except (ServerError, KeyError, TypeError, ValueError, AttributeError):
                return None

    def symbols(self, cancel: Event | None = None) -> list[dict]:
        def walk(symbols):
            for symbol in symbols:
                yield symbol
                yield from walk(symbol.get("children", []))

        symbols = self._request("textDocument/documentSymbol", {
            "textDocument": {"uri": self.uri},
        }, cancel) or []
        return list(walk(symbols))

    def reference_lines(self, position: dict, cancel: Event | None) -> set[int]:
        # Highlights resolve uses of this exact declaration in the current
        # document, including qualified names and excluding shadowing locals.
        highlights = self._request("textDocument/documentHighlight", {
            "textDocument": {"uri": self.uri}, "position": position,
        }, cancel)
        return {h["range"]["start"]["line"] for h in highlights or []}

    def command_ranges(self) -> tuple[list[dict], list[dict]]:
        # Lean reports the first and last source line of each multiline
        # command. This reads the checked syntax without elaborating it again.
        params = {"textDocument": {"uri": self.uri}}
        return self._request("textDocument/foldingRange", params), self.symbols()

    def complete(self, source: str, position: dict, cancel: Event | None = None) -> list[dict]:
        result = self._query(source, "textDocument/completion", position, cancel)
        return result.get("items", []) if isinstance(result, dict) else result or []

    def hover(self, source: str, position: dict, *, committed: bool) -> str | None:
        # Never go through _query: starting Lean or changing the document
        # would elaborate code (including #eval) just by moving the pointer.
        if self._process is None or self._process.poll() is not None or not self._checked:
            return None
        # Earlier committed cells remain in the document, separated by a
        # blank line. A draft must match the entire checked document.
        if self._source != source and not (committed and self._source.startswith(source + "\n")):
            return None
        result = self._request("textDocument/hover", {
            "textDocument": {"uri": self.uri}, "position": position,
        })
        if not result:
            return None
        contents = result["contents"]
        return contents.get("value") if isinstance(contents, dict) else contents

    def close(self):
        # An interrupted check and Jupyter's control thread can both call close.
        with self._write_lock:
            if self.infoview:
                self.infoview.closed.set()
            process = self._process
            if process is None:
                return
            try:
                if process.poll() is not None:
                    return
                self._send(method="shutdown", id=self._request_id + 1, params=None)
                self._send(method="exit", params=None)
                process.stdin.close()
                process.wait(timeout=1)
            except (OSError, ServerStopped, subprocess.TimeoutExpired):
                # lake serve owns a Lean server and its file workers. The
                # private process group excludes the notebook kernel itself.
                if os.name == "posix" and process.poll() is None:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except (PermissionError, ProcessLookupError):
                        process.kill()
                else:
                    process.kill()
                process.wait()
            finally:
                self._process = None
