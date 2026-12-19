import os
from pathlib import Path
import subprocess

import pytest

from lean_notebook.project import Project, ServerError
from lean_notebook.server import ServerStopped, _timeout
from lean_notebook.session import Session


PIN = os.getenv("LEAN_NOTEBOOK_TEST_TOOLCHAIN") or (Path(__file__).parents[1] / "lean-toolchain").read_text().strip()


@pytest.fixture
def session(monkeypatch, tmp_path):
    (tmp_path / "lean-toolchain").write_text(PIN)
    monkeypatch.chdir(tmp_path)
    lean = Session()
    try:
        yield lean
    finally:
        lean.server.close()


def test_closest_lakefile_takes_precedence(tmp_path):
    child = tmp_path / "book"
    nested = child / "part 1"
    nested.mkdir(parents=True)
    (tmp_path / "lakefile.toml").touch()
    (child / "lakefile.lean").touch()
    assert Project.discover(nested).lake_root == child.resolve()
    assert Project.discover(tmp_path).lake_root == tmp_path.resolve()


@pytest.mark.parametrize("directory", [".", "Lessons/Part one"])
def test_lake_imports(monkeypatch, tmp_path, directory):
    (tmp_path / "lean-toolchain").write_text(PIN)
    (tmp_path / "lakefile.toml").write_text('name = "workbook"\n[[lean_lib]]\nname = "Tutorial"\n')
    (tmp_path / "Tutorial.lean").write_text("def demoValue : Nat := 37\n")
    path = tmp_path / directory
    path.mkdir(parents=True, exist_ok=True)
    monkeypatch.chdir(path)
    lean = Session()
    try:
        assert lean.server.uri == (path.resolve() / "Notebook.lean").as_uri()
        assert lean.server.version is None and not (tmp_path / ".lake").exists()
        failure = lean.check("import MissingModule", "imports")
        assert lean.server.version == PIN.split(":v")[1]
        assert failure.failed and "lake build" in failure.text()
        assert not lean.check("import Tutorial", "imports").failed
        assert lean.check("#eval demoValue", "use").text() == "37"
        assert not (path / "Notebook.lean").exists()
    finally:
        lean.server.close()


def test_toolchain_execution_diagnostics_and_cursor_goals(session):
    assert session.server.project.lake_root is None
    assert not session.check("def seed : Nat := 42", "base").failed
    assert session.server.version == PIN.split(":v")[1]
    assert session.check("#eval Lean.versionString", "version").text() == f'"{session.server.version}"'
    error = session.check("#check missingName", "check")
    assert error.failed and error.text().startswith("1:8: error:")
    assert error.messages[0]["code"] == "lean.unknownIdentifier"
    proof = "theorem answer : seed = 42 := by\n  rfl"
    result = session.check(proof, "proof", preview=True, cursor=proof.index("by") + 2)
    assert result.goals == ["⊢ seed = 42"]
    assert session.check(proof, "proof", proof=True, cursor=len(proof)).text() == "No goals"
    assert session.check("#check answer", "use").text() == "answer : seed = 42"


def test_missing_standalone_import(session):
    result = session.check("import MissingModule", "imports")
    assert result.failed and "inside a Lake project" in result.text()


def test_missing_or_wrong_toolchain(monkeypatch, tmp_path):
    project = Project.discover(tmp_path)
    monkeypatch.setenv("PATH", "")
    with pytest.raises(ServerError, match="Elan.*PATH"):
        project.version(1)
    (tmp_path / "lean-toolchain").write_text(PIN)
    for version, message in [("3.51.1", "Could not select Lean 4"), ("4.1.0", "ELAN_TOOLCHAIN")]:
        output = subprocess.CompletedProcess(["lean"], 0, f"Lean (version {version})", "")
        monkeypatch.setattr(subprocess, "run", lambda *args, **kwargs: output)
        with pytest.raises(ServerError, match=message):
            project.version(1)


def test_missing_lake(tmp_path, monkeypatch):
    (tmp_path / "lakefile.lean").touch()
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("PATH", "")
    with pytest.raises(ServerError, match="lake --version.*PATH"):
        Session().check("#check Nat", "check")


def test_missing_goal_request(session, monkeypatch):
    assert not session.check("def seed := 42", "base").failed
    server = session.server
    send = server._send

    def without_goals(**message):
        if message.get("method") == "$/lean/plainGoal":
            server._inbox.put({"id": message["id"], "error": {"code": -32601, "message": "Method not found"}})
        else:
            send(**message)

    monkeypatch.setattr(server, "_send", without_goals)
    with pytest.raises(ServerError, match=r"plainGoal.*lean-toolchain"):
        session.check("example : True := by", "proof", preview=True, cursor=20)
    assert session.check("#eval seed", "use").text() == "42"


def test_unavailable_goals_have_actionable_message(session, monkeypatch):
    server = session.server
    server.version = "4.1.0"
    monkeypatch.setattr(server, "_query", lambda *args, **kwargs: {"goals": ["ok", {}]})
    with pytest.raises(ServerError, match=r"4\.1\.0.*plainGoal.*lean-toolchain"):
        session.check("example : True := by", "proof", preview=True, cursor=20)


def test_timeout_configuration(monkeypatch):
    monkeypatch.delenv("LEAN_NOTEBOOK_TIMEOUT", raising=False)
    assert _timeout() == 90
    for value in ("", "never", "0", "-10", "nan", "inf"):
        monkeypatch.setenv("LEAN_NOTEBOOK_TIMEOUT", value)
        with pytest.raises(ServerError, match="LEAN_NOTEBOOK_TIMEOUT"):
            _timeout()


def test_timeout_and_retry_preserve_successful_cells(session, monkeypatch):
    assert not session.check("def seed := 42", "base").failed
    # Set the short limit only after the cold start.
    monkeypatch.setenv("LEAN_NOTEBOOK_TIMEOUT", "0.15")
    session.server.timeout = _timeout()
    slow = "theorem slow : seed = 42 := by\n  sleep 600\n  rfl"
    with pytest.raises(ServerStopped, match="timed out after 0.15.*LEAN_NOTEBOOK_TIMEOUT"):
        session.check(slow, "slow")
    assert "slow" not in session.cells
    monkeypatch.setenv("LEAN_NOTEBOOK_TIMEOUT", "20")
    assert not session.check(slow, "slow").failed
    assert session.server.timeout == 20
    assert session.check("#eval seed", "use").text() == "42"


def test_server_exit_in_flight(session, monkeypatch):
    assert not session.check("def seed := 42", "base").failed
    server = session.server
    send = server._send

    def exit_on_check(**message):
        send(**message)
        if message.get("method") == "textDocument/waitForDiagnostics":
            server._process.kill()

    with monkeypatch.context() as patch:
        patch.setattr(server, "_send", exit_on_check)
        with pytest.raises(ServerStopped, match="server exited.*rerun"):
            session.check("example : True := by sleep 4000", "slow")
    assert session.check("#eval seed", "use").text() == "42"
