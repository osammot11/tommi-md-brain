// Chunking consapevole della struttura Markdown.
// 1. Il corpo viene diviso in blocchi (titoli, paragrafi, liste, tabelle, codice, citazioni).
// 2. Ogni blocco eredita la gerarchia dei titoli in cui si trova.
// 3. I blocchi vengono impacchettati fino alla dimensione target; un nuovo titolo chiude il
//    frammento corrente se questo è già abbastanza corposo, così le sezioni coerenti restano unite.
// 4. Solo i tagli dovuti alla dimensione ricevono overlap: un cambio di sezione è già un confine concettuale.
// 5. I blocchi più grandi del target si dividono lungo confini naturali: righe di tabella
//    (ripetendo l'intestazione), voci di lista, righe di codice, frasi; come ultima risorsa, finestre di token.
import { parseFrontmatter, extractTitle, extractLinks } from './markdown.js';

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})[ \t]+(.*?)[ \t#]*$/;
const TABLE = /^\s*\|/;
const LIST = /^(\s*)([-*+]|\d+[.)])[ \t]+/;
const QUOTE = /^\s{0,3}>/;

function scanBlocks(content, offset) {
  const blocks = [];
  const lines = [];
  let position = offset;
  const body = content.slice(offset);
  for (const raw of body.split('\n')) {
    lines.push({ text: raw, start: position, end: position + raw.length });
    position += raw.length + 1;
  }
  const push = (type, from, to, extra = {}) => {
    const start = lines[from].start;
    const end = lines[to].end;
    const text = content.slice(start, end).replace(/\s+$/, '');
    if (text.trim()) blocks.push({ type, text, start, end: start + text.length, ...extra });
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].text;
    if (!line.trim()) { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      let j = i + 1;
      while (j < lines.length && !lines[j].text.trim().startsWith(marker[0].repeat(marker.length))) j++;
      const last = Math.min(j, lines.length - 1);
      push('code', i, last, { fence: line.trim() });
      i = last + 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) { push('heading', i, i, { level: heading[1].length, heading: heading[2].trim() }); i++; continue; }
    if (TABLE.test(line)) {
      let j = i;
      while (j + 1 < lines.length && TABLE.test(lines[j + 1].text)) j++;
      push('table', i, j);
      i = j + 1;
      continue;
    }
    if (LIST.test(line)) {
      let j = i;
      while (j + 1 < lines.length) {
        const next = lines[j + 1].text;
        if (next.trim() === '') {
          const after = lines[j + 2]?.text ?? '';
          if (LIST.test(after) || /^\s{2,}\S/.test(after)) { j++; continue; }
          break;
        }
        if (LIST.test(next) || /^\s+\S/.test(next) || (!HEADING.test(next) && !FENCE.test(next) && !TABLE.test(next) && !QUOTE.test(next))) { j++; continue; }
        break;
      }
      push('list', i, j);
      i = j + 1;
      continue;
    }
    if (QUOTE.test(line)) {
      let j = i;
      while (j + 1 < lines.length && QUOTE.test(lines[j + 1].text)) j++;
      push('quote', i, j);
      i = j + 1;
      continue;
    }
    let j = i;
    while (j + 1 < lines.length) {
      const next = lines[j + 1].text;
      if (!next.trim() || HEADING.test(next) || FENCE.test(next) || TABLE.test(next) || LIST.test(next) || QUOTE.test(next)) break;
      j++;
    }
    push('paragraph', i, j);
    i = j + 1;
  }
  return blocks;
}

function groupPieces(pieces, limit, count, prefix = '', suffix = '') {
  const groups = [];
  let current = [];
  let tokens = count(prefix + suffix);
  for (const piece of pieces) {
    const t = count(piece) + 1;
    if (current.length && tokens + t > limit) {
      groups.push(prefix + current.join('\n') + suffix);
      current = [];
      tokens = count(prefix + suffix);
    }
    current.push(piece);
    tokens += t;
  }
  if (current.length) groups.push(prefix + current.join('\n') + suffix);
  return groups;
}

function tokenWindows(text, limit, tokenizer) {
  const tokens = tokenizer.encode(text);
  const parts = [];
  for (let i = 0; i < tokens.length; i += limit) parts.push(tokenizer.decode(tokens.slice(i, i + limit)));
  return parts;
}

