import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rename, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, indexKey } from '../rag/config.js';
import { openStore } from '../rag/store.js';
import { getTokenizer } from '../rag/tokenizer.js';
import { chunkMarkdown } from '../rag/chunker.js';
import { parseFrontmatter, classify, containsSecret, extractLinks } from '../rag/markdown.js';
import { createProvider, embedWithRetry, ProviderError } from '../rag/providers.js';
import { runIndexer, BudgetError, resolveScope } from '../rag/indexer.js';
import { createSearcher, ftsQuery, parseParams } from '../rag/search.js';

const tokenizer = getTokenizer('cl100k_base');

async function setup(extraEnv = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'brain-rag-data-'));
  const ragDir = await mkdtemp(join(tmpdir(), 'brain-rag-index-'));
  await mkdir(join(dataDir, 'Notes', 'Sub'), { recursive: true });
  await mkdir(join(dataDir, 'Private'), { recursive: true });
  await mkdir(join(dataDir, 'Notes Extra'), { recursive: true });
  const env = {
    BRAIN_DATA_DIR: dataDir, BRAIN_RAG_DIR: ragDir, BRAIN_RAG_FOLDERS: 'Notes,Notes Extra',
    BRAIN_EMBEDDING_PROVIDER: 'mock', BRAIN_EMBEDDING_DIMENSIONS: '64', BRAIN_RAG_CHUNK_TOKENS: '80', BRAIN_EMBEDDING_BATCH_SIZE: '4',
    ...extraEnv
  };
  const config = loadConfig(env);
  const store = openStore(ragDir);
  return { dataDir, ragDir, env, config, store, cleanup: async () => { store.close(); await rm(dataDir, { recursive: true, force: true }); await rm(ragDir, { recursive: true, force: true }); } };
}

// Provider di test che conta testi e chiamate e può fallire su richiesta.
function countingProvider(config, { failAfter = Infinity, paid = false, price = 0, returnDims } = {}) {
  const base = createProvider({ ...config.embedding, ...(returnDims ? { dimensions: returnDims } : {}) });
  const provider = {
    ...base, dimensions: config.embedding.dimensions, paid, pricePerMTok: price, calls: 0, texts: 0,
    async embed(texts) {
      if (provider.calls >= failAfter) throw new ProviderError('guasto simulato', { retryable: false, status: 400 });
      provider.calls++;
      provider.texts += texts.length;
      return base.embed.call(base, texts);
    }
  };
  return provider;
}

const longNote = (topic, n = 12) => `---\ntype: SOP\ntags: [test, ${topic}]\n---\n# ${topic} guide\n\n` +
  Array.from({ length: n }, (_, i) => `## Step ${i + 1}\n\nThis paragraph explains ${topic} step ${i + 1} in detail with practical advice about offers, funnels and copy that converts cold traffic.`).join('\n\n');

