import { completionStatus } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { Compartment, StateEffect } from '@codemirror/state';
import { type EditorView, hoverTooltip, ViewPlugin } from '@codemirror/view';
import type { CodeCell } from '@jupyterlab/cells';
import type { IEditorLanguageRegistry } from '@jupyterlab/codemirror';
import type { NotebookPanel } from '@jupyterlab/notebook';

import { pending } from './unicode.js';

// Lean separates the type, documentation and source module with Markdown rules.
async function renderHover(
  markdown: string, panel: NotebookPanel, languages: IEditorLanguageRegistry
) {
  const dom = document.createElement('div');
  dom.className = 'lean-hover';
  const { markdownParser, sanitizer } = panel.content.rendermime;
  const blocks = markdown.trim().split('\n***\n');
  const signature = /^```lean\n([\s\S]+)\n```$/.exec(blocks[0]);
  if (signature) {
    blocks.shift();
    const pre = document.createElement('pre');
    pre.className = 'lean-hover-type';
    await languages.highlight(signature[1], languages.findByName('lean'), pre)
      .catch(() => { pre.textContent = signature[1]; });
    dom.append(pre);
  }
  const origin = /^\*(import .+)\*$/.exec(blocks.at(-1) ?? '');
  if (origin) blocks.pop();
  if (blocks.length) {
    const docs = document.createElement('div');
    docs.className = 'lean-hover-docs';
    const text = blocks.join('\n***\n');
    const html = await markdownParser?.render(text).catch(() => null);
    if (html) {
      // Docstrings can come from a notebook. Allow only inert formatting.
      docs.innerHTML = sanitizer.sanitize(html, {
        allowedTags: ['p', 'code', 'pre', 'strong', 'em', 'ul', 'ol', 'li', 'blockquote', 'br', 'hr'],
        allowedAttributes: {}
      });
    } else {
      docs.textContent = text;
    }
    dom.append(docs);
  }
  if (origin) {
    const footer = document.createElement('div');
    footer.className = 'lean-hover-import';
    footer.textContent = origin[1];
    dom.append(footer);
  }
  return dom;
}

function leanHover(panel: NotebookPanel, cell: CodeCell, languages: IEditorLanguageRegistry) {
  let revision = 0;
  let inFlight: Promise<unknown> | undefined;
  const tooltip = hoverTooltip(async (view, pos, side) => {
    const request = ++revision;
    const { state } = view;
    const kernel = panel.sessionContext.session?.kernel;
    if (kernel?.name !== 'lean_proof' || ['restarting', 'autorestarting', 'dead'].includes(kernel.status) ||
        completionStatus(state) || state.field(pending, false)?.length) return null;

    // Bind the popup to the actual token. Lean's ranges for tactics can span
    // a whole proof, and h and the projection in h.2 have different types.
    const token = syntaxTree(state).resolveInner(pos, side);
    if (!['variableName', 'variableName.definition', 'typeName', 'attributeName', 'atom', 'keyword', 'invalid'].includes(token.name) &&
        !(token.name === 'number' && token.from && state.sliceDoc(token.from - 1, token.from) === '.')) {
      return null;
    }
    const current = () => request === revision && !cell.isDisposed && !panel.isDisposed &&
      view.state.doc === state.doc && panel.sessionContext.session?.kernel === kernel;
    if (inFlight) {
      await inFlight;
      if (!current()) return null;
    }

    // Do not use lean_cell_id here. An older kernel would treat the hover
    // as a live proof request and elaborate an unexecuted draft.
    const content = {
      code: state.doc.toString(), cursor_pos: Array.from(state.sliceDoc(0, token.from)).length,
      detail_level: 0 as const, lean_hover_id: cell.model.id
    };
    const response = kernel.requestInspect(content).catch(() => null);
    inFlight = response;
    const reply = await response;
    inFlight = undefined;
    if (!current() || reply?.content.status !== 'ok' || !reply.content.found) return null;
    const text = reply.content.data['text/markdown'];
    if (typeof text !== 'string' || !text.trim()) return null;
    const dom = await renderHover(text, panel, languages);
    if (!current()) return null;
    return { pos: token.from, end: token.to, above: true, create: () => ({ dom }) };
  }, { hideOnChange: true, hoverTime: 400 });

  return [tooltip, ViewPlugin.define(view => {
    // CodeMirror tracks movement between tokens. Also invalidate a pending
    // reply on leaving the editor or replacing this extension on restart.
    const cancel = () => { revision++; };
    view.dom.addEventListener('mouseleave', cancel);
    return {
      destroy() {
        cancel();
        view.dom.removeEventListener('mouseleave', cancel);
      }
    };
  })];
}

const slot = new Compartment();

export function configureHover(
  view: EditorView, panel: NotebookPanel, cell: CodeCell, languages: IEditorLanguageRegistry
) {
  const installed = slot.get(view.state);
  const enabled = panel.sessionContext.session?.kernel?.name === 'lean_proof';
  if (!installed && !enabled) return;
  const extension = enabled ? leanHover(panel, cell, languages) : [];
  view.dispatch({
    effects: installed ? slot.reconfigure(extension) : StateEffect.appendConfig.of(slot.of(extension))
  });
}
