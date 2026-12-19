import { expect } from '@playwright/test';
import { test } from './lab.mjs';

const editor = cell => cell.locator('.cm-content');
const output = cell => cell.locator('.jp-OutputArea-output');
const prompt = cell => cell.locator('.jp-InputPrompt');
const preview = cell => cell.locator('.lean-proof');
const title = cell => preview(cell).locator('.lean-title');
const cellType = page => page.getByRole('combobox', { name: 'Cell type' });

async function editEnd(page, cell) {
  await editor(cell).click();
  await page.keyboard.press('ControlOrMeta+End');
  await expect(editor(cell)).toBeFocused();
}

// The only timed wait is a negative assertion across the 160 ms preview debounce.
async function expectQuiet(page, traffic, counts) {
  await page.waitForTimeout(500);
  expect([traffic.previews.length, traffic.executions.length]).toEqual(counts);
}

test('opening Lean.ipynb is idle and Code cells retain normal execution', async ({ page, lab }) => {
  await lab.open();
  const definition = lab.cell(0);
  const evaluation = lab.cell(1);
  await expect(editor(definition)).toContainText('def twice');
  const definitionSource = await editor(definition).textContent();
  expect(definitionSource.trimEnd()).toBe('def twice (n : Nat) : Nat := n + n');
  await expect(editor(evaluation)).toContainText('#eval twice 21');
  await expect(lab.cell(3)).toHaveClass(/lean-marked/);
  await expect(lab.cells.locator('.lean-proof')).toHaveCount(0);
  await expectQuiet(page, lab.traffic, [0, 0]);

  // Remove saved results so a stale 42 cannot satisfy this test.
  await lab.menu('Edit', /^Clear Outputs of All Cells$/);
  await expect(output(evaluation)).toHaveCount(0);
  await editor(definition).click();
  await page.keyboard.press('Shift+Enter');
  await expect(evaluation).toHaveClass(/jp-mod-active/);
  await expect(prompt(definition)).toContainText('[1]');
  await page.keyboard.press('Control+Enter');
  await expect(prompt(evaluation)).toContainText('[2]');
  await expect(output(evaluation)).toHaveText('42');
  await expect(evaluation).toHaveClass(/jp-mod-active/);
  await expect(cellType(page)).toHaveValue('code');
  expect(lab.traffic.executions).toEqual([definitionSource, '#eval twice 21']);
  expect(lab.traffic.previews).toHaveLength(0);
});

const unfinished = `theorem swapAnd (P Q : Prop) (h : P ∧ Q) : Q ∧ P := by
  constructor
  · exact h.2`;

test('a proof advances, stays editable and publishes only on execution', async ({ page, lab }) => {
  await lab.open([[unfinished, true], ['#check swapAnd']]);
  const proof = lab.cell(0);
  const check = lab.cell(1);
  const run = page.locator('.jp-NotebookPanel-toolbar [title^="Run this cell and advance"]');
  for (const method of ['Shift+Enter', 'toolbar']) {
    await editEnd(page, proof);
    await expect(title(proof)).toHaveText('1 goal remaining');
    await expect(preview(proof)).toContainText('⊢ P');
    if (method === 'toolbar') await run.click();
    else await page.keyboard.press(method);
    await expect(check).toHaveClass(/jp-mod-active/);
    await expect(prompt(proof)).toContainText(method === 'toolbar' ? '[2]' : '[1]');
    await expect(output(proof)).toBeVisible();
    await expect(output(proof)).toContainText('1 goal remaining');
    await expect(editor(proof)).not.toBeFocused();
  }

  await editEnd(page, proof);
  await expect(title(proof)).toHaveText('1 goal remaining');
  await page.keyboard.press('ArrowUp');
  await expect(title(proof)).toHaveText('2 goals at cursor');
  await expect(proof.locator('.lean-goal')).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('· exact h.2');
  await expect(proof.locator('.lean-diagnostic')).toContainText('Type mismatch');
  await expect(proof.locator('.lean-lint').first()).toBeVisible();
  await page.keyboard.press('Backspace');
  await page.keyboard.type('1');
  await expect(title(proof)).toHaveText('No goals');
  await expect(proof.locator('.lean-lint')).toHaveCount(0);
  await expect(editor(proof)).toBeFocused();
  expect(lab.traffic.executions).toEqual([unfinished, unfinished]);

  await editor(check).click();
  await page.keyboard.press('Control+Enter');
  await expect(output(check)).toContainText('Blocked by unfinished proof');
  await editEnd(page, proof);
  await page.keyboard.press('Control+Enter');
  await expect(prompt(proof)).toContainText('[4]');
  await expect(output(proof)).toHaveText('No goals');
  await expect(editor(proof)).toBeFocused();
  await editor(check).click();
  await page.keyboard.press('Control+Enter');
  await expect(prompt(check)).toContainText('[5]');
  await expect(output(check)).toContainText('swapAnd (P Q : Prop)');
  expect(lab.traffic.executions).toHaveLength(5);
});

