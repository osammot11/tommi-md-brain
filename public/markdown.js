export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

export function frontmatter(source) {
  const match = /^([ \t]*---[ \t]*\r?\n)(?:([\s\S]*?)\r?\n)?[ \t]*---[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) return { raw: '', body: source, full: '', start: 0 };
  return { raw: match[2] || '', body: source.slice(match[0].length), full: match[0], start: match[1].length };
}

const unquote = value => value.replace(/^(["'])(.*)\1$/, '$2');

export function propertyRows(raw, start) {
  const rows = [];
  let from = start;
  for (const [index, source] of raw.split('\n').entries()) {
    const line = source.trim();
    if (line) {
      const property = /^([^:#][^:]*):(?:\s+|$)(.*)$/.exec(line);
      const label = property ? unquote(property[1].trim()) : (line.startsWith('#') ? 'Commento' : '');
      const text = property?.[2] ?? line.replace(/^(?:#|-)\s*/, '');
      const value = (/^\[(?!\[).*\]$/.test(text)
        ? text.slice(1, -1).split(',').map(part => unquote(part.trim())).join(', ')
        : unquote(text)).replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target);
      rows.push({ index, source, from, to: from + source.length, label, value });
    }
    from += source.length + 1;
  }
  return rows;
}

export function parseProperties(source) {
  const { raw } = frontmatter(source);
  const properties = {};
  for (const line of raw.split('\n')) {
    const match = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (/^\[.*\]$/.test(value)) value = value.slice(1, -1).split(',').map(part => part.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    else value = value.replace(/^['"]|['"]$/g, '');
    properties[match[1]] = value;
  }
  return properties;
}

export function updateProperties(source, values) {
  const parsed = frontmatter(source);
  const lines = parsed.raw ? parsed.raw.split('\n') : [];
  const kept = lines.filter(line => !/^(tags|stato|data):\s*/.test(line) && line.trim());
  const tags = String(values.tags || '').split(',').map(tag => tag.trim()).filter(Boolean);
  if (tags.length) kept.push(`tags: [${tags.map(tag => JSON.stringify(tag)).join(', ')}]`);
  if (values.stato) kept.push(`stato: ${JSON.stringify(String(values.stato))}`);
  if (values.data) kept.push(`data: ${JSON.stringify(String(values.data))}`);
  if (!kept.length) return parsed.body;
  return `---\n${kept.join('\n')}\n---\n\n${parsed.body.replace(/^\n*/, '')}`;
}

export function fillTemplate(template, title, date) {
  return template.replaceAll('{{title}}', title).replaceAll('{{date}}', date);
}

export function inline(input) {
  const tokens = [];
  const hold = html => `\uE000${tokens.push(html) - 1}\uE001`;
  let source = input.replace(/!\[\[([^\]]+)\]\]|\[\[([^\]]+)\]\]|!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`/g, (whole, wikiImage, wikiLink, imageAlt, imageTarget, linkText, linkTarget, code) => {
    if (code !== undefined) return hold(`<code>${escapeHtml(code)}</code>`);
    if (wikiImage !== undefined || imageTarget !== undefined) {
      const target = wikiImage ?? imageTarget;
      const alt = imageAlt ?? target;
      return hold(`<img data-brain-asset="${escapeHtml(target)}" alt="${escapeHtml(alt)}" loading="lazy">`);
    }
    const target = wikiLink ?? linkTarget;
    const label = wikiLink ? wikiLink.split('|')[1] || wikiLink.split('|')[0] : linkText;
    if (/^https?:\/\//i.test(target)) return hold(`<a href="${escapeHtml(target)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`);
    if (/^[a-z]+:/i.test(target)) return escapeHtml(whole);
    return hold(`<a href="#" data-brain-link="${escapeHtml(target)}">${escapeHtml(label)}</a>`);
  });
  source = escapeHtml(source)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return source.replace(/\uE000(\d+)\uE001/g, (_, index) => tokens[Number(index)]);
}

// Keep raw cell Markdown intact when editing another cell in the same row.
export function tableCells(line) {
  const text = line.trim();
  const cells = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '|') {
      cells.push(text.slice(start, i));
      start = i + 1;
    }
  }
  cells.push(text.slice(start));
  if (cells[0] === '') cells.shift();
  if (cells.at(-1) === '') cells.pop();
  return cells.map(cell => cell.trim());
}

export function decodeCell(raw) {
  return raw.replace(/(\\+)\|/g, (_, slashes) => '\\'.repeat((slashes.length - 1) / 2) + '|');
}

export function encodeCell(value) {
  return value.replace(/(\\*)\|/g, (_, slashes) => '\\'.repeat(slashes.length * 2 + 1) + '|').replace(/[\r\n]+/g, ' ');
}

export function readTable(text) {
  const [header, separator, ...body] = text.split('\n');
  return { rows: [header, ...body].map(tableCells), separators: tableCells(separator) };
}

export function tableMarkup({ rows, separators }, firstLine) {
  const widths = [];
  for (const row of rows) row.forEach((value, col) => {
    widths[col] = Math.max(widths[col] || 0, value.length);
  });
  const rowHtml = (row, tag, line) => '<tr' + sourceLine(line) + '>' + widths.map((length, col) => {
    const separator = separators[col] || '';
    const align = separator.endsWith(':') ? (separator.startsWith(':') ? 'center' : 'right') : 'left';
    const size = length <= 6 ? 'short' : length <= 20 ? 'medium' : 'long';
    const value = decodeCell(row[col] || '');
    return `<${tag} class="cell-${size} align-${align}"><span class="cell-value">${inline(value)}</span></${tag}>`;
  }).join('') + '</tr>';
  return '<div class="table-wrap"><table><thead>' + rowHtml(rows[0], 'th', firstLine) + '</thead><tbody>' +
    rows.slice(1).map((row, index) => rowHtml(row, 'td', firstLine + index + 2)).join('') + '</tbody></table></div>';
}

const sourceLine = line => Number.isInteger(line) ? ' data-source-line="' + line + '"' : '';
export const taskLine = /^([ \t]*[-*+][ \t]+)\[([ xX])\]([ \t]*)(.*)$/;

function isTableSeparator(line) {
  const cells = tableCells(line);
  return cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell));
}

export function renderMarkdown(source) {
  const { body, full } = frontmatter(String(source || '').replace(/\r\n?/g, '\n'));
  const lines = body.split('\n');
  const firstLine = full.split('\n').length;
  let html = '', block = '', code = false, codeLines = [], language = '';
  const close = () => { if (block) { html += `</${block}>`; block = ''; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^```\s*([\w-]*)/.exec(line);
    if (fence) {
      close();
      if (code) { html += `<pre><code class="language-${escapeHtml(language)}">${codeLines.join('\n')}</code></pre>`; codeLines = []; language = ''; }
      else language = fence[1];
      code = !code; continue;
    }
    if (code) { codeLines.push(`<span${sourceLine(firstLine + i)}>${escapeHtml(line) || '<wbr>'}</span>`); continue; }
    if (!line.trim()) { close(); continue; }
    if (i + 1 < lines.length && line.includes('|') && isTableSeparator(lines[i + 1])) {
      close();
      const start = i;
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) i++;
      html += tableMarkup(readTable(lines.slice(start, i).join('\n')), firstLine + start);
      i--; continue;
    }
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/.exec(line);
    const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[i + 1] || '');
    const setext = !heading && underline && !/^\s*(?:[-+*>#]|\d+\.)\s/.test(line);
    if (heading || setext) {
      close();
      const level = heading ? heading[1].length : underline[1].startsWith('=') ? 1 : 2;
      const title = heading ? (heading[2] || '').replace(/\s+#+\s*$/, '') : line.trim();
      html += `<h${level} data-source-line="${firstLine + i}">${inline(title)}</h${level}>`;
      if (setext) i++;
      continue;
    }
    const location = sourceLine(firstLine + i);
    if (/^\s*(?:---+|\*\*\*+)\s*$/.test(line)) { close(); html += '<hr' + location + '>'; continue; }
    const task = taskLine.exec(line);
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    const numbered = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (task || bullet || numbered) {
      const tag = numbered ? 'ol' : 'ul';
      if (block !== tag) { close(); html += `<${tag}${task ? ' class="tasks"' : ''}>`; block = tag; }
      html += task ? `<li class="task"${location}><input class="task-checkbox" type="checkbox" disabled${task[2].toLowerCase() === 'x' ? ' checked' : ''}><span>${inline(task[4])}</span></li>` : `<li${location}>${inline((bullet || numbered)[1])}</li>`;
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) { if (block !== 'blockquote') { close(); html += '<blockquote>'; block = 'blockquote'; } html += `<p${location}>${inline(quote[1])}</p>`; continue; }
    if (block !== 'p') { close(); html += '<p>'; block = 'p'; } else html += '<br>';
    html += `<span${location}>${inline(line)}</span>`;
  }
  close(); if (code) html += `<pre><code>${codeLines.join('\n')}</code></pre>`;
  return html || '<p class="empty-markdown">Questa nota è vuota. Premi “Modifica” per iniziare a scrivere.</p>';
}
