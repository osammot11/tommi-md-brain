import { promises as fs } from 'node:fs';
import { join, posix } from 'node:path';
import { atomicWrite, digest, maxSyncBytes, revision, sameRevision, syncError, syncVersion } from './sync-store.js';

const parent = path => posix.dirname(path) === '.' ? '' : posix.dirname(path);
const depthOrder = (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b);
const canonical = path => path.normalize('NFC').toLowerCase();

function cloudClient(origin, token, cleanPath) {
  const url = new URL(origin);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (origin !== url.origin || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      typeof token !== 'string' || !/^[\x21-\x7e]{32,}$/.test(token)) {
    throw syncError(400, 'Inserisci l’URL HTTPS di Brain e un token API valido');
  }
  async function request(method, path, expected, type, bytes) {
    const endpoint = new URL(path ? '/api/sync/item' : '/api/sync', url);
    if (path) endpoint.searchParams.set('path', path);
    if (type) endpoint.searchParams.set('type', type);
    const headers = { Authorization: `Bearer ${token}` };
    if (path) {
      if (expected === null) headers['If-None-Match'] = '*';
      else headers['If-Match'] = `"${expected}"`;
    }
    if (bytes) headers['Content-Type'] = 'application/octet-stream';
    let response;
    try { response = await fetch(endpoint, { method, headers, body: bytes, redirect: 'error', signal: AbortSignal.timeout(30_000) }); }
    catch { throw syncError(503, 'Cloud non raggiungibile. Puoi continuare a lavorare in locale.'); }
    if (!response.ok) {
      await response.body?.cancel();
      const messages = {
        401: 'Il token API non è valido per questo server',
        404: path ? 'L’elemento è cambiato sul cloud' : 'Aggiorna il server Brain per abilitare la sincronizzazione',
        413: 'Il server ha rifiutato un file troppo grande'
      };
      throw syncError(path && response.status === 404 ? 409 : response.status, messages[response.status] || `Il cloud ha risposto con errore ${response.status}`);
    }
    if (path && method === 'GET') {
      if (Number(response.headers.get('content-length')) > maxSyncBytes) {
        await response.body.cancel();
        throw syncError(413, 'File oltre il limite di 25 MB');
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxSyncBytes) throw syncError(413, 'File oltre il limite di 25 MB');
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);
      if (digest(buffer) !== expected) throw syncError(409, 'Il file scaricato è cambiato sul cloud');
      return buffer;
    }
    return response.json();
  }

  function validateManifest(data) {
    if (data?.version !== syncVersion || !/^[0-9a-f-]{36}$/.test(data.source) || !Array.isArray(data.entries)) {
      throw syncError(502, 'Il server non ha restituito un indice Brain compatibile');
    }
    const paths = new Set();
    for (const { path, type, hash } of data.entries) {
      if (typeof path !== 'string' || paths.has(path) || !['file', 'folder', 'oversized', 'unsupported'].includes(type) ||
          (type !== 'unsupported' && (!path || cleanPath(path) !== path)) ||
          (type === 'file' && !/^[a-f0-9]{64}$/.test(hash))) {
        throw syncError(502, 'L’indice del cloud contiene un elemento non valido');
      }
      paths.add(path);
    }
    return data;
  }

  return {
    manifest: async () => validateManifest(await request('GET')),
    get: (path, expected) => request('GET', path, expected),
    put: (path, expected, type, bytes) => request('PUT', path, expected, type, bytes),
    remove: (path, expected) => request('DELETE', path, expected)
  };
}

function index(entries) {
  return new Map(entries.map(({ path, ...item }) => [path, item]));
}

function collisionRoots(paths, local, cloud) {
  const issues = new Map();
  const groups = new Map();
  for (const path of paths) {
    const key = canonical(path);
    const first = groups.get(key);
    if (first && first !== path) {
      issues.set(first, 'Nome equivalente su macOS. Rinomina uno degli elementi.');
      issues.set(path, 'Nome equivalente su macOS. Rinomina uno degli elementi.');
    } else {
      groups.set(key, path);
    }
    const a = local.get(path), b = cloud.get(path);
    if ([a?.type, b?.type].includes('unsupported')) issues.set(path, 'Nome o tipo di file non supportato.');
    else if ([a?.type, b?.type].includes('oversized')) issues.set(path, 'File oltre il limite di 25 MB.');
    else if (a && b && a.type !== b.type) issues.set(path, 'Una cartella e un file hanno lo stesso nome. Rinomina uno dei due.');
  }
  return issues;
}

