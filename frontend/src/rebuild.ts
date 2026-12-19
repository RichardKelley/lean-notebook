import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { ICommandPalette } from '@jupyterlab/apputils';
import { CodeCell } from '@jupyterlab/cells';
import type { INotebookTracker, NotebookPanel } from '@jupyterlab/notebook';
import { Widget } from '@lumino/widgets';

import { isProof } from './celltype.js';
import { rebuildLabel } from './checking.js';
import type { History } from './history.js';
import { firstLeanCell } from './language.js';

export function registerRebuild(app: JupyterFrontEnd, tracker: INotebookTracker, palette: ICommandPalette) {
  const controllers = new WeakMap<NotebookPanel, Rebuild>();
  const command = 'lean-proof-cells:rebuild-context';
  const current = () => {
    const panel = tracker.currentWidget;
    return panel?.sessionContext.session?.kernel?.name === 'lean_proof' &&
      panel.content.activeCell instanceof CodeCell ? controllers.get(panel) : undefined;
  };
  app.commands.addCommand(command, {
    label: rebuildLabel,
    isVisible: () => !!current(),
    isEnabled: () => current()?.running === false,
    execute: () => current()?.run()
  });
  palette.addItem({ command, category: 'Lean' });
  app.contextMenu.addItem({ command, selector: '.jp-Notebook .jp-CodeCell', rank: 14 });
  return controllers;
}

// The notebook header stays visible even when the first problem is off screen.
class RebuildStatus extends Widget {
  private message = document.createElement('span');
  private progress = document.createElement('progress');
  private button = document.createElement('button');
  stopped = false;
  running = true;

  constructor(private end: number) {
    super();
    this.addClass('lean-operation');
    this.addClass('lean-rebuild');
    this.message.setAttribute('role', 'status');
    this.progress.max = end;
    this.progress.setAttribute('aria-label', 'Rebuilding Lean context');
    this.button.textContent = 'Stop';
    this.button.onclick = () => {
      this.stopped = true;
      this.button.disabled = true;
      this.button.textContent = 'Stopping…';
    };
    this.node.append(this.progress, this.message, this.button);
  }

  checking(index: number) {
    this.progress.value = index;
    this.message.textContent = `Rebuilding Lean context · Cell ${index + 1} of ${this.end}`;
  }

  finish(text: string, needsAttention = false) {
    this.running = false;
    this.progress.remove();
    this.message.textContent = text;
    this.message.title = text;
    this.toggleClass('lean-rebuild-stopped', needsAttention);
    this.button.disabled = false;
    this.button.textContent = 'Dismiss';
    this.button.onclick = () => this.dispose();
    this.fit();
    if (!needsAttention) window.setTimeout(() => this.dispose(), 4500);
  }
}

/** One explicitly requested pass through the notebook, tied to its kernel. */
export class Rebuild {
  private status?: RebuildStatus;
  private generation = 0;

  constructor(
    private panel: NotebookPanel,
    private history: History,
    private sources: () => Map<string, string>,
    private refresh: () => void,
    private refreshLive: (affected: Set<string>) => void
  ) {}

  get running() {
    return !!this.status?.running;
  }

  stop() {
    if (this.status?.running) this.status.stopped = true;
  }

  reset() {
    this.generation++;
    this.status?.dispose();
    this.status = undefined;
  }

  async reconnect() {
    const generation = this.generation;
    const kernel = this.panel.sessionContext.session?.kernel;
    if (kernel?.name !== 'lean_proof') return;
    await this.panel.context.ready;
    if (this.panel.isDisposed || generation !== this.generation) return;
    const request = { code: '', cursor_pos: 0, detail_level: 0 as const, lean_context: [...this.sources().keys()] };
    if (!request.lean_context.length) return;
    // Only query the kernel's in-memory inventory. An older or disconnected
    // kernel leaves the conservative Saved labels in place.
    const reply = await kernel.requestInspect(request).catch(() => null);
    if (this.panel.isDisposed || generation !== this.generation || reply?.content.status !== 'ok') return;
    this.history.reconnect(reply.content.metadata?.leanContext, this.sources());
    this.refresh();
  }

  async run() {
    const { content: book, sessionContext, contentHeader } = this.panel;
    const kernel = sessionContext.session?.kernel;
    if (this.running || kernel?.name !== 'lean_proof' || !(book.activeCell instanceof CodeCell)) return;
    const end = book.activeCellIndex + 1;
    const first = firstLeanCell(this.panel);
    const sources = this.sources();
    const cells = book.widgets.slice(0, end).map((cell, index) => ({
      cell, index, id: cell.model.id, source: sources.get(cell.model.id), proof: isProof(cell)
    }));
    const changed = () => cells.some(({ cell, index, source, proof }) =>
      cell !== book.widgets[index] || proof !== isProof(cell) ||
      (source !== undefined && source !== cell.model.sharedModel.getSource()));

    this.status?.dispose();
    const status = this.status = new RebuildStatus(end);
    contentHeader.addWidget(status);
    // Check open proofs once against the final set of restored declarations,
    // including any successes before a stop or a failed cell.
    const affected = new Set<string>();
    const finish = (text: string, needsAttention = false) => {
      status.finish(text, needsAttention);
      this.refreshLive(affected);
    };
    let skipped = 0;
    for (const { cell, index, id, source, proof } of cells) {
      if (!source?.trim()) continue;
      status.checking(index);
      try {
        // No source in the ordinary code field, even with an older kernel.
        const reply = await kernel.requestExecute(
          { code: '', silent: true, store_history: false, allow_stdin: false },
          true, { leanRebuild: { id, source, proof, first: id === first } }
        ).done;
        if (status.isDisposed) return;
        if (reply.content.status !== 'ok') {
          throw new Error(reply.content.status === 'error' ? reply.content.evalue : 'The request was cancelled.');
        }
        const state = reply.metadata.leanRebuild;
        if (state === 'skipped') skipped++;
        else if (state === 'restored') {
          const dependents = this.history.rebuilt(id, source, sources, reply.metadata.leanDependencies,
            reply.metadata.leanInvalidated);
          for (const key of dependents) affected.add(key);
          this.refresh();
        } else {
          throw new Error('Restart with a Lean kernel that supports rebuilding context.');
        }
        if (status.stopped) return finish(`Rebuild stopped after cell ${index + 1}.`);
        if (changed()) return finish('Cells changed during the rebuild. Rebuild again to use the new source.', true);
      } catch (error) {
        if (status.isDisposed) return;
        const reason = error instanceof Error ? error.message : String(error);
        finish(`Stopped at cell ${index + 1}. ${reason.split('\n')[0]}`, true);
        if (book.widgets[index] === cell) {
          book.mode = 'command';
          book.activeCellIndex = index;
          void book.scrollToItem(index);
        }
        return;
      }
    }
    const note = skipped ? ` Skipped ${skipped} evaluation cell${skipped === 1 ? '' : 's'}.` : '';
    finish(`Lean context rebuilt through cell ${end}.` + note);
  }
}
