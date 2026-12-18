import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deleteCharBackward, history, indentLess, insertNewlineAndIndent, redo, undo
} from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { AbbreviationProvider } from '@leanprover/unicode-input';
import { configureCompletions } from '../lib/completion.js';
import { registerLean } from '../lib/language.js';
import { unicodeInput } from '../lib/unicode.js';

let language;
registerLean({ findByName: () => null, addLanguage: spec => { language = spec.support; } });

function editor(doc, extensions = []) {
  let state = EditorState.create({
    doc, selection: { anchor: doc.length },
    extensions: [indentUnit.of('    '), language, history(), extensions]
  });
  return {
    get state() { return state; },
    get text() { return state.doc.toString(); },
    dispatch(tr) { state = tr.state ?? state.update(tr).state; }
  };
}

function checkIndent(cases) {
  for (const [line, spaces] of cases) {
    const view = editor(line);
    insertNewlineAndIndent(view);
    assert.equal(view.text, line + '\n' + ' '.repeat(spaces), line);
    assert.equal(view.state.selection.main.head, view.text.length);
  }
}

test('nested proofs use the actual line indentation and allow a return to the parent', () => {
  const view = editor('example : True := by\n  have h : True := by\n    trivial');
  insertNewlineAndIndent(view);
  assert.ok(view.text.endsWith('\n    '));
  deleteCharBackward(view);
  assert.ok(view.text.endsWith('\n  '));
  indentLess(view);
  assert.ok(view.text.endsWith('\n'));
  checkIndent([
    ['example : True := by', 2],
    ['   have h : True := by', 5],
    ['       exact h', 7],
    ['  case succ n ih =>', 4],
    ['  case zero => rfl', 2],
    ['  case left => by', 4],
    ['  case left =>\n    have h := by', 6]
  ]);
});

test('bullet bodies nest from the tactic column and one-line solutions lead to siblings', () => {
  checkIndent([
    ['  constructor', 2],
    ['  ·', 4],
    ['  · intro h', 4],
    ['  ·   constructor', 6],
    ['  · have h := by', 6],
    ['  · exact by', 6],
    ['  · exact h.2 -- left', 2],
    ['    · rfl', 4],
    ['    · · trivial', 6]
  ]);
});

test('Enter converts a pending Unicode bullet and indents its body in the same edit', () => {
  const input = unicodeInput(new AbbreviationProvider({
    abbreviationCharacter: '\\', customTranslations: {}, eagerReplacementEnabled: true
  }));
  for (const key of ['\\.', '\\cdot']) {
    const view = editor('  ', input);
    for (const ch of key) {
      view.dispatch({ ...view.state.replaceSelection(ch), userEvent: 'input.type' });
    }
    assert.equal(view.text, '  ' + key);
    insertNewlineAndIndent(view);
    assert.equal(view.text, '  ·\n    ');
    assert.equal(view.state.selection.main.head, view.text.length);
  }
});

test('declarations and match alternatives distinguish a branch body from its siblings', () => {
  checkIndent([
    ['structure Point where', 2],
    ['def main : IO Unit := do', 2],
    ['def f (n : Nat) : Nat :=', 2],
    ['def f (n : Nat) : Nat := match n with', 2],
    ['  match n with', 2],
    ['  | 0 => 0', 2],
    ['  | k+1 =>', 4],
    ['  | k+1 => by', 4],
    ['  | k+1 => match k with', 4],
    ['    | .some x =>', 6]
  ]);
});

test('ignore strings and nested comments, preserving a real opener before a comment', () => {
  checkIndent([
    ['  -- do', 2],
    ['  exact h -- by', 2],
    ['  /- start\n    /- nested -/ case left =>', 4],
    ['  /- start\n  -/ have h := by /- reason -/', 4],
    ['  have h := by -- proof', 4],
    ['  let s := "by"', 2],
    ['  let s := "escaped \\" -- where', 2],
    ['  let s := "first line\n    case right =>', 4],
    ['  let s := r#"a "quoted" by', 2],
    ['  let s := r#"a "quoted" by"#\n  have h := by', 4],
    ['  let c := \'"\'\n  have h := by', 4],
    ['  exact nearby', 2],
    ['  exact αby', 2]
  ]);
});

for (const proof of [false, true]) {
  test((proof ? 'Proof' : 'Code') + ' preserves paste and undoes a mid-line split in one step', () => {
    const view = editor('');
    const panel = { sessionContext: { session: { kernel: { name: 'lean_proof' } } } };
    configureCompletions(view, panel, { model: { getMetadata: () => proof } });
    const code = 'example : True := by\n    have h := by trivial\n    exact h';
    view.dispatch({ ...view.state.replaceSelection(code), userEvent: 'input.paste' });
    assert.equal(view.text, code);
    const anchor = code.indexOf(' trivial');
    view.dispatch({ selection: { anchor } });
    insertNewlineAndIndent(view);
    const split = code.replace('by trivial', 'by\n      trivial');
    assert.equal(view.text, split);
    assert.equal(view.state.selection.main.head, split.indexOf('trivial'));
    undo(view);
    assert.equal(view.text, code);
    undo(view);
    assert.equal(view.text, '');
    redo(view);
    redo(view);
    assert.equal(view.text, split);
  });
}
