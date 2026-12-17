import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { ICommandPalette, IToolbarWidgetRegistry } from '@jupyterlab/apputils';
import { CodeCell, type Cell } from '@jupyterlab/cells';
import { IEditorExtensionRegistry, IEditorLanguageRegistry } from '@jupyterlab/codemirror';
import { INotebookTracker, NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { ITranslator } from '@jupyterlab/translation';

import { isProof, registerCellTypes } from './celltype.js';
import { registerInput } from './input.js';
import { registerLean } from './language.js';
import { ProofView } from './proof.js';

function proofTarget(panel: NotebookPanel) {
  const { activeCell, selectedCells } = panel.content;
  return panel.sessionContext.session?.kernel?.name === 'lean_proof' &&
    isProof(activeCell) && !activeCell.readOnly && selectedCells.length <= 1
    ? activeCell : null;
}

function focusEditor(cell: CodeCell) {
  const editor = cell.editor;
  if (editor) {
    editor.focus();
    // Keep the cursor in view when running a long proof from command mode.
    editor.revealPosition(editor.getCursorPosition());
  }
}

function setup(panel: NotebookPanel, updateType: () => void) {
  const { content: notebook, sessionContext } = panel;
  const live = new Map<CodeCell, ProofView>();
  const enabled = () => sessionContext.session?.kernel?.name === 'lean_proof';
  // A notebook in a split workspace may be much shorter than the window.
  const viewport = new ResizeObserver(([entry]) => {
    const height = entry.contentRect.height;
    if (height > 0) {
      notebook.node.style.setProperty('--lean-notebook-height', height + 'px');
    }
  });
  viewport.observe(notebook.outerNode);
  panel.disposed.connect(() => viewport.disconnect());

  function update() {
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
            updateType();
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
    ICommandPalette, ISettingRegistry, IToolbarWidgetRegistry, ITranslator],
  activate(app, tracker: INotebookTracker, languages: IEditorLanguageRegistry,
           extensions: IEditorExtensionRegistry, palette: ICommandPalette,
           settings: ISettingRegistry, toolbars: IToolbarWidgetRegistry, translator: ITranslator) {
    registerLean(languages);
    const cellTypes = registerCellTypes(toolbars, translator);
    const setupInput = registerInput(app, tracker, languages, extensions, palette, settings.load(plugin.id));
    const setupPanel = (panel: NotebookPanel) => {
      setup(panel, () => cellTypes.get(panel)?.update());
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
        const run = NotebookActions.run(panel.content, panel.sessionContext);
        // Restore focus immediately, without stealing it back when Lean replies.
        panel.content.mode = 'edit';
        focusEditor(cell);
        return run;
      }
    });
    // Only override Ctrl+Enter for a single, explicitly marked proof cell.
    for (const selector of [
      '.jp-Notebook.lean-can-run-proof.jp-mod-editMode',
      '.jp-Notebook.lean-can-run-proof.jp-mod-commandMode:not(.jp-mod-readWrite) :focus'
    ]) {
      app.commands.addKeyBinding({ command, keys: ['Ctrl Enter'], selector });
    }
  }
};

export default plugin;
