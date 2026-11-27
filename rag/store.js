// Archivio derivato su SQLite (modulo node:sqlite integrato in Node 22, nessun servizio aggiuntivo).
// Contiene solo dati ricostruibili dai file Markdown: eliminarlo non perde informazioni.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const SCHEMA_VERSION = 1;

const MIGRATIONS = [
  // v1
  `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS indexes (
    id INTEGER PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,
    space_key TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    model_version TEXT,
    config_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'building',
    active INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_indexed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS documents (
    id INTEGER PRIMARY KEY,
    index_id INTEGER NOT NULL REFERENCES indexes(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    doc_type TEXT,
    status TEXT,
    tags_json TEXT NOT NULL DEFAULT '[]',
    frontmatter_json TEXT NOT NULL DEFAULT '{}',
    links_json TEXT NOT NULL DEFAULT '[]',
    content_hash TEXT NOT NULL,
    mtime_ms INTEGER NOT NULL,
    size INTEGER NOT NULL,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    token_count INTEGER NOT NULL DEFAULT 0,
    indexed_at TEXT NOT NULL,
    UNIQUE (index_id, path)
  );
  CREATE INDEX IF NOT EXISTS documents_hash ON documents(index_id, content_hash);
  CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY,
    index_id INTEGER NOT NULL REFERENCES indexes(id) ON DELETE CASCADE,
    document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    ord INTEGER NOT NULL,
    heading_path_json TEXT NOT NULL,
    text TEXT NOT NULL,
    embed_text TEXT NOT NULL,
    embed_hash TEXT NOT NULL,
    token_count INTEGER NOT NULL,
    embed_token_count INTEGER NOT NULL,
    start_char INTEGER NOT NULL,
    end_char INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    UNIQUE (document_id, ord)
  );
  CREATE INDEX IF NOT EXISTS chunks_embed ON chunks(index_id, embed_hash);
  CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    title, headings, text, tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TABLE IF NOT EXISTS embeddings (
    space_key TEXT NOT NULL,
    embed_hash TEXT NOT NULL,
    dimensions INTEGER NOT NULL,
    vector BLOB NOT NULL,
    model_version TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (space_key, embed_hash)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS skipped (
    index_id INTEGER NOT NULL REFERENCES indexes(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    reason TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (index_id, path)
  );
  CREATE TABLE IF NOT EXISTS spend (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    purpose TEXT NOT NULL,
    tokens INTEGER NOT NULL,
    usd REAL NOT NULL,
    run_id TEXT
  );
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    index_id INTEGER,
    kind TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,
    stats_json TEXT NOT NULL DEFAULT '{}',
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS query_log (id INTEGER PRIMARY KEY, at TEXT NOT NULL, mode TEXT NOT NULL, ms REAL NOT NULL, results INTEGER NOT NULL);
  `
];

const now = () => new Date().toISOString();

export function openStore(ragDir, { memory = false } = {}) {
  if (!memory) mkdirSync(ragDir, { recursive: true, mode: 0o700 });
  const file = memory ? ':memory:' : join(ragDir, 'index.sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;');
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const current = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value || 0);
  if (current > SCHEMA_VERSION) throw new Error(`Indice creato da una versione più recente (schema ${current}).`);
  for (let v = current; v < SCHEMA_VERSION; v++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(v + 1));
    });
  }
  return createStore(db, file);
}

