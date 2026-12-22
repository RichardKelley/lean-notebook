from contextlib import contextmanager
import os
from pathlib import Path
from shutil import copyfile
from time import monotonic, sleep

from jupyter_client.manager import run_kernel, start_new_kernel
import nbformat
from nbclient import NotebookClient
import pytest

KERNEL = "lean_proof"


def test_sample_notebook():
    path = Path(__file__).parents[1] / "Lean.ipynb"
    book = nbformat.read(path, as_version=4)
    nbformat.validate(book)
    assert book.metadata.kernelspec.name == KERNEL
    assert book.metadata.kernelspec.display_name == "Lean 4"
    proofs = [c.source for c in book.cells if c.metadata.get("leanProof")]
    for name in ("swapAnd", "twice_succ"):
        assert any(source.startswith(f"theorem {name} ") for source in proofs)
    NotebookClient(book, timeout=30).execute()
    outputs = {c.source: c.outputs for c in book.cells if c.cell_type == "code"}
    assert outputs["#eval twice 21"][0].text.strip() == "42"
    proposition = "twice 21 = 42 ∧ twice 0 = 0"
    assert f"{proposition} : Prop" in outputs[f"#check {proposition}"][0].text
    assert "swapAnd" in outputs["#check swapAnd"][0].text
    assert "twice_succ" in outputs["#check twice_succ"][0].text


@pytest.fixture
def kernel_client():
    with run_kernel(kernel_name=KERNEL) as client:
        yield client


@contextmanager
def checked_kernel(tmp_path, **kwargs):
    # run_kernel forces a kill on exit, bypassing the normal shutdown request.
    log = tmp_path / "kernel.log"
    with log.open("wb") as stderr:
        manager, client = start_new_kernel(kernel_name=KERNEL, stderr=stderr, **kwargs)
    process = manager.provisioner.process
    try:
        yield client
    finally:
        client.stop_channels()
        manager.shutdown_kernel()

    errors = log.read_text(encoding="utf-8", errors="replace")
    assert process.returncode == 0, errors
    assert "broken pipe" not in errors.lower()
    assert "Traceback" not in errors


@pytest.mark.parametrize("busy", [False, True], ids=["idle", "executing"])
def test_graceful_kernel_shutdown(tmp_path, busy):
    with checked_kernel(tmp_path) as client:
        reply = client.execute_interactive("example : True := by trivial", timeout=20)
        assert reply["content"]["status"] == "ok"
        if busy:
            msg_id = client.execute("#eval IO.sleep 5000")
            while True:
                msg = client.get_iopub_msg(timeout=10)
                if msg["parent_header"].get("msg_id") == msg_id and msg["msg_type"] == "execute_input":
                    break


def test_busy_proofs_skip_old_drafts_and_preserve_execution_order(kernel_client, tmp_path):
    pending = []

    def send(kind, cell, code):
        content = {"code": code}
        if kind != "execute":
            content.update(lean_cell_id=cell, cursor_pos=len(code))
        msg = kernel_client.session.msg(kind + "_request", content, metadata={"cellId": cell})
        kernel_client.shell_channel.send(msg)
        pending.append(msg["msg_id"])

    def receive():
        reply = kernel_client.get_shell_msg(timeout=10)
        assert reply["parent_header"]["msg_id"] == pending.pop(0)
        assert reply["content"]["status"] == "ok"
        return reply["content"]

    # Warm up Lean before timing the slow tactic. Wait for the shell to
    # start working on A before queuing B and the explicit runs.
    send("execute", "base", "def base : Nat := 40")
    assert receive()["execution_count"] == 1
    send("inspect", "a", "example : False := by sleep 5000")
    while True:
        msg = kernel_client.get_iopub_msg(timeout=10)
        if (msg["parent_header"].get("msg_id") == pending[0] and msg["msg_type"] == "status"
                and msg["content"]["execution_state"] == "busy"):
            break
    sleep(0.15)
    start = monotonic()
    marker = tmp_path / "obsolete"
    obsolete = f'#eval IO.FS.writeFile "{marker}" "ran"\nexample : False := by'
    send("inspect", "b", obsolete)
    send("complete", "b", obsolete + " tri")
    send("inspect", "one", obsolete)
    send("execute", "one", "def first := base + 1")
    send("execute", "two", "def second := first + 1")
    send("inspect", "b", "example : second = 41 := by")
    send("inspect", "b", "example : second = 42 := by")
    send("inspect", "a", "example : first = 41 := by")

    assert not receive()["found"]  # A was interrupted.
    assert not receive()["found"]  # B was skipped before it ran.
    assert receive()["matches"] == []
    assert not receive()["found"]  # Running a cell supersedes its preview.
    assert receive()["execution_count"] == 2
    assert receive()["execution_count"] == 3
    assert not receive()["found"]
    for goal in ("⊢ second = 42", "⊢ first = 41"):
        result = receive()["data"]["application/vnd.lean.proof+json"]
        assert result["goals"] == [goal] and not result["committed"]
    elapsed = monotonic() - start
    print(f"Two explicit runs and the latest goals for both proofs took {elapsed:.3f}s")
    assert elapsed < 4, "the superseded five-second tactic blocked the shell"
    assert not marker.exists()
    send("execute", "verify", "example : second = 42 := by rfl")
    assert receive()["execution_count"] == 4