test('clear output, Code mode and restart retire live checks', async ({ page, lab }) => {
  await lab.open([['theorem exercise : True := by', true]]);
  const proof = lab.cell(0);
  const activate = async () => {
    const before = lab.traffic.previews.length;
    await editEnd(page, proof);
    await expect(preview(proof)).toContainText('⊢ True');
    expect(lab.traffic.previews.length).toBeGreaterThan(before);
  };
  const stopsChecks = async action => {
    const before = lab.traffic.previews.length;
    await action();
    await expect(preview(proof)).toHaveCount(0);
    await expectQuiet(page, lab.traffic, [before, 1]);
  };

  await editEnd(page, proof);
  await page.keyboard.press('Control+Enter');
  await expect(output(proof)).toContainText('1 goal remaining');
  await activate();
  await stopsChecks(() => lab.menu('Edit', /^Clear Cell Output$/));
  await expect(output(proof)).toHaveCount(0);

  await activate();
  await stopsChecks(async () => {
    await cellType(page).selectOption('code');
    await expect(proof).not.toHaveClass(/lean-marked/);
    await editEnd(page, proof);
  });
  await stopsChecks(() => cellType(page).selectOption('proof'));
  await expect(proof).toHaveClass(/lean-marked/);

  await activate();
  await stopsChecks(async () => {
    const before = lab.traffic.session;
    await lab.menu('Kernel', /^Restart Kernel…$/);
    await page.locator('.jp-Dialog button.jp-mod-accept').click();
    await expect.poll(() => lab.traffic.session).not.toBe(before);
  });
  await activate();
});

test('Run All continues past an exercise and its dependency, then stops on a real error', async ({ lab }) => {
  await lab.open([
    [unfinished, true], ['#check swapAnd'], ['#eval 6 * 7'], ['#check genuineTypo'], ['#eval 8 * 8']
  ]);
  await lab.menu('Run', /^Run All Cells$/);
  await expect(output(lab.cell(3))).toContainText('Unknown identifier');
  await expect(output(lab.cell(0))).toContainText('1 goal remaining');
  await expect(output(lab.cell(1))).toContainText('Needs swapAnd');
  await expect(lab.cell(3).locator('.lean-lint')).toHaveCount(1);
  await expect(lab.cells.locator('.lean-lint')).toHaveCount(1);
  await expect(output(lab.cell(2))).toHaveText('42');
  await expect(prompt(lab.cell(4))).toHaveText(/\[\s*\]/);
  await expect(output(lab.cell(4))).toHaveCount(0);
});

