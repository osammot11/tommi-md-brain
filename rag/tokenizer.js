import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cache = new Map();

// Il tokenizer occupa circa 100 MB: si carica solo nei processi di indicizzazione,
// mai nel server web, che usa i conteggi già salvati nel database.
export function getTokenizer(encoding = 'cl100k_base') {
  if (!/^[a-z0-9_]+$/.test(encoding)) throw new Error('Tokenizer non valido');
  if (!cache.has(encoding)) {
    const { Tiktoken } = require('js-tiktoken/lite');
    const ranks = require(`js-tiktoken/ranks/${encoding}`);
    const enc = new Tiktoken(ranks);
    cache.set(encoding, {
      encoding,
      count: text => (text ? enc.encode(text).length : 0),
      encode: text => enc.encode(text),
      decode: tokens => enc.decode(tokens)
    });
  }
  return cache.get(encoding);
}

// Carica il tokenizer al primo utilizzo: un aggiornamento senza modifiche non lo carica affatto.
export function lazyTokenizer(encoding = 'cl100k_base') {
  let real = null;
  const get = () => (real ||= getTokenizer(encoding));
  return { encoding, count: text => get().count(text), encode: text => get().encode(text), decode: tokens => get().decode(tokens), get loaded() { return !!real; } };
}

// Stima economica per il server, dove non carichiamo il tokenizer.
export const estimateTokens = text => Math.ceil(String(text || '').length / 3.6);
