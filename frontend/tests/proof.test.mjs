import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { EditorState } from '@codemirror/state';
import { diagnosticCount } from '@codemirror/lint';
import { JSDOM } from 'jsdom';
import { Signal } from '@lumino/signaling';

// Lumino reads browser globals when its modules first load.
const { window } = new JSDOM('<!doctype html>');
for (const name of ['window', 'document', 'Element', 'HTMLElement', 'Node', 'MouseEvent']) {
  globalThis[name] = window[name];
}
globalThis.DragEvent = window.MouseEvent;
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
const { Panel, Widget } = await import('@lumino/widgets');
const { pauseKey, registerChecking } = await import('../lib/checking.js');
const { PreviewQueue, ProofView, syncProofOutput, watchEditorEntry } = await import('../lib/proof.js');
const style = document.createElement('style');
style.textContent = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
document.head.append(style);

function reply(goals = [], messages = []) {
  return { content: { status: 'ok', data: { 'application/vnd.lean.proof+json': { goals, messages } } } };
}

function fixture(t, mode = 'run', id = 'proof', notebook) {
  const kernel = notebook?.kernel ?? { anyMessage: new Signal({}), requestInspect: t.mock.fn(async () => reply()) };
  const panel = notebook?.panel ?? {
    sessionContext: { session: { kernel }, iopubMessage: new Signal({}) }, content: {}
  };
  const queue = notebook?.queue ?? new PreviewQueue(panel);
  const cell = new Panel();
  const output = new Widget();
  output.addClass('jp-Cell-outputWrapper');
  cell.addWidget(output);
  Widget.attach(cell, document.body);
  t.after(() => cell.dispose());
  let code = 'example : True := by trivial';
  let cursor = code.length;
  const editor = {
    state: EditorState.create({ doc: code }),
    dispatch(...specs) { this.state = this.state.update(...specs).state; }
  };
  cell.editor = { editor, getCursorPosition: () => cursor, getOffsetAt: pos => pos, hasFocus: () => true };
  cell.model = {
    id, selections: { changed: new Signal({}) },
    sharedModel: { changed: new Signal({}), getSource: () => code }
  };
  const view = new ProofView(panel, cell, queue, mode);
  return {
    kernel, view, cell, panel, output, editor, queue,
    move(pos = cursor) {
      cursor = pos;
      cell.model.selections.changed.emit();
    },
    edit(source) {
      editor.dispatch({ changes: { from: 0, to: code.length, insert: source } });
      code = source;
      cursor = code.length;
      cell.model.sharedModel.changed.emit({ sourceChange: true });
    },
    outputVisible: () => window.getComputedStyle(output.node).display !== 'none'
  };
}

function entryFixture(t) {
  const { panel, cell, view, kernel, output, outputVisible } = fixture(t, 'preview');
  const commands = { commandExecuted: new Signal({}) };
  const input = document.createElement('textarea');
  cell.node.prepend(input);
  cell.editorWidget = { node: input };
  cell.editor.hasFocus = () => document.activeElement === input;
  panel.content = { node: cell.node, activeCell: cell, mode: 'edit', outerNode: cell.node };
  panel.disposed = new Signal(panel);
  t.after(() => panel.disposed.emit());
  // jsdom always marks dispatched clicks as synthetic. Capture the installed
  // handler to exercise the trusted browser event path as well.
  const listeners = t.mock.method(cell.node, 'addEventListener');
  watchEditorEntry(panel, commands, () => view.preview());
  function interact(type, target = input) {
    const listener = listeners.mock.calls.find(call => call.arguments[0] === type).arguments[1];
    listener({ isTrusted: true, target });
  }
  return { input, panel, commands, kernel, view, output, outputVisible, interact };
}

test('loading, restoring focus and selecting a proof leave it idle until an editor click', async t => {
  const { input, panel, view, kernel, output, outputVisible, interact } = entryFixture(t);
  input.focus();
  input.click();
  interact('click', output.node);
  panel.content.mode = 'command';
  interact('click');
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 0);
  assert.ok(view.isHidden && outputVisible());

  panel.content.mode = 'edit';
  interact('click');
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
  assert.equal(view.node.querySelector('.lean-status').textContent, 'Live');
  assert.ok(!view.isHidden && !outputVisible());
  interact('click');
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
});