@pytest.fixture
def kernel_request(kernel_client):
    return _requester(kernel_client)


def _requester(kernel_client, timeout=20):
    # JupyterLab forwards cell metadata on execution. NotebookClient omits it.
    def request(kind, *, cell="proof", metadata=None, **content):
        msg = kernel_client.session.msg(kind + "_request", content, metadata={
            "cellId": cell, "leanProof": cell == "proof", **(metadata or {}),
        })
        kernel_client.shell_channel.send(msg)
        reply = kernel_client.get_shell_msg(timeout=timeout)
        assert reply["parent_header"]["msg_id"] == msg["header"]["msg_id"]
        return reply

    return request


def test_active_toolchain_reported_after_first_check(kernel_request):
    assert kernel_request("kernel_info")["content"]["language_info"]["version"] == "4"
    reply = kernel_request("execute", cell="code", code="#eval Lean.versionString")
    version = reply["metadata"]["leanVersion"]
    assert version.startswith("4.")
    info = kernel_request("kernel_info")["content"]
    assert info["language_info"]["version"] == version
    assert version in info["banner"]


def test_lake_notebook_in_path_with_spaces(tmp_path):
    project = tmp_path / "Lean Project"
    notebook_dir = project / "Lessons" / "Part One"
    notebook_dir.mkdir(parents=True)
    copyfile(Path(__file__).parents[1] / "lean-toolchain", project / "lean-toolchain")
    (project / "lakefile.toml").write_text('name = "workbook"\n[[lean_lib]]\nname = "Tutorial"\n')
    (project / "Tutorial.lean").write_text("def demoValue : Nat := 37\n")
    with checked_kernel(tmp_path, cwd=str(notebook_dir)) as client:
        request = _requester(client, timeout=60)
        imported = request("execute", cell="imports", code="import Tutorial")
        assert imported["content"]["status"] == "ok", imported["content"]
        code = "theorem fromLibrary : demoValue = 37 := by\n  rfl"
        goals = preview(request, code, code.index("by") + 2)
        assert goals["goals"] == ["⊢ demoValue = 37"], goals
        assert not goals["committed"]
        result = request("execute", code=code)
        assert result["content"]["execution_count"] == 2
        assert execution_output(client, result).text.strip() == "No goals"
        check = request("execute", cell="use", code="#check fromLibrary")
        assert execution_output(client, check).text.strip() == "fromLibrary : demoValue = 37"


def test_mathlib_project(monkeypatch):
    """Opt in with the example in CONTRIBUTING.md. Never download Mathlib in CI."""
    if not (root := os.getenv("LEAN_NOTEBOOK_MATHLIB_PROJECT")):
        pytest.skip("Set LEAN_NOTEBOOK_MATHLIB_PROJECT to the prepared example directory")
    monkeypatch.chdir(Path(root) / "Lessons" / "Algebra")
    with run_kernel(kernel_name=KERNEL) as client:
        send = _requester(client, timeout=180)

        def request(kind, cell, code, **kwargs):
            reply = send(kind, cell=cell, code=code, **kwargs)
            assert reply["content"]["status"] == "ok", reply["content"]
            return reply["content"]

        request("execute", "imports", "import Mathlib\nimport MathInLean")
        proof = ("theorem square_seed (x : ℝ) :\n"
                 "    (x + notebookSeed)^2 = x^2 + 2*x*notebookSeed + (notebookSeed : ℝ)^2 := by\n"
                 "  ring")
        preview = request("inspect", "proof", proof, lean_cell_id="proof", lean_interactive=True,
                          cursor_pos=proof.index("by") + 2)
        data = preview["data"]["application/vnd.lean.proof+json"]
        goals = data["goals"]
        assert len(goals) == 1 and "notebookSeed" in goals[0]
        interactive = data["interactive"]
        target = interactive["goals"][0]["target"]
        info = request("inspect", "proof", "", lean_goal_info={
            "cell": "proof", "token": interactive["token"], "index": target["index"],
        }, cursor_pos=0)
        assert info["metadata"]["leanGoalInfo"]["type"] == "Prop"
        assert request("execute", "proof", proof)["execution_count"] == 2
        request("execute", "use", "#check square_seed")


