import { indentService, LanguageSupport, StreamLanguage } from '@codemirror/language';
import type { IEditorLanguageRegistry } from '@jupyterlab/codemirror';

export function registerLean(registry: IEditorLanguageRegistry) {
  if (registry.findByName('lean')) {
    return;
  }
  const language = StreamLanguage.define({
    name: 'lean',
    startState: () => ({ depth: 0 }),
    token(stream, state) {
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
      if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) return 'string';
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
  const indent = indentService.of((context, pos) => {
    if (context.simulatedBreak === pos) {
      const before = context.lineAt(pos, -1).text;
      const opensBlock = /\b(by|do|where)\s*(--.*)?$/.test(before);
      return context.lineIndent(pos, -1) + (opensBlock ? 2 : 0);
    }
    return undefined;
  });
  registry.addLanguage({
    name: 'lean', displayName: 'Lean 4', mime: 'text/x-lean',
    extensions: ['lean'], support: new LanguageSupport(language, indent)
  });
}
