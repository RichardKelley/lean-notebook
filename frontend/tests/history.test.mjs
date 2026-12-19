import assert from 'node:assert/strict';
import test from 'node:test';
import { History } from '../lib/history.js';
import { firstLeanCell } from '../lib/language.js';

test('the import cell follows Markdown, empty cells and comments in the current layout', () => {
  const cell = (id, source, type = 'code') => ({
    model: { id, type, sharedModel: { getSource: () => source } }
  });
  const widgets = [
    cell('title', '# Introduction', 'markdown'), cell('blank', ' \n'),
    cell('notes', '-- notes\n/- /- import Std -/\n more -/'),
    cell('imports', 'import Std'), cell('query', '#check Std.HashMap')
  ];
  const panel = { content: { widgets } };
  assert.equal(firstLeanCell(panel), 'imports');
  widgets.unshift(cell('earlier', '#eval "-- not a comment"'));
  assert.equal(firstLeanCell(panel), 'earlier');
});

const book = new Map([
  ['a', 'def seed := 1'], ['b', 'def twice := seed + seed'],
  ['c', '#eval twice'], ['d', '#eval 6 * 7']
]);
const chain = ['a', 'b'];

function checked() {
  const history = new History();
  for (const [id, dependencies] of [['a', []], ['b', ['a']], ['c', chain], ['d', []]]) {
    history.executed(id, book.get(id), book, dependencies, true);
  }
  return history;
}

test('stale advice names the remaining runs and distinguishes a preview from saved output', () => {
  const history = checked();
  history.previewed('c', book.get('c'), chain, book);
  const draft = new Map(book).set('a', 'def seed := 2');
  const run = 'Run this cell with Ctrl+Enter to update the output.';
  const preview = 'Click inside this proof to refresh the goals.';
  const steps = 'Rerun the “seed” cell, then the “twice” cell. ';
  assert.ok(history.reason('c', draft).endsWith(steps + run));
  assert.ok(history.reason('c', draft, true).endsWith(steps + preview));
  history.executed('a', draft.get('a'), draft, [], true, ['b']);
  assert.ok(history.reason('c', draft).endsWith('Rerun the “twice” cell. ' + run));
  assert.doesNotMatch(history.reason('c', draft), /seed/);
  history.executed('b', draft.get('b'), draft, ['a'], true);
  assert.ok(history.reason('c', draft).endsWith(run));
  assert.ok(history.reason('c', draft, true).endsWith(preview));
  assert.doesNotMatch(history.reason('c', draft), /seed|twice/);
  assert.ok(history.reason('d', new Map(draft).set('d', '#eval 5')).endsWith(run));
});

test('a failed edit leaves the last published source available for new results', () => {
  const history = checked();
  const draft = new Map(book).set('a', 'def seed := missing');
  history.executed('a', draft.get('a'), draft, [], false);
  history.executed('c', draft.get('c'), draft, chain, true);
  assert.ok(history.reason('c', draft));
  assert.equal(history.reason('d', draft), undefined);
  assert.equal(history.reason('c', book), undefined);
  assert.ok(history.reason('a', book)); // The error was for the discarded draft.
});

test('a kernel withdrawal outlasts undo, and previewing does not clear a saved warning', () => {
  const history = checked();
  history.previewed('c', book.get('c'), chain, book);
  const changed = new Map(book).set('a', 'def seed := 2');
  history.executed('a', changed.get('a'), changed, [], true, ['b']);
  assert.ok(history.reason('b', book));
  assert.ok(history.reason('c', book));
  assert.ok(history.reason('c', book, true));
  history.executed('b', changed.get('b'), changed, ['a'], true);
  history.previewed('c', changed.get('c'), chain, changed);
  assert.equal(history.reason('c', changed, true), undefined);
  assert.ok(history.reason('c', changed));
  history.executed('c', changed.get('c'), changed, chain, true);
  assert.equal(history.reason('c', changed), undefined);
  assert.equal(history.reason('d', changed), undefined);
});

test('a run records submitted text even if the user edits it before the reply', () => {
  const history = checked();
  const draft = new Map(book).set('a', 'def seed := 3');
  history.executed('a', book.get('a'), book, [], true);
  assert.ok(history.reason('a', draft));
  assert.ok(history.reason('c', draft));
  assert.equal(history.reason('c', book), undefined);
});

test('only the relative order of inputs and possible new context matters', () => {
  const history = checked();
  const insert = source => new Map([['new', source], ...book]);
  for (const source of ['', '#check Nat', 'def a := 1', 'def unrelated := 42']) {
    assert.equal(history.reason('c', insert(source)), undefined);
  }
  assert.ok(history.reason('c', insert('def seed := 42')));
  assert.match(history.reason('c', insert('open Nat')), /Run that cell first.*Ctrl\+Enter/);
  const move = (...keys) => new Map(keys.map(id => [id, book.get(id)]));
  assert.match(history.reason('c', move('b', 'a', 'c', 'd')), /order changed.*Ctrl\+Enter/);
  assert.equal(history.reason('c', move('a', 'd', 'b', 'c')), undefined);
  assert.match(history.reason('c', move('b', 'c', 'd')), /Restore the deleted cell.*Ctrl\+Enter/);
  assert.equal(history.reason('c', book), undefined);
  history.executed('c', book.get('c'), new Map(book).set('new', 'open Nat'), chain, true);
  assert.ok(history.reason('c', insert('open Nat')));
});

