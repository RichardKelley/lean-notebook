import {
  ensureSyntaxTree, type IndentContext, indentService, indentUnit, LanguageSupport, StreamLanguage
} from '@codemirror/language';
import { Prec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { IEditorLanguageRegistry } from '@jupyterlab/codemirror';
import type { NotebookPanel } from '@jupyterlab/notebook';

import { pending } from './unicode.js';

// Use the highlighter's lexical state, including block comments and strings
// that started on earlier lines. A trailing string still counts as a value.
function codeBeforeBreak(context: IndentContext, pos: number) {
  const { state } = context;
  const { from } = context.lineAt(pos, -1);
  const tree = ensureSyntaxTree(state, pos, 10);
  if (!tree) return '';
  let code = '';
  let start = from;
  tree.iterate({
    from, to: pos,
    enter(node) {
      if (node.name !== 'comment' && node.name !== 'string') return;
      code += state.sliceDoc(start, node.from) + (node.name === 'string' ? '""' : ' ');
      start = Math.min(node.to, pos);
    }
  });
  // Enter finishes a pending abbreviation (notably \. for a bullet) in
  // the same transaction, after CodeMirror has asked for the new indent.
  const abbreviation = state.field(pending, false)?.find(({ range }) =>
    range.offset >= start && range.offsetEnd + 1 === pos);
  if (abbreviation?.matchingSymbol) {
    return (code + state.sliceDoc(start, abbreviation.range.offset) + abbreviation.matchingSymbol).trim();
  }
  return (code + state.sliceDoc(start, pos)).trim();
}

function opensBlock(code: string) {
  // Alternatives line up with a standalone 'match'. An inline match, as
  // in 'def f ... := match n with', needs its own indentation level.
  return /(?:^|[\s([⟨{:=>])(?:by|do|where)$/.test(code) ||
    /(?::=|=>|⇒)$/.test(code) || /\smatch\s.+\swith$/.test(code);
}

// Only suggest whitespace for a new line. Never reformat existing lines,
// including pasted proofs or an intentionally dedented branch.
const leanIndent = indentService.of((context, pos) => {
  if (context.simulatedBreak !== pos) return undefined;
  const { unit } = context;
  const line = context.state.doc.lineAt(pos);
  let indent = context.countColumn(line.text, line.text.search(/\S|$/));
  let code = codeBeforeBreak(context, pos);
  while (code.startsWith('·')) {
    const body = code.slice(1).trimStart();
    // A one-line solution usually leads straight to the next sibling bullet.
    if (/^(?:exact\s+.+|rfl|assumption|trivial|contradiction|decide)$/.test(body) &&
        !opensBlock(body)) return indent;
    indent += Math.max(unit, code.length - body.length);
    code = body;
  }
  return indent + (opensBlock(code) ? unit : 0);
});

const declarations = new Set([
  'theorem', 'lemma', 'def', 'abbrev', 'structure', 'class', 'instance', 'axiom',
  'inductive', 'opaque', 'namespace', 'alias', 'constant', 'initialize'
]);
const keywords = new Set([
  'example', 'where', 'deriving', 'extends', 'export', 'let', 'mut', 'rec', 'fun', 'have',
  'show', 'if', 'then', 'else', 'match', 'with', 'import', 'prelude', 'open', 'section',
  'end', 'universe', 'universes', 'variable', 'by', 'do', 'in', 'return', 'private',
  'protected', 'public', 'noncomputable', 'set_option', 'attribute', 'local', 'scoped',
  'unsafe', 'partial', 'mutual', 'termination_by', 'decreasing_by', 'include', 'omit',
  'syntax', 'macro', 'macro_rules', 'elab', 'elab_rules', 'notation', 'infix', 'infixl',
  'infixr', 'prefix', 'postfix', 'calc', 'from', 'suffices', 'finally', 'unless', 'for',
  'while', 'repeat', 'try', 'catch', 'throw', 'break', 'continue', 'at', 'only', 'as'
]);
const tactics = new Set([
  'intro', 'intros', 'apply', 'apply?', 'exact', 'exact?', 'rfl', 'rw', 'rwa', 'rewrite',
  'erw', 'simp', 'simp?', 'simp_all', 'simp_all?', 'simpa', 'simpa?', 'dsimp', 'cases',
  'casesm', 'rcases', 'rintro', 'induction', 'constructor', 'assumption', 'trivial',
  'decide', 'native_decide', 'omega', 'aesop', 'aesop?', 'ring', 'ring_nf', 'linarith',
  'nlinarith', 'norm_num', 'positivity', 'field_simp', 'gcongr', 'refine', 'refine\'',
  'obtain', 'use', 'unfold', 'change', 'convert', 'specialize', 'generalize', 'revert',
  'clear', 'rename_i', 'subst', 'ext', 'funext', 'congr', 'by_cases', 'by_contra',
  'contradiction', 'exfalso', 'push_neg', 'split', 'left', 'right', 'case', 'next',
  'all_goals', 'any_goals', 'first', 'focus', 'done', 'skip', 'grind', 'grind?', 'tauto'
]);

function createLanguage() {
  return StreamLanguage.define({
    name: 'lean',
    startState: () => ({ depth: 0, stringEnd: '', raw: false, attributes: 0, declaration: false }),
    token(stream, state) {
      if (!state.depth && !state.stringEnd && stream.match(/^(?:r#*)?"/)) {
        const opener = stream.current();
        state.raw = opener.startsWith('r');
        state.stringEnd = '"' + opener.slice(1, -1);
      }
      if (state.stringEnd) {
        while (!stream.eol()) {
          if (stream.match(state.stringEnd)) {
            state.stringEnd = '';
            break;
          }
          if (stream.next() === '\\' && !state.raw) stream.next();
        }
        return 'string';
      }
      if (state.depth || stream.match('/-')) {
        if (!state.depth) {
          state.depth = 1;
        }
        while (!stream.eol()) {
          if (stream.match('/-')) {
            state.depth++;
          } else if (stream.match('-/')) {
            if (--state.depth === 0) {
              break;
            }
          } else {
            stream.next();
          }
        }
        return 'comment';
      }
      if (stream.match(/^--.*/)) return 'comment';
      if (stream.eatSpace()) return null;
      // Preserve the pending declaration name through namespace separators.
      if (stream.match('.')) return null;
      const declaring = state.declaration;
      state.declaration = false;
      if (stream.match('@[') || (state.attributes && stream.match('['))) {
        state.attributes++;
        return 'meta';
      }
      if (state.attributes && stream.match(']')) {
        state.attributes--;
        return 'meta';
      }
      if (stream.match(/^'(?:[^'\\]|\\(?:x[\da-fA-F]{2}|u[\da-fA-F]{4}|.))'/u)) return 'string';
      if (stream.match(/^#[\w!?]+/)) return 'meta';
      const projection = stream.string[stream.start - 1] === '.';
      if (stream.match(projection ? /^\d+/ : /^(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/)) return 'number';
      // Scan whole Lean names before testing keywords. JS word boundaries
      // would split exact?, simp_all', def₂ and Greek or accented suffixes.
      if (stream.match(/^(?:«[^»]*(?:»|$)|[\p{L}_][\p{L}\p{M}\p{N}_'!?]*)/u)) {
        const name = stream.current();
        if (state.attributes) return 'attributeName';
        const qualifier = stream.peek() === '.';
        if (declaring) {
          state.declaration = qualifier;
          return 'variableName.definition';
        }
        if (!projection && !qualifier) {
          if (declarations.has(name)) {
            state.declaration = true;
            return 'keyword';
          }
          if (keywords.has(name)) return 'keyword';
          if (name === 'sorry' || name === 'admit') return 'invalid';
          if (tactics.has(name)) return 'atom';
        }
        return /^\p{Lu}/u.test(name) ? 'typeName' : 'variableName';
      }
      if (stream.match(/^(?:<;>|<->|<-|=>|:=|->|::|==|!=|<=|>=|&&|\|\||\+\+|[·•⟨⟩∑∏∫∘:|+*/%^-]|\p{Sm})/u)) return 'operator';
      stream.next();
      return null;
    },
    languageData: { commentTokens: { line: '--', block: { open: '/-', close: '-/' } } }
  });
}

const language = createLanguage();

// Reuse the editor's handling of nested comments and multiline strings
// when looking for declarations in drafts that Lean hasn't checked yet.
export function leanCode(source: string) {
  if (!/--|\/-|"/.test(source)) return source;
  let code = '';
  let start = 0;
  language.parser.parse(source).iterate({
    enter(node) {
      if (node.name !== 'comment' && node.name !== 'string') return;
      code += source.slice(start, node.from) + (node.name === 'string' ? '""' : ' ');
      start = node.to;
    }
  });
  return code + source.slice(start);
}

/** The import block can follow Markdown, blank cells and introductory comments. */
export function firstLeanCell(panel: NotebookPanel) {
  for (const { model } of panel.content.widgets) {
    if (model.type === 'code' && leanCode(model.sharedModel.getSource()).trim()) return model.id;
  }
}

export function registerLean(registry: IEditorLanguageRegistry) {
  if (registry.findByName('lean')) return;
  registry.addLanguage({
    name: 'lean', displayName: 'Lean 4', mime: 'text/x-lean',
    extensions: ['lean'],
    // Use the same Lean step for Enter, Tab and Backspace, even in a
    // notebook configured with JupyterLab's default four-space indentation.
    support: new LanguageSupport(language, [
      Prec.high(indentUnit.of('  ')), leanIndent, EditorView.editorAttributes.of({ class: 'lean-language' })
    ])
  });
}
