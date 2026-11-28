import { TableEditor } from './table-editor.js';
import { renderMarkdown, taskLine } from './markdown.js';
import {
  Compartment, Decoration, EditorSelection, EditorState, EditorView, Prec, Transaction,
  ViewPlugin, WidgetType, defaultKeymap, ensureSyntaxTree, history, historyKeymap, insertNewlineContinueMarkupCommand,
  keymap, StateField, markdown, markdownLanguage, syntaxTree
} from './editor-deps.js';

const editorMode = new Compartment();
const searchMarks = new Compartment();
const markerNames = new Set(['HeaderMark', 'EmphasisMark', 'StrikethroughMark', 'CodeMark', 'QuoteMark']);
const inlineStyles = {
  StrongEmphasis: 'live-bold',
  Emphasis: 'live-italic',
  Strikethrough: 'live-strike',
  InlineCode: 'live-code',
  Link: 'live-link',
  Image: 'live-link',
  Autolink: 'live-link'
};

class ListMarker extends WidgetType {
  constructor(label, taskPosition) {
    super();
    this.label = label;
    this.taskPosition = taskPosition;
  }

  eq(other) { return this.label === other.label && this.taskPosition === other.taskPosition; }

  toDOM(view) {
    if (this.taskPosition === undefined) {
      const bullet = document.createElement('span');
      bullet.className = 'live-bullet';
      bullet.setAttribute('aria-hidden', 'true');
      bullet.textContent = this.label;
      return bullet;
    }

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = this.label !== ' ';
    checkbox.className = 'task-checkbox live-task';
    checkbox.setAttribute('aria-label', 'Completa attività');
    // Keep the caret and its rendered line stable while toggling the checkbox.
    checkbox.onmousedown = event => {
      if (view.hasFocus) event.preventDefault();
    };
    checkbox.onchange = () => {
      view.dispatch({
        changes: { from: this.taskPosition, to: this.taskPosition + 1, insert: checkbox.checked ? 'x' : ' ' },
        userEvent: 'input'
      });
    };
    return checkbox;
  }
}

class ImagePreview extends WidgetType {
  constructor(text, from, loadAsset) {
    super();
    this.text = text;
    this.from = from;
    this.loadAsset = loadAsset;
  }

  eq(other) { return this.from === other.from && this.text === other.text; }

  toDOM(view) {
    const widget = document.createElement('span');
    widget.className = 'live-image';
    widget.innerHTML = renderMarkdown(this.text);
    widget.replaceChildren(...widget.firstElementChild.childNodes);
    widget.addEventListener('click', event => {
      if (event.target.closest('a')) event.preventDefault();
      view.focus();
      view.dispatch({ selection: { anchor: this.from } });
    });
    for (const img of widget.querySelectorAll('[data-brain-asset]')) {
      img.addEventListener('load', () => view.requestMeasure(), { once: true });
      this.loadAsset(img);
    }
    return widget;
  }

  destroy(dom) {
    for (const img of dom.querySelectorAll('[data-blob-url]')) URL.revokeObjectURL(img.dataset.blobUrl);
  }
}

function selectionTouches(selection, from, to) {
  return selection.ranges.some(range => range.from <= to && range.to >= from);
}

