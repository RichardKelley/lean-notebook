import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html>', { pretendToBeVisual: true });
for (const name of ['window', 'document', 'Window', 'MutationObserver', 'HTMLElement', 'Node']) {
  globalThis[name] = window[name];
}
const { activateHover, EditorView } = await import('@codemirror/view');
const { closeCompletion, startCompletion } = await import('@codemirror/autocomplete');
const { setDiagnostics } = await import('@codemirror/lint');
const { afterCompletion, configureCompletions } = await import('../lib/completion.js');
const { markDiagnostics, markExecution } = await import('../lib/diagnostics.js');

function fixture(t, doc) {
  const view = new EditorView({ doc, parent: document.body });
  t.after(() => view.destroy());
  const cell = {
    editor: { editor: view },
    model: { sharedModel: { getSource: () => view.state.doc.toString() } },
    outputArea: {}
  };
  return { view, cell };
}

test('pending completions hold diagnostics until dismissal and discard them on edits', async t => {
  const { view, cell } = fixture(t, 'exa');
  cell.model.getMetadata = () => true;
  const panel = { sessionContext: { session: { kernel: { name: 'lean_proof' } } } };
  configureCompletions(view, panel, cell);
  const show = t.mock.fn();
  startCompletion(view);
  afterCompletion(cell, show);
  assert.equal(show.mock.callCount(), 0);
  closeCompletion(view);
  await Promise.resolve();
  assert.equal(show.mock.callCount(), 1);

  startCompletion(view);
  afterCompletion(cell, show);
  view.dispatch({ changes: { from: 3, insert: 'ct' } });
  closeCompletion(view);
  await Promise.resolve();
  assert.equal(show.mock.callCount(), 1);
});

test('an execution error after Unicode text has a precise underline and safe hover text', async t => {
  const code = 'def y := ("𝔸", missing)';
  const { cell, view } = fixture(t, code);
  const error = {
    line: 1, column: 17, endLine: 1, endColumn: 24,
    severity: 1, message: 'Unknown identifier\n<missing>'
  };
  cell.outputArea.future = {
    msg: { content: { code } },
    done: Promise.resolve({ metadata: { leanDiagnostics: [error] } })
  };
  await markExecution(cell);
  assert.equal(view.dom.querySelector('.lean-lint.cm-lintRange-error').textContent, 'missing');
  activateHover(view, code.indexOf('missing'), 1);
  assert.equal(document.querySelector('.lean-lint-message').textContent, error.message);
  view.dispatch({ changes: { from: 16, to: 23, insert: '42' } });
  assert.equal(view.dom.querySelector('.lean-lint'), null);
});

test('multiline underlines, warnings and zero-width errors follow the current result', t => {
  const { cell, view } = fixture(t, 'example : False := by\n  exact\n    True.intro');
  const error = {
    line: 2, column: 3, endLine: 3, endColumn: 15, severity: 1, message: 'Type mismatch'
  };
  markDiagnostics(cell, [error, { ...error, line: 1, severity: 3 }]);
  const parts = view.dom.querySelectorAll('.lean-lint');
  assert.deepEqual(Array.from(parts, part => part.textContent), ['exact', '    True.intro']);
  markDiagnostics(cell, [{ ...error, line: 3, column: 15 }]);
  assert.ok(view.dom.querySelector('.cm-lintPoint-error'));
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'example : True := by sorry' } });
  assert.equal(view.dom.querySelector('.cm-lintPoint-error'), null);
  markDiagnostics(cell, [{
    line: 1, column: 1, endLine: 1, endColumn: 8, severity: 2, message: 'declaration uses sorry'
  }]);
  assert.equal(view.dom.querySelector('.lean-lint.cm-lintRange-warning').textContent, 'example');
  // Editing outside the marked range also invalidates the warning immediately.
  view.dispatch({ changes: { from: 21, to: 26, insert: 'trivial' } });
  assert.equal(view.dom.querySelector('.lean-lint'), null);
});

test('stale replies are ignored and unrelated diagnostics survive edits and resets', async t => {
  const code = '#check missing';
  const { cell, view } = fixture(t, code);
  const error = { line: 1, column: 8, endLine: 1, endColumn: 15, severity: 1, message: 'Unknown' };
  const delayed = Promise.withResolvers();
  cell.outputArea.future = { msg: { content: { code } }, done: delayed.promise };
  const run = markExecution(cell);
  view.dispatch({ changes: { from: 7, to: 14, insert: 'Nat.add' } });
  delayed.resolve({ metadata: { leanDiagnostics: [error] } });
  await run;
  assert.equal(view.dom.querySelector('.lean-lint'), null);
  view.dispatch(setDiagnostics(view.state, [
    { from: 0, to: 6, severity: 'info', message: 'Other plugin' }
  ]));
  markDiagnostics(cell, [error]);
  markDiagnostics(cell, []);
  assert.equal(view.dom.querySelector('.lean-lint'), null);
  markDiagnostics(cell, [error]);
  view.dispatch({ changes: { from: 0, insert: '  ' } });
  assert.equal(view.dom.querySelector('.lean-lint'), null);
  assert.equal(view.dom.querySelector('.cm-lintRange-info').textContent, '#check');
});
