import { createServer } from 'node:http';
import { promises as fs, createReadStream, createWriteStream } from 'node:fs';
import { randomBytes, createHmac, scryptSync, timingSafeEqual } from 'node:crypto';
import { dirname, extname, join, resolve, sep, basename } from 'node:path';
import { posix } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createSyncStore, digest, syncApi } from './sync-store.js';

const here = dirname(fileURLToPath(import.meta.url));
const desktop = process.env.BRAIN_DESKTOP === '1';
const dataPath = resolve(process.env.BRAIN_DATA_DIR || join(here, 'data'));
await fs.mkdir(dataPath, { recursive: true });
const root = await fs.realpath(dataPath);
const systemDir = join(root, '.brain');
const trashDir = join(systemDir, 'trash');
const versionsDir = join(systemDir, 'versions');
const templatesDir = join(systemDir, 'templates');
const backupRoot = resolve(process.env.BRAIN_BACKUP_DIR || `${root}-backups`);
const port = Number(process.env.PORT || 3000);
const password = process.env.BRAIN_PASSWORD || '';
const secret = process.env.BRAIN_SESSION_SECRET || '';
const configuredApiToken = process.env.BRAIN_API_TOKEN || '';
const apiToken = configuredApiToken || randomBytes(32).toString('hex');
const secureCookie = process.env.BRAIN_SECURE_COOKIE === '1';
const maxText = 2 * 1024 * 1024;
const maxUpload = 25 * 1024 * 1024;
const textExtensions = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv', '.html', '.css', '.js', '.ts', '.xml', '.svg']);
const mime = { '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };
const loginAttempts = new Map();
const builtinTemplates = [
  { id: 'blank', name: 'Nota semplice', builtin: true, content: '# {{title}}\n\n' },
  { id: 'project', name: 'Progetto', builtin: true, content: '---\ntags: [progetto]\nstato: idea\ndata: {{date}}\n---\n\n# {{title}}\n\n## Obiettivo\n\n## Prossimi passi\n\n- [ ] \n' },
  { id: 'meeting', name: 'Riunione', builtin: true, content: '---\ntags: [riunione]\nstato: aperto\ndata: {{date}}\n---\n\n# {{title}}\n\n## Partecipanti\n\n## Appunti\n\n## Azioni\n\n- [ ] \n' },
  { id: 'idea', name: 'Idea', builtin: true, content: '---\ntags: [idea]\nstato: nuova\ndata: {{date}}\n---\n\n# {{title}}\n\n## Descrizione\n\n## Collegamenti\n\n' }
];
const backupRetention = Math.max(1, Math.min(30, Number(process.env.BRAIN_BACKUP_RETENTION || 7)));
let backupRunning = false;
let lastBackup = null;
let backupPromise = null;
let pendingMutation = Promise.resolve();

function exclusive(run) {
  const next = pendingMutation.then(run);
  pendingMutation = next.catch(() => {});
  return next;
}

function error(status, message) { const e = new Error(message); e.status = status; return e; }
function cleanPath(input = '') {
  if (typeof input !== 'string' || input.includes('\\') || input.includes('\0')) throw error(400, 'Percorso non valido');
  const parts = input.split('/').filter(Boolean);
  if (parts.some(p => p === '.' || p === '..' || p.startsWith('.') || p.length > 255)) throw error(400, 'Percorso non valido');
  return parts.join('/');
}
function localPath(relative) {
  const full = resolve(root, relative);
  if (full !== root && !full.startsWith(root + sep)) throw error(400, 'Percorso non valido');
  return full;
}
async function assertSafe(relative, allowMissingLast = false) {
  const clean = cleanPath(relative);
  const parts = clean ? clean.split('/') : [];
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw error(400, 'I link simbolici non sono supportati');
      if (i < parts.length - 1 && !stat.isDirectory()) throw error(400, 'La cartella padre non esiste');
    } catch (e) {
      if (e.code === 'ENOENT' && allowMissingLast && i === parts.length - 1) break;
      if (e.code === 'ENOENT') throw error(404, 'File o cartella non trovato');
      throw e;
    }
  }
  return localPath(clean);
}
async function parseJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxText * 6 + 4096) throw error(413, 'Richiesta troppo grande');
    chunks.push(chunk);
  }
  try { return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw error(400, 'JSON non valido'); }
}
function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
function equal(a, b) { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
function sign(value) { return createHmac('sha256', secret).update(value).digest('hex'); }
function session(req) {
  const match = /(?:^|;\s*)brain_session=([^;]+)/.exec(req.headers.cookie || '');
  if (!match) return false;
  const [expiry, signature] = match[1].split('.');
  return /^\d+$/.test(expiry) && Number(expiry) > Date.now() && signature && equal(sign(expiry), signature);
}
function authorized(req) {
  const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization || '');
  return (!desktop && session(req)) || (!!apiToken && !!bearer && equal(apiToken, bearer[1]));
}
function verifyPassword(candidate) {
  const salt = 'tommi-md-brain-login-v1';
  const a = scryptSync(String(candidate || ''), salt, 64);
  const b = scryptSync(password, salt, 64);
  return timingSafeEqual(a, b);
}
function checkOrigin(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const origin = req.headers.origin;
  if (!origin) return;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (new URL(origin).host !== host) throw error(403, 'Origine non consentita');
}
async function entry(relative, dirent) {
  const path = relative ? `${relative}/${dirent.name}` : dirent.name;
  const stat = await fs.stat(localPath(path));
  return { name: dirent.name, path, type: dirent.isDirectory() ? 'folder' : 'file', size: stat.size, modifiedAt: stat.mtime.toISOString(), editable: dirent.isFile() && textExtensions.has(extname(dirent.name).toLowerCase()) };
}
async function list(relative) {
  const full = await assertSafe(relative);
  if (!(await fs.stat(full)).isDirectory()) throw error(400, 'Non è una cartella');
  const dirents = (await fs.readdir(full, { withFileTypes: true })).filter(d => !d.name.startsWith('.') && (d.isDirectory() || d.isFile()));
  const entries = await Promise.all(dirents.map(d => entry(cleanPath(relative), d)));
  return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'it', { sensitivity: 'base' }) : a.type === 'folder' ? -1 : 1));
}
async function tree(relative = '', depth = 0, files) {
  if (depth > 20) return [];
  const entries = await list(relative);
  if (files) files.push(...entries.filter(entry => entry.type === 'file'));
  return Promise.all(entries.filter(e => e.type === 'folder').map(async e => ({ name: e.name, path: e.path, children: await tree(e.path, depth + 1, files) })));
}
async function search(query) {
  const results = [];
  const needle = query.toLocaleLowerCase('it');
  async function walk(relative, depth) {
    if (depth > 20 || results.length >= 100) return;
    for (const e of await list(relative)) {
      if (e.name.toLocaleLowerCase('it').includes(needle)) results.push(e);
      if (e.type === 'folder') await walk(e.path, depth + 1);
      else if (e.editable && e.size < maxText && results.length < 100 && !e.name.toLocaleLowerCase('it').includes(needle)) {
        const content = await fs.readFile(localPath(e.path), 'utf8');
        if (content.toLocaleLowerCase('it').includes(needle)) results.push(e);
      }
    }
  }
  await walk('', 0);
  return results.slice(0, 100);
}
function id() { return `${Date.now()}-${randomBytes(6).toString('hex')}`; }
async function readJson(path) { return JSON.parse(await fs.readFile(path, 'utf8')); }
async function writeJson(path, value) { await fs.writeFile(path, JSON.stringify(value, null, 2), { flag: 'wx' }); }
async function versionRecords() {
  const names = (await fs.readdir(versionsDir)).filter(name => name.endsWith('.json'));
  return Promise.all(names.map(async name => readJson(join(versionsDir, name))));
}
async function snapshotVersion(relative, full) {
  const stat = await fs.stat(full);
  if (!stat.isFile() || stat.size > maxText) return;
  const versionId = id();
  await fs.copyFile(full, join(versionsDir, `${versionId}.bin`));
  await writeJson(join(versionsDir, `${versionId}.json`), { id: versionId, path: relative, createdAt: new Date().toISOString(), size: stat.size });
  const matching = (await versionRecords()).filter(v => v.path === relative).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const old of matching.slice(50)) {
    await fs.rm(join(versionsDir, `${old.id}.bin`), { force: true });
    await fs.rm(join(versionsDir, `${old.id}.json`), { force: true });
  }
}
async function moveVersionPaths(from, to) {
  for (const record of await versionRecords()) {
    if (record.path !== from && !record.path.startsWith(from + '/')) continue;
    record.path = to + record.path.slice(from.length);
    await fs.writeFile(join(versionsDir, `${record.id}.json`), JSON.stringify(record, null, 2));
  }
}
async function trashRecords() {
  const ids = await fs.readdir(trashDir);
  const records = [];
  for (const itemId of ids) {
    try { records.push(await readJson(join(trashDir, itemId, 'meta.json'))); } catch { /* ignore incomplete entry */ }
  }
  return records.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}
