from threading import Event

import pytest

from lean_notebook.effects import evaluations
from lean_notebook.server import ServerError, Superseded
from lean_notebook.session import Session


@pytest.fixture
def lean():
    session = Session()
    try:
        yield session
    finally:
        session.server.close()


def test_execution_and_cell_local_output(lean):
    assert not lean.check("def twice (n : Nat) := n + n", "a").failed
    assert lean.check("#eval twice 21", "b").text() == "42"
    assert lean.check("#check twice", "c").text() == "twice (n : Nat) : Nat"
    bad = lean.check("-- typo\n#check missingName", "d")
    assert bad.failed
    assert bad.text().startswith("2:8: error:")
    assert "missingName" in bad.text()
    assert "d" not in lean.cells


def test_dependencies_resolve_names_and_include_implicit_context(lean):
    lean.check("def base := 42", "a")
    lean.check("def answer := base", "b")
    assert lean.check("def other (base : Nat) := base + 1", "local").dependencies == ()
    assert lean.check('#eval "answer"', "string").dependencies == ()
    assert lean.check("#eval answer", "value").dependencies == ("a", "b")
    assert not lean.check("@[simp] theorem answer_eq : answer = 42 := rfl", "simp").failed
    # Attributes can affect tactic search even without an explicit name.
    proof = "example : True := by trivial"
    assert lean.check(proof, "p", preview=True).dependencies == ("a", "b", "simp")


def test_comments_and_strings_do_not_introduce_context(lean):
    lean.check("-- notes only\n/- open Nat -/", "notes")
    lean.check("-- inspect this type\n#check Nat", "query")
    declaration = "/- /- nested -/\nimport Fake\nopen Nat\n-/\ndef seed := 3"
    assert not lean.check(declaration, "a").failed
    assert not lean.check('def label := r#"\nopen Nat\n"#', "text").failed
    assert lean.check("def other := 42", "b").dependencies == ()
    assert lean.check("#eval seed", "dependent").dependencies == ("a",)
    assert lean.check("#eval other", "unrelated").dependencies == ("b",)
    assert not lean.check(declaration.replace("3", "4"), "a").failed
    # An import inside a comment must not drop the following declarations.
    assert lean.check("#eval other", "unrelated").text() == "42"
    lean.check("/- comment -/ open Nat", "scope")
    assert lean.check("#check Nat", "final").dependencies == ("scope",)


def test_dependencies_fall_back_to_context_when_highlights_fail(lean, monkeypatch):
    lean.check("def base := 42", "a")
    lean.check("def other := 1", "other")

    def unavailable(*args):
        raise ServerError("no reference data")

    monkeypatch.setattr(lean.server, "reference_lines", unavailable)
    result = lean.check("#eval base", "query")
    assert result.text() == "42"
    assert result.dependencies == ("a", "other")


def test_unfinished_proof_does_not_publish_recovery_terms(lean):
    proof = "theorem «trial 𝔸» : True := by"
    assert lean.check(proof, "p", proof=True).pending == "open"
    code = '#check ("𝔸", «trial 𝔸»)\n#eval 42'
    result = lean.check(code, "query")
    assert result.blocked_by == ("«trial 𝔸»",)
    assert result.dependencies == ("p",)
    assert "sorry" not in result.text() and "No goals" not in result.text()
    assert result.text().endswith("\n42")
    assert not lean.cells


def test_evaluations_run_once_per_execution_and_never_during_rebuilds(lean, tmp_path):
    counter = tmp_path / "ticks"
    action = f'IO.FS.withFile "{counter}" .append fun h => h.putStrLn "tick"'
    source = f"def answer := 42\n#eval do\n  {action}\n  pure ()\n/-- Later. -/\ndef plusOne := answer + 1"
    assert not lean.check(source, "mixed").failed
    assert counter.read_text() == "tick\n"
    assert not lean.check(source, "mixed").failed
    assert counter.read_text() == "tick\ntick\n"

    proof = "example : plusOne = 43 := by rfl"
    for cursor in (proof.index("by") + 2, len(proof)):
        assert not lean.check(proof, "proof", preview=True, cursor=cursor).failed
    assert not lean.check(proof.replace("rfl", "exact rfl"), "proof", preview=True).failed
    assert not lean.check("def answer := 0", "mixed", preview=True).failed
    assert "plusOne" in lean.complete("#check plusO", "proof", len("#check plusO"))[2]
    lean.server.close()
    assert not lean.check(proof, "proof", preview=True).failed
    assert lean.check("#eval plusOne", "run").text() == "43"
    assert counter.read_text() == "tick\ntick\n"