test('frontmatter, titolo, collegamenti, categoria e segreti', () => {
  const { data, body } = parseFrontmatter('---\ntype: source\ntags: [a, b]\nlist:\n  - x\n  - y\nstatus: canonical\n---\n# Title\nText [[Other Note|alias]] and [x](Folder/Note.md)');
  assert.equal(data.type, 'source');
  assert.deepEqual(data.tags, ['a', 'b']);
  assert.deepEqual(data.list, ['x', 'y']);
  assert.match(body, /^# Title/);
  assert.deepEqual(extractLinks(body), ['Other Note', 'Folder/Note']);
  assert.equal(classify('Sabri Suby/90 - SOURCES/SOURCE - X.md', {}), 'source');
  assert.equal(classify('Sabri Suby/10 - SOPs/SOP - X.md', {}), 'sop');
  assert.equal(classify('Sabri Suby/AI - How to Use.md', {}), 'ai_instructions');
  assert.equal(classify('Sabri Suby/99 - OUTPUTS/Audit.md', {}), 'output');
  assert.equal(classify('Sabri Suby/20 - CASE STUDIES/CASE STUDY - X.md', {}), 'case_study');
  assert.equal(classify('X/Concept.md', { type: 'framework' }), 'canonical');
  assert.ok(containsSecret('OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456'));
  assert.ok(containsSecret('password: SuperSecretValue123456'));
  assert.ok(!containsSecret('La password del Wi-Fi si chiede alla reception.'));
});

test('chunking strutturale: sezioni, tabelle, codice, overlap e offset', () => {
  const short = chunkMarkdown('# Breve\n\nUna nota corta.', { tokenizer, targetTokens: 512 });
  assert.equal(short.chunks.length, 1);
  assert.equal(short.title, 'Breve');

  const rows = Array.from({ length: 60 }, (_, i) => `| riga ${i} | valore ${i * 7} | descrizione della riga numero ${i} |`).join('\n');
  const code = '```js\n' + Array.from({ length: 80 }, (_, i) => `const value${i} = compute(${i}); // commento ${i}`).join('\n') + '\n```';
  const paragraph = Array.from({ length: 40 }, (_, i) => `Questa è la frase numero ${i} che parla di offerte e funnel.`).join(' ');
  const content = `---\ntitle: Documento di prova\n---\n# Documento\n\n## Tabella\n\n| Colonna A | Colonna B | Colonna C |\n|---|---|---|\n${rows}\n\n## Codice\n\n${code}\n\n## Testo\n\n${paragraph}\n`;
  const result = chunkMarkdown(content, { tokenizer, targetTokens: 200, overlap: 0.15 });
  assert.equal(result.title, 'Documento di prova');
  assert.ok(result.chunks.length > 4);
  for (const chunk of result.chunks) assert.ok(chunk.tokenCount <= 260, `frammento troppo grande: ${chunk.tokenCount}`);
  const tableChunks = result.chunks.filter(c => c.text.includes('| riga'));
  assert.ok(tableChunks.length > 1);
  for (const c of tableChunks) assert.match(c.text, /\| Colonna A \| Colonna B \| Colonna C \|\n\|---\|---\|---\|/, 'ogni parte della tabella ripete l\'intestazione');
  const codeChunks = result.chunks.filter(c => c.text.includes('const value'));
  for (const c of codeChunks) { assert.match(c.text, /```js/); assert.equal((c.text.match(/```/g) || []).length % 2, 0, 'blocchi di codice chiusi'); }
  assert.deepEqual(result.chunks.find(c => c.text.includes('| riga')).headingPath, ['Documento', 'Tabella']);
  const textChunks = result.chunks.filter(c => c.text.includes('frase numero'));
  assert.ok(textChunks.length > 1);
  assert.ok(textChunks.slice(1).some(c => c.overlapTokens > 0), 'i tagli per dimensione hanno overlap');
  assert.ok(result.chunks.every(c => c.embedText.startsWith('Title: Documento di prova')));
  const first = result.chunks[0];
  assert.equal(content.slice(first.startChar, first.startChar + 10), first.text.slice(0, 10));
  assert.ok(first.startLine >= 4);
});

test('query full-text sicura contro operatori FTS5', () => {
  assert.equal(ftsQuery('HVCO: $1-to-$1'), '"hvco" OR "1"');
  assert.equal(ftsQuery('"quoted" AND NEAR(x)'), '"quoted" OR "near"');
  assert.throws(() => parseParams({ query: 'x' }), /2 e 1000/);
  assert.throws(() => parseParams({ query: 'ciao', folder: '../etc' }), /Cartella non valida/);
  assert.throws(() => parseParams({ query: 'ciao', mode: 'magic' }), /mode/);
});