async function trashItem(relative, full, check = async () => {}) {
  const itemId = id();
  const container = join(trashDir, itemId);
  const stat = await fs.lstat(full);
  await fs.mkdir(container);
  try {
    await writeJson(join(container, 'meta.json'), { id: itemId, path: relative, name: basename(relative), type: stat.isDirectory() ? 'folder' : 'file', deletedAt: new Date().toISOString() });
    await check();
    await fs.rename(full, join(container, 'item'));
  } catch (e) { await fs.rm(container, { recursive: true, force: true }); throw e; }
  return itemId;
}
async function makeBackup(force = false) {
  if (backupPromise) { await backupPromise; if (!force) return lastBackup; }
  const run = async () => {
  await fs.mkdir(backupRoot, { recursive: true });
  const existing = (await fs.readdir(backupRoot)).filter(name => /^\d{4}-\d{2}-\d{2}T/.test(name)).sort().reverse();
  const today = new Date().toISOString().slice(0, 10);
  if (!force && existing.some(name => name.startsWith(today))) return existing[0] || null;
  backupRunning = true;
  const backupId = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const temp = join(backupRoot, `.partial-${backupId}`);
  try {
    // L'indice RAG è un dato derivato e ricostruibile: copiarlo mentre è aperto darebbe una copia incoerente.
    const ragDir = resolve(process.env.BRAIN_RAG_DIR || join(systemDir, 'rag'));
    await fs.cp(root, temp, { recursive: true, errorOnExist: true, force: false, filter: source => source !== ragDir && !source.startsWith(ragDir + sep) });
    await fs.rename(temp, join(backupRoot, backupId));
    lastBackup = backupId;
    const after = (await fs.readdir(backupRoot)).filter(name => /^\d{4}-\d{2}-\d{2}T/.test(name)).sort().reverse();
    for (const old of after.slice(backupRetention)) await fs.rm(join(backupRoot, old), { recursive: true, force: true });
    return backupId;
  } finally { backupRunning = false; await fs.rm(temp, { recursive: true, force: true }); }
  };
  backupPromise = run();
  try { return await backupPromise; } finally { backupPromise = null; }
}
async function allFiles(relative = '', output = [], depth = 0) {
  if (depth > 20) return output;
  for (const item of await list(relative)) {
    if (item.type === 'folder') await allFiles(item.path, output, depth + 1);
    else output.push(item);
  }
  return output;
}
function fileResolver(files) {
  const paths = new Map(), names = new Map();
  const nameKey = name => name.replace(/\.(md|markdown)$/i, '').toLocaleLowerCase('it');
  for (const [index, file] of files.entries()) {
    const path = file.path.toLocaleLowerCase('it');
    if (!paths.has(path)) paths.set(path, { file, index });
    const name = nameKey(file.name);
    names.set(name, names.has(name) ? null : file);
  }
  return (from, target) => {
    const base = String(target || '').split('|')[0].split('#')[0].trim();
    if (!base || /^(?:[a-z]+:|\/\/)/i.test(base)) return null;
    let decoded;
    try { decoded = decodeURIComponent(base); } catch { decoded = base; }
    const relative = posix.normalize(posix.join(posix.dirname('/' + from), decoded)).slice(1).toLocaleLowerCase('it');
    let exact;
    for (const path of [relative, relative + '.md', relative + '.markdown']) {
      const candidate = paths.get(path);
      if (candidate && (!exact || candidate.index < exact.index)) exact = candidate;
    }
    return exact?.file || names.get(nameKey(posix.basename(decoded))) || null;
  };
}
function noteTargets(content) {
  const targets = [];
  let fence;
  for (const line of content.split(/\r?\n/)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    for (const match of line.matchAll(/(\x60+).*?\1|(?<!\\)!?(?:\[\[([^\]]+)\]\]|\[[^\]]*\]\(([^)]+)\))/g)) {
      const target = match[2] || match[3];
      if (target) targets.push(target);
    }
  }
  return targets;
}
function markdownPath(path) {
  return /\.(md|markdown)$/i.test(path);
}

