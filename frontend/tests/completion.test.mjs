import assert from 'node:assert/strict';
import test from 'node:test';
import { CompletionContext, insertCompletionText } from '@codemirror/autocomplete';
import { EditorState } from '@codemirror/state';
import { AbbreviationProvider } from '@leanprover/unicode-input';
import { leanSource } from '../lib/completion.js';
import { registerLean } from '../lib/language.js';
import { unicodeInput } from '../lib/unicode.js';

let language;
registerLean({ findByName: () => null, addLanguage: spec => { language = spec.support; } });

function response(matches, start, end, leanKinds = []) {
  return { content: {
    status: 'ok', matches, cursor_start: start, cursor_end: end, metadata: { leanKinds }
  } };
}

function fixture(t, code, pos = code.length, proof = true) {
  const kernel = { name: 'lean_proof', requestComplete: t.mock.fn(async () => response([], 0, 0)) };
  const cell = { model: { id: 'a', getMetadata: key => key === 'leanProof' && proof } };
  const panel = { sessionContext: { session: { kernel } }, content: { activeCell: cell } };
  const view = {
    hasFocus: true,
    state: EditorState.create({
      doc: code, selection: { anchor: pos },
      extensions: [language, unicodeInput(new AbbreviationProvider({
        abbreviationCharacter: '\\', customTranslations: {}, eagerReplacementEnabled: true
      }))]
    })
  };
  const source = leanSource(panel, cell);
  return {
    kernel, view, panel,
    query: (explicit = false) =>
      source(new CompletionContext(view.state, view.state.selection.main.head, explicit, view))
  };
}

test('a mid-word completion preserves Unicode, the qualifier and following text', async t => {
  const code = 'example (𝔸 : Nat) : Nat := Nat.suZZ 𝔸';
  const pos = code.indexOf('ZZ');
  const { view, kernel, query } = fixture(t, code, pos);
  kernel.requestComplete.mock.mockImplementation(async request => {
    assert.deepEqual(request, {
      code, cursor_pos: pos - 1, lean_cell_id: 'a', lean_names_only: false
    });
    return response(['succ'], pos - 3, pos + 1, ['constructor']);
  });
  const { options, from, to } = await query();
  assert.equal(options[0].label, 'succ');
  assert.equal(options[0].detail, 'constructor');
  const result = view.state.update(insertCompletionText(view.state, options[0].label, from, to));
  assert.equal(result.state.doc.toString(), code.replace('suZZ', 'succ'));
  assert.equal(result.state.selection.main.head, pos + 2);
});

test('Code asks for names automatically and the full context only on explicit invocation', async t => {
  const code = '#check Nat.';
  const { kernel, query } = fixture(t, code, code.length, false);
  kernel.requestComplete.mock.mockImplementation(async request =>
    response(['succ', 'succ_le'], request.cursor_pos, request.cursor_pos, ['constructor', 'theorem']));
  assert.equal((await query()).from, code.length);
  await query(true);
  assert.deepEqual(kernel.requestComplete.mock.calls.map(c => c.arguments[0].lean_names_only), [true, false]);
});

test('pausing prevents both automatic and explicit completion and discards late results', async t => {
  for (const proof of [true, false]) {
    const { kernel, panel, query } = fixture(t, '#check Nat.su', 13, proof);
    const pending = Promise.withResolvers();
    kernel.requestComplete.mock.mockImplementationOnce(() => pending.promise);
    const before = query();
    panel.content.model = { getMetadata: key => key === 'leanLiveCheckingPaused' };
    pending.resolve(response(['succ'], 11, 13));
    assert.equal(await before, null);
    assert.equal(await query(), null);
    assert.equal(await query(true), null);
    assert.equal(kernel.requestComplete.mock.callCount(), 1);
  }
});

test('ignore stale responses after moving, typing, losing focus or replacing the kernel', async t => {
  for (const change of ['move', 'type', 'blur', 'kernel']) {
    const { view, kernel, panel, query } = fixture(t, '#check Nat.su');
    const delayed = Promise.withResolvers();
    kernel.requestComplete.mock.mockImplementation(() => delayed.promise);
    const result = query();
    assert.equal(kernel.requestComplete.mock.callCount(), 1);
    if (change === 'move') view.state = view.state.update({ selection: { anchor: 1 } }).state;
    if (change === 'type') view.state = view.state.update({ changes: { from: 0, insert: ' ' } }).state;
    if (change === 'blur') view.hasFocus = false;
    if (change === 'kernel') panel.sessionContext.session.kernel = null;
    delayed.resolve(response(['succ'], 11, 13));
    assert.equal(await result, null, change);
  }
});

test('a busy kernel receives only the latest follow-up edit', async t => {
  const { view, kernel, query } = fixture(t, '#check Nat.s');
  const delayed = Promise.withResolvers();
  kernel.requestComplete.mock.mockImplementationOnce(() => delayed.promise);
  function type(c) {
    view.state = view.state.update({ ...view.state.replaceSelection(c), userEvent: 'input.type' }).state;
    return query();
  }
  const requests = [query(), type('u'), type('c')];
  assert.equal(kernel.requestComplete.mock.callCount(), 1);
  delayed.resolve(response(['sub'], 11, 12));
  await Promise.all(requests);
  assert.deepEqual(kernel.requestComplete.mock.calls.map(c => c.arguments[0].code),
    ['#check Nat.s', '#check Nat.suc']);
});

test('skip comments, strings, indentation and active Unicode abbreviations', async t => {
  for (const code of ['-- Nat.su', '/- Nat.su', '#check "Nat.su', 'example : True := by', '  ']) {
    const { kernel, query } = fixture(t, code);
    assert.equal(await query(), null);
    assert.equal(kernel.requestComplete.mock.callCount(), 0);
  }
  const { view, kernel, query } = fixture(t, '');
  for (const c of '\\to') {
    view.state = view.state.update({ ...view.state.replaceSelection(c), userEvent: 'input.type' }).state;
  }
  assert.equal(await query(), null);
  assert.equal(kernel.requestComplete.mock.callCount(), 0);
});

test('no menu for empty results, failed requests or an already complete name', async t => {
  const { kernel, query } = fixture(t, '#check Nat.succ');
  assert.equal(await query(), null);
  kernel.requestComplete.mock.mockImplementation(async () => { throw new Error('Kernel restarted'); });
  assert.equal(await query(), null);
  kernel.requestComplete.mock.mockImplementation(async () => response(['succ', 'succ_le'], 11, 15));
  assert.equal(await query(), null);
  assert.equal((await query(true)).options.length, 2);
});
