import {
  acceptCompletion, autocompletion, closeCompletion, type CompletionSource,
  completionStatus, ifNotIn, moveCompletionSelection, startCompletion
} from '@codemirror/autocomplete';
import { Compartment, Prec, StateEffect } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { CodeCell } from '@jupyterlab/cells';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type { NotebookPanel } from '@jupyterlab/notebook';

import { checkingPaused } from './checking.js';
import { pending } from './unicode.js';

export function leanSource(panel: NotebookPanel, cell: CodeCell): CompletionSource {
  let inFlight: Promise<unknown> | undefined;
  return ifNotIn(['comment', 'string'], async context => {
    const { state, pos, explicit, view } = context;
    const kernel = panel.sessionContext.session?.kernel;
    if (kernel?.name !== 'lean_proof' || checkingPaused(panel) || state.readOnly || !state.selection.main.empty ||
        state.selection.ranges.length !== 1 || state.field(pending, false)?.length) return null;
    // Never pop up on whitespace (especially the newline after "by").
    if (!explicit && (!context.matchBefore(/[\p{L}\p{N}_'!?.]+/u) ||
        context.tokenBefore(['keyword', 'meta', 'atom', 'number']))) return null;

    const current = () => !context.aborted && !cell.isDisposed && !checkingPaused(panel) &&
      panel.content.activeCell === cell && panel.sessionContext.session?.kernel === kernel &&
      (!view || (view.hasFocus && view.state.doc === state.doc && view.state.selection.main.head === pos));
    if (!current()) return null;
    // CodeMirror otherwise tries to reuse a pending query after further typing.
    context.addEventListener('abort', () => {}, { onDocChange: true });
    // One completion at a time. A newer proof preview can supersede a
    // slow completion in the kernel while the next edit waits here.
    if (inFlight) {
      await inFlight;
      if (!current()) return null;
    }

    const code = state.doc.toString();
    const cursor = Array.from(code.slice(0, pos)).length;
    const request = {
      code, cursor_pos: cursor, lean_cell_id: cell.model.id,
      lean_names_only: !explicit && cell.model.getMetadata('leanProof') !== true
    };
    const response = kernel.requestComplete(request).catch(() => null);
    inFlight = response;
    const reply = await response;
    inFlight = undefined;
    if (!current() || reply?.content.status !== 'ok') return null;
    const { matches, metadata, cursor_start: start, cursor_end: end } = reply.content;
    if (!matches.length || start < 0 || start > cursor || end < cursor) return null;

    // Jupyter offsets count code points, CodeMirror offsets count UTF-16 units.
    const chars = Array.from(code);
    if (end > chars.length) return null;
    const typed = chars.slice(start, cursor).join('');
    if (!explicit && end === cursor && matches.includes(typed)) return null;
    const types = metadata.leanKinds;
    return {
      from: pos - typed.length,
      to: pos + chars.slice(cursor, end).join('').length,
      filter: false, // Preserve Lean's local-first order, including mid-word completions.
      getMatch: () => typed ? [0, typed.length] : [],
      options: matches.map((label, i) => ({
        label, detail: Array.isArray(types) && typeof types[i] === 'string' ? types[i] : undefined
      }))
    };
  });
}

// A reader may pause on a partial tactic for as long as the menu is open.
// Keep only the latest preview and discard it if they accept or keep typing.
const waiting = new WeakMap<EditorView, () => void>();

export function afterCompletion(cell: CodeCell, apply: () => void) {
  const view = (cell.editor as CodeMirrorEditor | null)?.editor;
  if (view && completionStatus(view.state)) waiting.set(view, apply);
  else apply();
}

function leanCompletions(source: CompletionSource, proof: boolean) {
  return [
    EditorView.contentAttributes.of({ 'data-lean-completions': '' }),
    EditorView.updateListener.of(({ view, state, docChanged }) => {
      const apply = waiting.get(view);
      if (!apply || (!docChanged && completionStatus(state))) return;
      waiting.delete(view);
      // The callback may dispatch another CodeMirror transaction.
      if (!docChanged) queueMicrotask(apply);
    }),
    autocompletion({
      override: [source], activateOnTypingDelay: 180, interactionDelay: 0,
      aboveCursor: proof, icons: false, tooltipClass: () => 'lean-completions'
    }),
    Prec.highest(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
    // JupyterLab checks for arrow keys at cell boundaries before the usual
    // CodeMirror keymap. Consume them here only while a menu is active.
    Prec.highest(EditorView.domEventHandlers({
      keydown(event, view) {
        if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey ||
            (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return false;
        return moveCompletionSelection(event.key === 'ArrowDown')(view);
      }
    }))
  ];
}

const slot = new Compartment();

export function configureCompletions(view: EditorView, panel: NotebookPanel, cell: CodeCell) {
  const enabled = panel.sessionContext.session?.kernel?.name === 'lean_proof';
  const installed = slot.get(view.state);
  if (!installed && !enabled) return;
  const proof = cell.model.getMetadata('leanProof') === true;
  const extension = enabled ? leanCompletions(leanSource(panel, cell), proof) : [];
  const effects = installed ? slot.reconfigure(extension) : StateEffect.appendConfig.of(slot.of(extension));
  view.dispatch({ effects });
}

// JupyterLab handles notebook shortcuts before CodeMirror can see them.
export function registerCompletionKeys(commands: JupyterFrontEnd['commands'], editor: () => EditorView | undefined) {
  const selector = '.jp-Notebook.jp-mod-editMode .cm-content[data-lean-completions]:not([data-lean-abbreviation])';
  for (const [name, keys, action] of [
    ['complete', ['Ctrl Space'], startCompletion],
    ['accept-completion', ['Tab', 'Enter'], acceptCompletion],
    ['dismiss-completion', ['Escape'], closeCompletion]
  ] as const) {
    const command = 'lean-proof-cells:' + name;
    commands.addCommand(command, {
      isEnabled: () => {
        const view = editor();
        return !!view && (action === startCompletion || action === closeCompletion ||
          completionStatus(view.state) === 'active');
      },
      execute: () => {
        const view = editor();
        if (view) action(view);
      }
    });
    for (const key of keys) commands.addKeyBinding({
      command, keys: [key], selector: action === startCompletion ? selector : selector + '[aria-controls]'
    });
  }
}
