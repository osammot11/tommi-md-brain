// Benchmark di retrieval a livello di documento: precision@k, recall@k, MRR, hit@k, latenza, token.
// Modalità: existing (ricerca testuale attuale di Brain, riprodotta fedelmente), keyword (BM25),
// semantic (solo vettori), hybrid (RRF). Le fonti attese sono definite nel file del dataset.
import { promises as fs } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSearcher } from './search.js';
import { estimateTokens } from './tokenizer.js';

const textExtensions = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv', '.html', '.css', '.js', '.ts', '.xml', '.svg']);

// Copia dell'algoritmo di /api/search in server.js: sottostringa dell'intera query nei nomi e nei contenuti.
async function existingSearch(root, query) {
  const results = [];
  const needle = query.toLocaleLowerCase('it');
  async function list(relative) {
    const dirents = (await fs.readdir(join(root, relative), { withFileTypes: true })).filter(d => !d.name.startsWith('.') && (d.isDirectory() || d.isFile()));
    const entries = await Promise.all(dirents.map(async d => {
      const path = relative ? `${relative}/${d.name}` : d.name;
      const stat = await fs.stat(join(root, path));
      return { name: d.name, path, type: d.isDirectory() ? 'folder' : 'file', size: stat.size, editable: d.isFile() && textExtensions.has(extname(d.name).toLowerCase()) };
    }));
    return entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'it', { sensitivity: 'base' }) : a.type === 'folder' ? -1 : 1));
  }
  async function walk(relative, depth) {
    if (depth > 20 || results.length >= 100) return;
    for (const e of await list(relative)) {
      if (e.name.toLocaleLowerCase('it').includes(needle)) results.push(e);
      if (e.type === 'folder') await walk(e.path, depth + 1);
      else if (e.editable && e.size < 2 * 1024 * 1024 && results.length < 100 && !e.name.toLocaleLowerCase('it').includes(needle)) {
        const content = await fs.readFile(join(root, e.path), 'utf8');
        if (content.toLocaleLowerCase('it').includes(needle)) results.push(e);
      }
    }
  }
  await walk('', 0);
  return results.slice(0, 100);
}

function metrics(ranked, expected, k) {
  const relevant = new Set(expected);
  const top = ranked.slice(0, k);
  const hits = top.filter(p => relevant.has(p)).length;
  const first = ranked.findIndex(p => relevant.has(p));
  return {
    precision: hits / k,
    recall: hits / relevant.size,
    hit: hits > 0 ? 1 : 0,
    rr: first >= 0 && first < 10 ? 1 / (first + 1) : 0
  };
}

const mean = values => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const round = v => Number(v.toFixed(3));

export async function runBenchmark({ config, store, args = {} }) {
  const file = args.file || fileURLToPath(new URL('./bench/sabri-suby.json', import.meta.url));
  const dataset = JSON.parse(await fs.readFile(file, 'utf8'));
  const k = Number(args.k || 5);
  const modes = String(args.modes || 'existing,keyword,semantic,hybrid').split(',');
  // Confronto dei pesi della parte keyword nell'ibrida: l'embedding della query è in cache,
  // quindi ogni peso aggiuntivo non costa altre chiamate al provider.
  const weights = args.weights === undefined ? [] : String(args.weights).split(',').map(Number).filter(w => Number.isFinite(w) && w >= 0);
  const searcher = createSearcher({ config, store });
  const rows = [];
  for (const item of dataset.queries) {
    const row = { id: item.id, category: item.category, lang: item.lang, query: item.query, expected: item.expected, modes: {} };
    for (const mode of modes) {
      const started = performance.now();
      let ranked, tokens, modeUsed = mode, notices = [];
      if (mode === 'existing') {
        const items = await existingSearch(config.dataDir, item.query);
        ranked = items.filter(i => i.type === 'file').map(i => i.path);
        // Il tool MCP search_files restituisce i primi 50 elementi.
        tokens = estimateTokens(JSON.stringify({ items: items.slice(0, 50), total: items.length }));
      } else {
        const result = await searcher.search({ query: item.query, mode, folder: dataset.folder, limit: 10, per_document: 1, max_total_tokens: 20_000 });
        ranked = result.results.map(r => r.path);
        modeUsed = result.mode_used;
        notices = result.notices;
        const typical = await searcher.search({ query: item.query, mode, folder: dataset.folder });
        tokens = typical.estimated_tokens;
      }
      const ms = performance.now() - started;
      row.modes[mode] = { mode_used: modeUsed, ranked: ranked.slice(0, 10), ms: Math.round(ms), tokens, ...metrics(ranked, item.expected, k), notices };
    }
    for (const weight of weights) {
      const started = performance.now();
      const result = await searcher.search({ query: item.query, mode: 'hybrid', folder: dataset.folder, limit: 10, per_document: 1, max_total_tokens: 20_000 }, { keywordWeight: weight });
      const ranked = result.results.map(r => r.path);
      row.modes[`hybrid@${weight}`] = { mode_used: result.mode_used === 'hybrid' ? `hybrid@${weight}` : result.mode_used, ranked: ranked.slice(0, 10), ms: Math.round(performance.now() - started), tokens: result.estimated_tokens, ...metrics(ranked, item.expected, k), notices: result.notices };
    }
    rows.push(row);
  }
  const allModes = [...modes, ...weights.map(w => `hybrid@${w}`)];
  const summarize = list => Object.fromEntries(allModes.map(mode => {
    const values = list.map(r => r.modes[mode]);
    const degraded = values.filter(v => v.mode_used !== mode && mode !== 'existing' && !(mode === 'hybrid' && v.mode_used === 'hybrid')).length;
    return [mode, {
      [`precision@${k}`]: round(mean(values.map(v => v.precision))),
      [`recall@${k}`]: round(mean(values.map(v => v.recall))),
      [`hit@${k}`]: round(mean(values.map(v => v.hit))),
      'MRR@10': round(mean(values.map(v => v.rr))),
      avg_ms: Math.round(mean(values.map(v => v.ms))),
      avg_tokens: Math.round(mean(values.map(v => v.tokens))),
      zero_results: values.filter(v => !v.ranked.length).length,
      degraded_to_keyword: degraded
    }];
  }));
  const categories = [...new Set(rows.map(r => r.category))];
  const report = {
    dataset: file, curation: dataset.curation, queries: rows.length, k,
    index: store.activeIndex()?.key || null,
    evaluation: 'automatica: confronto con le fonti attese del dataset; nessuna verifica manuale dei risultati',
    summary: summarize(rows),
    keyword_weight: config.search.keywordWeight,
    by_category: Object.fromEntries(categories.map(c => [c, summarize(rows.filter(r => r.category === c))])),
    details: rows
  };
  if (args.out) await fs.writeFile(args.out, JSON.stringify(report, null, 2));
  if (args.details) return report;
  // Uscita compatta: per categoria solo recall@k e MRR, una riga per modalità.
  const compact = Object.fromEntries(Object.entries(report.by_category).map(([c, s]) => [c, Object.fromEntries(Object.entries(s).map(([m, v]) => [m, `recall ${v[`recall@${k}`]} · MRR ${v['MRR@10']}`]))]));
  return { ...report, by_category: compact, details: undefined };
}
