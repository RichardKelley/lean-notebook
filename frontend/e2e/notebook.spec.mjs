import { expect } from '@playwright/test';
import { test } from './lab.mjs';

const editor = cell => cell.locator('.cm-content');
const output = cell => cell.locator('.jp-OutputArea-output');
const prompt = cell => cell.locator('.jp-InputPrompt');
const preview = cell => cell.locator('.lean-proof');
const title = cell => preview(cell).locator('.lean-title');
const runNotice = cell => preview(cell).locator('.lean-run-notice');
const cellType = page => page.getByRole('combobox', { name: 'Cell type' });

async function expectStaleRun(cell) {
  await expect(runNotice(cell)).toBeVisible();
  await expect(runNotice(cell)).toHaveText(
    'Cell is stale. A dependency of this cell changed. Press Ctrl+Enter to rerun this cell.'
  );
  await expect(runNotice(cell).locator('strong')).toHaveText('Cell is stale.');
  await expect(title(cell)).toHaveText('No goals');
  await expect(cell.locator('.lean-status')).toHaveText('Live');
  await expect(preview(cell)).not.toHaveClass(/lean-stale/);
}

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

const symbols = page => page.locator('.jp-NotebookPanel-toolbar [title^="Insert Lean Unicode symbol"]');

test('Proof toolbar, shortcuts and saved metadata survive reopening', { tag: '@compat' }, async ({ page, lab }) => {
  await lab.open([['theorem savedProof : True := by'], ['#check savedProof']]);
  const proof = lab.cell(0);
  await expect(symbols(page)).toBeVisible();
  await expect(cellType(page).locator('option[value="proof"]')).toHaveText('Proof');
  await cellType(page).selectOption('proof');
  await expect(proof).toHaveClass(/lean-marked/);
  await editEnd(page, proof);
  await expect(preview(proof)).toContainText('⊢ True');
  await page.keyboard.press('ControlOrMeta+Alt+Backslash');
  await expect(page.locator('.lean-symbol-picker')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.lean-symbol-picker')).toHaveCount(0);
  await editEnd(page, proof);
  await page.keyboard.insertText(' trivial');
  await expect(title(proof)).toHaveText('No goals');
  await page.keyboard.press('Control+Enter');
  await expect(prompt(proof)).toContainText('[1]');
  await expect(editor(proof)).toBeFocused();
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(async () => (await lab.savedNotebook()).cells[0]).toMatchObject({
    cell_type: 'code', metadata: { leanProof: true }, execution_count: 1
  });

  await page.reload();
  await expect(proof).toHaveClass(/lean-marked/);
  await expect(cellType(page)).toHaveValue('proof');
  await expect(symbols(page)).toBeVisible();
  await editEnd(page, proof);
  await expect(title(proof)).toHaveText('No goals');
  await page.keyboard.press('Shift+Enter');
  await expect(prompt(proof)).toContainText('[2]');
  await expect(lab.cell(1)).toHaveClass(/jp-mod-active/);
  await expect(cellType(page)).toHaveValue('code');
});

test('a saved Proof executes as Code with the extension disabled', { tag: '@compat' }, async ({ page, lab }) => {
  const source = 'theorem savedProof : True := by trivial';
  await lab.open([[source, true], ['#check savedProof']], { kernelOnly: true });
  const proof = lab.cell(0);
  await expect(cellType(page)).toHaveValue('code');
  await expect(cellType(page).locator('option[value="proof"]')).toHaveCount(0);
  await expect(symbols(page)).toHaveCount(0);
  await editEnd(page, proof);
  await expectQuiet(page, lab.traffic, [0, 0]);
  await page.keyboard.press('Shift+Enter');
  await expect(prompt(proof)).toContainText('[1]');
  await expect(output(proof)).toHaveText('No goals');
  await expect(preview(proof)).toHaveCount(0);
  await page.keyboard.press('Control+Enter');
  await expect(output(lab.cell(1))).toContainText('savedProof : True');
  expect(lab.traffic.executions).toEqual([source, '#check savedProof']);
  expect(lab.traffic.previews).toEqual([]);
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(async () => (await lab.savedNotebook()).cells[0]).toMatchObject({
    cell_type: 'code', metadata: { leanProof: true }, execution_count: 1
  });
});

test('a nested notebook imports a local Lake module for preview and execution', async ({ page, lab }) => {
  await lab.open([
    ['import Tutorial'], ['theorem fromLibrary : demoValue = 37 := by', true], ['#check fromLibrary']
  ], { lake: true });
  await editEnd(page, lab.cell(0));
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('.lean-check-progress')).toContainText('Loading Lean imports');
  await expect(prompt(lab.cell(0))).toContainText('[1]');
  await expect(page.locator('.lean-check-progress')).toHaveCount(0);
  await editEnd(page, lab.cell(1));
  await expect(preview(lab.cell(1))).toContainText('⊢ demoValue = 37');
  await page.keyboard.insertText(' rfl');
  await expect(title(lab.cell(1))).toHaveText('No goals');
  await page.keyboard.press('Shift+Enter');
  await expect(output(lab.cell(1))).toHaveText('No goals');
  await page.keyboard.press('Control+Enter');
  await expect(output(lab.cell(2))).toContainText('fromLibrary : demoValue = 37');
});

