"""Install one built wheel and exercise its Jupyter kernel outside the checkout."""

import os
from pathlib import Path
import platform
from shutil import copyfile
import subprocess
import sys
from tempfile import TemporaryDirectory


def check_platform(wheel: Path):
    tests = Path(__file__).resolve().parent
    with TemporaryDirectory(prefix="Lean Notebook ") as tmp:
        root = Path(tmp)
        prefix = root / "Test Environment"
        python = prefix / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        env = {
            **os.environ,
            "PATH": os.pathsep.join([str(python.parent), os.environ["PATH"]]),
            "JUPYTER_PATH": str(prefix / "share" / "jupyter"),
            "JUPYTER_CONFIG_DIR": str(root / "config"),
            "JUPYTER_DATA_DIR": str(root / "data"),
            "JUPYTER_RUNTIME_DIR": str(root / "runtime"),
            "IPYTHONDIR": str(root / "ipython"),
        }
        env.pop("PYTHONPATH", None)
        env.pop("VIRTUAL_ENV", None)

        def run(*args):
            subprocess.run(args, check=True, cwd=root, env=env)

        print(f"{platform.platform()} / Python {platform.python_version()} / {wheel.name}", flush=True)
        copyfile(tests.parent / "lean-toolchain", root / "lean-toolchain")
        run("uv", "venv", "--python", sys.executable, prefix)
        run("uv", "pip", "install", "--python", python, wheel)
        run("uv", "pip", "check", "--python", python)
        run(python, tests / "check_wheel.py", wheel)
        run("lean", "--version")
        run("lake", "--version")

        # Check the wheel's own dependencies and discovery before adding test tools.
        run("uv", "pip", "install", "--python", python, "pytest>=8", "nbclient>=0.10")
        checks = [
            "test_sample_notebook",
            "test_active_toolchain_reported_after_first_check",
            "test_lake_notebook_in_path_with_spaces",
            "test_graceful_kernel_shutdown",
        ]
        suite = tests / "test_jupyter.py"
        run(python, "-m", "pytest", "-v", "-p", "no:cacheprovider",
            *(f"{suite}::{name}" for name in checks))


if __name__ == "__main__":
    wheel, = Path(sys.argv[1]).resolve().glob("*.whl")
    check_platform(wheel)
