import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

// Versione del testo arricchito usato per gli embedding. Cambiarla invalida la cache
// solo per gli indici che la usano, perché entra nella chiave dell'indice.
export const EMBED_TEMPLATE_VERSION = 1;

const DEFAULT_MODELS = {
  openai: { model: 'text-embedding-3-small', dimensions: 1536, pricePerMTok: 0.02, encoding: 'cl100k_base', maxInputTokens: 8191 },
  ollama: { model: 'nomic-embed-text', dimensions: 0, pricePerMTok: 0, encoding: 'cl100k_base', maxInputTokens: 2048 },
  mock: { model: 'mock-hash-v1', dimensions: 256, pricePerMTok: 0, encoding: 'cl100k_base', maxInputTokens: 8191 }
};

// Cartelle e file mai indicizzati, anche se sotto una cartella abilitata.
const DEFAULT_DENY = [
  '.brain', '.obsidian', '.git', '.trash', 'node_modules',
  '**/.env*', '**/credential*', '**/credenziali*', '**/password*', '**/api key*', '**/api-key*'
];

function number(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Valore numerico non valido: ${value}`);
  return Math.min(max, Math.max(min, parsed));
}

export function list(value) {
  return String(value || '').split(/[\n,;]/).map(item => item.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
}

// Glob minimale: ** = qualsiasi profondità, * = qualsiasi carattere tranne /.
export function globToRegExp(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') { source += '.*'; i++; if (pattern[i + 1] === '/') i++; }
    else if (c === '*') source += '[^/]*';
    else source += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'i');
}

export function loadConfig(env = process.env, overrides = {}) {
  const dataDir = resolve(overrides.dataDir || env.BRAIN_DATA_DIR || 'data');
  const provider = (overrides.provider || env.BRAIN_EMBEDDING_PROVIDER || 'openai').toLowerCase();
  const defaults = DEFAULT_MODELS[provider] || { model: '', dimensions: 0, pricePerMTok: 0, encoding: 'cl100k_base', maxInputTokens: 8191 };
  const model = overrides.model || env.BRAIN_EMBEDDING_MODEL || defaults.model;
  const sameDefaultModel = model === defaults.model;
  const config = {
    enabled: env.BRAIN_RAG_ENABLED === '1',
    autoIndex: env.BRAIN_RAG_AUTO_INDEX === '1',
    dataDir,
    ragDir: resolve(overrides.ragDir || env.BRAIN_RAG_DIR || join(dataDir, '.brain', 'rag')),
    folders: list(overrides.folders ?? env.BRAIN_RAG_FOLDERS),
    deny: [...DEFAULT_DENY, ...list(env.BRAIN_RAG_DENY)],
    reconcileMinutes: number(env.BRAIN_RAG_RECONCILE_MINUTES, 30, { min: 1, max: 1440 }),
    debounceSeconds: number(env.BRAIN_RAG_DEBOUNCE_SECONDS, 20, { min: 1, max: 3600 }),
    maxFileBytes: number(env.BRAIN_RAG_MAX_FILE_BYTES, 2 * 1024 * 1024, { min: 1024 }),
    chunk: {
      targetTokens: number(env.BRAIN_RAG_CHUNK_TOKENS, 512, { min: 64, max: 8000 }),
      overlap: number(env.BRAIN_RAG_CHUNK_OVERLAP, 0.15, { min: 0, max: 0.5 }),
      minTokens: number(env.BRAIN_RAG_CHUNK_MIN_TOKENS, 0, { min: 0 }) || undefined,
      encoding: env.BRAIN_RAG_TOKENIZER || defaults.encoding
    },
    embedding: {
      provider,
      model,
      // Le dimensioni di default valgono solo per il modello di default del provider.
      dimensions: number(overrides.dimensions ?? env.BRAIN_EMBEDDING_DIMENSIONS, sameDefaultModel ? defaults.dimensions : 0, { min: 0, max: 8192 }),
      pricePerMTok: number(env.BRAIN_EMBEDDING_PRICE_PER_MTOK, sameDefaultModel ? defaults.pricePerMTok : (provider === 'ollama' || provider === 'mock' ? 0 : NaN)),
      maxInputTokens: number(env.BRAIN_EMBEDDING_MAX_INPUT_TOKENS, defaults.maxInputTokens, { min: 16 }),
      batchSize: number(env.BRAIN_EMBEDDING_BATCH_SIZE, 64, { min: 1, max: 2048 }),
      batchTokens: number(env.BRAIN_EMBEDDING_BATCH_TOKENS, 40_000, { min: 256, max: 250_000 }),
      concurrency: number(env.BRAIN_EMBEDDING_CONCURRENCY, 1, { min: 1, max: 4 }),
      timeoutMs: number(env.BRAIN_EMBEDDING_TIMEOUT_MS, 30_000, { min: 1000 }),
      retries: number(env.BRAIN_EMBEDDING_RETRIES, 5, { min: 0, max: 10 }),
      openaiApiKey: env.BRAIN_OPENAI_API_KEY || env.OPENAI_API_KEY || '',
      openaiBaseUrl: (env.BRAIN_OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
      ollamaUrl: (env.BRAIN_OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '')
    },
    spendLimitUsd: number(env.BRAIN_RAG_SPEND_LIMIT_USD, 0.10, { min: 0 }),
    queryDailyLimitUsd: number(env.BRAIN_RAG_QUERY_DAILY_LIMIT_USD, 0.05, { min: 0 }),
    search: {
      rrfK: number(env.BRAIN_RAG_RRF_K, 60, { min: 1 }),
      // Pesi della fusione RRF. Sul benchmark Sabri Suby ogni peso keyword > 0 peggiora la classifica
      // (con k = 60 le posizioni semantiche sono vicine e anche un piccolo rinforzo le rimescola):
      // con 0 l'ordine è quello semantico e BM25 resta il ripiego quando gli embedding non sono disponibili.
      semanticWeight: number(env.BRAIN_RAG_SEMANTIC_WEIGHT, 1, { min: 0, max: 10 }),
      keywordWeight: number(env.BRAIN_RAG_KEYWORD_WEIGHT, 0, { min: 0, max: 10 }),
      candidates: number(env.BRAIN_RAG_CANDIDATES, 50, { min: 5, max: 500 }),
      perDocument: number(env.BRAIN_RAG_PER_DOCUMENT, 2, { min: 1, max: 10 })
    }
  };
  if (Number.isNaN(config.embedding.pricePerMTok)) {
    throw new Error('Imposta BRAIN_EMBEDDING_PRICE_PER_MTOK per un modello OpenAI diverso da quello predefinito.');
  }
  return config;
}

// Lo "spazio" identifica vettori confrontabili: stesso provider, modello, dimensioni e normalizzazione.
export function spaceKey(embedding, dimensions = embedding.dimensions) {
  return `${embedding.provider}:${embedding.model}:${dimensions || 'auto'}:l2`;
}

// L'indice aggiunge al vettore la configurazione del chunking e del testo arricchito.
export function indexKey(config, dimensions = config.embedding.dimensions) {
  const { targetTokens, overlap, minTokens, encoding } = config.chunk;
  const chunking = { targetTokens, overlap, minTokens: minTokens ?? null, encoding, template: EMBED_TEMPLATE_VERSION };
  const suffix = createHash('sha256').update(JSON.stringify(chunking)).digest('hex').slice(0, 10);
  return { key: `${spaceKey(config.embedding, dimensions)}:${suffix}`, chunking };
}

export function publicConfig(config) {
  const { openaiApiKey, ...embedding } = config.embedding;
  return { ...config, embedding: { ...embedding, openaiApiKey: openaiApiKey ? 'configurata' : 'assente' } };
}
