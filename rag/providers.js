// Livello di astrazione per gli embedding. Il retrieval conosce solo questa interfaccia:
//   provider.id, provider.model, provider.dimensions (0 = da scoprire), provider.pricePerMTok
//   provider.embed(texts, { signal }) -> { vectors: number[][], tokens, model }
// Per aggiungere un provider basta registrarlo con registerProvider(nome, factory).
import { createHash } from 'node:crypto';

const factories = new Map();

export class ProviderError extends Error {
  constructor(message, { retryable = false, status, retryAfterMs } = {}) {
    super(message);
    this.retryable = retryable;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function registerProvider(name, factory) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Nome provider non valido');
  factories.set(name, factory);
}

export function createProvider(embedding, deps = {}) {
  const factory = factories.get(embedding.provider);
  if (!factory) throw new Error(`Provider di embedding sconosciuto: ${embedding.provider}`);
  return factory(embedding, deps);
}

export const providerNames = () => [...factories.keys()];

function retryAfter(response) {
  const header = response.headers.get('retry-after-ms') || response.headers.get('retry-after');
  if (!header) return undefined;
  const value = Number(header);
  if (Number.isFinite(value)) return response.headers.get('retry-after-ms') ? value : value * 1000;
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

async function postJson(fetchImpl, url, body, headers, timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: controller.signal });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      // Il messaggio del provider non contiene mai la chiave; non riportiamo il corpo della richiesta.
      const message = String(value?.error?.message || value?.error || `HTTP ${response.status}`).slice(0, 300);
      const retryable = response.status === 429 || response.status === 408 || response.status >= 500;
      throw new ProviderError(`Provider: ${message}`, { retryable, status: response.status, retryAfterMs: retryAfter(response) });
    }
    return value;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (signal?.aborted) throw error;
    throw new ProviderError(`Provider non raggiungibile: ${error.message || error}`, { retryable: true });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

registerProvider('openai', (embedding, { fetch: fetchImpl = globalThis.fetch } = {}) => {
  if (!embedding.openaiApiKey) throw new Error('Chiave OpenAI assente: imposta BRAIN_OPENAI_API_KEY sul server.');
  return {
    id: 'openai',
    model: embedding.model,
    dimensions: embedding.dimensions,
    pricePerMTok: embedding.pricePerMTok,
    paid: embedding.pricePerMTok > 0,
    async embed(texts, { signal } = {}) {
      const body = { model: embedding.model, input: texts, encoding_format: 'float' };
      // Il parametro dimensions è supportato solo dai modelli text-embedding-3.
      if (embedding.dimensions && /^text-embedding-3/.test(embedding.model)) body.dimensions = embedding.dimensions;
      const value = await postJson(fetchImpl, `${embedding.openaiBaseUrl}/embeddings`, body, { Authorization: `Bearer ${embedding.openaiApiKey}` }, embedding.timeoutMs, signal);
      const data = [...(value.data || [])].sort((a, b) => a.index - b.index);
      if (data.length !== texts.length) throw new ProviderError('Risposta del provider incompleta', { retryable: true });
      return { vectors: data.map(item => item.embedding), tokens: value.usage?.total_tokens ?? value.usage?.prompt_tokens ?? null, model: value.model || embedding.model };
    }
  };
});

registerProvider('ollama', (embedding, { fetch: fetchImpl = globalThis.fetch } = {}) => ({
  id: 'ollama',
  model: embedding.model,
  dimensions: embedding.dimensions,
  pricePerMTok: embedding.pricePerMTok,
  paid: embedding.pricePerMTok > 0,
  async embed(texts, { signal } = {}) {
    const value = await postJson(fetchImpl, `${embedding.ollamaUrl}/api/embed`, { model: embedding.model, input: texts, truncate: true }, {}, embedding.timeoutMs, signal);
    if (!Array.isArray(value.embeddings) || value.embeddings.length !== texts.length) throw new ProviderError('Risposta di Ollama incompleta', { retryable: true });
    return { vectors: value.embeddings, tokens: value.prompt_eval_count ?? null, model: value.model || embedding.model };
  }
}));

// Provider deterministico senza rete, solo per test e prove locali: hashing di parole e trigrammi.
registerProvider('mock', embedding => {
  const dims = embedding.dimensions || 256;
  return {
    id: 'mock',
    model: embedding.model,
    dimensions: dims,
    pricePerMTok: embedding.pricePerMTok || 0,
    paid: false,
    calls: 0,
    async embed(texts) {
      this.calls++;
      const vectors = texts.map(text => {
        const v = new Array(dims).fill(0);
        const words = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g) || [];
        for (const word of words) {
          const features = [word, ...Array.from({ length: Math.max(0, word.length - 2) }, (_, i) => `#${word.slice(i, i + 3)}`)];
          for (const feature of features) {
            const h = createHash('md5').update(feature).digest();
            v[h.readUInt32LE(0) % dims] += (h[4] & 1 ? 1 : -1) * (feature.startsWith('#') ? 0.5 : 1);
          }
        }
        return v;
      });
      return { vectors, tokens: texts.reduce((sum, t) => sum + Math.ceil(t.length / 4), 0), model: embedding.model };
    }
  };
});

export function normalize(vector) {
  const out = new Float32Array(vector.length);
  let norm = 0;
  for (let i = 0; i < vector.length; i++) norm += vector[i] * vector[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vector.length; i++) out[i] = vector[i] / norm;
  return out;
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

// Retry con backoff esponenziale e jitter; rispetta Retry-After per i rate limit.
export async function embedWithRetry(provider, texts, { retries = 5, signal, baseDelayMs = 1000, onRetry } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await provider.embed(texts, { signal });
    } catch (error) {
      if (!error.retryable || attempt >= retries || signal?.aborted) throw error;
      const delay = Math.min(60_000, error.retryAfterMs ?? baseDelayMs * 2 ** attempt * (0.75 + Math.random() * 0.5));
      onRetry?.({ attempt: attempt + 1, delay, error });
      await sleep(delay, signal);
    }
  }
}
