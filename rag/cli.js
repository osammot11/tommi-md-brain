#!/usr/bin/env node
// Gestione dell'indice semantico da riga di comando. Esempi:
//   node rag/cli.js status
//   node rag/cli.js dry-run --folder "Sabri Suby"
//   node rag/cli.js update --confirm-spend
//   node rag/cli.js search "come costruire un'offerta irresistibile" --mode hybrid
// Le variabili d'ambiente sono le stesse del server (vedi docs/rag.md).
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { openStore } from './store.js';
import { getTokenizer, lazyTokenizer } from './tokenizer.js';
import { createProvider } from './providers.js';
import { runIndexer, resolveScope, scanFiles, costUsd } from './indexer.js';
import { createSearcher } from './search.js';
import { ragStatus } from './status.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [key, inline] = a.slice(2).split('=', 2);
      if (inline !== undefined) args[key] = inline;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) args[key] = argv[++i];
      else args[key] = true;
    } else args._.push(a);
  }
  return args;
}

const usage = `Uso: node rag/cli.js <comando> [opzioni]
  status                         Stato di indici, spesa, errori e prestazioni
  dry-run [--folder F]           Chunking e stima di token, spazio e costo senza chiamate API
  update [--folder F]            Aggiornamento incrementale (embedding solo con --confirm-spend se a pagamento)
  index [--folder F]             Rielabora tutti i documenti (riusa gli embedding in cache)
  reindex --provider P --model M [--dimensions D]
                                 Costruisce un nuovo indice; diventa attivo solo quando è completo
  activate <chiave>              Attiva un indice esistente e completo
  verify                         Verifica la coerenza tra file e indice
  rebuild [--purge]              Ricostruisce gli indici (con --purge elimina anche la cache degli embedding)
  drop-index <chiave>            Elimina un indice non attivo
  gc                             Elimina gli embedding non più referenziati
  search "<query>" [--mode M] [--folder F] [--limit N] [--context N] [--max-tokens N]
                 [--category source,canonical,sop,...] [--doc-type T] [--status S] [--tags a,b]
  bench [--file F] [--k N] [--modes existing,keyword,semantic,hybrid] [--out F]
Opzioni comuni: --no-embed, --confirm-spend, --json, --quiet`;

function print(value, args) {
  if (args.json || typeof value !== 'object') console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  else console.log(JSON.stringify(value, null, 2));
}

async function dryRun(config, args) {
  const tokenizer = getTokenizer(config.chunk.encoding);
  const memory = openStore('', { memory: true });
  const started = performance.now();
  const stats = await runIndexer({ config, store: memory, tokenizer, folder: args.folder || '', embed: false, kind: 'dry-run' });
  const index = memory.activeIndex();
  const s = memory.stats(index.id);
  const tokens = memory.db.prepare('SELECT token_count AS t, embed_token_count AS e FROM chunks').all();
  const sorted = tokens.map(r => r.t).sort((a, b) => a - b);
  const pct = p => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] || 0;
  const unique = memory.db.prepare('SELECT embed_hash, MIN(embed_token_count) AS t FROM chunks GROUP BY embed_hash').all();
  let cached = 0, cachedTokens = 0;
  const realFile = join(config.ragDir, 'index.sqlite');
  if (existsSync(realFile)) {
    const real = openStore(config.ragDir);
    const space = memory.activeIndex().space_key;
    for (const u of unique) if (real.hasEmbedding(space, u.embed_hash)) { cached++; cachedTokens += u.t; }
    real.close();
  }
  const embedTokens = unique.reduce((sum, u) => sum + u.t, 0);
  const dims = config.embedding.dimensions || 768;
  const textBytes = memory.sizeBytes();
  const vectorBytes = unique.length * (dims * 4 + 120);
  const folders = resolveScope(config, args.folder);
  const docTokens = memory.db.prepare('SELECT COALESCE(SUM(token_count), 0) AS t FROM documents').get().t;
  const result = {
    folders, index: index.key, tokenizer: config.chunk.encoding, chunking: index.config,
    documents: s.documents, skipped: memory.skipped(index.id),
    source_tokens: docTokens,
    chunks: s.chunks, unique_chunks: unique.length,
    chunk_tokens: { total: s.chunk_tokens, avg: Math.round(s.chunk_tokens / Math.max(1, s.chunks)), p50: pct(0.5), p90: pct(0.9), max: sorted[sorted.length - 1] || 0, min: sorted[0] || 0 },
    embed_tokens_total: embedTokens,
    overhead_vs_source: docTokens ? `${(((embedTokens - docTokens) / docTokens) * 100).toFixed(1)}%` : null,
    already_cached: { chunks: cached, tokens: cachedTokens },
    to_embed: { chunks: unique.length - cached, tokens: embedTokens - cachedTokens },
    estimated_cost_usd: Number(costUsd(embedTokens - cachedTokens, config.embedding.pricePerMTok).toFixed(6)),
    price_per_mtok: config.embedding.pricePerMTok,
    spend_limit_usd: config.spendLimitUsd,
    within_limit: costUsd(embedTokens - cachedTokens, config.embedding.pricePerMTok) <= config.spendLimitUsd,
    estimated_db_bytes: { text_and_fts: textBytes, vectors: vectorBytes, total: textBytes + vectorBytes, vector_matrix_ram: unique.length * dims * 4 },
    elapsed_ms: Math.round(performance.now() - started),
    api_calls: 0,
    notices: stats.notices
  };
  memory.close();
  return result;
}