export function createDesktopSync({ store, systemDir, cleanPath, exclusive }) {
  let active = false;

  return async function sync({ origin, token }) {
    if (active) throw syncError(409, 'Sincronizzazione già in corso');
    active = true;
    try {
      const remote = cloudClient(origin, token, cleanPath);
      const cloudSnapshot = await remote.manifest();
      const localSnapshot = await exclusive(() => store.manifest());
      const stateFile = join(systemDir, `sync-${digest(origin + '/' + cloudSnapshot.source)}.json`);
      let previous = [];
      try { previous = JSON.parse(await fs.readFile(stateFile, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      const baseline = index(previous);
      const local = index(localSnapshot.entries);
      const cloud = index(cloudSnapshot.entries);
      const currentPaths = new Set([...local.keys(), ...cloud.keys()]);
      const paths = [...new Set([...currentPaths, ...baseline.keys()])].sort(depthOrder);
      const blocked = collisionRoots(currentPaths, local, cloud);
      const issues = new Map(blocked);
      const conflicts = [];
      let localChanges = 0, cloudChanges = 0;

      function isBlocked(path) {
        for (let cursor = path; cursor; cursor = parent(cursor)) if (blocked.has(cursor)) return true;
        return false;
      }

      function mark(path) {
        const item = local.get(path);
        if (sameRevision(item, cloud.get(path))) {
          if (item) baseline.set(path, item);
          else baseline.delete(path);
        }
      }

      async function attempt(path, run) {
        try { await run(); mark(path); }
        catch (error) {
          if (['ENOENT', 'EEXIST', 'ENOTDIR'].includes(error.code) || [404, 409].includes(error.status)) {
            issues.set(path, 'Elemento cambiato o cartella ancora occupata. Riprovo al prossimo giro.');
          } else if (error.status === 413) {
            issues.set(path, error.message);
          } else {
            throw error;
          }
        }
      }

      async function put(side, path, type, bytes) {
        const target = side === 'local' ? local : cloud;
        const expected = revision(target.get(path));
        const item = side === 'local'
          ? await exclusive(() => store.put(path, expected, type, bytes))
          : await remote.put(path, expected, type, bytes);
        if (item.type !== type || (type === 'file' && item.hash !== digest(bytes))) {
          throw syncError(502, 'Il server non ha confermato il contenuto trasferito');
        }
        target.set(path, item);
        if (side === 'local') localChanges++;
        else cloudChanges++;
      }

      async function ensureFolder(side, path) {
        if (!path) return;
        const target = side === 'local' ? local : cloud;
        if (target.get(path)?.type === 'folder') return;
        if (isBlocked(path) || target.has(path)) throw syncError(409, 'Cartella padre non disponibile');
        await ensureFolder(side, parent(path));
        await put(side, path, 'folder');
        mark(path);
      }

      async function remove(side, path) {
        const target = side === 'local' ? local : cloud;
        const expected = revision(target.get(path));
        if (side === 'local') { await exclusive(() => store.remove(path, expected)); localChanges++; }
        else { await remote.remove(path, expected); cloudChanges++; }
        target.delete(path);
      }

      async function transfer(from, path) {
        const to = from === 'local' ? 'cloud' : 'local';
        const item = (from === 'local' ? local : cloud).get(path);
        const bytes = from === 'local' ? await exclusive(() => store.get(path, item.hash)) : await remote.get(path, item.hash);
        await ensureFolder(to, parent(path));
        await put(to, path, 'file', bytes);
      }

      async function saveConflict(path, a, b) {
        const suffix = digest(`${path}:${a.hash}:${b.hash}`).slice(0, 10);
        const ext = posix.extname(path);
        const stem = [...posix.basename(path, ext)].slice(0, 36).join('');
        let copy;
        for (let number = 1; ; number++) {
          const name = `${stem} (conflitto Mac ${suffix}${number === 1 ? '' : '-' + number})${Buffer.byteLength(ext) <= 24 ? ext : ''}`;
          copy = parent(path) ? `${parent(path)}/${name}` : name;
          const alias = [...local.keys(), ...cloud.keys()].some(other => other !== copy && canonical(other) === canonical(copy));
          if (!alias && [local.get(copy), cloud.get(copy)].every(item => !item || item.hash === a.hash)) break;
        }
        const bytes = await exclusive(() => store.get(path, a.hash));
        if (!local.has(copy)) await put('local', copy, 'file', bytes);
        if (!cloud.has(copy)) await put('cloud', copy, 'file', bytes);
        mark(copy);
        await transfer('cloud', path);
        conflicts.push(copy);
      }

      try {
        // Establish new directories before transferring their descendants.
        for (const path of paths) {
          if (isBlocked(path)) continue;
          const a = local.get(path), b = cloud.get(path), base = baseline.get(path);
          if (a?.type !== 'folder' && b?.type !== 'folder') continue;
          if (a && b) mark(path);
          else if (!base || base.type !== 'folder') await attempt(path, () => ensureFolder(a ? 'cloud' : 'local', path));
        }

        for (const path of paths) {
          if (isBlocked(path)) continue;
          const a = local.get(path), b = cloud.get(path), base = baseline.get(path);
          if (a?.type === 'folder' || b?.type === 'folder') continue;
          if (sameRevision(a, b)) { mark(path); continue; }
          await attempt(path, async () => {
            if (a && b && !sameRevision(a, base) && !sameRevision(b, base)) await saveConflict(path, a, b);
            else if (a && b) await transfer(sameRevision(a, base) ? 'cloud' : 'local', path);
            else if (a && sameRevision(a, base)) await remove('local', path);
            else if (b && sameRevision(b, base)) await remove('cloud', path);
            else await transfer(a ? 'local' : 'cloud', path);
          });
        }

        // Remove tracked directories only once their contents have converged.
        for (const path of paths.reverse()) {
          if (isBlocked(path) || baseline.get(path)?.type !== 'folder') continue;
          const a = local.get(path), b = cloud.get(path);
          if (Boolean(a) !== Boolean(b) && (a || b).type === 'folder') {
            await attempt(path, () => remove(a ? 'local' : 'cloud', path));
          }
        }
      } finally {
        const next = [...baseline].map(([path, item]) => ({ path, ...item }));
        if (JSON.stringify(previous) !== JSON.stringify(next)) await atomicWrite(stateFile, JSON.stringify(next));
      }

      return { localChanges, cloudChanges, conflicts, issues: [...issues].map(([path, message]) => ({ path, message })) };
    } finally {
      active = false;
    }
  };
}
