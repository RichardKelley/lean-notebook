"""A single, incremental Lean document over the language server's stdio channel."""

import json
import os
from pathlib import Path
from queue import Empty, Queue
import subprocess
from threading import RLock, Thread
from time import monotonic
from typing import BinaryIO


class ServerError(Exception):
    pass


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
        inbox.put(ServerError(str(exc)))


class LeanServer:
    def __init__(self):
        self.uri = (Path.cwd() / "Notebook.lean").as_uri()
        self._process = None
        self._write_lock = RLock()
        self._request_id = 0

    def _start(self):
        try:
            self._process = subprocess.Popen(
                ["lean", "--server", "-Dserver.reportDelayMs=0"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                # Jupyter interrupts the kernel's process group before shutdown.
                # Let the kernel close Lean and its worker together over LSP.
                start_new_session=os.name == "posix",
            )
        except FileNotFoundError as exc:
            raise ServerError("Install Lean 4 and put lean on PATH, then restart JupyterLab.") from exc
        self._inbox = Queue()
        Thread(target=_read_messages, args=(self._process.stdout, self._inbox), daemon=True).start()
        self._version = 0
        self._source = None
        self._diagnostics = []
        self._request("initialize", {
            "processId": os.getpid(),
            "rootUri": Path.cwd().as_uri(),
            "capabilities": {},
        })
        self._send(method="initialized", params={})

    def _send(self, **message):
        body = json.dumps({"jsonrpc": "2.0", **message}, ensure_ascii=False).encode()
        with self._write_lock:
            if self._process is None:
                raise ServerError("Lean server closed.")
            stream = self._process.stdin
            stream.write(f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
            stream.flush()

    def _request(self, method, params):
        self._request_id += 1
        self._send(method=method, params=params, id=self._request_id)
        deadline = monotonic() + 90
        while True:
            try:
                msg = self._inbox.get(timeout=max(0, deadline - monotonic()))
            except Empty as exc:
                raise ServerError(f"Timed out waiting for Lean ({method}).") from exc
            if isinstance(msg, ServerError):
                raise msg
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
                    raise ServerError(msg["error"]["message"])
                return msg["result"]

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
        self._request("textDocument/waitForDiagnostics", doc)
        self._source = source

    def _query(self, source: str, method: str, position: dict | None):
        try:
            if self._process is None or self._process.poll() is not None:
                self._start()
            self._update(source)
            if position is not None:
                return self._request(method, {
                    "textDocument": {"uri": self.uri}, "position": position,
                })
        except (ServerError, OSError, KeyboardInterrupt):
            # The next check rebuilds the document from committed cells.
            self.close()
            raise

    def check(self, source: str, position: dict | None):
        goal = self._query(source, "$/lean/plainGoal", position)
        return self._diagnostics, goal["goals"] if goal else None

    def complete(self, source: str, position: dict) -> list[dict]:
        result = self._query(source, "textDocument/completion", position)
        return result.get("items", []) if isinstance(result, dict) else result or []

    def hover(self, source: str, position: dict, *, committed: bool) -> str | None:
        # Never go through _query: starting Lean or changing the document
        # would elaborate code (including #eval) just by moving the pointer.
        if self._process is None or self._process.poll() is not None or self._source is None:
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
            process = self._process
            if process is None:
                return
            try:
                self._send(method="shutdown", id=self._request_id + 1, params=None)
                self._send(method="exit", params=None)
                process.stdin.close()
                process.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                process.kill()
                process.wait()
            finally:
                self._process = None