test('cancel a slow check or live preview and keep earlier declarations', async ({ page, lab }) => {
  await lab.open([
    ['def seed := 42'], ['#eval IO.sleep 10000'],
    ['example : True := by\n  sleep 10000\n  trivial', true], ['#eval seed']
  ]);
  const progress = page.locator('.lean-check-progress');
  const cancel = progress.getByRole('button', { name: 'Cancel check' });
  await editEnd(page, lab.cell(0));
  await page.keyboard.press('Control+Enter');
  await expect(prompt(lab.cell(0))).toContainText('[1]');
  await editEnd(page, lab.cell(1));
  await page.keyboard.press('Control+Enter');
  await expect(progress).toContainText('Checking Lean cell');
  await cancel.click();
  await expect(output(lab.cell(1))).toContainText('Lean check cancelled');
  await expect(progress).toHaveCount(0);
  await editEnd(page, lab.cell(2));
  await expect(progress).toContainText('Checking live proof');
  await cancel.click();
  await expect(preview(lab.cell(2))).toContainText('Lean check cancelled');
  await expect(progress).toHaveCount(0);
  await editEnd(page, lab.cell(3));
  await page.keyboard.press('Control+Enter');
  await expect(output(lab.cell(3))).toHaveText('42');
  await expect(prompt(lab.cell(3))).toContainText('[3]');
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
  await expect(lab.cells.locator('.lean-stale-label')).toHaveCount(0);
  await page.keyboard.press('Control+Enter');
  await expect(prompt(lab.cell(0))).toContainText('[6]');
  await expect(lab.cell(2).locator('.lean-stale-label')).toBeVisible();
  await expect(lab.cells.locator('.lean-stale-label')).toHaveCount(1);
  expect(lab.traffic.executions).toHaveLength(6);
});