def test_manual_commands_leave_no_preview_or_completion_side_effects(lean, tmp_path):
    marker = tmp_path / "marker"
    for command in ["#eval", "#eval!", "run_cmd", "run_elab", "run_meta"]:
        code = f'{command} IO.FS.writeFile "{marker}" "ran"\n#check Nat.su'
        result = lean.check(code, "proof", preview=True, cursor=len(code))
        assert command in result.manual and not result.failed
        assert lean.server._process is None
        assert not marker.exists()
    assert "succ" in lean.complete(code, "proof", len(code))[2]
    assert not marker.exists() and not lean.cells


def test_evaluation_tokens_ignore_literals_and_nested_comments(lean):
    code = r'''/- #eval /- run_cmd -/ #eval! -/
def «#eval» := "string \" #eval"
def quoted := r#"raw " run_meta "# -- #eval
example : True := by trivial'''
    result = lean.check(code, "proof", preview=True, cursor=len(code))
    assert result.manual is None and result.goals == [] and not result.failed
    assert evaluations(code + "\n#eval! 2").commands == [(len(code) + 1, "#eval!")]


@pytest.mark.parametrize("source", [
    '#eval "𝔸" def answer := 42',
    'def answer := 42 #eval answer',
    '/- comment\n-/ #eval 3 /- another\ncomment -/\ndef answer := 42',
    'open Nat in\n#eval 1\n#eval! 3\ndef answer := 42',
])
def test_mixed_cell_preserves_declarations_and_comments(lean, source):
    assert not lean.check(source, "mixed").failed
    assert lean.check("#eval answer", "after").text() == "42"
    assert "#eval" not in lean.cells["mixed"].context
    assert "answer : Nat" in lean.hover(source, "mixed", source.index("answer"))


def test_diagnostic_ranges_are_cell_local_utf16_and_include_multiline_tactics(lean):
    lean.check("-- preceding cell\ndef x := 1", "a")
    unknown = lean.check('def y := ("𝔸", missing)', "b").messages[0]
    assert (unknown["line"], unknown["column"], unknown["endLine"], unknown["endColumn"]) == (
        1, 17, 1, 24
    )
    code = "example : False := by\n  exact\n    True.intro"
    mismatch = lean.check(code, "b", preview=True, cursor=len(code)).messages[0]
    assert (mismatch["line"], mismatch["column"]) == (2, 3)
    assert (mismatch["endLine"], mismatch["endColumn"]) == (3, 15)

    # Lean can point past the synthetic newline at the end of the document.
    eof = lean.check("def y :=", "b").messages[0]
    assert (eof["line"], eof["column"]) == (1, 9)
    assert (eof["endLine"], eof["endColumn"]) == (1, 9)


def test_editing_a_theorem_is_transactional(lean):
    start = "theorem reflTest (n : Nat) : n = n := by"
    done = start + "\n  rfl"
    assert lean.check(start, "a").failed
    preview = lean.check(done, "a", preview=True, cursor=len(done))
    assert preview.goals == [] and not preview.failed
    assert lean.check("#check reflTest", "b").failed
    assert not lean.check(done, "a").failed
    assert "reflTest" in lean.check("#check reflTest", "b").text()
    assert lean.check(start, "a", preview=True, cursor=len(start)).goals == ["n : Nat\n⊢ n = n"]
    assert lean.check(start, "a").failed
    assert not lean.check("#check reflTest", "b").failed
    assert not lean.check(done, "a").failed
    assert list(lean.cells) == ["a", "b"]
    assert not lean.check(done.replace("rfl", "exact rfl"), "a").failed
    assert list(lean.cells) == ["a"]


def test_goal_at_cursor_and_warning(lean):
    src = "example (P Q : Prop) (h : P ∧ Q) : Q ∧ P := by\n  constructor\n  · exact h.2\n  · exact h.1"
    lean.check("#eval 1", "a")
    goals = lean.check(src, "b", preview=True, cursor=src.index("\n  ·")).goals
    assert len(goals) == 2
    assert goals[0].endswith("⊢ Q") and goals[1].endswith("⊢ P")
    admitted = src.replace("exact h.1", "sorry")
    result = lean.check(admitted, "b", preview=True, cursor=len(admitted))
    assert "warning" in result.text() and "sorry" in result.text()


