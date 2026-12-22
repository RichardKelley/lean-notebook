# Contributing to lean-notebook

## Run from a source checkout

Install [Elan](https://github.com/leanprover/elan), [uv](https://docs.astral.sh/uv/),
Node.js with npm, and Make. The project pins Lean 4.36.0 and uses Python 3.12.
The frontend was tested with Node.js 24. From the repository root, run

```sh
lean --version
make setup
make lab
```

Elan can fetch the pinned toolchain on the first run. `make setup` builds the
JupyterLab extension and installs it with the kernel in the project's `.venv`. Use
`make lab` to reopen [Lean.ipynb](Lean.ipynb) and **Ctrl+C** in the terminal
to stop the server.

To work on the kernel alone, run `make kernel` followed by `make lab`. This
works without Node.js or npm and leaves any previously built extension in place.

- After a Python change, restart the kernel.
- After a frontend change, run `make build` to type-check and rebuild the
  extension, then refresh JupyterLab.
- After a dependency change, run `make setup` again.

To verify the local installation, run `uv run jupyter kernelspec list` and
`uv run jupyter labextension list`.

## How live proofs work

`src/lean_notebook` implements the Python kernel and manages one Lean language server.
The extension in `frontend/src` listens for JupyterLab execution, edit and cursor events.
It sends a debounced Jupyter inspection request with the cell ID. The kernel waits for Lean's
diagnostics and queries `$/lean/plainGoal` at the cursor. These inspections leave Jupyter's
execution count unchanged. The extension discards stale responses. The kernel uses
ipykernel 7's shell receiver thread to flag outdated preview and completion requests
by client and cell. The shell processes requests in order, skips superseded drafts
and sends `$/cancelRequest` to Lean when a pending query becomes obsolete.
CodeMirror displays cell-relative diagnostics from live inspections and execution replies. Diagnostic
tooltips use the existing messages. Type tooltips send a separate inspection request
with `lean_hover_id` and query `textDocument/hover` only on matching source.

With `lean_interactive` enabled, the kernel also asks Lean for interactive goals
and local code actions. Lean RPC references stay in the kernel. A term inspection
identifies the cell, goal snapshot and term index. This allows inspecting one
proof after Lean has checked another. The kernel retains up to 16 goal snapshots.
If a snapshot expires, move the cursor in that proof to request a fresh one.
Action ranges are checked against the virtual document and converted to UTF-16
offsets within the cell. CodeMirror applies a selected action in one transaction.

See the [JupyterLab notebook actions](https://jupyterlab.readthedocs.io/en/stable/api/classes/notebook.NotebookActions-1.html)
and [Lean LSP extensions](https://lean-lang.org/doc/api/Lean/Data/Lsp/Extra.html) for the APIs used here.

## Running tests

- `make test` runs the real Lean and Jupyter tests, including the example notebook.
- `LEAN_NOTEBOOK_TEST_TOOLCHAIN=leanprover/lean4:v4.37.0 uv run --locked pytest -q tests/test_project.py`
  runs the project and compatibility checks in temporary directories with a different Elan pin.
- The [optional Mathlib test](#optional-mathlib-test) runs only when you set
  `LEAN_NOTEBOOK_MATHLIB_PROJECT` to the prepared Lake project directory.
- `uv run --locked pytest -q -k evaluation` checks explicit runs and uses temporary
  file counters to detect repeated IO during editing and context rebuilds.
- `uv run --locked pytest -q -s -k busy_proofs` times two explicit runs and both
  updated proofs after replacing a five-second tactic in a warm kernel.
- `make test-frontend` type-checks the extension and tests indentation, completions, hover, diagnostics,
  live previews and Jupyter output. It also checks every entry in the installed Lean
  abbreviation table. Run `make setup` first.
- `make test-e2e` rebuilds the extension and runs the [JupyterLab browser tests](#jupyterlab-browser-tests).
- `make test-compat` builds one wheel and checks it in two temporary environments
  with JupyterLab 4.5.0 and the newest compatible JupyterLab 4 release.
- [Installed wheel tests](#installed-wheel-tests) check the kernel on Linux, Windows and macOS.

### Optional Mathlib test

The [Mathlib kernel test](tests/test_jupyter.py) imports Mathlib and a local
module from a notebook directory nested inside a Lake project. To prepare the
project, create these three files in a new, empty directory outside the checkout.

**`lean-toolchain`**

```text
leanprover/lean4:v4.36.0
```

**`lakefile.toml`**

```toml
name = "math_in_lean"

[[lean_lib]]
name = "MathInLean"

[[require]]
name = "mathlib"
scope = "leanprover-community"
rev = "v4.36.0"
```

**`MathInLean.lean`**

```lean
def notebookSeed : Nat := 11
```

Run these commands from the new project directory. The initial download can be large.

```sh
lean --version
lake update
lake exe cache get
lake build MathInLean
mkdir -p Lessons/Algebra
```

Back in the `lean-notebook` checkout, run the tests with the absolute path to
the directory containing `lakefile.toml`.

```sh
LEAN_NOTEBOOK_MATHLIB_PROJECT=/path/to/math_in_lean make test
```

### Installed wheel tests

The [platform workflow](https://github.com/RichardKelley/lean-notebook/actions/workflows/platforms.yml) builds one wheel on
Ubuntu, then installs that same file in fresh Python 3.12 environments on
Ubuntu 24.04 (x64), Windows Server 2025 (x64) and macOS 15 (Apple silicon).
Each runner uses the release in `lean-toolchain` (Lean 4.36.0) and reports the
exact Python, JupyterLab and Lean versions in its log.

The checks verify kernel and extension discovery, execute `Lean.ipynb`, and
query a live goal from a notebook nested in a Lake project. The test runs the
proof and checks its theorem in a later cell. Both the environment and project
paths contain spaces. Shutdown is tested while idle and during execution.
These are kernel and installation checks. The separate browser workflow tests
the interactive JupyterLab interface on Ubuntu.

To repeat the checks with [uv](https://docs.astral.sh/uv/) and Elan, download
the workflow's `wheel` artifact and extract its single `.whl` file into
`dist/`, or build it locally with `make dist`. From the checkout, run the
same command in PowerShell or a POSIX shell.

```sh
uv run --no-project --python 3.12 tests/check_platform.py dist
```

The last argument can be any directory containing exactly one wheel.
The temporary environment and project are removed when the checks finish.

### JupyterLab browser tests

After `make setup`, install Playwright's headless Chromium once and run the suite.

```sh
frontend/node_modules/.bin/playwright install --only-shell chromium
make test-e2e
```

On Linux, add `--with-deps` to the install command if Chromium needs system libraries.
The browser is only needed for these tests. Each test starts its own JupyterLab server
on a loopback port with a temporary notebook directory, settings and runtime files.
The suite uses a copy of `Lean.ipynb` and short exercise notebooks. You can leave
your own JupyterLab session open.

Run `make test-compat` after the same browser setup to check the supported
versions. The tests use the toolbar to create a Proof, open the Unicode picker
with its shortcut, exercise **Ctrl+Enter** and **Shift+Enter**, and check the
saved metadata after reopening. They also apply and undo a Lean suggestion.
A separate test disables the extension in the
temporary server's configuration, runs a saved proof and checks the theorem in
a later cell. Your JupyterLab settings are unchanged.

The [Playwright tests](https://github.com/RichardKelley/lean-notebook/blob/main/frontend/e2e/notebook.spec.mjs)
check editor focus, keyboard and toolbar execution, live goals, errors and corrections, theorem availability,
clearing output, switching cell types, kernel restarts and Run All. They check
context recovery, stopping a rebuild, saved results and stale
results across edits, moves, insertion, deletion and undo, and observe kernel
requests to detect unexpected checks and executions. They exercise inspection across
two live proofs and compare Code and Proof highlighting in light and dark themes.

To repeat a single scenario after a build, run
`npm --prefix frontend run test:e2e -- --grep "Run All" --repeat-each=3`.
On failure, look in `frontend/test-results/` for the screenshot, server log and
`trace.zip`. Open a trace with `frontend/node_modules/.bin/playwright show-trace PATH_TO_TRACE_ZIP`.
The [GitHub Actions workflow](https://github.com/RichardKelley/lean-notebook/blob/main/.github/workflows/jupyterlab.yml)
runs the suite on pull requests and pushes to `main`, and saves failures as the
`jupyterlab-failures` artifact.

## Release to PyPI

Run `make setup` once, then `make dist` to rebuild the extension and create the
wheel and source archive in `dist/`. Both include the compiled frontend. A plain
`uv build` on a fresh checkout skips the frontend build.

In PyPI's [Trusted Publishing settings](https://pypi.org/manage/account/publishing/),
use project `lean-notebook`, owner `RichardKelley`, repository `lean-notebook`,
workflow filename `publish.yml` and environment `pypi`. Configure the matching
`pypi` environment in the repository's GitHub settings.

Run **Actions → Publish to PyPI → Run workflow** to test the build, install the
wheel into a clean environment and exercise it in JupyterLab. This manual run
keeps the distributions as GitHub artifacts and skips publication.

To publish, match the versions in `pyproject.toml`, `frontend/package.json` and
their lockfiles, then publish a stable GitHub release tagged `v<version>`
(for example, `v0.2.0`). The workflow checks the tag, rebuilds and tests the
artifacts, then uploads them using Trusted Publishing.
