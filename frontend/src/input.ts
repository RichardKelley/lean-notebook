import { isolateHistory } from '@codemirror/commands';
import { Compartment, Prec } from '@codemirror/state';
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import type { YCellType } from '@jupyter/ydoc';
import type { JupyterFrontEnd } from '@jupyterlab/application';
import { type ICommandPalette, ToolbarButton } from '@jupyterlab/apputils';
import type { Cell } from '@jupyterlab/cells';
import {
  CodeMirrorEditor, EditorExtensionRegistry,
  type IEditorExtensionRegistry, type IEditorLanguageRegistry
} from '@jupyterlab/codemirror';
import { NotebookActions, type INotebookTracker, type NotebookPanel } from '@jupyterlab/notebook';
import type { ISettingRegistry } from '@jupyterlab/settingregistry';
import { AbbreviationProvider } from '@leanprover/unicode-input';
import { Signal } from '@lumino/signaling';

import { pickSymbol } from './picker.js';
import { finish, finishInput, matchesLanguage, pending, unicodeInput } from './unicode.js';

export function editorFor(cell?: Cell | null) {
  const editor = cell?.editor;
  return editor instanceof CodeMirrorEditor ? editor.editor : undefined;
}

// JupyterLab records notebook history in Yjs. Honor CodeMirror's undo
// boundaries on either side of the plugin that syncs the source to Yjs.
function notebookHistory(model: YCellType) {
  const isolate = (side: 'before' | 'after') => (update: ViewUpdate) => {
    for (const tr of update.transactions) {
      const boundary = tr.annotation(isolateHistory);
      if (boundary === 'full' || boundary === side) model.undoManager?.stopCapturing();
    }
  };
  return [
    Prec.highest(ViewPlugin.define(() => ({ update: isolate('before') }))),
    EditorView.updateListener.of(isolate('after'))
  ];
}

export function registerInput(
  app: JupyterFrontEnd, tracker: INotebookTracker, languages: IEditorLanguageRegistry,
  extensions: IEditorExtensionRegistry, palette: ICommandPalette,
  settings: Promise<ISettingRegistry.ISettings>
) {
  let provider = new AbbreviationProvider({
    abbreviationCharacter: '\\', customTranslations: {}, eagerReplacementEnabled: true
  });
  let enabled = true;
  let allowed = ['lean4', 'lean'];
  const changed = new Signal<object, void>({});
  void settings.then(config => {
    const load = () => {
      const values = config.composite;
      enabled = values.enabled as boolean;
      allowed = (values.languages as string[]).map(name => name.toLowerCase());
      provider = new AbbreviationProvider({
        abbreviationCharacter: values.leader as string,
        customTranslations: values.customTranslations as Record<string, string>,
        eagerReplacementEnabled: values.eagerReplacementEnabled as boolean
      });
      changed.emit();
    };
    config.changed.connect(load);
    load();
  }).catch(error => console.warn('Could not load Lean input preferences', error));

  function accepts(mime: string) {
    return enabled && matchesLanguage(allowed, mime, languages.findByMIME(mime)?.name);
  }

  // The kernel can report a new MIME type long after a cell editor is created.
  extensions.addExtension({
    name: 'leanUnicodeInput',
    factory: ({ model }) => {
      if (!('cell_type' in model.sharedModel)) return null;
      const slot = new Compartment();
      const input = () => accepts(model.mimeType) ? [
        unicodeInput(provider),
        notebookHistory(model.sharedModel as YCellType),
        // Let CodeMirror handle the editable surface. JupyterLab can suppress
        // Alt shortcuts here to protect browser text input on some layouts.
        Prec.highest(keymap.of([{
          key: 'Mod-Alt-\\',
          run: view => {
            void pickSymbol(provider, view.state.readOnly ? undefined : view, view.state.readOnly);
            return true;
          }
        }]))
      ] : [];
      return EditorExtensionRegistry.createImmutableExtension([
        slot.of(input()),
        ViewPlugin.define(view => {
          const refresh = () => view.dispatch({
            effects: [finishInput.of('cancel'), slot.reconfigure(input())]
          });
          model.mimeTypeChanged.connect(refresh);
          changed.connect(refresh);
          return {
            destroy() {
              changed.disconnect(refresh);
              model.mimeTypeChanged.disconnect(refresh);
            }
          };
        })
      ]);
    }
  });

  const { commands } = app;
  const activeEditor = () => editorFor(tracker.activeCell);
  const convert = 'lean-proof-cells:convert';
  const cancel = 'lean-proof-cells:cancel';
  for (const [command, key, label] of [
    [convert, 'Tab', 'Convert Current Abbreviation'],
    [cancel, 'Escape', 'Cancel Current Abbreviation']
  ]) {
    commands.addCommand(command, {
      label,
      isEnabled: () => !!activeEditor()?.state.field(pending, false)?.length,
      execute: () => {
        const view = activeEditor();
        if (view) finish(view, command === cancel ? 'cancel' : 'convert');
      }
    });
    // JupyterLab intercepts notebook shortcuts before CodeMirror sees the key.
    commands.addKeyBinding({
      command, keys: [key], selector: '.jp-Notebook .cm-content[data-lean-abbreviation]'
    });
  }
  palette.addItem({ category: 'Lean', command: convert });
  NotebookActions.executionScheduled.connect((_, { cell }) => {
    const view = editorFor(cell);
    if (view) finish(view);
  });

  const insert = 'lean-proof-cells:insert-symbol';
  const copy = 'lean-proof-cells:copy-symbol';
  const insertTarget = () => {
    const view = activeEditor();
    return view?.state.field(pending, false) && !view.state.readOnly ? view : undefined;
  };
  for (const [command, label] of [
    [insert, 'Insert Unicode Symbol…'],
    [copy, 'Copy Unicode Symbol…'],
    ['lean-proof-cells:find-symbol', 'Find Unicode Symbol…'],
    ['lean-proof-cells:abbreviations', 'Show Unicode Input Abbreviations']
  ]) {
    commands.addCommand(command, {
      label,
      isEnabled: () => enabled && (command !== insert || !!insertTarget()),
      execute: () => pickSymbol(provider, insertTarget(), command === copy)
    });
    palette.addItem({ category: 'Lean', command });
  }
  commands.addKeyBinding({
    keys: ['Accel Alt \\'], command: copy, selector: '.jp-Notebook.lean-input.jp-mod-commandMode'
  });

  return (panel: NotebookPanel) => {
    const notebook = panel.content;
    const button = new ToolbarButton({
      label: '∀', tooltip: 'Insert Lean Unicode symbol (Ctrl/⌘ + Alt + \\)',
      noFocusOnClick: true,
      onClick: () => {
        button.pressed = false;
        void commands.execute(insert);
      }
    });
    if (!panel.toolbar.insertAfter('cellType', 'lean-symbols', button)) {
      panel.toolbar.addItem('lean-symbols', button);
    }
    const update = () => {
      const cell = notebook.activeCell;
      const active = !!cell && accepts(cell.model.mimeType);
      notebook.toggleClass('lean-input', active);
      button.setHidden(!active);
    };
    let activeCell: Cell | null = null;
    const watchActiveCell = () => {
      activeCell?.model.mimeTypeChanged.disconnect(update, panel);
      activeCell = notebook.activeCell;
      activeCell?.model.mimeTypeChanged.connect(update, panel);
      update();
    };
    notebook.activeCellChanged.connect(watchActiveCell, panel);
    changed.connect(update, panel);
    watchActiveCell();
  };
}
