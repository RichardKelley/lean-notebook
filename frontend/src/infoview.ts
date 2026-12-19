import { isolateHistory } from '@codemirror/commands';
import { Transaction } from '@codemirror/state';
import type { CodeCell } from '@jupyterlab/cells';
import type { CodeMirrorEditor } from '@jupyterlab/codemirror';
import type { NotebookPanel } from '@jupyterlab/notebook';

type Expression = string | Expression[] | { index: number; body: Expression };

export interface Interactive {
  token: string;
  goals: {
    case?: string;
    hypotheses: { names: string[]; type: Expression; value?: Expression }[];
    prefix: string;
    target: Expression;
  }[];
}

export interface LeanAction {
  title: string;
  from: number;
  to: number;
  insert: string;
}

export function element(tag: string, className: string, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

/** One inspection at a time in this proof. A new selection replaces the
 * result node, so late replies can't overwrite the current type. */
export class Infoview {
  readonly inspector = element('div', 'lean-inspector');
  private selected?: HTMLElement;

  constructor(private panel: NotebookPanel, private cell: CodeCell) {
    this.inspector.setAttribute('role', 'status');
  }

  clear() {
    this.selected?.classList.remove('lean-selected');
    this.selected = undefined;
    this.inspector.replaceChildren();
  }

  render(body: HTMLElement, data: Interactive, current: () => boolean) {
    const terms: HTMLElement[] = [];
    let tabStop = 0;
    const inspect = async (node: HTMLElement, index?: number, context?: HTMLElement) => {
      if (!current()) return;
      this.clear();
      this.selected = node;
      node.classList.add('lean-selected');
      const output = element('pre', '', 'Checking…');
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = '×';
      close.setAttribute('aria-label', 'Close inspection');
      close.onclick = () => { this.clear(); node.focus(); };
      close.onkeydown = event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          close.click();
        }
      };
      this.inspector.append(output, close);
      if (context) {
        output.textContent = node.textContent + ' : ' + context.textContent;
        return;
      }
      const request = {
        code: '', cursor_pos: 0, detail_level: 0 as const,
        lean_goal_info: { cell: this.cell.model.id, token: data.token, index }
      };
      const kernel = this.panel.sessionContext.session?.kernel;
      const reply = await kernel?.requestInspect(request).catch(() => null);
      if (!current() || !this.inspector.contains(output)) return;
      const info = reply?.content.status === 'ok'
        ? reply.content.metadata?.leanGoalInfo as { type?: string; exprExplicit?: string } : null;
      output.textContent = info?.type ? node.textContent + ' : ' + info.type
        : info?.exprExplicit ?? 'Type unavailable. Move the proof cursor to refresh.';
    };

    // A single tab stop per proof, even when a goal contains hundreds of
    // subexpressions. Arrow keys also reach wrappers with no text of their own.
    const term = (node: HTMLElement, index?: number, context?: HTMLElement) => {
      node.classList.add('lean-term');
      node.setAttribute('role', 'button');
      node.tabIndex = terms.length ? -1 : 0;
      const pos = terms.push(node) - 1;
      node.onfocus = () => {
        terms[tabStop].tabIndex = -1;
        tabStop = pos;
        node.tabIndex = 0;
      };
      node.onclick = event => {
        event.stopPropagation();
        if (window.getSelection()?.isCollapsed !== false) void inspect(node, index, context);
      };
      node.onkeydown = event => {
        switch (event.key) {
          case 'Enter': case ' ': void inspect(node, index, context); break;
          case 'ArrowLeft': terms[pos - 1]?.focus(); break;
          case 'ArrowRight': terms[pos + 1]?.focus(); break;
          case 'Escape': this.clear(); break;
          default: return;
        }
        event.stopPropagation();
        event.preventDefault();
      };
    };

    function expression(parent: HTMLElement, expr: Expression) {
      if (typeof expr === 'string') parent.append(expr);
      else if (Array.isArray(expr)) expr.forEach(child => expression(parent, child));
      else {
        const span = element('span', '');
        term(span, expr.index);
        expression(span, expr.body);
        parent.append(span);
      }
    }

    for (const goal of data.goals) {
      const pre = element('pre', 'lean-goal');
      if (goal.case) pre.append(element('span', 'lean-case', 'case ' + goal.case), '\n');
      for (const hyp of goal.hypotheses) {
        const context = element('span', 'lean-context');
        for (const name of hyp.names) {
          const label = element('span', 'lean-hypothesis', name);
          term(label, undefined, context);
          pre.append(label, ' ');
        }
        expression(context, hyp.type);
        if (hyp.value !== undefined) {
          context.append(' := ');
          expression(context, hyp.value);
        }
        pre.append(': ', context, '\n');
      }
      const target = element('span', 'lean-target', goal.prefix);
      expression(target, goal.target);
      pre.append(target);
      body.append(pre);
    }
  }

  action(action: LeanAction, code: string, current: () => boolean) {
    const { from, to, insert, title } = action;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > to || to > code.length ||
        typeof title !== 'string' || typeof insert !== 'string' || code.slice(from, to) === insert) return;
    const row = element('div', 'lean-action');
    const preview = element('div', 'lean-change');
    if (!title.startsWith('Try this:')) preview.append(element('span', 'lean-location', title));
    const before = code.slice(from, to);
    const change = before && insert ? before + ' → ' + insert : before ? 'Delete ' + before : 'Insert ' + insert;
    preview.append(element('pre', '', change));
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.textContent = 'Apply';
    apply.onclick = () => {
      const view = (this.cell.editor as CodeMirrorEditor | null)?.editor;
      if (!current() || !row.isConnected || !view || this.cell.readOnly || view.state.readOnly ||
          view.state.doc.toString() !== code) return;
      view.dispatch({
        changes: { from, to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true,
        annotations: [isolateHistory.of('full'), Transaction.userEvent.of('input.lean')]
      });
      view.focus();
    };
    row.append(preview, apply);
    return row;
  }
}