def test_execution_and_preview_report_transitive_inputs(kernel_request):
    def run(cell, code):
        reply = kernel_request("execute", cell=cell, code=code)
        assert reply["content"]["status"] == "ok"
        return reply["metadata"]["leanDependencies"]

    assert run("base", "def seed := 3") == []
    assert run("helper", "def doubled := seed + seed") == ["base"]
    assert run("other", "def independent := 7") == []
    assert run("query", "#eval doubled") == ["base", "helper"]
    assert run("separate", "#eval independent") == ["other"]
    code = "example : doubled = 6 := by"
    reply = kernel_request("inspect", lean_cell_id="proof", code=code, cursor_pos=len(code))
    assert reply["content"]["metadata"]["leanDependencies"] == ["base", "helper"]


def test_completions_use_the_cell_context_without_executing_drafts(kernel_request):
    def complete(code, cell="proof", cursor=None, **extra):
        reply = kernel_request(
            "complete", cell=cell, code=code, cursor_pos=len(code) if cursor is None else cursor,
            lean_cell_id=cell, **extra,
        )["content"]
        assert reply["status"] == "ok"
        return reply

    def run(cell, code):
        return kernel_request("execute", cell=cell, code=code)["content"]

    assert run("imports", "import Std")["status"] == "ok"
    assert run("before", "def notebookNumber := 42")["status"] == "ok"
    assert run("proof", "theorem originalProof : True := by trivial")["status"] == "ok"
    assert run("after", "def laterNumber := 43")["status"] == "ok"
    assert complete("#check Std.HashM")["matches"][0] == "HashMap"
    assert complete("#check notebookNum")["matches"] == ["notebookNumber"]
    assert complete("#check originalPro")["matches"] == []
    assert complete("#check laterNum")["matches"] == ["laterNumber"]

    draft = "theorem draftProof (𝔸 : Prop) (hgreen : 𝔸) : 𝔸 := by\n  "
    assert complete(draft + "exa")["matches"][0] == "exact"
    local = complete(draft + "exact hgr")
    assert local["matches"][0] == "hgreen"
    assert local["metadata"]["leanKinds"][0] == "local"
    assert "draftProof" in complete(draft + "exact hgreen\n#check draftPro")["matches"]
    assert complete("#check noSuchIdentifierXYZ")["matches"] == []
    assert complete("#check draftPro", "fresh")["matches"] == []
    check = run("check", "#check originalProof\n#check laterNumber")
    assert check["status"] == "ok" and check["execution_count"] == 5


def test_completion_ranges_after_unicode_and_automatic_code_cell_requests(kernel_request, tmp_path):
    code = "example (𝔸 : Nat) : Nat := Nat.suZZ 𝔸"
    cursor = code.index("ZZ")
    reply = kernel_request("complete", code=code, cursor_pos=cursor)["content"]
    assert "succ" in reply["matches"]
    start, end = reply["cursor_start"], reply["cursor_end"]
    assert code[:start] + "succ" + code[end:] == code.replace("suZZ", "succ")

    marker = tmp_path / "side-effect"
    code = f'#eval IO.FS.writeFile "{marker}" "ran"\n#check List.ma'
    reply = kernel_request("complete", cell="plain", code=code, cursor_pos=len(code),
                           lean_cell_id="plain", lean_names_only=True)["content"]
    assert reply["matches"][0] == "map"
    assert reply["cursor_start"] == len(code) - 2
    assert reply["cursor_end"] == len(code)
    assert not marker.exists()


def execution_output(client, reply):
    while True:
        msg = client.get_iopub_msg(timeout=10)
        if msg["parent_header"].get("msg_id") != reply["parent_header"]["msg_id"]:
            continue
        if msg["msg_type"] in ("error", "stream", "display_data"):
            return nbformat.v4.output_from_msg(msg)
        assert msg["content"].get("execution_state") != "idle", "Missing execution output"


def test_proof_runs_produce_standard_notebook_outputs(kernel_client, kernel_request):
    proof = "example : True := by"
    opened = execution_output(kernel_client, kernel_request("execute", code=proof))
    assert opened.output_type == "display_data" and opened.metadata.leanProofState == "open"
    assert opened.data["text/plain"] == "1 goal remaining\n⊢ True"
    error = execution_output(kernel_client, kernel_request("execute", cell="code", code=proof))
    assert error.output_type == "error" and error.ename == "LeanError"
    assert "⊢ True" in error.evalue
    result = execution_output(kernel_client, kernel_request("execute", code=proof + "\n  trivial"))
    assert result.output_type == "stream" and result.name == "stdout"
    assert result.text.strip() == "No goals"