async function noteGraph() {
  const files = await allFiles();
  const notes = files.filter(file => markdownPath(file.path) && file.size <= maxText);
  const notePaths = new Set(notes.map(note => note.path));
  const resolve = fileResolver(files);
  const edges = [];
  for (const note of notes) {
    let content;
    try { content = await fs.readFile(await assertSafe(note.path), 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT' || error.status === 404) continue;
      throw error;
    }
    const destinations = new Set();
    for (const target of noteTargets(content)) {
      const path = resolve(note.path, target)?.path;
      if (path !== note.path && notePaths.has(path)) destinations.add(path);
    }
    for (const to of destinations) edges.push({ from: note.path, to });
  }
  return { nodes: notes.map(({ path, name }) => ({ path, name })), edges };
}

function linkDestination(from, target) {
  return posix.relative(posix.dirname(from), target).split('/')
    .map(part => encodeURIComponent(part).replace(/[()]/g, char => char === '(' ? '%28' : '%29')).join('/');
}

function splitNote(content) {
  const match = /^---[ \t]*\r?\n([\s\S]*?)(?:\r?\n)?^---[ \t]*(?:\r?\n|$)/m.exec(content);
  if (match?.index === 0) return { metadata: match[1].trim(), header: match[0], body: content.slice(match[0].length) };
  return { metadata: '', header: '', body: content };
}

function rewriteComposedLinks(content, before, after, resolve, source, destination) {
  const { header, body } = splitNote(content);
  let fence = '';
  const lines = body.split('\n').map(line => {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = '';
      return line;
    }
    if (marker) {
      fence = marker[1];
      return line;
    }
    if (/^(?: {4}|\t)/.test(line)) return line;
    return line.replace(/(\x60+).*?\1|(?<!\\)(!?)\[\[([^\]\r\n]+)\]\]|(?<!\\)(!?)\[([^\]\r\n]*)\]\(([^)\r\n]+)\)/g,
      (whole, code, wikiEmbed, wiki, markdownEmbed, label, markdown) => {
        if (code) return whole;
        const [link, alias] = (wiki ?? markdown).split('|', 2);
        const anchorAt = link.indexOf('#');
        const anchor = anchorAt < 0 ? '' : link.slice(anchorAt);
        const path = anchorAt < 0 ? link : link.slice(0, anchorAt);
        if (!path) return whole;
        const matched = resolve(before, path);
        if (!matched) return whole;
        const target = matched.path === source ? destination : matched.path;
        if (matched.path !== source && posix.dirname(before) === posix.dirname(after)) return whole;
        const relative = linkDestination(after, target) + anchor;
        if (wiki !== undefined) return wikiEmbed + '[[' + relative + (alias === undefined ? '' : '|' + alias) + ']]';
        return markdownEmbed + '[' + label + '](' + relative + ')';
      });
  });
  return header + lines.join('\n');
}