function liveDecorations(view, loadAsset) {
  const { doc, selection } = view.state;
  const ranges = [];
  const yamlEnd = frontmatterEnd(doc);
  const mark = (from, to, className) => {
    if (from < to) ranges.push(Decoration.mark({ class: className }).range(from, to));
  };
  const hide = (from, to, widget) => {
    if (from < to) ranges.push(Decoration.replace({ widget }).range(from, to));
  };

  for (const visible of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from: Math.max(visible.from, yamlEnd),
      to: Math.max(visible.to, yamlEnd),
      enter({ name, from, to, node }) {
        if (name === 'Table') return false;
        if (to <= yamlEnd) return false;
        const line = doc.lineAt(from);
        const editingLine = view.hasFocus && selectionTouches(selection, line.from, line.to);
        const heading = /^(ATX|Setext)Heading([1-6])$/.exec(name);
        if (heading) {
          ranges.push(Decoration.line({ class: 'live-heading live-h' + heading[2] }).range(line.from));
        }

        if (name === 'WikiLink' || name === 'WikiImage') {
          if (!editingLine) {
            if (name === 'WikiImage') {
              hide(from, to, new ImagePreview(doc.sliceString(from, to), from, loadAsset));
            } else {
              const pipe = doc.sliceString(from + 2, to - 2).indexOf('|');
              hide(from, pipe < 0 ? from + 2 : from + 3 + pipe);
              hide(to - 2, to);
            }
          }
          mark(from, to, 'live-link');
          return false;
        }
        if (name === 'Link' || name === 'Image') {
          mark(from, to, 'live-link');
          if (!editingLine && doc.lineAt(to).number === line.number) {
            if (name === 'Image' && node.getChild('URL')) {
              hide(from, to, new ImagePreview(doc.sliceString(from, to), from, loadAsset));
              return false;
            }
            const opening = node.firstChild;
            const closing = node.getChildren('LinkMark')[1];
            if (opening?.name === 'LinkMark' && closing?.name === 'LinkMark') {
              hide(opening.from, opening.to);
              hide(closing.from, to);
            }
            return false;
          }
        } else if (inlineStyles[name]) {
          mark(from, to, inlineStyles[name]);
        }

        if (name === 'ListMark') {
          const task = taskLine.exec(doc.sliceString(from, line.to));
          if (task) {
            const check = from + task[1].length + 1;
            const end = check + 2 + task[3].length;
            if (!editingLine || !selection.ranges.some(range => range.from < end && range.to > from)) {
              hide(from, end, new ListMarker(task[2], check));
              ranges.push(Decoration.line({ class: 'live-task-line' }).range(line.from));
            }
            return;
          }
        }
        if (editingLine) return;
        if (markerNames.has(name)) {
          const parent = node.parent?.name;
          if (name === 'CodeMark' && parent !== 'InlineCode') return;
          if (name === 'HeaderMark' && parent?.startsWith('Setext')) return;
          const end = /^(?:HeaderMark|QuoteMark)$/.test(name)
            ? to + (/^[ \t]+/.exec(doc.sliceString(to, line.to))?.[0].length || 0) : to;
          hide(from, end);
        }
        if (name === 'ListMark' && node.parent?.parent?.name === 'BulletList') {
          hide(from, to, new ListMarker('•'));
        }
      }
    });
  }
  return Decoration.set(ranges, true);
}

function makeLivePreview(loadAsset) {
  const inlinePreview = ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = liveDecorations(view, loadAsset); }

    update(update) {
      if (update.docChanged || update.selectionSet || update.focusChanged || update.viewportChanged ||
          syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = liveDecorations(update.view, loadAsset);
      }
    }
  }, { decorations: plugin => plugin.decorations });

  function blockDecorations(state) {
    const ranges = [];
    const start = frontmatterEnd(state.doc);
    if (start) {
      const end = state.doc.lineAt(start - 1).to;
      ranges.push(Decoration.replace({ block: true }).range(0, end));
    }
    for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
      if (node.name !== 'Table' || node.from < start) continue;
      const widget = new TableEditor(state.doc.sliceString(node.from, node.to), node.from, loadAsset);
      ranges.push(Decoration.replace({ block: true, widget }).range(node.from, node.to));
    }
    return Decoration.set(ranges);
  }
  const blocks = StateField.define({
    create: blockDecorations,
    update(previous, transaction) {
      return transaction.docChanged || syntaxTree(transaction.startState) !== syntaxTree(transaction.state)
        ? blockDecorations(transaction.state) : previous;
    },
    provide: field => [
      EditorView.decorations.from(field),
      EditorState.transactionFilter.of(transaction => {
        const { startState } = transaction;
        const yamlEnd = frontmatterEnd(startState.doc);
        const main = startState.selection.main;
        if (yamlEnd && main.empty && main.head === yamlEnd && transaction.isUserEvent('delete.backward')
            && transaction.changes.mapPos(yamlEnd) < yamlEnd) return [];
        // A note containing only properties can end on the closing delimiter.
        if (yamlEnd && yamlEnd === startState.doc.length && startState.doc.lineAt(yamlEnd).text
            && transaction.isUserEvent('input') && transaction.changes.mapPos(yamlEnd, -1) === yamlEnd
            && transaction.newDoc.length > yamlEnd && transaction.newDoc.sliceString(yamlEnd, yamlEnd + 1) !== '\n') {
          return [transaction, { changes: { from: yamlEnd, insert: '\n' }, sequential: true }];
        }
        const next = transaction.newSelection.main;
        const bodyStart = transaction.docChanged ? frontmatterEnd(transaction.newDoc) : yamlEnd;
        if (next.empty && next.head < bodyStart) {
          return [transaction, { selection: { anchor: bodyStart } }];
        }
        if (transaction.annotation(Transaction.userEvent) !== 'select' || !transaction.selection) return transaction;
        const before = transaction.startState.selection;
        const blocks = transaction.startState.field(field);
        const ranges = transaction.selection.ranges.map((range, index) => {
          const previous = before.ranges[index];
          if (!previous || previous.head === range.head) return range;
          let boundary;
          blocks.between(range.head, range.head, (from, to) => {
            if (from < range.head && range.head < to) boundary = range.head > previous.head ? to : from;
          });
          if (boundary === undefined) return range;
          return range.empty ? EditorSelection.cursor(boundary) : EditorSelection.range(range.anchor, boundary);
        });
        if (ranges.every((range, index) => range === transaction.selection.ranges[index])) return transaction;
        return [transaction, { selection: EditorSelection.create(ranges, transaction.selection.mainIndex) }];
      })
    ]
  });
  return [inlinePreview, blocks];
}

