// Integrazione nel server web. Il server non carica il tokenizer né esegue l'indicizzazione:
// la delega a un processo figlio (rag/cli.js update), così la memoria viene liberata a fine
// lavoro e le normali richieste di Brain non vengono mai bloccate.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { openStore } from './store.js';
import { createSearcher, SearchError } from './search.js';
import { ragStatus } from './status.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));

export async function createRagService({ root, env = process.env, log = console.error }) {
  const config = loadConfig({ ...env, BRAIN_DATA_DIR: root });
  const store = openStore(config.ragDir);
  const searcher = createSearcher({ config, store });
  let timer = null;
  let child = null;
  let rerun = false;
  let lastChild = null;

  function runChild() {
    timer = null;
    if (child) { rerun = true; return; }
    if (!config.folders.length) return;
    const args = ['--disable-warning=ExperimentalWarning', cli, 'update', '--quiet', '--json'];
    // Senza autorizzazione esplicita (BRAIN_RAG_AUTO_INDEX=1) si aggiorna solo l'indice testuale, gratuito.
    if (config.autoIndex) args.push('--confirm-spend'); else args.push('--no-embed');
    const startedAt = new Date().toISOString();
    let stderr = '';
    child = spawn(process.execPath, args, { env: { ...env, BRAIN_DATA_DIR: root }, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', error => { log('Indicizzazione RAG non avviata:', error.message); });
    child.on('exit', code => {
      lastChild = { startedAt, finishedAt: new Date().toISOString(), code, error: code ? stderr.split('\n').find(l => l.startsWith('Errore:')) || 'errore' : null };
      if (code) log('Indicizzazione RAG non riuscita:', lastChild.error);
      child = null;
      if (rerun) { rerun = false; schedule(); }
    });
  }

  function schedule(delayMs = config.debounceSeconds * 1000) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(runChild, delayMs);
    timer.unref();
  }

  const interval = setInterval(() => schedule(0), config.reconcileMinutes * 60_000);
  interval.unref();
  schedule(Math.min(5000, config.debounceSeconds * 1000));

  async function readBody(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 65_536) throw Object.assign(new Error('Richiesta troppo grande'), { status: 413 });
      chunks.push(chunk);
    }
    try { return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
    catch { throw Object.assign(new Error('JSON non valido'), { status: 400 }); }
  }

  // Gestisce le rotte /api/semantic-search e /api/rag/*; restituisce false per le altre.
  async function handle(req, res, url, send) {
    if (url.pathname === '/api/semantic-search' && (req.method === 'POST' || req.method === 'GET')) {
      const input = req.method === 'POST' ? await readBody(req) : {
        query: url.searchParams.get('q') || url.searchParams.get('query') || '',
        folder: url.searchParams.get('folder') || '',
        mode: url.searchParams.get('mode') || undefined,
        limit: url.searchParams.get('limit') || undefined
      };
      try { return send(res, 200, await searcher.search(input)); }
      catch (error) {
        if (error instanceof SearchError) throw Object.assign(new Error(error.message), { status: error.status });
        throw error;
      }
    }
    if (url.pathname === '/api/rag/status' && req.method === 'GET') {
      return send(res, 200, { ...ragStatus(config, store), background: { running: !!child, scheduled: !!timer, last: lastChild } });
    }
    if (url.pathname === '/api/rag/reconcile' && req.method === 'POST') {
      schedule(0);
      return send(res, 202, { scheduled: true, embeddings: config.autoIndex });
    }
    return false;
  }

  return {
    handle,
    // Da chiamare dopo ogni modifica dei file (API, sincronizzazione desktop, MCP).
    changed: () => schedule(),
    close() { clearInterval(interval); if (timer) clearTimeout(timer); child?.kill(); store.close(); },
    config
  };
}
