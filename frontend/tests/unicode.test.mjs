import assert from 'node:assert/strict';
import test from 'node:test';

import { history, insertNewlineAndIndent, redo, undo } from '@codemirror/commands';
import { EditorSelection, EditorState } from '@codemirror/state';
import { AbbreviationProvider } from '@leanprover/unicode-input';
import {
  finishInput, insertSymbol, matchesLanguage, pending, searchSymbols, symbolHint, unicodeInput
} from '../lib/unicode.js';

const defaults = {
  abbreviationCharacter: '\\', customTranslations: {}, eagerReplacementEnabled: true
};
const provider = new AbbreviationProvider(defaults);

// Exercise the same transactions used by the editor without a browser or kernel.
function editor(options = {}, source = provider) {
  let state = EditorState.create({
    ...options,
    extensions: [unicodeInput(source), EditorState.allowMultipleSelections.of(true), history()]
  });
  return {
    get state() { return state; },
    get text() { return state.doc.toString(); },
    get cursor() { return state.selection.main.head; },
    get pending() { return state.field(pending).map(a => a.abbreviation); },
    dispatch(tr) { state = tr.state ?? state.update(tr).state; },
    replace(text, userEvent) {
      this.dispatch({ ...state.replaceSelection(text), userEvent });
    },
    type(text) {
      for (const c of text) this.replace(c, 'input.type');
    },
    finish(action = 'convert') {
      this.dispatch({ effects: finishInput.of(action) });
    },
    move(anchor) {
      this.dispatch({ selection: { anchor }, userEvent: 'select' });
    }
  };
}

test('only Lean notebooks opt in by default, including cells awaiting a language name', () => {
  const allowed = ['lean4', 'lean'];
  assert.ok(matchesLanguage(allowed, 'text/x-lean'));
  assert.ok(!matchesLanguage(allowed, 'text/x-python', 'Python'));
  assert.ok(!matchesLanguage(allowed, 'text/x-ipythongfm', 'Markdown'));
  assert.ok(matchesLanguage(['markdown'], 'text/x-ipythongfm'));
  assert.ok(matchesLanguage(['python'], 'text/x-python', 'Python'));
  assert.ok(!matchesLanguage([], 'text/x-lean', 'lean'));
});

test('every official abbreviation expands with the correct UTF-16 cursor position', () => {
  const table = Object.entries(provider.getSymbolsByAbbreviation());
  assert.ok(table.length >= 1865);
  for (const [key, symbol] of table) {
    const e = editor();
    e.type('\\' + key);
    e.finish();
    assert.equal(e.text, symbol.replace('$CURSOR', ''), key);
    assert.equal(e.cursor, symbol.split('$CURSOR')[0].length, key);
    assert.deepEqual(e.pending, [], key);
  }
});

test('typing over a selection preserves the surrounding Lean source', () => {
  const e = editor({ doc: 'P ∧ Q', selection: { anchor: 2, head: 3 } });
  e.type('\\to');
  e.finish();
  assert.equal(e.text, 'P → Q');
  assert.equal(e.cursor, 3);
});

test('eager replacement, ambiguous keys, Tab and delimiters', () => {
  const e = editor();
  e.type('\\forall');
  assert.equal(e.text, '∀');
  e.type(' \\alpha \\to');
  assert.equal(e.text, '∀ α \\to');
  assert.deepEqual(e.pending, ['to']);
  e.finish();
  e.type(' \\and \\nat \\alp7 \\alp\\beta');
  assert.equal(e.text, '∀ α → ∧ ℕ α7 αβ');
  e.type(' \\alp');
  insertNewlineAndIndent(e);
  assert.equal(e.text, '∀ α → ∧ ℕ α7 αβ α\n');
});