async function verify(config, store) {
  const report = { ok: true, problems: [] };
  const problem = (msg) => { report.ok = false; report.problems.push(msg); };
  const index = store.activeIndex();
  if (!index) { problem('Nessun indice attivo.'); return report; }
  const { files } = await scanFiles(config.dataDir, resolveScope(config), config);
  const docs = new Map(store.documents(index.id).map(d => [d.path, d]));
  const skipped = new Set(store.skipped(index.id).map(s => s.path));
  for (const f of files) {
    const d = docs.get(f.path);
    if (!d && !skipped.has(f.path)) problem(`Non indicizzato: ${f.path}`);
    else if (d && (d.mtime_ms !== f.mtimeMs || d.size !== f.size)) problem(`Da aggiornare: ${f.path}`);
  }
  const onDisk = new Set(files.map(f => f.path));
  for (const path of docs.keys()) if (!onDisk.has(path)) problem(`Nell'indice ma non sul disco: ${path}`);
  const db = store.db;
  const mismatch = db.prepare('SELECT d.path FROM documents d WHERE d.index_id = ? AND d.chunk_count != (SELECT COUNT(*) FROM chunks c WHERE c.document_id = d.id)').all(index.id);
  for (const m of mismatch) problem(`Numero di frammenti incoerente: ${m.path}`);
  const ftsMissing = db.prepare('SELECT COUNT(*) AS n FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM chunks_fts f WHERE f.rowid = c.id)').get().n;
  const ftsOrphans = db.prepare('SELECT COUNT(*) AS n FROM chunks_fts f WHERE NOT EXISTS (SELECT 1 FROM chunks c WHERE c.id = f.rowid)').get().n;
  if (ftsMissing) problem(`${ftsMissing} frammenti senza voce full-text`);
  if (ftsOrphans) problem(`${ftsOrphans} voci full-text orfane`);
  try { db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check')"); } catch (e) { problem(`Integrità FTS: ${e.message}`); }
  const badDims = db.prepare('SELECT COUNT(*) AS n FROM embeddings WHERE space_key = ? AND dimensions != ?').get(index.space_key, index.dimensions).n;
  if (badDims) problem(`${badDims} vettori con dimensioni diverse dall'indice`);
  const integrity = db.prepare('PRAGMA integrity_check').get();
  if (Object.values(integrity)[0] !== 'ok') problem(`SQLite: ${Object.values(integrity)[0]}`);
  const stats = store.stats(index.id);
  report.index = index.key;
  report.stats = stats;
  if (stats.pending_embeddings) report.problems.push(`Avviso: ${stats.pending_embeddings} frammenti senza embedding (trovabili solo per parola chiave).`);
  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || args.help) { console.log(usage); return; }
  const overrides = {};
  if (command === 'reindex') {
    if (!args.provider || !args.model) throw new Error('reindex richiede --provider e --model');
    Object.assign(overrides, { provider: args.provider, model: args.model, dimensions: args.dimensions });
  }
  const config = loadConfig(process.env, overrides);
  const log = args.quiet ? () => {} : msg => console.error(msg);

  if (command === 'dry-run') return print(await dryRun(config, args), args);

  const store = openStore(config.ragDir);
  try {
    const withProvider = () => {
      if (args['no-embed']) return null;
      try { return createProvider(config.embedding); }
      catch (error) { log(`Embedding disattivati: ${error.message}`); return null; }
    };
    switch (command) {
      case 'status': return print(ragStatus(config, store), args);
      case 'update':
      case 'index':
      case 'reindex': {
        const tokenizer = lazyTokenizer(config.chunk.encoding);
        const stats = await runIndexer({
          config, store, tokenizer, provider: withProvider(), folder: args.folder || '',
          full: command === 'index', embed: !args['no-embed'], allowPaid: !!args['confirm-spend'], log, kind: command
        });
        return print(stats, args);
      }
      case 'activate': {
        const index = store.getIndex(args._[1]);
        if (!index) throw new Error('Indice non trovato');
        const s = store.stats(index.id);
        if (s.pending_embeddings && !args.force) throw new Error(`L'indice ha ${s.pending_embeddings} frammenti senza embedding; usa --force per attivarlo comunque.`);
        store.activate(index.id);
        return print({ active: index.key }, args);
      }
      case 'drop-index': {
        const index = store.getIndex(args._[1]);
        if (!index) throw new Error('Indice non trovato');
        if (index.active) throw new Error('Non posso eliminare l\'indice attivo.');
        store.dropIndex(index.id);
        return print({ dropped: index.key, embeddings_removed: store.gcEmbeddings() }, args);
      }
      case 'verify': {
        const report = await verify(config, store);
        print(report, args);
        if (!report.ok) process.exitCode = 2;
        return;
      }
      case 'gc': return print({ embeddings_removed: store.gcEmbeddings() }, args);
      case 'rebuild': {
        if (args.purge) {
          store.close();
          for (const suffix of ['', '-wal', '-shm']) rmSync(join(config.ragDir, 'index.sqlite') + suffix, { force: true });
          const fresh = openStore(config.ragDir);
          try {
            const stats = await runIndexer({ config, store: fresh, tokenizer: lazyTokenizer(config.chunk.encoding), provider: withProvider(), embed: !args['no-embed'], allowPaid: !!args['confirm-spend'], log, kind: 'rebuild' });
            return print(stats, args);
          } finally { fresh.close(); }
        }
        // Senza --purge gli embedding restano in cache: la ricostruzione non costa nuove chiamate.
        for (const index of store.listIndexes()) store.dropIndex(index.id);
        const stats = await runIndexer({ config, store, tokenizer: lazyTokenizer(config.chunk.encoding), provider: withProvider(), embed: !args['no-embed'], allowPaid: !!args['confirm-spend'], log, kind: 'rebuild' });
        return print(stats, args);
      }
      case 'search': {
        const searcher = createSearcher({ config, store });
        const query = args._.slice(1).join(' ');
        // Filtri sui metadati, come metadata_filters dello strumento MCP; valori multipli separati da virgola.
        const csv = value => (typeof value === 'string' ? value.split(',').map(v => v.trim()).filter(Boolean) : undefined);
        const metadata_filters = Object.fromEntries(Object.entries({
          category: csv(args.category), doc_type: csv(args['doc-type']), status: csv(args.status), tags: csv(args.tags)
        }).filter(([, v]) => v?.length));
        const result = await searcher.search({ query, mode: args.mode, folder: args.folder, limit: args.limit, include_context: args.context ? Number(args.context) : 0, max_total_tokens: args['max-tokens'], metadata_filters });
        if (args.json) return print(result, args);
        console.log(`mode=${result.mode_used} index=${result.index.key} ${result.took_ms} ms ~${result.estimated_tokens} token`);
        for (const n of result.notices) console.log(`! ${n}`);
        for (const r of result.results) console.log(`${r.rank}. [${r.category}] ${r.path}${r.section ? ` › ${r.section}` : ''}  (sem ${r.score.semantic_rank ?? '-'} / kw ${r.score.keyword_rank ?? '-'})\n   ${r.snippet.replace(/\s+/g, ' ').slice(0, 180)}`);
        return;
      }
      case 'bench': {
        const { runBenchmark } = await import('./bench.js');
        return print(await runBenchmark({ config, store, args }), args);
      }
      default:
        console.log(usage);
        process.exitCode = 1;
    }
  } finally {
    try { store.close(); } catch { /* già chiuso */ }
  }
}

main().catch(error => {
  console.error(`Errore: ${error.message}`);
  if (error.stats) console.error(JSON.stringify(error.stats));
  process.exitCode = 1;
});

