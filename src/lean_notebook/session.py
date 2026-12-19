"""Execution order and cell-relative diagnostics, independent of Jupyter."""

from dataclasses import dataclass
from functools import cached_property
import re
from threading import Event
from uuid import uuid4

from .effects import command_text, evaluations, import_position, without_evaluations
from .server import LeanServer, ServerError, ServerStopped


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


def _token(lines: list[str], message: dict) -> str:
    """Read a single-line diagnostic's span in cell-local UTF-16 coordinates."""
    if message["line"] != message["endLine"]:
        return ""
    row = lines[message["line"] - 1].encode("utf-16-le")
    start, stop = message["column"] - 1, message["endColumn"] - 1
    return row[2 * start:2 * stop].decode("utf-16-le")


@dataclass
class Result:
    goals: list[str] | None
    messages: list[dict]
    manual: str | None = None
    remaining: tuple[str, ...] = ()
    blocked_by: tuple[str, ...] = ()
    dependencies: tuple[str, ...] = ()
    details: dict | None = None

    @property
    def failed(self):
        return any(m["severity"] == 1 for m in self.messages)

    @property
    def pending(self):
        if self.blocked_by:
            return "blocked"
        if self.remaining:
            return "open"
        return None

    def text(self):
        if self.manual:
            return self.manual
        lines = []
        if self.blocked_by:
            lines.append("Blocked by unfinished proof")
            lines.append("Needs " + ", ".join(self.blocked_by))
        if self.remaining:
            count = len(self.remaining)
            lines.append(f"{count} goal{'s' if count != 1 else ''} remaining")
            lines.append("\n\n".join(self.remaining))
        for m in self.messages:
            if self.pending and m["severity"] == 1:
                continue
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
    dependencies: tuple[str, ...]
    names: frozenset[str]

    @cached_property
    def commands(self) -> str:
        return command_text(self.context)


def _prefix(cells: dict[str, Cell], stop: str | None = None) -> str:
    parts = []
    for key, cell in cells.items():
        if key == stop:
            break
        if cell.context:
            parts.append(cell.context + "\n\n")
    return "".join(parts)


def _line_owners(cells: dict[str, Cell]) -> list[str]:
    return [key for key, cell in cells.items() if cell.context
            for _ in range(cell.context.count("\n") + 2)]


def _declaration_names(source: str, symbols: list[dict], offset: int) -> set[str]:
    """Names in the current cell, excluding the already committed prefix."""
    lines = source.split("\n")
    namespaces = []
    names = set()
    for symbol in symbols:
        span = symbol["range"]
        line = span["start"]["line"]
        name = symbol["name"]
        if symbol["kind"] == 3 and lines[line].lstrip().startswith("namespace "):
            namespaces.append((name, line, span["end"]["line"]))
        if line < offset or symbol["kind"] != 6 or name == "example":
            continue
        path = [ns for ns, start, end in namespaces if start <= line <= end]
        names.add(".".join([*path, name]))
        # A namespace opened in the committed prefix is still in scope.
        if all(start < offset for _, start, end in namespaces if start <= line <= end):
            names.add(name)
    return names


def _scope_limit(keys: list[str], index: int, owners: list[str], symbols: list[dict]) -> int:
    # Lean reports both namespaces and sections as LSP Namespace symbols.
    # Keep a rerun before the matching 'end'. An open scope ends at EOF.
    limit = len(keys)
    for symbol in symbols:
        if symbol["kind"] != 3:
            continue
        span = symbol["range"]
        first = keys.index(owners[span["start"]["line"]])
        end = span["end"]["line"]
        last = keys.index(owners[end]) if end < len(owners) else len(keys)
        if first == index < last:
            return index  # Moving the opening command would change every enclosed name.
        if first < index <= last:
            limit = min(limit, last)
    return limit


_HEADER = re.compile(r"^\s*(?:(?:public|meta)\s+)*(?:import|module|prelude)\b", re.MULTILINE)
_IMPORT_PLACEMENT = "Put all imports at the top of the first Lean cell."
_IMPORT_RECOVERY = "Restart the kernel, then choose “Rebuild Lean Context Through This Cell” on the last cell you need."

# These commands can influence elaboration without a reference to a named
# declaration, e.g. a simp lemma or an instance found by typeclass search.
_AMBIENT = re.compile(
    r"(?m)^\s*(?:@\[|(?:(?:local|scoped|noncomputable|public|private)\s+)*"
    r"(?:instance|attribute|notation|infix[lr]?|prefix|postfix|open|section|namespace|end|"
    r"variable|universe|set_option|syntax|macro|macro_rules|elab|export|include|omit|"
    r"class|structure|inductive|deriving)\b)"
)


