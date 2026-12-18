"""Execution order and cell-relative diagnostics, independent of Jupyter."""

from dataclasses import dataclass
from uuid import uuid4

from .server import LeanServer, ServerError


@dataclass
class Result:
    goals: list[str] | None
    messages: list[dict]

    @property
    def failed(self):
        return any(m["severity"] == 1 for m in self.messages)

    def text(self):
        lines = []
        for m in self.messages:
            kind = {1: "error", 2: "warning"}.get(m["severity"])
            location = f'{m["line"]}:{m["column"]}: {kind}: ' if kind else ""
            lines.append(location + m["message"])
        if self.goals == [] and not lines:
            lines.append("No goals")
        return "\n".join(lines)


class Session:
    def __init__(self):
        self.server = LeanServer()
        self.cells: dict[str, str] = {}

    def discard_deleted(self, deleted: list[str]):
        # A later entry may refer to a deleted declaration. Keep only the
        # prefix that was elaborated in exactly the same environment.
        if not deleted:
            return
        for key in self.cells:
            if key in deleted:
                self.cells = self._before(key)
                break

    def _before(self, key: str) -> dict[str, str]:
        before = {}
        for name, source in self.cells.items():
            if name == key:
                break
            before[name] = source
        return before

    def check(self, code: str, cell_id: str | None, *, preview=False, cursor=None) -> Result:
        # A rerun replaces a cell at its original position. Never include the
        # previous version of the theorem in its own proof context.
        key = cell_id or str(uuid4())
        before = self._before(key)
        prefix = "".join(source + "\n\n" for source in before.values())
        offset = prefix.count("\n")
        position = None
        if cursor is not None:
            # Jupyter counts Unicode code points, LSP counts UTF-16 code units.
            left = code[:cursor]
            position = {
                "line": offset + left.count("\n"),
                "character": len(left.rsplit("\n", 1)[-1].encode("utf-16-le")) // 2,
            }
        diagnostics, goals = self.server.check(prefix + code + "\n", position)
        last_line = code.count("\n")

        def local(pos):
            # LSP and CodeMirror both use UTF-16. Our displayed coordinates
            # start at one and the final newline belongs to the virtual file.
            line = pos["line"] - offset
            if line > last_line:
                tail = code.rsplit("\n", 1)[-1]
                return last_line + 1, len(tail.encode("utf-16-le")) // 2 + 1
            return line + 1, pos["character"] + 1

        messages = []
        for diagnostic in diagnostics:
            # Lean can abbreviate a multiline range to just its first line.
            span = diagnostic.get("fullRange") or diagnostic["range"]
            if span["start"]["line"] < offset:
                if diagnostic["severity"] == 1:
                    raise ServerError("Error in an earlier cell. Run it again.\n" + diagnostic["message"])
                continue
            line, column = local(span["start"])
            end_line, end_column = local(span["end"])
            messages.append({
                "line": line, "column": column,
                "endLine": end_line, "endColumn": end_column,
                "severity": diagnostic["severity"],
                "message": diagnostic["message"].rstrip(),
            })
        result = Result(goals, messages)
        if not preview and not result.failed and self.cells.get(key) != code:
            self.cells = {**before, key: code}
        return result
