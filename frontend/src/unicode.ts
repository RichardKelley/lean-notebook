import { isolateHistory } from '@codemirror/commands';
import {
  ChangeSet, EditorSelection, EditorState, Prec, StateEffect, StateField,
  type Extension, Transaction
} from '@codemirror/state';
import { Decoration, EditorView, hoverTooltip, keymap } from '@codemirror/view';
import {
  AbbreviationProvider, Range, TrackedAbbreviation
} from '@leanprover/unicode-input';

export function matchesLanguage(allowed: readonly string[], mime: string, language?: string) {
  const name = language?.toLowerCase();
  return allowed.some(lang => lang === mime || lang === name ||
    ((lang === 'lean4' || lang === 'lean') && mime === 'text/x-lean') ||
    (lang === 'markdown' && mime === 'text/x-ipythongfm'));
}

export const finishInput = StateEffect.define<'convert' | 'cancel'>();
const setPending = StateEffect.define<readonly TrackedAbbreviation[]>();
const underline = Decoration.mark({ class: 'lean-abbreviation' });

export const pending = StateField.define<readonly TrackedAbbreviation[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setPending)) return effect.value;
    }
    // Unfiltered edits (including undo and remote updates) invalidate offsets.
    return tr.docChanged ? [] : value;
  },
  provide: field => [
    EditorView.decorations.compute([field], state =>
      Decoration.set(state.field(field).map(({ range }) =>
        underline.range(range.offset, range.offsetEnd + 1)), true)),
    EditorView.contentAttributes.compute([field], (state): Record<string, string> =>
      state.field(field).length ? { 'data-lean-abbreviation': 'active' } : {})
  ]
});

export function finish(view: EditorView, action: 'convert' | 'cancel' = 'convert') {
  if (!view.state.field(pending, false)?.length) return false;
  view.dispatch({ effects: finishInput.of(action), scrollIntoView: view.hasFocus });
  return true;
}

export function expandSymbol(symbol: string) {
  const insert = symbol.replace('$CURSOR', '');
  const marker = symbol.indexOf('$CURSOR');
  return { insert, cursor: marker < 0 ? insert.length : marker };
}

// Both editors use UTF-16 offsets. Keep Lean's incremental matching rules, but
// combine the keystroke and its replacements in one synchronous CM transaction.
// That way neither Yjs nor a live proof sees an intermediate edit.
function rewrite(tr: Transaction, provider: AbbreviationProvider) {
  const current = tr.startState.field(pending);
  const action = tr.effects.find(effect => effect.is(finishInput))?.value;
  const { abbreviationCharacter: leader, eagerReplacementEnabled } = provider.config;
  const typing = tr.isUserEvent('input.type') && !tr.isUserEvent('input.type.compose');
  // CodeMirror's Enter command uses the plain "input" annotation.
  const editing = typing || tr.annotation(Transaction.userEvent) === 'input' || tr.isUserEvent('delete');
  if (tr.startState.readOnly || action === 'cancel' ||
      (tr.docChanged && !editing)) {
    return current.length ? [tr, { effects: setPending.of([]) }] : tr;
  }
  if (!current.length && !typing) return tr;
  if (!tr.docChanged && !tr.selection && !action) return tr;

  // TrackedAbbreviation is mutable. Never mutate a previous EditorState.
  let tracked = current.map(a =>
    new TrackedAbbreviation(a.abbreviationRange, a.abbreviation, provider));
  const edits: { range: Range; insert: string }[] = [];
  tr.changes.iterChanges((from, to, _start, _end, text) => {
    edits.push({ range: new Range(from, to - from), insert: text.toString() });
  });
  // Process from right to left so that earlier edits shift later ranges.
  for (const { range, insert } of edits.reverse()) {
    let affected = false;
    tracked = tracked.filter(a => {
      const change = a.processChange(range, insert);
      affected ||= change.isAffected;
      return !change.shouldStopTracking;
    });
    if (typing && insert === leader && !affected) {
      tracked.push(new TrackedAbbreviation(new Range(range.offset + 1, 0), '', provider));
    }
  }
  if (!tracked.length) return tr;

  const keep: TrackedAbbreviation[] = [];
  const replacements: { from: number; to: number; insert: string; cursor: number }[] = [];
  for (const a of tracked) {
    const { range } = a;
    const inside = tr.newSelection.ranges.some(s => range.containsRange(new Range(s.from, 0)));
    if (inside && !action && !a.finished &&
        !(eagerReplacementEnabled && a.isAbbreviationUniqueAndComplete)) {
      keep.push(a);
      continue;
    }
    const symbol = a.matchingSymbol;
    if (typeof symbol === 'string' && symbol) {
      replacements.push({ from: range.offset, to: range.offsetEnd + 1, ...expandSymbol(symbol) });
    }
  }
  if (!replacements.length) {
    return [tr, {
      effects: setPending.of(keep),
      annotations: current.length ? [] : isolateHistory.of('before')
    }];
  }

  const changes = ChangeSet.of(replacements, tr.newDoc.length);
  const selection = EditorSelection.create(tr.newSelection.ranges.map(s => {
    const match = s.empty && replacements.find(r => r.from < s.head && s.head <= r.to);
    return match
      ? EditorSelection.cursor(changes.mapPos(match.from) + match.cursor)
      : s.map(changes);
  }), tr.newSelection.mainIndex);
  const remaining = keep.map(a => new TrackedAbbreviation(
    new Range(changes.mapPos(a.range.offset, 1) + 1, a.abbreviation.length),
    a.abbreviation, provider
  ));
  return [tr, {
    sequential: true, changes, selection, effects: setPending.of(remaining),
    annotations: isolateHistory.of(tr.docChanged ? 'after' : 'full')
  }];
}