test('Enter starts a preview, but execution and notebook navigation do not', async t => {
  const { input, commands, view, kernel } = entryFixture(t);
  input.focus();
  commands.commandExecuted.emit({ id: 'notebook:run-cell-and-select-next' });
  commands.commandExecuted.emit({ id: 'lean-proof-cells:run' });
  assert.ok(view.isHidden);
  commands.commandExecuted.emit({ id: 'notebook:enter-edit-mode' });
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
  assert.ok(!view.isHidden);
});

test('typing can restart a preview when the editor already has focus', async t => {
  const { input, kernel, interact } = entryFixture(t);
  input.focus();
  interact('beforeinput');
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
});

test('an explicit evaluation explains why the preview is off and leaves saved output visible', async t => {
  const { view, kernel, output, outputVisible, edit } = fixture(t, 'preview');
  output.node.textContent = '42';
  const manual = '#eval runs only when you execute the cell.';
  kernel.requestInspect.mock.mockImplementationOnce(async () => ({
    content: { status: 'ok', found: true, data: { 'application/vnd.lean.proof+json': { manual } } }
  }));
  edit('#eval 6 * 7');
  await wait(200);
  assert.equal(view.node.dataset.state, 'manual');
  assert.equal(view.node.querySelector('.lean-title').textContent, manual);
  assert.equal(window.getComputedStyle(view.node.querySelector('.lean-status')).display, 'none');
  assert.ok(outputVisible());
  assert.equal(output.node.textContent, '42');
  view.contextChanged(() => true);
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
  edit('example : True := by trivial');
  await wait(200);
  assert.equal(view.node.querySelector('.lean-title').textContent, 'No goals');
  assert.ok(!outputVisible());
});

test('pausing is notebook-wide and prevents editor entry, edits and cursor checks', async t => {
  const a = fixture(t, 'preview', 'a');
  const b = fixture(t, 'preview', 'b', a);
  const metadata = new Map();
  a.panel.content.model = {
    getMetadata: key => metadata.get(key), setMetadata: (key, value) => metadata.set(key, value),
    deleteMetadata: key => metadata.delete(key)
  };
  a.kernel.name = 'lean_proof';
  const commands = { addCommand: t.mock.fn(), notifyCommandChanged: t.mock.fn() };
  const menu = { addItem: t.mock.fn() }, palette = { addItem: t.mock.fn() };
  registerChecking({ commands, contextMenu: menu }, { currentWidget: a.panel }, palette);
  const [id, command] = commands.addCommand.mock.calls[0].arguments;
  for (const target of [menu, palette]) assert.equal(target.addItem.mock.calls[0].arguments[0].command, id);
  assert.match(command.label(), /^Pause/);
  command.execute();
  assert.equal(metadata.get(pauseKey), true);
  assert.match(command.label(), /^Resume/);
  a.view.preview();
  b.edit('example : True := by');
  b.move(3);
  await wait(200);
  for (const proof of [a, b]) {
    assert.equal(proof.view.node.dataset.state, 'manual');
    assert.ok(proof.outputVisible());
  }
  command.execute();
  assert.ok(!metadata.has(pauseKey));
  await wait(200);
  assert.equal(a.kernel.requestInspect.mock.callCount(), 0);
  a.move(3);
  await wait(200);
  assert.equal(a.kernel.requestInspect.mock.callCount(), 1);
});

test('only a standalone No goals stream in a Proof cell gets the green header', t => {
  const { cell } = fixture(t);
  const stream = text => ({ type: 'stream', data: { 'application/vnd.jupyter.stdout': text } });
  function styled(...outputs) {
    cell.model.outputs = { length: outputs.length, get: index => outputs[index] };
    syncProofOutput(cell);
    return cell.hasClass('lean-no-goals');
  }
  const success = stream('No goals\n');
  assert.ok(!styled(success));
  cell.addClass('lean-marked');
  assert.ok(styled(success));
  assert.ok(!styled());
  assert.ok(styled(stream('No goals')));
  assert.ok(!styled({ type: 'error', data: {} }));
  assert.ok(!styled({ type: 'stream', data: { 'application/vnd.jupyter.stderr': 'No goals\n' } }));
  assert.ok(!styled(stream('No goals\n1:1: warning: declaration uses sorry\n')));
  assert.ok(!styled(success, stream('another result')));
  assert.ok(styled(success));
  cell.removeClass('lean-marked');
  assert.ok(!styled(success));
});

