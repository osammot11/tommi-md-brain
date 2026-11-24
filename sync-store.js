import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const syncVersion = 1;
export const maxSyncBytes = 25 * 1024 * 1024;
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const revision = item => item?.hash ?? (item?.type === 'folder' ? 'folder' : null);
export const sameRevision = (first, second) => revision(first) === revision(second);

export function syncError(status, message) {
  return Object.assign(new Error(message), { status });
}

export async function atomicWrite(full, data, create = false, mode = 0o600) {
  const temp = join(dirname(full), `.brain-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, data, { flag: 'wx', mode });
    if (create) await fs.link(temp, full);
    else await fs.rename(temp, full);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export function createSyncStore({ root, systemDir, assertSafe, cleanPath, snapshotVersion, trashItem, editable }) {
  const cache = new Map();
  const idPath = join(systemDir, 'sync-id');

  function checkPath(input) {
    const path = cleanPath(input);
    if (!path || path !== input) throw syncError(400, 'Percorso di sincronizzazione non valido');
    return path;
  }

  async function read(full, stat) {
    if (stat.size > maxSyncBytes) throw syncError(413, 'File oltre il limite di 25 MB');
    const handle = await fs.open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size > maxSyncBytes) throw syncError(409, 'Il file è cambiato durante la sincronizzazione');
      const buffer = Buffer.alloc(Number(before.size));
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!result.bytesRead) break;
        bytesRead += result.bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      const current = await fs.lstat(full, { bigint: true });
      if (bytesRead !== buffer.length || stamp(before) !== stamp(after) || stamp(after) !== stamp(current)) {
        throw syncError(409, 'Il file è cambiato durante la sincronizzazione');
      }
      return { item: { type: 'file', hash: digest(buffer), size: buffer.length }, bytes: buffer };
    } finally {
      await handle.close();
    }
  }

  function stamp(stat) {
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }

  async function inspect(full, useCache = false) {
    let stat;
    try { stat = await fs.lstat(full, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return { item: null }; throw error; }
    if (stat.isDirectory()) return { item: { type: 'folder' } };
    if (!stat.isFile()) throw syncError(409, 'Elemento non sincronizzabile');
    if (stat.size > maxSyncBytes) return { item: { type: 'oversized', size: Number(stat.size) } };
    const key = stamp(stat);
    const previous = useCache && cache.get(full);
    if (previous?.key === key) return { item: previous.item };
    const result = await read(full, stat);
    cache.set(full, { key, item: result.item });
    return result;
  }

  async function manifest() {
    let source;
    try {
      const handle = await fs.open(idPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 40) throw syncError(500, 'Identità dell’archivio non valida');
        source = (await handle.readFile('utf8')).trim();
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(source)) {
          throw syncError(500, 'Identità dell’archivio non valida');
        }
      } finally {
        await handle.close();
      }
    }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      source = randomUUID();
      await atomicWrite(idPath, source, true);
    }
    const entries = [];
    const seen = new Set();
    async function walk(folder, relative) {
      for (const dirent of await fs.readdir(folder, { withFileTypes: true })) {
        if (dirent.name.startsWith('.')) continue;
        const path = relative ? `${relative}/${dirent.name}` : dirent.name;
        const full = join(folder, dirent.name);
        try { checkPath(path); } catch { entries.push({ path, type: 'unsupported' }); continue; }
        if (!dirent.isFile() && !dirent.isDirectory()) {
          entries.push({ path, type: 'unsupported' });
          continue;
        }
        const { item } = await inspect(full, true);
        if (!item) continue;
        entries.push({ path, ...item });
        if (item.type === 'folder') await walk(full, path);
        if (item.type === 'file') seen.add(full);
      }
    }
    await walk(root, '');
    for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
    return { version: syncVersion, source, entries };
  }

  function checkExpected(item, expected) {
    if (item?.type === 'oversized' || revision(item) !== expected) {
      throw syncError(409, 'L’elemento è cambiato durante la sincronizzazione');
    }
  }

  async function get(path, expected) {
    const full = await assertSafe(checkPath(path));
    const { item, bytes } = await inspect(full);
    checkExpected(item, expected);
    if (!bytes) throw syncError(404, 'File non disponibile');
    return bytes;
  }

  async function put(path, expected, type, bytes) {
    const full = await assertSafe(checkPath(path), true);
    const { item } = await inspect(full);
    checkExpected(item, expected);
    if (type === 'folder' && !item) {
      await fs.mkdir(full);
      return { type };
    }
    if (type !== 'file' || (item && item.type !== 'file')) throw syncError(409, 'Il tipo dell’elemento è cambiato');
    if (item && editable(path)) await snapshotVersion(path, full);
    const temp = join(dirname(full), `.brain-${randomUUID()}.tmp`);
    try {
      const mode = item ? (await fs.stat(full)).mode : 0o666;
      await fs.writeFile(temp, bytes, { flag: 'wx', mode });
      if (item) {
        checkExpected((await inspect(full)).item, expected);
        await fs.rename(temp, full);
      } else {
        await fs.link(temp, full);
      }
    } finally {
      await fs.rm(temp, { force: true });
    }
    return { type, hash: digest(bytes), size: bytes.length };
  }

  async function remove(path, expected) {
    let full;
    try { full = await assertSafe(checkPath(path), true); }
    catch (error) { if (error.status === 404) return; throw error; }
    const { item } = await inspect(full);
    if (!item) return;
    checkExpected(item, expected);
    if (item.type === 'folder') {
      try { await fs.rmdir(full); }
      catch (error) { if (error.code === 'ENOTEMPTY') throw syncError(409, 'La cartella contiene ancora elementi'); throw error; }
    } else {
      await trashItem(path, full, async () => checkExpected((await inspect(full)).item, expected));
    }
  }

  return { manifest, get, put, remove };
}

export async function syncApi(req, res, url, store, send) {
  if (url.pathname === '/api/sync' && req.method === 'GET') return send(res, 200, await store.manifest());
  if (url.pathname !== '/api/sync/item') throw syncError(404, 'Endpoint di sincronizzazione non trovato');
  const path = url.searchParams.get('path');
  const match = /^"(folder|[a-f0-9]{64})"$/.exec(req.headers['if-match'] || '');
  const create = req.headers['if-none-match'] === '*' && !req.headers['if-match'];
  if (!match && !(req.method === 'PUT' && create)) throw syncError(428, 'Versione attesa richiesta');
  const expected = match ? match[1] : null;
  if (req.method === 'GET') {
    const bytes = await store.get(path, expected);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(bytes);
  }
  if (req.method === 'PUT') {
    const type = url.searchParams.get('type');
    if (!['file', 'folder'].includes(type)) throw syncError(400, 'Tipo di elemento non valido');
    const chunks = [];
    let size = 0;
    if (Number(req.headers['content-length'] || 0) > maxSyncBytes) throw syncError(413, 'File oltre il limite di 25 MB');
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxSyncBytes) {
        req.resume();
        throw syncError(413, 'File oltre il limite di 25 MB');
      }
      chunks.push(chunk);
    }
    if (type === 'folder' && size) throw syncError(400, 'Una cartella non può avere contenuto');
    return send(res, create ? 201 : 200, await store.put(path, expected, type, Buffer.concat(chunks)));
  }
  if (req.method === 'DELETE') {
    await store.remove(path, expected);
    return send(res, 200, { ok: true });
  }
  throw syncError(405, 'Metodo non consentito');
}
