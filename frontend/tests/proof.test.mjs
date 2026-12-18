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
const { ProofView, watchEditorEntry } = await import('../lib/proof.js');
const style = document.createElement('style');
style.textContent = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
document.head.append(style);

function reply(goals = [], messages = []) {
  return { content: { status: 'ok', data: { 'application/vnd.lean.proof+json': { goals, messages } } } };
}

function fixture(t, mode = 'run') {
  const kernel = { anyMessage: new Signal({}), requestInspect: t.mock.fn(async () => reply()) };
  const panel = { sessionContext: { session: { kernel } }, content: {} };
  const cell = new Panel();
  const output = new Widget();
  output.addClass('jp-Cell-outputWrapper');
  cell.addWidget(output);
  Widget.attach(cell, document.body);
  t.after(() => cell.dispose());
  let code = 'example : True := by trivial';
  let cursor = code.length;
  cell.editor = { getCursorPosition: () => cursor, getOffsetAt: pos => pos, hasFocus: () => true };
  cell.model = {
    id: 'proof', selections: { changed: new Signal({}) },
    sharedModel: { changed: new Signal({}), getSource: () => code }
  };
  const view = new ProofView(panel, cell, mode);
  return {
    kernel, view, cell, panel, output,
    move(pos = cursor) {
      cursor = pos;
      cell.model.selections.changed.emit();
    },
    edit(source) {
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
    reply(null, [{ severity: 1, line: 1, column: 20, message: 'unsolved goals' }]));
  view.executionFinished();
  await wait(200);
  assert.equal(kernel.requestInspect.mock.calls[0].arguments[0].code, 'example : True := by');
  assert.equal(view.node.querySelector('.lean-status').textContent, 'Live');
  assert.match(view.node.textContent, /unsolved goals/);
});

test('a late preview cannot replace a rerun’s error output', async t => {
  const { view, cell, panel, output, kernel, edit, outputVisible } = fixture(t);
  const delayed = Promise.withResolvers();
  kernel.requestInspect.mock.mockImplementation(() => delayed.promise);
  view.executionFinished();
  edit('example : True := by exact False');
  await wait(200);
  assert.ok(!outputVisible());
  view.dispose();
  const rerun = new ProofView(panel, cell);
  output.node.textContent = 'LeanError';
  rerun.executionFinished();
  delayed.resolve(reply());
  await wait(200);
  assert.ok(rerun.isHidden && outputVisible());
  assert.equal(output.node.textContent, 'LeanError');
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
});

test('a context change closes an affected preview without running the proof', async t => {
  const { cell, view, kernel, move, outputVisible } = fixture(t);
  const editor = cell.editor.editor = {
    state: EditorState.create({ doc: cell.model.sharedModel.getSource() }),
    dispatch(...specs) { this.state = this.state.update(...specs).state; }
  };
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
  const invalidate = id => kernel.anyMessage.emit({
    msg: { header: { msg_type: 'execute_reply' }, metadata: { leanInvalidated: [id] } }
  });
  invalidate('another-cell');
  assert.ok(!outputVisible());
  invalidate('proof');
  assert.ok(view.isHidden && outputVisible());
  assert.equal(diagnosticCount(editor.state), 0);
  await wait(200);
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
});