export function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = run(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

function createStore(db, file) {
  const q = sql => db.prepare(sql);
  const parse = (row, ...fields) => {
    if (!row) return row;
    const out = { ...row };
    for (const f of fields) out[f.replace(/_json$/, '')] = JSON.parse(row[f]);
    return out;
  };

  const store = {
    db, file,
    close: () => db.close(),
    // Contatore di generazione: il server ricarica la matrice dei vettori solo quando cambia.
    generation: () => q("SELECT value FROM meta WHERE key = 'generation'").get()?.value || '0',
    bump: () => q("INSERT INTO meta (key, value) VALUES ('generation', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`${Date.now()}-${randomUUID().slice(0, 8)}`),
    tx: run => transaction(db, run),
    sizeBytes() {
      if (file === ':memory:') {
        const { page_count, page_size } = { ...q('PRAGMA page_count').get(), ...q('PRAGMA page_size').get() };
        return page_count * page_size;
      }
      let total = 0;
      for (const suffix of ['', '-wal', '-shm']) { try { total += statSync(file + suffix).size; } catch { /* assente */ } }
      return total;
    },

    // --- indici ---
    getIndex: key => parse(q('SELECT * FROM indexes WHERE key = ?').get(key), 'config_json'),
    getIndexById: id => parse(q('SELECT * FROM indexes WHERE id = ?').get(id), 'config_json'),
    activeIndex: () => parse(q("SELECT * FROM indexes WHERE active = 1 AND status = 'ready'").get(), 'config_json'),
    listIndexes: () => q('SELECT * FROM indexes ORDER BY id').all().map(r => parse(r, 'config_json')),
    ensureIndex({ key, spaceKey, provider, model, dimensions, config }) {
      const existing = store.getIndex(key);
      if (existing) return existing;
      q('INSERT INTO indexes (key, space_key, provider, model, dimensions, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(key, spaceKey, provider, model, dimensions, JSON.stringify(config), now(), now());
      return store.getIndex(key);
    },
    updateIndex(id, fields) {
      const allowed = ['status', 'model_version', 'last_indexed_at', 'dimensions'];
      for (const [k, v] of Object.entries(fields)) {
        if (!allowed.includes(k)) throw new Error(`Campo indice non modificabile: ${k}`);
        q(`UPDATE indexes SET ${k} = ?, updated_at = ? WHERE id = ?`).run(v, now(), id);
      }
    },
    activate(id) {
      store.tx(() => {
        // L'indice sostituito viene ritirato: non torna attivo da solo, solo con un'attivazione esplicita.
        q("UPDATE indexes SET active = 0, status = 'retired', updated_at = ? WHERE active = 1 AND id != ?").run(now(), id);
        q("UPDATE indexes SET active = 1, status = 'ready', updated_at = ? WHERE id = ?").run(now(), id);
        store.bump();
      });
    },
    dropIndex(id) {
      store.tx(() => {
        q('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE index_id = ?)').run(id);
        q('DELETE FROM indexes WHERE id = ?').run(id);
        store.bump();
      });
    },

    // --- documenti e frammenti ---
    documents: indexId => q('SELECT id, path, content_hash, mtime_ms, size FROM documents WHERE index_id = ?').all(indexId),
    getDocument: (indexId, path) => parse(q('SELECT * FROM documents WHERE index_id = ? AND path = ?').get(indexId, path), 'tags_json', 'frontmatter_json', 'links_json'),
    touchDocument: (id, mtimeMs, size) => q('UPDATE documents SET mtime_ms = ?, size = ? WHERE id = ?').run(mtimeMs, size, id),
    moveDocument(id, path, name, mtimeMs, size) {
      store.tx(() => {
        q('UPDATE documents SET path = ?, name = ?, mtime_ms = ?, size = ?, indexed_at = ? WHERE id = ?').run(path, name, mtimeMs, size, now(), id);
        store.bump();
      });
    },
    deleteDocument(id) {
      store.tx(() => {
        q('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE document_id = ?)').run(id);
        q('DELETE FROM documents WHERE id = ?').run(id);
        store.bump();
      });
    },
    // Sostituisce documento e frammenti in un'unica transazione: l'indice non resta mai a metà.
    replaceDocument(indexId, doc, chunks) {
      return store.tx(() => {
        const existing = q('SELECT id FROM documents WHERE index_id = ? AND path = ?').get(indexId, doc.path);
        if (existing) {
          q('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE document_id = ?)').run(existing.id);
          q('DELETE FROM chunks WHERE document_id = ?').run(existing.id);
          q(`UPDATE documents SET name = ?, title = ?, category = ?, doc_type = ?, status = ?, tags_json = ?, frontmatter_json = ?, links_json = ?,
             content_hash = ?, mtime_ms = ?, size = ?, chunk_count = ?, token_count = ?, indexed_at = ? WHERE id = ?`)
            .run(doc.name, doc.title, doc.category, doc.docType, doc.status, JSON.stringify(doc.tags), JSON.stringify(doc.frontmatter), JSON.stringify(doc.links),
              doc.contentHash, doc.mtimeMs, doc.size, chunks.length, doc.tokenCount, now(), existing.id);
        } else {
          q(`INSERT INTO documents (index_id, path, name, title, category, doc_type, status, tags_json, frontmatter_json, links_json, content_hash, mtime_ms, size, chunk_count, token_count, indexed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(indexId, doc.path, doc.name, doc.title, doc.category, doc.docType, doc.status, JSON.stringify(doc.tags), JSON.stringify(doc.frontmatter), JSON.stringify(doc.links),
              doc.contentHash, doc.mtimeMs, doc.size, chunks.length, doc.tokenCount, now());
        }
        const documentId = existing?.id ?? q('SELECT id FROM documents WHERE index_id = ? AND path = ?').get(indexId, doc.path).id;
        const insert = q(`INSERT INTO chunks (index_id, document_id, ord, heading_path_json, text, embed_text, embed_hash, token_count, embed_token_count, start_char, end_char, start_line, end_line)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const fts = q('INSERT INTO chunks_fts (rowid, title, headings, text) VALUES (?, ?, ?, ?)');
        for (const c of chunks) {
          const { lastInsertRowid } = insert.run(indexId, documentId, c.ord, JSON.stringify(c.headingPath), c.text, c.embedText, c.embedHash, c.tokenCount, c.embedTokenCount, c.startChar, c.endChar, c.startLine, c.endLine);
          fts.run(lastInsertRowid, doc.title, c.headingPath.join(' > '), c.text);
        }
        q('DELETE FROM skipped WHERE index_id = ? AND path = ?').run(indexId, doc.path);
        store.bump();
        return documentId;
      });
    },
    setSkipped: (indexId, path, reason) => q('INSERT INTO skipped (index_id, path, reason, at) VALUES (?, ?, ?, ?) ON CONFLICT(index_id, path) DO UPDATE SET reason = excluded.reason, at = excluded.at').run(indexId, path, reason, now()),
    clearSkipped: (indexId, path) => q('DELETE FROM skipped WHERE index_id = ? AND path = ?').run(indexId, path),
    skipped: indexId => q('SELECT path, reason, at FROM skipped WHERE index_id = ? ORDER BY path').all(indexId),
    pruneSkipped: (indexId, keep) => {
      for (const row of q('SELECT path FROM skipped WHERE index_id = ?').all(indexId)) if (!keep(row.path)) store.clearSkipped(indexId, row.path);
    },

    // --- embeddings (cache condivisa tra indici dello stesso spazio vettoriale) ---
    missingEmbeddings: (indexId, spaceKey) => q(`SELECT c.embed_hash AS embed_hash, MIN(c.embed_text) AS embed_text, MIN(c.embed_token_count) AS tokens
        FROM chunks c LEFT JOIN embeddings e ON e.space_key = ? AND e.embed_hash = c.embed_hash
        WHERE c.index_id = ? AND e.embed_hash IS NULL GROUP BY c.embed_hash ORDER BY MIN(c.id)`).all(spaceKey, indexId),
    putEmbedding(spaceKey, hash, vector, modelVersion) {
      q('INSERT INTO embeddings (space_key, embed_hash, dimensions, vector, model_version, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(spaceKey, hash, vector.length, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), modelVersion, now());
      store.bump();
    },
    hasEmbedding: (spaceKey, hash) => !!q('SELECT 1 FROM embeddings WHERE space_key = ? AND embed_hash = ?').get(spaceKey, hash),
    // Elimina i vettori non più referenziati da alcun indice.
    gcEmbeddings: () => q(`DELETE FROM embeddings WHERE NOT EXISTS (
        SELECT 1 FROM chunks c JOIN indexes i ON i.id = c.index_id WHERE c.embed_hash = embeddings.embed_hash AND i.space_key = embeddings.space_key)`).run().changes,

    // --- registro della spesa (persistente: il limite vale anche tra riavvii ed esecuzioni CLI) ---
    recordSpend: ({ provider, model, purpose, tokens, usd, runId }) => q('INSERT INTO spend (at, provider, model, purpose, tokens, usd, run_id) VALUES (?, ?, ?, ?, ?, ?, ?)').run(now(), provider, model, purpose, tokens, usd, runId ?? null),
    spent(purpose, since) {
      const row = since
        ? q('SELECT COALESCE(SUM(usd), 0) AS usd, COALESCE(SUM(tokens), 0) AS tokens FROM spend WHERE purpose = ? AND at >= ?').get(purpose, since)
        : q('SELECT COALESCE(SUM(usd), 0) AS usd, COALESCE(SUM(tokens), 0) AS tokens FROM spend WHERE purpose = ?').get(purpose);
      return { usd: row.usd, tokens: row.tokens };
    },

    // --- esecuzioni e lease ---
    startRun(kind, indexId) {
      const id = randomUUID();
      q("INSERT INTO runs (id, index_id, kind, started_at, status) VALUES (?, ?, ?, ?, 'running')").run(id, indexId ?? null, kind, now());
      return id;
    },
    finishRun(id, status, stats, error) {
      q('UPDATE runs SET finished_at = ?, status = ?, stats_json = ?, error = ? WHERE id = ?').run(now(), status, JSON.stringify(stats || {}), error ? String(error).slice(0, 500) : null, id);
    },
    lastRuns: (limit = 5) => q('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(limit).map(r => parse(r, 'stats_json')),
    acquireLease(name, owner, ttlMs) {
      const at = Date.now();
      return store.tx(() => {
        const row = q('SELECT owner, expires_at FROM leases WHERE name = ?').get(name);
        if (row && row.owner !== owner && row.expires_at > at) return false;
        q('INSERT INTO leases (name, owner, expires_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at').run(name, owner, at + ttlMs);
        return true;
      });
    },
    releaseLease: (name, owner) => q('DELETE FROM leases WHERE name = ? AND owner = ?').run(name, owner),
    leaseHolder: name => q('SELECT owner, expires_at FROM leases WHERE name = ? AND expires_at > ?').get(name, Date.now()),

    logQuery(mode, ms, results) {
      q('INSERT INTO query_log (at, mode, ms, results) VALUES (?, ?, ?, ?)').run(now(), mode, ms, results);
      q('DELETE FROM query_log WHERE id <= (SELECT MAX(id) - 1000 FROM query_log)').run();
    },
    queryStats: () => q('SELECT mode, COUNT(*) AS count, AVG(ms) AS avg_ms, MAX(ms) AS max_ms FROM query_log GROUP BY mode').all(),

    stats(indexId) {
      const row = q(`SELECT (SELECT COUNT(*) FROM documents WHERE index_id = ?) AS documents,
        (SELECT COUNT(*) FROM chunks WHERE index_id = ?) AS chunks,
        (SELECT COALESCE(SUM(token_count), 0) FROM chunks WHERE index_id = ?) AS chunk_tokens,
        (SELECT COALESCE(SUM(embed_token_count), 0) FROM chunks WHERE index_id = ?) AS embed_tokens,
        (SELECT COUNT(DISTINCT embed_hash) FROM chunks WHERE index_id = ?) AS unique_chunks`).get(indexId, indexId, indexId, indexId, indexId);
      const index = store.getIndexById(indexId);
      const embedded = index ? q(`SELECT COUNT(DISTINCT c.embed_hash) AS n FROM chunks c JOIN embeddings e ON e.space_key = ? AND e.embed_hash = c.embed_hash WHERE c.index_id = ?`).get(index.space_key, indexId).n : 0;
      return { ...row, embedded_chunks: embedded, pending_embeddings: row.unique_chunks - embedded };
    }
  };
  return store;
}