def preview(request, code, cursor=None):
    reply = request("inspect", code=code, cursor_pos=len(code) if cursor is None else cursor,
                    lean_cell_id="proof")
    return reply["content"]["data"]["application/vnd.lean.proof+json"]


def test_inserted_helper_and_failed_edit_in_a_moved_proof(kernel_request):
    original = "theorem result_ok : True := by trivial"
    revised = "theorem result_ok : answer = 42 := by rfl"

    def run(cell, code, count, status="ok", **metadata):
        reply = kernel_request("execute", cell=cell, code=code, metadata=metadata)
        assert reply["content"]["status"] == status
        assert reply["content"]["execution_count"] == count
        return reply["metadata"]

    run("proof", original, 1)
    assert any(m["severity"] == 1 for m in preview(kernel_request, revised)["messages"])
    run("helper", "def answer := 42", 2)
    # A move keeps the same JupyterLab cell ID. The proof can now see
    # the helper in both preview and execution, wherever it is displayed.
    assert preview(kernel_request, revised) == {"messages": [], "goals": [], "committed": False}
    run("use", "example : True := result_ok", 3)
    run("proof", revised.replace("rfl", "trivialityTypo"), 4, "error")
    run("use", "example : True := result_ok", 5)
    assert run("proof", revised, 6)["leanInvalidated"] == ["use"]
    run("use", "example : answer = 42 := result_ok", 7, deletedCells=["helper"])


def test_run_all_uses_existing_kernel_state_in_display_order(kernel_request):
    # A cold top-to-bottom run cannot read a definition below it.
    read = "#eval answer"
    define = "def answer := 42"
    assert kernel_request("execute", cell="read", code=read)["content"]["status"] == "error"
    assert kernel_request("execute", cell="def", code=define)["content"]["status"] == "ok"
    # Running all cells now succeeds, including a second pass through the
    # read cell after it already has a successful execution.
    for _ in range(2):
        for cell, code in [("read", read), ("def", define)]:
            assert kernel_request("execute", cell=cell, code=code)["content"]["status"] == "ok"


def test_run_all_continues_past_unfinished_exercise_until_real_error(kernel_client):
    # Like JupyterLab, enqueue the entire notebook with stop_on_error enabled.
    # Sending requests one at a time would miss an aborted queue.
    cells = [
        ("proof", "theorem exercise : True ∧ True := by\n  constructor"),
        ("use", "#check exercise"),
        ("independent", "#eval 6 * 7"),
        ("typo", "#check exercsie"),
        ("after", "#eval 0"),
    ]
    requests = []
    for cell, code in cells:
        msg = kernel_client.session.msg("execute_request", {"code": code, "stop_on_error": True},
                                        metadata={"cellId": cell, "leanProof": cell == "proof"})
        requests.append(msg["msg_id"])
        kernel_client.shell_channel.send(msg)
    replies = [kernel_client.get_shell_msg(timeout=20) for _ in cells]
    assert [r["parent_header"]["msg_id"] for r in replies] == requests
    assert [r["content"]["status"] for r in replies] == ["ok", "ok", "ok", "error", "aborted"]
    assert [r["content"]["execution_count"] for r in replies[:4]] == [1, 2, 3, 4]
    assert [r["metadata"].get("leanProofState") for r in replies[:4]] == ["open", "blocked", None, None]
    assert all("leanDiagnostics" not in r["metadata"] for r in replies[:2])
    opened, blocked, independent, typo = [execution_output(kernel_client, r) for r in replies[:4]]
    assert opened.data["text/plain"].startswith("2 goals remaining\ncase left")
    assert "case right" in opened.data["text/plain"]
    assert blocked.metadata.leanProofState == "blocked"
    assert blocked.data["text/plain"] == "Blocked by unfinished proof\nNeeds exercise"
    assert independent.text.strip() == "42"
    assert typo.ename == "LeanError" and "exercsie" in typo.evalue