export function insertSymbol(view: EditorView, symbol: string) {
  const { insert, cursor } = expandSymbol(symbol);
  view.dispatch({
    ...view.state.changeByRange(range => ({
      changes: { from: range.from, to: range.to, insert },
      range: EditorSelection.cursor(range.from + cursor)
    })),
    userEvent: 'input.complete',
    annotations: isolateHistory.of('full'),
    scrollIntoView: true
  });
}

export function searchSymbols(provider: AbbreviationProvider, query: string) {
  const leader = provider.config.abbreviationCharacter;
  const term = query.startsWith(leader) ? query.slice(leader.length) : query;
  const lower = term.toLowerCase();
  const matches = [];
  for (const [key, value] of Object.entries(provider.getSymbolsByAbbreviation())) {
    const { insert } = expandSymbol(value);
    let rank = 0;
    if (term && key !== term && insert !== term) {
      if (key.startsWith(term)) rank = 1;
      else if (key.toLowerCase().startsWith(lower)) rank = 2;
      else if (key.toLowerCase().includes(lower) || insert.includes(term)) rank = 3;
      else continue;
    }
    matches.push({ key, value, rank });
  }
  return matches.sort((a, b) => a.rank - b.rank || a.key.length - b.key.length);
}

export function symbolHint(provider: AbbreviationProvider, line: string, index: number) {
  const leader = provider.config.abbreviationCharacter;
  let best = '';
  let start = 0;
  for (const symbol of Object.values(provider.getSymbolsByAbbreviation())) {
    const opening = symbol.split('$CURSOR')[0];
    if (opening.length <= best.length) continue;
    // Only inspect characters under the pointer, even on very long lines.
    const earliest = Math.max(0, index - opening.length + 1);
    for (let from = index; from >= earliest; --from) {
      if (line.startsWith(opening, from)) {
        best = opening;
        start = from;
        break;
      }
    }
  }
  if (!best) return;
  const aliases = provider.collectAllAbbreviations(best).map(key => leader + key);
  for (const [key, close] of provider.findAutoClosingAbbreviations(best)) {
    aliases.push(leader + key + ' → ' + best + '│' + close);
  }
  return { start, end: start + best.length, aliases };
}

export function unicodeInput(provider: AbbreviationProvider): Extension {
  return [
    pending,
    EditorState.transactionFilter.of(tr => rewrite(tr, provider)),
    // CodeMirror's bracket insertion would turn the first [ of \[[]] into [].
    Prec.highest(EditorState.languageData.of(state =>
      state.field(pending).length ? [{ closeBrackets: { brackets: [] } }] : [])),
    Prec.highest(keymap.of([
      { key: 'Tab', run: view => finish(view) },
      { key: 'Escape', run: view => finish(view, 'cancel') }
    ])),
    EditorView.domEventHandlers({
      blur: (_, view) => { finish(view); }
    }),
    hoverTooltip((view, pos, side) => {
      const line = view.state.doc.lineAt(pos);
      const index = pos - line.from + (side < 0 ? -1 : 0);
      if (index < 0 || index >= line.length) return null;
      const hint = symbolHint(provider, line.text, index);
      if (!hint) return null;
      return {
        pos: line.from + hint.start,
        end: line.from + hint.end,
        above: true,
        create: () => {
          const dom = document.createElement('div');
          dom.className = 'lean-symbol-hint';
          dom.textContent = hint.aliases.join('   ');
          return { dom };
        }
      };
    })
  ];
}