test('reopened results distinguish independent proofs from transitive uses', async ({ page, lab }) => {
  await lab.open([
    ['def seed := 1'], ['def doubled := seed + seed'], ['#eval doubled'],
    ['theorem independent : True := by\n  trivial', true], ['#check independent']
  ]);
  await lab.menu('Run', /^Run All Cells$/);
  await expect(output(lab.cell(4))).toContainText('independent');
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('.lm-TabBar-tab.jp-mod-dirty')).toHaveCount(0);
  await page.reload();
  await expect(output(lab.cell(2))).toHaveText('2');
  await expect(output(lab.cell(3))).toHaveText('No goals');
  // Reloading the tab reattaches to the same kernel. No replay is needed.
  await expect(lab.cell(3).locator('.lean-saved-label')).toHaveCount(0);
  await expectQuiet(page, lab.traffic, [0, 5]);
  await editEnd(page, lab.cell(0));
  await page.keyboard.insertText(' -- edit');
  await expect(lab.cell(2).locator('.lean-stale-label')).toBeVisible();
  await expect(lab.cells.locator('.lean-stale-label')).toHaveCount(1);
  await page.keyboard.press('Control+Enter');
  await expect(prompt(lab.cell(0))).toContainText('[6]');
  await expect(lab.cells.locator('.lean-stale-label')).toHaveCount(1);
  expect(lab.traffic.executions).toHaveLength(6);
});

test('stale outputs and live goals follow dependencies across edits and reruns', async ({ page, lab }) => {
  const first = 'def seed := 1';
  await lab.open([
    [first], ['def doubled := seed + seed'], ['#eval doubled'], ['#eval 6 * 7'],
    ['example : doubled = doubled := by', true]
  ]);
  const input = lab.cell(0);
  const query = lab.cell(2);
  const proof = lab.cell(4);
  const label = query.locator('.lean-stale-label');
  const status = proof.locator('.lean-status');
  const change = async text => {
    await editor(input).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(text);
  };
  const run = async (cell, count) => {
    await editor(cell).click();
    await page.keyboard.press('Control+Enter');
    await expect(prompt(cell)).toContainText('[' + count + ']');
  };
  for (let i = 0; i < 4; i++) await run(lab.cell(i), i + 1);
  await expect(output(query)).toHaveText('2');
  await editEnd(page, proof);
  await expect(preview(proof)).toContainText('⊢ doubled = doubled');
  await change('-- revised value\ndef seed := 2');
  await expect(label).toBeVisible();
  await expect(status).toHaveText('Stale');
  await expect(lab.cell(3).locator('.lean-stale-label')).toHaveCount(0);
  const tooltip = page.getByRole('tooltip').and(page.locator('.lean-stale-hint'));
  for (const badge of [label, status]) {
    await badge.hover();
    await expect(tooltip).toBeInViewport({ ratio: 1, timeout: 2500 });
    await expect(tooltip).toContainText('Rerun the “seed” cell, then the “doubled” cell.');
    await expect(tooltip).toContainText(badge === label
      ? 'Run this cell with Ctrl+Enter to update the output.'
      : 'Click inside this proof to refresh the goals.');
    await editor(input).hover();
    await expect(tooltip).toHaveCount(0);
  }
  await status.hover();
  await expect(tooltip).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor(input)).toHaveText(first);
  await expect(label).toHaveCount(0);
  await expect(status).toHaveText('Live');
  await expect(tooltip).toHaveCount(0);
  expect(lab.traffic.executions).toHaveLength(4);

  await change('def seed := missing');
  await run(input, 5);
  await expect(output(input)).toContainText('Unknown identifier');
  await run(query, 6);
  await expect(output(query)).toHaveText('2');
  await expect(label).toBeVisible();
  await change('def seed := 2\n-- another declaration\ndef extra := 3');
  await run(input, 7);
  await expect(lab.cell(3).locator('.lean-stale-label')).toHaveCount(0);
  await label.hover();
  await expect(tooltip).toContainText('Rerun the “doubled” cell.');
  await expect(tooltip).not.toContainText('seed');
  await run(lab.cell(1), 8);
  await expect(status).toHaveText('Stale');
  await status.hover();
  await expect(tooltip).toContainText('Click inside this proof to refresh the goals.');
  await expect(tooltip).not.toContainText('doubled');
  await editEnd(page, proof);
  await expect(status).toHaveText('Live');
  await expect(label).toBeVisible();
  await run(query, 9);
  await expect(output(query)).toHaveText('4');
  await expect(label).toHaveCount(0);
  await expect(lab.cell(3).locator('.lean-stale-label')).toHaveCount(0);
  expect(lab.traffic.executions).toHaveLength(9);
});

