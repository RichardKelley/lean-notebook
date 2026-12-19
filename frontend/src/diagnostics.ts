import {
  type Diagnostic, forEachDiagnostic, setDiagnostics, setDiagnosticsEffect
} from '@codemirror/lint';
import { EditorState, StateEffect, type Text, type Transaction } from '@codemirror/state';
import type { CodeCell } from '@jupyterlab/cells';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';

export interface LeanMessage {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: number;
  code?: string;
  rerun?: string;
  unsolvedGoals?: boolean;
  message: string;
}

// Both Lean and CodeMirror measure columns in UTF-16 code units. The kernel
// reports one-based cell coordinates with an exclusive end.
function offset(doc: Text, line: number, column: number) {
  if (!Number.isInteger(line) || line < 1 || line > doc.lines ||
      !Number.isInteger(column) || column < 1) return;
  const row = doc.line(line);
  if (column <= row.length + 1) return row.from + column - 1;
}

function annotations(doc: Text, messages: LeanMessage[]) {
  const markers: Diagnostic[] = [];
  for (const m of messages) {
    if (m.severity !== 1 && m.severity !== 2) continue;
    const from = offset(doc, m.line, m.column);
    const to = offset(doc, m.endLine, m.endColumn);
    if (from === undefined || to === undefined || to < from) continue;
    markers.push({
      from, to, severity: m.severity === 1 ? 'error' : 'warning',
      message: m.message, markClass: 'lean-lint',
      renderMessage() {
        const span = document.createElement('span');
        span.className = 'lean-lint-message';
        span.textContent = m.message;
        return span;
      }
    });
  }
  return markers;
}

// CodeMirror normally moves lint marks with edits. Lean's results describe
// one exact source version, so drop only our marks when that version changes.
function withoutLean(state: EditorState) {
  const others: Diagnostic[] = [];
  let found = false;
  forEachDiagnostic(state, (diagnostic, from, to) => {
    if (diagnostic.markClass === 'lean-lint') found = true;
    else others.push({ ...diagnostic, from, to });
  });
  return { found, others };
}

function clearOnEdit(tr: Transaction) {
  if (!tr.docChanged) return null;
  const { found, others } = withoutLean(tr.startState);
  if (!found) return null;
  // Use CodeMirror's updated positions for diagnostics from other extensions.
  return { effects: setDiagnosticsEffect.of(others.length ? withoutLean(tr.state).others : []) };
}

export function markDiagnostics(cell: CodeCell, messages: LeanMessage[] = []) {
  if (cell.isDisposed) return;
  const view = (cell.editor as CodeMirrorEditor | null)?.editor;
  if (!view) return;
  const { state } = view;
  const markers = annotations(state.doc, messages);
  const { found, others } = withoutLean(state);
  if (!found && !markers.length) return;
  const installed = state.facet(EditorState.transactionExtender).includes(clearOnEdit);
  view.dispatch(setDiagnostics(state, [...others, ...markers]), {
    effects: installed ? [] : StateEffect.appendConfig.of(EditorState.transactionExtender.of(clearOnEdit))
  });
}

/** Read the reply for this run without executing or inspecting the cell again. */
export async function markExecution(cell: CodeCell) {
  const future = cell.outputArea.future;
  if (!future) return;
  const reply = await future.done.catch(() => null);
  if (!reply || cell.isDisposed || cell.outputArea.future !== future ||
      cell.model.sharedModel.getSource() !== future.msg.content.code) return;
  const messages = reply.metadata.leanDiagnostics;
  if (Array.isArray(messages)) markDiagnostics(cell, messages as unknown as LeanMessage[]);
}