test('Shift+Enter uses the published swapAndFn until the trailing space is executed', async ({ page, lab }) => {
  const original = 'def swapAndFn (h : P ∧ Q) : Q ∧ P :=\n  And.intro h.right h.left';
  const middle = 'theorem swapTwice {P Q : Prop} (h : P ∧ Q) : swapAndFn (swapAndFn h) = h := by\n  rfl';
  const last = 'theorem swapTwice_prime (P Q : Prop) :\n' +
    '  (@swapAndFn P Q) ∘ (@swapAndFn Q P) = id := by\n    funext h\n    exact swapTwice h';
  const names = '#check swapTwice\n#check swapTwice_prime';
  await lab.open([[original], [middle, true], [last, true], [names], ['']]);
  const stale = i => lab.cell(i).locator('.lean-stale-label');
  const advance = async (i, count) => {
    await expect(lab.cell(i)).toHaveClass(/jp-mod-active/);
    await page.keyboard.press('Shift+Enter');
    await expect(prompt(lab.cell(i))).toContainText('[' + count + ']');
  };
  await editEnd(page, lab.cell(0));
  for (let i = 0; i < 4; i++) await advance(i, i + 1);
  await expect(output(lab.cell(3))).toContainText('swapTwice_prime');

  await editEnd(page, lab.cell(0));
  await page.keyboard.press('Space');
  await expect(stale(0)).toBeVisible();
  await expect(lab.cells.locator('.lean-stale-label')).toHaveCount(1);
  await stale(0).hover();
  await expect(page.getByRole('tooltip')).toContainText('This cell was edited.');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(stale(0)).toHaveCount(0);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await page.keyboard.press('Space');
  await expect(stale(0)).toBeVisible();
  await editEnd(page, lab.cell(1));
  for (const i of [1, 2]) {
    await advance(i, i + 4);
    await expect(output(lab.cell(i))).toHaveText('No goals');
    await expect(stale(i)).toHaveCount(0);
  }
  await advance(3, 7);
  await expect(output(lab.cell(3))).not.toContainText('Unknown identifier');
  await expect(lab.cells.locator('.lean-stale-label')).toHaveCount(1);
  await expect(stale(0)).toBeVisible();

  await editEnd(page, lab.cell(0));
  await advance(0, 8);
  expect(lab.traffic.executions.at(-1)).toBe(original + ' ');
  await expect(stale(0)).toHaveCount(0);
  for (const i of [1, 2, 3]) await expect(stale(i)).toBeVisible();
  // A correct preview is still unavailable to the next proof until a run.
  const proof = lab.cell(1);
  const dependent = lab.cell(2);
  await editEnd(page, proof);
  await expectStaleRun(proof);
  await expect(prompt(proof)).toContainText('[5]');
  await editEnd(page, dependent);
  await expect(title(dependent)).toHaveText('Rerun “swapTwice” first');
  await expect(runNotice(dependent)).toBeHidden();
  await expect(dependent.locator('.lean-lint')).toHaveCount(0);
  await expect(dependent.locator('.lean-diagnostic')).toHaveCount(0);
  expect(lab.traffic.executions).toHaveLength(8);
  await editEnd(page, proof);
  await advance(1, 9);
  await expect(stale(1)).toHaveCount(0);
  await expect(runNotice(proof)).toBeHidden();
  await expectStaleRun(dependent);
  await expect(prompt(dependent)).toContainText('[6]');
  await advance(2, 10);
  await expect(stale(2)).toHaveCount(0);
  await expect(runNotice(dependent)).toBeHidden();
  await expect(stale(3)).toBeVisible();
  await advance(3, 11);
  await expect(output(lab.cell(3))).toContainText('swapTwice_prime');
  await expect(lab.cells.locator('.lean-stale-label')).toHaveCount(0);
});

test('switching rfl and simp keeps the dependent No goals preview steady', async ({ page, lab }) => {
  const first = 'theorem zero_is_zero : 0 = 0 := by\n  ';
  await lab.open([
    [first + 'rfl', true],
    ['theorem n_is_n : ∀ (n : Nat), n = n := by\n  intro n\n  induction n\n  · apply zero_is_zero\n  · rfl', true]
  ]);
  const input = lab.cell(0);
  const proof = lab.cell(1);
  await lab.menu('Run', /^Run All Cells$/);
  await expect(output(proof)).toHaveText('No goals');
  await editEnd(page, proof);
  await expect(title(proof)).toHaveText('No goals');

  // A final-state assertion alone misses a stale header during the recheck.
  const changes = await preview(proof).evaluateHandle(node => {
    const heading = node.querySelector('.lean-title');
    const notice = node.querySelector('.lean-run-notice');
    const colors = new Set([getComputedStyle(heading).color]);
    let removed = false;
    const observer = new MutationObserver(records => {
      colors.add(getComputedStyle(heading).color);
      if (records.some(r => r.target === notice && r.removedNodes.length)) removed = true;
    });
    observer.observe(node, { attributes: true, childList: true, subtree: true });
    return () => {
      observer.disconnect();
      return { colors: [...colors], removed };
    };
  });
  const initial = await title(proof).evaluate(el => getComputedStyle(el).color);
  for (const tactic of ['simp', 'rfl']) {
    const checks = () => lab.traffic.previews.filter(id => id === 'exercise-1').length;
    const before = checks();
    await editEnd(page, input);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(first + tactic);
    await page.keyboard.press('Control+Enter');
    await expect(output(input)).toHaveText('No goals');
    await expect.poll(checks).toBe(before + 1);
    await expect(preview(proof)).not.toHaveAttribute('aria-busy', 'true');
    await expectStaleRun(proof);
  }
  expect(await changes.evaluate(finish => finish())).toEqual({ colors: [initial], removed: false });
});

