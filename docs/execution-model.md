# Execution Model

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

## Imports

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

## Toolchain compatibility

Lean **4.36.0** (the repository pin) and **4.37.0** both passed execution,
cell-relative diagnostics and goals at the cursor on macOS. The [Mathlib example](../CONTRIBUTING.md#optional-mathlib-test)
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

## Rebuild Lean context

Opening a notebook never replays its cells. A gray **Saved** label means Jupyter
kept the output but the current kernel hasn't confirmed that version of the cell.
Reopening a tab connected to the same running kernel can recover that information
without checking any Lean code.

After a restart, right-click the last **Code** or **Proof** cell you want to restore
and choose **Rebuild Lean Context Through This Cell**. The command is also in the
command palette under **Lean**. For example, rebuild through the `swapAnd` proof in
[Lean.ipynb](../Lean.ipynb), then run `#check swapAnd` in the next cell. To resume an unfinished proof,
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

## Stale results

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

If you see **No goals** and **Cell is stale** together, Lean has rechecked
the proof in the **Live** preview. A dependency changed, so the kernel removed
the theorem. Press **Ctrl+Enter** to rerun the cell and make the theorem
available again, or **Shift+Enter** to rerun it and advance.

If a preview says **Rerun “swapTwice” first**, run the cell defining `swapTwice`.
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

## Run All with unfinished exercises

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

## Why execution order matters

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
[Controlling Automatic Checking](../README.md#controlling-automatic-checking) for the limits of this safeguard.
