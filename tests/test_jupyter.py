from pathlib import Path

from jupyter_client.manager import run_kernel
import nbformat
from nbclient import NotebookClient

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


def test_proof_requests_through_jupyter():
    with run_kernel(kernel_name=KERNEL) as client:
        def request(kind, **content):
            msg = client.session.msg(kind + "_request", content, metadata={
                "cellId": "test", "leanProof": True,
            })
            client.shell_channel.send(msg)
            reply = client.get_shell_msg(timeout=20)
            assert reply["parent_header"]["msg_id"] == msg["header"]["msg_id"]
            return reply["content"]

        start = "theorem foo : True := by"
        done = start + "\n  trivial"
        first = request("execute", code=start)
        assert first["status"] == "error" and first["ename"] == "LeanError"
        assert first["execution_count"] == 1
        assert not request("inspect", code=done, cursor_pos=0)["found"]

        def preview(code):
            reply = request("inspect", code=code, cursor_pos=len(code), lean_cell_id="test")
            return reply["data"]["application/vnd.lean.proof+json"]

        assert preview(start)["goals"] == ["⊢ True"]
        assert preview(done) == {"goals": [], "messages": [], "committed": False}
        second = request("execute", code=done)
        assert second["status"] == "ok" and second["execution_count"] == 2
        assert preview(done)["committed"]