test('stale markers follow notebook moves, insertions, deletion and undo', async ({ page, lab }) => {
  await lab.open([
    ['def original := 21'], ['#eval original * 2'], ['#eval 6 * 7'],
    ['example : original = 21 := by rfl', true]
  ]);
  await lab.menu('Run', /^Run All Cells$/);
  await expect(output(lab.cell(3))).toHaveText('No goals');
  const query = lab.cells.filter({ hasText: '#eval original' });
  const label = query.locator('.lean-stale-label');
  const select = async cell => {
    await editor(cell).click();
    await page.keyboard.press('Escape');
  };
  await select(query);
  await query.locator('[title^="Move this cell up"]').click();
  await expect(label).toBeVisible();
  await expect(lab.cell(2).locator('.lean-stale-label')).toHaveCount(0);
  await query.hover();
  await query.locator('[title^="Move this cell down"]').click();
  await expect(label).toHaveCount(0);

  await select(lab.cell(0));
  await page.keyboard.press('b');
  await expect(lab.cells).toHaveCount(5);
  await expect(label).toHaveCount(0);
  await editor(lab.cell(1)).click();
  await page.keyboard.insertText('open Nat');
  await expect(label).toBeVisible();
  await lab.menu('Edit', /^Delete Cell(s)?$/);
  await expect(lab.cells).toHaveCount(4);
  await expect(label).toHaveCount(0);

  await select(lab.cell(0));
  await lab.menu('Edit', /^Delete Cell(s)?$/);
  await expect(lab.cells).toHaveCount(3);
  await expect(label).toBeVisible();
  await expect(lab.cell(1).locator('.lean-stale-label')).toHaveCount(0);
  await expect(lab.cell(2).locator('.lean-stale-label')).toBeVisible();
  await lab.menu('Edit', /^Undo Cell Operation$/);
  await expect(lab.cells).toHaveCount(4);
  await expect(label).toHaveCount(0);
  await expect(lab.cell(3).locator('.lean-stale-label')).toHaveCount(0);
  expect(lab.traffic.executions).toHaveLength(4);
});

async function rebuildThrough(page, cell) {
  await prompt(cell).click({ button: 'right' });
  await page.locator('.lm-Menu-itemLabel').filter({ hasText: /^Rebuild Lean Context Through This Cell$/ }).click();
}

test('rebuild restores a saved theorem after restart without running evaluations or replacing output', async ({ page, lab }) => {
  await lab.open();
  const proof = lab.cell(3);
  const query = lab.cell(4);
  const saved = cell => cell.locator('.lean-saved-label');
  await expect(saved(proof)).toHaveText('Saved');
  await saved(proof).hover();
  await expect(page.getByRole('tooltip')).toContainText('Rebuild Lean Context Through This Cell');
  await expectQuiet(page, lab.traffic, [0, 0]);

  await lab.menu('Run', /^Run All Cells$/);
  await expect(output(lab.cell(7))).toHaveText('No goals');
  await expect(lab.cells.locator('.lean-saved-label')).toHaveCount(0);
  const before = lab.traffic.session;
  await lab.menu('Kernel', /^Restart Kernel…$/);
  await page.locator('.jp-Dialog button.jp-mod-accept').click();
  await expect.poll(() => lab.traffic.session).not.toBe(before);
  await expect(saved(proof)).toBeVisible();
  await expectQuiet(page, lab.traffic, [0, 8]);
  await rebuildThrough(page, proof);
  const status = page.locator('.lean-rebuild');
  await expect(status).toContainText('Lean context rebuilt through cell 6.');
  await expect(status).toContainText('Skipped 1 evaluation cell');
  await expect(saved(proof)).toHaveCount(0);
  await expect(output(proof)).toHaveText('No goals');
  await expect(prompt(proof)).toContainText('[4]');
  await expect(saved(query)).toBeVisible();
  await expect(saved(lab.cell(1))).toBeVisible();
  await expect(output(lab.cell(1))).toHaveText('42');
  expect(lab.traffic.executions.slice(8)).toEqual(['', '', '', '']);

  await editEnd(page, query);
  await page.keyboard.press('Control+Enter');
  await expect(prompt(query)).toContainText('[1]');
  await expect(saved(query)).toHaveCount(0);
  await expect(output(query)).toContainText('swapAnd (P Q : Prop)');
  await editEnd(page, lab.cell(6));
  await page.keyboard.press('Control+Enter');
  await expect(output(lab.cell(6))).toContainText('Unknown identifier');
});

