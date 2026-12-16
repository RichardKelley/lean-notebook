"""Register a separate kernel in the current Python environment."""

import json
from pathlib import Path
import sys

KERNEL = "lean_proof"


def install():
    target = Path(sys.prefix) / "share" / "jupyter" / "kernels" / KERNEL
    target.mkdir(parents=True, exist_ok=True)
    spec = {
        "argv": [sys.executable, "-m", "lean_notebook", "-f", "{connection_file}"],
        "display_name": "Lean 4 (proof cells)",
        "language": "lean",
    }
    (target / "kernel.json").write_text(json.dumps(spec, indent=2) + "\n")
    print(f"Registered {spec['display_name']} in {target}")


if __name__ == "__main__":
    install()
