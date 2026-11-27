// Indicizzazione incrementale: scansione delle cartelle abilitate, confronto con l'indice tramite
// mtime/dimensione e hash del contenuto, gestione di rinominazioni e cancellazioni, embedding solo
// dei frammenti nuovi con limite di spesa persistente, retry e ripresa dopo un'interruzione.
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { globToRegExp, indexKey, spaceKey } from './config.js';
import { chunkMarkdown } from './chunker.js';
import { classify, containsSecret } from './markdown.js';
import { embedWithRetry, normalize } from './providers.js';

export class BudgetError extends Error {}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const LEASE = 'indexer';
const LEASE_MS = 10 * 60_000;

export function cleanFolder(input) {
  if (typeof input !== 'string' || input.includes('\\') || input.includes('\0')) throw new Error('Cartella non valida');
  const parts = input.split('/').filter(Boolean);
  if (parts.some(p => p === '.' || p === '..' || p.startsWith('.') || p.length > 255)) throw new Error('Cartella non valida');
  return parts.join('/');
}

export const within = (path, folder) => !folder || path === folder || path.startsWith(folder + '/');

export function makeDeny(patterns) {
  const rules = patterns.map(p => (p.includes('/') || p.includes('*') ? { glob: globToRegExp(p) } : { segment: p.toLowerCase() }));
  return path => {
    const lower = path.toLowerCase();
    const segments = lower.split('/');
    return rules.some(r => (r.segment ? segments.includes(r.segment) : r.glob.test(lower) || r.glob.test(segments[segments.length - 1])));
  };
}

// La cartella richiesta deve stare dentro (o coincidere con) una cartella abilitata.
export function resolveScope(config, folder) {
  if (!config.folders.length) throw new Error('Nessuna cartella abilitata: imposta BRAIN_RAG_FOLDERS.');
  const allowed = config.folders.map(cleanFolder);
  if (!folder) return allowed;
  const clean = cleanFolder(folder);
  if (!allowed.some(a => within(clean, a))) throw new Error(`La cartella "${clean}" non è abilitata per l'indicizzazione.`);
  return [clean];
}

export async function scanFiles(root, folders, { deny, maxFileBytes }) {
  const isDenied = makeDeny(deny);
  const files = [];
  const skipped = [];
  async function walk(relative, depth) {
    if (depth > 20) return;
    let entries;
    try { entries = await fs.readdir(join(root, relative), { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return; throw error; }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (isDenied(path)) { if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) skipped.push({ path, reason: 'escluso dalla denylist' }); continue; }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
        const stat = await fs.lstat(join(root, path));
        if (stat.size > maxFileBytes) skipped.push({ path, reason: `file oltre ${maxFileBytes} byte` });
        else files.push({ path, name: entry.name, mtimeMs: Math.trunc(stat.mtimeMs), size: stat.size });
      }
    }
  }
  for (const folder of folders) {
    try {
      const stat = await fs.lstat(join(root, folder));
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (isDenied(folder)) continue;
    await walk(folder, 0);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, skipped };
}

function documentRecord(file, content, parsed, tokenizer) {
  const fm = parsed.frontmatter;
  const tags = Array.isArray(fm.tags) ? fm.tags.map(String) : typeof fm.tags === 'string' && fm.tags ? fm.tags.split(/[,\s]+/).filter(Boolean) : [];
  return {
    path: file.path, name: file.name, title: parsed.title,
    category: classify(file.path, fm),
    docType: fm.type ? String(fm.type) : null,
    status: fm.status ? String(fm.status) : null,
    tags, frontmatter: fm, links: parsed.links,
    contentHash: sha256(content), mtimeMs: file.mtimeMs, size: file.size,
    tokenCount: tokenizer.count(content)
  };
}

export function batches(items, { batchSize, batchTokens }) {
  const out = [];
  let current = [];
  let tokens = 0;
  for (const item of items) {
    if (current.length && (current.length >= batchSize || tokens + item.tokens > batchTokens)) { out.push(current); current = []; tokens = 0; }
    current.push(item);
    tokens += item.tokens;
  }
  if (current.length) out.push(current);
  return out;
}

export const costUsd = (tokens, pricePerMTok) => (tokens / 1_000_000) * pricePerMTok;

