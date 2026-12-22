# Lean 4 in JupyterLab

This repository contains a Jupyter kernel for the Lean 4 programming language and theorem prover, and a JupyterLab extension that provides **interactive proof cells**, **live goals**, **syntax highlighting**, **Unicode symbol input**, and **completions**. The goal is to take advantage of the best features of Jupyter notebooks and the VS Code extension for Lean.

You can find an example notebook in this repository at [Lean.ipynb](https://github.com/RichardKelley/lean-notebook/blob/main/Lean.ipynb).

![Proving n_is_n by induction in JupyterLab, applying a Lean tactic suggestion, and checking the theorem in the next cell](https://raw.githubusercontent.com/RichardKelley/lean-notebook/main/docs/demo.gif)

## Getting Started

### Prerequisites
To use these notebooks, you should have Lean 4 installed on your system already. To test this, try running `lean --version` in your notebook directory (wherever you plan to run `jupyter lab`). If you get back a version string you're good to go. Otherwise, install [Lean 4 with Elan](https://github.com/leanprover/elan) separately, or follow the official VS Code-based instructions.

### Lean-Notebook Installation
This package is on [PyPI](https://pypi.org/project/lean-notebook/), so in a Python 3.11 or newer environment, run

```sh
python -m pip install lean-notebook
jupyter lab
```

or

```sh
uv add lean-notebook
uv run jupyter lab
```

Choose whichever Python package manager you prefer. These days, `uv` is a little easier and faster to get everything going, but YMMV.

### Use in an Existing Lake Project

Save a notebook anywhere inside a _trusted_ Lake project and start a fresh Jupyter kernel there. The kernel searches upward from its working directory (normally the notebook folder) for the nearest lakefile.toml or lakefile.lean. The first Lean request starts lake serve in that project root. Relative paths used by Lean IO start there too. The virtual Lean file stays beside the notebook in memory. Without a Lake project the kernel runs lean --server in the notebook folder.

Lake can run project code, fetch dependencies and build modules during checking. Opening a notebook alone does not start Lake. Restart the kernel if you move the notebook, change the project configuration or rebuild imported modules. You'll need to install Mathlib in your Lake project separately.

### Updating/Uninstalling

To update, run `python -m pip install --upgrade lean-notebook`. To remove the
kernel and extension, run `python -m pip uninstall lean-notebook` in the same
environment. Lean and JupyterLab remain installed.

## Working on Proofs

The main distinguishing feature of this project is the _interactive proof cell_ that is designed to replicate the experience of a live InfoView in a Jupyter notebook. A proof cell is visually distinguished from a regular code cell by a green vertical bar on the left side of the cell.

Once you write a theorem in a proof cell and type `:= by`, the output of the cell will indicate the number of goals at the cursor along with the current proof state. The header of the output cell will include the word "Live" on the right to indicate that the interactive preview is active.

As you write tactics to prove the theorem, the proof state will update dynamically. You can move your cursor through the proof to see how the state and goals of the proof change as you build the argument. You can use **Ctrl+Enter** and **Shift+Enter** for proof cells as for normal code cells: **Ctrl+Enter** runs the proof and stays in the current cell, and **Shift+Enter** runs the proof and advances to the next cell.

Run the proof cell to make its theorem available to other cells. The
[execution model guide](https://github.com/RichardKelley/lean-notebook/blob/main/docs/execution-model.md)
explains how execution order affects your notebook, why results become stale,
and how to restore definitions after a restart.

### Inspecting a Goal

You can click a hypothesis name or a term in a **Live** goal to see its type below the
goals. For example, in `example (n : Nat) : n + 0 = n := by`, click `0` to see
`0 : Nat` or the plus sign to inspect the sum. Use **Left** and **Right** to
move between terms, including enclosing expressions, and **Enter** or **Space**
to inspect one. **Escape** closes the result. Each proof has its own selection.
Moving the proof cursor refreshes the goals and clears the selection.

### Applying Tactic Suggestions

Proof cells support tactic suggestions. When you write a tactic such as `simp?`, `exact?`, `apply?`, or `rw?`, the proof cell will suggest proof steps, along with buttons to apply those steps in the proof for you. For example, in the proof

```lean
example (n : Nat) : n + 0 = n := by
  simp?
```
you can see the suggested `simp only [Nat.add_zero]` and click apply to transform the proof into

```lean
example (n : Nat) : n + 0 = n := by
  simp only [Nat.add_zero]
```

The preview checks the new proof automatically when you apply a suggestion. Suggested edits can be undone using **Ctrl + Z** (**Cmd + Z** on macOS).

### Diagnostics and Long Proofs

Lean underlines errors in red and warnings in gold. Hover over an underline to read the
message. A small triangle marks a missing expression at the end of a cell. Editing clears the old marks immediately. In a **Proof** cell, goals update as you type. Live errors and warnings wait for a 750 ms pause and for the completion menu to close. Running a **Proof** or **Code** cell shows diagnostics immediately. For a proof that uses `sorry`, Lean typically marks the declaration name.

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

## JupyterLab Support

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

## Ergonomic Features

### Typing Unicode Lean Symbols

In a Lean code or proof cell, type a backslash followed by an abbreviation. The extension uses [Lean's VS Code Unicode library](https://www.npmjs.com/package/@leanprover/unicode-input). An underline marks the active abbreviation. Complete, unambiguous entries such as `\forall` (∀) and `\alpha` (α) expand immediately.

| Try | Result |
| --- | --- |
| `\to` then **Tab** | → |
| `\and` then **Space** | ∧ followed by a space |
| `\alp` then **Tab** | α, the shortest match |
| `\<>`, `\[[]]`, `\f<<>>` or `\norm` | ⟨⟩, ⟦⟧, «» or ‖‖ with the cursor inside |
| `\\` | One literal backslash |

Hover over a symbol for its abbreviations. Open **∀** in the notebook toolbar or press
**Ctrl+Alt+\\** (**⌘+Option+\\** on macOS) to search by name or glyph. Use the arrow keys and **Enter** to insert the selected symbol. In notebook command mode the shortcut defaults to copying it. Both actions are also in the command palette under **Lean**.

In **Settings → Settings Editor → Lean Unicode Input** you can change the leader, turn off eager replacement, add languages or disable input. Markdown and other languages are off by default. Custom translations use keys without the leader. For example,
`{"foo": "☺", "wrap": "⟨$CURSOR⟩"}` adds `\foo` and `\wrap`. The current Lean imports determine which symbols are valid in a proof. For example, `\nat` produces ℕ, but the bundled example uses `Nat` because it does not import Mathlib.

### Completing Names and Tactics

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

### Inspecting Types and Documentation

Pause over a name in **Code** or **Proof** to see its Lean type and any available
documentation. In the sample notebook, run the definition of `twice` and the cell
below it, then hover over `twice` in `#eval twice 21`. In the live `swapAnd` proof,
hover over `h` in `h.2` to see `h : P ∧ Q`. Hover over `2` to inspect `And.right`.

Hover reads the document Lean has already checked. It never starts a proof preview,
runs a cell or rebuilds context. If the current version is unavailable, run the
**Code** cell or click into the **Proof** editor to update its preview. After a kernel
restart, [rebuild the definitions you need](https://github.com/RichardKelley/lean-notebook/blob/main/docs/execution-model.md#rebuild-lean-context).

### Indenting Lean Code

In **Code** and **Proof** cells, **Enter** adds two spaces after `by`, `do`, `where`,
`:=`, and `=>`. A standalone `match` and its `|` alternatives line up. Use **Backspace**
or **Shift + Tab** in the leading whitespace to return to the enclosing level.

Type `\.` and press **Enter** to start an indented block under a `·` bullet. After
a one-line proof such as `· exact h.2`, **Enter** lines up the next bullet. Pasting
keeps the original indentation.

### Controlling Automatic Checking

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

## Contributing

To build and test the kernel or JupyterLab extension, see the
[contributor guide](https://github.com/RichardKelley/lean-notebook/blob/main/CONTRIBUTING.md).