// Divide un blocco troppo grande mantenendo il tipo e un'origine approssimativa nel testo.
function splitBlock(block, limit, tokenizer) {
  const count = tokenizer.count;
  let parts;
  if (block.type === 'table') {
    const rows = block.text.split('\n');
    const headerSize = rows[1] && /^\s*\|?[\s:|-]+\|?\s*$/.test(rows[1]) ? 2 : 1;
    const header = rows.slice(0, headerSize).join('\n') + '\n';
    parts = groupPieces(rows.slice(headerSize), limit, count, header);
  } else if (block.type === 'list') {
    const indent = (LIST.exec(block.text)?.[1] || '').length;
    const items = [];
    for (const line of block.text.split('\n')) {
      const m = LIST.exec(line);
      if (m && m[1].length <= indent) items.push(line);
      else if (items.length) items[items.length - 1] += '\n' + line;
      else items.push(line);
    }
    parts = groupPieces(items, limit, count);
  } else if (block.type === 'code') {
    const lines = block.text.split('\n');
    const open = lines[0];
    const closing = lines.length > 1 && FENCE.test(lines[lines.length - 1]) ? lines[lines.length - 1] : open.trim().replace(/[^`~]/g, '');
    const inner = lines.slice(1, FENCE.test(lines[lines.length - 1]) && lines.length > 1 ? -1 : undefined);
    parts = groupPieces(inner, limit, count, open + '\n', '\n' + closing);
  } else {
    const sentences = block.text.match(/[^.!?\n]+(?:[.!?]+["')\]]*|\n|$)\s*/g) || [block.text];
    parts = groupPieces(sentences.map(s => s.trimEnd()), limit, count).map(p => p.replace(/\n/g, ' '));
  }
  const result = [];
  let cursor = block.start;
  for (const part of parts.flatMap(p => (count(p) > limit ? tokenWindows(p, limit, tokenizer) : [p]))) {
    if (!part.trim()) continue;
    const probe = part.split('\n').find(line => line.trim() && !FENCE.test(line))?.trim().slice(0, 40);
    const found = probe ? block.text.indexOf(probe, Math.max(0, cursor - block.start)) : -1;
    const start = found >= 0 ? block.start + found : cursor;
    result.push({ ...block, text: part, start, end: Math.min(block.end, start + part.length), tokens: count(part), continued: true });
    cursor = start;
  }
  return result;
}

function lineAt(content, offset, cache) {
  // Numeri di riga 1-based, calcolati con un indice delle andate a capo.
  if (!cache.breaks) {
    cache.breaks = [];
    for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) cache.breaks.push(i);
  }
  let lo = 0, hi = cache.breaks.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cache.breaks[mid] < offset) lo = mid + 1; else hi = mid; }
  return lo + 1;
}

export function buildEmbedText(title, headingPath, text) {
  const section = headingPath[0] === title ? headingPath.slice(1) : headingPath;
  return `Title: ${title}\n${section.length ? `Section: ${section.join(' > ')}\n` : ''}\n${text}`;
}

export function chunkMarkdown(content, { filename = 'nota.md', tokenizer, targetTokens = 512, overlap = 0.15, minTokens, maxInputTokens = 8191 } = {}) {
  if (!tokenizer) throw new Error('Tokenizer richiesto');
  const count = tokenizer.count;
  const { data: frontmatter, body, bodyOffset } = parseFrontmatter(content);
  const title = extractTitle(body, frontmatter, filename);
  const links = extractLinks(content);
  const min = minTokens ?? Math.round(targetTokens * 0.25);
  const overlapTokens = Math.round(targetTokens * overlap);
  const lineCache = {};

  const raw = scanBlocks(content, bodyOffset);
  const stack = [];
  const blocks = [];
  for (const block of raw) {
    if (block.type === 'heading') {
      stack.length = Math.min(stack.length, block.level - 1);
      while (stack.length < block.level - 1) stack.push('');
      stack.push(block.heading);
    }
    const headingPath = stack.filter(Boolean);
    const tokens = count(block.text);
    const item = { ...block, headingPath, tokens };
    if (tokens > targetTokens && block.type !== 'heading') blocks.push(...splitBlock(item, targetTokens, tokenizer));
    else blocks.push(item);
  }

  const chunks = [];
  const emit = parts => {
    if (!parts.length || parts.every(p => p.type === 'heading' && !p.overlap)) {
      // Un titolo isolato non porta contenuto: confluisce nel frammento successivo.
      return parts.filter(p => p.type === 'heading' && !p.overlap);
    }
    const text = parts.map(p => p.text).join('\n\n');
    // La sezione del frammento è quella del primo blocco di contenuto (non dei titoli che lo precedono).
    const own = parts.find(p => !p.overlap && p.type !== 'heading') || parts.find(p => !p.overlap) || parts[0];
    const start = Math.min(...parts.map(p => p.start));
    const end = Math.max(...parts.map(p => p.end));
    chunks.push({ text, headingPath: own.headingPath, start, end, overlapTokens: parts.filter(p => p.overlap).reduce((s, p) => s + p.tokens, 0) });
    return [];
  };

  const bodyTokens = blocks.reduce((sum, b) => sum + b.tokens, 0);
  if (bodyTokens <= targetTokens * 1.25 && blocks.every(b => !b.continued)) {
    // Documento breve: un solo frammento, nessuna frammentazione inutile.
    emit(blocks);
  } else {
    let current = [];
    let tokens = 0;
    for (const block of blocks) {
      const ownTokens = current.filter(p => !p.overlap).reduce((s, p) => s + p.tokens, 0);
      if (block.type === 'heading' && ownTokens >= min) {
        current = emit(current);
        tokens = current.reduce((s, p) => s + p.tokens, 0);
      } else if (current.length && tokens + block.tokens > targetTokens && ownTokens > 0) {
        const previous = current;
        const leftover = emit(current);
        // Overlap: blocchi finali interi entro il budget, altrimenti la coda in token dell'ultimo blocco.
        const carry = [];
        let carried = 0;
        for (let k = previous.length - 1; k >= 0 && overlapTokens > 0; k--) {
          const p = previous[k];
          if (p.type === 'heading' || carried + p.tokens > overlapTokens) break;
          carry.unshift({ ...p, overlap: true });
          carried += p.tokens;
        }
        if (!carry.length && overlapTokens > 0) {
          const last = previous[previous.length - 1];
          if (last && last.type !== 'heading' && last.type !== 'code' && last.type !== 'table') {
            const tail = tokenizer.decode(tokenizer.encode(last.text).slice(-overlapTokens)).replace(/^\S*\s/, '');
            if (tail.trim()) carry.push({ ...last, text: `… ${tail.trim()}`, start: last.end - tail.length, tokens: count(tail) + 1, overlap: true });
          }
        }
        current = [...carry, ...leftover];
        tokens = current.reduce((s, p) => s + p.tokens, 0);
      }
      current.push(block);
      tokens += block.tokens;
    }
    const rest = emit(current);
    if (rest.length && chunks.length) {
      // Titoli finali senza contenuto: li accodiamo all'ultimo frammento.
      const last = chunks[chunks.length - 1];
      last.text += '\n\n' + rest.map(p => p.text).join('\n\n');
      last.end = Math.max(last.end, ...rest.map(p => p.end));
    } else if (rest.length) emit(rest.map(p => ({ ...p, type: 'paragraph' })));
  }

  return {
    title, frontmatter, links,
    chunks: chunks.map((chunk, ord) => {
      let embedText = buildEmbedText(title, chunk.headingPath, chunk.text);
      let embedTokenCount = count(embedText);
      if (embedTokenCount > maxInputTokens) {
        embedText = tokenizer.decode(tokenizer.encode(embedText).slice(0, maxInputTokens));
        embedTokenCount = maxInputTokens;
      }
      return {
        ord,
        headingPath: chunk.headingPath,
        text: chunk.text,
        embedText,
        tokenCount: count(chunk.text),
        embedTokenCount,
        overlapTokens: chunk.overlapTokens,
        startChar: chunk.start,
        endChar: chunk.end,
        startLine: lineAt(content, chunk.start, lineCache),
        endLine: lineAt(content, Math.max(chunk.start, chunk.end - 1), lineCache)
      };
    })
  };
}