const wikiLinks = {
  defineNodes: ['WikiLink', 'WikiImage'],
  parseInline: [{
    name: 'WikiLink',
    before: 'Link',
    parse(context, next, position) {
      const image = next === 33;
      const open = image ? position + 1 : position;
      if (context.char(open) !== 91 || context.char(open + 1) !== 91) return -1;
      for (let end = open + 2; end < context.end; end++) {
        const char = context.char(end);
        if (char === 10 || char === 91) return -1;
        if (char !== 93) continue;
        if (end === open + 2 || context.char(end + 1) !== 93) return -1;
        return context.addElement(context.elt(image ? 'WikiImage' : 'WikiLink', position, end + 2));
      }
      return -1;
    }
  }]
};

const markdownSupport = markdown({ base: markdownLanguage, extensions: wikiLinks, completeHTMLTags: false });
const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

function continueChecklist(view) {
  const { state } = view;
  const { head, empty } = state.selection.main;
  if (!empty || head < frontmatterEnd(state.doc)) return false;
  const line = state.doc.lineAt(head);
  if (!/^[\t >]*[-+*][\t ]+\[[ xX]\]/.test(line.text)) return false;
  const tree = ensureSyntaxTree(state, line.to, 50) || syntaxTree(state);
  let node = tree.resolveInner(head, -1);
  while (node && node.name !== 'ListItem') {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') return false;
    node = node.parent;
  }
  const mark = node?.getChild('ListMark');
  if (!mark || mark.from < line.from) return false;
  const task = taskLine.exec(state.doc.sliceString(mark.from, line.to));
  if (!task || head < mark.from + task[1].length + 3) return false;

  if (!task[4] && task[3] && head === line.to) {
    if (continueMarkup(view)) return true;
    view.dispatch({
      changes: { from: mark.from, to: line.to },
      selection: { anchor: mark.from },
      scrollIntoView: true,
      userEvent: 'input'
    });
    return true;
  }
  const prefix = state.doc.sliceString(line.from, mark.from) + task[1];
  const insert = (task[4] ? '' : ' ') + '\n' + prefix + '[ ] ';
  view.dispatch({
    changes: { from: head, insert },
    selection: { anchor: head + insert.length },
    scrollIntoView: true,
    userEvent: 'input'
  });
  return true;
}

const checklistKeys = Prec.highest(keymap.of([{ key: 'Enter', run: continueChecklist }]));

export function frontmatterEnd(doc) {
  if (doc.line(1).text.trim() !== '---') return 0;
  for (let number = 2; number <= doc.lines; number++) {
    const line = doc.line(number);
    if (line.text.trim() === '---') return Math.min(line.to + 1, doc.length);
  }
  return 0;
}

export function noteHeadings(state) {
  const { doc } = state;
  const start = frontmatterEnd(doc);
  const tree = ensureSyntaxTree(state, doc.length, 100) || syntaxTree(state);
  const headings = [];
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    const match = /^(ATX|Setext)Heading([1-6])$/.exec(node.name);
    if (!match || node.from < start) continue;
    const line = doc.lineAt(node.from);
    const label = match[1] === 'ATX'
      ? line.text.replace(/^ {0,3}#{1,6}(?:\s+|$)/, '').replace(/\s+#+\s*$/, '').trim()
      : doc.sliceString(node.from, doc.lineAt(node.to).from).trim().replace(/\n/g, ' ');
    headings.push({ label: label || 'Titolo vuoto', level: Number(match[2]), line: line.number, from: line.from, end: doc.length });
  }

  const parents = [];
  let previousRoot = null;
  for (const heading of headings) {
    while (parents.length && parents.at(-1).level >= heading.level) parents.pop().end = heading.from;
    const parent = parents.at(-1);
    heading.parent = parent?.from;
    const previous = parent ? parent.lastChild : previousRoot;
    if (previous && previous.level === heading.level) {
      heading.previous = previous.from;
      previous.next = heading.from;
    }
    if (parent) parent.lastChild = heading;
    else previousRoot = heading;
    parents.push(heading);
  }
  return headings;
}