test('rebuilding a withdrawn theorem clears the rerun hint without executing its users', async ({ page, lab }) => {
  await lab.open([
    ['def seed := 1'], ['theorem seed_one : seed = 1 := by rfl', true], ['#check seed_one']
  ]);
  const proof = lab.cell(1);
  const check = lab.cell(2);
  await lab.menu('Run', /^Run All Cells$/);
  await expect(output(check)).toContainText('seed_one : seed = 1');
  await editEnd(page, proof);
  await expect(title(proof)).toHaveText('No goals');
  await editEnd(page, lab.cell(0));
  await page.keyboard.press('Space');
  await page.keyboard.press('Control+Enter');
  await expectStaleRun(proof);
  await editEnd(page, check);
  await page.keyboard.press('Control+Enter');
  await expect(output(check)).toContainText('Rerun the cell that defines `seed_one` first');
  await rebuildThrough(page, proof);
  await expect(page.locator('.lean-rebuild')).toContainText('Lean context rebuilt through cell 2.');
  await expect(proof.locator('.lean-status')).toHaveText('Live');
  await expect(runNotice(proof)).toBeHidden();
  await expect(prompt(proof)).toContainText('[2]');
  await expect(prompt(check)).toContainText('[5]');
  await expect(check.locator('.lean-stale-label')).toBeVisible();
  await editEnd(page, check);
  await page.keyboard.press('Control+Enter');
  await expect(output(check)).toContainText('seed_one : seed = 1');
  await expect(check.locator('.lean-stale-label')).toHaveCount(0);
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
  const before = lab.traffic.previews.length;
  await change('-- revised value\ndef seed := 2');
  await expect(label).toHaveCount(0);
  await expect(status).toHaveText('Live');
  await expectQuiet(page, lab.traffic, [before, 4]);

  await change('def seed := missing');
  await run(input, 5);
  await expect(output(input)).toContainText('Unknown identifier');
  await run(query, 6);
  await expect(output(query)).toHaveText('2');
  await expect(label).toHaveCount(0);
  await expect(status).toHaveText('Live');
  await change('def seed := 2\n-- another declaration\ndef extra := 3');
  await run(input, 7);
  await expect(lab.cell(3).locator('.lean-stale-label')).toHaveCount(0);
  await expect(label).toBeVisible();
  await expect(status).toHaveText('Stale');
  await expect(runNotice(proof)).toBeHidden();
  const tooltip = page.getByRole('tooltip').and(page.locator('.lean-stale-hint'));
  for (const badge of [label, status]) {
    await badge.hover();
    await expect(tooltip).toBeInViewport({ ratio: 1, timeout: 2500 });
    await expect(tooltip).toContainText('Rerun the “doubled” cell.');
    await expect(tooltip).not.toContainText('seed');
    await expect(tooltip).toContainText(badge === label
      ? 'Run this cell with Ctrl+Enter to update the output.'
      : 'Live goals will refresh after the required cells run successfully.');
    await editor(input).hover();
    await expect(tooltip).toHaveCount(0);
  }
  await expectQuiet(page, lab.traffic, [before, 7]);
  await run(lab.cell(1), 8);
  await expect(status).toHaveText('Live');
  expect(lab.traffic.previews.slice(before)).toEqual(['exercise-4']);
  await expect(label).toBeVisible();
  await expect(output(query)).toHaveText('2');
  await run(query, 9);
  await expect(output(query)).toHaveText('4');
  await expect(label).toHaveCount(0);
  await expect(lab.cell(3).locator('.lean-stale-label')).toHaveCount(0);
  expect(lab.traffic.executions).toHaveLength(9);
});

test('running and rebuilding a definition refresh only its open Live proofs', async ({ page, lab }) => {
  await lab.open([
    ['def seed := 1'], ['example : seed = 1 := by rfl', true],
    ['example : True := by trivial', true], ['example : seed = 1 := by rfl', true],
    ['#eval seed']
  ]);
  const input = lab.cell(0);
  const proof = lab.cell(1);
  const unrelated = lab.cell(2);
  const inactive = lab.cell(3);
  const query = lab.cell(4);
  await lab.menu('Run', /^Run All Cells$/);
  await expect(output(query)).toHaveText('1');
  for (const cell of [proof, unrelated]) {
    await editEnd(page, cell);
    await expect(title(cell)).toHaveText('No goals');
  }
  const before = lab.traffic.previews.length;
  await editor(input).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('def seed := 2');
  await expect(proof.locator('.lean-status')).toHaveText('Live');
  await expect(lab.cells.locator('.lean-stale-label')).toHaveCount(0);
  await expectQuiet(page, lab.traffic, [before, 5]);
  await page.keyboard.press('Control+Enter');
  await expect(proof.locator('.lean-diagnostic')).toContainText('rfl');
  await expect(proof.locator('.lean-status')).toHaveText('Live');
  await expect(input).toHaveClass(/jp-mod-active/);
  await expect(title(unrelated)).toHaveText('No goals');
  await expect(preview(inactive)).toBeHidden();
  await expect(inactive.locator('.lean-stale-label')).toBeVisible();
  await expect(output(proof)).toHaveText('No goals');
  await expect(prompt(proof)).toContainText('[2]');
  await expect(output(query)).toHaveText('1');
  await expect(query.locator('.lean-stale-label')).toBeVisible();
  expect(lab.traffic.previews.slice(before)).toEqual(['exercise-1']);
  expect(lab.traffic.executions.slice(5)).toEqual(['def seed := 2']);

  await editor(input).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('def seed := 1');
  await rebuildThrough(page, input);
  await expect(page.locator('.lean-rebuild')).toContainText('Lean context rebuilt through cell 1.');
  await expect(title(proof)).toHaveText('No goals');
  await expect(proof.locator('.lean-status')).toHaveText('Live');
  await expect(title(unrelated)).toHaveText('No goals');
  await expect(prompt(input)).toContainText('[6]');
  await expectQuiet(page, lab.traffic, [before + 2, 7]);
  expect(lab.traffic.previews.slice(before)).toEqual(['exercise-1', 'exercise-1']);
  expect(lab.traffic.executions.slice(6)).toEqual(['']);
});

