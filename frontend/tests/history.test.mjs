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
  assert.match(history.reason('a', draft), /This cell was edited/);
  assert.equal(history.reason('b', draft), undefined);
  assert.equal(history.reason('c', draft), undefined);
  assert.equal(history.reason('c', draft, true), undefined);
  history.executed('a', draft.get('a'), draft, [], true, ['b']);
  assert.equal(history.reason('a', draft), undefined);
  assert.ok(history.reason('b', draft));
  assert.ok(history.reason('c', draft).endsWith('Rerun the “twice” cell. ' + run));
  assert.ok(history.reason('c', draft, true).endsWith(
    'Rerun the “twice” cell. Live goals will refresh after the required cells run successfully.'));
  assert.doesNotMatch(history.reason('c', draft), /seed/);
  history.executed('b', draft.get('b'), draft, ['a'], true);
  assert.ok(history.reason('c', draft).endsWith(run));
  assert.ok(history.reason('c', draft, true).endsWith(preview));
  assert.doesNotMatch(history.reason('c', draft), /seed|twice/);
  assert.ok(history.reason('d', new Map(draft).set('d', '#eval 5')).endsWith(run));
});

test('a trailing space changes only the edited output until that exact source runs successfully', () => {
  const history = checked();
  const draft = new Map(book).set('a', book.get('a') + ' ');
  assert.match(history.reason('a', draft), /edited/);
  assert.equal(history.reason('a', book), undefined);
  history.executed('b', draft.get('b'), draft, ['a'], true);
  history.executed('c', draft.get('c'), draft, chain, true);
  history.previewed('c', draft.get('c'), chain, draft);
  assert.equal(history.reason('b', draft), undefined);
  assert.equal(history.reason('c', draft), undefined);
  assert.equal(history.reason('c', draft, true), undefined);
  assert.deepEqual([...history.executed('a', draft.get('a'), draft, [], true, ['b'])], ['c']);
  assert.ok(history.reason('b', draft));
  assert.ok(history.reason('c', draft));
  const nextEdit = new Map(draft).set('a', 'def seed := 5');
  assert.match(history.reason('a', nextEdit), /edited/);
  assert.doesNotMatch(history.reason('c', nextEdit), /seed/);
  history.executed('b', draft.get('b'), nextEdit, ['a'], true);
  assert.equal(history.reason('b', nextEdit), undefined);
  assert.equal(history.canRefresh('c', nextEdit), true);
  history.previewed('c', draft.get('c'), chain, nextEdit);
  assert.equal(history.reason('c', nextEdit, true), undefined);
  assert.ok(history.reason('c', nextEdit));
});

test('only a changed publication wakes dependent previews, and only once their helpers are back', () => {
  const history = checked();
  const cells = new Map(book).set('p', 'example : twice = 2 := by rfl')
    .set('q', 'example : True := by trivial').set('r', 'example : seed = 1 := by rfl');
  history.previewed('p', cells.get('p'), chain, cells);
  history.previewed('q', cells.get('q'), [], cells);
  history.previewed('r', cells.get('r'), ['a'], cells);
  assert.equal(history.executed('a', cells.get('a'), cells, [], true).size, 0);
  cells.set('a', 'def seed := 2');
  assert.equal(history.executed('a', cells.get('a'), cells, [], false).size, 0);
  assert.equal(history.canRefresh('r', cells), false);
  assert.deepEqual([...history.executed('a', cells.get('a'), cells, [], true, ['b'])], ['p', 'r']);
  assert.equal(history.canRefresh('p', cells), false);
  assert.equal(history.canRefresh('q', cells), false);
  assert.equal(history.canRefresh('r', cells), true);
  assert.equal(history.executed('b', cells.get('b'), cells, ['a'], false).size, 0);
  assert.equal(history.canRefresh('p', cells), false);
  assert.deepEqual([...history.rebuilt('b', cells.get('b'), cells, ['a'], [])], ['p']);
  assert.equal(history.canRefresh('p', cells), true);
  history.previewed('p', cells.get('p'), chain, cells);
  assert.equal(history.canRefresh('p', cells), false);
  assert.equal(history.reason('p', cells, true), undefined);
  assert.ok(history.reason('c', cells));
});

test('a missing helper can recover on its first successful run, without guessing between names', () => {
  const history = new History();
  const cells = new Map([
    ['a', 'theorem h : True := trivial'], ['p', 'example : True := by exact h'],
    ['q', 'example (h : True) : True := by exact h']
  ]);
  history.previewed('p', cells.get('p'), [], cells, ['h']);
  history.previewed('q', cells.get('q'), [], cells);
  assert.match(history.reason('p', cells, true), /unavailable.*“h”/);
  assert.equal(history.executed('a', cells.get('a'), cells, [], false).size, 0);
  assert.deepEqual([...history.executed('a', cells.get('a'), cells, [], true)], ['p']);
  assert.equal(history.canRefresh('p', cells), true);
  history.restart();
  cells.set('b', 'theorem h : True := trivial');
  history.previewed('p', cells.get('p'), [], cells, ['h']);
  assert.equal(history.executed('a', cells.get('a'), cells, [], true).size, 0);
});

