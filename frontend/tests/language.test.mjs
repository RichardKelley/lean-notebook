import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { leanCode, registerLean } from '../lib/language.js';

let language;
registerLean({ findByName: () => null, addLanguage: spec => { language = spec.support; } });

function tokens(source) {
  const state = typeof source === 'string' ? EditorState.create({ doc: source, extensions: language }) : source;
  const result = [];
  ensureSyntaxTree(state, state.doc.length, 100).iterate({
    enter(node) {
      if (!node.type.isTop) result.push([state.sliceDoc(node.from, node.to), node.name]);
    }
  });
  return result;
}

test('scan whole names before classifying declarations, attributes, tactics and projections', () => {
  assert.deepEqual(tokens("@[simp, inline]\nprivate theorem A.α₂' (defβ : ℕ) := by\n  exact? h.2"), [
    ['@[', 'meta'], ['simp', 'attributeName'], ['inline', 'attributeName'], [']', 'meta'],
    ['private', 'keyword'], ['theorem', 'keyword'], ['A', 'variableName.definition'],
    ["α₂'", 'variableName.definition'], ['defβ', 'variableName'], [':', 'operator'],
    ['ℕ', 'typeName'], [':=', 'operator'], ['by', 'keyword'], ['exact?', 'atom'],
    ['h', 'variableName'], ['2', 'number']
  ]);
  assert.deepEqual(tokens("#check A.simp «by» simp₁ simp? exact' def! sorry sorry₀"), [
    ['#check', 'meta'], ['A', 'typeName'], ['simp', 'variableName'], ['«by»', 'variableName'],
    ['simp₁', 'variableName'], ['simp?', 'atom'], ["exact'", 'variableName'],
    ['def!', 'variableName'], ['sorry', 'invalid'], ['sorry₀', 'variableName']
  ]);
});

test('notation and tactic blocks retain operators, strings and number literals', () => {
  const parsed = tokens('scoped infixl:65 " ∘ " => Function.comp\n' +
    'example : ∀ n, n ∈ S → n ≤ 0xFF ↔ 1.2e3 ≥ 0 := by\n  constructor <;> first | linarith | simp_all?');
  const ofType = name => parsed.filter(([, type]) => name === type).map(([s]) => s);
  assert.deepEqual(ofType('operator'), [':', '=>', ':', '∀', '∈', '→', '≤', '↔', '≥', ':=', '<;>', '|', '|']);
  assert.deepEqual(ofType('number'), ['65', '0xFF', '1.2e3', '0']);
  assert.deepEqual(ofType('atom'), ['constructor', 'first', 'linarith', 'simp_all?']);
  assert.deepEqual(ofType('string'), ['" ∘ "']);
});

test('incomplete comments, attributes and raw strings recover across multiline edits', () => {
  let state = EditorState.create({ doc: '@[simp,\n  inline', extensions: language });
  const append = insert => {
    state = state.update({ changes: { from: state.doc.length, insert } }).state;
    return tokens(state).at(-1);
  };
  assert.deepEqual(tokens(state).at(-1), ['inline', 'attributeName']);
  assert.equal(append(']\ndef /- outer\n/- inner -/\nexact?')[1], 'comment');
  assert.deepEqual(append(' -/ foo'), ['foo', 'variableName.definition']);
  assert.equal(append(' := r##"text\n" #check /- by')[1], 'string');
  assert.deepEqual(append('"##\n#check foo'), ['foo', 'variableName']);
  assert.deepEqual(tokens('"a\\"--" \'𝔸\' -- "'), [
    ['"a\\"--"', 'string'], ["'𝔸'", 'string'], ['-- "', 'comment']
  ]);
  assert.equal(leanCode('/- a /- b -/ -/def x := "by"'), ' def x := ""');
});
