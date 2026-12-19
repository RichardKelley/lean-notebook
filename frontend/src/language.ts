import {
  ensureSyntaxTree, type IndentContext, indentService, indentUnit, LanguageSupport, StreamLanguage
} from '@codemirror/language';
import { Prec } from '@codemirror/state';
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

function createLanguage() {
  return StreamLanguage.define({
    name: 'lean',
    startState: () => ({ depth: 0, stringEnd: '', raw: false }),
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
      if (stream.match(/^«[^»]*(?:»|$)/)) return 'variableName';
      if (stream.match(/^'(?:[^'\\]|\\.)'/u)) return 'string';
      if (stream.match(/^#\w+/)) return 'meta';
      if (stream.match(/^\d+/)) return 'number';
      if (stream.match(/^(theorem|example|lemma|def|abbrev|structure|class|instance|axiom|inductive|where|deriving|let|fun|have|show|if|then|else|match|with|import|open|section|namespace|end|variable|by|do|in|return|private|noncomputable|set_option)\b/)) return 'keyword';
      if (stream.match(/^(sorry|admit)\b/)) return 'invalid';
      if (stream.match(/^(intro|intros|apply|exact|rfl|rw|simp|simpa|cases|induction|constructor|assumption|trivial|decide|omega|aesop|ring|refine|obtain|use|unfold)\b/)) return 'atom';
      if (stream.match(/^[A-Z][\w']*/)) return 'typeName';
      if (stream.match(/^[\p{L}_][\p{L}\p{N}_']*/u)) return 'variableName';
      if (stream.match(/^(?:=>|:=|->|[∀∃→←↔∧∨=≠≤≥+*×])/)) return 'operator';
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
    support: new LanguageSupport(language, [Prec.high(indentUnit.of('  ')), leanIndent])
  });
}