test('motion inside an abbreviation allows editing, leaving it resolves it', () => {
  const e = editor();
  e.type('🧮 \\ap');
  e.move(e.cursor - 1);
  assert.deepEqual(e.pending, ['ap']);
  e.type('l');
  assert.deepEqual(e.pending, ['alp']);
  e.move(e.text.length);
  e.type('ha');
  assert.equal(e.text, '🧮 α');
  e.type(' \\alp');
  e.move(0);
  assert.equal(e.text, '🧮 α α');
  assert.equal(e.cursor, 0);
});

test('Escape, doubled leaders, backspace and deleting the leader', () => {
  const e = editor();
  e.type('\\to');
  e.finish('cancel');
  e.type(' \\\\forall \\alp');
  e.dispatch({ changes: { from: e.cursor - 1, to: e.cursor }, userEvent: 'delete.backward' });
  assert.deepEqual(e.pending, ['al']);
  e.type('pha \\to');
  e.dispatch({ changes: { from: e.cursor - 3, to: e.cursor - 2 }, userEvent: 'delete' });
  e.finish();
  assert.equal(e.text, '\\to \\forall α to');
});

test('paste, IME composition and remote changes do not start rewriting', () => {
  for (const event of ['input.paste', 'input.type.compose', undefined]) {
    const e = editor();
    e.replace('\\', event);
    e.type('forall ');
    assert.equal(e.text, '\\forall ');
    e.type('\\to');
    e.replace('x', event);
    e.finish();
    assert.equal(e.text, '\\forall \\tox');
  }
});

test('undo and redo do not immediately convert restored text', () => {
  const e = editor();
  e.type('\\alp');
  e.finish();
  assert.equal(e.text, 'α');
  assert.ok(undo(e));
  assert.equal(e.text, '\\alp');
  assert.deepEqual(e.pending, []);
  assert.ok(redo(e));
  assert.equal(e.text, 'α');
  e.type(' x \\forall');
  assert.ok(undo(e));
  assert.equal(e.text, 'α x ');
  assert.ok(redo(e));
  assert.equal(e.text, 'α x ∀');
});

test('multiple cursors, pairs, adjacent abbreviations and picker insertion', () => {
  const e = editor({
    doc: '🧮\n',
    selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(3)], 1)
  });
  e.type('\\<>\\a\\b ');
  assert.equal(e.text, '⟨αβ ⟩🧮\n⟨αβ ⟩');
  insertSymbol(e, '⟦$CURSOR⟧');
  e.type('x');
  assert.equal(e.text, '⟨αβ ⟦x⟧⟩🧮\n⟨αβ ⟦x⟧⟩');
  assert.equal(e.state.selection.mainIndex, 1);
});

test('custom mappings, a different leader and manual completion', () => {
  const custom = new AbbreviationProvider({
    abbreviationCharacter: ';', eagerReplacementEnabled: false,
    customTranslations: { alpha: '🙂', wrap: '🧮$CURSOR!' }
  });
  const e = editor({}, custom);
  e.type('\\alpha ;alpha');
  assert.equal(e.text, '\\alpha ;alpha');
  e.finish();
  e.type(' ;wrap');
  e.finish();
  e.type('x');
  assert.equal(e.text, '\\alpha 🙂 🧮x!');
  assert.deepEqual(symbolHint(custom, 'a🙂', 2), { start: 1, end: 3, aliases: [';alpha'] });
});

test('hover includes aliases and pairs, search works in both directions', () => {
  const hint = symbolHint(provider, 'a → b', 2);
  assert.ok(hint.aliases.includes('\\to'));
  assert.ok(hint.aliases.includes('\\rightarrow'));
  assert.ok(symbolHint(provider, '⟨x⟩', 0).aliases.includes('\\<> → ⟨│⟩'));
  assert.equal(symbolHint(provider, 'theorem', 0), undefined);
  assert.equal(searchSymbols(provider, '\\alpha')[0].value, 'α');
  assert.equal(searchSymbols(provider, 'Alpha')[0].value, 'Α');
  assert.equal(searchSymbols(provider, '⟦⟧')[0].key, '[[]]');
  assert.ok(searchSymbols(provider, '→').some(item => item.key === 'to'));
});
