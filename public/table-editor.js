import { WidgetType, Transaction, undo, redo } from './editor-deps.js';
import { decodeCell, encodeCell, inline, readTable, tableMarkup } from './markdown.js';

const rowText = cells => '| ' + cells.join(' | ') + ' |';

export class TableEditor extends WidgetType {
  constructor(text, from, loadAsset) {
    super();
    Object.assign(this, { text, from, loadAsset });
  }

  eq(other) { return this.from === other.from && this.text === other.text; }

  updateDOM(dom, view) {
    if (dom.tableSource !== this.text) return false;
    dom.dataset.from = this.from;
    const firstLine = view.state.doc.lineAt(this.from).number;
    for (const row of dom.querySelector('table').rows) {
      row.dataset.sourceLine = firstLine + (row.rowIndex ? row.rowIndex + 1 : 0);
    }
    return true;
  }

  destroy(dom) {
    for (const img of dom.querySelectorAll('[data-blob-url]')) URL.revokeObjectURL(img.dataset.blobUrl);
  }

  toDOM(view) {
    const dom = document.createElement('div');
    dom.className = 'markdown live-table';
    dom.dataset.from = this.from;
    dom.tableSource = this.text;
    const model = readTable(this.text);
    dom.innerHTML = tableMarkup(model, view.state.doc.lineAt(this.from).number);
    const table = dom.querySelector('table');
    const columns = table.rows[0].cells.length;
    const loadImages = parent => {
      for (const img of parent.querySelectorAll('[data-brain-asset]')) {
        img.onload = () => view.requestMeasure();
        this.loadAsset(img);
      }
    };
    loadImages(dom);

    function commit(lines, retainDOM) {
      const from = Number(dom.dataset.from);
      const old = dom.tableSource;
      const text = lines.join('\n');
      if (text === old) return;
      if (retainDOM) dom.tableSource = text;
      // Keep positions elsewhere in the table stable for history and selections.
      let start = 0, end = 0;
      while (start < old.length && start < text.length && old[start] === text[start]) start++;
      while (end < old.length - start && end < text.length - start &&
             old[old.length - 1 - end] === text[text.length - 1 - end]) end++;
      view.dispatch({ changes: { from: from + start, to: from + old.length - end,
        insert: text.slice(start, text.length - end) }, annotations: Transaction.userEvent.of('input') });
    }

    function add(kind) {
      const lines = dom.tableSource.split('\n');
      const from = dom.dataset.from;
      if (kind === 'row') lines.push(rowText(Array(columns).fill('')));
      else {
        for (let i = 0; i < lines.length; i++) {
          const cells = i === 1 ? [...model.separators] : [...model.rows[i === 0 ? 0 : i - 1]];
          while (cells.length < columns) cells.push(i === 1 ? '---' : '');
          cells.push(i === 1 ? '---' : '');
          lines[i] = rowText(cells);
        }
      }
      commit(lines, false);
      const updated = view.dom.querySelector('.live-table[data-from="' + from + '"] table');
      updated?.rows[kind === 'row' ? updated.rows.length - 1 : 0].cells[kind === 'row' ? 0 : columns].click();
    }

    function edit(cell) {
      if (cell.querySelector('textarea')) return;
      const row = cell.parentElement.rowIndex, col = cell.cellIndex;
      const field = document.createElement('textarea');
      field.rows = 1;
      field.setAttribute('aria-label', cell.getAttribute('aria-label'));
      field.value = decodeCell(model.rows[row][col] || '');
      const display = cell.firstElementChild;
      cell.append(field);
      display.hidden = true;
      const resize = () => {
        field.style.height = 'auto';
        field.style.height = field.scrollHeight + 'px';
        view.requestMeasure();
      };
      field.oninput = () => {
        const raw = encodeCell(field.value);
        const cells = model.rows[row];
        while (cells.length <= col) cells.push('');
        cells[col] = raw;
        const lines = dom.tableSource.split('\n');
        lines[row === 0 ? 0 : row + 1] = rowText(cells);
        commit(lines, true);
        resize();
      };
      field.onblur = () => {
        for (const img of display.querySelectorAll('[data-blob-url]')) URL.revokeObjectURL(img.dataset.blobUrl);
        display.innerHTML = inline(decodeCell(model.rows[row][col] || ''));
        display.hidden = false;
        field.remove();
        loadImages(display);
        view.requestMeasure();
      };
      field.onkeydown = event => {
        if (event.isComposing) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
          event.preventDefault();
          (event.shiftKey ? redo : undo)(view);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          view.dispatch({ selection: { anchor: Number(dom.dataset.from) + dom.tableSource.length } });
          view.focus();
          return;
        }
        if (event.key !== 'Tab' && event.key !== 'Enter') return;
        const index = row * columns + col + (event.shiftKey ? -1 : 1) * (event.key === 'Tab' ? 1 : columns);
        if (index < 0) return;
        event.preventDefault();
        if (index >= table.rows.length * columns) add('row');
        else table.rows[Math.floor(index / columns)].cells[index % columns].click();
      };
      field.focus();
      resize();
    }

    for (const row of table.rows) for (const cell of row.cells) {
      cell.tabIndex = 0;
      cell.setAttribute('aria-label', 'Riga ' + (row.rowIndex + 1) + ', colonna ' + (cell.cellIndex + 1));
      cell.onclick = event => { if (event.target.closest('a')) event.preventDefault(); edit(cell); };
      cell.onkeydown = event => {
        if (event.target === cell && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault();
          edit(cell);
        }
      };
    }
    const actions = document.createElement('div');
    actions.className = 'table-actions';
    for (const [kind, label] of [['row', '+ Riga'], ['column', '+ Colonna']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.onclick = () => add(kind);
      actions.append(button);
    }
    dom.append(actions);
    return dom;
  }
}
