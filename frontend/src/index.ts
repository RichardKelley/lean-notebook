import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { ICommandPalette, ToolbarButton } from '@jupyterlab/apputils';
import { CodeCell, type Cell } from '@jupyterlab/cells';
import { IEditorExtensionRegistry, IEditorLanguageRegistry } from '@jupyterlab/codemirror';
import { INotebookTracker, NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { runIcon } from '@jupyterlab/ui-components';

import { registerInput } from './input.js';
import { registerLean } from './language.js';
import { ProofView } from './proof.js';

function isProof(cell: Cell | null): cell is CodeCell {
  return cell instanceof CodeCell && cell.model.getMetadata('leanProof') === true;
}

function runProof(panel: NotebookPanel) {
  const run = NotebookActions.run(panel.content, panel.sessionContext);
  panel.content.mode = 'edit';
  return run;
}

function setup(panel: NotebookPanel) {
  const { content: notebook, sessionContext } = panel;
  const live = new Map<CodeCell, ProofView>();
  const enabled = () => sessionContext.session?.kernel?.name === 'lean_proof';
  const button = new ToolbarButton({
    label: 'Proof cell',
    noFocusOnClick: true,
    tooltip: 'Make this a proof cell, then run it to see live goals',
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
  // Only replace Run and Advance for a single selected proof. In particular,
  // never advance past the last proof and accidentally insert a blank cell.
  const runButton = new ToolbarButton({
    icon: runIcon,
    tooltip: 'Run proof and keep editing (Shift + Enter)',
    noFocusOnClick: true,
    onClick: () => {
      runButton.pressed = false;
      void runProof(panel);
    }
  });
  const hasRun = panel.toolbar.insertBefore('run', 'lean-run', runButton);
  if (!hasRun) {
    runButton.dispose();
  }

  function update() {
    const cell = notebook.activeCell;
    button.setHidden(!enabled());
    button.enabled = enabled() && cell instanceof CodeCell;
    button.pressed = isProof(cell);
    const active = enabled() && isProof(cell) && notebook.selectedCells.length <= 1;
    notebook.toggleClass('lean-active-proof', active);
    if (hasRun) {
      panel.toolbar.toggleClass('lean-active-proof', active);
      runButton.setHidden(!active);
    }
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
      label: 'Run Lean Proof Cell',
      execute: () => {
        const panel = tracker.currentWidget;
        if (panel && isProof(panel.content.activeCell)) {
          return runProof(panel);
        }
      }
    });
    for (const keys of [['Shift Enter'], ['Ctrl Enter']]) {
      for (const mode of ['editMode', 'commandMode']) {
        app.commands.addKeyBinding({
          command, keys, selector: `.jp-Notebook.lean-active-proof.jp-mod-${mode}`
        });
      }
    }
  }
};

export default plugin;