test('saved open goals and blocked cells keep neutral styling without starting a preview', t => {
  const { cell, kernel, view, outputVisible } = fixture(t);
  function render(state) {
    cell.model.outputs = {
      length: state ? 1 : 0,
      get: () => ({ type: 'display_data', metadata: { leanProofState: state } })
    };
    syncProofOutput(cell);
    assert.ok(!cell.hasClass('lean-no-goals'));
    return cell.hasClass('lean-pending');
  }
  assert.ok(render('blocked')); // A dependent Code cell.
  assert.ok(!render('open'));
  cell.addClass('lean-marked');
  assert.ok(render('open'));
  assert.ok(render('blocked'));
  assert.ok(!render());
  assert.ok(view.isHidden && outputVisible());
  assert.equal(kernel.requestInspect.mock.callCount(), 0);
});

test('a dependent proof explains the missing name until the exercise is available', async t => {
  const { kernel, view, editor, move } = fixture(t, 'preview');
  const result = reply([], [{
    severity: 1, line: 1, column: 22, endLine: 1, endColumn: 29,
    message: 'Unknown identifier'
  }]);
  result.content.data['application/vnd.lean.proof+json'].blockedBy = ['exercise'];
  kernel.requestInspect.mock.mockImplementationOnce(async () => result);
  view.preview();
  await wait(220);
  assert.equal(view.node.dataset.state, 'open');
  assert.equal(view.node.querySelector('.lean-title').textContent, 'Blocked by unfinished proof');
  assert.equal(view.node.querySelector('.lean-dependency').textContent, 'Needs exercise');
  assert.equal(diagnosticCount(editor.state), 0);
  move(1);
  await wait(220);
  assert.equal(view.node.querySelector('.lean-title').textContent, 'No goals');
  assert.equal(view.node.querySelector('.lean-dependency'), null);
});

test('a missing withdrawn theorem cannot hide a separate proof error', async t => {
  const { kernel, view, editor } = fixture(t, 'preview');
  const missing = {
    severity: 1, line: 1, column: 22, endLine: 1, endColumn: 29,
    rerun: 'prior', message: 'Rerun the cell that defines `prior` first.'
  };
  const typo = {
    severity: 1, line: 1, column: 19, endLine: 1, endColumn: 21,
    message: 'unknown tactic'
  };
  kernel.requestInspect.mock.mockImplementationOnce(async () => reply([], [missing, typo]));
  view.preview();
  await wait(210);
  assert.equal(view.node.dataset.state, 'error');
  assert.equal(view.node.querySelector('.lean-title').textContent, 'Lean error');
  assert.match(view.node.textContent, /unknown tactic/);
  assert.equal(diagnosticCount(editor.state), 2);
});

test('execution keeps native output until the cursor moves, including after focus returns', async t => {
  const { view, kernel, move, outputVisible } = fixture(t);
  view.executionFinished();
  move();
  await wait(200);
  assert.ok(view.isHidden && outputVisible());
  assert.equal(kernel.requestInspect.mock.callCount(), 0);

  kernel.requestInspect.mock.mockImplementation(async () => reply(['⊢ True']));
  move(20);
  await wait(200);
  assert.ok(!view.isHidden && !outputVisible());
  assert.equal(view.node.querySelector('.lean-status').textContent, 'Live');
  assert.equal(view.node.querySelector('.lean-goal').textContent, '⊢ True');
});

test('a proof edited during execution previews the new source after the run', async t => {
  const { view, kernel, edit, outputVisible } = fixture(t);
  edit('example : True := by');
  await wait(200);
  assert.ok(outputVisible());
  assert.equal(kernel.requestInspect.mock.callCount(), 0);
  kernel.requestInspect.mock.mockImplementation(async () =>
    reply(null, [{ severity: 1, line: 1, column: 19, message: 'unsolved goals\n⊢ True' }]));
  view.executionFinished();
  await wait(200);
  assert.equal(kernel.requestInspect.mock.calls[0].arguments[0].code, 'example : True := by');
  assert.equal(view.node.querySelector('.lean-status').textContent, 'Live');
  assert.equal(view.node.querySelector('.lean-goal').textContent, '⊢ True');
  assert.equal(view.node.dataset.state, 'open');
});

