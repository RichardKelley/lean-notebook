import type { NotebookPanel } from '@jupyterlab/notebook';
import type { Kernel } from '@jupyterlab/services';
import { Widget } from '@lumino/widgets';

/** Follow the request actually running on the kernel, not the newest one
 * in the queue. Keep temporary progress out of saved notebook output. */
export class CheckProgress {
  private requests = new Map<string, string>();
  private active?: string;
  private timer?: number;
  private widget?: Widget;

  constructor(private panel: NotebookPanel) {
    panel.disposed.connect(() => this.reset());
  }

  observe(kernel: Kernel.IKernelConnection) {
    kernel.anyMessage.connect((_, { direction, msg }) => {
      if (kernel !== this.panel.sessionContext.session?.kernel) return;
      if (direction === 'send') {
        const preview = msg.header.msg_type === 'inspect_request' && 'lean_cell_id' in msg.content;
        if (msg.header.msg_type !== 'execute_request' && !preview) return;
        const rebuild = msg.metadata.leanRebuild;
        const code = rebuild && typeof rebuild === 'object' && 'source' in rebuild
          ? rebuild.source : 'code' in msg.content ? msg.content.code : '';
        const label = typeof code === 'string' && /^\s*(?:public\s+)?import\s/m.test(code)
          ? 'Loading Lean imports' : preview ? 'Checking live proof' : 'Checking Lean cell';
        this.requests.set(msg.header.msg_id, label);
        return;
      }
      if (!('msg_id' in msg.parent_header)) return;
      const id = msg.parent_header.msg_id;
      const label = this.requests.get(id);
      if (!label) return;
      if (msg.header.msg_type === 'status' && 'execution_state' in msg.content) {
        if (msg.content.execution_state === 'busy') {
          this.stop();
          this.active = id;
          this.timer = window.setTimeout(() => this.show(kernel, label), 1000);
          return;
        }
        if (msg.content.execution_state !== 'idle') return;
      } else if (!msg.header.msg_type.endsWith('_reply')) return;
      this.requests.delete(id);
      if (id === this.active) this.stop();
    }, this.panel);
  }

  private show(kernel: Kernel.IKernelConnection, label: string) {
    const widget = this.widget = new Widget();
    widget.addClass('lean-operation');
    widget.addClass('lean-check-progress');
    const progress = document.createElement('progress');
    progress.setAttribute('aria-label', label);
    const message = document.createElement('span');
    message.setAttribute('role', 'status');
    message.textContent = label + '…';
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel check';
    cancel.onclick = async () => {
      if (this.widget !== widget || kernel !== this.panel.sessionContext.session?.kernel) return;
      cancel.disabled = true;
      message.textContent = 'Cancelling Lean check…';
      try {
        await kernel.interrupt();
      } catch {
        message.textContent = 'Unable to interrupt Lean. Try again or restart the kernel.';
        cancel.disabled = false;
      }
    };
    widget.node.append(progress, message, cancel);
    this.panel.contentHeader.addWidget(widget);
  }

  private stop() {
    this.active = undefined;
    window.clearTimeout(this.timer);
    this.widget?.dispose();
    this.widget = undefined;
  }

  reset() {
    this.stop();
    this.requests.clear();
  }
}