test('rebuild reports progress and stops on the first incomplete proof', async ({ page, lab }) => {
  await lab.open([
    ['def seed := 7'], ['theorem incomplete : True := by\n  sleep 750', true],
    ['def later := 99'], ['#check seed'], ['#check later']
  ]);
  await rebuildThrough(page, lab.cell(2));
  const status = page.locator('.lean-rebuild');
  await expect(status.getByRole('progressbar')).toBeVisible();
  await expect(status).toContainText('Stopped at cell 2. 1 goal remaining');
  await expect(lab.cell(1)).toHaveClass(/jp-mod-active/);
  expect(lab.traffic.executions).toEqual(['', '']);
  for (const index of [3, 4]) {
    await editEnd(page, lab.cell(index));
    await page.keyboard.press('Control+Enter');
  }
  await expect(output(lab.cell(3))).toContainText('seed : Nat');
  await expect(output(lab.cell(4))).toContainText('Unknown identifier');
});

test('stopping or editing during a rebuild leaves the remaining cells alone', async ({ page, lab }) => {
  await lab.open([
    ['theorem first : True := by\n  sleep 1000\n  trivial', true],
    ['theorem second : True := by\n  sleep 1000\n  trivial', true],
    ['def later := 99']
  ]);
  await rebuildThrough(page, lab.cell(2));
  const status = page.locator('.lean-rebuild');
  await status.getByRole('button', { name: 'Stop' }).click();
  await expect(status).toContainText('Rebuild stopped after cell 1.');
  expect(lab.traffic.executions).toHaveLength(1);

  await rebuildThrough(page, lab.cell(2));
  await expect(status).toContainText('Cell 2 of 3');
  await editEnd(page, lab.cell(2));
  await page.keyboard.insertText('0');
  await expect(status).toContainText('Cells changed');
  expect(lab.traffic.executions).toHaveLength(3);
});

test('imports belong in the first Lean cell even when a later cell runs first', async ({ page, lab }) => {
  await lab.open([
    ['-- introductory note\n/- nested /- import Missing -/ -/'],
    ['import Std\nimport Lean'],
    ['import Init'],
    ['#check Std.HashMap'],
    ['example : True := by trivial', true]
  ]);
  const run = async index => {
    await editEnd(page, lab.cell(index));
    await page.keyboard.press('Control+Enter');
  };
  await run(2);
  await expect(output(lab.cell(2))).toContainText('first Lean cell');
  await run(1);
  await run(3);
  await expect(output(lab.cell(3))).toContainText('Std.HashMap');
  await expect(output(lab.cell(3))).not.toContainText('Unknown');
  await run(2);
  await expect(output(lab.cell(2))).toContainText('Rebuild Lean Context Through This Cell');
  await rebuildThrough(page, lab.cell(3));
  await expect(page.locator('.lean-rebuild')).toContainText('Stopped at cell 3.');
  await expect(page.locator('.lean-rebuild')).toContainText('first Lean cell');

  await editEnd(page, lab.cell(1));
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('import Init');
  await page.keyboard.press('Control+Enter');
  await expect(lab.cell(3).locator('.lean-stale-label')).toBeVisible();
  await run(3);
  await expect(output(lab.cell(3))).toContainText('Unknown identifier');
});
