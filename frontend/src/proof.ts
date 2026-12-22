import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { CodeCell } from '@jupyterlab/cells';
import type { NotebookPanel } from '@jupyterlab/notebook';
import { PanelLayout, Widget } from '@lumino/widgets';

import { checkingPaused, rebuildLabel } from './checking.js';
import { afterCompletion } from './completion.js';
import { type LeanMessage, markDiagnostics } from './diagnostics.js';
import { element, Infoview, type Interactive, type LeanAction } from './infoview.js';
import { firstLeanCell } from './language.js';

interface Proof {
  goals: string[] | null;
  messages: LeanMessage[];
  blockedBy?: string[];
  needsRun?: boolean;
  interactive?: Interactive;
  actions?: LeanAction[];
}

// An unavailable declaration has no reference for Lean to resolve yet.
// Use only the ranges Lean specifically marked as unknown identifiers.
function unknownNames(code: string, messages: LeanMessage[]) {
  const unknown = messages.filter(m => m.code === 'lean.unknownIdentifier' && m.line === m.endLine);
  if (!unknown.length) return [];
  const lines = code.split('\n');
  return unknown.map(m => lines[m.line - 1]?.slice(m.column - 1, m.endColumn - 1)).filter(Boolean);
}

// A finished bullet can have no goals at the cursor while Lean still reports
// open sibling branches on the entire 'by' block. Prefer the focused goals.
function liveProof({ goals, messages, blockedBy }: Proof) {
  const diagnostics: LeanMessage[] = [];
  const remaining: string[] = [];
  // Replace a cascade of unknown-name errors only when every error is
  // accounted for. A typo alongside a withdrawn helper still needs attention.
  const errors = messages.filter(m => m.severity === 1 && !m.unsolvedGoals);
  const rerun = errors.every(m => m.rerun) ? [...new Set(errors.map(m => m.rerun))] : [];
  for (const m of messages) {
    // Already-running kernels may only provide the plain diagnostic text.
    if (m.unsolvedGoals ?? (m.severity === 1 && m.message.startsWith('unsolved goals\n'))) {
      if (!goals?.length) {
        remaining.push(...m.message.replace(/^unsolved goals\n/, '').split('\n\n'));
      }
    } else if ((!blockedBy?.length && !rerun.length) || m.severity !== 1) {
      diagnostics.push(m);
    }
  }
  return { goals: remaining.length ? remaining : goals, remaining: remaining.length > 0, diagnostics, rerun };
}

// Keep Jupyter's native outputs for copy, collapse, save and export.
export function syncProofOutput(cell: CodeCell) {
  const { outputs } = cell.model;
  const output = outputs.length === 1 ? outputs.get(0) : undefined;
  const state = output?.type === 'display_data' ? output.metadata.leanProofState : undefined;
  const proof = cell.hasClass('lean-marked');
  const text = proof && output?.type === 'stream' ? output.data['application/vnd.jupyter.stdout'] : undefined;
  cell.toggleClass('lean-no-goals', proof && (text === 'No goals\n' || text === 'No goals'));
  cell.toggleClass('lean-pending', state === 'blocked' || (proof && state === 'open'));
}

// A native title may never appear. Keep the explanation attached to the
// badge, but show it above the notebook's clipped and scrolling cell areas.
function updateStaleLabel(label: HTMLElement, reason?: string, text = reason ? 'Stale' : 'Live') {
  if (label.getAttribute('aria-description') === (reason ?? null)) return false;
  label.textContent = text;
  if (!reason) {
    label.removeAttribute('aria-description');
    label.removeAttribute('tabindex');
    label.onmouseenter = label.onfocus = null;
    label.onmouseleave = label.onblur = label.onkeydown = null;
    return true;
  }
  label.setAttribute('aria-description', reason);
  label.tabIndex = 0;
  label.onmouseenter = label.onfocus = () => {
    if (label.firstElementChild) return;
    const tip = element('span', 'lean-stale-hint', reason);
    tip.setAttribute('role', 'tooltip');
    tip.popover = 'manual';
    label.append(tip);
    tip.showPopover?.();
    const anchor = label.getBoundingClientRect();
    const gap = 6;
    const left = anchor.left + tip.offsetWidth + gap <= window.innerWidth
      ? anchor.left : anchor.right - tip.offsetWidth;
    const above = anchor.top - tip.offsetHeight - gap;
    tip.style.left = Math.max(gap, left) + 'px';
    tip.style.top = (above >= gap ? above : anchor.bottom + gap) + 'px';
  };
  const hide = () => label.firstElementChild?.remove();
  label.onmouseleave = label.onblur = hide;
  label.onkeydown = event => {
    if (event.key === 'Escape') hide();
  };
  return true;
}