test('a proof opened before its helper runs recovers when the helper succeeds', async ({ page, lab }) => {
  await lab.open([['theorem helper : True := by trivial'], ['example : True := by exact helper', true]]);
  const proof = lab.cell(1);
  await editEnd(page, proof);
  await expect(proof.locator('.lean-diagnostic')).toContainText('Unknown identifier');
  await expect(proof.locator('.lean-status')).toHaveText('Stale');
  await proof.locator('.lean-status').hover();
  await expect(page.getByRole('tooltip')).toContainText('Rerun the “helper” cell.');
  const before = lab.traffic.previews.length;
  await editor(lab.cell(0)).click();
  await page.keyboard.press('Control+Enter');
  await expect(title(proof)).toHaveText('No goals');
  await expect(proof.locator('.lean-status')).toHaveText('Live');
  await expect(output(proof)).toHaveCount(0);
  await expectQuiet(page, lab.traffic, [before + 1, 1]);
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
  await expect(label).toHaveCount(0);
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

  // Run All skips blank editors, including the cell Shift+Enter can append.
  // Match editor content only, since even an empty cell has a prompt.
  const runnable = lab.cells.filter({ has: page.locator('.cm-content', { hasText: /\S/ }) });
  const count = await runnable.count();
  await lab.menu('Run', /^Run All Cells$/);
  await expect.poll(() => lab.traffic.executions.length).toBe(count);
  await expect(prompt(runnable.last())).toContainText('[' + count + ']');
  await expect(output(runnable.and(page.locator('.lean-marked')).last())).toHaveText('No goals');
  await expect(lab.cells.locator('.lean-saved-label')).toHaveCount(0);
  const before = lab.traffic.session;
  await lab.menu('Kernel', /^Restart Kernel…$/);
  await page.locator('.jp-Dialog button.jp-mod-accept').click();
  await expect.poll(() => lab.traffic.session).not.toBe(before);
  await expect(saved(proof)).toBeVisible();
  await expectQuiet(page, lab.traffic, [0, count]);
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
  expect(lab.traffic.executions.slice(count)).toEqual(['', '', '', '']);

  await editEnd(page, query);
  await page.keyboard.press('Control+Enter');
  await expect(prompt(query)).toContainText('[1]');
  await expect(saved(query)).toHaveCount(0);
  await expect(output(query)).toContainText('swapAnd (P Q : Prop)');
  const later = lab.cells.filter({ hasText: '#check twice_succ' });
  await editEnd(page, later);
  await page.keyboard.press('Control+Enter');
  await expect(output(later)).toContainText('Unknown identifier');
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

test('inspect hypotheses and terms across two live proofs without running them', async ({ page, lab }) => {
  const source = 'example (P Q : Prop) (h : P ∧ Q) : Q ∧ P := by\n  constructor';
  await lab.open([[source, true], ['example (n : Nat) : n + 0 = n := by', true]]);
  const first = lab.cell(0);
  const second = lab.cell(1);
  await editEnd(page, first);
  const goals = first.locator('.lean-goal');
  await expect(goals).toHaveCount(2);
  await expect(goals.locator('.lean-case')).toHaveText(['case left', 'case right']);
  await expect(goals.locator('.lean-target')).toHaveText(['⊢ Q', '⊢ P']);
  await editEnd(page, second);
  await expect(second.locator('.lean-target')).toHaveText('⊢ n + 0 = n');
  await second.locator('.lean-target .lean-term').filter({ hasText: /^0$/ }).click();
  await expect(second.locator('.lean-inspector pre')).toHaveText('0 : Nat');

  const info = first.locator('.lean-inspector pre');
  await goals.first().locator('.lean-hypothesis').filter({ hasText: /^h$/ }).click();
  await expect(info).toHaveText('h : P ∧ Q');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect(info).toHaveText('P ∧ Q : Prop');
  await page.keyboard.press('Escape');
  await expect(info).toHaveCount(0);
  await expect(second.locator('.lean-inspector pre')).toHaveText('0 : Nat');
  await editEnd(page, first);
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('End');
  await expect(goals).toHaveCount(1);
  await expect(goals.locator('.lean-target')).toHaveText('⊢ Q ∧ P');
  await expect(editor(first).locator('.cm-line')).toHaveText(source.split('\n'));
  expect(lab.traffic.executions).toEqual([]);
});

test('apply a Lean suggestion as one undoable edit and refresh the goals', { tag: '@compat' }, async ({ page, lab }) => {
  const source = 'example (n : Nat) : n + 0 = n := by\n  simp?';
  await lab.open([[source, true]]);
  const proof = lab.cell(0);
  await editEnd(page, proof);
  const tactic = editor(proof).locator('.cm-line').last();
  const action = proof.locator('.lean-action');
  await expect(action).toContainText('simp? → simp only [Nat.add_zero]');
  await expect(proof.locator('.lean-diagnostic')).toHaveCount(0);
  await expect(tactic).toHaveText('simp?');
  await action.getByRole('button', { name: 'Apply' }).click();
  await expect(tactic).toHaveText('simp only [Nat.add_zero]');
  await expect(editor(proof)).toBeFocused();
  await expect.poll(() => lab.traffic.previews.length).toBeGreaterThan(1);
  await expect(title(proof)).toHaveText('No goals');
  await expect(action).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(tactic).toHaveText('simp?');
  await expect(action).toHaveCount(1);
  expect(lab.traffic.executions).toEqual([]);
});

for (const dark of [false, true]) {
  const theme = dark ? 'JupyterLab Dark' : 'JupyterLab Light';
  test('Code and Proof highlighting stays readable in ' + theme, async ({ page, lab }) => {
    const source = '@[simp] theorem ex₂ (n : Nat) : n + 0 = n := by\n  /- nested /- by -/ -/\n  simp?';
    await lab.open([[source], [source, true]], { dark });
    await expect(page.locator('body')).toHaveAttribute('data-jp-theme-name', theme);
    const styles = cell => editor(cell).evaluate(node => {
      function luminance(rgb) {
        const [r, g, b] = rgb.match(/\d+/g).slice(0, 3).map(n => n / 255)
          .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      let parent = node;
      while (getComputedStyle(parent).backgroundColor === 'rgba(0, 0, 0, 0)') parent = parent.parentElement;
      const bg = luminance(getComputedStyle(parent).backgroundColor);
      return Object.fromEntries([...node.querySelectorAll('.cm-line span')].map(span => {
        const color = getComputedStyle(span).color;
        const fg = luminance(color);
        return [span.textContent, { color, ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) }];
      }));
    });
    await expect(editor(lab.cell(0)).locator('span').filter({ hasText: /^simp\?$/ })).toBeVisible();
    const colors = await styles(lab.cell(0));
    expect(await styles(lab.cell(1))).toEqual(colors);
    for (const token of ['simp', 'theorem', 'ex₂', '0', ':=', '/- nested /- by -/ -/', 'simp?']) {
      expect(colors[token]?.ratio, token).toBeGreaterThanOrEqual(4.5);
    }
    expect(colors['simp?'].color).not.toBe(colors.theorem.color);
    expect(colors['ex₂'].color).not.toBe(colors.theorem.color);
    for (const cell of [lab.cell(0), lab.cell(1)]) {
      await editEnd(page, cell);
      await page.keyboard.insertText('\n/- unfinished\n  exact?');
      const last = editor(cell).locator('.cm-line').last();
      await expect(last.locator('span').first()).toHaveCSS('color', colors['/- nested /- by -/ -/'].color);
      await page.keyboard.insertText(' -/\n  exact?');
      await expect(last.locator('span').last()).toHaveCSS('color', colors['simp?'].color);
    }
  });
}
