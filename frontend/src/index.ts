import { closeCompletion } from '@codemirror/autocomplete';
import type { JupyterFrontEnd, JupyterFrontEndPlugin } from '@jupyterlab/application';
import { ICommandPalette, IToolbarWidgetRegistry } from '@jupyterlab/apputils';
import { CodeCell, type Cell } from '@jupyterlab/cells';
import { IEditorExtensionRegistry, IEditorLanguageRegistry } from '@jupyterlab/codemirror';
import { INotebookTracker, NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { ITranslator } from '@jupyterlab/translation';

import { isProof, registerCellTypes } from './celltype.js';
import { pauseKey, registerChecking } from './checking.js';
import { configureCompletions, registerCompletionKeys } from './completion.js';
import { markDiagnostics, markExecution } from './diagnostics.js';
import { History } from './history.js';
import { configureHover } from './hover.js';
import { editorFor, registerInput } from './input.js';
import { firstLeanCell, registerLean } from './language.js';
import { CheckProgress } from './progress.js';
import { PreviewQueue, ProofView, syncProofOutput, syncOutputLabel, watchEditorEntry } from './proof.js';
import { Rebuild, registerRebuild } from './rebuild.js';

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

function setup(
  panel: NotebookPanel, commands: JupyterFrontEnd['commands'],
  languages: IEditorLanguageRegistry, updateType: () => void
) {
  const { content: notebook, sessionContext } = panel;
  const live = new Map<CodeCell, ProofView>();
  const previews = new PreviewQueue(panel);
  const progress = new CheckProgress(panel);
  const history = new History();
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

  function sources() {
    const book = new Map<string, string>();
    for (const cell of notebook.widgets) {
      if (cell instanceof CodeCell) book.set(cell.model.id, cell.model.sharedModel.getSource());
    }
    return book;
  }

  // Notebook moves can replace widgets. Keep check history by stable cell
  // ID, then paint once the notebook has finished updating its widget list.
  let scheduled = false;
  function refreshResults() {
    if (scheduled || !enabled()) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (panel.isDisposed || !enabled()) return;
      const book = sources();
      for (const cell of notebook.widgets) {
        if (!(cell instanceof CodeCell)) continue;
        const id = cell.model.id;
        if (cell.model.outputs.length) history.restored(id, book);
        syncOutputLabel(cell, cell.model.outputs.length ? history.reason(id, book) : undefined,
          !!cell.model.outputs.length && history.saved(id));
        live.get(cell)?.setStale(history.reason(id, book, true), history.available(id));
      }
    });
  }

  function refreshLive(affected: Set<string>) {
    if (!affected.size || !enabled()) return;
    for (const [cell, view] of live) {
      const id = cell.model.id;
      if (affected.has(id)) view.contextChanged(() => history.canRefresh(id, sources()));
    }
  }

  const rebuild = new Rebuild(panel, history, sources, refreshResults, refreshLive);

  // Capture what Jupyter actually submitted, including when the editor
  // changes before the reply arrives. A failed run never replaces published code.
  const requests = new Map<string, { id: string; code: string; book: Map<string, string> }>();
  const observed = new WeakSet();
  function observeKernel() {
    const kernel = sessionContext.session?.kernel;
    if (kernel?.name !== 'lean_proof' || observed.has(kernel)) return;
    observed.add(kernel);
    progress.observe(kernel);
    // JupyterLab doesn't supply the cell's position. Add it at submission
    // time, without writing transient layout information to the notebook.
    // The anyMessage signal fires after the code has already been sent.
    const execute = kernel.requestExecute;
    const withPosition: typeof execute = (content, dispose, metadata) => {
      const id = metadata?.cellId;
      if (typeof id === 'string' && content.code.includes('import') &&
          kernel === sessionContext.session?.kernel && notebook.widgets.some(c => c.model.id === id)) {
        metadata = { ...metadata, leanFirstCell: firstLeanCell(panel) === id };
      }
      return execute.call(kernel, content, dispose, metadata);
    };
    kernel.requestExecute = withPosition;
    panel.disposed.connect(() => {
      if (kernel.requestExecute === withPosition) kernel.requestExecute = execute;
    }, kernel);
    kernel.anyMessage.connect((_, { msg, direction }) => {
      if (kernel !== sessionContext.session?.kernel) return;
      if (direction === 'send' && msg.header.msg_type === 'execute_request' && 'code' in msg.content) {
        const id = msg.metadata.cellId;
        if (typeof id === 'string' && typeof msg.content.code === 'string') {
          requests.set(msg.header.msg_id, { id, code: msg.content.code, book: sources() });
        }
      }
      if (direction !== 'recv' || msg.header.msg_type !== 'execute_reply' || !('msg_id' in msg.parent_header)) return;
      const request = requests.get(msg.parent_header.msg_id);
      if (!request) return;
      requests.delete(msg.parent_header.msg_id);
      if (!('status' in msg.content) || (msg.content.status !== 'ok' && msg.content.status !== 'error')) return;
      const affected = history.executed(request.id, request.code, request.book, msg.metadata.leanDependencies,
        msg.content.status === 'ok' && !msg.metadata.leanProofState, msg.metadata.leanInvalidated);
      refreshResults();
      refreshLive(affected);
    }, panel);
  }

  function configureEditor(cell: CodeCell) {
    const view = editorFor(cell);
    if (!view) return;
    if (enabled()) closeCompletion(view);
    configureCompletions(view, panel, cell);
    configureHover(view, panel, cell, languages);
  }

  const watched = new WeakSet<Cell>();
  function syncCells() {
    for (const cell of notebook.widgets) {
      if (!(cell instanceof CodeCell)) {
        continue;
      }
      const sync = () => {
        cell.toggleClass('lean-marked', enabled() && isProof(cell));
        syncProofOutput(cell);
        if (!enabled()) syncOutputLabel(cell);
        if (!enabled() || !isProof(cell)) {
          live.get(cell)?.dispose();
        }
      };
      if (!watched.has(cell)) {
        watched.add(cell);
        cell.model.outputs.changed.connect(() => {
          syncProofOutput(cell);
          refreshResults();
        }, cell);
        cell.model.sharedModel.changed.connect((_, change) => {
          if (change.sourceChange) refreshResults();
        }, cell);
        // Off-screen cells may not have an editor until they first render.
        void cell.ready.then(() => {
          if (cell.isDisposed || panel.isDisposed) return;
          configureEditor(cell);
          refreshResults();
        });
        cell.model.metadataChanged.connect((_, change) => {
          if (change.key === 'leanProof') {
            markDiagnostics(cell);
            configureEditor(cell);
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
    refreshResults();
  }
  const reset = () => {
    progress.reset();
    rebuild.reset();
    previews.reset();
    requests.clear();
    live.forEach(view => view.dispose());
    for (const cell of notebook.widgets) {
      if (cell instanceof CodeCell) {
        configureEditor(cell);
        markDiagnostics(cell);
      }
    }
    syncCells();
  };
  sessionContext.kernelChanged.connect((_, { oldValue }) => {
    if (oldValue) history.restart();
    observeKernel();
    reset();
    void rebuild.reconnect();
  }, panel);
  sessionContext.statusChanged.connect((_, status) => {
    if (['restarting', 'autorestarting', 'dead'].includes(status)) {
      history.restart();
      reset();
    }
  }, panel);
  notebook.activeCellChanged.connect(update, panel);
  notebook.selectionChanged.connect(update, panel);
  panel.context.model.cells.changed.connect(syncCells, panel);
  panel.context.model.metadataChanged.connect((_, change) => {
    if (change.key === pauseKey && enabled()) {
      // Drop pending work, restore saved outputs and wait for the next
      // interaction. Resuming mustn't start checking every open proof.
      live.forEach(view => view.dispose());
      for (const cell of notebook.widgets) {
        const editor = editorFor(cell);
        if (editor && cell instanceof CodeCell) closeCompletion(editor);
      }
    }
  }, panel);
  syncCells();
  observeKernel();
  void rebuild.reconnect();

  function createView(cell: CodeCell, mode: 'preview' | 'run') {
    const view = new ProofView(panel, cell, previews, mode, (code, dependencies, missing) => {
      history.previewed(cell.model.id, code, dependencies, sources(), missing);
      refreshResults();
    });
    live.set(cell, view);
    view.disposed.connect(() => {
      history.closePreview(cell.model.id);
      live.delete(cell);
    });
    return view;
  }
  watchEditorEntry(panel, commands, () => {
    const cell = proofTarget(panel);
    if (cell) (live.get(cell) ?? createView(cell, 'preview')).preview();
  });

  // Restore native output before each run. Watch for edits during the run,
  // but do not request a preview just because the cell executed.
  NotebookActions.executionScheduled.connect((_, { notebook: target, cell }) => {
    if (target !== notebook || !enabled() || !(cell instanceof CodeCell)) return;
    // Do not interleave the rest of a rebuild with a new explicit run.
    rebuild.stop();
    const editor = editorFor(cell);
    if (editor) closeCompletion(editor);
    markDiagnostics(cell);
    if (!isProof(cell)) return;
    live.get(cell)?.dispose();
    createView(cell, 'run');
  }, panel);
  NotebookActions.executed.connect((_, event) => {
    const { cell, success, error } = event;
    if (event.notebook !== notebook || !enabled() || !(cell instanceof CodeCell)) return;
    const view = live.get(cell);
    if (success || error?.errorName === 'LeanError') {
      void markExecution(cell);
      view?.executionFinished();
    } else {
      view?.dispose();
    }
  }, panel);
  NotebookActions.outputCleared.connect((_, event) => {
    if (event.notebook === notebook && event.cell instanceof CodeCell) {
      markDiagnostics(event.cell);
      live.get(event.cell)?.dispose();
    }
  }, panel);
  return rebuild;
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
    registerChecking(app, tracker, palette);
    const rebuilds = registerRebuild(app, tracker, palette);
    registerCompletionKeys(app.commands, () => editorFor(tracker.activeCell));
    const cellTypes = registerCellTypes(toolbars, translator);
    const setupInput = registerInput(app, tracker, languages, extensions, palette, settings.load(plugin.id));
    const setupPanel = (panel: NotebookPanel) => {
      rebuilds.set(panel, setup(panel, app.commands, languages, () => cellTypes.get(panel)?.update()));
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
