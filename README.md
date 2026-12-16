# Lean 4 in JupyterLab

Open [Lean.ipynb](Lean.ipynb) for a short exercise with definitions, evaluation and two proofs.
The **Lean 4 (proof cells)** kernel checks Lean code. A separate JupyterLab extension adds syntax
highlighting, indentation and an inline view of the goals at the cursor.

## Start

Use a terminal in this directory with [Elan](https://github.com/leanprover/elan),
[uv](https://docs.astral.sh/uv/), Node.js with npm, and Make on your path.
The project pins Lean 4.36.0 and uses Python 3.12. The frontend was tested with Node.js 24.

```sh
lean --version
make setup
make lab
```

Elan can fetch the pinned toolchain on the first invocation. Setup installs the kernel and
links the built extension inside the project's `.venv`. It leaves other Jupyter kernels alone.
After setup, use `make lab` to reopen the notebook. Stop the server with Ctrl+C in its terminal.

For a kernel-only setup, use `make kernel` followed by `make lab`. The sample still runs as
ordinary Lean code without the extension. For a new notebook, select **Lean 4 (proof cells)**.

## Work on a proof

1. Select a code cell and click **Proof cell** in the notebook toolbar. The sample's theorem
   cells already have this setting.
2. Enter a statement such as `example (n : Nat) : n = n := by`. Press **Shift + Enter** or
   click the toolbar's **Run proof** triangle. An unfinished proof stays editable.
3. Press Enter after `by` and type `rfl`. The panel changes from `⊢ n = n` to **No goals**.
   Move the cursor back to the end of `by` to see the earlier goal.
4. Run the cell again to apply changes. Click **Proof cell** again to return to ordinary code.
   Clearing the output or restarting the kernel stops live checking until the next run.

A proof cell is a normal Jupyter code cell with `"leanProof": true` in its metadata.
Opening a saved notebook leaves checking off until you run the cell. The panel shows a live
preview. The notebook stores the output from the last explicit execution. After reopening,
rerun the cells needed to restore the Lean context.

## Execution model

- Successful runs form one in-memory Lean file in execution order. Put imports first. The example
  uses only the bundled Lean libraries. This project does not install Mathlib.
- In JupyterLab, rerunning a cell replaces its previous declaration. A failed run preserves
  the last working version. Live edits do not change what later cells can use.
- Successfully changing a previously executed cell invalidates the cells executed after it.
  Deleting one does the same when JupyterLab next reports the deletion. Rerun the later cells.
  After reordering or inserting cells, **Restart Kernel and Run All Cells** establishes the new order.
- Lean accepts `sorry` with a warning. Check warnings before treating a proof as finished.
- Use trusted code. Lean elaboration can run code, including tactics and `#eval` with IO.
  Live checks can repeat side effects. Keep effectful commands out of proof cells.

## Development

`src/lean_notebook` implements the Python kernel and keeps a single `lean --server` process.
The extension in `frontend/src` listens for JupyterLab execution, edit and cursor events.
It sends a debounced Jupyter inspection request with the cell ID. The kernel waits for Lean's
diagnostics and queries `$/lean/plainGoal` at the cursor. These inspections leave Jupyter's
execution count unchanged. The extension discards stale responses.

- `make test` runs the real Lean and Jupyter tests, including the example notebook.
- `make build` type-checks and rebuilds the installed extension after frontend edits.
  Refresh JupyterLab to load the new bundle. Use `make setup` after dependency changes.
- Restart the kernel after Python edits. To verify the local installation, use
  `uv run jupyter kernelspec list` and `uv run jupyter labextension list`.

See the [JupyterLab notebook actions](https://jupyterlab.readthedocs.io/en/stable/api/classes/notebook.NotebookActions-1.html)
and [Lean LSP extensions](https://lean-lang.org/doc/api/Lean/Data/Lsp/Extra.html) for the APIs used here.
