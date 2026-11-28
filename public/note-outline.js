export function sectionMove(text, source, target) {
  const moveUp = target.from < source.from;
  const from = moveUp ? target.from : source.from;
  const middle = moveUp ? source.from : source.end;
  const to = moveUp ? source.end : target.end;
  const first = text.slice(from, middle);
  const second = text.slice(middle, to);
  // A final section can end without a newline. Put the separator between the moved sections.
  const lastHasNewline = second.endsWith('\n');
  const insert = lastHasNewline ? second + first : second + '\n' + first.slice(0, -1);
  return { from, to, insert, position: moveUp ? from : from + second.length + Number(!lastHasNewline) };
}

export function createNoteOutline({ editor, previewHeading, edit, isEditing }) {
  const panel = document.getElementById('note-outline');
  const list = document.getElementById('note-outline-list');
  const toggle = document.getElementById('note-outline-toggle');
  let dragged = null;

  function jump(heading) {
    if (isEditing()) {
      editor.focus();
      editor.select(heading.from, heading.from, true);
      return;
    }
    const element = previewHeading(heading.line);
    if (element) element.scrollIntoView({ block: 'start' });
    else {
      edit();
      editor.select(heading.from, heading.from, true);
    }
  }

  function render(focusPosition) {
    if (panel.classList.contains('hidden')) return;
    const headings = editor.headings();
    if (!headings.length) {
      const empty = document.createElement('li');
      empty.textContent = 'La nota non ha titoli.';
      empty.className = 'outline-empty';
      list.replaceChildren(empty);
      return;
    }
    const positions = new Map(headings.map(heading => [heading.from, heading]));
    function move(source, target) {
      if (!target || source.from === target.from || source.parent !== target.parent || source.level !== target.level) return;
      const { position, ...change } = sectionMove(editor.text, source, target);
      if (!isEditing()) edit();
      editor.replace(change, position);
      render(position);
    }

    let focus;
    const minLevel = Math.min(...headings.map(heading => heading.level));
    const rows = headings.map(heading => {
      const row = document.createElement('li');
      row.className = 'outline-row';
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'outline-heading';
      item.style.setProperty('--outline-indent', heading.level - minLevel);
      item.textContent = heading.label;
      item.title = heading.label;
      item.onclick = () => jump(heading);
      if (heading.from === focusPosition || (focusPosition === undefined && list.contains(document.activeElement)
        && document.activeElement.closest('li')?.dataset.position === String(heading.from))) focus = item;
      row.dataset.position = heading.from;
      row.append(item);
      for (const [target, glyph, label] of [[heading.previous, '↑', 'Sposta su'], [heading.next, '↓', 'Sposta giù']]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'outline-move';
        button.textContent = glyph;
        button.setAttribute('aria-label', label + ' ' + heading.label);
        button.title = label;
        button.disabled = target === undefined;
        button.onclick = () => move(heading, positions.get(target));
        row.append(button);
      }
      item.draggable = heading.previous !== undefined || heading.next !== undefined;
      item.ondragstart = event => {
        dragged = heading;
        event.dataTransfer.setData('text/plain', heading.label);
        event.dataTransfer.effectAllowed = 'move';
      };
      item.ondragend = () => { dragged = null; };
      row.ondragover = event => {
        if (!dragged || dragged === heading || dragged.parent !== heading.parent || dragged.level !== heading.level) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
      };
      row.ondrop = event => {
        if (!dragged) return;
        event.preventDefault();
        move(dragged, heading);
        dragged = null;
      };
      return row;
    });
    list.replaceChildren(...rows);
    focus?.focus({ preventScroll: true });
  }

  toggle.onclick = () => {
    const open = !panel.classList.toggle('hidden');
    toggle.setAttribute('aria-expanded', String(open));
    if (open) render();
  };
  return { render };
}
