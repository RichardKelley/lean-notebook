from pathlib import Path

from jupyter_client.manager import run_kernel, start_new_kernel
import nbformat
from nbclient import NotebookClient
import pytest

from lean_notebook.install import KERNEL


def test_sample_notebook():
    path = Path(__file__).parents[1] / "Lean.ipynb"
    book = nbformat.read(path, as_version=4)
    nbformat.validate(book)
    assert book.metadata.kernelspec.name == KERNEL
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


@pytest.mark.parametrize("busy", [False, True], ids=["idle", "executing"])
def test_graceful_kernel_shutdown(tmp_path, busy):
    # run_kernel forces a kill on exit, bypassing the normal shutdown request.
    log = tmp_path / "kernel.log"
    with log.open("wb") as stderr:
        manager, client = start_new_kernel(kernel_name=KERNEL, stderr=stderr)
    process = manager.provisioner.process
    try:
        reply = client.execute_interactive("example : True := by trivial", timeout=20)
        assert reply["content"]["status"] == "ok"
        if busy:
            msg_id = client.execute("#eval IO.sleep 5000")
            while True:
                msg = client.get_iopub_msg(timeout=10)
                if msg["parent_header"].get("msg_id") == msg_id and msg["msg_type"] == "execute_input":
                    break
    finally:
        client.stop_channels()
        manager.shutdown_kernel()

    errors = log.read_text(errors="replace")
    assert process.returncode == 0, errors
    assert "broken pipe" not in errors.lower()
    assert "Traceback" not in errors


@pytest.fixture
def kernel_request(kernel_client):
    # JupyterLab forwards cell metadata on execution. NotebookClient omits it.
    def request(kind, *, cell="proof", **content):
        msg = kernel_client.session.msg(kind + "_request", content, metadata={
            "cellId": cell, "leanProof": cell == "proof",
        })
        kernel_client.shell_channel.send(msg)
        reply = kernel_client.get_shell_msg(timeout=20)
        assert reply["parent_header"]["msg_id"] == msg["header"]["msg_id"]
        return reply

    return request


def test_proof_runs_produce_standard_notebook_outputs(kernel_client, kernel_request):
    def execute(code):
        reply = kernel_request("execute", code=code)
        while True:
            msg = kernel_client.get_iopub_msg(timeout=10)
            if msg["parent_header"].get("msg_id") != reply["parent_header"]["msg_id"]:
                continue
            if msg["msg_type"] in ("error", "stream"):
                return nbformat.v4.output_from_msg(msg)
            assert msg["content"].get("execution_state") != "idle", "Missing proof output"

    proof = "example : True := by"
    error = execute(proof)
    assert error.output_type == "error" and error.ename == "LeanError"
    assert "⊢ True" in error.evalue
    result = execute(proof + "\n  trivial")
    assert result.output_type == "stream" and result.name == "stdout"
    assert result.text.strip() == "No goals"


def preview(request, code, cursor=None):
    reply = request("inspect", code=code, cursor_pos=len(code) if cursor is None else cursor,
                    lean_cell_id="proof")
    return reply["content"]["data"]["application/vnd.lean.proof+json"]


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
    first = kernel_request("execute", code=start)["content"]
    assert first["status"] == "error" and first["ename"] == "LeanError"
    assert first["execution_count"] == 1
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
