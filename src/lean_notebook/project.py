"""Discover the notebook's Lean environment without running project code."""

from dataclasses import dataclass
from pathlib import Path
import re
import subprocess


class ServerError(Exception):
    pass


@dataclass(frozen=True)
class Project:
    directory: Path
    lake_root: Path | None

    @classmethod
    def discover(cls, directory: Path) -> "Project":
        directory = directory.resolve()
        for root in (directory, *directory.parents):
            if (root / "lakefile.toml").is_file() or (root / "lakefile.lean").is_file():
                return cls(directory, root)
        return cls(directory, None)

    @property
    def root(self) -> Path:
        return self.lake_root or self.directory

    @property
    def command(self) -> list[str]:
        command = ["lake", "serve", "--"] if self.lake_root else ["lean", "--server"]
        return [*command, "-Dserver.reportDelayMs=0"]

    def version(self, timeout: float) -> str:
        # LSP initialize reports the protocol server version. Ask the same
        # executable we'll launch, as Lake and lean can come from different
        # installations on PATH. Lake includes its Lean version in the output.
        tool = self.command[0]
        try:
            result = subprocess.run(
                [tool, "--version"], cwd=self.root, capture_output=True, text=True,
                errors="replace", timeout=timeout,
            )
        except OSError as exc:
            raise ServerError(f"Could not run `{tool} --version`. Install Lean 4 with Elan, "
                              f"put {tool} on PATH and restart JupyterLab.") from exc
        except subprocess.TimeoutExpired as exc:
            raise ServerError(f"Timed out selecting Lean. Run `{tool} --version` in {self.root} "
                              "to finish installing the toolchain, then retry.") from exc
        match = re.search(r"\bLean \(?version (4\.\d+\.\d+(?:-[\w.-]+)?)", result.stdout)
        if result.returncode or not match:
            detail = (result.stderr or result.stdout).strip()[-1000:]
            raise ServerError(f"Could not select Lean 4 in {self.root}. Check lean-toolchain and "
                              f"run `{tool} --version` with Elan, then restart the kernel.\n{detail}")
        version = match[1]
        pin = self.root / "lean-toolchain"
        if pin.is_file():
            # Stable aliases, custom toolchains and nightlies aren't release pins.
            release = re.fullmatch(r"leanprover/lean4:v?(4\.\d+\.\d+(?:-rc\d+)?)",
                                   pin.read_text(encoding="utf-8").strip())
            if release and release[1] != version:
                raise ServerError(f"Active Lean {version} differs from {pin} ({release[1]}). "
                                  "Check PATH, ELAN_TOOLCHAIN and Elan overrides, then restart the kernel.")
        return version

    def import_hint(self, message: str) -> str:
        lower = message.lower()
        if self.lake_root and "failed to configure the lake workspace" in lower:
            return (message + f"\nCheck the Lake configuration in {self.root} with "
                    "`lake build`, then restart the kernel.")
        if not any(part in lower for part in (
            "unknown module", "object file", "invalid import", "failed to build module",
            "setup-file", "incompatible version",
        )):
            return message
        if not self.lake_root:
            return message + "\nStart the kernel inside a Lake project that provides this module."
        mathlib = "For Mathlib, run `lake exe cache get` first. " if "mathlib" in lower else ""
        return (message + f"\nIn {self.root}, check the module name, Lake dependencies and "
                f"`lean --version`, then run `lake build` for the missing module. {mathlib}"
                "Restart the kernel after fixing the project.")
