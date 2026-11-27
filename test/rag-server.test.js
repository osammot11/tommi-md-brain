import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function start(env) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: process.cwd(), env: { ...process.env, PORT: String(port), BRAIN_PUBLIC_URL: base, ...env }, stdio: 'ignore'
  });
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${base}/api/session`); return { base, child }; } catch { await sleep(50); }
  }
  child.kill();
  throw new Error('il server non si avvia');
}

test('server: ricerca semantica, indicizzazione automatica, MCP e backup', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'brain-rag-server-'));
  const backupDir = `${dataDir}-backups`;
  const token = 't'.repeat(64);
  const { base, child } = await start({
    BRAIN_DATA_DIR: dataDir, BRAIN_BACKUP_DIR: backupDir, BRAIN_PASSWORD: 'test-password', BRAIN_SESSION_SECRET: 's'.repeat(64), BRAIN_API_TOKEN: token,
    BRAIN_RAG_ENABLED: '1', BRAIN_RAG_AUTO_INDEX: '1', BRAIN_RAG_FOLDERS: 'Notes', BRAIN_RAG_DEBOUNCE_SECONDS: '1',
    BRAIN_EMBEDDING_PROVIDER: 'mock', BRAIN_EMBEDDING_DIMENSIONS: '64', OPENAI_API_KEY: '', BRAIN_OPENAI_API_KEY: ''
  });
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  };
  const waitFor = async (check, label) => {
    for (let i = 0; i < 100; i++) {
      const status = (await api('GET', '/api/rag/status')).data;
      if (check(status)) return status;
      await sleep(150);
    }
    throw new Error(`timeout: ${label}`);
  };
  try {
    assert.equal((await fetch(`${base}/api/semantic-search?q=test`)).status, 401, 'la ricerca richiede autenticazione');
    assert.equal((await api('POST', '/api/folders', { path: 'Notes' })).status, 201);
    assert.equal((await api('POST', '/api/folders', { path: 'Private' })).status, 201);
    assert.equal((await api('POST', '/api/files', { path: 'Notes/Offer.md', content: '---\ntype: SOP\n---\n# Godfather offer\n\nBuild an offer so good that people feel stupid saying no. Stack value and reverse the risk.' })).status, 201);
    assert.equal((await api('POST', '/api/files', { path: 'Notes/Follow up.md', content: '# Follow up\n\nCall every new lead within five minutes: speed to lead wins deals.' })).status, 201);
    assert.equal((await api('POST', '/api/files', { path: 'Private/Diary.md', content: '# Diario\n\noffer stupid saying no' })).status, 201);

    let status = await waitFor(s => s.indexes[0]?.documents === 2 && s.indexes[0]?.pending_embeddings === 0 && !s.background.running, 'indicizzazione iniziale');
    assert.equal(status.active_index, status.configured_index);
    assert.equal(status.embedding.openaiApiKey, 'assente', 'la chiave non viene mai esposta');
    assert.ok(status.database.size_bytes > 0);

    const search = await api('POST', '/api/semantic-search', { query: 'offer people feel stupid saying no', limit: 5 });
    assert.equal(search.status, 200);
    assert.equal(search.data.mode_used, 'hybrid');
    assert.equal(search.data.results[0].path, 'Notes/Offer.md');
    assert.ok(search.data.results.every(r => !r.path.startsWith('Private/')), 'cartelle non abilitate escluse');
    assert.equal((await api('POST', '/api/semantic-search', { query: 'offer', folder: '../Private' })).status, 400);
    assert.equal((await api('GET', '/api/semantic-search?q=lead%20five%20minutes&mode=keyword')).data.results[0].path, 'Notes/Follow up.md');

    // Rinomina dall'interfaccia: l'indice segue il file senza nuovi embedding.
    assert.equal((await api('POST', '/api/move', { from: 'Notes/Follow up.md', to: 'Notes/Speed to lead.md' })).status, 200);
    status = await waitFor(s => s.indexing.last_run?.stats?.moved === 1 && !s.background.running, 'rinomina');
    assert.equal(status.indexing.last_run.stats.embedded, 0);
    const moved = await api('POST', '/api/semantic-search', { query: 'speed to lead five minutes', mode: 'keyword' });
    assert.equal(moved.data.results[0].path, 'Notes/Speed to lead.md');

    // Eliminazione.
    assert.equal((await api('DELETE', '/api/items', { path: 'Notes/Speed to lead.md' })).status, 200);
    await waitFor(s => s.indexes[0]?.documents === 1 && !s.background.running, 'eliminazione');

    // Backup senza l'indice derivato.
    const backup = await api('POST', '/api/backups');
    assert.equal(backup.status, 201);
    const brainDir = join(backupDir, backup.data.id, '.brain');
    assert.ok(!(await readdir(brainDir)).includes('rag'), 'il backup esclude .brain/rag');
    assert.ok((await stat(join(dataDir, '.brain', 'rag', 'index.sqlite'))).size > 0);

    // MCP: il nuovo strumento affianca quelli esistenti.
    const verifier = 'v'.repeat(64);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const clientId = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
    const redirect = 'https://claude.ai/api/mcp/auth_callback';
    const query = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, resource: `${base}/mcp`, code_challenge: challenge, code_challenge_method: 'S256', scope: 'brain.read', state: 's' });
    const requestId = /name="request_id" value="([^"]+)"/.exec(await (await fetch(`${base}/oauth/authorize?${query}`)).text())[1];
    const grant = await fetch(`${base}/oauth/authorize`, { method: 'POST', body: new URLSearchParams({ request_id: requestId, password: 'test-password' }), redirect: 'manual' });
    const code = new URL(grant.headers.get('location')).searchParams.get('code');
    const tokens = await (await fetch(`${base}/oauth/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect, resource: `${base}/mcp`, code, code_verifier: verifier }) })).json();
    const mcp = async (method, params = {}) => {
      const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      return (await response.json()).result;
    };
    const init = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) });
    assert.match((await init.json()).result.instructions, /semantic_search/);
    const listed = await mcp('tools/list');
    const names = listed.tools.map(t => t.name);
    for (const name of ['get_profile', 'list_folders', 'list_items', 'search_files', 'read_file', 'get_links', 'create_note', 'update_note', 'delete_item', 'semantic_search']) assert.ok(names.includes(name), name);
    const tool = listed.tools.find(t => t.name === 'semantic_search');
    assert.deepEqual(tool.securitySchemes, [{ type: 'oauth2', scopes: ['brain.read'] }]);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.ok(tool.inputSchema.properties.query && tool.inputSchema.properties.folder && tool.inputSchema.properties.metadata_filters);
    const called = await mcp('tools/call', { name: 'semantic_search', arguments: { query: 'reverse the risk offer', folder: 'Notes', include_context: true, max_total_tokens: 1500 } });
    assert.ok(!called.isError, JSON.stringify(called));
    const top = called.structuredContent.results[0];
    assert.equal(top.path, 'Notes/Offer.md');
    const read = await mcp('tools/call', { name: 'read_file', arguments: { path: top.read.path, start: top.read.start, max_chars: 200 } });
    assert.match(read.structuredContent.content, /^# Godfather offer/);
    const legacy = await mcp('tools/call', { name: 'search_files', arguments: { query: 'Godfather' } });
    assert.ok(legacy.structuredContent.items.some(i => i.path === 'Notes/Offer.md'), 'la ricerca testuale esistente funziona ancora');
    const invalid = await mcp('tools/call', { name: 'semantic_search', arguments: { query: 'x' } });
    assert.equal(invalid.isError, true);
  } finally {
    child.kill();
    await rm(dataDir, { recursive: true, force: true });
    await rm(backupDir, { recursive: true, force: true });
  }
});

test('server senza RAG: comportamento invariato', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'brain-norag-'));
  const token = 'u'.repeat(64);
  const { base, child } = await start({ BRAIN_DATA_DIR: dataDir, BRAIN_BACKUP_DIR: `${dataDir}-backups`, BRAIN_PASSWORD: 'test-password', BRAIN_SESSION_SECRET: 's'.repeat(64), BRAIN_API_TOKEN: token, BRAIN_RAG_ENABLED: '' });
  try {
    const response = await fetch(`${base}/api/semantic-search?q=test`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 404);
    await fetch(`${base}/api/backups`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    assert.ok(!(await readdir(join(dataDir, '.brain'))).includes('rag'), 'nessun file creato se la funzione è spenta');
  } finally {
    child.kill();
    await rm(dataDir, { recursive: true, force: true });
    await rm(`${dataDir}-backups`, { recursive: true, force: true });
  }
});
