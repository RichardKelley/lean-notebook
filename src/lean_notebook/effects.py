"""Keep explicit Lean evaluation commands out of automatic checks."""

from bisect import bisect_right
from dataclasses import dataclass, field
import re


# Skip nested comments, quoted identifiers, strings (including raw strings)
# and character literals. This also has to work on incomplete editor text.
_TOKEN = re.compile(
    r'--[^\n]*|/-|\br(?P<raw>#*)"|"(?:[^"\\]|\\.)*(?:"|\Z)|'
    r"«[^»]*(?:»|\Z)|'(?:[^'\\]|\\.)'|"
    r"(?P<command>#eval!?|\b(?:run_cmd|run_elab|run_meta)\b)",
    re.DOTALL,
)
_COMMENT = re.compile(r"/-|-/")
_IMPORT = re.compile(r"^\s*(?:(?:public|meta)\s+)*(import)(?![\w'!?])", re.MULTILINE)


@dataclass
class Evaluations:
    commands: list[tuple[int, str]] = field(default_factory=list)
    ignored: list[tuple[int, int]] = field(default_factory=list)


def evaluations(code: str) -> Evaluations:
    result = Evaluations()
    pos = 0
    while match := _TOKEN.search(code, pos):
        pos = match.end()
        if match[0] == "/-":
            depth = 1
            while depth:
                delimiter = _COMMENT.search(code, pos)
                if not delimiter:
                    result.ignored.append((match.start(), len(code)))
                    return result
                depth += 1 if delimiter[0] == "/-" else -1
                pos = delimiter.end()
        elif match["raw"] is not None:
            end = '"' + match["raw"]
            stop = code.find(end, pos)
            if stop == -1:
                result.ignored.append((match.start(), len(code)))
                return result
            pos = stop + len(end)
        if match["command"]:
            result.commands.append((match.start(), match[0]))
        else:
            result.ignored.append((match.start(), pos))
    return result


def import_position(code: str, effects: Evaluations) -> int | None:
    """Find the first import command, keeping source offsets for diagnostics."""
    if "import" not in code:
        return None
    masked = list(code)
    for start, end in effects.ignored:
        # Comments are whitespace. A string or quoted name is still a token.
        fill = " " if code.startswith(("--", "/-"), start) else "_"
        masked[start:end] = (fill if c != "\n" else c for c in code[start:end])
    match = _IMPORT.search("".join(masked))
    return match.start(1) if match else None


def command_text(code: str) -> str:
    """Only expose actual commands to the import and implicit context checks."""
    parts = []
    pos = 0
    for start, end in evaluations(code).ignored:
        parts.append(code[pos:start])
        parts.append(" " if code.startswith(("--", "/-"), start) else "_")
        pos = end
    parts.append(code[pos:])
    return "".join(parts).strip()


def without_evaluations(code: str, effects: Evaluations, ranges: list[dict],
                        symbols: list[dict], offset: int) -> str:
    """Use Lean's parsed command regions, including multiline do blocks.

    Folding ranges are line-based. A trailing declaration or block comment
    can start on the last line, so also respect their exact columns.
    """
    starts = [0, *(m.end() for m in re.finditer("\n", code)), len(code) + 1]
    regions = {r["startLine"] - offset: r["endLine"] - offset for r in ranges
               if r.get("kind") == "region" and r["startLine"] >= offset}
    boundaries = [start for start, end in effects.ignored
                  if code.startswith("/-", start) and "\n" in code[start:end]]
    for symbol in symbols:
        p = symbol["range"]["start"]
        line = p["line"] - offset
        if 0 <= line < len(starts) - 1:
            text = code[starts[line]:starts[line + 1]]
            column = len(text.encode("utf-16-le")[:2 * p["character"]].decode("utf-16-le"))
            boundaries.append(starts[line] + column)

    result = list(code)
    for pos, _ in effects.commands:
        first = bisect_right(starts, pos) - 1
        start = pos
        # A local option or 'open ... in' belongs to the same command.
        if code[starts[first]:pos].rstrip().endswith(" in"):
            start = starts[first]
        for line, end in regions.items():
            if line < first <= end and code[starts[line]:starts[line + 1]].rstrip().endswith(" in"):
                first, start = line, starts[line]
        last = regions.get(first, first)
        stop = starts[last + 1] - 1
        for boundary in boundaries:
            if max(pos + 1, starts[last]) <= boundary < stop:
                stop = boundary
        for i in range(start, stop):
            if code[i] != "\n":
                result[i] = "  " if ord(code[i]) > 0xffff else " "
    retained = "".join(result)
    return retained if retained.strip() else ""
