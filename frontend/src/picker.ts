import type { EditorView } from '@codemirror/view';
import { Clipboard, Dialog } from '@jupyterlab/apputils';
import type { AbbreviationProvider } from '@leanprover/unicode-input';
import { Widget } from '@lumino/widgets';

import { expandSymbol, insertSymbol, searchSymbols } from './unicode.js';

class SymbolList extends Widget {
  private list = document.createElement('select');

  constructor(provider: AbbreviationProvider) {
    super();
    this.addClass('lean-symbol-picker');
    const search = document.createElement('input');
    search.placeholder = 'Search by abbreviation or symbol';
    search.setAttribute('aria-label', search.placeholder);
    search.spellcheck = false;
    const list = this.list;
    list.size = 12;
    list.setAttribute('aria-label', 'Lean Unicode symbols');
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    this.node.append(search, list, status);
    const update = () => {
      const matches = searchSymbols(provider, search.value);
      list.replaceChildren(...matches.map(({ key, value }) => {
        const glyph = value.replace('$CURSOR', '│');
        return new Option(glyph + '    ' + provider.config.abbreviationCharacter + key, value);
      }));
      list.selectedIndex = matches.length ? 0 : -1;
      list.scrollTop = 0;
      status.textContent = matches.length
        ? matches.length + (matches.length === 1 ? ' abbreviation' : ' abbreviations')
        : 'No matching abbreviations';
    };
    search.oninput = update;
    search.onkeydown = event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const i = list.selectedIndex + (event.key === 'ArrowDown' ? 1 : -1);
        if (i >= 0 && i < list.length) list.selectedIndex = i;
      }
    };
    update();
  }

  getValue() {
    return this.list.value;
  }
}

export async function pickSymbol(
  provider: AbbreviationProvider, view: EditorView | undefined, copy: boolean
) {
  const body = new SymbolList(provider);
  const insert = Dialog.okButton({ label: 'Insert' });
  const clipboard = Dialog.okButton({ label: 'Copy' });
  const actions = !view ? [clipboard] : copy ? [insert, clipboard] : [clipboard, insert];
  const dialog = new Dialog({
    title: 'Lean Unicode Symbols',
    body, focusNodeSelector: 'input',
    buttons: [Dialog.cancelButton(), ...actions]
  });
  body.node.ondblclick = event => {
    if ((event.target as HTMLElement).closest('select')) dialog.resolve();
  };
  const { button, value } = await dialog.launch();
  if (!button.accept || !value) return;
  if (button === clipboard) {
    Clipboard.copyToSystem(expandSymbol(value).insert);
  } else if (view?.dom.isConnected && !view.state.readOnly) {
    insertSymbol(view, value);
    view.focus();
  }
}