test('a finished bullet shows the remaining branch without marking the proof as an error', async t => {
  const { kernel, view, editor, edit, move } = fixture(t, 'preview');
  const code = 'theorem swapAnd (P Q : Prop) (h : P ∧ Q) : Q ∧ P := by\n  constructor\n  · exact h.2';
  const right = 'case right\nP Q : Prop\nh : P ∧ Q\n⊢ P';
  const unsolved = {
    severity: 1, line: 1, column: 53, endLine: 3, endColumn: 14,
    unsolvedGoals: true, message: 'unsolved goals\n' + right
  };
  kernel.requestInspect.mock.mockImplementationOnce(async () => reply([], [unsolved]));
  edit(code);
  await wait(250);
  assert.equal(view.node.querySelector('.lean-title').textContent, '1 goal remaining');
  assert.equal(view.node.querySelector('.lean-goal').textContent, right);
  await wait(600);
  assert.equal(view.node.dataset.state, 'open');
  assert.equal(view.node.querySelector('.lean-diagnostic'), null);
  assert.equal(diagnosticCount(editor.state), 0);

  const left = 'case left\nP Q : Prop\nh : P ∧ Q\n⊢ Q';
  kernel.requestInspect.mock.mockImplementationOnce(async () => reply([left, right], [unsolved]));
  move(code.indexOf('\n  ·'));
  await wait(200);
  assert.equal(view.node.querySelector('.lean-title').textContent, '2 goals at cursor');
  assert.deepEqual(Array.from(view.node.querySelectorAll('.lean-goal'), g => g.textContent), [left, right]);
  assert.equal(diagnosticCount(editor.state), 0);
});

test('remaining goals stay visible alongside an independent error', async t => {
  const { kernel, view, editor } = fixture(t, 'preview');
  kernel.requestInspect.mock.mockImplementation(async () => reply([], [
    { severity: 1, unsolvedGoals: true, message: 'unsolved goals\ncase left\n⊢ A\n\ncase right\n⊢ B' },
    { severity: 1, unsolvedGoals: false, line: 1, column: 22, endLine: 1, endColumn: 29,
      message: 'Type mismatch' }
  ]));
  view.preview();
  await wait(200);
  assert.equal(view.node.querySelector('.lean-title').textContent, '2 goals remaining');
  assert.equal(view.node.querySelectorAll('.lean-target').length, 2);
  assert.equal(view.node.querySelector('.lean-diagnostic pre').textContent, 'Type mismatch');
  assert.equal(view.node.dataset.state, 'error');
  assert.equal(diagnosticCount(editor.state), 1);
});

test('goals arrive before a partial tactic is marked, and each edit restarts the pause', async t => {
  const { kernel, view, editor, edit } = fixture(t, 'preview');
  const unsolved = {
    severity: 1, line: 1, column: 19, endLine: 1, endColumn: 21, message: 'unsolved goals\n⊢ True'
  };
  const unknown = {
    severity: 1, line: 2, column: 3, endLine: 2, endColumn: 5, message: 'unknown tactic'
  };
  kernel.requestInspect.mock.mockImplementation(async () => reply(['⊢ True'], [unsolved, unknown]));
  edit('example : True := by\n  tr');
  await wait(450);
  assert.equal(view.node.querySelector('.lean-goal').textContent, '⊢ True');
  assert.equal(diagnosticCount(editor.state), 0);
  assert.notEqual(view.node.dataset.state, 'error');
  edit('example : True := by\n  trr');
  await wait(450);
  assert.equal(diagnosticCount(editor.state), 0);
  assert.equal(view.node.querySelector('.lean-diagnostic'), null);
  await wait(400);
  assert.equal(diagnosticCount(editor.state), 1);
  assert.equal(view.node.querySelector('.lean-diagnostic pre').textContent, unknown.message);
  assert.equal(view.node.dataset.state, 'error');
  assert.equal(kernel.requestInspect.mock.callCount(), 2);
});

