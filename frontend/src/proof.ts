import type { CodeCell } from '@jupyterlab/cells';
import type { NotebookPanel } from '@jupyterlab/notebook';
import { PanelLayout, Widget } from '@lumino/widgets';

interface Diagnostic {
  line: number;
  column: number;
  severity: number;
  message: string;
}

interface Proof {
  goals: string[] | null;
  messages: Diagnostic[];
  committed: boolean;
}

function element(tag: string, className: string, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

/** Transient UI. Keep the notebook's saved output at its last explicit run. */
export class ProofView extends Widget {
  private readonly heading = element('strong', 'lean-title');
  private readonly status = element('span', 'lean-status');
  private readonly body = element('div', 'lean-body');
  private readonly resize = new ResizeObserver(() => this.revealProof());
  private timer?: number;
  private revision = 0;
  private pending = false;
  private checking = false;

  constructor(private panel: NotebookPanel, private cell: CodeCell) {
    super();
    this.addClass('lean-proof');
    this.heading.setAttribute('aria-live', 'polite');
    const header = element('div', 'lean-header');
    header.append(this.heading, this.status);
    this.node.append(header, this.body);
    const layout = cell.layout as PanelLayout;
    layout.insertWidget(layout.widgets.length - 1, this);
    cell.addClass('lean-live');
    this.resize.observe(cell.node);
    cell.node.addEventListener('focusin', this.revealProof);
    cell.model.sharedModel.changed.connect(this.onChange, this);
    cell.model.selections.changed.connect(this.refresh, this);
    this.refresh();
  }

  dispose() {
    if (!this.isDisposed) {
      this.revision++;
      window.clearTimeout(this.timer);
      this.resize.disconnect();
      this.cell.node.removeEventListener('focusin', this.revealProof);
      this.cell.removeClass('lean-live');
      super.dispose();
    }
  }

  // Reveal the whole input and goal panel when the focused proof grows.
  // An asynchronous reply after Shift+Enter must never scroll us back.
  private revealProof = () => {
    const notebook = this.panel.content;
    if (notebook.activeCell !== this.cell || !this.cell.editor?.hasFocus()) return;
    const cell = this.cell.node.getBoundingClientRect();
    const viewport = notebook.outerNode.getBoundingClientRect();
    if (cell.top >= viewport.bottom || cell.bottom <= viewport.top || cell.height > viewport.height) {
      return;
    }
    if (cell.top < viewport.top || cell.bottom > viewport.bottom) {
      this.cell.node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  };

  private onChange(_: unknown, change: { sourceChange?: unknown }) {
    if (change.sourceChange) {
      this.refresh();
    }
  }

  refresh() {
    this.revision++;
    this.pending = false;
    window.clearTimeout(this.timer);
    this.status.textContent = 'Checking…';
    this.timer = window.setTimeout(() => {
      this.pending = true;
      void this.check();
    }, 160);
  }

  // At most one in-flight request and one pending edit per cell.
  private async check() {
    const kernel = this.panel.sessionContext.session?.kernel;
    if (this.checking || this.isDisposed || !kernel || !this.pending) {
      return;
    }
    this.checking = true;
    this.pending = false;
    const revision = this.revision;
    try {
      const code = this.cell.model.sharedModel.getSource();
      const editor = this.cell.editor;
      const pos = editor?.getCursorPosition();
      const index = editor && pos ? editor.getOffsetAt(pos) : 0;
      const cursor = index === 0 && !editor?.hasFocus() ? code.length : index;
      const request = {
        code,
        cursor_pos: Array.from(code.slice(0, cursor)).length,
        detail_level: 0 as const,
        lean_cell_id: this.cell.model.id
      };
      const { content } = await kernel.requestInspect(request);
      if (revision !== this.revision) {
        return;
      }
      const result = content.status === 'ok'
        ? content.data['application/vnd.lean.proof+json'] as unknown as Proof | {error: string}
        : undefined;
      if (!result || 'error' in result) {
        throw new Error(result?.error || 'Run this cell with the Lean 4 (proof cells) kernel.');
      }
      this.renderProof(result);
    } catch (error) {
      if (revision === this.revision) {
        this.node.dataset.state = 'error';
        this.heading.textContent = 'Check failed';
        this.status.textContent = '';
        this.body.textContent = String(error);
      }
    } finally {
      this.checking = false;
      if (this.pending) {
        void this.check();
      }
    }
  }

  private renderProof({ goals, messages, committed }: Proof) {
    const previousGoal = this.body.querySelector('.lean-goal')?.textContent;
    const previousScroll = this.body.scrollTop;
    this.body.replaceChildren();
    const failed = messages.some(m => m.severity === 1);
    const diagnostics = messages.filter(m =>
      !goals?.length || !m.message.startsWith('unsolved goals\n')
    );
    const hasError = diagnostics.some(m => m.severity === 1);
    const warning = diagnostics.some(m => m.severity === 2);
    this.node.dataset.state = hasError ? 'error' : failed || warning ? 'open' : 'ok';
    this.heading.textContent = goals?.length
      ? `${goals.length} goal${goals.length === 1 ? '' : 's'} at cursor`
      : hasError ? 'Lean error' : warning ? 'Check warnings' : goals ? 'No goals' : 'No tactic at cursor';
    this.status.textContent = committed && !this.cell.model.isDirty
      ? 'Live · Executed'
      : failed ? 'Live · Draft' : 'Live · Ctrl + Enter to apply · Shift + Enter to apply and advance';
    for (const goal of goals ?? []) {
      const pre = element('pre', 'lean-goal');
      const target = goal.search(/^⊢/m);
      if (target > 0) {
        pre.append(goal.slice(0, target), element('span', 'lean-target', goal.slice(target)));
      } else {
        pre.textContent = goal;
      }
      this.body.append(pre);
    }
    for (const d of diagnostics) {
      const label = ['', 'Error', 'Warning', 'Info', 'Hint'][d.severity];
      const message = element('div', 'lean-diagnostic');
      message.dataset.severity = String(d.severity);
      message.append(
        element('span', 'lean-location', `${label} · ${d.line}:${d.column}`),
        element('pre', '', d.message)
      );
      this.body.append(message);
    }

    // Show the first conclusion beneath a long context, leaving as many
    // hypotheses as possible above it. Keep manual scrolling on refresh.
    if (goals?.[0] === previousGoal) {
      this.body.scrollTop = previousScroll;
    } else {
      const first = this.body.firstElementChild;
      const target = first?.querySelector<HTMLElement>('.lean-target');
      this.body.scrollTop = first && target
        ? Math.max(0, Math.min(target.offsetTop, first.clientHeight - this.body.clientHeight))
        : 0;
    }
  }
}