test('an unrelated cell can introduce an implicit dependency when rewritten', () => {
  const history = checked();
  const draft = new Map(book).set('a', 'theorem unused : True := by\n  trivial');
  assert.equal(history.reason('d', draft), undefined);
  draft.set('a', 'open Nat');
  assert.ok(history.reason('d', draft));
  assert.equal(history.reason('d', book), undefined);
  history.executed('a', draft.get('a'), draft, [], true, ['b']);
  assert.ok(history.reason('d', book));
  history.executed('d', draft.get('d'), draft, ['a'], true);
  assert.equal(history.reason('d', draft), undefined);
  const inserted = new Map([['extra', 'open Int'], ...draft]);
  history.executed('extra', 'open Int', inserted, [], true);
  assert.ok(history.reason('d', draft)); // Removing the cell doesn't close the namespace.
});

test('comments, multiple declarations and multiline proofs leave unrelated checks current', () => {
  const history = checked();
  history.previewed('d', 'example : 6 * 7 = 42 := by\n  rfl', [], book);
  const drafts = [
    '-- note\ndef seed := 2',
    'def seed := 2\n-- trailing comment',
    '/- /- nested -/\nopen Nat\nimport Fake\n-/\ndef seed := 2',
    'def seed := 2\ndef other := 123',
    'def seed := 2\ntheorem valid : seed = 2 := by\n  rfl\n#check valid',
    'def label := r#"\nopen Nat\n"#\ndef seed := 2'
  ];
  for (const code of drafts) {
    const draft = new Map(book).set('a', code);
    assert.ok(history.reason('c', draft), code);
    assert.equal(history.reason('d', draft), undefined, code);
    assert.equal(history.reason('d', draft, true), undefined, code);
    history.executed('a', code, draft, [], true);
    assert.equal(history.reason('d', draft), undefined, code);
    assert.equal(history.reason('d', draft, true), undefined, code);
  }
});

test('Lean-resolved locals and names in comments or strings do not introduce inputs', () => {
  const history = checked();
  const code = 'def localValue (seed : Nat) := seed\n#eval "label" -- other';
  const layout = new Map(book).set('d', code);
  history.executed('d', code, layout, [], true);
  const draft = new Map(layout).set('a', 'def seed := 3\ndef other := 2\ndef label := 1');
  assert.equal(history.reason('d', draft), undefined);
  const insert = text => new Map([['new', text], ...layout]);
  assert.equal(history.reason('d', insert('-- open Nat\n/- def seed := 5 -/')), undefined);
  assert.ok(history.reason('d', insert('def other := 3\ndef seed := 4')));
  assert.ok(history.reason('d', insert('/- note -/ open Nat')));
  assert.ok(history.reason('d', insert('def other := 3\n@[simp] theorem t : True := trivial')));
});

test('a restart distinguishes saved results from edits to the visible chain', () => {
  const history = new History();
  history.restored('c', book);
  history.restored('d', book);
  history.executed('a', book.get('a'), book, [], true);
  assert.equal(history.reason('d', book), undefined);
  const draft = new Map(book).set('a', 'def seed := 3');
  history.restored('c', draft);
  history.restored('d', draft);
  assert.match(history.reason('c', draft), /Rerun the “seed” cell, then the “twice” cell/);
  assert.equal(history.reason('d', draft), undefined);
  history.executed('d', book.get('d'), draft, [], true);
  assert.equal(history.reason('d', book), undefined);
  assert.equal(history.saved('d'), false);
  history.restart();
  assert.equal(history.saved('d'), true);
  assert.equal(history.reason('d', book), undefined);
  assert.ok(history.reason('c', draft));
});

test('reconnecting only adopts matching kernel versions and their actual dependencies', () => {
  const history = new History();
  for (const key of book.keys()) history.restored(key, book);
  history.reconnect([['a', 'def seed := 3', []], ['d', book.get('d'), []]], book);
  assert.equal(history.saved('a'), true);
  assert.equal(history.saved('b'), true);
  assert.equal(history.saved('d'), false);
  history.restart();
  assert.equal(history.saved('d'), true);
});

test('rebuilding context preserves a stale output for a different source', () => {
  const history = checked();
  history.restart();
  const edited = new Map(book).set('a', 'def seed := 8');
  history.rebuilt('a', edited.get('a'), edited, [], []);
  assert.match(history.reason('a', edited), /edited/);
  assert.ok(history.reason('c', edited));
  history.rebuilt('d', book.get('d'), edited, [], []);
  assert.equal(history.saved('d'), false);
});

test('reopened proofs list prerequisite declarations before theorems that use them', () => {
  const history = new History();
  const layout = new Map([
    ['proof', 'theorem twice_succ : twice 1 = 2 := rfl'],
    ['base', 'def twice (n : Nat) := n + n'],
    ['query', '#check twice_succ']
  ]);
  history.restored('proof', layout);
  history.restored('query', layout);
  const draft = new Map(layout).set('base', 'def twice (n : Nat) := 2 * n');
  assert.match(history.reason('query', draft), /Rerun the “twice” cell, then the “twice_succ” cell/);
});

test('saved dependency estimates keep uncertain commands and defer to Lean after a run', () => {
  const history = new History();
  const layout = new Map([
    ['scope', 'open Nat'], ['custom', 'custom_command'], ['a', 'def seed := 3'],
    ['b', 'def localValue (seed : Nat) := seed\n#check localValue']
  ]);
  history.restored('b', layout);
  for (const key of ['scope', 'custom', 'a']) {
    assert.ok(history.reason('b', new Map(layout).set(key, '')));
  }
  history.executed('b', layout.get('b'), layout, ['scope', 'custom'], true);
  assert.equal(history.reason('b', new Map(layout).set('a', 'def seed := 4')), undefined);
});