test('indicizzazione incrementale: creazione, invarianza, modifica, rinomina, eliminazione', async () => {
  const ctx = await setup();
  try {
    const { config, store, dataDir } = ctx;
    await writeFile(join(dataDir, 'Notes', 'Offer.md'), longNote('offer'));
    await writeFile(join(dataDir, 'Notes', 'Sub', 'Funnel.md'), longNote('funnel'));
    await writeFile(join(dataDir, 'Notes', 'Secret.md'), '# Chiavi\n\nOPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    await writeFile(join(dataDir, 'Notes', 'credenziali server.md'), '# niente');
    await writeFile(join(dataDir, 'Private', 'Diary.md'), '# Diario privato');
    let provider = countingProvider(config);
    let stats = await runIndexer({ config, store, tokenizer, provider });
    assert.equal(stats.added, 2);
    assert.equal(stats.skipped, 2, 'segreto e denylist esclusi');
    assert.equal(stats.pending_embeddings, 0);
    const firstTexts = provider.texts;
    assert.ok(firstTexts > 2);
    const index = store.activeIndex();
    assert.ok(!store.getDocument(index.id, 'Private/Diary.md'), 'cartella non abilitata mai indicizzata');
    assert.deepEqual(store.skipped(index.id).map(s => s.path).sort(), ['Notes/Secret.md', 'Notes/credenziali server.md']);
    assert.equal(store.getDocument(index.id, 'Notes/Offer.md').category, 'sop');

    provider = countingProvider(config);
    stats = await runIndexer({ config, store, tokenizer, provider });
    assert.equal(stats.unchanged, 2);
    assert.equal(provider.calls, 0, 'nessuna chiamata per contenuti invariati');

    // Stesso contenuto con mtime diverso: solo aggiornamento dei metadati.
    const future = new Date(Date.now() + 60_000);
    await utimes(join(dataDir, 'Notes', 'Offer.md'), future, future);
    stats = await runIndexer({ config, store, tokenizer, provider });
    assert.equal(stats.touched, 1);
    assert.equal(provider.calls, 0);

    // Modifica di una sola sezione: si rigenerano solo i frammenti cambiati.
    const changed = longNote('offer').replace('offer step 12 in detail', 'offer step 12 with a brand new risk reversal guarantee');
    await writeFile(join(dataDir, 'Notes', 'Offer.md'), changed);
    stats = await runIndexer({ config, store, tokenizer, provider });
    assert.equal(stats.updated, 1);
    assert.ok(provider.texts >= 1 && provider.texts < firstTexts / 2, `riembedding parziale (${provider.texts})`);

    // Rinomina e spostamento: nessun nuovo embedding.
    provider = countingProvider(config);
    await rename(join(dataDir, 'Notes', 'Sub', 'Funnel.md'), join(dataDir, 'Notes', 'Funnel moved.md'));
    stats = await runIndexer({ config, store, tokenizer, provider });
    assert.equal(stats.moved, 1);
    assert.equal(stats.deleted, 0);
    assert.equal(provider.calls, 0);
    assert.ok(store.getDocument(index.id, 'Notes/Funnel moved.md'));
    assert.ok(!store.getDocument(index.id, 'Notes/Sub/Funnel.md'));

    // Eliminazione.
    await rm(join(dataDir, 'Notes', 'Funnel moved.md'));
    stats = await runIndexer({ config, store, tokenizer, provider });
    assert.equal(stats.deleted, 1);
    assert.equal(store.stats(index.id).documents, 1);
    assert.ok(store.gcEmbeddings() > 0, 'i vettori obsoleti si possono eliminare');

    // Una cartella tolta dall'allowlist viene rimossa dall'indice.
    const narrowed = loadConfig({ ...ctx.env, BRAIN_RAG_FOLDERS: 'Notes Extra' });
    stats = await runIndexer({ config: narrowed, store, tokenizer, provider, embed: false });
    assert.equal(store.stats(index.id).documents, 0);
  } finally { await ctx.cleanup(); }
});

test('allowlist, path traversal e cartelle con prefisso simile', async () => {
  const ctx = await setup();
  try {
    assert.throws(() => resolveScope(ctx.config, 'Private'), /non è abilitata/);
    assert.throws(() => resolveScope(ctx.config, '../Notes'), /Cartella non valida/);
    assert.throws(() => resolveScope(ctx.config, 'Notes/../Private'), /Cartella non valida/);
    assert.deepEqual(resolveScope(ctx.config, 'Notes/Sub'), ['Notes/Sub']);
    assert.throws(() => resolveScope(loadConfig({ ...ctx.env, BRAIN_RAG_FOLDERS: '' })), /Nessuna cartella/);

    await writeFile(join(ctx.dataDir, 'Notes', 'A.md'), '# Alpha\n\nrisk reversal guarantee');
    await writeFile(join(ctx.dataDir, 'Notes Extra', 'B.md'), '# Beta\n\nrisk reversal guarantee');
    await runIndexer({ config: ctx.config, store: ctx.store, tokenizer, provider: countingProvider(ctx.config) });
    const searcher = createSearcher({ config: ctx.config, store: ctx.store });
    const scoped = await searcher.search({ query: 'risk reversal', folder: 'Notes' });
    assert.deepEqual(scoped.results.map(r => r.path), ['Notes/A.md'], '"Notes" non include "Notes Extra"');
    const all = await searcher.search({ query: 'risk reversal' });
    assert.equal(all.results.length, 2);
  } finally { await ctx.cleanup(); }
});

test('ripresa dopo un errore del provider e retry con backoff', async () => {
  const ctx = await setup();
  try {
    const { config, store, dataDir } = ctx;
    for (const t of ['offer', 'funnel', 'copy']) await writeFile(join(dataDir, 'Notes', `${t}.md`), longNote(t));
    const failing = countingProvider(config, { failAfter: 1 });
    await assert.rejects(runIndexer({ config, store, tokenizer, provider: failing }), /guasto simulato/);
    const index = store.getIndex(indexKey(config).key);
    const partial = store.stats(index.id);
    assert.equal(partial.embedded_chunks, 4, 'il primo batch resta salvato');
    assert.ok(partial.pending_embeddings > 0);
    assert.ok(store.lastRuns(1)[0].status === 'failed');
    const resumed = countingProvider(config);
    const stats = await runIndexer({ config, store, tokenizer, provider: resumed });
    assert.equal(resumed.texts, partial.pending_embeddings, 'si riprende solo dal lavoro mancante');
    assert.equal(stats.pending_embeddings, 0);

    let attempts = 0;
    const flaky = { embed: async () => { attempts++; if (attempts < 3) throw new ProviderError('rate limit', { retryable: true, status: 429, retryAfterMs: 1 }); return { vectors: [[1]], tokens: 1 }; } };
    const retries = [];
    await embedWithRetry(flaky, ['x'], { retries: 5, onRetry: r => retries.push(r.delay) });
    assert.equal(attempts, 3);
    assert.deepEqual(retries, [1, 1], 'Retry-After rispettato');
    const fatal = { embed: async () => { attempts++; throw new ProviderError('unauthorized', { retryable: false, status: 401 }); } };
    attempts = 0;
    await assert.rejects(embedWithRetry(fatal, ['x'], { retries: 5 }), /unauthorized/);
    assert.equal(attempts, 1, 'errori non recuperabili senza retry');
  } finally { await ctx.cleanup(); }
});

test('provider OpenAI: richiesta, versione del modello e gestione errori', async () => {
  const calls = [];
  const responses = [
    new Response(JSON.stringify({ error: { message: 'Rate limit' } }), { status: 429, headers: { 'retry-after-ms': '5' } }),
    new Response(JSON.stringify({ model: 'text-embedding-3-small-2024', data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }], usage: { total_tokens: 7 } }), { status: 200 })
  ];
  const fetch = async (url, init) => { calls.push({ url, init }); return responses.shift(); };
  const config = loadConfig({ BRAIN_EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test-key' });
  const provider = createProvider(config.embedding, { fetch });
  assert.equal(provider.paid, true);
  const result = await embedWithRetry(provider, ['a', 'b'], { retries: 2 });
  assert.equal(calls.length, 2);
  const body = JSON.parse(calls[1].init.body);
  assert.deepEqual(body, { model: 'text-embedding-3-small', input: ['a', 'b'], encoding_format: 'float', dimensions: 1536 });
  assert.equal(calls[1].init.headers.Authorization, 'Bearer sk-test-key');
  assert.deepEqual(result.vectors, [[1, 0], [0, 1]], 'ordinati per index');
  assert.equal(result.model, 'text-embedding-3-small-2024');
  assert.equal(result.tokens, 7);
  const denied = createProvider(config.embedding, { fetch: async () => new Response(JSON.stringify({ error: { message: 'Incorrect API key' } }), { status: 401 }) });
  await assert.rejects(denied.embed(['x']), error => error.retryable === false && error.status === 401 && !error.message.includes('sk-test-key'));
  assert.throws(() => createProvider({ ...config.embedding, openaiApiKey: '' }), /Chiave OpenAI assente/);
  assert.throws(() => loadConfig({ BRAIN_EMBEDDING_PROVIDER: 'openai', BRAIN_EMBEDDING_MODEL: 'text-embedding-3-large' }), /PRICE_PER_MTOK/);
  const ollama = createProvider(loadConfig({ BRAIN_EMBEDDING_PROVIDER: 'ollama' }).embedding, { fetch: async (url, init) => { assert.match(url, /\/api\/embed$/); return new Response(JSON.stringify({ embeddings: JSON.parse(init.body).input.map(() => [0.5, 0.5, 0]), model: 'nomic-embed-text' })); } });
  assert.equal(ollama.paid, false);
  assert.equal((await ollama.embed(['x', 'y'])).vectors.length, 2);
});

test('limite di spesa persistente e chiamate a pagamento solo se autorizzate', async () => {
  const ctx = await setup({ BRAIN_RAG_SPEND_LIMIT_USD: '0.10' });
  try {
    const { config, store, dataDir } = ctx;
    await writeFile(join(dataDir, 'Notes', 'Offer.md'), longNote('offer'));
    const paid = countingProvider(config, { paid: true, price: 0.02 });
    const notAllowed = await runIndexer({ config, store, tokenizer, provider: paid });
    assert.equal(paid.calls, 0);
    assert.match(notAllowed.notices.join(' '), /non autorizzate/);
    const expensive = countingProvider(config, { paid: true, price: 1_000_000 });
    await assert.rejects(runIndexer({ config, store, tokenizer, provider: expensive, allowPaid: true }), BudgetError);
    assert.equal(expensive.calls, 0, 'nessuna chiamata oltre il limite');
    const ok = await runIndexer({ config, store, tokenizer, provider: paid, allowPaid: true });
    assert.ok(ok.cost_usd > 0 && ok.cost_usd < 0.10);
    assert.ok(store.spent('index').usd > 0, 'spesa registrata nel database');
    // Il registro sopravvive alla riapertura del database.
    store.close();
    const reopened = openStore(ctx.ragDir);
    assert.ok(reopened.spent('index').usd > 0);
    ctx.store = reopened;
    ctx.cleanup = (orig => async () => { reopened.close(); await rm(dataDir, { recursive: true, force: true }); await rm(ctx.ragDir, { recursive: true, force: true }); })();
  } finally { await ctx.cleanup(); }
});

test('indici di modelli diversi coesistono, non si mescolano e si cambiano senza interruzione', async () => {
  const ctx = await setup();
  try {
    const { config, store, dataDir, env } = ctx;
    await writeFile(join(dataDir, 'Notes', 'Offer.md'), longNote('offer'));
    await runIndexer({ config, store, tokenizer, provider: countingProvider(config) });
    const first = store.activeIndex();
    const other = loadConfig({ ...env, BRAIN_EMBEDDING_MODEL: 'mock-other', BRAIN_EMBEDDING_DIMENSIONS: '32' });
    // Indice nuovo senza embedding: quello attivo resta in servizio.
    await runIndexer({ config: other, store, tokenizer, provider: null, embed: false, kind: 'reindex' });
    assert.equal(store.activeIndex().key, first.key);
    const stats = await runIndexer({ config: other, store, tokenizer, provider: countingProvider(other), kind: 'reindex' });
    assert.equal(stats.pending_embeddings, 0);
    const second = store.activeIndex();
    assert.notEqual(second.key, first.key);
    assert.equal(second.dimensions, 32);
    assert.equal(store.listIndexes().length, 2);
    // Un aggiornamento con la vecchia configurazione non riattiva l'indice sostituito e non spende.
    const stale = countingProvider(config);
    await writeFile(join(dataDir, 'Notes', 'Later.md'), '# Più tardi\n\nuna nota aggiunta dopo il cambio di modello');
    const staleRun = await runIndexer({ config, store, tokenizer, provider: stale });
    assert.equal(store.activeIndex().key, second.key, 'il nuovo indice resta attivo');
    assert.equal(stale.calls, 0, 'nessun embedding per l\'indice ritirato');
    assert.match(staleRun.notices.join(' '), /sostituito/);
    assert.equal(store.getIndex(first.key).status, 'retired');
    await runIndexer({ config: other, store, tokenizer, provider: countingProvider(other) });
    const searcher = createSearcher({ config: other, store });
    const matrix = searcher.loadMatrix(second);
    assert.equal(matrix.dims, 32, 'solo i vettori dello spazio dell\'indice attivo');
    const res = await searcher.search({ query: 'offer step', mode: 'semantic' });
    assert.equal(res.mode_used, 'semantic');
    assert.equal(res.index.model, 'mock-other');

    // Un provider che restituisce dimensioni diverse viene rifiutato.
    const wrong = countingProvider(other, { returnDims: 16 });
    await writeFile(join(dataDir, 'Notes', 'New.md'), '# Nuova\n\ncontenuto mai visto prima');
    await assert.rejects(runIndexer({ config: other, store, tokenizer, provider: wrong }), /Dimensioni incompatibili/);
  } finally { await ctx.cleanup(); }
});

test('ricerca ibrida: RRF, deduplicazione, contesto, filtri e limite di token', async () => {
  const ctx = await setup();
  try {
    const { config, store, dataDir } = ctx;
    await writeFile(join(dataDir, 'Notes', 'Offer.md'), longNote('offer', 20));
    await writeFile(join(dataDir, 'Notes', 'Sub', 'Funnel.md'), longNote('funnel', 20).replace('type: SOP', 'type: source'));
    await runIndexer({ config, store, tokenizer, provider: countingProvider(config) });
    const searcher = createSearcher({ config, store });
    const hybrid = await searcher.search({ query: 'offer step 3 practical advice', limit: 10 });
    assert.equal(hybrid.mode_used, 'hybrid');
    assert.ok(hybrid.results.length > 0);
    const r = hybrid.results[0];
    for (const field of ['path', 'title', 'section', 'snippet', 'score', 'read', 'category']) assert.ok(field in r, field);
    assert.equal(r.read.tool, 'read_file');
    assert.ok(r.score.semantic_rank || r.score.keyword_rank);
    const counts = {};
    for (const x of hybrid.results) counts[x.path] = (counts[x.path] || 0) + 1;
    assert.ok(Object.values(counts).every(n => n <= 2), 'al massimo 2 frammenti per documento');
    const sop = await searcher.search({ query: 'step practical advice', metadata_filters: { category: 'source' } });
    assert.ok(sop.results.length && sop.results.every(x => x.path === 'Notes/Sub/Funnel.md'));
    const tagged = await searcher.search({ query: 'step practical advice', metadata_filters: { tags: ['funnel'] } });
    assert.ok(tagged.results.every(x => x.path === 'Notes/Sub/Funnel.md'));
    const withContext = await searcher.search({ query: 'offer step 10', include_context: 1, limit: 1, mode: 'keyword' });
    assert.ok(withContext.results[0].context_before || withContext.results[0].context_after);
    const small = await searcher.search({ query: 'offer funnel step practical advice', limit: 25, max_total_tokens: 400, include_context: 2 });
    assert.ok(small.estimated_tokens <= 400, `token ${small.estimated_tokens}`);
    assert.equal(small.truncated, true);
    // Pesi RRF: con peso keyword 0 l'ibrida segue la classifica semantica.
    assert.deepEqual(hybrid.fusion, { semantic_weight: 1, keyword_weight: 0.3, k: 60 });
    const q = { query: 'funnel step 7 cold traffic', limit: 10, per_document: 10 };
    const semanticOnly = await searcher.search({ ...q, mode: 'semantic' });
    const zero = await searcher.search({ ...q, mode: 'hybrid' }, { keywordWeight: 0 });
    assert.deepEqual(zero.results.map(x => x.chunk.ord + x.path), semanticOnly.results.map(x => x.chunk.ord + x.path));
    const heavy = await searcher.search({ ...q, mode: 'hybrid' }, { keywordWeight: 5 });
    assert.equal(heavy.fusion.keyword_weight, 5);
    assert.ok(loadConfig({ ...ctx.env, BRAIN_RAG_KEYWORD_WEIGHT: '0.5' }).search.keywordWeight === 0.5);
    const keyword = await searcher.search({ query: 'NEAR AND "' + 'offer', mode: 'keyword' });
    assert.equal(keyword.mode_used, 'keyword');
    await assert.rejects(searcher.search({ query: 'ciao', metadata_filters: { frontmatter: { 'x\') OR 1=1 --': 'y' } } }), /non valida/);
    assert.ok(store.queryStats().length > 0);
  } finally { await ctx.cleanup(); }
});