test('finishing a tactic before the pause cancels its error', async t => {
  const { kernel, view, editor, edit } = fixture(t, 'preview');
  kernel.requestInspect.mock.mockImplementationOnce(async () => reply(['⊢ True'], [{
    severity: 1, line: 2, column: 3, endLine: 2, endColumn: 6, message: 'unknown tactic'
  }]));
  edit('example : True := by\n  tri');
  await wait(250);
  edit('example : True := by\n  trivial');
  await wait(650);
  assert.equal(view.node.querySelector('.lean-title').textContent, 'No goals');
  assert.equal(view.node.querySelector('.lean-diagnostic'), null);
  assert.equal(diagnosticCount(editor.state), 0);
});

test('two busy proofs send their latest edits and ignore late goals and failures', async t => {
  const a = fixture(t, 'preview', 'a');
  const b = fixture(t, 'preview', 'b', a);
  const requests = [];
  a.kernel.requestInspect.mock.mockImplementation(request => {
    const pending = Promise.withResolvers();
    requests.push({ ...request, ...pending });
    return pending.promise;
  });
  a.edit('example : False := by sleep 5000');
  b.edit('example : False := by sleep 3000');
  await wait(210);
  assert.equal(requests.length, 2);
  for (const n of [1, 2, 3]) {
    a.edit(`example : ${n} = 3 := by`);
    b.edit(`example : ${n} = 4 := by`);
  }
  await wait(210);
  assert.deepEqual(requests.slice(2).map(r => [r.lean_cell_id, r.code]), [
    ['a', 'example : 3 = 3 := by'], ['b', 'example : 3 = 4 := by']
  ]);
  requests[3].resolve(reply(['⊢ 3 = 4']));
  requests[2].resolve(reply(['⊢ 3 = 3']));
  await wait(0);
  requests[0].resolve(reply(['⊢ False']));
  requests[1].reject(new Error('late failure'));
  await wait(0);
  for (const [proof, target] of [[a, '⊢ 3 = 3'], [b, '⊢ 3 = 4']]) {
    assert.equal(proof.view.node.querySelector('.lean-goal').textContent, target);
    assert.equal(proof.view.node.dataset.state, 'ok');
    assert.equal(diagnosticCount(proof.editor.state), 0);
  }
});

test('an explicit run holds only the latest edits for each still-open proof', async t => {
  const a = fixture(t, 'preview', 'a');
  const status = (execution_state, msg_type = 'execute_request') => a.panel.sessionContext.iopubMessage.emit({
    header: { msg_type: 'status' }, parent_header: { msg_type },
    content: { execution_state }
  });
  status('busy');
  const b = fixture(t, 'preview', 'b', a);
  const closed = fixture(t, 'preview', 'closed', a);
  closed.view.preview();
  a.edit('example : 1 = 2 := by');
  b.edit('example : 2 = 3 := by');
  await wait(210);
  closed.view.dispose();
  a.edit('example : 1 = 1 := by');
  b.edit('example : 2 = 2 := by');
  await wait(210);
  status('idle', 'kernel_info_request');
  assert.equal(a.kernel.requestInspect.mock.callCount(), 0);
  status('idle');
  assert.deepEqual(a.kernel.requestInspect.mock.calls.map(c => c.arguments[0].code),
    ['example : 1 = 1 := by', 'example : 2 = 2 := by']);
});

test('context refreshes preserve the cursor, coalesce and discard obsolete results', async t => {
  const { kernel, view, cell, move, edit } = fixture(t, 'preview');
  move(0);
  await wait(210);
  cell.editor.hasFocus = () => false;
  let ready = true;
  const refresh = () => view.contextChanged(() => ready);
  const delayed = Promise.withResolvers();
  kernel.requestInspect.mock.mockImplementationOnce(() => delayed.promise);
  refresh();
  refresh();
  await wait(210);
  assert.equal(kernel.requestInspect.mock.callCount(), 2);
  assert.equal(kernel.requestInspect.mock.calls[1].arguments[0].cursor_pos, 0);
  ready = false;
  delayed.resolve(reply(['⊢ obsolete']));
  await wait(0);
  assert.equal(view.node.querySelector('.lean-title').textContent, 'No goals');
  ready = true;
  refresh();
  ready = false;
  await wait(210);
  assert.equal(kernel.requestInspect.mock.callCount(), 2);
  ready = true;
  refresh();
  edit('example : True := by');
  ready = false;
  await wait(210);
  assert.equal(kernel.requestInspect.mock.callCount(), 3);
  assert.equal(kernel.requestInspect.mock.calls[2].arguments[0].code, 'example : True := by');
});