test('a pending refresh requires the same proof, available inputs and their relative order', () => {
  const history = checked();
  const cells = new Map(book).set('p', 'example : twice = 2 := by rfl');
  history.previewed('p', cells.get('p'), chain, cells);
  cells.set('b', 'def twice := seed * 2');
  history.executed('b', cells.get('b'), cells, ['a'], true);
  assert.equal(history.canRefresh('p', cells), true);
  const move = (...ids) => new Map(ids.map(id => [id, cells.get(id)]));
  assert.equal(history.canRefresh('p', move('a', 'b', 'p', 'c')), true);
  assert.equal(history.canRefresh('p', move('b', 'a', 'p')), false);
  assert.equal(history.canRefresh('p', move('a', 'p', 'b')), false);
  assert.equal(history.canRefresh('p', move('b', 'p')), false);
  assert.equal(history.canRefresh('p', new Map(cells).set('p', 'example : True := by')), false);
  assert.equal(history.canRefresh('p', new Map(cells).set('a', 'def seed := 4')), true);
  history.closePreview('p');
  assert.equal(history.canRefresh('p', cells), false);
});

test('a failed edit leaves the last published source available for new results', () => {
  const history = checked();
  const draft = new Map(book).set('a', 'def seed := missing');
  history.executed('a', draft.get('a'), draft, [], false);
  assert.equal(history.reason('c', draft), undefined);
  history.executed('c', draft.get('c'), draft, chain, true);
  assert.equal(history.reason('c', draft), undefined);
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
  assert.equal(history.reason('c', draft), undefined);
  assert.equal(history.reason('c', book), undefined);
});

test('moves and deletions affect existing inputs, but inserting a draft leaves them alone', () => {
  const history = checked();
  const insert = source => new Map([['new', source], ...book]);
  for (const source of ['', '#check Nat', 'def a := 1', 'def unrelated := 42', 'def seed := 42', 'open Nat']) {
    assert.equal(history.reason('c', insert(source)), undefined);
  }
  const move = (...keys) => new Map(keys.map(id => [id, book.get(id)]));
  assert.match(history.reason('c', move('b', 'a', 'c', 'd')), /order changed.*Ctrl\+Enter/);
  assert.equal(history.reason('c', move('a', 'd', 'b', 'c')), undefined);
  assert.match(history.reason('c', move('b', 'c', 'd')), /Restore the deleted cell.*Ctrl\+Enter/);
  assert.equal(history.reason('c', book), undefined);
  history.executed('c', book.get('c'), new Map(book).set('new', 'open Nat'), chain, true);
  assert.equal(history.reason('c', insert('open Nat')), undefined);
});

test('an unrelated cell can introduce an implicit dependency when rewritten', () => {
  const history = checked();
  const draft = new Map(book).set('a', 'theorem unused : True := by\n  trivial');
  assert.equal(history.reason('d', draft), undefined);
  draft.set('a', 'open Nat');
  assert.equal(history.reason('d', draft), undefined);
  assert.equal(history.reason('d', book), undefined);
  // A rerun while the command is a draft must not obscure its later publication.
  history.executed('d', draft.get('d'), draft, [], true);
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
    assert.equal(history.reason('c', draft), undefined, code);
    assert.equal(history.reason('d', draft), undefined, code);
    assert.equal(history.reason('d', draft, true), undefined, code);
    history.executed('a', code, draft, [], true);
    assert.ok(history.reason('c', draft), code);
    history.executed('c', draft.get('c'), draft, chain, true);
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
  history.executed('a', draft.get('a'), draft, [], true);
  assert.equal(history.reason('d', draft), undefined);
  const insert = text => {
    const cells = new Map([['new', text], ...layout]);
    history.executed('d', code, cells, [], true);
    history.executed('new', text, cells, [], true);
    return history.reason('d', cells);
  };
  assert.equal(insert('-- open Nat\n/- def seed := 5 -/'), undefined);
  assert.ok(insert('def other := 3\ndef seed := 4'));
  assert.ok(insert('/- note -/ open Nat'));
  assert.ok(insert('def other := 3\n@[simp] theorem t : True := trivial'));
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
  assert.equal(history.reason('c', draft), undefined);
  assert.equal(history.reason('d', draft), undefined);
  history.executed('d', book.get('d'), draft, [], true);
  assert.equal(history.reason('d', book), undefined);
  assert.equal(history.saved('d'), false);
  history.restart();
  assert.equal(history.saved('d'), true);
  assert.equal(history.reason('d', book), undefined);
  assert.equal(history.reason('c', draft), undefined);
  history.executed('a', draft.get('a'), draft, [], true);
  assert.match(history.reason('c', draft), /Rerun the “twice” cell/);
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
  assert.equal(history.reason('query', draft), undefined);
  history.executed('base', draft.get('base'), draft, [], true);
  assert.match(history.reason('query', draft), /Rerun the “twice_succ” cell/);
  history.restart();
  assert.match(history.reason('query', draft), /Rerun the “twice” cell, then the “twice_succ” cell/);
});

test('saved dependency estimates keep uncertain commands and defer to Lean after a run', () => {
  const layout = new Map([
    ['scope', 'open Nat'], ['custom', 'custom_command'], ['a', 'def seed := 3'],
    ['b', 'def localValue (seed : Nat) := seed\n#check localValue']
  ]);
  for (const key of ['scope', 'custom', 'a']) {
    const history = new History();
    history.restored('b', layout);
    const draft = new Map(layout).set(key, layout.get(key) + ' ');
    assert.equal(history.reason('b', draft), undefined);
    history.executed(key, draft.get(key), draft, [], true);
    assert.ok(history.reason('b', draft));
  }
  const history = new History();
  history.executed('a', layout.get('a'), layout, [], true);
  history.executed('b', layout.get('b'), layout, ['scope', 'custom'], true);
  const draft = new Map(layout).set('a', 'def seed := 4');
  history.executed('a', draft.get('a'), draft, [], true);
  assert.equal(history.reason('b', draft), undefined);
});
