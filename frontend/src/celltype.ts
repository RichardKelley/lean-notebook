import type { IToolbarWidgetRegistry } from '@jupyterlab/apputils';
import { CodeCell, type Cell } from '@jupyterlab/cells';
import { CellTypeSwitcher, NotebookActions, type NotebookPanel } from '@jupyterlab/notebook';
import type { ITranslator } from '@jupyterlab/translation';
import { Children, cloneElement, createElement, isValidElement, type ChangeEvent } from 'react';

export function isProof(cell: Cell | null): cell is CodeCell {
  return cell instanceof CodeCell && cell.model.getMetadata('leanProof') === true;
}

/** Present proofs as a choice in JupyterLab's switcher, keeping nbformat's code type. */
class LeanCellTypeSwitcher extends CellTypeSwitcher {
  constructor(private panel: NotebookPanel, translator: ITranslator) {
    super(panel.content, translator);
    panel.sessionContext.kernelChanged.connect(this.update, this);
  }

  override render() {
    const select = super.render();
    if (this.panel.sessionContext.session?.kernel?.name !== 'lean_proof') return select;

    const cells = this.panel.content.selectedCells;
    let value = select.props.value;
    if (cells.some(isProof)) {
      value = cells.every(isProof) ? 'proof' : '-';
    }

    // Keep the standard translated choices, accessibility attributes and keyboard handling.
    const options = Children.map(select.props.children, child => {
      if (isValidElement<{ value: string }>(child) && child.props.value === 'code') {
        return [child, createElement('option', { key: 'proof', value: 'proof' }, 'Proof cell')];
      }
      return child;
    });
    return cloneElement(select, { value, onChange: this.changeType }, options);
  }

  private changeType = (event: ChangeEvent<HTMLSelectElement>) => {
    const value = event.target.value;
    if (value !== 'code' && value !== 'proof' && value !== 'markdown' && value !== 'raw') return;

    const notebook = this.panel.content;
    const type = value === 'proof' ? 'code' : value;
    // JupyterLab clears the selection and replaces widgets on conversion.
    // Keep their positions so mixed selections work across all three storage types.
    const selected = notebook.widgets.flatMap((cell, index) =>
      notebook.isSelectedOrActive(cell) ? [index] : []);
    NotebookActions.changeCellType(notebook, type);
    for (const index of selected) {
      const cell = notebook.widgets[index];
      if (cell.model.type !== type || cell.readOnly ||
          (cell instanceof CodeCell && cell.outputArea.pendingInput)) continue;
      if (value === 'proof') {
        cell.model.setMetadata('leanProof', true);
      } else if (cell.model.getMetadata('leanProof') !== undefined) {
        cell.model.deleteMetadata('leanProof');
      }
    }
    this.update();
    notebook.activate();
  };
}

export function registerCellTypes(toolbars: IToolbarWidgetRegistry, translator: ITranslator) {
  const switchers = new WeakMap<NotebookPanel, CellTypeSwitcher>();
  toolbars.addFactory<NotebookPanel>('Notebook', 'cellType', panel => {
    const switcher = new LeanCellTypeSwitcher(panel, translator);
    switchers.set(panel, switcher);
    return switcher;
  });
  return switchers;
}
