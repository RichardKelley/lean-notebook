import type { JupyterFrontEnd } from '@jupyterlab/application';
import type { ICommandPalette } from '@jupyterlab/apputils';
import type { INotebookTracker, NotebookPanel } from '@jupyterlab/notebook';

export const pauseKey = 'leanLiveCheckingPaused';
export const rebuildLabel = 'Rebuild Lean Context Through This Cell';

export function checkingPaused(panel: NotebookPanel) {
  return panel.content.model?.getMetadata(pauseKey) === true;
}

export function registerChecking(app: JupyterFrontEnd, tracker: INotebookTracker, palette: ICommandPalette) {
  const command = 'lean-proof-cells:toggle-live-checking';
  const active = () => {
    const panel = tracker.currentWidget;
    return panel?.sessionContext.session?.kernel?.name === 'lean_proof' ? panel : null;
  };
  app.commands.addCommand(command, {
    label: () => {
      const panel = active();
      return panel && checkingPaused(panel)
        ? 'Resume Lean Live Checking in Notebook' : 'Pause Lean Live Checking in Notebook';
    },
    isVisible: () => !!active(),
    isEnabled: () => !!active(),
    execute: () => {
      const panel = active();
      if (!panel) return;
      const model = panel.content.model;
      if (checkingPaused(panel)) model?.deleteMetadata(pauseKey);
      else model?.setMetadata(pauseKey, true);
      app.commands.notifyCommandChanged(command);
    }
  });
  palette.addItem({ command, category: 'Lean' });
  app.contextMenu.addItem({ command, selector: '.jp-Notebook .jp-CodeCell', rank: 15 });
}