def test_unfinished_proofs_only_explain_exact_missing_names(kernel_request):
    def run(cell, code, **meta):
        return kernel_request("execute", cell=cell, code=code, metadata=meta)

    proof = "theorem exercise : True := by"
    assert run("proof", proof)["metadata"]["leanProofState"] == "open"
    draft = "example : True := exercise"
    assert "blockedBy" not in preview(kernel_request, draft)  # Exclude the cell's own old draft.
    other = kernel_request("inspect", cell="other", code=draft, cursor_pos=len(draft),
                           lean_cell_id="other")["content"]["data"]["application/vnd.lean.proof+json"]
    assert other["blockedBy"] == ["exercise"] and not other["committed"]
    assert run("other", "#check exercise\n#check typo")["content"]["status"] == "error"
    assert run("other", "example : True := by")["content"]["status"] == "error"
    assert run("other", "example : True := by nope", leanProof=True)["content"]["status"] == "error"
    assert run("use", "theorem useIt : True := exercise")["metadata"]["leanProofState"] == "blocked"
    assert run("check", "#check useIt")["metadata"]["leanProofState"] == "blocked"
    assert run("proof", proof + " trivial")["content"]["status"] == "ok"
    for cell, code in [("use", "theorem useIt : True := exercise"), ("check", "#check useIt")]:
        fixed = run(cell, code)
        assert fixed["content"]["status"] == "ok" and "leanProofState" not in fixed["metadata"]
    # A subsequent unfinished edit leaves the previous working declaration available.
    assert run("proof", proof)["metadata"]["leanProofState"] == "open"
    for name in ["exercise", "useIt"]:
        again = run("again", f"example : True := {name}")
        assert again["content"]["status"] == "ok" and "leanProofState" not in again["metadata"]


def test_unfinished_names_are_scoped_and_retired_on_rerun_or_deletion(kernel_request):
    code = "namespace Demo\ntheorem exercise : True := by\nend Demo"
    assert kernel_request("execute", code=code)["metadata"]["leanProofState"] == "open"

    def check(name, deleted=None):
        return kernel_request("execute", cell="check", code="#check " + name,
                              metadata={"deletedCells": deleted or []})

    assert check("exercise")["content"]["status"] == "error"
    assert check("Demo.exercise")["metadata"]["leanProofState"] == "blocked"
    kernel_request("execute", code=code.replace("exercise", "other"))
    assert check("Demo.exercise")["content"]["status"] == "error"
    assert check("Demo.other")["metadata"]["leanProofState"] == "blocked"
    assert check("Demo.other", ["proof"])["content"]["status"] == "error"


def test_explicit_evaluation_is_never_replayed_by_proof_or_completion(kernel_request, tmp_path):
    counter = tmp_path / "counter"
    action = f'#eval IO.FS.withFile "{counter}" .append fun h => h.putStrLn "tick"'
    draft = action + "\n#check Nat.su"
    for cursor in (0, len(draft)):
        result = preview(kernel_request, draft, cursor)
        assert "#eval" in result["manual"] and not result["committed"]
    reply = kernel_request("complete", code=draft, cursor_pos=len(draft), lean_cell_id="proof")
    assert "succ" in reply["content"]["matches"] and not counter.exists()
    for count in (1, 2):
        reply = kernel_request("execute", code=action)["content"]
        assert reply["status"] == "ok" and reply["execution_count"] == count
        assert counter.read_text() == "tick\n" * count
        assert preview(kernel_request, action)["committed"]
    assert kernel_request("execute", code="def foo := 42", cell="later")["content"]["execution_count"] == 3
    assert counter.read_text() == "tick\ntick\n"


def test_hover_reads_checked_types_and_docs_without_executing_code(kernel_request, tmp_path):
    def hover(code, word, cell="proof"):
        reply = kernel_request("inspect", code=code, cursor_pos=code.index(word),
                               lean_hover_id=cell)["content"]
        assert reply["status"] == "ok"
        if not reply["found"]:
            assert reply["data"] == {}
            return None
        return reply["data"]["text/markdown"]

    marker = tmp_path / "runs"
    action = f'#eval IO.FS.writeFile "{marker}" "ran"'
    assert hover(action, "writeFile", "code") is None
    assert not marker.exists()

    declaration = action + "\n/-- Double a natural number. -/\ndef twice (n : Nat) := n + n"
    first = kernel_request("execute", cell="code", code=declaration)["content"]
    assert first["status"] == "ok" and first["execution_count"] == 1
    assert marker.read_text() == "ran"
    marker.unlink()
    proof = "example (𝔸 : Nat) (h : 𝔸 = 1) : twice 𝔸 = 2 := by\n  exact congrArg twice (h)"
    assert hover(proof, "h :") is None
    assert not marker.exists()
    assert preview(kernel_request, proof)["goals"] == []
    assert not marker.exists()
    assert "h : 𝔸 = 1" in hover(proof, "h :")
    assert "h : 𝔸 = 1" in hover(proof, "h)")
    twice = hover(proof, "twice")
    assert "twice (n : Nat) : Nat" in twice and "Double a natural number." in twice
    assert "twice (n : Nat) : Nat" in hover(declaration, "twice", "code")
    assert hover(proof + "\n" + action, "h :") is None
    assert hover(declaration + "\n" + action, "twice", "code") is None
    assert not marker.exists()
    assert "h : 𝔸 = 1" in hover(proof, "h :")
    final = kernel_request("execute", cell="after", code="#check twice")["content"]
    assert final["status"] == "ok" and final["execution_count"] == 2