def test_utf16_position_and_prefix(lean, monkeypatch):
    lean.check("-- a\n-- b", "a")
    code = "example : True := by\n  /- 𝔸 -/ trivial"

    def inspect(source, position, cancel=None, *, rerun_from=None):
        assert source == "-- a\n-- b\n\n" + code + "\n"
        assert position == {"line": 4, "character": len("  /- 𝔸 -/") + 1}
        return [], []

    monkeypatch.setattr(lean.server, "check", inspect)
    lean.check(code, "b", preview=True, cursor=code.index(" trivial"))


def test_recover_after_server_exit(lean):
    assert not lean.check("def answer := 42", "a").failed
    lean.server.close()
    assert lean.check("#eval answer", "b").text() == "42"


def test_cursor_move_reuses_the_document_after_cancelling_diagnostics(lean, monkeypatch):
    code = "example (h : True) : True := by\n  exact h"
    cancel = Event()
    sent = []
    send = lean.server._send

    def observe(**msg):
        send(**msg)
        sent.append(msg.get("method"))
        if msg.get("method") == "textDocument/waitForDiagnostics":
            cancel.set()

    monkeypatch.setattr(lean.server, "_send", observe)
    with pytest.raises(Superseded):
        lean.check(code, "proof", preview=True, cursor=len(code), cancel=cancel)
    assert "$/cancelRequest" in sent
    assert lean.hover(code, "proof", code.index("h :")) is None
    result = lean.check(code, "proof", preview=True, cursor=code.index("\n"))
    assert result.goals == ["h : True\n⊢ True"]
    assert sent.count("textDocument/didOpen") == 1
    assert "textDocument/didChange" not in sent
    assert sent.count("textDocument/waitForDiagnostics") == 2
    assert "h : True" in lean.hover(code, "proof", code.index("h :"))
    assert lean.cells == {}


def test_hover_never_starts_restarts_or_switches_documents(lean, monkeypatch):
    code = "example (h : True) : True := by exact h"
    cursor = code.index("h :")
    assert lean.hover(code, "draft", cursor) is None
    assert lean.server._process is None
    lean.check(code, "draft", preview=True, cursor=len(code))
    assert "h : True" in lean.hover(code, "draft", cursor)
    assert lean.cells == {}
    longer = code + "\n\n#check Nat"
    lean.check(longer, "draft", preview=True)
    monkeypatch.setattr(lean.server, "_update", lambda _: pytest.fail("hover changed the document"))
    assert lean.hover(code, "draft", cursor) is None
    lean.server.close()
    assert lean.hover(longer, "draft", cursor) is None
    assert lean.server._process is None


def test_rerun_omits_own_declaration_and_indirect_dependents(lean):
    for key, code in [
        ("a", "def a := 1"),
        ("b", "def b := a + 1"),
        ("helper", "-- independent\ndef helper := 7"),
        ("c", "def c := b + 1"),
    ]:
        assert not lean.check(code, key).failed
    for name in ("a", "b", "c"):
        assert lean.check(f"def a := {name} + 1", "a", preview=True).failed
    assert lean.check("def a := c + 1", "a").failed
    assert lean.check("#eval c", "eval").text() == "3"
    assert not lean.check("def a := helper + 1", "a").failed
    assert "b" not in lean.cells and "c" not in lean.cells
    assert lean.check("#eval a", "eval").text() == "8"


@pytest.mark.parametrize("define, use", [
    ("def x := 42", "x"),
    ('notation "notebookNumber" => (42 : Nat)', "notebookNumber"),
])
def test_missing_constant_cannot_silently_become_an_implicit_parameter(lean, define, use):
    assert not lean.check(define, "x").failed
    assert not lean.check(f"def y := {use} + 1", "y").failed
    assert not lean.check("theorem same : y = y := by rfl", "dependent").failed
    assert not lean.check("theorem localX (x : Nat) : x = x := by rfl", "independent").failed
    assert not lean.check(define.replace("42", "43"), "x").failed
    assert lean.check("#check same", "query").failed
    assert not lean.check("#check localX", "query").failed