export function syncOutputLabel(cell: CodeCell, reason?: string, saved = false) {
  if (!reason && !saved && !cell.hasClass('lean-stale-output') && !cell.hasClass('lean-saved-output')) return;
  const wrapper = cell.node.querySelector('.jp-Cell-outputWrapper');
  if (!wrapper) return;
  saved = saved && !reason;
  cell.toggleClass('lean-stale-output', !!reason);
  cell.toggleClass('lean-saved-output', saved);
  let label = wrapper.querySelector<HTMLElement>('.lean-stale-label, .lean-saved-label');
  if (!reason && !saved) {
    label?.remove();
    return;
  }
  if (!label) {
    label = element('span', '');
    wrapper.append(label);
  }
  label.className = saved ? 'lean-saved-label' : 'lean-stale-label';
  updateStaleLabel(label, reason ??
    `Saved output. This cell hasn’t been checked in the current kernel. Right-click and choose “${rebuildLabel}” to restore declarations.`,
    saved ? 'Saved' : 'Stale');
}

// A notebook can restore focus on load and after running a cell. Neither is
// an invitation to elaborate Lean code. Wait for an editor interaction.
export function watchEditorEntry(
  panel: NotebookPanel, commands: JupyterFrontEnd['commands'], onEntry: () => void
) {
  const notebook = panel.content;
  const enter = (event?: Event) => {
    const cell = notebook.activeCell;
    if (notebook.mode !== 'edit' || !cell?.editor?.hasFocus()) return;
    if (event && (!event.isTrusted || !(event.target instanceof Node) ||
        !cell.editorWidget?.node.contains(event.target))) return;
    onEntry();
  };
  notebook.node.addEventListener('click', enter, true);
  // The editor can still have focus after clearing output.
  notebook.node.addEventListener('beforeinput', enter, true);
  commands.commandExecuted.connect((_, { id }) => {
    if (id === 'notebook:enter-edit-mode') enter();
  }, panel);
  panel.disposed.connect(() => {
    notebook.node.removeEventListener('click', enter, true);
    notebook.node.removeEventListener('beforeinput', enter, true);
  });
}

// Hold drafts locally only while an explicit run is actually executing.
// A busy inspection must still receive edits so the kernel can cancel it.
export class PreviewQueue {
  private waiting?: Set<() => void>;

  constructor(panel: NotebookPanel) {
    panel.sessionContext.iopubMessage.connect((_, msg) => {
      if (msg.header.msg_type !== 'status' || msg.parent_header.msg_type !== 'execute_request' ||
          !('execution_state' in msg.content)) return;
      if (msg.content.execution_state === 'busy') {
        this.waiting ??= new Set();
      } else if (msg.content.execution_state === 'idle' && this.waiting) {
        const ready = this.waiting;
        this.waiting = undefined;
        ready.forEach(check => check());
      }
    }, panel);
  }

  schedule(check: () => void) {
    if (this.waiting) this.waiting.add(check);
    else check();
  }

  cancel(check: () => void) {
    this.waiting?.delete(check);
  }

  reset() {
    this.waiting = undefined;
  }
}