def test_diagnostics_in_preview_and_execution_replies(kernel_request):
    kernel_request("execute", cell="before", code="def answer := 42")
    bad = kernel_request("execute", cell="code", code="#check missing")
    assert bad["content"]["status"] == "error"
    error, = bad["metadata"]["leanDiagnostics"]
    assert error["severity"] == 1 and "missing" in error["message"]
    assert (error["line"], error["column"], error["endLine"], error["endColumn"]) == (1, 8, 1, 15)
    assert "_lean_diagnostics" not in bad["content"]

    draft = "theorem unfinished : True := by sorry"
    warning, = preview(kernel_request, draft)["messages"]
    assert warning["severity"] == 2 and "sorry" in warning["message"]
    assert draft[warning["column"] - 1:warning["endColumn"] - 1] == "unfinished"
    ran = kernel_request("execute", code=draft)
    assert ran["content"]["status"] == "ok"
    assert ran["metadata"]["leanDiagnostics"] == [warning]
    fixed = draft.replace("sorry", "trivial")
    assert preview(kernel_request, fixed)["messages"] == []
    assert "leanDiagnostics" not in kernel_request("execute", code=fixed)["metadata"]


def test_completed_branch_distinguishes_remaining_goals_from_tactic_errors(kernel_request):
    code = "example (P Q : Prop) (h : P ∧ Q) : Q ∧ P := by\n  constructor\n  · exact h.2"
    result = preview(kernel_request, code)
    assert result["goals"] == []
    remaining, = result["messages"]
    assert remaining["unsolvedGoals"] and remaining["message"].endswith("⊢ P")
    ran = kernel_request("execute", code=code)
    assert ran["content"]["status"] == "ok" and ran["metadata"]["leanProofState"] == "open"

    wrong = preview(kernel_request, code.replace("h.2", "h.1"))
    assert any(m["severity"] == 1 and not m["unsolvedGoals"] for m in wrong["messages"])
    assert kernel_request("execute", code=code.replace("h.2", "h.1"))["content"]["status"] == "error"
    assert preview(kernel_request, code + "\n  · exact h.1")["messages"] == []


def test_preview_before_first_run_does_not_define_theorem_or_count_as_execution(kernel_request):
    book = nbformat.read(Path(__file__).parents[1] / "Lean.ipynb", as_version=4)
    code = next(c.source for c in book.cells if c.source.startswith("theorem swapAnd "))
    result = preview(kernel_request, code, code.index("constructor") + len("constructor"))
    assert [goal.split("⊢ ")[-1] for goal in result["goals"]] == ["Q", "P"]
    assert not result["committed"]
    check = kernel_request("execute", cell="check", code="#check swapAnd")["content"]
    assert check["status"] == "error" and check["execution_count"] == 1
    assert kernel_request("execute", code=code)["content"]["status"] == "ok"
    assert kernel_request("execute", cell="check", code="#check swapAnd")["content"]["status"] == "ok"


def test_proof_requests_through_jupyter(kernel_request):
    start = "theorem foo : True := by"
    done = start + "\n  trivial"
    first = kernel_request("execute", code=start)
    assert first["content"]["status"] == "ok" and first["metadata"]["leanProofState"] == "open"
    assert first["content"]["execution_count"] == 1
    assert not kernel_request("inspect", code=done, cursor_pos=0)["content"]["found"]

    incomplete = preview(kernel_request, start)
    assert incomplete["goals"] == ["⊢ True"]
    assert not incomplete["committed"]
    assert preview(kernel_request, done) == {
        "goals": [], "messages": [], "committed": False,
    }
    second = kernel_request("execute", code=done)["content"]
    assert second["status"] == "ok" and second["execution_count"] == 2
    assert preview(kernel_request, done)["committed"]


def test_renamed_theorem_is_available_only_after_successful_execution(kernel_request):
    old = "theorem oldName : True := by\n  trivial"
    new = old.replace("oldName", "newName")

    def run(cell, code, count, status="ok"):
        reply = kernel_request("execute", cell=cell, code=code)["content"]
        assert reply["status"] == status
        assert reply["execution_count"] == count

    run("proof", old, 1)
    # Moving the cursor changes the goals, not the applied theorem or execution count.
    for cursor, goals in [(new.index("by") + 2, ["⊢ True"]), (len(new), [])]:
        draft = preview(kernel_request, new, cursor)
        assert draft["goals"] == goals and not draft["messages"]
        assert not draft["committed"]
    run("check", "#check oldName", 2)
    run("check", "#check newName", 3, "error")

    broken = new.replace("trivial", "exact False")
    run("proof", broken, 4, "error")
    incomplete = preview(kernel_request, broken)
    assert any(m["severity"] == 1 for m in incomplete["messages"])
    assert not incomplete["committed"]
    assert preview(kernel_request, old)["committed"]
    run("check", "#check oldName", 5)

    run("proof", new, 6)
    applied = preview(kernel_request, new)
    assert applied["committed"]
    run("check", "#check newName", 7)
    run("check", "#check oldName", 8, "error")