class Session:
    def __init__(self):
        self.server = LeanServer()
        self.cells: dict[str, Cell] = {}
        self._view: tuple[str | None, dict[str, Cell]] = (None, self.cells)
        # Unpublished names explain downstream errors. Never put an unfinished
        # declaration (or a placeholder for one) in the Lean document.
        self._pending: dict[str, set[str]] = {}
        # Remember only the names of declarations lost to a dependency
        # change. A successful preview never puts them back in scope.
        self._withdrawn: dict[str, frozenset[str]] = {}
        self._last_analysis: tuple[dict[str, Cell], str, tuple[str, ...], frozenset[str]] | None = None

    def committed(self, key: str, code: str) -> bool:
        return key in self.cells and self.cells[key].source == code

    def needs_run(self, key: str) -> bool:
        return key in self._withdrawn

    def _import_problem(self, key: str, code: str, start: int, first: bool | None) -> Result | None:
        # JupyterLab knows the visible order. Other clients expose only
        # execution order. Count evaluations even though replay omits them.
        active = next((k for k, cell in self.cells.items() if cell.commands or cell.source != cell.context), None)
        if first is not False and active in (None, key):
            return None
        message = ("This kernel has already run another Lean cell." if first is True
                   else _IMPORT_PLACEMENT)
        if active is not None:
            message += " " + _IMPORT_RECOVERY
        pos = _position(code, start, 0)
        line, column = pos["line"] + 1, pos["character"] + 1
        return Result(None, [{
            "line": line, "column": column, "endLine": line, "endColumn": column + len("import"),
            "message": message, "severity": 1, "unsolvedGoals": False,
        }])

    def rebuild(self, key: str, code: str, proof: bool, *, first: bool | None = None) -> Result | None:
        """Restore one cell without replaying explicit evaluations or known declarations."""
        if self.committed(key, code):
            # Even a previously valid import cell may have moved.
            if (start := import_position(code, evaluations(code))) is not None:
                if problem := self._import_problem(key, code, start, first):
                    return problem
            return Result(None, [], dependencies=self.cells[key].dependencies)
        effects = evaluations(code)
        if effects.commands:
            # Never elaborate an evaluation to find its end. Skip standalone
            # commands and ask for a normal run if declarations may be mixed in.
            text = command_text(code)
            heads = [line for line in text.splitlines() if line and not line[0].isspace()]
            if (all(re.match(r"(#eval|run_cmd|run_elab|run_meta)\b", line) for line in heads)
                    and not _AMBIENT.search(text) and not _HEADER.search(text)
                    and not re.search(r"\b(def|theorem|lemma|abbrev|axiom|opaque|example)\b", text)):
                return None
            raise ServerError(
                f"Run this cell explicitly or move {effects.commands[0][1]} to a separate cell."
            )
        return self.check(code, key, proof=proof, first=first)

    def forget_pending(self, keys: list[str]):
        for key in keys:
            self._pending.pop(key, None)
            self._withdrawn.pop(key, None)

    def _rerun_hints(self, result: Result, key: str, code: str):
        # Keep the original Lean error and Jupyter's failure semantics. Give
        # advice only for an exact name Lean reported missing in another cell.
        lines = code.split("\n")
        needed = set()
        for msg in result.messages:
            if msg.get("code") != "lean.unknownIdentifier":
                continue
            name = _token(lines, msg)
            owners = [k for k, names in self._withdrawn.items() if k != key and name in names]
            if len(owners) == 1:
                needed.add(owners[0])
                msg["rerun"] = name
                hint = f"Rerun the cell that defines `{name}` first. Its dependencies changed."
                msg["message"] = hint + "\n" + msg["message"]
        result.dependencies += tuple(k for k in self._withdrawn if k in needed)

    def _classify(self, result: Result, key: str, code: str, proof: bool):
        # Only relax an execution if every error has a known explanation.
        # An invalid tactic can produce an unsolved-goals diagnostic too.
        remaining = []
        missing = set()
        lines = code.split("\n")
        for msg in result.messages:
            if msg["severity"] != 1:
                continue
            if proof and msg["unsolvedGoals"]:
                remaining.extend(msg["message"].removeprefix("unsolved goals\n").split("\n\n"))
            elif msg.get("code") == "lean.unknownIdentifier":
                name = _token(lines, msg)
                if not any(name in names for cell, names in self._pending.items() if cell != key):
                    return
                missing.add(name)
            else:
                return
        result.remaining = tuple(remaining)
        result.blocked_by = tuple(sorted(missing))
        if missing:
            # Lean may print a provisional type such as 'id sorry : ?m.1'
            # while recovering from '#check id missing'. Keep real IO output.
            result.messages = [m for m in result.messages if not (
                m["severity"] == 3 and "sorry" in m["message"] and _token(lines, m) == "#check"
            )]

    def _analyze(self, before: dict[str, Cell], prefix: str, code: str, offset: int,
                 cancel: Event | None) -> tuple[tuple[str, ...], frozenset[str]]:
        """Read the checked document before explicit evaluations are stripped."""
        if not prefix:
            # No preceding declaration can invalidate the first cell.
            return (), frozenset()
        cached = self._last_analysis
        if cached and cached[0] is before and cached[1] == code:
            return cached[2], cached[3]  # A cursor move only changes the focused goal.

        symbols = self.server.symbols(cancel)
        owners = _line_owners(before)
        named = set()
        used = set()
        for symbol in symbols:
            pos = symbol["selectionRange"]["start"]
            if pos["line"] >= offset or symbol["kind"] != 6:
                continue
            owner = owners[pos["line"]]
            named.add(owner)
            # Limit LSP requests to plausible matches. Highlights distinguish
            # a real use from a comment, string or shadowing local variable.
            name = symbol["name"].split(".")[-1].strip("«»")
            if owner not in used and name != "example" and name in code:
                lines = self.server.reference_lines(pos, cancel)
                if not lines or any(line >= offset for line in lines):
                    used.add(owner)
        for owner, cell in before.items():
            source = cell.commands
            if source and (_HEADER.search(source) or _AMBIENT.search(source)
                           or (owner not in named and not source.startswith(("#check ", "#print ")))):
                used.add(owner)
        # Flatten while the actual versions used by this check are known.
        for owner in tuple(used):
            used.update(before[owner].dependencies)
        deps = tuple(owner for owner in before if owner in used)
        names = frozenset(_declaration_names(prefix + code, symbols, offset))
        self._last_analysis = before, code, deps, names
        return deps, names

    def _without(self, key: str, cancel: Event | None, *, importing=False) -> dict[str, Cell]:
        # Never put the old theorem in its own proof. Later cells may depend
        # on it, but independent helpers should still be in scope on a rerun.
        keys = list(self.cells)
        index = keys.index(key)
        previous = self.cells[key].context
        if importing or _HEADER.search(self.cells[key].commands):
            # Imports must stay at the start of the Lean file.
            return {k: self.cells[k] for k in keys[:index]}
        if not any(self.cells[k].context for k in keys[index + 1:]):
            return {k: cell for k, cell in self.cells.items() if k != key}

        # Resolve uses in the working document. After a declaration is removed,
        # Lean can silently reinterpret a missing name as an implicit parameter.
        original = _prefix(self.cells)
        owners = _line_owners(self.cells)
        self.server.check(original, None, cancel)
        symbols = self.server.symbols(cancel)
        limit = _scope_limit(keys, index, owners, symbols)
        later = set(keys[index + 1:limit])
        invalid = {key}
        while True:
            # In source order, uses can themselves define names used later.
            for symbol in symbols:
                pos = symbol["selectionRange"]["start"]
                if owners[pos["line"]] in invalid:
                    uses = self.server.reference_lines(pos, cancel)
                    invalid.update(owners[line] for line in uses if owners[line] in later)
            kept = {k: self.cells[k] for k in keys[:limit] if k not in invalid}
            if not previous or later.isdisjoint(kept):
                break

            # Notation and tactic dependencies may have no direct reference.
            # Removing one failing cell can uncover another after error recovery.
            diagnostics, _ = self.server.check(_prefix(kept), None, cancel)
            remaining = _line_owners(kept)
            failures = set()
            for diagnostic in diagnostics:
                if diagnostic["severity"] != 1:
                    continue
                line = (diagnostic.get("fullRange") or diagnostic["range"])["start"]["line"]
                if line >= len(remaining) or remaining[line] not in later:
                    raise ServerError("Error in an earlier cell. Run it again.\n" + diagnostic["message"])
                failures.add(remaining[line])
            if not failures:
                break
            invalid.update(failures)
            self.server.check(original, None, cancel)
        return kept

    def _context(self, key: str | None, cancel: Event | None) -> tuple[dict[str, Cell], str]:
        # Reuse the same selection for typing and cursor movements. A commit
        # puts its own cell last, so its view still excludes exactly that cell.
        active, before = self._view
        if key != active:
            before = self._without(key, cancel) if key in self.cells else self.cells
            self._view = key, before
        return before, _prefix(before)

    def hover(self, code: str, cell_id: str, cursor: int) -> str | None:
        if not 0 <= cursor < len(code):
            return None
        # Read the layout already checked by Lean. Computing a new execution
        # context here would elaborate code just by moving the pointer.
        active, before = self._view
        prefix = _prefix(before, cell_id)
        # Evaluation placeholders preserve UTF-16 widths, not code point counts.
        position = _position(code, cursor, prefix.count("\n"))
        if cell_id != active:
            cell = before.get(cell_id)
            if cell is None or cell.source != code:
                return None
            line = code.count("\n", 0, cursor)
            if not cell.context or not cell.context.split("\n")[line].strip():
                return None
            code = cell.context
        return self.server.hover(prefix + code + "\n", position, committed=cell_id != active)

    def complete(self, code: str, cell_id: str | None, cursor: int, *,
                 names_only=False, cancel: Event | None = None) -> tuple[int, int, dict[str, str]]:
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

        _, prefix = self._context(cell_id, cancel)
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

    def check(self, code: str, cell_id: str | None, *, preview=False, proof=False, cursor=None,
              cancel: Event | None = None, first: bool | None = None, interactive=False) -> Result:
        effects = evaluations(code)
        key = cell_id or str(uuid4())
        # An explicit run or a draft containing #eval also retires the
        # previous goal, even though it won't request another snapshot.
        if self.server.infoview:
            self.server.infoview.discard(key)
        start = import_position(code, effects)
        if start is not None:
            if problem := self._import_problem(key, code, start, first):
                return problem
        if preview and effects.commands:
            return Result(None, [], f"{effects.commands[0][1]} runs only when you execute the cell.")
        if start is not None and key in self.cells:
            # Adding imports to the first cell must check it before any
            # helpers that an ordinary rerun might keep in scope.
            before = self._without(key, cancel, importing=True)
            prefix = _prefix(before)
        else:
            before, prefix = self._context(key, cancel)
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
            message = diagnostic["message"].rstrip()
            if diagnostic["severity"] == 1 and start is not None:
                message = self.server.project.import_hint(message)
            # Lean also catches an import after a declaration in the same cell.
            if message.startswith("invalid 'import' command"):
                message = _IMPORT_PLACEMENT + (" " + _IMPORT_RECOVERY if before else "")
            messages.append({
                "line": line, "column": column,
                "endLine": end_line, "endColumn": end_column,
                "severity": diagnostic["severity"],
                # LeanDiagnosticTag.unsolvedGoals is 1. Preserve the severity
                # so an incomplete cell can never become committed context.
                "unsolvedGoals": 1 in (diagnostic.get("leanTags") or []),
                "message": message,
            })
            if diagnostic.get("code") == "lean.unknownIdentifier":
                messages[-1]["code"] = diagnostic["code"]
        result = Result(goals, messages)
        if preview and interactive and position is not None:
            result.details = self.server.proof_details(key, code, offset, position, goals, cancel)
        if result.failed:
            self._classify(result, key, code, proof or preview)
        try:
            result.dependencies, declarations = self._analyze(before, prefix, code, offset, cancel)
        except ServerStopped:
            raise
        except ServerError:
            # Reference data is optional. Preserve the result of this run
            # (including IO) and assume it used all of the preceding context.
            result.dependencies = tuple(k for k, cell in before.items() if cell.context)
            declarations = frozenset()
        if result.blocked_by:
            result.dependencies += tuple(k for k, names in self._pending.items()
                                         if k != key and names.intersection(result.blocked_by))
        elif result.failed and self._withdrawn:
            self._rerun_hints(result, key, code)
        if not preview:
            self._pending.pop(key, None)
            if result.pending:
                names = _declaration_names(prefix + code, self.server.symbols(), offset)
                if names:
                    self._pending[key] = names
        if not preview and not result.failed and not self.committed(key, code):
            context = code
            if effects.commands:
                ranges, symbols = self.server.command_ranges()
                context = without_evaluations(code, effects, ranges, symbols, offset)
            for old_key, old_cell in self.cells.items():
                if old_key != key and old_key not in before and old_cell.names:
                    self._withdrawn[old_key] = old_cell.names
            self._withdrawn.pop(key, None)
            self.cells = {**before, key: Cell(code, context, result.dependencies, declarations)}
            self._view = key, before
        return result
