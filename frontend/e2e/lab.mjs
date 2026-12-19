import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize } from '@jupyterlab/services/lib/kernel/serialize.js';
import { expect, test as base } from '@playwright/test';

const repo = fileURLToPath(new URL('../../', import.meta.url));
// Release tests run the installed wheel in a separate, non-editable environment.
const prefix = process.env.LEAN_NOTEBOOK_TEST_PREFIX || join(repo, '.venv');

function decode(payload) {
  return typeof payload === 'string'
    ? deserialize(payload)
    : deserialize(Uint8Array.from(payload).buffer, 'v1.kernel.websocket.jupyter.org');
}

// Observe real requests, including checks that never cause a visible change.
function watchKernel(page) {
  const traffic = { previews: [], executions: [], session: null };
  page.on('websocket', socket => {
    if (!socket.url().includes('/channels')) return;
    socket.on('framesent', ({ payload }) => {
      const { header, content } = decode(payload);
      if (header.msg_type === 'execute_request') traffic.executions.push(content.code);
      if (header.msg_type === 'inspect_request' && content.lean_cell_id) {
        traffic.previews.push(content.lean_cell_id);
      }
    });
    socket.on('framereceived', ({ payload }) => {
      const { header } = decode(payload);
      if (header.msg_type === 'kernel_info_reply') traffic.session = header.session;
    });
  });
  return traffic;
}

export const test = base.extend({
  lab: async ({ page }, use, testInfo) => {
    const temp = await mkdtemp(join(tmpdir(), 'lean-jupyter-'));
    const root = join(temp, 'notebooks');
    const runtime = join(temp, 'runtime');
    await mkdir(root);
    await copyFile(join(repo, 'lean-toolchain'), join(root, 'lean-toolchain'));
    await copyFile(join(repo, 'Lean.ipynb'), join(root, 'Lean.ipynb'));

    const server = spawn(join(prefix, 'bin/python'), [
      '-m', 'jupyterlab', '--no-browser', '--ip=127.0.0.1', '--port=0',
      '--ServerApp.root_dir=' + root, '--LabApp.extension_manager=readonly'
    ], {
      cwd: root,
      env: {
        ...process.env,
        JUPYTER_TOKEN: randomBytes(32).toString('hex'),
        JUPYTER_PATH: join(prefix, 'share/jupyter'),
        JUPYTER_RUNTIME_DIR: runtime,
        JUPYTER_CONFIG_DIR: join(temp, 'config'),
        JUPYTER_DATA_DIR: join(temp, 'data'),
        JUPYTERLAB_SETTINGS_DIR: join(temp, 'settings'),
        JUPYTERLAB_WORKSPACES_DIR: join(temp, 'workspaces'),
        IPYTHONDIR: join(temp, 'ipython')
      }
    });
    let log = '';
    server.stdout.on('data', chunk => { log += chunk; });
    server.stderr.on('data', chunk => { log += chunk; });
    const stopped = once(server, 'close');
    try {
      let url;
      // Jupyter chooses the port. Its runtime record identifies this server alone.
      await expect(async () => {
        const info = JSON.parse(await readFile(join(runtime, 'jpserver-' + server.pid + '.json')));
        const status = await page.request.get(info.url + 'api/status', { params: { token: info.token } });
        expect(status.ok()).toBe(true);
        url = info.url;
      }).toPass({ timeout: 25_000 });

      const traffic = watchKernel(page);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const cells = page.locator('.jp-Notebook .jp-CodeCell');
      let path;
      await use({
        traffic,
        cells,
        cell: i => cells.nth(i),
        async savedNotebook() {
          return JSON.parse(await readFile(join(root, path)));
        },
        async open(exercises, { lake = false, kernelOnly = false, dark = false } = {}) {
          path = exercises ? 'Exercises.ipynb' : 'Lean.ipynb';
          if (dark) {
            const settings = join(temp, 'settings', '@jupyterlab', 'apputils-extension');
            await mkdir(settings, { recursive: true });
            await writeFile(join(settings, 'themes.jupyterlab-settings'), JSON.stringify({ theme: 'JupyterLab Dark' }));
          }
          if (kernelOnly) {
            // JupyterLab reads this server's private config when serving the page.
            const config = join(temp, 'config', 'labconfig');
            await mkdir(config, { recursive: true });
            await writeFile(join(config, 'page_config.json'), JSON.stringify({
              disabledExtensions: { 'lean-proof-cells': true }
            }));
          }
          if (lake) {
            await writeFile(join(root, 'lakefile.toml'), 'name = "workbook"\n[[lean_lib]]\nname = "Tutorial"\n');
            // Make the first import long enough to see the progress indicator.
            await writeFile(join(root, 'Tutorial.lean'), '#eval IO.sleep 2000\ndef demoValue : Nat := 37\n');
            await mkdir(join(root, 'Lessons/Algebra'), { recursive: true });
            path = 'Lessons/Algebra/' + path;
          }
          if (exercises) {
            const notebook = JSON.parse(await readFile(join(root, 'Lean.ipynb')));
            notebook.cells = exercises.map(([source, proof], i) => ({
              cell_type: 'code', id: 'exercise-' + i, source,
              metadata: proof ? { leanProof: true } : {}, execution_count: null, outputs: []
            }));
            await writeFile(join(root, path), JSON.stringify(notebook));
          }
          await page.goto(url + 'lab/tree/' + path);
          if (!kernelOnly && (!exercises || exercises.some(([, proof]) => proof))) {
            await expect(page.locator('.jp-Notebook .lean-marked').first()).toBeVisible();
          } else {
            await expect(cells.first()).toBeVisible();
          }
          await expect.poll(() => traffic.session).toBeTruthy();
        },
        async menu(name, command) {
          await page.locator('.lm-MenuBar-itemLabel').filter({ hasText: name }).click();
          await page.locator('.lm-Menu-itemLabel').filter({ hasText: command }).click();
        }
      });
      expect(errors).toEqual([]);
    } finally {
      server.kill('SIGTERM');
      const force = setTimeout(() => server.kill('SIGKILL'), 10_000);
      await stopped;
      clearTimeout(force);
      await rm(temp, { recursive: true, force: true });
      if (testInfo.status !== testInfo.expectedStatus) {
        await writeFile(testInfo.outputPath('jupyter.log'), log.replace(/token=[^\s&]+/g, 'token=[redacted]'));
      }
    }
  }
});
