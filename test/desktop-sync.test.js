import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

const cloudToken = 'c'.repeat(64);
const localToken = 'l'.repeat(64);

async function start(root, token, desktop = false, port = 0) {
  const executable = desktop ? process.env.BRAIN_DESKTOP_TEST_NODE || process.execPath : process.execPath;
  const child = spawn(executable, ['server.js'], {
    env: {
      ...process.env, PORT: String(port), BRAIN_DATA_DIR: root, BRAIN_BACKUP_DIR: `${root}-backups`,
      BRAIN_DESKTOP: desktop ? '1' : '0', BRAIN_PASSWORD: 'test-password', BRAIN_SESSION_SECRET: 's'.repeat(64),
      BRAIN_API_TOKEN: token
    },
    stdio: ['pipe', 'pipe', 'inherit']
  });
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Server Brain non avviato')), 5000);
    lines.once('line', line => { clearTimeout(timeout); resolve(Number(line.split(':').at(-1))); });
    child.once('exit', code => { clearTimeout(timeout); reject(new Error(`Server Brain terminato (${code})`)); });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    lines.close();
  };
  let actualPort;
  try { actualPort = await ready; }
  catch (error) { await stop(); throw error; }
  const origin = `http://127.0.0.1:${actualPort}`;
  return {
    origin,
    port: actualPort,
    stop,
    async call(path, { method = 'GET', json, headers = {}, bytes } = {}) {
      return fetch(origin + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: json ? JSON.stringify(json) : bytes
      });
    }
  };
}

async function json(response, expected = 200) {
  const data = await response.json();
  assert.equal(response.status, expected, JSON.stringify(data));
  return data;
}

test('desktop e cloud sincronizzano file reali, anche dopo conflitti e lavoro offline', async t => {
  const container = await mkdtemp(join(tmpdir(), 'brain-sync-'));
  const localRoot = join(container, 'local');
  const cloudRoot = join(container, 'cloud');
  let cloud, local;
  t.after(async () => {
    await Promise.all([cloud?.stop(), local?.stop()]);
    await rm(container, { recursive: true, force: true });
  });
  await mkdir(join(localRoot, 'Progetti'), { recursive: true });
  await mkdir(join(localRoot, '.obsidian'));
  await mkdir(cloudRoot);
  await writeFile(join(localRoot, '.obsidian', 'workspace.json'), '{}');
  await writeFile(join(localRoot, 'Progetti', 'Nota.md'), '# Bozza\n');
  await writeFile(join(cloudRoot, 'Dal web.md'), '# Dal web\n');
  const attachment = Buffer.from([0, 255, 1, 2, 3, 4]);
  await writeFile(join(cloudRoot, 'Allegato.bin'), attachment);

  cloud = await start(cloudRoot, cloudToken);
  local = await start(localRoot, localToken, true);
  const sync = async (status = 200) => json(await local.call('/api/desktop/sync', {
    method: 'POST', json: { origin: cloud.origin, token: cloudToken }
  }), status);
  const read = (root, path) => readFile(join(root, path), 'utf8');
  const put = (server, path, content, extra = {}) => server.call('/api/file', { method: 'PUT', json: { ...extra, path, content } });
  const remove = (server, path) => server.call('/api/items', { method: 'DELETE', json: { path } });

  assert.equal((await fetch(cloud.origin + '/api/sync')).status, 401);
  assert.equal((await local.call('/')).status, 404);
  assert.equal((await cloud.call('/api/sync/item?path=Dal%20web.md')).status, 428);
  assert.deepEqual((await sync()).issues, []);
  assert.equal(await read(cloudRoot, 'Progetti/Nota.md'), '# Bozza\n');
  assert.equal(await read(localRoot, 'Dal web.md'), '# Dal web\n');
  assert.deepEqual(await readFile(join(localRoot, 'Allegato.bin')), attachment);
  assert.equal((await readdir(cloudRoot)).includes('.obsidian'), false);
  const unchanged = await sync();
  assert.equal(unchanged.localChanges + unchanged.cloudChanges, 0);

  const before = await json(await local.call('/api/file?path=Progetti%2FNota.md'));
  await cloud.stop();
  await sync(503);
  await json(await put(local, 'Progetti/Nota.md', 'Caffè scritto offline 📝', before));
  assert.equal(await read(localRoot, 'Progetti/Nota.md'), 'Caffè scritto offline 📝');
  assert.equal((await put(local, 'Progetti/Nota.md', 'Bozza obsoleta', { contentHash: before.contentHash })).status, 409);
  await local.stop();
  local = await start(localRoot, localToken, true);
  cloud = await start(cloudRoot, cloudToken, false, cloud.port);
  await sync();
  assert.equal(await read(cloudRoot, 'Progetti/Nota.md'), 'Caffè scritto offline 📝');

  const url = '/api/sync/item?path=Progetti%2FNota.md&type=file';
  assert.equal((await cloud.call(url, {
    method: 'PUT', headers: { 'If-Match': `"${'f'.repeat(64)}"` }, bytes: 'Versione obsoleta'
  })).status, 409);
  await json(await put(cloud, 'Progetti/Nota.md', 'Versione dal web'));
  await writeFile(join(localRoot, 'Progetti', 'Nota.md'), 'Versione dal Finder');
  const conflict = await sync();
  assert.equal(conflict.conflicts.length, 1);
  assert.equal(await read(localRoot, 'Progetti/Nota.md'), 'Versione dal web');
  assert.equal(await read(localRoot, conflict.conflicts[0]), 'Versione dal Finder');
  assert.equal(await read(cloudRoot, conflict.conflicts[0]), 'Versione dal Finder');
  assert.equal((await sync()).conflicts.length, 0);

  await json(await remove(local, 'Allegato.bin'));
  await sync();
  assert.equal((await json(await cloud.call('/api/trash'))).items.some(item => item.path === 'Allegato.bin'), true);
  await json(await remove(cloud, 'Progetti'));
  await writeFile(join(localRoot, 'Progetti', 'Nota.md'), 'Modifica locale dopo cancellazione');
  await sync();
  assert.equal(await read(cloudRoot, 'Progetti/Nota.md'), 'Modifica locale dopo cancellazione');
  assert.equal((await json(await local.call('/api/trash'))).items.some(item => item.path === conflict.conflicts[0]), true);

  await rename(join(localRoot, 'Progetti', 'Nota.md'), join(localRoot, 'Progetti', 'Promemoria.md'));
  await sync();
  assert.equal(await read(cloudRoot, 'Progetti/Promemoria.md'), 'Modifica locale dopo cancellazione');
  assert.equal((await cloud.call('/api/file?path=Progetti%2FNota.md')).status, 404);

  await rm(join(localRoot, 'Dal web.md'));
  await symlink(join(localRoot, 'Progetti', 'Promemoria.md'), join(localRoot, 'Dal web.md'));
  const blocked = await sync();
  assert.equal(blocked.issues[0].path, 'Dal web.md');
  assert.equal(await read(cloudRoot, 'Dal web.md'), '# Dal web\n');
});