/** Transient UI. Keep the notebook's saved output at its last explicit run. */
export class ProofView extends Widget {
  private readonly heading = element('strong', 'lean-title');
  private readonly status = element('span', 'lean-status', 'Live');
  private readonly runNotice = element('div', 'lean-run-notice');
  private diagnostics: LeanMessage[] = [];
  private readonly body = element('div', 'lean-body');
  private readonly info: Infoview;
  private readonly resize = new ResizeObserver(() => this.revealProof());
  private timer?: number;
  private diagnosticsAfter = 0;
  private revision = 0;
  private executing: boolean;
  private cursor: number;
  private previewCursor?: number;
  private contextReady?: () => boolean;
  private deferredStale?: string;
  private pending = false;
  private needsRun = false;

  constructor(
    private panel: NotebookPanel, private cell: CodeCell, private queue: PreviewQueue,
    mode: 'preview' | 'run' = 'run',
    private readonly checked?: (code: string, dependencies: unknown, missing: string[]) => void
  ) {
    super();
    this.executing = mode === 'run';
    this.hide();
    this.cursor = this.cursorOffset();
    this.addClass('lean-proof');
    this.heading.setAttribute('aria-live', 'polite');
    this.runNotice.setAttribute('role', 'status');
    const header = element('div', 'lean-header');
    header.append(this.heading, this.status);
    this.info = new Infoview(panel, cell);
    this.node.append(header, this.runNotice, this.body, this.info.inspector);
    const layout = cell.layout as PanelLayout;
    layout.insertWidget(layout.widgets.length - 1, this);
    cell.node.addEventListener('focusin', this.revealProof);
    cell.model.sharedModel.changed.connect(this.onChange, this);
    cell.model.selections.changed.connect(() => {
      // CodeMirror also publishes the same selection when focus returns.
      if (this.cursorOffset() !== this.cursor) this.refresh();
    }, this);
  }

  setStale(reason?: string, available = false) {
    // A rebuild can restore the declaration without closing this view.
    if (available) this.needsRun = false;
    // Keep the header and any existing rerun notice steady while Lean
    // rechecks this proof. Missing inputs still need an immediate warning.
    this.deferredStale = reason && this.contextReady?.() ? reason : undefined;
    if (this.deferredStale) {
      markDiagnostics(this.cell);
      return;
    }
    this.showRunNotice(this.needsRun && !reason);
    if (!updateStaleLabel(this.status, reason)) return;
    this.toggleClass('lean-stale', !!reason);
    if (reason) this.info.clear();
    markDiagnostics(this.cell, reason ? [] : this.diagnostics);
  }

  // The preview can be current even when the last run is stale. Announce
  // that change once, independently of cursor movement and the goal count.
  private showRunNotice(show: boolean) {
    if (show === this.hasClass('lean-needs-run')) return;
    this.toggleClass('lean-needs-run', show);
    this.runNotice.replaceChildren();
    if (show) {
      this.runNotice.append(
        element('strong', '', 'Cell is stale.'),
        ' A dependency of this cell changed. Press ', element('kbd', '', 'Ctrl+Enter'),
        ' to rerun this cell.'
      );
    }
  }

  preview() {
    if (!this.executing && (this.isHidden || this.hasClass('lean-stale'))) this.refresh();
  }

  contextChanged(ready: () => boolean) {
    if (this.isDisposed || this.isHidden || this.executing || checkingPaused(this.panel) ||
        !this.cell.hasClass('lean-live') || !ready()) return;
    this.node.setAttribute('aria-busy', 'true');
    this.refresh(ready);
  }

  executionFinished() {
    this.executing = false;
    if (this.pending) this.refresh();
  }

  dispose() {
    if (!this.isDisposed) {
      this.cancelCheck();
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
    if (this.isHidden || notebook.activeCell !== this.cell || !this.cell.editor?.hasFocus()) return;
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
      this.diagnostics = [];
      this.diagnosticsAfter = performance.now() + 750;
      this.refresh();
    }
  }

  private cancelCheck() {
    this.revision++;
    this.info.clear();
    this.body.querySelectorAll('.lean-action').forEach(node => node.remove());
    this.pending = false;
    this.queue.cancel(this.check);
    window.clearTimeout(this.timer);
  }