test('an abandoned dependency refresh restores the stale warning', async t => {
  const { kernel, view } = fixture(t, 'preview');
  view.preview();
  await wait(210);
  const status = view.node.querySelector('.lean-status');
  const pending = Promise.withResolvers();
  kernel.requestInspect.mock.mockImplementationOnce(() => pending.promise);
  view.contextChanged(() => true);
  view.setStale('An input changed.');
  await wait(210);
  assert.equal(view.node.getAttribute('aria-busy'), 'true');
  assert.equal(status.textContent, 'Live');
  assert.ok(!view.hasClass('lean-stale'));

  pending.resolve({ content: { status: 'ok', found: false } });
  await wait(0);
  assert.equal(view.node.hasAttribute('aria-busy'), false);
  assert.equal(status.textContent, 'Stale');
  assert.equal(status.getAttribute('aria-description'), 'An input changed.');
  assert.ok(view.hasClass('lean-stale'));
});

test('a dependency update cannot open a preview or bypass a pause', async t => {
  const { panel, view, kernel } = fixture(t, 'preview');
  view.contextChanged(() => true);
  await wait(200);
  assert.ok(view.isHidden);
  assert.equal(kernel.requestInspect.mock.callCount(), 0);
  view.preview();
  await wait(200);
  view.contextChanged(() => true);
  panel.content.model = { getMetadata: key => key === pauseKey };
  await wait(200);
  view.contextChanged(() => true);
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
});

test('a late preview cannot replace a rerun’s error output', async t => {
  const { view, cell, panel, output, kernel, edit, outputVisible, queue } = fixture(t);
  const delayed = Promise.withResolvers();
  kernel.requestInspect.mock.mockImplementation(() => delayed.promise);
  view.executionFinished();
  edit('example : True := by exact False');
  await wait(200);
  assert.ok(!outputVisible());
  view.dispose();
  const rerun = new ProofView(panel, cell, queue);
  output.node.textContent = 'LeanError';
  rerun.executionFinished();
  delayed.resolve(reply());
  await wait(200);
  assert.ok(rerun.isHidden && outputVisible());
  assert.equal(output.node.textContent, 'LeanError');
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
});

test('a stale run is separate from the live preview and clears on rebuild', async t => {
  const { kernel, view } = fixture(t, 'preview');
  const checked = reply();
  checked.content.data['application/vnd.lean.proof+json'].needsRun = true;
  kernel.requestInspect.mock.mockImplementationOnce(async () => checked);
  view.preview();
  await wait(210);
  const status = view.node.querySelector('.lean-status');
  const notice = view.node.querySelector('.lean-run-notice');
  view.setStale();
  assert.equal(status.textContent, 'Live');
  assert.equal(view.node.querySelector('.lean-title').textContent, 'No goals');
  assert.equal(notice.getAttribute('role'), 'status');
  assert.equal(notice.querySelector('strong').textContent, 'Cell is stale.');
  assert.equal(notice.querySelector('kbd').textContent, 'Ctrl+Enter');

  view.setStale('A required definition is unavailable.');
  assert.equal(status.textContent, 'Stale');
  assert.equal(notice.textContent, '');
  view.setStale();
  assert.match(notice.textContent, /Cell is stale/);
  view.setStale(undefined, true);
  assert.equal(status.textContent, 'Live');
  assert.equal(notice.textContent, '');
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
});

test('a stale preview stays visible and can be restored without running the proof', async t => {
  const { editor, view, kernel, move, outputVisible } = fixture(t);
  const message = 'Type mismatch\n  expected True';
  kernel.requestInspect.mock.mockImplementation(async () => reply(null, [{
    severity: 1, line: 1, column: 22, endLine: 1, endColumn: 29, message
  }]));
  view.executionFinished();
  move(20);
  await wait(200);
  assert.ok(!outputVisible());
  assert.equal(diagnosticCount(editor.state), 1);
  assert.equal(view.node.querySelector('.lean-diagnostic pre').textContent, message);
  const status = view.node.querySelector('.lean-status');
  view.setStale('An input changed.');
  assert.ok(!view.isHidden && !outputVisible());
  assert.equal(status.textContent, 'Stale');
  assert.equal(status.getAttribute('aria-description'), 'An input changed.');
  status.focus();
  assert.equal(status.querySelector('[role="tooltip"]').textContent, 'An input changed.');
  status.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(status.querySelector('[role="tooltip"]'), null);
  assert.equal(view.node.querySelector('.lean-diagnostic pre').textContent, message);
  assert.equal(diagnosticCount(editor.state), 0);
  view.setStale();
  assert.equal(status.textContent, 'Live');
  assert.equal(status.hasAttribute('aria-description'), false);
  assert.equal(status.hasAttribute('tabindex'), false);
  assert.equal(diagnosticCount(editor.state), 1);
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
  view.setStale('An input changed.');
  view.preview();
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 2);
});