export async function runIndexer({
  config, store, tokenizer, provider = null, folder = '', full = false, embed = true, allowPaid = false,
  signal, log = () => {}, kind = 'update'
}) {
  const root = config.dataDir;
  const folders = resolveScope(config, folder);
  const scoped = folder ? folders[0] : '';
  const dims = provider?.dimensions || config.embedding.dimensions || 0;
  const { key, chunking } = indexKey(config, dims);
  const space = spaceKey(config.embedding, dims);
  const index = store.ensureIndex({ key, spaceKey: space, provider: config.embedding.provider, model: config.embedding.model, dimensions: dims, config: chunking });
  const owner = randomUUID();
  if (!store.acquireLease(LEASE, owner, LEASE_MS)) throw new Error('Un\'altra indicizzazione è già in corso.');
  const runId = store.startRun(kind, index.id);
  const stats = {
    index: key, scanned: 0, unchanged: 0, touched: 0, added: 0, updated: 0, moved: 0, deleted: 0, skipped: 0,
    chunks_written: 0, embed_requests: 0, embedded: 0, embed_tokens: 0, cost_usd: 0, pending_embeddings: 0, notices: []
  };
  try {
    const { files, skipped } = await scanFiles(root, folders, config);
    const allowedNow = makeDeny(config.deny);
    stats.scanned = files.length;
    const fileSet = new Set(files.map(f => f.path));
    const existing = new Map(store.documents(index.id).map(d => [d.path, d]));
    const inScope = path => (scoped ? within(path, scoped) : config.folders.some(f => within(path, cleanFolder(f))));
    // Documenti spariti dal disco: candidati a rinominazione prima di essere eliminati.
    const vanished = new Map();
    for (const doc of existing.values()) {
      if ((scoped ? within(doc.path, scoped) : true) && !fileSet.has(doc.path)) {
        if (!vanished.has(doc.content_hash)) vanished.set(doc.content_hash, []);
        vanished.get(doc.content_hash).push(doc);
      }
    }
    for (const s of skipped) { store.setSkipped(index.id, s.path, s.reason); stats.skipped++; }
    let processed = 0;
    for (const file of files) {
      if (signal?.aborted) throw signal.reason || new Error('Interrotto');
      if (++processed % 25 === 0) { await new Promise(r => setImmediate(r)); store.acquireLease(LEASE, owner, LEASE_MS); }
      const doc = existing.get(file.path);
      if (doc && !full && doc.mtime_ms === file.mtimeMs && doc.size === file.size) { stats.unchanged++; continue; }
      let content;
      try { content = await fs.readFile(join(root, file.path), 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      const hash = sha256(content);
      if (doc && !full && doc.content_hash === hash) { store.touchDocument(doc.id, file.mtimeMs, file.size); stats.touched++; continue; }
      if (containsSecret(content)) {
        store.setSkipped(index.id, file.path, 'possibile credenziale nel contenuto');
        if (doc) { store.deleteDocument(doc.id); stats.deleted++; }
        stats.skipped++;
        continue;
      }
      if (!doc && !full) {
        const candidates = vanished.get(hash);
        if (candidates?.length) {
          const from = candidates.shift();
          store.moveDocument(from.id, file.path, file.name, file.mtimeMs, file.size);
          store.clearSkipped(index.id, file.path);
          stats.moved++;
          continue;
        }
      }
      const parsed = chunkMarkdown(content, { filename: file.name, tokenizer, ...config.chunk, maxInputTokens: config.embedding.maxInputTokens });
      const record = documentRecord(file, content, parsed, tokenizer);
      const chunks = parsed.chunks.map(c => ({ ...c, embedHash: sha256(c.embedText) }));
      store.replaceDocument(index.id, record, chunks);
      stats.chunks_written += chunks.length;
      if (doc) stats.updated++; else stats.added++;
    }
    for (const docs of vanished.values()) {
      for (const doc of docs) { store.deleteDocument(doc.id); stats.deleted++; }
    }
    if (!scoped) {
      // Fuori dalle cartelle abilitate (per esempio dopo una modifica dell'allowlist) o ora in denylist.
      for (const doc of store.documents(index.id)) {
        if (!inScope(doc.path) || allowedNow(doc.path)) { store.deleteDocument(doc.id); stats.deleted++; }
      }
    }
    if (!scoped) store.pruneSkipped(index.id, path => fileSet.has(path) || skipped.some(s => s.path === path));

    const active = store.activeIndex();
    const retired = store.getIndexById(index.id).status === 'retired' && active?.id !== index.id;
    if (retired && kind !== 'reindex') {
      // Configurazione rimasta sul modello precedente: niente spesa su un indice già sostituito.
      stats.notices.push(`L'indice ${key} è stato sostituito da ${active.key}: aggiorna le variabili BRAIN_EMBEDDING_* oppure riattivalo con "activate".`);
    } else if (embed && provider) await embedPending({ config, store, provider, index, space, allowPaid, stats, runId, owner, signal, log });
    const after = store.stats(index.id);
    stats.pending_embeddings = after.pending_embeddings;
    store.updateIndex(index.id, { last_indexed_at: new Date().toISOString() });
    const complete = after.pending_embeddings === 0 && embed && provider;
    if (!active || active.id === index.id || (complete && (!retired || kind === 'reindex'))) {
      if (!active || active.id !== index.id) stats.notices.push(`Indice attivo: ${key}`);
      store.activate(index.id);
    } else if (active.id !== index.id) {
      stats.notices.push(`Indice ${key} in costruzione; resta attivo ${active.key} finché gli embedding non sono completi.`);
    }
    store.finishRun(runId, 'completed', stats);
    return stats;
  } catch (error) {
    store.finishRun(runId, 'failed', stats, error.message);
    error.stats = stats;
    throw error;
  } finally {
    store.releaseLease(LEASE, owner);
  }
}

async function embedPending({ config, store, provider, index, space, allowPaid, stats, runId, owner, signal, log }) {
  const missing = store.missingEmbeddings(index.id, space).map(row => ({ hash: row.embed_hash, text: row.embed_text, tokens: row.tokens }));
  if (!missing.length) return;
  const estimateTokens = missing.reduce((sum, m) => sum + m.tokens, 0);
  const estimate = costUsd(estimateTokens, provider.pricePerMTok);
  if (provider.paid && !allowPaid) {
    stats.notices.push(`Embedding non eseguiti: ${missing.length} frammenti (${estimateTokens} token, ~${estimate.toFixed(4)} USD) richiedono chiamate a pagamento non autorizzate.`);
    return;
  }
  const spent = store.spent('index').usd;
  if (provider.paid && spent + estimate > config.spendLimitUsd) {
    throw new BudgetError(`Limite di spesa superato: già spesi ${spent.toFixed(4)} USD, stima ${estimate.toFixed(4)} USD, limite ${config.spendLimitUsd.toFixed(2)} USD. Aumenta BRAIN_RAG_SPEND_LIMIT_USD per procedere.`);
  }
  log(`Embedding di ${missing.length} frammenti (${estimateTokens} token, stima ${estimate.toFixed(4)} USD)`);
  const queue = batches(missing, config.embedding);
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (!failure && next < queue.length) {
      const batch = queue[next++];
      const batchTokens = batch.reduce((s, m) => s + m.tokens, 0);
      if (provider.paid && store.spent('index').usd + costUsd(batchTokens, provider.pricePerMTok) > config.spendLimitUsd) {
        throw new BudgetError('Limite di spesa raggiunto durante l\'indicizzazione; i frammenti già elaborati restano salvati.');
      }
      const result = await embedWithRetry(provider, batch.map(m => m.text), {
        retries: config.embedding.retries, signal,
        onRetry: ({ attempt, delay, error }) => log(`Retry ${attempt} tra ${Math.round(delay)} ms: ${error.message}`)
      });
      stats.embed_requests++;
      let dims = store.getIndexById(index.id).dimensions;
      for (const vector of result.vectors) {
        if (!dims) { store.updateIndex(index.id, { dimensions: vector.length }); dims = vector.length; }
        if (vector.length !== dims) throw new Error(`Dimensioni incompatibili: il provider restituisce ${vector.length}, l'indice richiede ${dims}.`);
      }
      const tokens = result.tokens ?? batchTokens;
      const usd = costUsd(tokens, provider.pricePerMTok);
      store.tx(() => {
        batch.forEach((m, i) => store.putEmbedding(space, m.hash, normalize(result.vectors[i]), result.model));
        store.recordSpend({ provider: provider.id, model: provider.model, purpose: 'index', tokens, usd, runId });
      });
      if (result.model) store.updateIndex(index.id, { model_version: result.model });
      stats.embedded += batch.length;
      stats.embed_tokens += tokens;
      stats.cost_usd += usd;
      store.acquireLease(LEASE, owner, LEASE_MS);
    }
  };
  const workers = Array.from({ length: Math.min(config.embedding.concurrency, queue.length) }, () => worker().catch(error => { failure ||= error; }));
  await Promise.all(workers);
  if (failure) throw failure;
}
