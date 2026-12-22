"""Run with the Python interpreter that installed the wheel, outside the dev environment."""

from importlib.metadata import distribution
from pathlib import Path
import sys
from zipfile import ZipFile

from jupyter_client.kernelspec import KernelSpecManager
from jupyter_core.paths import jupyter_path
from jupyterlab_server.config import get_federated_extensions

import lean_notebook


def check_wheel(path: Path):
    root = Path(__file__).resolve().parents[1]
    package = distribution("lean-notebook")
    assert Path(lean_notebook.__file__).resolve().is_relative_to(Path(sys.prefix).resolve())
    assert package.metadata["License-Expression"] == "BSD-3-Clause"
    assert package.read_text("licenses/LICENSE") == (root / "LICENSE").read_text()
    with ZipFile(path) as wheel:
        for name in wheel.namelist():
            assert str(root).encode() not in wheel.read(name), f"Build path in {name}"

    share = Path(sys.prefix) / "share" / "jupyter"
    spec = KernelSpecManager().get_kernel_spec("lean_proof")
    assert Path(spec.resource_dir).samefile(share / "kernels" / "lean_proof")
    assert spec.display_name == "Lean 4"
    assert spec.argv == ["python", "-m", "lean_notebook", "-f", "{connection_file}"]

    extensions = get_federated_extensions(jupyter_path("labextensions"))
    extension = extensions["lean-proof-cells"]
    assert Path(extension["ext_dir"]).samefile(share / "labextensions")
    assert extension["install"]["packageName"] == "lean-notebook"
    assert extension["version"] == package.version
    lab = share / "labextensions" / "lean-proof-cells"
    assert (lab / extension["jupyterlab"]["_build"]["load"]).is_file()
    assert (lab / "schemas" / "lean-proof-cells" / "plugin.json").is_file()
    assert (lab / "static" / "third-party-licenses.json").is_file()
    print(f"Verified the installed kernel and JupyterLab extension for {path.name}")


if __name__ == "__main__":
    check_wheel(Path(sys.argv[1]))