async function composeNote(req) {
  const { action, from, to, modifiedAt, contentHash, start, end } = await parseJson(req);
  const source = cleanPath(from), destination = cleanPath(to);
  if (!markdownPath(source) || !markdownPath(destination) || source === destination || !['extract', 'merge'].includes(action)) {
    throw error(400, 'Operazione tra note non valida');
  }

  async function readNote(path) {
    const full = await assertSafe(path);
    const stat = await fs.stat(full);
    if (!stat.isFile()) throw error(400, 'Seleziona un file Markdown');
    if (stat.size > maxText) throw error(413, 'Nota troppo grande per l’editor');
    return { path, full, stat, bytes: await fs.readFile(full) };
  }

  async function checkOriginal(note, expected = note.bytes) {
    await assertSafe(note.path);
    if (!(await fs.readFile(note.full)).equals(expected)) throw error(409, 'Una nota è cambiata sul disco. Riaprila prima di riprovare.');
  }

  async function writeNote(note, content, expected = note.bytes) {
    const bytes = Buffer.from(content);
    if (bytes.length > maxText) throw error(413, 'La nota risultante supera il limite dell’editor');
    const temporary = join(dirname(note.full), '.brain-' + randomBytes(6).toString('hex') + '.tmp');
    try {
      await fs.writeFile(temporary, bytes, { flag: 'wx', mode: note.stat.mode });
      await checkOriginal(note, expected);
      await fs.rename(temporary, note.full);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  const sourceNote = await readNote(source);
  if (sourceNote.stat.mtime.toISOString() !== modifiedAt || (contentHash && digest(sourceNote.bytes) !== contentHash)) {
    throw error(409, 'La nota è cambiata sul disco. Riaprila prima di riprovare.');
  }
  const original = sourceNote.bytes.toString('utf8');
  const changes = [];
  let create;
  if (action === 'extract') {
    const text = original.replace(/\r\n?/g, '\n');
    if (posix.dirname(source) !== posix.dirname(destination) || !Number.isInteger(start) || !Number.isInteger(end) ||
      start < splitNote(text).header.length || end > text.length || start >= end || !text.slice(start, end).trim()) {
      throw error(400, 'Seleziona un passaggio del testo della nota');
    }
    const eol = original.includes('\r\n') && !/(?<!\r)\n|\r(?!\n)/.test(original) ? '\r\n' : '\n';
    const selection = text.slice(start, end);
    const link = '[[' + linkDestination(source, destination) + '|' + basename(destination, extname(destination)).replace(/[|\]]/g, '') + ']]';
    // A selection can end at the beginning of a line. Keep that break in the source too.
    const updated = text.slice(0, start) + link + (selection.endsWith('\n') ? '\n' : '') + text.slice(end);
    changes.push({ note: sourceNote, content: updated.replaceAll('\n', eol) });
    create = { path: destination, full: await assertSafe(destination, true), content: selection.replaceAll('\n', eol) };
  } else {
    const all = await allFiles();
    const resolve = fileResolver(all);
    const target = await readNote(destination);
    const sourceContent = splitNote(original);
    const moved = rewriteComposedLinks(sourceContent.body, source, destination, resolve, source, destination).trimEnd();
    const targetText = target.bytes.toString('utf8');
    const eol = targetText.includes('\r\n') && !/(?<!\r)\n|\r(?!\n)/.test(targetText) ? '\r\n' : '\n';
    let appended = moved;
    if (sourceContent.metadata) {
      const fenceLength = (sourceContent.metadata.match(/\x60+/g) || []).reduce((longest, part) => Math.max(longest, part.length + 1), 3);
      const fence = '\x60'.repeat(fenceLength);
      appended = [fence + 'yaml\n' + sourceContent.metadata + '\n' + fence, moved].filter(Boolean).join('\n\n');
    }
    let targetContent = rewriteComposedLinks(targetText, destination, destination, resolve, source, destination);
    if (appended) {
      if (targetContent && !targetContent.endsWith(eol + eol)) targetContent += targetContent.endsWith(eol) ? eol : eol + eol;
      targetContent += appended.replace(/\r\n?/g, '\n').replaceAll('\n', eol) + eol;
    }
    changes.push({ note: target, content: targetContent });
    for (const entry of all) {
      if (!markdownPath(entry.path) || entry.path === source || entry.path === destination || entry.size > maxText) continue;
      const note = await readNote(entry.path);
      const content = note.bytes.toString('utf8');
      const rewritten = rewriteComposedLinks(content, entry.path, entry.path, resolve, source, destination);
      if (rewritten !== content) changes.push({ note, content: rewritten });
    }
  }

  for (const { note, content } of changes) {
    if (Buffer.byteLength(content) > maxText) throw error(413, 'La nota risultante supera il limite dell’editor');
    await checkOriginal(note);
  }

  const written = [];
  let created = false;
  try {
    if (create) {
      // Publish the entire new note at once and keep an existing destination intact.
      const temporary = join(dirname(create.full), '.brain-' + randomBytes(6).toString('hex') + '.tmp');
      try {
        await fs.writeFile(temporary, create.content, { flag: 'wx' });
        await fs.link(temporary, create.full);
        created = true;
      } catch (err) {
        if (err.code === 'EEXIST') throw error(409, 'Esiste già una nota con questo nome');
        throw err;
      } finally {
        await fs.rm(temporary, { force: true });
      }
    }
    for (const change of changes) {
      await snapshotVersion(change.note.path, change.note.full);
      await writeNote(change.note, change.content);
      written.push(change);
    }
    if (action === 'merge') await trashItem(source, sourceNote.full, () => checkOriginal(sourceNote));
  } catch (err) {
    const rollback = await Promise.allSettled([
      ...written.map(({ note, content }) => writeNote(note, note.bytes, Buffer.from(content))),
      ...(created ? [fs.readFile(create.full).then(bytes => bytes.equals(Buffer.from(create.content)) ? fs.unlink(create.full) : null)] : [])
    ]);
    if (rollback.some(result => result.status === 'rejected')) throw error(409, 'Operazione interrotta. Alcune modifiche sono rimaste: controlla le note e la cronologia.');
    throw err;
  }
  return { path: destination, source, action };
}

async function customTemplates() {
  const names = (await fs.readdir(templatesDir)).filter(name => name.endsWith('.json'));
  return Promise.all(names.map(name => readJson(join(templatesDir, name))));
}
async function api(req, res, url) {
  if (!desktop && url.pathname === '/api/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress || 'unknown';
    const attempt = loginAttempts.get(ip) || { count: 0, until: 0 };
    if (attempt.until > Date.now()) throw error(429, 'Troppi tentativi. Riprova tra qualche minuto.');
    const body = await parseJson(req);
    if (!verifyPassword(body.password)) {
      attempt.count++;
      attempt.until = attempt.count >= 5 ? Date.now() + 5 * 60_000 : 0;
      loginAttempts.set(ip, attempt);
      throw error(401, 'Password errata');
    }
    loginAttempts.delete(ip);
    const expiry = String(Date.now() + 7 * 24 * 60 * 60_000);
    return send(res, 200, { ok: true }, { 'Set-Cookie': `brain_session=${expiry}.${sign(expiry)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secureCookie ? '; Secure' : ''}` });
  }
  if (url.pathname === '/api/session' && req.method === 'GET') return send(res, 200, { authenticated: authorized(req) });
  if (!authorized(req)) throw error(401, 'Accesso richiesto');
  if (url.pathname === '/api/semantic-search' || url.pathname.startsWith('/api/rag/')) {
    if (!rag) throw error(404, 'Ricerca semantica non attiva: imposta BRAIN_RAG_ENABLED=1');
    if (await rag.handle(req, res, url, send) !== false) return;
    throw error(404, 'Operazione non trovata');
  }
  if (url.pathname === '/api/sync' || url.pathname === '/api/sync/item') {
    return syncApi(req, res, url, syncStore, send);
  }
  if (desktop && url.pathname === '/api/desktop/sync' && req.method === 'POST') {
    return send(res, 200, await syncDesktop(await parseJson(req)));
  }
  if (url.pathname === '/api/logout' && req.method === 'POST') return send(res, 200, { ok: true }, { 'Set-Cookie': `brain_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie ? '; Secure' : ''}` });
  if (url.pathname === '/api/trash' && req.method === 'GET') return send(res, 200, { items: await trashRecords() });
  if (url.pathname === '/api/trash/restore' && req.method === 'POST') {
    const body = await parseJson(req);
    if (typeof body.id !== 'string' || !/^\d+-[a-f0-9]{12}$/.test(body.id)) throw error(400, 'Elemento non valido');
    const container = join(trashDir, body.id);
    const record = await readJson(join(container, 'meta.json'));
    const target = await assertSafe(record.path, true);
    try { await fs.lstat(target); throw error(409, 'Esiste già un elemento con questo nome'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    await fs.rename(join(container, 'item'), target);
    await fs.rm(container, { recursive: true, force: true });
    return send(res, 200, { path: record.path });
  }
  if (url.pathname === '/api/versions' && req.method === 'GET') {
    const relative = cleanPath(url.searchParams.get('path') || '');
    if (!relative) throw error(400, 'File richiesto');
    return send(res, 200, { versions: (await versionRecords()).filter(v => v.path === relative).sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
  }
  if (url.pathname === '/api/version' && req.method === 'GET') {
    const versionId = url.searchParams.get('id') || '';
    if (!/^\d+-[a-f0-9]{12}$/.test(versionId)) throw error(400, 'Versione non valida');
    const record = await readJson(join(versionsDir, `${versionId}.json`));
    return send(res, 200, { ...record, content: await fs.readFile(join(versionsDir, `${versionId}.bin`), 'utf8') });
  }
  if (url.pathname === '/api/versions/restore' && req.method === 'POST') {
    const body = await parseJson(req);
    if (typeof body.id !== 'string' || !/^\d+-[a-f0-9]{12}$/.test(body.id)) throw error(400, 'Versione non valida');
    const record = await readJson(join(versionsDir, `${body.id}.json`));
    const full = await assertSafe(record.path);
    await snapshotVersion(record.path, full);
    const temp = join(dirname(full), `.brain-${randomBytes(6).toString('hex')}.tmp`);
    try { await fs.copyFile(join(versionsDir, `${body.id}.bin`), temp); await fs.rename(temp, full); }
    finally { await fs.rm(temp, { force: true }); }
    return send(res, 200, { path: record.path, modifiedAt: (await fs.stat(full)).mtime.toISOString() });
  }
  if (url.pathname === '/api/backups' && req.method === 'GET') {
    await fs.mkdir(backupRoot, { recursive: true });
    const backups = (await fs.readdir(backupRoot)).filter(name => /^\d{4}-\d{2}-\d{2}T/.test(name)).sort().reverse();
    return send(res, 200, { backups, directory: backupRoot, retention: backupRetention });
  }
  if (url.pathname === '/api/backups' && req.method === 'POST') return send(res, 201, { id: await makeBackup(true) });
  if (url.pathname === '/api/templates' && req.method === 'GET') return send(res, 200, { templates: [...builtinTemplates, ...await customTemplates()] });
  if (url.pathname === '/api/templates' && req.method === 'POST') {
    const body = await parseJson(req);
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 80 || typeof body.content !== 'string' || Buffer.byteLength(body.content) > maxText) throw error(400, 'Modello non valido');
    const template = { id: id(), name: body.name.trim(), content: body.content, builtin: false };
    await writeJson(join(templatesDir, `${template.id}.json`), template);
    return send(res, 201, { template });
  }
  if (url.pathname === '/api/templates' && req.method === 'DELETE') {
    const templateId = url.searchParams.get('id') || '';
    if (!/^\d+-[a-f0-9]{12}$/.test(templateId)) throw error(400, 'Modello non valido');
    await fs.rm(join(templatesDir, `${templateId}.json`));
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/api/note-compose' && req.method === 'POST') return send(res, 200, await composeNote(req));
  if (url.pathname === '/api/resolve' && req.method === 'GET') {
    const from = cleanPath(url.searchParams.get('from') || '');
    const target = url.searchParams.get('target') || '';
    const found = fileResolver(await allFiles())(from, target);
    if (!found) throw error(404, 'Collegamento non trovato o ambiguo');
    return send(res, 200, { item: found });
  }
  if (url.pathname === '/api/graph' && req.method === 'GET') return send(res, 200, await noteGraph());
  if (url.pathname === '/api/links' && req.method === 'GET') {
    const relative = cleanPath(url.searchParams.get('path') || '');
    if (!relative) throw error(400, 'Nota richiesta');
    const { edges } = await noteGraph();
    const outbound = edges.filter(edge => edge.from === relative).map(edge => edge.to).sort();
    const backlinks = edges.filter(edge => edge.to === relative).map(edge => edge.from).sort();
    return send(res, 200, { outbound, backlinks });
  }
  if (url.pathname === '/api/tree' && req.method === 'GET') {
    const files = url.searchParams.get('files') === '1' ? [] : undefined;
    const folders = await tree('', 0, files);
    if (files) files.sort((a, b) => a.path.localeCompare(b.path, 'it'));
    return send(res, 200, { folders, files });
  }
  if (url.pathname === '/api/items' && req.method === 'GET') return send(res, 200, { items: await list(url.searchParams.get('path') || '') });
  if (url.pathname === '/api/search' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    return send(res, 200, { items: q.length >= 2 ? await search(q) : [] });
  }
  if (url.pathname === '/api/file' && req.method === 'GET') {
    const relative = cleanPath(url.searchParams.get('path') || '');
    if (!relative) throw error(400, 'Seleziona un file');
    const full = await assertSafe(relative);
    const stat = await fs.stat(full);
    if (!stat.isFile()) throw error(400, 'Non è un file');
    if (url.searchParams.has('download')) {
      res.writeHead(200, { 'Content-Type': mime[extname(full).toLowerCase()] || 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(full))}`, 'Content-Length': stat.size, 'X-Content-Type-Options': 'nosniff' });
      return pipeline(createReadStream(full), res);
    }
    if (!textExtensions.has(extname(full).toLowerCase())) {
      return send(res, 200, { path: relative, editable: false, size: stat.size, ...(desktop ? { modifiedAt: stat.mtime.toISOString() } : {}) });
    }
    if (stat.size > maxText) throw error(413, 'File troppo grande per l’editor');
    const bytes = await fs.readFile(full);
    return send(res, 200, { path: relative, editable: true, content: bytes.toString('utf8'), modifiedAt: stat.mtime.toISOString(), size: bytes.length, ...(desktop ? { contentHash: digest(bytes) } : {}) });
  }
  if (url.pathname === '/api/raw' && req.method === 'GET') {
    const relative = cleanPath(url.searchParams.get('path') || '');
    const full = await assertSafe(relative);
    const stat = await fs.stat(full);
    const type = mime[extname(full).toLowerCase()];
    if (!stat.isFile() || !['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type)) throw error(400, 'Anteprima non disponibile');
    res.writeHead(200, { 'Content-Type': type, 'Content-Disposition': 'inline', 'Content-Length': stat.size, 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    return pipeline(createReadStream(full), res);
  }
  if (url.pathname === '/api/file' && req.method === 'PUT') {
    const body = await parseJson(req);
    const relative = cleanPath(body.path);
    if (!relative || !textExtensions.has(extname(relative).toLowerCase()) || typeof body.content !== 'string') throw error(400, 'File non modificabile');
    if (Buffer.byteLength(body.content) > maxText) throw error(413, 'File troppo grande per l’editor');
    const full = await assertSafe(relative);
    const stat = await fs.stat(full);
    if (!stat.isFile()) throw error(400, 'Non è un file');
    if (body.modifiedAt && stat.mtime.toISOString() !== body.modifiedAt) throw error(409, 'Il file è cambiato sul disco. Ricaricalo prima di salvare.');
    const verifyContent = async () => {
      if (body.contentHash && digest(await fs.readFile(full)) !== body.contentHash) throw error(409, 'Il file è cambiato sul disco. Ricaricalo prima di salvare.');
    };
    await verifyContent();
    await snapshotVersion(relative, full);
    const temp = join(dirname(full), `.brain-${randomBytes(6).toString('hex')}.tmp`);
    try { await fs.writeFile(temp, body.content, { flag: 'wx', mode: stat.mode }); await verifyContent(); await fs.rename(temp, full); }
    finally { await fs.rm(temp, { force: true }); }
    return send(res, 200, { ok: true, modifiedAt: (await fs.stat(full)).mtime.toISOString(), ...(desktop ? { contentHash: digest(body.content) } : {}) });
  }
  if (url.pathname === '/api/folders' && req.method === 'POST') {
    const body = await parseJson(req);
    const relative = cleanPath(body.path);
    if (!relative) throw error(400, 'Nome cartella richiesto');
    const full = await assertSafe(relative, true);
    await fs.mkdir(full);
    return send(res, 201, { path: relative });
  }
  if (url.pathname === '/api/files' && req.method === 'POST') {
    const body = await parseJson(req);
    const relative = cleanPath(body.path);
    if (!relative || !textExtensions.has(extname(relative).toLowerCase())) throw error(400, 'Nome file non valido');
    const full = await assertSafe(relative, true);
    const content = typeof body.content === 'string' ? body.content : '';
    if (Buffer.byteLength(content) > maxText) throw error(413, 'File troppo grande per l’editor');
    await fs.writeFile(full, content, { flag: 'wx' });
    const stat = await fs.stat(full);
    return send(res, 201, { path: relative, size: stat.size, modifiedAt: stat.mtime.toISOString() });
  }
  if (url.pathname === '/api/upload' && req.method === 'POST') {
    const relative = cleanPath(url.searchParams.get('path') || '');
    if (!relative) throw error(400, 'Nome file richiesto');
    const full = await assertSafe(relative, true);
    if (Number(req.headers['content-length'] || 0) > maxUpload) throw error(413, 'File troppo grande (massimo 25 MB)');
    let bytes = 0;
    const temp = join(dirname(full), `.brain-${randomBytes(6).toString('hex')}.tmp`);
    const output = createWriteStream(temp, { flags: 'wx' });
    try {
      req.on('data', chunk => { bytes += chunk.length; if (bytes > maxUpload) req.destroy(error(413, 'File troppo grande')); });
      await pipeline(req, output);
      await fs.link(temp, full);
    } finally { await fs.rm(temp, { force: true }); }
    return send(res, 201, { path: relative });
  }
  if (url.pathname === '/api/move' && req.method === 'POST') {
    const body = await parseJson(req);
    const from = cleanPath(body.from), to = cleanPath(body.to);
    if (!from || !to || from === to || to.startsWith(from + '/')) throw error(400, 'Spostamento non valido');
    const source = await assertSafe(from), target = await assertSafe(to, true);
    try { await fs.lstat(target); throw error(409, 'Esiste già un elemento con questo nome'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    await fs.rename(source, target);
    await moveVersionPaths(from, to);
    return send(res, 200, { path: to });
  }
  if (url.pathname === '/api/items' && req.method === 'DELETE') {
    const body = await parseJson(req);
    const relative = cleanPath(body.path);
    if (!relative) throw error(400, 'Impossibile eliminare la cartella principale');
    const full = await assertSafe(relative);
    return send(res, 200, { ok: true, trashId: await trashItem(relative, full) });
  }
  throw error(404, 'Operazione non trovata');
}
async function staticFile(req, res, url) {
  if (!['GET', 'HEAD'].includes(req.method)) throw error(405, 'Metodo non consentito');
  const scripts = ['/app.js', '/desktop.js', '/upload.js', '/markdown.js', '/editor.js', '/table-editor.js', '/editor-deps.js', '/note-find.js', '/note-outline.js', '/note-graph.js'];
  const files = { '/': ['index.html', 'text/html; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] };
  const asset = scripts.includes(url.pathname) ? [url.pathname.slice(1), 'text/javascript; charset=utf-8'] : files[url.pathname];
  if (!asset) throw error(404, 'Pagina non trovata');
  let body = await fs.readFile(join(here, 'public', asset[0]));
  let styleSource = "'self'";
  if (url.pathname === '/') {
    const nonce = randomBytes(18).toString('base64');
    body = Buffer.from(body.toString('utf8').replace('<style id="editor-style">', '<style id="editor-style" nonce="' + nonce + '">'));
    styleSource += " 'nonce-" + nonce + "'";
  }
  res.writeHead(200, {
    'Content-Type': asset[1], 'Content-Length': body.length, 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; style-src " + styleSource + "; script-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

if ((!desktop && (!password || password === 'change-this-long-password' || secret.length < 32 || secret.startsWith('replace-with-'))) ||
    ((desktop || configuredApiToken) && configuredApiToken.length < 32)) {
  console.error('Imposta BRAIN_PASSWORD e BRAIN_SESSION_SECRET (almeno 32 caratteri); l’eventuale BRAIN_API_TOKEN richiede almeno 32 caratteri.');
  process.exit(1);
}
if (backupRoot === root || backupRoot.startsWith(root + sep)) {
  console.error('BRAIN_BACKUP_DIR deve essere fuori da BRAIN_DATA_DIR.');
  process.exit(1);
}
for (const dir of [systemDir, trashDir, versionsDir, templatesDir]) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Cartella di servizio non valida');
}
const syncStore = createSyncStore({
  root, systemDir, assertSafe, cleanPath, snapshotVersion, trashItem,
  editable: path => textExtensions.has(extname(path).toLowerCase())
});
const syncDesktop = desktop
  ? (await import('./desktop-sync.js')).createDesktopSync({ store: syncStore, systemDir, cleanPath, exclusive })
  : null;
// Ricerca semantica e ibrida opzionale: un errore di avvio non deve compromettere il resto di Brain.
let rag = null;
if (!desktop && process.env.BRAIN_RAG_ENABLED === '1') {
  try { rag = await (await import('./rag/service.js')).createRagService({ root }); }
  catch (e) { console.error('Ricerca semantica disattivata:', e.message); }
}
const mcp = desktop ? null : (await import('./mcp.js')).createMcpHandler({ port, password, secret, apiToken, oauthStatePath: join(systemDir, 'oauth-refresh-used.json'), publicUrl: process.env.BRAIN_PUBLIC_URL || 'https://brain.produceavalue.com', semanticSearch: !!rag });
if (!desktop) {
  makeBackup().catch(e => console.error('Backup automatico non riuscito:', e));
  setInterval(() => makeBackup().catch(e => console.error('Backup automatico non riuscito:', e)), 60 * 60 * 1000).unref();
}
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/mcp') checkOrigin(req);
    if (mcp && await mcp.handle(req, res, url) !== false) return;
    if (url.pathname.startsWith('/api/')) {
      const readOnly = url.pathname === '/api/semantic-search' || url.pathname.startsWith('/api/rag/');
      const serial = url.pathname !== '/api/desktop/sync' && !readOnly &&
        (url.pathname.startsWith('/api/sync') || !['GET', 'HEAD'].includes(req.method));
      if (serial && authorized(req)) await exclusive(() => api(req, res, url));
      else await api(req, res, url);
      // Qualsiasi scrittura riuscita (interfaccia, MCP, sincronizzazione desktop) programma una riconciliazione dell'indice.
      if (rag && !readOnly && !['GET', 'HEAD'].includes(req.method) && res.statusCode < 400) rag.changed();
    } else if (!desktop) await staticFile(req, res, url);
    else throw error(404, 'Pagina non trovata');
  } catch (e) {
    if (!res.headersSent) send(res, e.status || (e.code === 'EEXIST' ? 409 : e.code === 'ENOENT' ? 404 : 500), { error: e.status || e.code === 'EEXIST' || e.code === 'ENOENT' ? e.message : 'Errore interno del server' });
    else res.destroy();
    if (!e.status && e.code !== 'EEXIST') console.error(e);
  }
});
server.listen(port, '127.0.0.1', () => {
  if (desktop) console.log(server.address().port);
  else console.log(`Brain pronto su http://127.0.0.1:${server.address().port}`);
});
if (desktop) {
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}
