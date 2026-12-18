# Lean 4 in JupyterLab

Open [Lean.ipynb](Lean.ipynb) for a short exercise with definitions, evaluation and proofs.
The **Lean 4 (proof cells)** kernel checks Lean code. A separate JupyterLab extension adds
Unicode input, Lean completions, syntax highlighting, indentation and an inline view of
the goals at the cursor.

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

## Type Lean symbols

In a Lean code or proof cell, type a backslash followed by an abbreviation. The extension
uses [Lean's VS Code Unicode library](https://www.npmjs.com/package/@leanprover/unicode-input).
An underline marks the active abbreviation. Complete, unambiguous entries such as
`\forall` (∀) and `\alpha` (α) expand immediately.

| Try | Result |
| --- | --- |
| `\to` then **Tab** | → |
| `\and` then **Space** | ∧ followed by a space |
| `\alp` then **Tab** | α, the shortest match |
| `\<>`, `\[[]]`, `\f<<>>` or `\norm` | ⟨⟩, ⟦⟧, «» or ‖‖ with the cursor inside |
| `\\` | One literal backslash |

Moving out of the abbreviation, typing a character that cannot continue it, or running
the cell also finishes it. Press **Escape** to keep the literal text. Paste leaves text
unchanged. Use **Undo** after a Tab conversion to recover the abbreviation.

Hover over a symbol for its abbreviations. Open **∀** in the notebook toolbar or press
**Ctrl+Alt+\\** (**⌘+Option+\\** on macOS) to search by name or glyph. Use the arrow keys
and **Enter** to insert the selected symbol. In notebook command mode the shortcut defaults
to copying it. Both actions are also in the command palette under **Lean**.

In **Settings → Settings Editor → Lean Unicode Input** you can change the leader, turn off
eager replacement, add languages or disable input. Markdown and other languages are off by
default. Custom translations use keys without the leader. For example,
`{"foo": "☺", "wrap": "⟨$CURSOR⟩"}` adds `\foo` and `\wrap`.
The current Lean imports determine which symbols are valid in a proof. For example, `\nat`
produces ℕ, but the bundled example uses `Nat` because it does not import Mathlib.

## Complete names and tactics

Type `#check Nat.su` in a **Code** cell to see suggestions such as `sub` and `succ`.
Use **↑** and **↓** to select one, **Tab** or **Enter** to insert it, and **Escape** to
dismiss the menu. **Ctrl+Space** requests suggestions at the cursor. **Ctrl+Enter** and
**Shift+Enter** run the cell as written, even with the menu open.

In a **Proof** cell, try typing `exa` after `by` and accept `exact`. Then type `hgr`
to complete the local hypothesis in this example.

```lean
example (hgreen : True) : True := by
  exact hgreen
```

Proof suggestions use the current draft. Automatic suggestions in **Code** cells look
up just the name in the context of earlier successful runs, including their imports.
Use **Ctrl+Space** for local names or tactics inside a Code cell. This asks Lean to
check the whole draft. Cells with explicit evaluation commands get name suggestions
only, even with **Ctrl+Space**.
Completion never adds a declaration to later cells or advances the execution count.

## Inspect types and documentation

Pause over a name in **Code** or **Proof** to see its Lean type and any available
documentation. In the sample notebook, run the definition of `twice` and the cell
below it, then hover over `twice` in `#eval twice 21`. In the live `swapAnd` proof,
hover over `h` in `h.2` to see `h : P ∧ Q`. Hover over `2` to inspect `And.right`.

Hover reads the document Lean has already checked. It never starts a proof preview,
runs a cell or rebuilds context. If the current version is unavailable, run the
**Code** cell or click into the **Proof** editor to update its preview. After a kernel
restart, rerun the earlier definitions you need.

## Indent Lean code

In **Code** and **Proof** cells, **Enter** adds two spaces after `by`, `do`, `where`,
`:=`, and `=>`. A standalone `match` and its `|` alternatives line up. Use **Backspace**
or **Shift + Tab** in the leading whitespace to return to the enclosing level.

Type `\.` and press **Enter** to start an indented block under a `·` bullet. After
a one-line proof such as `· exact h.2`, **Enter** lines up the next bullet. Pasting
keeps the original indentation.

## Work on a proof

1. Choose **Proof** from the toolbar's cell-type dropdown. Click inside the editor or
   press **Enter** with the cell selected to start the **Live** preview.
2. Type `example (n : Nat) : n = n := by`. Lean shows the goal `⊢ n = n` before you run the cell.
3. Press Enter after `by` and type `rfl`. The **Live** preview changes from `⊢ n = n` to **No goals**.
   Move the cursor back to the end of `by` to see the earlier goal.
4. Press **Ctrl + Enter** to run the proof and stay in the cell. Use **Shift + Enter**
   or the toolbar's **Run** button to execute and advance to the next cell. JupyterLab
   creates a new cell when you reach the end of the notebook.

The **No goals** heading is green after a run and in the preview. Only the
interactive preview says **Live**. Click in the editor or move the cursor to bring
it back without incrementing the execution count or changing what later cells can use.

When you finish a branch, the **Live** preview shows any remaining goals. For example,
after `· exact h.2` in `swapAnd`, the panel shows **1 goal remaining** with target `⊢ P`.
If you run the cell with that goal still open, Lean reports an error.

Lean underlines errors in red and warnings in gold. Hover over an underline to read the
message. A small triangle marks a missing expression at the end of a cell. Editing clears
the old marks immediately. In a **Proof** cell, goals update as you type. Live errors
and warnings wait for a 750 ms pause and for the completion menu to close. Running a
**Proof** or **Code** cell shows diagnostics immediately. For a proof that uses `sorry`,
Lean typically marks the declaration name.

Long proofs scroll inside the editor so the live goals stay visible below it. The editor
grows to about 55% of the notebook pane's height. Scroll within the goal panel to review
earlier hypotheses or additional goals. Short proofs use only the space they need.

You can keep editing several proofs while Lean is busy. A newer edit replaces an
obsolete preview of the same proof. During an explicit run, JupyterLab holds the latest
preview for each proof until the run finishes. Explicit runs keep their execution order.
A slow check that is still current can delay other cells.

Choose **Code** to turn off proof mode and keep the source and last execution output.
In a regular code cell, **Ctrl + Enter** runs the cell in place without changing its type.

A proof cell is a normal Jupyter code cell with `"leanProof": true` in its metadata.
Opening the notebook or selecting a cell in command mode leaves the preview off.
After clearing output or restarting the kernel, click in the proof or press **Enter**
to preview it again. Rerun any earlier definitions it needs after a restart.
The notebook stores the output from the last explicit execution.

## Control automatic checking

**Only check notebooks you trust.** Lean can run IO while elaborating tactics,
macros and custom commands. Opening a saved notebook does not start proof checks.
By default, clicking into a proof or entering edit mode starts its preview.

To edit without automatic elaboration, right-click a Code or Proof cell and choose
**Pause Lean Live Checking in Notebook**. The command is also in the command palette
under **Lean**. Pausing covers the whole notebook because cells share a Lean document.
It suspends previews and Lean completion, including **Ctrl+Space**. Explicit runs,
Unicode input and hover on already checked text remain available. Saving the notebook
preserves the pause. Choose **Resume Lean Live Checking in Notebook** to allow checking
on the next editor interaction.

The kernel reserves `#eval`, `#eval!`, `run_cmd`, `run_elab` and `run_meta` for explicit
runs. In a Proof cell containing one of these commands, a notice replaces the preview
and the last saved output stays visible. Running the cell again repeats the evaluation.
Later checks reuse ordinary declarations from the cell and omit the evaluation commands.
Keep declarations that later cells need outside those commands.

This safeguard recognizes explicit command syntax. Other Lean code, including imported
metaprograms and custom tactics, can still perform IO during checking or context
reconstruction. Pausing cannot undo effects or stop work already sent to Lean.

## Execution model

- Successful runs form one in-memory Lean file in execution order. Put imports first. The example
  uses only the bundled Lean libraries. This project does not install Mathlib.
- In JupyterLab, rerunning a cell replaces its previous declaration. A failed run preserves
  the last working version. Live edits do not change what later cells can use.
- Successfully changing a previously executed cell invalidates the cells executed after it.
  Deleting one does the same when JupyterLab next reports the deletion. Affected live previews
  close. Rerun those cells to restore their declarations.
  After reordering or inserting cells, **Restart Kernel and Run All Cells** establishes the new order.
- Lean accepts `sorry` with a warning. Check warnings before treating a proof as finished.

## Development

`src/lean_notebook` implements the Python kernel and keeps a single `lean --server` process.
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

- `make test` runs the real Lean and Jupyter tests, including the example notebook.
- `uv run --locked pytest -q -k evaluation` checks explicit runs and uses temporary
  file counters to detect repeated IO during editing and context rebuilds.
- `uv run --locked pytest -q -s -k busy_proofs` times two explicit runs and both
  updated proofs after replacing a five-second tactic in a warm kernel.
- `make test-frontend` type-checks the extension and tests indentation, completions, hover, diagnostics,
  live previews and Jupyter output. It also checks every entry in the installed Lean
  abbreviation table. Run `make setup` first.
- `make build` type-checks and rebuilds the installed extension after frontend edits.
  Refresh JupyterLab to load the new bundle. Use `make setup` after dependency changes.
- Restart the kernel after Python edits. To verify the local installation, use
  `uv run jupyter kernelspec list` and `uv run jupyter labextension list`.

See the [JupyterLab notebook actions](https://jupyterlab.readthedocs.io/en/stable/api/classes/notebook.NotebookActions-1.html)
and [Lean LSP extensions](https://lean-lang.org/doc/api/Lean/Data/Lsp/Extra.html) for the APIs used here.
