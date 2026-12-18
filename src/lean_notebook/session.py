"""Execution order and cell-relative diagnostics, independent of Jupyter."""

from dataclasses import dataclass
import re
from threading import Event
from uuid import uuid4

from .effects import evaluations, without_evaluations
from .server import LeanServer, ServerError


# LSP CompletionItemKind values used by Lean. Lean represents theorems as
# events, local hypotheses as variables, and documented tactics as keywords.
_KINDS = {
    2: "method", 3: "function", 4: "constructor", 5: "field", 6: "local",
    7: "class", 9: "namespace", 10: "option", 13: "enum", 14: "keyword",
    21: "constant", 22: "structure", 23: "theorem",
}


def _position(code: str, cursor: int, offset: int) -> dict:
    # Jupyter counts Unicode code points, LSP counts UTF-16 code units.
    left = code[:cursor]
    return {
        "line": offset + left.count("\n"),
        "character": len(left.rsplit("\n", 1)[-1].encode("utf-16-le")) // 2,
    }


@dataclass
class Result:
    goals: list[str] | None
    messages: list[dict]
    manual: str | None = None

    @property
    def failed(self):
        return any(m["severity"] == 1 for m in self.messages)

    def text(self):
        if self.manual:
            return self.manual
        lines = []
        for m in self.messages:
            kind = {1: "error", 2: "warning"}.get(m["severity"])
            location = f'{m["line"]}:{m["column"]}: {kind}: ' if kind else ""
            lines.append(location + m["message"])
        if self.goals == [] and not lines:
            lines.append("No goals")
        return "\n".join(lines)


@dataclass(frozen=True)
class Cell:
    source: str       # Original text, for detecting edits and reruns.
    context: str      # Text safe to replay with respect to explicit evaluations.


class Session:
    def __init__(self):
        self.server = LeanServer()
        self.cells: dict[str, Cell] = {}

    def committed(self, key: str, code: str) -> bool:
        return key in self.cells and self.cells[key].source == code

    def discard_deleted(self, deleted: list[str]):
        # A later entry may refer to a deleted declaration. Keep only the
        # prefix that was elaborated in exactly the same environment.
        if not deleted:
            return
        for key in self.cells:
            if key in deleted:
                self.cells = self._before(key)
                break

    def _before(self, key: str | None) -> dict[str, Cell]:
        before = {}
        for name, cell in self.cells.items():
            if name == key:
                break
            before[name] = cell
        return before

    def _context(self, key: str | None) -> tuple[dict[str, Cell], str]:
        # A rerun replaces a cell at its original position. Never include the
        # previous version of the theorem in its own proof context.
        before = self._before(key)
        return before, "".join(cell.context + "\n\n" for cell in before.values() if cell.context)

    def hover(self, code: str, cell_id: str, cursor: int) -> str | None:
        if not 0 <= cursor < len(code):
            return None
        _, prefix = self._context(cell_id)
        position = _position(code, cursor, prefix.count("\n"))
        committed = self.committed(cell_id, code)
        if committed and (context := self.cells[cell_id].context) != code:
            # The original evaluation is available just after execution.
            # Later documents contain only the retained declaration lines.
            if self.server.matches(prefix + code + "\n"):
                return self.server.hover(prefix + code + "\n", position, committed=False)
            line = code.count("\n", 0, cursor)
            if not context or not context.split("\n")[line].strip():
                return None
            code = context
        return self.server.hover(prefix + code + "\n", position, committed=committed)

    def complete(self, code: str, cell_id: str | None, cursor: int, *,
                 names_only=False, cancel: Event | None = None) -> tuple[int, int, dict[str, str]]:
        _, prefix = self._context(cell_id)
        # Lean returns unqualified labels for the final part of e.g. Nat.su.
        # Replace the rest of that identifier too when completing mid-word.
        token = re.search(r"[\w'!?.]*\Z", code[:cursor])[0]
        qualifier, _, word = token.rpartition(".")
        start = cursor - len(word)
        end = cursor + len(re.match(r"[\w'!?]*", code[cursor:])[0])
        if names_only or evaluations(code).commands:
            # Only query the identifier. Even an explicit completion is
            # not permission to evaluate the cell.
            if not token or token.startswith("."):
                return cursor, cursor, {}
            code = "#check " + token
            cursor = len(code)

        position = _position(code, cursor, prefix.count("\n"))
        items = self.server.complete(prefix + code + "\n", position, cancel)
        matches = {}
        folded = word.casefold()
        for item in items:
            label = item["label"]
            kind = _KINDS.get(item.get("kind"), "")
            if kind == "keyword" and "documentation" in item:
                kind = "tactic"
            # Options are returned with their entire path, unlike declarations.
            if qualifier and kind == "option":
                label = label.removeprefix(qualifier + ".")
            if label.casefold().startswith(folded):
                matches.setdefault(label, kind)

        # Lean may return thousands of unsorted (and in tactic position,
        # unfiltered) candidates. Keep local hypotheses and short names first.
        def rank(label):
            return matches[label] != "local", not label.startswith(word), len(label), label

        return start, end, {name: matches[name] for name in sorted(matches, key=rank)[:200]}

    def check(self, code: str, cell_id: str | None, *, preview=False, cursor=None,
              cancel: Event | None = None) -> Result:
        effects = evaluations(code)
        if preview and effects.commands:
            return Result(None, [], f"{effects.commands[0][1]} runs only when you execute the cell.")
        key = cell_id or str(uuid4())
        before, prefix = self._context(key)
        offset = prefix.count("\n")
        position = _position(code, cursor, offset) if cursor is not None else None
        diagnostics, goals = self.server.check(prefix + code + "\n", position, cancel,
                                               rerun_from=prefix if effects.commands else None)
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
                # LeanDiagnosticTag.unsolvedGoals is 1. Keep the error severity
                # for execution, but let live previews display the open goals.
                "unsolvedGoals": 1 in (diagnostic.get("leanTags") or []),
                "message": diagnostic["message"].rstrip(),
            })
        result = Result(goals, messages)
        if not preview and not result.failed and not self.committed(key, code):
            context = code
            if effects.commands:
                ranges, symbols = self.server.command_ranges()
                context = without_evaluations(code, effects, ranges, symbols, offset)
            self.cells = {**before, key: Cell(code, context)}
        return result