def test_rerun_uses_later_declarations_without_replaying_io(lean, tmp_path, monkeypatch):
    counter = tmp_path / "counter"
    first = "theorem test : True := by trivial"
    assert not lean.check(first, "proof").failed
    assert lean.check("#eval 0", "read").text() == "0"
    mixed = f'#eval IO.FS.withFile "{counter}" .append fun h => h.putStrLn "tick"\ndef n := 42'
    assert not lean.check(mixed, "mixed").failed
    assert lean.check("#eval n", "read").text() == "42"

    calls = []
    check = lean.server.check

    def track(source, *args, **kwargs):
        calls.append(source)
        return check(source, *args, **kwargs)

    monkeypatch.setattr(lean.server, "check", track)
    revised = "theorem test : n = 42 := by rfl"
    assert lean.check(revised, "proof", preview=True, cursor=len(revised)).goals == []
    assert "n : Nat" in lean.hover(revised, "proof", revised.index("n ="))
    assert "n : Nat" in lean.hover(mixed, "mixed", mixed.index("n :="))
    assert lean.hover(mixed, "mixed", mixed.index("IO")) is None
    calls.clear()
    lean.check(revised, "proof", preview=True, cursor=revised.index("by") + 2)
    assert len(calls) == 1  # Moving the cursor reuses the checked context.
    assert not lean.check(revised, "proof").failed
    assert counter.read_text() == "tick\n"


def test_warm_run_all_keeps_imports_at_the_start(lean):
    for _ in range(2):
        assert not lean.check("import Std", "imports").failed
        assert not lean.check("def answer := 42", "def").failed
        assert lean.check("#eval answer", "query").text() == "42"


def test_warm_run_all_keeps_cells_inside_their_namespace(lean):
    for _ in range(2):
        assert not lean.check("namespace Demo", "start").failed
        assert not lean.check("def answer := 42", "def").failed
        assert lean.check("#eval answer", "read").text() == "42"
        assert not lean.check("theorem ok : answer = 42 := by rfl", "proof").failed
        assert not lean.check("end Demo", "end").failed
        assert lean.check("#eval Demo.answer", "after").text() == "42"
    assert not lean.check("def answer := 43", "def").failed
    assert not lean.check("end Demo", "end").failed
    assert lean.check("#eval Demo.answer", "after").text() == "43"


def test_imports_share_the_first_lean_cell(lean):
    assert not lean.check("-- heading\n/- nested /- import Fake -/ -/", "intro").failed
    imports = "-- modules\nimport Std\n/- another module -/\nimport Lean"
    assert not lean.check(imports, "imports").failed
    assert not lean.check("#check Std.HashMap", "check").failed
    late = "-- text\n/- 𝔸 -/ import Init"
    result = lean.check(late, "second")
    assert result.failed and "first Lean cell" in result.text()
    assert "Rebuild Lean Context Through This Cell" in result.text()
    assert result.text().startswith("2:10: error:")
    assert result.messages[0]["endColumn"] == 16
    assert "second" not in lean.cells
    assert not lean.check(imports, "imports").failed
    assert "check" in lean.cells


def test_import_before_declarations_in_the_same_cell(lean):
    bad = lean.check("def n := 3\nimport Std", "first")
    assert bad.failed and "first Lean cell" in bad.text()
    assert bad.messages[0]["line"] == 2
    assert not lean.cells
    assert not lean.check("import Std\ndef n := 3", "first").failed


def test_imports_ignore_lookalikes_and_reject_late_evaluations(lean, tmp_path):
    assert lean.check("#eval 6 * 7", "evaluation").text() == "42"
    marker = tmp_path / "side-effect"
    bad = lean.check(f'import Std\n#eval IO.FS.writeFile "{marker}" "ran"', "late")
    assert "first Lean cell" in bad.text()
    assert not marker.exists()
    text = '/- nested /- fake -/\nimport Fake\n-/\ndef name := r#"\nimport Std\n"#\n-- import Lean'
    assert not lean.check(text, "text").failed
    assert not lean.check('def «import» := "import Std"', "quoted").failed
    assert "first Lean cell" in lean.check("meta import Std", "late", preview=True).text()


def test_changing_imports_withdraws_the_old_environment_only_after_success(lean):
    assert not lean.check("def base := 42", "first").failed
    assert not lean.check("def other := 7", "other").failed
    assert not lean.check("import Std", "first").failed
    assert set(lean.cells) == {"first"}
    assert not lean.check("def table : Std.HashMap Nat Nat := {}", "use").failed
    assert lean.check("import MissingNotebookModule", "first").failed
    assert not lean.check("#check table", "query").failed
    assert not lean.check("import Init", "first").failed
    assert set(lean.cells) == {"first"}
    assert lean.check("#check Std.HashMap", "query").failed
    assert not lean.check("import Std", "first").failed
    assert not lean.check("#check Std.HashMap", "query").failed
    assert not lean.check("-- removed import", "first").failed
    assert lean.check("#check Std.HashMap", "query").failed
