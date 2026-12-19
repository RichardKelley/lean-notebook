"""Exercise the same prebuilt wheel on the minimum and newest supported JupyterLab."""

import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


def check_jupyterlab():
    with TemporaryDirectory(prefix="lean-jupyterlab-") as tmp:
        subprocess.run(["uv", "build", "--wheel", "--no-sources", "--out-dir", tmp], check=True)
        wheel, = Path(tmp).glob("*.whl")

        # Leave the second install unconstrained so the wheel's own dependency
        # selects the newest compatible release, independently of uv.lock.
        for name, constraints in [("minimum", ["jupyterlab==4.5.0"]), ("current", [])]:
            prefix = Path(tmp) / name
            subprocess.run(["uv", "venv", "--python", sys.executable, prefix], check=True)
            subprocess.run(["uv", "pip", "install", "--python", prefix, wheel, *constraints], check=True)
            subprocess.run(
                ["npm", "--prefix", "frontend", "run", "test:e2e", "--", "--grep", "@compat"],
                env={**os.environ, "LEAN_NOTEBOOK_TEST_PREFIX": str(prefix)},
                check=True,
            )


if __name__ == "__main__":
    check_jupyterlab()
