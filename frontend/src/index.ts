import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { ICommandPalette, ToolbarButton } from '@jupyterlab/apputils';
import { CodeCell, type Cell } from '@jupyterlab/cells';
import { IEditorExtensionRegistry, IEditorLanguageRegistry } from '@jupyterlab/codemirror';
import { INotebookTracker, NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import { ISettingRegistry } from '@jupyterlab/settingregistry';

import { registerInput } from './input.js';
import { registerLean } from './language.js';
import { ProofView } from './proof.js';

function isProof(cell: Cell | null): cell is CodeCell {
  return cell instanceof CodeCell && cell.model.getMetadata('leanProof') === true;
}

function proofTarget(panel: NotebookPanel) {
  const { activeCell, selectedCells } = panel.content;
  return panel.sessionContext.session?.kernel?.name === 'lean_proof' &&
    activeCell instanceof CodeCell && !activeCell.readOnly && selectedCells.length <= 1
    ? activeCell : null;
}

function setup(panel: NotebookPanel) {
  const { content: notebook, sessionContext } = panel;
  const live = new Map<CodeCell, ProofView>();
  const enabled = () => sessionContext.session?.kernel?.name === 'lean_proof';
  const button = new ToolbarButton({
    label: 'Proof cell',
    noFocusOnClick: true,
    tooltip: 'Mark as a proof cell. Ctrl + Enter runs a proof in place.',
    pressedTooltip: 'Return to a regular Lean cell',
    onClick: () => {
      const cell = notebook.activeCell;
      if (cell instanceof CodeCell) {
        if (cell.model.getMetadata('leanProof') === true) {
          cell.model.deleteMetadata('leanProof');
        } else {
          cell.model.setMetadata('leanProof', true);
        }
        notebook.mode = 'edit';
        cell.editor?.focus();
      }
    }
  });
  if (!panel.toolbar.insertAfter('cellType', 'lean-proof', button)) {
    panel.toolbar.addItem('lean-proof', button);
  }

  function update() {
    const cell = notebook.activeCell;
    button.setHidden(!enabled());
    button.enabled = enabled() && cell instanceof CodeCell && !cell.readOnly;
    button.pressed = isProof(cell);
    notebook.toggleClass('lean-can-run-proof', !!proofTarget(panel));
  }

  const watched = new WeakSet<Cell>();
  function syncCells() {
    for (const cell of notebook.widgets) {
      if (!(cell instanceof CodeCell)) {
        continue;
      }
      const sync = () => {
        cell.toggleClass('lean-marked', enabled() && isProof(cell));
        if (!enabled() || !isProof(cell)) {
          live.get(cell)?.dispose();
        }
      };
      if (!watched.has(cell)) {
        watched.add(cell);
        cell.model.metadataChanged.connect((_, change) => {
          if (change.key === 'leanProof') {
            sync();
          }
          if (change.key === 'leanProof' || change.key === 'editable') {
            update();
          }
        }, cell);
      }
      sync();
    }
    update();
  }
  const reset = () => {
    live.forEach(view => view.dispose());
    syncCells();
  };
  sessionContext.kernelChanged.connect(reset, panel);
  sessionContext.statusChanged.connect((_, status) => {
    if (['restarting', 'autorestarting', 'dead'].includes(status)) {
      reset();
    }
  }, panel);
  notebook.activeCellChanged.connect((_, cell) => {
    update();
    if (cell instanceof CodeCell) {
      live.get(cell)?.refresh();
    }
  }, panel);
  notebook.selectionChanged.connect(update, panel);
  panel.context.model.cells.changed.connect(syncCells, panel);
  syncCells();

  // Do not start evaluating code merely because a file contains saved proof metadata.
  NotebookActions.executed.connect((_, event) => {
    const { cell, success, error } = event;
    if (event.notebook !== notebook || !enabled() || !isProof(cell) ||
        (!success && error?.errorName !== 'LeanError')) {
      return;
    }
    const current = live.get(cell);
    if (current) {
      current.refresh();
    } else {
      const view = new ProofView(panel, cell);
      live.set(cell, view);
      view.disposed.connect(() => live.delete(cell));
    }
  }, panel);
  NotebookActions.outputCleared.connect((_, event) => {
    if (event.notebook === notebook && event.cell instanceof CodeCell) {
      live.get(event.cell)?.dispose();
    }
  }, panel);
}

const plugin: JupyterFrontEndPlugin<void> = {
  id: 'lean-proof-cells:plugin',
  autoStart: true,
  requires: [INotebookTracker, IEditorLanguageRegistry, IEditorExtensionRegistry,
    ICommandPalette, ISettingRegistry],
  activate(app, tracker: INotebookTracker, languages: IEditorLanguageRegistry,
           extensions: IEditorExtensionRegistry, palette: ICommandPalette,
           settings: ISettingRegistry) {
    registerLean(languages);
    const setupInput = registerInput(app, tracker, languages, extensions, palette, settings.load(plugin.id));
    const setupPanel = (panel: NotebookPanel) => {
      setup(panel);
      setupInput(panel);
    };
    tracker.widgetAdded.connect((_, panel) => setupPanel(panel));
    tracker.forEach(setupPanel);

    const command = 'lean-proof-cells:run';
    app.commands.addCommand(command, {
      label: 'Run Lean Proof and Keep Editing',
      execute: () => {
        const panel = tracker.currentWidget;
        const cell = panel && proofTarget(panel);
        if (!panel || !cell) return;
        // The kernel reads proof metadata when the execution is scheduled.
        if (cell.model.getMetadata('leanProof') !== true) {
          cell.model.setMetadata('leanProof', true);
        }
        const run = NotebookActions.run(panel.content, panel.sessionContext);
        // Restore focus immediately, without stealing it back when Lean replies.
        panel.content.mode = 'edit';
        cell.editor?.focus();
        return run;
      }
    });
    // Match JupyterLab's two run-cell contexts. Leave Shift+Enter and the
    // toolbar's Run and Advance action entirely under JupyterLab's control.
    for (const selector of [
      '.jp-Notebook.lean-can-run-proof.jp-mod-editMode',
      '.jp-Notebook.lean-can-run-proof.jp-mod-commandMode:not(.jp-mod-readWrite) :focus'
    ]) {
      app.commands.addKeyBinding({ command, keys: ['Ctrl Enter'], selector });
    }
  }
};

export default plugin;
