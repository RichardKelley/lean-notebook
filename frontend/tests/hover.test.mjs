import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html>', { pretendToBeVisual: true });
for (const name of ['window', 'document', 'Window', 'MutationObserver', 'HTMLElement', 'Node']) {
  globalThis[name] = window[name];
}
const { activateHover, EditorView } = await import('@codemirror/view');
const { configureHover } = await import('../lib/hover.js');
const { registerLean } = await import('../lib/language.js');

let language;
registerLean({ findByName: () => null, addLanguage: spec => { language = spec; } });
const languages = {
  findByName: () => language,
  async highlight(text, _, pre) { pre.textContent = text; }
};
const signature = 'h : 𝔸 = 1';
function response(text = '```lean\n' + signature + '\n```') {
  return { content: { status: 'ok', found: true, data: { 'text/markdown': text } } };
}

function fixture(t, doc = 'example (𝔸 : Nat) (h : 𝔸 = 1) := h') {
  const view = new EditorView({ doc, extensions: [language.support], parent: document.body });
  t.after(() => view.destroy());
  const cell = { model: { id: 'proof' } };
  const kernel = { name: 'lean_proof', requestInspect: t.mock.fn(async () => response()) };
  const panel = { content: { rendermime: {} }, sessionContext: { session: { kernel } } };
  const configure = () => configureHover(view, panel, cell, languages);
  configure();
  const hover = (pos = doc.indexOf('h :'), side = 1) => activateHover(view, pos, side);
  const tip = () => view.dom.querySelector('.lean-hover');
  return { view, panel, kernel, hover, tip, configure };
}

test('a local hover sends a read-only code point position and keeps the selection', async t => {
  const { view, kernel, hover, tip } = fixture(t);
  const code = view.state.doc.toString();
  view.dispatch({ selection: { anchor: 1, head: 6 } });
  const selection = view.state.selection;
  hover(code.indexOf('h :') + 1, -1);
  await wait(0);
  assert.deepEqual(kernel.requestInspect.mock.calls[0].arguments[0], {
    code, cursor_pos: code.indexOf('h :') - 1, detail_level: 0, lean_hover_id: 'proof'
  });
  assert.equal(tip().querySelector('.lean-hover-type').textContent, signature);
  assert.equal(view.state.doc.toString(), code);
  assert.ok(selection.eq(view.state.selection));
  view.dispatch({ changes: { from: code.length, insert: ' ' } });
  assert.equal(tip(), null);
});

test('signatures, documentation and module names are separate, with inert markup', async t => {
  const { panel, kernel, hover, tip } = fixture(t, '#check Nat.succ');
  const docs = 'Successor of <img src="unsafe"> a number.';
  panel.content.rendermime.markdownParser = { render: async text => '<p>' + text + '</p>' };
  const sanitize = t.mock.fn(() => '<p>Successor of a number.</p>');
  panel.content.rendermime.sanitizer = { sanitize };
  kernel.requestInspect.mock.mockImplementation(async () => response(
    '```lean\nNat.succ (n : Nat) : Nat\n```\n***\n' + docs + '\n***\n*import Init.Prelude*'));
  hover(13);
  await wait(0);
  assert.equal(kernel.requestInspect.mock.calls[0].arguments[0].cursor_pos, 11);
  const [html, options] = sanitize.mock.calls[0].arguments;
  assert.equal(html, '<p>' + docs + '</p>');
  assert.ok(!options.allowedTags.includes('img'));
  assert.deepEqual(options.allowedAttributes, {});
  assert.equal(tip().querySelector('.lean-hover-docs').textContent, 'Successor of a number.');
  assert.equal(tip().querySelector('.lean-hover-import').textContent, 'import Init.Prelude');
  assert.equal(tip().querySelector('img'), null);
});

test('comments, strings, whitespace and non-Lean kernels do not send requests', async t => {
  const { kernel, hover, configure } = fixture(t, 'Nat "Nat" -- Nat');
  for (const pos of [3, 6, 14]) hover(pos);
  kernel.name = 'python3';
  configure();
  hover(0);
  await wait(0);
  assert.equal(kernel.requestInspect.mock.callCount(), 0);
});

test('moving across names while Lean is busy shows only the last target', async t => {
  const code = 'exact h.2';
  const { kernel, hover, tip } = fixture(t, code);
  const first = Promise.withResolvers();
  kernel.requestInspect.mock.mockImplementation(async ({ cursor_pos }) =>
    cursor_pos === 0 ? first.promise : response('And.right'));
  hover(0);
  hover(code.indexOf('h'));
  hover(code.indexOf('2'));
  assert.equal(kernel.requestInspect.mock.callCount(), 1);
  first.resolve(response('exact'));
  await wait(0);
  assert.deepEqual(kernel.requestInspect.mock.calls.map(c => c.arguments[0].cursor_pos),
    [0, code.indexOf('2')]);
  assert.equal(tip().textContent, 'And.right');
});

test('late replies cannot reopen a tooltip after leaving, editing or restarting', async t => {
  for (const action of ['leave', 'edit', 'restart', 'replace']) {
    const { panel, view, kernel, hover, tip, configure } = fixture(t);
    const pending = Promise.withResolvers();
    kernel.requestInspect.mock.mockImplementationOnce(() => pending.promise);
    hover();
    assert.equal(kernel.requestInspect.mock.callCount(), 1);
    if (action === 'leave') view.dom.dispatchEvent(new window.MouseEvent('mouseleave'));
    if (action === 'edit') view.dispatch({ changes: { from: 0, insert: '--' } });
    if (action === 'restart') configure();
    if (action === 'replace') panel.sessionContext.session.kernel = null;
    pending.resolve(response());
    await wait(0);
    assert.equal(tip(), null, action);
  }
});

test('restart dismisses visible types and missing or failed responses stay quiet', async t => {
  const { kernel, hover, tip, configure } = fixture(t);
  hover();
  await wait(0);
  assert.ok(tip());
  configure();
  assert.equal(tip(), null);
  kernel.requestInspect.mock.mockImplementationOnce(async () => ({ content: { status: 'ok', found: false } }));
  hover();
  await wait(0);
  assert.equal(tip(), null);
  kernel.requestInspect.mock.mockImplementationOnce(async () => { throw new Error('disconnected'); });
  hover();
  await wait(0);
  assert.equal(tip(), null);
});