  private cursorOffset() {
    const editor = this.cell.editor;
    return editor ? editor.getOffsetAt(editor.getCursorPosition()) : 0;
  }

  private refresh(contextReady?: () => boolean) {
    this.cancelCheck();
    this.contextReady = contextReady;
    this.cursor = this.cursorOffset();
    if (this.executing) {
      this.pending = true;
      return;
    }
    if (checkingPaused(this.panel)) {
      this.manual('Live checking paused for this notebook.');
      return;
    }
    if (this.isHidden) {
      this.heading.textContent = 'Checking…';
      this.body.replaceChildren();
      this.cell.addClass('lean-live');
      this.show();
      this.resize.observe(this.cell.node);
    }
    this.timer = window.setTimeout(() => this.queue.schedule(this.check), 160);
  }

  private manual(message: string) {
    // Keep the last explicit output visible alongside the notice.
    this.needsRun = false;
    this.showRunNotice(false);
    this.cell.removeClass('lean-live');
    this.node.dataset.state = 'manual';
    this.heading.textContent = message;
    this.body.replaceChildren();
    this.show();
    this.resize.observe(this.cell.node);
  }

  // Send the debounced revision even if an older check hasn't returned.
  // Receiving the newer source lets the kernel abandon obsolete work.
  private check = async () => {
    const kernel = this.panel.sessionContext.session?.kernel;
    const ready = this.contextReady;
    const revision = this.revision;
    const current = () => revision === this.revision && kernel === this.panel.sessionContext.session?.kernel &&
      !checkingPaused(this.panel);
    try {
      if (this.isDisposed || !kernel || checkingPaused(this.panel) || (ready && !ready())) return;
      const code = this.cell.model.sharedModel.getSource();
      // A dependency update must preserve the displayed goal even at offset
      // zero, where an unfocused editor normally defaults to the end.
      const cursor = ready && this.previewCursor !== undefined ? this.previewCursor
        : this.cursor === 0 && !this.cell.editor?.hasFocus() ? code.length : this.cursor;
      const request = {
        code,
        cursor_pos: Array.from(code.slice(0, cursor)).length,
        detail_level: 0 as const,
        lean_cell_id: this.cell.model.id,
        lean_interactive: true,
        lean_first_cell: code.includes('import') ? firstLeanCell(this.panel) === this.cell.model.id : undefined
      };
      const { content } = await kernel.requestInspect(request);
      // A successful refresh consumes the pending dependency change. Test
      // readiness here, before checked() clears it, never on later clicks.
      if (!current() || (ready && !ready()) || (content.status === 'ok' && content.found === false)) return;
      const result = content.status === 'ok'
        ? content.data['application/vnd.lean.proof+json'] as unknown as Proof | {error: string} | {manual: string}
        : undefined;
      if (!result || 'error' in result) {
        throw new Error(result?.error || 'Run this cell with the Lean 4 kernel.');
      }
      if ('manual' in result) {
        this.manual(result.manual);
        return;
      }
      this.cell.addClass('lean-live');
      this.previewCursor = cursor;
      this.renderProof(result, code, () => current() && !this.hasClass('lean-stale') &&
        !this.cell.isDisposed && this.cell.model.sharedModel.getSource() === code);
      this.checked?.(code, content.status === 'ok' ? content.metadata?.leanDependencies : undefined,
        unknownNames(code, result.messages));
      this.deferredStale = undefined;
    } catch (error) {
      if (current() && (!ready || ready())) {
        this.needsRun = false;
        this.showRunNotice(false);
        markDiagnostics(this.cell);
        this.node.dataset.state = 'error';
        this.heading.textContent = 'Check failed';
        this.body.textContent = String(error);
      }
    } finally {
      if (revision === this.revision) {
        this.node.removeAttribute('aria-busy');
        this.contextReady = undefined;
        // An abandoned refresh hasn't replaced the old goals.
        if (this.deferredStale) this.setStale(this.deferredStale);
      }
    }
  };