def test_changed_definition_withdraws_applied_proof(kernel_request):
    def define(value):
        return kernel_request("execute", cell="def", code=f"def answer := {value}")

    code = "theorem answer_ok : answer = 42 := by rfl"
    define(42)
    assert kernel_request("execute", code=code)["content"]["status"] == "ok"
    assert "leanInvalidated" not in define(42)["metadata"]
    assert "leanInvalidated" not in define("missingName")["metadata"]
    assert preview(kernel_request, code)["committed"]
    assert define(43)["metadata"]["leanInvalidated"] == ["proof"]
    result = preview(kernel_request, code)
    assert not result["committed"]


def test_preview_of_a_withdrawn_proof_explains_how_to_restore_it(kernel_request):
    def run(key, code, **metadata):
        return kernel_request("execute", cell=key, code=code, metadata=metadata)

    base = "def seed := 1"
    proof = "theorem seed_one : seed = 1 := by rfl"
    use = "example : seed = 1 := by exact seed_one"
    run("base", base)
    run("proof", proof)
    run("use", use)
    assert set(run("base", base + " ")["metadata"]["leanInvalidated"]) == {"proof", "use"}
    checked = preview(kernel_request, proof)
    assert checked["goals"] == [] and checked["needsRun"] and not checked["committed"]
    attempt = run("use", use)
    assert attempt["content"]["status"] == "error"
    assert "Rerun the cell that defines `seed_one` first" in attempt["content"]["evalue"]
    assert attempt["metadata"]["leanDependencies"] == ["base", "proof"]
    typo = run("use", use + "Typo")
    assert "Unknown identifier" in typo["content"]["evalue"]
    assert "Rerun" not in typo["content"]["evalue"]
    assert run("proof", proof + "U")["content"]["status"] == "error"
    assert preview(kernel_request, proof)["needsRun"]
    assert run("proof", proof)["content"]["status"] == "ok"
    assert "needsRun" not in preview(kernel_request, proof)
    assert run("use", use)["content"]["status"] == "ok"
    run("base", base)
    assert "Rerun" not in run("use", use, deletedCells=["proof"])["content"]["evalue"]


def test_rebuild_inventory_and_failures_preserve_execution_state(kernel_request):
    def rebuild(key, source):
        return kernel_request("execute", code="", silent=True, store_history=False, cell=None,
                              metadata={"leanRebuild": {"id": key, "source": source, "proof": True}})

    def current():
        reply = kernel_request("inspect", code="", cursor_pos=0, lean_context=["base", "proof", "io"])
        return reply["content"]["metadata"]["leanContext"]

    base = "def seed := 21"
    proof = "theorem doubled : seed + seed = 42 := by rfl"
    assert current() == []
    assert rebuild("base", base)["metadata"]["leanRebuild"] == "restored"
    checked = rebuild("proof", proof)
    assert checked["content"]["execution_count"] == 0
    assert checked["metadata"]["leanDependencies"] == ["base"]
    assert current() == [["base", base, []], ["proof", proof, ["base"]]]

    unfinished = rebuild("proof", proof.removesuffix(" rfl"))
    assert unfinished["content"]["status"] == "error"
    assert "1 goal remaining" in unfinished["content"]["evalue"]
    invalid = rebuild("base", "def seed := missing")
    assert invalid["content"]["status"] == "error"
    assert "Unknown identifier" in invalid["content"]["evalue"]
    assert current() == [["base", base, []], ["proof", proof, ["base"]]]
    use = kernel_request("execute", cell="later", code="example : seed + seed = 42 := doubled")
    assert use["content"]["status"] == "ok"
    assert use["content"]["execution_count"] == 1
    changed = rebuild("base", "def seed := 22")
    assert set(changed["metadata"]["leanInvalidated"]) == {"proof", "later"}
    assert current() == [["base", "def seed := 22", []]]


