// Parsing leggero del Markdown: frontmatter, titolo, collegamenti, categoria, segreti.

// Sottoinsieme YAML sufficiente per il frontmatter delle note: scalari, liste inline e liste con trattino.
export function parseFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) return { data: {}, body: content, bodyOffset: 0 };
  const data = {};
  let currentKey = null;
  for (const line of match[1].split(/\r?\n/)) {
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && currentKey) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(scalar(item[1]));
      continue;
    }
    const pair = /^([A-Za-z0-9_][\w .-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    currentKey = pair[1].trim();
    const raw = pair[2].trim();
    if (!raw) { data[currentKey] = ''; continue; }
    if (raw.startsWith('[') && raw.endsWith(']')) data[currentKey] = raw.slice(1, -1).split(',').map(v => scalar(v.trim())).filter(v => v !== '');
    else data[currentKey] = scalar(raw);
  }
  return { data, body: content.slice(match[0].length), bodyOffset: match[0].length };
}

function scalar(value) {
  const v = value.replace(/\s+#.*$/, '').trim();
  if (/^".*"$|^'.*'$/.test(v)) return v.slice(1, -1);
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
  return v;
}

export function extractTitle(body, frontmatter, filename) {
  if (typeof frontmatter.title === 'string' && frontmatter.title.trim()) return frontmatter.title.trim();
  const h1 = /^#[ \t]+(.+?)[ \t#]*$/m.exec(body);
  if (h1) return h1[1].trim();
  return filename.replace(/\.(md|markdown)$/i, '');
}

export function extractLinks(content) {
  const links = new Set();
  for (const match of content.matchAll(/!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) links.add(match[1].trim());
  for (const match of content.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+\.(?:md|markdown))(?:#[^)]*)?\)/gi)) {
    try { links.add(decodeURIComponent(match[1]).replace(/\.(md|markdown)$/i, '')); } catch { links.add(match[1]); }
  }
  return [...links].filter(Boolean).slice(0, 200);
}

// Categoria normalizzata: distingue fonti originali, note canoniche, SOP, case study,
// istruzioni per AI e output generati. Il frontmatter `type` ha la precedenza sul percorso.
export function classify(path, frontmatter = {}) {
  const type = String(frontmatter.type || '').toLowerCase();
  const name = path.split('/').pop().toLowerCase();
  const lower = path.toLowerCase();
  if (type.includes('ai-instruction') || /^ai - /.test(name) || /^claude\.md/.test(name)) return 'ai_instructions';
  if (type === 'output' || type.includes('audit') || /(^|\/)\d*\s*-?\s*outputs?(\/|$)/.test(lower)) return 'output';
  if (type.includes('index') || /\bindex\b/.test(name)) return 'index';
  if (type.includes('ingestion-report') || type.includes('migration-report') || /ingestion reports/.test(lower)) return 'report';
  if (type.startsWith('legacy') || /(^|\/)legacy(\/|$)/.test(lower)) return 'legacy';
  if (type.includes('case-study') || /case stud/.test(lower)) return 'case_study';
  if (type === 'sop' || /^sop\b/.test(name) || /(^|\/)\d*\s*-?\s*sops?(\/|$)/.test(lower)) return 'sop';
  if (type.startsWith('source') || type.includes('video-notes') || /(^|\/)\d*\s*-?\s*sources?(\/|$)/.test(lower) || /^source\b/.test(name)) return 'source';
  if (['framework', 'concept', 'principle'].includes(type) || frontmatter.status === 'canonical') return 'canonical';
  return 'note';
}

// Pattern di credenziali comuni: un file che li contiene non viene inviato al provider.
const SECRET_PATTERNS = [
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\b(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*["']?[A-Za-z0-9_\-/+=]{16,}/i
];

export function containsSecret(content) {
  return SECRET_PATTERNS.some(pattern => pattern.test(content));
}
