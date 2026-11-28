export function findMatches(text, query, caseSensitive = false) {
  if (!query) return [];
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = new RegExp(literal, caseSensitive ? 'gu' : 'giu');
  return Array.from(text.matchAll(matches), match => ({ from: match.index, to: match.index + match[0].length }));
}

function renderedMatches(roots, query, caseSensitive) {
  const matches = [];
  const blocks = new Set(['ARTICLE', 'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'PRE', 'TH', 'TD', 'BR', 'HR']);
  for (const root of roots) {
    let text = '';
    const nodes = [];
    const add = node => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!node.length) return;
        nodes.push({ node, from: text.length, to: text.length + node.length });
        text += node.data;
        return;
      }
      if (!(node instanceof Element) || node.matches('.empty-markdown, [hidden]')) return;
      const block = blocks.has(node.tagName);
      if (block) text += '\n';
      for (const child of node.childNodes) add(child);
      if (block) text += '\n';
    };
    add(root);

    let nodeIndex = 0;
    for (const { from, to } of findMatches(text, query, caseSensitive)) {
      while (nodes[nodeIndex].to <= from) nodeIndex++;
      const first = nodes[nodeIndex];
      while (nodes[nodeIndex].to < to) nodeIndex++;
      const last = nodes[nodeIndex];
      const range = document.createRange();
      range.setStart(first.node, from - first.from);
      range.setEnd(last.node, to - last.from);
      matches.push(range);
    }
  }
  return matches;
}

export function createNoteFind({ editor, preview, edit, isEditing }) {
  const panel = document.getElementById('note-find');
  const root = document.getElementById('file-view');
  const query = document.getElementById('note-find-query');
  const count = document.getElementById('note-find-count');
  const previous = document.getElementById('note-find-previous');
  const next = document.getElementById('note-find-next');
  const caseToggle = document.getElementById('note-find-case');
  const replacement = document.getElementById('note-replace-text');
  const replaceToggle = document.getElementById('note-replace-toggle');
  const replaceRow = document.getElementById('note-replace-row');
  const replaceOne = document.getElementById('note-replace-one');
  const replaceAll = document.getElementById('note-replace-all');
  let matches = [];
  let active = -1;
  let caseSensitive = false;

  function clearReadingHighlights() {
    CSS.highlights?.delete('brain-note-matches');
    CSS.highlights?.delete('brain-note-current');
  }

  function paint(reveal = false) {
    const current = matches[active];
    count.textContent = current ? (active + 1) + ' / ' + matches.length : query.value ? '0 risultati' : '';
    previous.disabled = next.disabled = replaceOne.disabled = replaceAll.disabled = !current;

    if (isEditing()) {
      editor.highlight(matches, active);
      if (reveal && current) editor.reveal(current.from);
    } else {
      if (CSS.highlights) {
        const highlighted = new Highlight();
        for (const match of matches) highlighted.add(match);
        CSS.highlights.set('brain-note-matches', highlighted);
        CSS.highlights.set('brain-note-current', new Highlight(...(current ? [current] : [])));
      } else if (current && reveal) {
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(current);
      }
      if (reveal && current) {
        const bounds = current.getBoundingClientRect();
        const container = root.getBoundingClientRect();
        const top = container.top + document.getElementById('note-tools').offsetHeight;
        if (bounds.top < top || bounds.bottom > container.bottom) {
          root.scrollTop += bounds.top - (top + container.bottom) / 2;
        }
      }
    }
  }

  function refresh({ reset = false, reveal = false, start } = {}) {
    if (panel.classList.contains('hidden')) return;
    clearReadingHighlights();
    matches = isEditing() ? findMatches(editor.text, query.value, caseSensitive) : renderedMatches(preview(), query.value, caseSensitive);
    if (start !== undefined) {
      const nextMatch = matches.findIndex(match => match.from >= start);
      active = nextMatch === -1 ? 0 : nextMatch;
    } else if (reset || active < 0) active = 0;
    active = Math.min(active, matches.length - 1);
    paint(reveal);
  }

  function move(step) {
    if (!matches.length) return;
    active = (active + step + matches.length) % matches.length;
    paint(true);
  }

  function toggleReplace(open) {
    if (open && !isEditing()) edit();
    replaceRow.classList.toggle('hidden', !open);
    replaceToggle.setAttribute('aria-expanded', String(open));
  }

  function open(replace = false) {
    const selection = editor.selection;
    const selected = window.getSelection();
    const inNote = preview().some(element => element.contains(selected.anchorNode) && element.contains(selected.focusNode));
    const text = isEditing() ? editor.text.slice(selection.from, selection.to) : inNote ? selected.toString() : '';
    const wasClosed = panel.classList.contains('hidden');
    panel.classList.remove('hidden');
    if (wasClosed && text && !/[\r\n]/.test(text)) query.value = text;
    if (replace) toggleReplace(true);
    refresh({ reset: wasClosed, reveal: wasClosed && !!query.value });
    query.focus();
    query.select();
  }

  function close({ focus = false } = {}) {
    if (panel.classList.contains('hidden')) return false;
    panel.classList.add('hidden');
    toggleReplace(false);
    clearReadingHighlights();
    editor.highlight([], -1);
    matches = [];
    active = -1;
    if (focus) {
      if (isEditing()) editor.focus();
      else document.getElementById('note-find-open').focus();
    }
    return true;
  }

  function replace(all) {
    if (!matches[active] || !isEditing()) return;
    const start = matches[active].from;
    const insert = replacement.value;
    editor.replace((all ? matches : [matches[active]]).map(match => ({ ...match, insert })));
    refresh({ start: start + insert.length, reveal: true });
  }

  query.oninput = () => refresh({ reset: true, reveal: true });
  query.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    move(event.shiftKey ? -1 : 1);
  };
  replacement.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    replace(false);
  };
  caseToggle.onclick = () => {
    caseSensitive = !caseSensitive;
    caseToggle.setAttribute('aria-pressed', String(caseSensitive));
    refresh({ reset: true, reveal: true });
  };
  previous.onclick = () => move(-1);
  next.onclick = () => move(1);
  replaceToggle.onclick = () => {
    const open = replaceRow.classList.contains('hidden');
    toggleReplace(open);
    if (open) replacement.focus();
  };
  replaceOne.onclick = () => replace(false);
  replaceAll.onclick = () => replace(true);
  document.getElementById('note-find-close').onclick = () => close({ focus: true });
  document.getElementById('note-find-open').onclick = () => open();

  return { open, close, refresh, stopReplacing: () => toggleReplace(false) };
}