def test_rebuild_skips_evaluations_and_stops_at_mixed_cells(kernel_request, tmp_path):
    path = tmp_path / "counter"
    action = f'IO.FS.withFile "{path}" .append fun h => h.putStrLn "tick"'

    def rebuild(source):
        return kernel_request("execute", code="", silent=True, store_history=False, cell=None,
                              metadata={"leanRebuild": {"id": "io", "source": source}})

    for prefix in ("#eval", "#eval!", "run_cmd", "run_elab", "run_meta"):
        reply = rebuild(f"-- no rerun\n{prefix} do\n  {action}")
        assert reply["metadata"]["leanRebuild"] == "skipped"
    source = f'#eval {action}\ndef seed := 21'
    assert "Run this cell explicitly" in rebuild(source)["content"]["evalue"]
    assert rebuild(f'def seed := 21\n#eval {action}')["content"]["status"] == "error"
    assert not path.exists()
    assert kernel_request("execute", cell="io", code=source)["content"]["execution_count"] == 1
    assert rebuild(source)["metadata"]["leanRebuild"] == "restored"
    assert kernel_request("execute", code="example : seed = 21 := by rfl")["content"]["status"] == "ok"
    assert path.read_text() == "tick\n"


def test_import_position_in_execution_preview_and_rebuild(kernel_request):
    code = "import Std"
    late = kernel_request("execute", cell="later", code=code, metadata={"leanFirstCell": False})
    assert late["content"]["status"] == "error"
    assert "first Lean cell" in late["content"]["evalue"]
    assert late["metadata"]["leanDiagnostics"][0]["column"] == 1
    preview = kernel_request("inspect", code=code, cursor_pos=len(code), lean_cell_id="later",
                             lean_first_cell=False)["content"]["data"]["application/vnd.lean.proof+json"]
    assert "first Lean cell" in preview["messages"][0]["message"]
    assert not preview["committed"]
    first = kernel_request("execute", cell="later", code=code, metadata={"leanFirstCell": True})
    assert first["content"]["status"] == "ok"
    moved = kernel_request("execute", code="", silent=True, cell=None, metadata={
        "leanRebuild": {"id": "later", "source": code, "first": False},
    })
    assert moved["content"]["status"] == "error" and "first Lean cell" in moved["content"]["evalue"]
    assert kernel_request("execute", cell="query", code="#check Std.HashMap")["content"]["status"] == "ok"


def test_inserted_first_import_explains_kernel_recovery(kernel_request):
    assert kernel_request("execute", cell="old", code="def old := 21")["content"]["status"] == "ok"
    result = kernel_request("execute", cell="new", code="import Std", metadata={"leanFirstCell": True})
    assert result["content"]["status"] == "error"
    message = result["content"]["evalue"]
    assert "Restart the kernel" in message and "Rebuild Lean Context Through This Cell" in message
    assert kernel_request("execute", cell="read", code="#check old")["content"]["status"] == "ok"


def test_interactive_goals_across_drafts_and_code_actions(kernel_request):
    def rich(cell, code, cursor=None):
        reply = kernel_request("inspect", code=code, lean_cell_id=cell, lean_interactive=True,
                               cursor_pos=len(code) if cursor is None else cursor)
        return reply["content"]["data"]["application/vnd.lean.proof+json"]

    def inspect(cell, token, index):
        reply = kernel_request("inspect", code="", cursor_pos=0, lean_goal_info={
            "cell": cell, "token": token, "index": index
        })
        return reply["content"]["metadata"]["leanGoalInfo"]

    assert kernel_request("execute", cell="previous", code="def a := 0")["content"]["status"] == "ok"
    source = "example (P Q : Prop) (h : P ∧ Q) : Q ∧ P := by\n  constructor"
    result = rich("a", source)
    assert not result.get("actions")
    token = result["interactive"]["token"]
    left, right = result["interactive"]["goals"]
    assert (left["case"], right["case"]) == ("left", "right")
    assert left["hypotheses"][-1]["names"] == ["h"]
    assert left["target"]["body"] == "Q"
    i = left["target"]["index"]
    rich("b", "example : True := by")
    assert inspect("b", token, i) is None
    assert inspect("a", token, i)["type"] == "Prop"
    earlier = rich("a", source, source.index("\n"))["interactive"]
    assert len(earlier["goals"]) == 1
    assert inspect("a", token, i) is None
    assert "interactive" not in preview(kernel_request, source)
    assert rich("a", "#eval 42")["manual"]
    assert inspect("a", earlier["token"], 0) is None
    solved = rich("a", source + "\n  · exact h.2\n  · exact h.1")
    assert solved["goals"] == [] and "interactive" not in solved

    tactic = "example (n : Nat) : n + 0 = n := by\n  simp?"
    suggested = rich("s", tactic)
    action = next(a for a in suggested["actions"] if "Nat.add_zero" in a["insert"])
    assert tactic[action["from"]:action["to"]] == "simp?"
    assert rich("s", tactic[:action["from"]] + action["insert"])["goals"] == []
    unused = rich("s", tactic.replace("simp?", "simp [Nat.add_zero, Nat.one_mul]"))
    assert any(a["insert"] == "simp [Nat.add_zero]" for a in unused["actions"])