  // Measure the pause from the edit so a slow Lean reply adds no extra delay.
  private afterTyping(apply: () => void) {
    const revision = this.revision;
    const show = () => afterCompletion(this.cell, () => {
      if (revision === this.revision) apply();
    });
    const delay = this.diagnosticsAfter - performance.now();
    if (delay > 0) this.timer = window.setTimeout(show, delay);
    else show();
  }

  private renderProof(proof: Proof, code: string, current: () => boolean) {
    const previousGoal = this.body.querySelector('.lean-goal')?.textContent;
    const previousScroll = this.body.scrollTop;
    this.body.replaceChildren();
    const { goals, remaining, diagnostics, rerun } = liveProof(proof);
    this.needsRun = !!proof.needsRun && !proof.messages.some(m => m.severity === 1);
    const hasError = diagnostics.some(m => m.severity === 1);
    const warning = diagnostics.some(m => m.severity === 2);
    const open = proof.blockedBy?.length || diagnostics.length < proof.messages.length || warning;
    this.node.dataset.state = open ? 'open' : 'ok';
    if (rerun.length) {
      this.heading.textContent = 'Rerun ' + rerun.map(name => '“' + name + '”').join(', ') + ' first';
    } else if (proof.blockedBy?.length) {
      this.heading.textContent = 'Blocked by unfinished proof';
      this.body.append(element('pre', 'lean-dependency', 'Needs ' + proof.blockedBy.join(', ')));
    } else {
      this.heading.textContent = goals?.length
        ? `${goals.length} goal${goals.length === 1 ? '' : 's'} ${remaining ? 'remaining' : 'at cursor'}`
        : hasError || warning ? 'Checking…' : goals ? 'No goals' : 'No tactic at cursor';
    }
    if (!remaining && proof.interactive && proof.interactive.goals.length === goals?.length) {
      this.info.render(this.body, proof.interactive, current);
    } else {
      for (const goal of goals ?? []) {
        const pre = element('pre', 'lean-goal');
        const target = goal.search(/^⊢/m);
        if (target >= 0) {
          pre.append(goal.slice(0, target), element('span', 'lean-target', goal.slice(target)));
        } else {
          pre.textContent = goal;
        }
        this.body.append(pre);
      }
    }
    const showMessages = () => {
      const actions = document.createDocumentFragment();
      const suggestions = new Set<string>();
      for (const action of proof.actions ?? []) {
        const row = this.info.action(action, code, current);
        if (!row) continue;
        actions.append(row);
        suggestions.add(action.insert);
      }
      // Suppress only a TryThis note fully represented by a visible edit.
      this.renderDiagnostics(diagnostics.filter(d => {
        const suggestion = d.severity === 3 && /^Try this:\s*(?:\[apply\]\s*)?(.+)$/s.exec(d.message);
        return !suggestion || !suggestions.has(suggestion[1]);
      }));
      this.body.append(actions);
    };
    // Show goals immediately. A partial tactic shouldn't turn the panel red
    // or add an underline while the user is still choosing a completion.
    if (hasError || warning) {
      this.afterTyping(() => {
        if (hasError) this.node.dataset.state = 'error';
        if (!goals?.length && !proof.blockedBy?.length && !rerun.length) {
          this.heading.textContent = hasError ? 'Lean error' : 'Check warnings';
        }
        showMessages();
      });
    } else {
      showMessages();
    }

    // Show the first conclusion beneath a long context, leaving as many
    // hypotheses as possible above it. Keep manual scrolling on refresh.
    if (this.body.querySelector('.lean-goal')?.textContent === previousGoal) {
      this.body.scrollTop = previousScroll;
    } else {
      const first = this.body.firstElementChild;
      const target = first?.querySelector<HTMLElement>('.lean-target');
      this.body.scrollTop = first && target
        ? Math.max(0, Math.min(target.offsetTop, first.clientHeight - this.body.clientHeight))
        : 0;
    }
  }

  private renderDiagnostics(diagnostics: LeanMessage[]) {
    this.diagnostics = diagnostics;
    if (!this.hasClass('lean-stale')) markDiagnostics(this.cell, diagnostics);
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
  }
}
