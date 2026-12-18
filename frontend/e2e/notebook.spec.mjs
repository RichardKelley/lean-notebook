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
  expect(lab.traffic.executions).toEqual(['def twice (n : Nat) : Nat := n + n', '#eval twice 21']);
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