export function createEditor(parent, { onChange, loadAsset }) {
  const livePreview = makeLivePreview(loadAsset);
  const extensions = [
    editorMode.of([]),
    history(),
    keymap.of([...defaultKeymap, ...historyKeymap]),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ 'aria-label': 'Contenuto del file', spellcheck: 'true' }),
    EditorView.cspNonce.of(document.getElementById('editor-style').nonce),
    EditorView.scrollMargins.of(() => ({ top: document.getElementById('note-tools').offsetHeight + 16 })),
    searchMarks.of([]),
    EditorView.updateListener.of(update => {
      if (update.docChanged) onChange();
    })
  ];
  const view = new EditorView({ parent, extensions });
  let lineEnding = '\n';
  let isMarkdown = false;
  let live = false;

  function mode() { return isMarkdown ? [markdownSupport, checklistKeys, ...(live ? [livePreview] : [])] : []; }

  return {
    get text() { return view.state.doc.toString(); },
    get value() { return this.text.replaceAll('\n', lineEnding); },
    get selection() { return view.state.selection.main; },
    get focused() { return view.hasFocus; },
    get composing() { return view.composing; },
    focus() { view.focus(); },
    anchorAt(y) {
      const top = view.documentTop;
      if (y < top) return { offset: top - y };
      const block = view.lineBlockAtHeight(y - top);
      const row = [...parent.querySelectorAll('.live-table tr[data-source-line]')].find(element => {
        const rect = element.getBoundingClientRect();
        return rect.top <= y && y < rect.bottom;
      });
      if (row) {
        const rect = row.getBoundingClientRect();
        return { line: Number(row.dataset.sourceLine), fraction: (y - rect.top) / rect.height };
      }
      const fraction = Math.max(0, Math.min(1, (y - top - block.top) / (block.height || 1)));
      return { line: view.state.doc.lineAt(block.from).number, fraction,
        offset: top + block.top + block.height * fraction - y };
    },
    anchorY({ line, fraction = 0 }) {
      if (line === undefined) return view.documentTop;
      const row = parent.querySelector('.live-table tr[data-source-line="' + line + '"]');
      if (row) {
        const rect = row.getBoundingClientRect();
        return rect.top + rect.height * fraction;
      }
      const block = view.lineBlockAt(view.state.doc.line(Math.min(view.state.doc.lines, line)).from);
      return view.documentTop + block.top + block.height * fraction;
    },
    headings() { return noteHeadings(view.state); },
    setDocument(content, markdownFile) {
      lineEnding = content.includes('\r\n') && !/(?<!\r)\n|\r(?!\n)/.test(content) ? '\r\n' : '\n';
      isMarkdown = markdownFile;
      live = false;
      view.setState(EditorState.create({ doc: content, extensions }));
      view.dispatch({ effects: editorMode.reconfigure(mode()) });
    },
    setLive(enabled) {
      if (live === enabled) return;
      live = enabled;
      const bodyStart = live ? frontmatterEnd(view.state.doc) : 0;
      const selection = view.state.selection.main;
      view.dispatch({
        effects: editorMode.reconfigure(mode()),
        ...(selection.empty && selection.head < bodyStart ? { selection: { anchor: bodyStart } } : {})
      });
    },
    select(from, to = from, scroll = false) {
      const length = view.state.doc.length;
      const start = Math.min(length, from);
      const end = Math.min(length, to);
      view.dispatch({
        selection: EditorSelection.single(start, end),
        effects: scroll ? EditorView.scrollIntoView(start, { y: 'center' }) : []
      });
    },
    reveal(position) {
      view.dispatch({ effects: EditorView.scrollIntoView(position, { y: 'center' }) });
    },
    replaceDocument(content) {
      const insert = content.replace(/\r\n?/g, '\n');
      if (insert === this.text) return;
      this.replace({ from: 0, to: view.state.doc.length, insert }, Math.min(insert.length, this.selection.head));
    },
    replace(changes, position) {
      view.dispatch({ changes, ...(position === undefined ? {} : { selection: { anchor: position } }),
        annotations: Transaction.userEvent.of('input') });
    },
    highlight(matches, active) {
      const decorations = matches.map(({ from, to }, index) =>
        Decoration.mark({ class: index === active ? 'note-match current' : 'note-match' }).range(from, to));
      view.dispatch({ effects: searchMarks.reconfigure(EditorView.decorations.of(Decoration.set(decorations))) });
    }
  };
}