function interactiveReply() {
  const result = reply(['h : True\n⊢ True']);
  result.content.data['application/vnd.lean.proof+json'].interactive = {
    token: 'snapshot', goals: [{
      hypotheses: [{ names: ['h'], type: 'True' }], prefix: '⊢ ', target: { index: 0, body: 'True' }
    }]
  };
  return result;
}

test('late term inspection cannot replace a new selection or follow a cursor move', async t => {
  const { kernel, view, move } = fixture(t, 'preview');
  const delayed = Promise.withResolvers();
  kernel.requestInspect.mock.mockImplementation(async request =>
    request.lean_goal_info ? delayed.promise : interactiveReply());
  view.preview();
  await wait(220);
  const term = view.node.querySelector('.lean-target .lean-term');
  const info = view.node.querySelector('.lean-inspector');
  term.click();
  assert.deepEqual(kernel.requestInspect.mock.calls.at(-1).arguments[0].lean_goal_info,
    { cell: 'proof', token: 'snapshot', index: 0 });
  view.node.querySelector('.lean-hypothesis').click();
  delayed.resolve({ content: { status: 'ok', metadata: { leanGoalInfo: { type: 'Prop' } } } });
  await wait(0);
  assert.equal(info.querySelector('pre').textContent, 'h : True');
  term.click();
  move(1);
  await wait(0);
  assert.equal(info.textContent, '');
  term.click();
  assert.equal(info.textContent, '');
});

test('the plain goal remains readable with missing or mismatched structured data', async t => {
  const { kernel, view } = fixture(t, 'preview');
  const result = interactiveReply();
  result.content.data['application/vnd.lean.proof+json'].interactive.goals = [];
  kernel.requestInspect.mock.mockImplementation(async () => result);
  view.preview();
  await wait(220);
  assert.equal(view.node.querySelector('.lean-goal').textContent, 'h : True\n⊢ True');
  assert.equal(view.node.querySelector('.lean-term'), null);
});

test('actions outside the cell, stale suggestions and old buttons cannot edit a proof', async t => {
  const { kernel, view, edit, editor, cell } = fixture(t, 'preview');
  const result = reply();
  const original = cell.model.sharedModel.getSource();
  const action = { title: 'Change tactic', from: original.indexOf('trivial'), to: original.length, insert: 'decide' };
  result.content.data['application/vnd.lean.proof+json'].actions = [
    action, { ...action, from: -1 }, { ...action, to: 40 }, { ...action, from: 24.5 }
  ];
  kernel.requestInspect.mock.mockImplementation(async () => result);
  view.preview();
  await wait(220);
  const buttons = view.node.querySelectorAll('.lean-action button');
  assert.equal(buttons.length, 1);
  view.setStale('Rerun helper');
  buttons[0].click();
  assert.equal(editor.state.doc.toString(), original);
  view.setStale();
  edit(original + ' ');
  assert.equal(view.node.querySelector('.lean-action'), null);
  buttons[0].click();
  assert.equal(editor.state.doc.toString(), original + ' ');
});

test('a refreshed proof remains interactive after the dependency change is consumed', async t => {
  const { kernel, view } = fixture(t, 'preview');
  view.preview();
  await wait(215);
  let needsRefresh = true;
  kernel.requestInspect.mock.mockImplementation(async () => interactiveReply());
  view.contextChanged(() => needsRefresh);
  await wait(215);
  needsRefresh = false;
  view.node.querySelector('.lean-hypothesis').click();
  assert.equal(view.node.querySelector('.lean-inspector pre').textContent, 'h : True');
});
