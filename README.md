# Lean 4 in JupyterLab

Open [Lean.ipynb](https://github.com/RichardKelley/lean-notebook/blob/main/Lean.ipynb)
for a short exercise with definitions, evaluation and proofs.
The **Lean 4 (proof cells)** kernel checks Lean code. A separate JupyterLab extension adds
Unicode input, Lean completions, syntax highlighting, indentation and an inline view of
the goals at the cursor.

## Install

Install [Lean 4 with Elan](https://github.com/leanprover/elan) separately.
Run `lean --version` in your notebook directory to confirm Lean is on your PATH.
The demo uses Lean 4.36.0. In a Python 3.11 or newer environment, run

```sh
python -m pip install lean-notebook
jupyter lab
```

Choose **Lean 4 (proof cells)** in the launcher. The package installs the kernel
and the prebuilt extension together. You can use them without Node.js, npm or a
separate registration step. If JupyterLab was already running, restart the server
and refresh your browser.

For local libraries and Mathlib, [open a notebook in a Lake project](#lake-and-mathlib).
For the tested Lean releases, see [Toolchain compatibility](#toolchain-compatibility).

To update, run `python -m pip install --upgrade lean-notebook`. To remove the
kernel and extension, run `python -m pip uninstall lean-notebook` in the same
environment. Lean and JupyterLab remain installed.

## JupyterLab support and other clients

The interactive editor supports **JupyterLab 4.5.0 through 4.x**. We tested the
same wheel on JupyterLab 4.5.0 and 4.7.0 with Python 3.12 and Lean 4.36.0.
The package installs JupyterLab, the `lean_proof` kernel and the
`lean-proof-cells` extension together.

| To do this | What you need |
| --- | --- |
| Run Lean, check theorems and use their declarations in later cells | A Jupyter client connected to the Lean kernel, with Lean 4 on the kernel's PATH |
| Choose **Proof**, see goals as you edit, use Unicode input, or rebuild Lean context | The Lean kernel and the enabled extension in a supported JupyterLab |

A saved Proof is a standard code cell with `"leanProof": true` in its metadata.
With the extension disabled, JupyterLab shows **Code**. You can still execute the
proof with **Shift+Enter** and run `#check` on the theorem in the next cell.
Results appear as ordinary notebook output. Saving in JupyterLab preserves the
Proof marker, so the live editor is available again when you re-enable the extension.

Other clients may omit cell metadata when executing or saving a notebook.
If the kernel receives no `leanProof` flag, an unfinished proof is a Lean error
and can stop **Run All**. A completed theorem can succeed silently. If a client
removes the marker on save, select **Proof** again in JupyterLab to restore it.
The extension's controls, live goals and stale warnings are specific to JupyterLab.

If **Proof** is missing, check the notebook's selected kernel and run
`jupyter labextension list` in the environment that starts JupyterLab.
Look for `lean-proof-cells` marked `enabled` and `OK`.

## Run from a source checkout

Use a terminal in this directory with [Elan](https://github.com/leanprover/elan),
[uv](https://docs.astral.sh/uv/), Node.js with npm, and Make on your path.
The project pins Lean 4.36.0 and uses Python 3.12. The frontend was tested with Node.js 24.

```sh
lean --version
make setup
make lab
```

Elan can fetch the pinned toolchain on the first invocation. Setup installs the kernel and
the built extension inside the project's `.venv`. It leaves other Jupyter kernels alone.
After setup, use `make lab` to reopen the notebook. Stop the server with Ctrl+C in its terminal.

On a fresh checkout, `make kernel` followed by `make lab` runs the sample without
building the extension. This also works without Node.js or npm. If you previously
built the extension, `make kernel` leaves it in place.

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
up just the name in the running kernel, including imports and definitions run below the cell.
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
restart, [rebuild the definitions you need](#rebuild-lean-context).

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

The **No goals** heading is normally green after a run and in the preview.
Click in the editor or move the cursor to bring back the **Live** preview
without incrementing the execution count or changing what later cells can use.

When you finish a branch, the **Live** preview shows any remaining goals. For example,
after `· exact h.2` in `swapAnd`, the panel shows **1 goal remaining** with target `⊢ P`.
Running the proof with a goal still open saves the remaining goals in the output.
Click back in the editor to continue working.

### Inspect a goal

Click a hypothesis name or a term in a **Live** goal to see its type below the
goals. For example, in `example (n : Nat) : n + 0 = n := by`, click `0` to see
`0 : Nat` or the plus sign to inspect the sum. Use **Left** and **Right** to
move between terms, including enclosing expressions, and **Enter** or **Space**
to inspect one. **Escape** closes the result. Each proof has its own selection.
Moving the proof cursor refreshes the goals and clears the selection.

If Lean only supplies text, the goals are still readable. This includes remaining
branches when the cursor is at the end of a completed branch. Saved notebook
outputs stay plain text.

### Apply a suggestion

Try this in a **Proof** cell.

```lean
example (n : Nat) : n + 0 = n := by
  simp?
```

When Lean offers a replacement, review the change and choose **Apply** to
replace the tactic. The preview checks the new proof automatically. Use
**Ctrl + Z** (**Cmd + Z** on macOS) to undo the edit. Run the cell as usual
to make a theorem available to other cells.

Suggestions can also come from `exact?` or a diagnostic such as an unused
simp argument. Only single text edits within the current proof are offered.
Edits that require a command, changes to another file or multiple replacements
are skipped. Changing the source or cursor retires the previous suggestions.

### Diagnostics and long proofs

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

After one second, the notebook shows what Lean is checking below the toolbar.
Choose **Cancel check** or **Kernel → Interrupt Kernel** to interrupt it. A
cancelled run shows an error in the cell. Cancelling a live preview leaves its
saved output and execution count alone. During a rebuild, **Stop** waits for
the current cell to finish, while **Cancel check** interrupts the current check.

The timeout is **90 seconds per Lean server request**, including the wait for
diagnostics. A cell can make several requests. For a slow first import or proof,
set `LEAN_NOTEBOOK_TIMEOUT` to a positive number of seconds in the environment
that starts JupyterLab. For example, in a POSIX shell run
`LEAN_NOTEBOOK_TIMEOUT=300 jupyter lab`. In PowerShell, set
`$env:LEAN_NOTEBOOK_TIMEOUT = "300"` before running `jupyter lab`.
Start a fresh kernel to pick up the setting.

After a cancellation, timeout or Lean server exit, the next check starts Lean
again and restores the successful declarations from the running Jupyter kernel.
Retry the cell when ready. Interrupting a check cannot undo IO that already ran.

Choose **Code** to turn off proof mode and keep the source and last execution output.
In a regular code cell, **Ctrl + Enter** runs the cell in place without changing its type.

A proof cell is a normal Jupyter code cell with `"leanProof": true` in its metadata.
Opening the notebook or selecting a cell in command mode leaves the preview off.
After clearing output or restarting the kernel, click in the proof or press **Enter**
to preview it again. Restore any definitions it needs after a restart.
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

**Lean follows Jupyter's execution order.** A cell can use successful runs from anywhere
in the notebook. Inserting, moving, editing or deleting a cell leaves the running kernel
alone. Use **Restart Kernel and Run All Cells** to check that the saved notebook works
from top to bottom in a fresh kernel.

| Action | What Lean sees | What changes |
| --- | --- | --- |
| Preview a proof or request completion | The current draft and the definitions available for a rerun | Other cells still see the last successful run. The execution count stays the same. |
| Run a Code or Proof cell | The submitted code in the current kernel | Each run counts. Only a successful Lean check publishes declarations. An unfinished or failed run keeps the previous version. |
| Run All Cells | The current kernel, updated as cells run in display order | Each cell that runs has the same effects as an individual run. |

Lean checks a rerun without the cell's old version, so a theorem cannot prove itself.
The kernel sets aside cells that reference the old declarations or fail to check
without them. If you successfully change the original cell, those cells lose their
declarations. Rerun them to restore their declarations.
Independent helpers remain available. An unchanged rerun preserves the other cells.

If a `namespace` or `section` spans several cells, a rerun stays inside that scope.
After changing a declaration there, rerun the matching `end` and subsequent cells.

Lean accepts `sorry` with a warning. Check warnings before treating a proof as finished.

### Imports

Put **all imports at the top of the first Lean cell**. Markdown, empty cells
and comments may come before it. Keep multiple imports together in that one cell.

```lean
import Std
import Lean
```

JupyterLab checks the cell's position even if you run it out of order. Clients
without the extension can only check execution order. Run the imports first.
If you have already run other code and need to insert an import cell, restart
the kernel, then [rebuild through the last cell you need](#rebuild-lean-context).

To change imports, edit the first cell and run it again. A successful change
withdraws later declarations, so rebuild the cells that need them. A failed
change leaves the last working context intact. Deleting or clearing the entire
import cell leaves the running kernel unchanged. Restart and rebuild to remove
its imports.

### Lake and Mathlib

Save the notebook anywhere inside a **trusted** Lake project and start a fresh
kernel there. The kernel searches upward from its working directory (normally
the notebook folder) for the nearest `lakefile.toml` or `lakefile.lean`.
The first Lean request starts [`lake serve`](https://github.com/leanprover/lean4/blob/master/src/lake/Lake/CLI/Help.lean)
in that project root. Relative paths used by Lean IO start there too. The
virtual Lean file stays beside the notebook in memory. Without a Lake project
the kernel runs `lean --server` in the notebook folder.

Lake can run project code, fetch dependencies and build modules during checking.
Opening a notebook alone does not start Lake. Restart the kernel if you move
the notebook, change the project configuration or rebuild imported modules.
The demo notebook uses Lean's bundled libraries. Install Mathlib in your Lake
project separately.

#### Try a local module with Mathlib

In a new empty folder, create these three files.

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

Run these commands from the new project root. The initial download can be large.
For an existing project, follow its setup instructions and keep its pinned manifest.

```sh
lean --version
lake update
lake exe cache get
lake build MathInLean
mkdir -p Lessons/Algebra
jupyter lab
```

Create a **Lean 4 (proof cells)** notebook in `Lessons/Algebra` and execute this
first **Code** cell.

```lean
import Mathlib
import MathInLean
```

In a **Proof** cell, place the cursor just after `by` to see the goal. Move to
the end of `ring` to see **No goals**.

```lean
theorem square_seed (x : ℝ) :
    (x + notebookSeed)^2 = x^2 + 2*x*notebookSeed + (notebookSeed : ℝ)^2 := by
  ring
```

Press **Shift+Enter**, then run `#check square_seed` in the next **Code** cell.

If Lean cannot find a module, check the spelling and the dependencies in the
nearest Lake file. Run `lake build MathInLean` for this local library or
`lake build` for your project's default targets. For missing Mathlib artifacts,
run `lake exe cache get` in the project root first. Resolve any Lake errors in
the terminal, then restart the kernel and rerun the imports.

### Toolchain compatibility

Lean **4.36.0** (the repository pin) and **4.37.0** both passed execution,
cell-relative diagnostics and goals at the cursor on macOS. The Mathlib example
was tested with Lean and Mathlib **4.36.0**. Other Lean 4 releases are unverified.
Run `#eval Lean.versionString` in a Code cell after your imports to see the
running version. The kernel also reports it in kernel information after the
first Lean check.

If startup fails, run `lean --version` and, for projects, `lake --version`
in the project root. Install Elan and put its binaries on the PATH used by
JupyterLab. If Lean differs from the exact release pinned in `lean-toolchain`,
check `ELAN_TOOLCHAIN`, `elan show` and PATH. Restart JupyterLab after changing
its environment.

The kernel needs Lean's `textDocument/waitForDiagnostics` and
`textDocument/publishDiagnostics` with UTF-16 positions. Interactive proofs use
`$/lean/plainGoal` and Lean's unsolved-goal diagnostic tag. Document symbols,
highlights and folding ranges support dependency tracking and handling of
evaluation commands. Hover and completion use the corresponding LSP requests.
If a required request is unavailable, choose a tested toolchain compatible
with your dependencies, rebuild the project and restart the kernel.

### Rebuild Lean context

Opening a notebook never replays its cells. A gray **Saved** label means Jupyter
kept the output but the current kernel hasn't confirmed that version of the cell.
Reopening a tab connected to the same running kernel can recover that information
without checking any Lean code.

After a restart, right-click the last **Code** or **Proof** cell you want to restore
and choose **Rebuild Lean Context Through This Cell**. The command is also in the
command palette under **Lean**. For example, rebuild through the `swapAnd` proof in
`Lean.ipynb`, then run `#check swapAnd` in the next cell. To resume an unfinished proof,
rebuild through the preceding Code or Proof cell.

The command checks the **current source**, including edits, in notebook order up to
and including the selected cell. It reuses matching declarations in the running
kernel and leaves saved outputs and execution counts alone. A progress bar appears
below the toolbar. **Stop** lets the current cell finish, then ends the rebuild.
JupyterLab selects the first cell with an error or unfinished proof and stops there.
Earlier successes remain available.
Fix the problem and repeat the command to continue.

Rebuilding skips standalone `#eval`, `#eval!`, `run_cmd`, `run_elab` and `run_meta`
commands. If a cell mixes evaluation with declarations, run it explicitly or split
it into separate cells before continuing. As with live checking, use trusted
notebooks because custom Lean code can perform IO during elaboration.

### Stale results

Editing a cell marks only its own previous output **Stale**. Even a trailing
space counts as an edit. Undoing the edit clears that warning. Other cells
continue to use the last successful version in the kernel. You can rerun them
against that version while you edit, even if the latest attempt failed.

When you successfully run changed source, affected outputs turn amber. Hover
over **Stale** or focus the label with the keyboard to see which cells to run.
Moving or deleting a dependency can also trigger a warning. The label itself
never runs code.

For example, run `def seed := 1`, `def doubled := seed + seed`, `#eval doubled`
and `#eval 6 * 7` in separate cells. Change `seed` to `2`. Until you run that
cell, `#eval doubled` still returns `2` and stays current. Run the changed
`seed` cell. The **Stale** label now appears beside `2`, while the independent
`42` stays current. Rerun `doubled`, then press **Ctrl+Enter** in the
`#eval doubled` cell to update the output to `4`.

If you have a **Live** proof that uses `doubled`, running the new `seed`
withdraws `doubled` from the kernel. The goals stay **Stale** until you
successfully rerun `doubled`. Then Lean refreshes the open preview at the
same cursor position. You can also use **Rebuild Lean Context
Through This Cell** on `doubled`. A rebuild refreshes affected previews once
at the end. If a helper fails, the previous goals stay visible.

Refreshing a preview never executes a cell, publishes a proof, changes execution
counts or replaces saved output. Inactive proofs stay closed. Run a cell to
update its saved output. Pausing live checking also disables these refreshes.

If a dependency change removed a theorem from the kernel, its preview can
show **No goals** in amber with **Run with Ctrl+Enter**. The proof checks,
but later cells still need its declaration. Press **Ctrl+Enter** to restore
it or **Shift+Enter** to restore it and advance. For example, if a preview
says **Rerun “swapTwice” first**, run the cell defining `swapTwice`.
You can also rebuild through that cell to restore several declarations at once.

Lean tracks references across cells, including dependencies of helpers.
If Lean reports an unknown identifier before its definition runs, the preview
can also follow a single matching declaration in the notebook. When the name
is ambiguous or the dependency order has changed, click in the proof to check
it again after restoring its dependencies.
Commands such as imports and attributes can affect a check implicitly, so they
may trigger a warning even without a direct reference.

Lean's reference information lasts for the current session. When you reopen a
notebook, JupyterLab estimates dependencies by following names through earlier
cells in the saved source. Running a changed `twice` in the demo can mark
`twice_succ` stale while `swapAnd` stays current. Ambiguous names and commands
with unknown effects can still trigger extra warnings until Lean checks the
result again.

### Run All with unfinished exercises

Try **Restart Kernel and Run All Cells** with these four cells in JupyterLab.

| Cell type | Source | Expected output |
| --- | --- | --- |
| Proof | `theorem exercise : True := by` | **1 goal remaining** and `⊢ True` |
| Code | `#check exercise` | **Blocked by unfinished proof** and the name `exercise` |
| Code | `#eval 6 * 7` | `42` |
| Code | `#check typo` | A Lean error that stops the run |

Finish the first cell with `trivial`, run it, then rerun the blocked cell.
It now prints `exercise : True`. If the theorem already had a successful run, other
cells can still use that version while you work on a new proof.

The same rules apply to individual runs. Only **Proof** cells treat open goals
as unfinished exercises. A missing name is flagged as blocked only when Lean
reports it as unknown and a previous unfinished or blocked run withheld that name.
An invalid tactic or any additional error still stops Run All. The kernel never
inserts `sorry`. Clients that omit the `leanProof` metadata get ordinary Code behavior.

### Why execution order matters

Try these steps in sequence. The last column shows how continuously checking the
visible source from top to bottom would change the result.

| Step | Jupyter execution order | Continuous top-to-bottom checking |
| --- | --- | --- |
| Put `#eval answer` above `def answer := 42`. Run the definition first, then the query. | The query prints `42`. | The definition is below the query, so `answer` is out of scope. |
| Run `theorem result_ok : answer = 42 := by rfl` at the bottom. Insert `def helper := answer + 1` just above it. Change the theorem to `theorem result_ok : helper = 43 := by rfl`. | Run the helper, then return to the proof. The preview shows **No goals**. Run the proof to publish it. | The inserted helper becomes available as soon as it checks. |
| Change `43` to `44` and run the theorem. | The run fails. In another cell, `example : helper = 43 := result_ok` still succeeds. | The current source has no valid proof of the previous statement. |
| Restore `43`, move the theorem to the top and run it again. | The proof succeeds because the helper is still in memory. | The theorem comes before the helper and fails to check. |

After the move, **Run All Cells** can still succeed. **Restart Kernel and Run All
Cells** stops at the theorem because the helper hasn't run yet.

An ordinary cell that uses `#eval` to append a line to a file writes once each time
you run it, including during Run All. Rebuilding context for another proof skips that
command. An execution error cannot undo IO that already happened. See
[Control automatic checking](#control-automatic-checking) for the limits of this safeguard.

## Development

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

- `make test` runs the real Lean and Jupyter tests, including the example notebook.
- `LEAN_NOTEBOOK_TEST_TOOLCHAIN=leanprover/lean4:v4.37.0 uv run --locked pytest -q tests/test_project.py`
  runs the project and compatibility checks in temporary directories with a different Elan pin.
- Set `LEAN_NOTEBOOK_MATHLIB_PROJECT` to the absolute path of the
  [prepared example](#try-a-local-module-with-mathlib) to include the Mathlib
  kernel test in `make test`. By default this test is skipped.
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
- `make build` type-checks and rebuilds the installed extension after frontend edits.
  Refresh JupyterLab to load the new bundle. Use `make setup` after dependency changes.
- Restart the kernel after Python edits. To verify the local installation, use
  `uv run jupyter kernelspec list` and `uv run jupyter labextension list`.

See the [JupyterLab notebook actions](https://jupyterlab.readthedocs.io/en/stable/api/classes/notebook.NotebookActions-1.html)
and [Lean LSP extensions](https://lean-lang.org/doc/api/Lean/Data/Lsp/Extra.html) for the APIs used here.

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

### Release to PyPI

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
(for example, `v0.1.0`). The workflow checks the tag, rebuilds and tests the
artifacts, then uploads them using Trusted Publishing.

## License

`lean-notebook`, including its Jupyter kernel and JupyterLab extension, is released under the
[BSD 3-Clause License](https://github.com/RichardKelley/lean-notebook/blob/main/LICENSE).
Bundled third-party code retains its own licenses. The extension includes those
notices in `static/third-party-licenses.json`.
