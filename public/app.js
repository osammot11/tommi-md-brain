import { uploadFiles } from './upload.js';
import { renderMarkdown, frontmatter, propertyRows, parseProperties, updateProperties, fillTemplate } from './markdown.js';
import { createEditor } from './editor.js';
import { createNoteFind } from './note-find.js';
import { createNoteOutline } from './note-outline.js';
import { createNoteGraph } from './note-graph.js';
import { desktopBytes, enableDesktop, isDesktop, native } from './desktop.js';

const $ = id => document.getElementById(id);
const state = { folder: '', file: null, content: '', saved: '', modifiedAt: '', contentHash: '', folders: [], search: '', editing: false, sourceMode: false, view: 'files', noticeTimer: null, selectedVersion: null };
const els = Object.fromEntries(['login','app','login-form','login-error','password','items','empty','search-empty','folder-tree','context-menu','breadcrumbs','page-title','page-subtitle','browser-view','trash-view','trash-items','trash-empty','file-view','file-title','preview','editor','binary-preview','editor-controls','preview-tab','edit-tab','save-button','dirty-indicator','search','upload-input','dialog','dialog-form','dialog-title','dialog-description','dialog-fields','dialog-submit','dialog-eyebrow','notice','drop-overlay','sidebar','properties-panel','properties-list','format-toolbar','links-panel','outbound-links','backlinks','history-dialog','history-list','history-preview','history-restore','backup-dialog','backup-details'].map(id => [id,$(id)]));
const expandedFolders = new Set();
const noteTabs = new Map();
let catalog = [];
let catalogLayout = '';
let countTimer;
const mobileLayout = matchMedia('(max-width: 760px)');
if (isDesktop) document.documentElement.classList.add('is-desktop');
const localChanges = new Set(['/api/file', '/api/files', '/api/folders', '/api/items', '/api/move', '/api/upload', '/api/trash/restore', '/api/versions/restore', '/api/note-compose']);
let scheduleSync, autosaveTimer, saving, staleDraft = false, fileRequest = 0, fileSession = 0;
let renderedItems, renderedTrash;
let graphScope = '';
const noteGraph = createNoteGraph($('graph-view'), { openNote: entry => openFile(entry).catch(handle) });
let fileList;
const fileSortKey = 'brain.file-sort';
const sortFields = { name: 'asc', modifiedAt: 'desc', size: 'desc' };
const sortDescriptions = {
  name: { asc: 'dalla A alla Z', desc: 'dalla Z alla A' },
  modifiedAt: { asc: 'meno recenti prima', desc: 'più recenti prima' },
  size: { asc: 'più piccoli prima', desc: 'più grandi prima' }
};
const fileCollator = new Intl.Collator('it', { numeric: true, sensitivity: 'base' });
let fileSort = { field: 'modifiedAt', direction: 'desc' };
try {
  const saved = JSON.parse(localStorage.getItem(fileSortKey));
  if (saved && Object.hasOwn(sortFields, saved.field) && ['asc', 'desc'].includes(saved.direction)) fileSort = saved;
} catch { /* Use the default when there is no valid preference. */ }

const isMarkdown = path => /\.(md|markdown)$/i.test(path || '');
let outlineTimer;
let searchRefreshPending = false;
let previewFile;
let previewContent;
let restoreScrollFrame;
let activeProperty;
let propertiesSnapshot;
for (const event of ['wheel', 'pointerdown', 'keydown']) {
  els['file-view'].addEventListener(event, () => cancelAnimationFrame(restoreScrollFrame), { passive: true });
}
const editor = createEditor(els.editor, { onChange: onEditorChange, loadAsset: resolveImage });
function onEditorChange() {
  state.content = editor.value;
  renderProperties();
  updateDirty();
  scheduleAutosave();
  scheduleCount();
  clearTimeout(outlineTimer);
  outlineTimer = setTimeout(() => outline.render(), 130);
  if (!searchRefreshPending) {
    searchRefreshPending = true;
    queueMicrotask(() => {
      searchRefreshPending = false;
      noteFind.refresh();
    });
  }
}
const noteFind = createNoteFind({
  editor,
  preview: () => $('file-title').hasAttribute('data-source-line') ? [$('file-title'), els.preview] : [els.preview],
  edit: () => selectTab(true, false),
  isEditing: () => state.editing
});
const outline = createNoteOutline({
  editor,
  previewHeading: line => els['file-view'].querySelector('[data-source-line="' + line + '"]'),
  edit: () => selectTab(true),
  isEditing: () => state.editing
});
new ResizeObserver(() => {
  els['file-view'].style.setProperty('--note-tools-height', $('note-tools').offsetHeight + 'px');
}).observe($('note-tools'));

async function api(path, options = {}) {
  if (isDesktop) {
    const bytes = await desktopBytes(path, options);
    if (options.method && options.method !== 'GET' && localChanges.has(path.split('?')[0])) scheduleSync?.();
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  const res = await fetch(path, { credentials: 'same-origin', ...options, headers: { ...(options.body && !(options.body instanceof Blob) ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/login') showLogin();
    throw Object.assign(new Error(payload.error || `Errore ${res.status}`), { status: res.status });
  }
  return payload;
}
function json(method, path, body) { return api(path, { method, body: JSON.stringify(body) }); }
function showLogin() { noteFind.close(); els.login.classList.remove('hidden'); els.app.classList.add('hidden'); els.password.focus(); }
function showApp() { els.login.classList.add('hidden'); els.app.classList.remove('hidden'); }
function notice(message, isError = false) {
  els.notice.textContent = message; els.notice.classList.toggle('notice-error', isError); els.notice.classList.remove('hidden');
  clearTimeout(state.noticeTimer); state.noticeTimer = setTimeout(() => els.notice.classList.add('hidden'), 4200);
}
function handle(error) { notice(error.message || String(error), true); }
function pathName(path) { return path.split('/').pop() || 'Tutti i file'; }
function parent(path) { return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''; }
function join(folder, name) { return folder ? `${folder}/${name}` : name; }
function formatSize(bytes) { return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`; }
function formatDate(iso) { return new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso)); }
function iconFor(entry) { if (entry.type === 'folder') return ['⌑', 'folder']; if (/\.(md|markdown)$/i.test(entry.name)) return ['MD', 'md']; return [entry.name.split('.').pop().slice(0, 3).toUpperCase() || 'FILE', '']; }
function dirty() { return state.file && state.content !== state.saved; }
function updateDirty() {
  els['save-button'].disabled = !dirty() || !!saving || staleDraft;
  els['dirty-indicator'].textContent = staleDraft ? 'Il file è cambiato sul disco' : dirty() ? 'Modifiche non salvate' : 'Tutte le modifiche salvate';
  $('save-draft-copy').classList.toggle('hidden', !staleDraft || !dirty());
}
function confirmLeave() { return !dirty() || confirm('Ci sono modifiche non salvate. Vuoi uscire senza salvarle?'); }

function updateCount() {
  const content = state.file ? state.content.trim() : '';
  const words = (content.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[’'-][\p{L}\p{M}\p{N}]+)*/gu) || []).length;
  $('document-count').textContent = `${words.toLocaleString('it-IT')} ${words === 1 ? 'parola' : 'parole'}`;
}
function scheduleCount() {
  clearTimeout(countTimer);
  countTimer = setTimeout(updateCount, 120);
}

function updateSidebarButton() {
  const open = mobileLayout.matches
    ? els.app.classList.contains('sidebar-open')
    : !els.app.classList.contains('sidebar-tucked');
  $('menu-button').setAttribute('aria-expanded', String(open));
}
function toggleSidebar() {
  if (mobileLayout.matches) {
    els.app.classList.toggle('sidebar-open');
    if (els.app.classList.contains('sidebar-open')) $('sidebar-close').focus();
  } else {
    els.app.classList.toggle('sidebar-tucked');
  }
  updateSidebarButton();
}
function closeMobileSidebar(restoreFocus = false) {
  if (!els.app.classList.contains('sidebar-open')) return;
  els.app.classList.remove('sidebar-open');
  updateSidebarButton();
  if (restoreFocus || els.sidebar.contains(document.activeElement)) $('menu-button').focus();
}
mobileLayout.addEventListener('change', () => {
  closeMobileSidebar();
  updateSidebarButton();
});
updateSidebarButton();

function enableSidebarResize() {
  const handle = $('sidebar-resizer');
  let drag;
  const preferenceKey = () => mobileLayout.matches ? 'brain.drawer-width' : 'brain.sidebar-width';
  const widthProperty = () => mobileLayout.matches ? '--drawer-width' : '--sidebar-width';
  function limits() {
    const available = document.documentElement.clientWidth;
    const max = mobileLayout.matches ? Math.max(1, available - 44) : Math.min(640, available - 420);
    return { min: Math.min(200, max), max };
  }
  function apply(width) {
    const { min, max } = limits();
    const size = Math.round(Math.max(min, Math.min(max, width)));
    els.sidebar.style.setProperty(widthProperty(), size + 'px');
  }
  function saveWidth() {
    try { localStorage.setItem(preferenceKey(), String(els.sidebar.offsetWidth)); } catch { /* Session only. */ }
  }
  function restore() {
    const { min, max } = limits();
    handle.setAttribute('aria-valuemin', min);
    handle.setAttribute('aria-valuemax', max);
    let saved;
    try { saved = Number(localStorage.getItem(preferenceKey())); } catch { /* Session only. */ }
    if (saved > 0 && Number.isFinite(saved)) apply(saved);
    else if (els.sidebar.style.getPropertyValue(widthProperty())) apply(parseFloat(els.sidebar.style.getPropertyValue(widthProperty())));
  }
  function endDrag(event) {
    if (!drag || (event.type !== 'blur' && drag.id !== event.pointerId)) return;
    drag = null;
    window.removeEventListener('blur', endDrag);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
    handle.classList.remove('dragging');
    saveWidth();
  }
  handle.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    drag = { id: event.pointerId, x: event.clientX, width: els.sidebar.offsetWidth };
    window.addEventListener('blur', endDrag);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    handle.setPointerCapture(event.pointerId);
    handle.classList.add('dragging');
  };
  function move(event) {
    if (drag?.id === event.pointerId) apply(drag.width + event.clientX - drag.x);
  }
  handle.onkeydown = event => {
    const width = els.sidebar.offsetWidth;
    const { min, max } = limits();
    const sizes = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: min, End: max };
    if (!Object.hasOwn(sizes, event.key)) return;
    event.preventDefault();
    apply(sizes[event.key]);
    saveWidth();
  };
  new ResizeObserver(() => {
    handle.setAttribute('aria-valuenow', els.sidebar.offsetWidth || limits().min);
  }).observe(els.sidebar);
  window.addEventListener('resize', restore);
  restore();
}
enableSidebarResize();

const quickDialog = $('quick-dialog');
const quickInput = $('quick-input');
const quickList = $('quick-results');
let quickEntries = [];
let quickIndex = 0;

function simplifySearch(value) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('it');
}
function renderQuickResults() {
  const query = simplifySearch(quickInput.value.trim());
  if (query) {
    const terms = query.split(/\s+/u);
    const matches = [];
    for (const entry of catalog) {
      const path = simplifySearch(entry.path);
      if (!terms.every(term => path.includes(term))) continue;
      const name = simplifySearch(fileLabel(entry.name));
      const rank = name === query ? 0 : name.startsWith(query) ? 1 : name.includes(query) ? 2 : 3;
      matches.push({ entry, rank });
    }
    matches.sort((a, b) => a.rank - b.rank);
    quickEntries = matches.slice(0, 12).map(match => match.entry);
  } else {
    const recentPaths = [...noteTabs.keys()].reverse();
    const recent = new Set(recentPaths);
    const entries = new Map(catalog.map(entry => [entry.path, entry]));
    quickEntries = [...recentPaths.map(path => entries.get(path)).filter(Boolean), ...catalog.filter(entry => !recent.has(entry.path))].slice(0, 12);
  }
  const hasResults = quickEntries.length > 0;
  $('quick-empty').classList.toggle('hidden', hasResults);
  $('quick-empty').textContent = query ? 'Nessun file corrispondente' : 'L’archivio è vuoto';
  $('quick-create').disabled = !quickInput.value.trim();
  quickList.replaceChildren(...quickEntries.map((entry, index) => {
    const row = document.createElement('li');
    row.id = `quick-option-${index}`; row.role = 'option'; row.className = 'quick-option';
    const icon = document.createElement('span'); icon.className = 'tree-file-icon'; icon.setAttribute('aria-hidden', 'true');
    const name = document.createElement('strong'); name.textContent = fileLabel(entry.name);
    const location = document.createElement('small'); location.textContent = parent(entry.path) || 'Archivio';
    const label = document.createElement('span'); label.append(name, location);
    row.append(icon, label);
    row.onpointermove = () => highlightQuick(index);
    row.onclick = () => chooseQuick(entry).catch(handle);
    return row;
  }));
  quickInput.setAttribute('aria-expanded', String(hasResults));
  highlightQuick(Math.min(quickIndex, quickEntries.length - 1));
}
function highlightQuick(index, scroll = false) {
  quickIndex = index;
  for (const [position, row] of [...quickList.children].entries()) row.setAttribute('aria-selected', String(position === index));
  const active = quickList.children[index];
  if (active) {
    quickInput.setAttribute('aria-activedescendant', active.id);
    if (scroll) active.scrollIntoView({ block: 'nearest' });
  } else {
    quickInput.removeAttribute('aria-activedescendant');
  }
}
function openQuick() {
  if (quickDialog.open) return;
  quickInput.value = '';
  quickIndex = 0;
  quickDialog.showModal();
  renderQuickResults();
  quickInput.focus();
}
async function chooseQuick(entry) {
  quickDialog.close();
  await openFile(entry);
}
function createFromQuick() {
  const name = fileLabel(quickInput.value.trim());
  if (!name) return;
  quickDialog.close();
  newNote(state.folder, name);
}
$('quick-keys').textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
$('quick-button').onclick = openQuick;
$('quick-close').onclick = () => quickDialog.close();
$('quick-create').onclick = createFromQuick;
quickInput.oninput = () => { quickIndex = 0; renderQuickResults(); };
quickInput.onkeydown = event => {
  if (event.isComposing) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!quickEntries.length) return;
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    highlightQuick((quickIndex + step + quickEntries.length) % quickEntries.length, true);
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    if (event.shiftKey || !quickEntries.length) createFromQuick();
    else chooseQuick(quickEntries[quickIndex]).catch(handle);
  }
};
quickDialog.addEventListener('close', () => quickInput.setAttribute('aria-expanded', 'false'));

function fileLabel(name) { return name.replace(/\.(md|markdown)$/i, ''); }
function revealFolder(path) {
  for (let current = path; current; current = parent(current)) expandedFolders.add(current);
}
function resetWorkspace() {
  expandedFolders.clear();
  noteTabs.clear();
  catalog = [];
  catalogLayout = '';
  renderTabs();
}
async function mayLeaveFile() {
  if (isDesktop && state.file) {
    if (saving) await saving.catch(() => {});
    if (dirty() && !staleDraft) await save().catch(handle);
  }
  return confirmLeave();
}
function rememberTab() {
  const tab = noteTabs.get(state.file);
  if (!tab) return;
  tab.editing = state.editing;
  tab.sourceMode = state.sourceMode;
  tab.scroll = els['file-view'].scrollTop;
  tab.selection = [editor.selection.anchor, editor.selection.head];
}
function renderTabs(focusPath) {
  const strip = $('workspace-tabs');
  const archive = document.createElement('button');
  archive.type = 'button'; archive.className = 'archive-tab'; archive.textContent = 'Archivio';
  archive.setAttribute('aria-current', state.view === 'files' ? 'page' : 'false');
  archive.onclick = () => navigate(state.folder).catch(handle);
  const children = [archive];
  let active = archive;
  let focus;
  for (const path of noteTabs.keys()) {
    const selected = path === state.file;
    const tab = document.createElement('div'); tab.className = 'note-tab';
    tab.classList.toggle('active', selected);
    const name = document.createElement('button');
    name.type = 'button'; name.className = 'note-tab-label'; name.textContent = fileLabel(pathName(path)); name.title = path;
    name.setAttribute('aria-current', selected ? 'page' : 'false');
    name.onclick = () => activateTab(path).catch(handle);
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'note-tab-close'; close.textContent = '×';
    close.setAttribute('aria-label', `Chiudi ${fileLabel(pathName(path))}`);
    close.onclick = () => closeFileTab(path).catch(handle);
    tab.append(name, close); children.push(tab);
    if (selected) active = name;
    if (path === focusPath) focus = name;
  }
  strip.replaceChildren(...children);
  if (state.file) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (focusPath !== undefined) (focus || active).focus({ preventScroll: true });
}
async function activateTab(path) {
  if (state.file === path) return;
  try {
    await openFile(catalog.find(entry => entry.path === path) || { path, name: pathName(path) }, { focusTab: true });
  } catch (error) {
    if (error.status === 404) { noteTabs.delete(path); renderTabs(''); }
    throw error;
  }
}
async function closeFileTab(path) {
  if (state.file !== path) {
    noteTabs.delete(path);
    renderTabs('');
    return;
  }
  const paths = [...noteTabs.keys()];
  const index = paths.indexOf(path);
  const next = paths[index + 1] || paths[index - 1];
  if (next) {
    await activateTab(next);
    if (state.file === path) return;
  } else if (!await navigate(parent(path))) {
    return;
  }
  noteTabs.delete(path);
  renderTabs(next || '');
}

function treeIcon(className, outline) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', outline);
  svg.append(path);
  return svg;
}

function renderTree(focusPath) {
  const tree = els['folder-tree'];
  const currentFocus = document.activeElement;
  const restore = focusPath !== undefined || tree.contains(currentFocus);
  const targetPath = focusPath ?? currentFocus?.dataset?.treePath;
  const focusToggle = focusPath !== undefined || currentFocus?.classList.contains('tree-toggle');
  const filesByFolder = new Map();
  for (const entry of catalog) {
    const folder = parent(entry.path);
    if (!filesByFolder.has(folder)) filesByFolder.set(folder, []);
    filesByFolder.get(folder).push(entry);
  }
  const fragment = document.createDocumentFragment();
  let focus;
  function add(folders, path, depth) {
    for (const entry of [...folders, ...(filesByFolder.get(path) || [])]) {
      const isFolder = Array.isArray(entry.children);
      const canExpand = isFolder && (entry.children.length > 0 || filesByFolder.has(entry.path));
      const expanded = expandedFolders.has(entry.path);
      const active = state.view === 'file' ? state.file === entry.path : state.view === 'files' && state.folder === entry.path;
      const row = document.createElement('div'); row.className = 'tree-row';
      row.classList.toggle('active', active);
      row.style.setProperty('--depth', Math.min(depth, 12));
      const toggle = document.createElement(canExpand ? 'button' : 'span');
      toggle.className = 'tree-toggle';
      if (canExpand) {
        toggle.type = 'button'; toggle.dataset.treePath = entry.path;
        toggle.setAttribute('aria-expanded', String(expanded));
        toggle.setAttribute('aria-label', `${expanded ? 'Chiudi' : 'Espandi'} ${entry.name}`);
        toggle.append(treeIcon('tree-chevron', 'M7 4l6 6-6 6'));
        toggle.onclick = () => {
          if (expanded) expandedFolders.delete(entry.path);
          else expandedFolders.add(entry.path);
          renderTree(entry.path);
        };
      } else toggle.setAttribute('aria-hidden', 'true');
      const label = document.createElement('button');
      label.type = 'button'; label.className = 'tree-label'; label.dataset.treePath = entry.path;
      label.setAttribute('aria-current', active ? 'page' : 'false'); label.title = entry.name;
      const icon = isFolder ? treeIcon('tree-folder-icon', 'M2 5a1 1 0 0 1 1-1h5l2 2h7a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z') : document.createElement('span');
      if (!isFolder) icon.className = 'tree-file-icon';
      icon.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span'); name.textContent = isFolder ? entry.name : fileLabel(entry.name);
      label.append(icon, name); row.append(toggle, label);
      label.onclick = () => (isFolder ? navigate(entry.path, { keepSidebar: true }) : openFile(entry)).catch(handle);
      row.draggable = true;
      row.ondragstart = event => event.dataTransfer.setData('text/plain', entry.path);
      row.oncontextmenu = event => {
        event.preventDefault();
        showContextMenu({ ...entry, type: isFolder ? 'folder' : 'file' }, event.clientX, event.clientY);
      };
      if (isFolder) {
        row.ondragover = event => { if (event.dataTransfer.types.includes('text/plain')) event.preventDefault(); };
        row.ondrop = event => {
          const from = event.dataTransfer.getData('text/plain');
          if (!from) return;
          event.preventDefault(); event.stopPropagation();
          moveEntry(from, entry.path).catch(handle);
        };
      }
      if (entry.path === targetPath) focus = focusToggle && canExpand ? toggle : label;
      fragment.append(row);
      if (expanded && canExpand) add(entry.children, entry.path, depth + 1);
    }
  }
  add(state.folders, '', 0);
  tree.replaceChildren(fragment);
  if (restore) focus?.focus({ preventScroll: true });
  $('home-button').classList.toggle('active', state.view === 'files' && !state.folder);
}
async function refreshTree(background = false) {
  const { folders, files = [] } = await api('/api/tree?files=1');
  const layout = JSON.stringify([folders, files.map(file => file.path)]);
  state.folders = folders;
  catalog = files;
  if (!background || catalogLayout !== layout) renderTree();
  catalogLayout = layout;
  if ($('quick-dialog').open) renderQuickResults();
}
function collapseAllFolders() {
  expandedFolders.clear();
  renderTree();
}
function renderBreadcrumbs() {
  els.breadcrumbs.replaceChildren();
  const parts = state.folder ? state.folder.split('/') : [];
  const all = [{ name: 'Archivio', path: '' }, ...parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }))];
  all.forEach((piece, i) => {
    if (i) { const sep = document.createElement('span'); sep.textContent = '/'; els.breadcrumbs.append(sep); }
    const button = document.createElement('button'); button.textContent = piece.name;
    button.onclick = () => navigate(piece.path).catch(handle);
    els.breadcrumbs.append(button);
  });
  if (state.file) {
    const divider = document.createElement('span'); divider.textContent = '/';
    const label = document.createElement('strong'); label.textContent = fileLabel(pathName(state.file));
    label.title = state.file;
    els.breadcrumbs.append(divider, label);
  }
}
function showView(view, editable = false) {
  if (view !== 'file') noteFind.close();
  state.view = view;
  els['browser-view'].classList.toggle('hidden', view !== 'files');
  els['file-view'].classList.toggle('hidden', view !== 'file');
  els['trash-view'].classList.toggle('hidden', view !== 'trash');
  $('graph-view').classList.toggle('hidden', view !== 'graph');
  $('document-status').classList.toggle('hidden', view !== 'file' || !editable);
  $('trash-button').classList.toggle('active', view === 'trash');
  $('graph-button').classList.toggle('active', view === 'graph');
  $('graph-button').setAttribute('aria-current', view === 'graph' ? 'page' : 'false');
  renderTree();
  renderTabs();
}
async function showGraph(scope = '') {
  const request = ++fileRequest;
  if (!await mayLeaveFile() || request !== fileRequest) return;
  rememberTab();
  state.file = null;
  graphScope = scope;
  showView('graph');
  closeMobileSidebar();
  noteGraph.loading(scope);
  try {
    const data = await api('/api/graph');
    if (request === fileRequest) noteGraph.show(data);
  } catch (error) {
    if (request === fileRequest) noteGraph.error(error.message || 'Impossibile caricare il grafo');
  }
}
function updateBrowserHeading() {
  els['page-title'].textContent = pathName(state.folder);
  els['page-subtitle'].classList.toggle('hidden', !state.folder || !parent(state.folder));
  els['page-subtitle'].textContent = parent(state.folder);
}
async function navigate(folder = '', { keepSidebar = false } = {}) {
  const request = ++fileRequest;
  if (!await mayLeaveFile() || request !== fileRequest) return false;
  rememberTab();
  state.file = null; state.folder = folder; state.search = ''; els.search.value = '';
  revealFolder(folder);
  showView('files');
  updateBrowserHeading();
  els['browser-view'].scrollTop = 0;
  if (!keepSidebar) closeMobileSidebar();
  await refreshTree(true);
  await loadItems();
  return request === fileRequest;
}
async function loadItems(background = false) {
  const { search, folder } = state;
  const data = await api(search ? `/api/search?q=${encodeURIComponent(search)}` : `/api/items?path=${encodeURIComponent(folder)}`);
  if (state.view !== 'files' || state.search !== search || state.folder !== folder) return;
  const next = isDesktop && JSON.stringify([search, folder, data.items]);
  if (background && next === renderedItems) return;
  renderedItems = next;
  fileList = { folder, search, items: data.items };
  renderItems(data.items, !!search);
}

function compareItems(a, b) {
  const { field, direction } = fileSort;
  const alphabetical = () => fileCollator.compare(a.name, b.name) || fileCollator.compare(a.path, b.path);
  if (a.type !== b.type) {
    const folderFirst = field === 'name';
    return (a.type === 'folder') === folderFirst ? -1 : 1;
  }
  if (field === 'size' && a.type === 'folder') return alphabetical();
  const difference = field === 'name' ? alphabetical()
    : field === 'size' ? a.size - b.size
    : a.modifiedAt.localeCompare(b.modifiedAt);
  return difference ? difference * (direction === 'asc' ? 1 : -1) : alphabetical();
}

const sortButtons = [...$('browser-view').querySelectorAll('[data-sort]')];
function updateSortButtons() {
  for (const button of sortButtons) {
    const { sort, direction } = button.dataset;
    const active = fileSort.field === sort;
    if (direction) {
      button.setAttribute('aria-pressed', String(active && fileSort.direction === direction));
    } else if (active) {
      button.dataset.order = fileSort.direction;
      button.setAttribute('aria-label', button.textContent + ', ' + sortDescriptions[sort][fileSort.direction]);
    } else {
      delete button.dataset.order;
      button.removeAttribute('aria-label');
    }
  }
}
for (const button of sortButtons) {
  button.onclick = () => {
    const field = button.dataset.sort;
    const direction = button.dataset.direction || (fileSort.field === field
      ? (fileSort.direction === 'asc' ? 'desc' : 'asc')
      : sortFields[field]);
    fileSort = { field, direction };
    try { localStorage.setItem(fileSortKey, JSON.stringify(fileSort)); } catch { /* Session only. */ }
    updateSortButtons();
    if (fileList?.folder === state.folder && fileList.search === state.search) {
      renderItems(fileList.items, !!fileList.search);
    }
    if (button.dataset.direction) $('file-sort-menu').querySelector('summary').focus({ preventScroll: true });
  };
}
updateSortButtons();

function renderItems(items, searching = false) {
  els.items.replaceChildren();
  els.empty.classList.toggle('hidden', searching || items.length > 0);
  els['search-empty'].classList.toggle('hidden', !searching || items.length > 0);
  if (searching) { els['page-title'].textContent = 'Risultati di ricerca'; els['page-subtitle'].textContent = `${items.length} risultati per “${state.search}”`; els['page-subtitle'].classList.remove('hidden'); }
  for (const entry of [...items].sort(compareItems)) {
    const row = document.createElement('div'); row.className = 'item-row'; row.tabIndex = 0; row.role = 'button'; row.draggable = true;
    const name = document.createElement('div'); name.className = 'item-name';
    const [symbol, iconClass] = iconFor(entry); const icon = document.createElement('span'); icon.className = `file-icon ${iconClass}`; icon.textContent = symbol;
    const title = document.createElement('span'); title.textContent = entry.name; name.append(icon, title);
    const date = document.createElement('span'); date.className = 'item-date'; date.textContent = formatDate(entry.modifiedAt);
    const size = document.createElement('span'); size.className = 'item-size'; size.textContent = entry.type === 'folder' ? '—' : formatSize(entry.size);
    const more = document.createElement('button'); more.className = 'item-more'; more.type = 'button'; more.title = 'Azioni'; more.setAttribute('aria-label', `Azioni per ${entry.name}`); more.textContent = '···';
    more.onclick = e => { e.stopPropagation(); const rect = more.getBoundingClientRect(); showContextMenu(entry, rect.left, rect.bottom + 4); };
    row.append(name, date, size, more); row.onclick = () => (entry.type === 'folder' ? navigate(entry.path) : openFile(entry)).catch(handle);
    row.oncontextmenu = e => { e.preventDefault(); showContextMenu(entry, e.clientX, e.clientY); };
    row.onkeydown = e => { if (e.target === row && e.key === 'Enter') row.click(); };
    row.ondragstart = e => e.dataTransfer.setData('text/plain', entry.path);
    if (entry.type === 'folder') {
      row.ondragover = e => e.preventDefault();
      row.ondrop = e => { e.preventDefault(); e.stopPropagation(); const from = e.dataTransfer.getData('text/plain'); if (from) moveEntry(from, entry.path).catch(handle); };
    }
    els.items.append(row);
  }
}
async function openFile(entry, { focusTab = false, edit } = {}) {
  const request = ++fileRequest;
  if (!await mayLeaveFile() || request !== fileRequest) return false;
  const contentBeforeRequest = state.content;
  const file = await api(`/api/file?path=${encodeURIComponent(entry.path)}`);
  if (request !== fileRequest) return false;
  if (dirty() && state.content !== contentBeforeRequest && !await mayLeaveFile()) return false;
  if (request !== fileRequest) return false;
  rememberTab();
  const previous = noteTabs.get(entry.path);
  const tab = previous || { editing: isMarkdown(entry.path), scroll: 0, selection: [0, 0] };
  noteTabs.set(entry.path, tab);
  const editing = file.editable && (edit ?? tab.editing);
  if (state.file !== entry.path) noteFind.close();
  displayFile(entry, file, editing, editing && edit === true && !focusTab, edit === true ? false : tab.sourceMode);
  els['file-view'].scrollTop = tab.scroll;
  if (editing) editor.select(...tab.selection);
  if (focusTab) renderTabs(entry.path);
  return true;
}
function displayFile(entry, file, edit = false, focusEditor = edit, sourceMode = false) {
  cancelAnimationFrame(restoreScrollFrame);
  previewFile = undefined;
  activeProperty = null;
  fileSession++;
  staleDraft = false;
  state.file = entry.path; state.folder = parent(entry.path); state.saved = file.content || ''; state.content = state.saved;
  state.modifiedAt = file.modifiedAt || ''; state.contentHash = file.contentHash || ''; state.editing = false;
  revealFolder(state.folder);
  renderBreadcrumbs();
  els['file-title'].textContent = fileLabel(entry.name);
  els['file-title'].removeAttribute('data-source-line');
  const markdownFile = isMarkdown(entry.name);
  editor.setDocument(state.content, markdownFile);
  els['editor-controls'].classList.toggle('hidden', !file.editable);
  els['binary-preview'].classList.toggle('hidden', file.editable);
  $('history-file').classList.toggle('hidden', !file.editable);
  $('note-find-open').classList.toggle('hidden', !file.editable);
  $('source-tab').classList.toggle('hidden', !markdownFile);
  for (const id of ['template-file', 'note-outline-toggle', 'merge-note', 'graph-note', 'links-panel']) {
    $(id).classList.toggle('hidden', !markdownFile);
  }
  if (!markdownFile) {
    $('note-outline').classList.add('hidden');
    $('note-outline-toggle').setAttribute('aria-expanded', 'false');
    if (!file.editable) noteFind.close();
  }
  if (markdownFile) loadLinks(entry.path).catch(handle);
  clearAssets(els['binary-preview']);
  els['binary-preview'].replaceChildren();
  if (!file.editable) {
    const ext = entry.name.split('.').pop().toLowerCase();
    if (['png','jpg','jpeg','gif','webp'].includes(ext)) {
      const img = document.createElement('img'); img.alt = entry.name; els['binary-preview'].append(img);
      setAsset(img, entry).catch(handle);
    } else if (ext === 'pdf') {
      const frame = document.createElement('iframe'); frame.title = entry.name; els['binary-preview'].append(frame);
      setAsset(frame, entry).catch(handle);
    } else { const p = document.createElement('p'); p.textContent = 'Questo file non ha un’anteprima. Puoi scaricarlo e aprirlo sul tuo dispositivo.'; els['binary-preview'].append(p); }
  }
  showView('file', file.editable);
  selectTab(edit, focusEditor, sourceMode, false);
  outline.render();
  updateDirty();
  updateCount();
  closeMobileSidebar();
}
function noteViewportTop() {
  return els['file-view'].getBoundingClientRect().top + $('note-tools').offsetHeight;
}

function propertyAnchor(y) {
  if (els['properties-panel'].classList.contains('hidden')) return;
  for (const row of els['properties-list'].children) {
    const rect = row.getBoundingClientRect();
    if (rect.top <= y && y < rect.bottom) {
      return { line: Number(row.dataset.propertyLine) + 2, fraction: (y - rect.top) / rect.height };
    }
  }
}

function readingAnchor(y) {
  const top = els.preview.getBoundingClientRect().top;
  if (y < top) return { offset: top - y };
  const lines = els.preview.querySelectorAll('[data-source-line]');
  // The renderer emits these in document order. Find the first line crossing the viewport.
  let low = 0, high = lines.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (lines[mid].getBoundingClientRect().bottom <= y) low = mid + 1;
    else high = mid;
  }
  const element = lines[low] || lines[lines.length - 1];
  if (!element) return { offset: top - y };
  const rect = element.getBoundingClientRect();
  const fraction = Math.max(0, Math.min(1, (y - rect.top) / (rect.height || 1)));
  return { line: Number(element.dataset.sourceLine), fraction, offset: rect.top + rect.height * fraction - y };
}

function readingAnchorY({ line, fraction = 0 }) {
  let element = els.preview.querySelector('[data-source-line="' + line + '"]');
  if (!element && line !== undefined) {
    const lines = [...els.preview.querySelectorAll('[data-source-line]')];
    element = lines.find(node => Number(node.dataset.sourceLine) > line) || lines.at(-1);
    fraction = 0;
  }
  const rect = (element || els.preview).getBoundingClientRect();
  return rect.top + rect.height * fraction;
}

function selectTab(edit, focusEditor = edit, sourceMode = state.sourceMode, preserveScroll = false) {
  if (preserveScroll && state.editing === edit && (!edit || state.sourceMode === sourceMode)) return;
  cancelAnimationFrame(restoreScrollFrame);
  const scroll = els['file-view'];
  const referenceY = noteViewportTop();
  const anchor = preserveScroll && scroll.scrollTop > 1
    ? propertyAnchor(referenceY) || (state.editing ? editor.anchorAt(referenceY) : readingAnchor(referenceY))
    : null;
  const markdownFile = isMarkdown(state.file);
  state.editing = edit;
  state.sourceMode = sourceMode ?? false;
  editor.setLive(edit && markdownFile && !state.sourceMode);
  els['properties-panel'].classList.toggle('hidden', !markdownFile || (edit && state.sourceMode));
  if (activeProperty) activeProperty.blur();
  renderProperties();
  els.preview.classList.toggle('hidden', edit || els['editor-controls'].classList.contains('hidden'));
  els.editor.classList.toggle('hidden', !edit);
  els['format-toolbar'].classList.toggle('hidden', !edit || !markdownFile);
  $('extract-note').classList.toggle('hidden', !edit || !markdownFile);
  for (const [id, selected] of [['preview-tab', !edit], ['edit-tab', edit && !state.sourceMode], ['source-tab', edit && state.sourceMode]]) {
    $(id).classList.toggle('selected', selected);
    $(id).setAttribute('aria-pressed', String(selected));
  }
  if (!edit) {
    noteFind.stopReplacing();
    updatePreview();
  } else {
    noteFind.refresh();
    if (focusEditor) editor.focus();
  }
  if (preserveScroll) {
    const restore = () => {
      if (!anchor) { scroll.scrollTop = 0; return; }
      const property = (!edit || !state.sourceMode) && anchor.line !== undefined
        ? els['properties-list'].querySelector('[data-property-line="' + (anchor.line - 2) + '"]')
        : null;
      const rect = property?.getBoundingClientRect();
      const y = rect ? rect.top + rect.height * (anchor.fraction || 0) : edit ? editor.anchorY(anchor) : readingAnchorY(anchor);
      scroll.scrollTop += y - noteViewportTop() - (anchor.offset || 0);
    };
    restore();
    // A hidden editor has an estimated layout until its viewport is measured again.
    if (edit) {
      restoreScrollFrame = requestAnimationFrame(() => {
        restore();
        restoreScrollFrame = requestAnimationFrame(restore);
      });
    }
  }
}
async function save() {
  if (saving || !dirty() || staleDraft) return;
  const { file: path, content, modifiedAt, contentHash } = state;
  const session = fileSession;
  saving = json('PUT', '/api/file', { path, content, modifiedAt, ...(contentHash ? { contentHash } : {}) });
  updateDirty();
  try {
    const result = await saving;
    if (state.file !== path || fileSession !== session) return;
    state.saved = content; state.modifiedAt = result.modifiedAt; state.contentHash = result.contentHash || '';
    if (/\.(md|markdown)$/i.test(path)) loadLinks(path).catch(handle);
    notice(isDesktop ? 'Salvato sul Mac' : 'Nota salvata');
  } catch (error) {
    if (isDesktop && state.file === path && fileSession === session && [404, 409].includes(error.status)) {
      staleDraft = true;
      throw new Error('Il file è cambiato. Puoi salvare la bozza in una nuova nota.');
    }
    throw error;
  } finally {
    saving = null;
    updateDirty();
    if (fileSession !== session || state.content !== content) scheduleAutosave();
  }
}
function scheduleAutosave() {
  if (!isDesktop || staleDraft) return;
  clearTimeout(autosaveTimer);
  if (dirty()) autosaveTimer = setTimeout(() => save().catch(handle), 850);
}
const imageTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf' };
function clearAssets(container) {
  for (const node of container.querySelectorAll('[data-blob-url]')) URL.revokeObjectURL(node.dataset.blobUrl);
}
async function setAsset(node, entry) {
  const path = `/api/raw?path=${encodeURIComponent(entry.path)}`;
  if (!isDesktop) { node.src = path; return; }
  const type = imageTypes[entry.name.split('.').pop().toLowerCase()];
  if (!type) return;
  const bytes = await desktopBytes(path);
  if (!node.isConnected) return;
  node.dataset.blobUrl = URL.createObjectURL(new Blob([bytes], { type }));
  node.src = node.dataset.blobUrl;
}
async function resolveImage(img) {
  try {
    const { item } = await api('/api/resolve?from=' + encodeURIComponent(state.file || '') + '&target=' + encodeURIComponent(img.dataset.brainAsset));
    if (!img.isConnected) return;
    if (/\.(png|jpe?g|gif|webp)$/i.test(item.name)) {
      await setAsset(img, item);
      return;
    }
    img.replaceWith(document.createTextNode(img.alt));
  } catch {
    if (!img.isConnected) return;
    img.replaceWith(document.createTextNode('Immagine non trovata: ' + img.alt));
  }
  noteFind.refresh();
}

function updatePreview() {
  if (previewFile !== state.file || previewContent !== state.content) {
    previewFile = state.file;
    previewContent = state.content;
    clearAssets(els.preview);
    els.preview.innerHTML = renderMarkdown(state.content);
    const first = els.preview.firstElementChild;
    const title = els['file-title'];
    title.removeAttribute('data-source-line');
    if (first?.matches('h1') && first.textContent.trim() === title.textContent) {
      title.dataset.sourceLine = first.dataset.sourceLine;
      first.remove();
    }
    for (const img of els.preview.querySelectorAll('[data-brain-asset]')) resolveImage(img);
  }
  noteFind.refresh();
}
function editPropertyLine(button, row) {
  const field = document.createElement('textarea');
  field.className = 'property-source';
  field.rows = 1;
  field.value = row.source;
  field.setAttribute('aria-label', row.label ? `Modifica proprietà ${row.label}` : 'Modifica riga delle proprietà');
  field.style.height = button.getBoundingClientRect().height + 'px';
  activeProperty = field;
  button.replaceWith(field);
  let end = row.to;
  field.oninput = () => {
    const line = field.value.replace(/[\r\n]+/g, ' ');
    if (field.value !== line) field.value = line;
    editor.replace({ from: row.from, to: end, insert: line });
    end = row.from + line.length;
  };
  field.onblur = () => {
    if (activeProperty !== field) return;
    activeProperty = null;
    propertiesSnapshot = null;
    renderProperties();
  };
  field.onkeydown = event => {
    if (event.isComposing || !['Enter', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const container = field.parentElement;
    field.blur();
    container?.querySelector('button')?.focus({ preventScroll: true });
  };
  field.focus({ preventScroll: true });
  field.setSelectionRange(row.source.length, row.source.length);
}

function renderProperties() {
  if (activeProperty) return;
  const list = els['properties-list'];
  const { raw, start } = frontmatter(isMarkdown(state.file) ? editor.text : '');
  const editable = state.editing && !state.sourceMode;
  if (propertiesSnapshot?.raw === raw && propertiesSnapshot.start === start && propertiesSnapshot.editable === editable) return;
  propertiesSnapshot = { raw, start, editable };

  const existing = new Map([...list.children].map(element => [Number(element.dataset.propertyLine), element]));
  let next = list.firstElementChild;
  for (const row of propertyRows(raw, start)) {
    const element = existing.get(row.index) || document.createElement('div');
    element.className = 'property-line';
    element.dataset.propertyLine = row.index;
    existing.delete(row.index);
    if (element !== next) list.insertBefore(element, next);
    next = element.nextElementSibling;

    let control = element.firstElementChild;
    if (control?.tagName !== (editable ? 'BUTTON' : 'DIV')) {
      control = document.createElement(editable ? 'button' : 'div');
      if (editable) control.type = 'button';
      control.className = 'property-display';
      const name = document.createElement('span'); name.className = 'property-name';
      const value = document.createElement('span'); value.className = 'property-value';
      control.append(name, value);
      element.replaceChildren(control);
    }
    if (control.firstChild.textContent !== row.label) control.firstChild.textContent = row.label;
    if (control.lastChild.textContent !== row.value) control.lastChild.textContent = row.value;
    if (editable) control.onclick = () => editPropertyLine(control, row);
  }
  for (const element of existing.values()) element.remove();
}
async function loadLinks(path) {
  const data = await api(`/api/links?path=${encodeURIComponent(path)}`);
  if (state.file !== path) return;
  for (const [id, paths] of [['outbound-links', data.outbound], ['backlinks', data.backlinks]]) {
    const container = $(id); container.replaceChildren();
    if (!paths.length) { const p = document.createElement('p'); p.textContent = 'Nessuna nota'; container.append(p); continue; }
    paths.forEach(linkPath => { const button = document.createElement('button'); button.className = 'note-link'; button.textContent = pathName(linkPath); button.title = linkPath; button.onclick = async () => { try { const data = await api(`/api/items?path=${encodeURIComponent(parent(linkPath))}`); const entry = data.items.find(e => e.path === linkPath); if (entry) await openFile(entry); } catch (e) { handle(e); } }; container.append(button); });
  }
}
els.preview.addEventListener('click', async e => {
  const link = e.target.closest('[data-brain-link]'); if (!link) return;
  e.preventDefault();
  try { const { item } = await api(`/api/resolve?from=${encodeURIComponent(state.file)}&target=${encodeURIComponent(link.dataset.brainLink)}`); await openFile(item); }
  catch (err) { handle(err); }
});

function dialog({ eyebrow = 'AZIONE', title, description = '', fields = [], submit = 'Conferma', danger = false, onSubmit }) {
  els['dialog-eyebrow'].textContent = eyebrow; els['dialog-title'].textContent = title; els['dialog-description'].textContent = description;
  els['dialog-fields'].replaceChildren(); els['dialog-submit'].textContent = submit; els['dialog-submit'].className = `button ${danger ? 'danger' : 'primary'}`;
  for (const field of fields) {
    const label = document.createElement('label'); label.textContent = field.label; label.htmlFor = `field-${field.name}`;
    const input = document.createElement(field.options ? 'select' : 'input'); input.id = `field-${field.name}`; input.name = field.name; input.required = field.required !== false;
    if (field.options) field.options.forEach(o => { const option = document.createElement('option'); option.value = o.value; option.textContent = o.label; input.append(option); });
    else { input.type = field.type || 'text'; input.value = field.value || ''; input.placeholder = field.placeholder || ''; }
    els['dialog-fields'].append(label, input);
  }
  els['dialog-form'].onsubmit = async event => {
    event.preventDefault();
    const submitButton = els['dialog-submit'];
    if (submitButton.disabled) return;
    submitButton.disabled = true;
    try {
      const values = Object.fromEntries(new FormData(els['dialog-form']));
      await onSubmit(values);
      els.dialog.close();
    } catch (err) {
      handle(err);
    } finally {
      submitButton.disabled = false;
    }
  };
  els.dialog.showModal(); els['dialog-fields'].querySelector('input,select')?.focus();
}
function validateName(name) {
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.startsWith('.') || trimmed.includes('/') || trimmed.includes('\\')) throw new Error('Inserisci un nome valido senza / o \\.');
  return trimmed;
}
function allFolders(nodes, output = [{ value: '', label: 'Tutti i file (radice)' }], depth = 0) { nodes.forEach(n => { output.push({ value: n.path, label: `${'　'.repeat(depth)}${n.name}` }); allFolders(n.children, output, depth + 1); }); return output; }
function newFolder(destination = state.folder) {
  dialog({
    eyebrow: 'ARCHIVIO', title: 'Nuova cartella', description: `Posizione: ${pathName(destination)}`,
    fields: [{ name: 'name', label: 'Nome della cartella' }],
    submit: 'Crea cartella',
    async onSubmit({ name }) {
      await json('POST', '/api/folders', { path: join(destination, validateName(name)) });
      revealFolder(destination);
      await refreshTree();
      if (state.view === 'files') await loadItems();
      notice('Cartella creata');
    }
  });
}
async function newNote(destination = state.folder, name = '') {
  try {
    const { templates } = await api('/api/templates');
    dialog({
      eyebrow: 'ARCHIVIO', title: 'Nuova nota', description: `Posizione: ${pathName(destination)}`,
      fields: [
        { name: 'name', label: 'Nome della nota', value: name },
        { name: 'template', label: 'Modello', options: templates.map(t => ({ value: t.id, label: t.name })) }
      ],
      submit: 'Crea nota',
      async onSubmit(values) {
        const title = validateName(values.name);
        const filename = /\.(md|markdown)$/i.test(title) ? title : `${title}.md`;
        const path = join(destination, filename);
        const selected = templates.find(t => t.id === values.template) || templates[0];
        const content = fillTemplate(selected.content, fileLabel(title), new Intl.DateTimeFormat('sv-SE').format(new Date()));
        const created = await json('POST', '/api/files', { path, content });
        await refreshTree();
        if (state.view === 'files') await loadItems();
        await openFile({ ...created, name: filename }, { edit: true });
        notice('Nota creata');
      }
    });
  } catch (error) { handle(error); }
}
async function compose(action, path, destination, selection = {}) {
  if (state.file !== path) throw new Error('Riapri la nota per continuare.');
  if (saving) await saving;
  if (dirty()) await save();
  if (dirty() || state.file !== path) throw new Error('Salva la nota prima di continuare.');
  await json('POST', '/api/note-compose', {
    action, from: path, to: destination, modifiedAt: state.modifiedAt, contentHash: state.contentHash, ...selection
  });
  if (action === 'merge') noteTabs.delete(path);
  await refreshTree();
  if (state.file === path) await openFile({ path: destination, name: pathName(destination) }, { edit: true });
  notice(action === 'merge' ? 'Note unite. L’originale è nel cestino.' : 'Selezione estratta in una nuova nota.');
}

function extractNote() {
  const path = state.file;
  const { from, to } = editor.selection;
  const selection = editor.text.slice(from, to);
  if (!selection.trim()) {
    notice('Seleziona il testo da estrarre.', true);
    editor.focus();
    return;
  }
  dialog({
    eyebrow: 'NOTA', title: 'Estrai selezione',
    description: 'Crea una nota nella stessa cartella. Il passaggio selezionato sarà sostituito da un link.',
    fields: [{ name: 'name', label: 'Nome della nuova nota' }],
    submit: 'Estrai selezione',
    async onSubmit({ name }) {
      const title = validateName(name);
      const filename = isMarkdown(title) ? title : title + '.md';
      await compose('extract', path, join(parent(path), filename), { start: from, end: to });
    }
  });
}

function mergeNote() {
  const path = state.file;
  const options = catalog.filter(entry => isMarkdown(entry.path) && entry.path !== path)
    .map(entry => ({ value: entry.path, label: entry.path }));
  if (!options.length) {
    notice('Serve un’altra nota Markdown in cui unire questa nota.', true);
    return;
  }
  dialog({
    eyebrow: 'NOTA', title: 'Unisci note',
    description: 'Il testo verrà aggiunto alla nota scelta. La nota originale sarà spostata nel cestino.',
    fields: [{ name: 'destination', label: 'Nota di destinazione', options: [{ value: '', label: 'Scegli una nota' }, ...options] }],
    submit: 'Unisci note',
    async onSubmit({ destination }) { await compose('merge', path, destination); }
  });
}

function rebasePath(path, from, to) { return path === from ? to : path?.startsWith(from + '/') ? to + path.slice(from.length) : path; }
function relocateView(from, to) {
  const previousFile = state.file;
  const nextFolder = rebasePath(state.folder, from, to);
  const nextFile = rebasePath(state.file, from, to);
  state.folder = nextFolder; state.file = nextFile;
  if (state.view === 'file' && nextFile !== previousFile) state.folder = parent(nextFile);
  const folders = [...expandedFolders].map(path => rebasePath(path, from, to));
  expandedFolders.clear();
  for (const path of folders) expandedFolders.add(path);
  const tabs = [...noteTabs].map(([path, tab]) => [rebasePath(path, from, to), tab]);
  noteTabs.clear();
  for (const [path, tab] of tabs) noteTabs.set(path, tab);
  revealFolder(state.folder);
  renderTabs();
  renderBreadcrumbs();
  if (state.view === 'files' && !state.search) updateBrowserHeading();
  if (state.view === 'file' && state.file) {
    els['file-title'].textContent = fileLabel(pathName(state.file));
    if (!state.editing) updatePreview();
    if (/\.(md|markdown)$/i.test(state.file)) loadLinks(state.file).catch(handle);
    scheduleAutosave();
  }
}
async function renameEntry(entry) {
  dialog({ eyebrow: 'ORGANIZZA', title: 'Rinomina', fields: [{ name: 'name', label: 'Nuovo nome', value: entry.name }], submit: 'Rinomina', onSubmit: async ({ name }) => { const to = join(parent(entry.path), validateName(name)); if (to === entry.path) return; await json('POST', '/api/move', { from: entry.path, to }); relocateView(entry.path, to); await refreshTree(); if (state.view === 'files') await loadItems(); notice('Nome aggiornato'); } });
}
async function moveEntry(from, destination) {
  if (from === destination || destination.startsWith(from + '/')) throw new Error('Non puoi spostare una cartella dentro sé stessa.');
  const to = join(destination, pathName(from));
  if (from === to) return;
  await json('POST', '/api/move', { from, to }); relocateView(from, to); await refreshTree(); if (state.view === 'files') await loadItems(); notice('Elemento spostato');
}
function moveDialog(entry) { dialog({ eyebrow: 'ORGANIZZA', title: 'Sposta elemento', description: `Sposta “${entry.name}” in un’altra cartella.`, fields: [{ name: 'destination', label: 'Destinazione', required: false, options: allFolders(state.folders).filter(o => o.value !== entry.path && !o.value.startsWith(entry.path + '/')) }], submit: 'Sposta', onSubmit: async ({ destination }) => { await moveEntry(entry.path, destination); } }); }
function deleteEntry(entry) {
  const affects = path => path === entry.path || path?.startsWith(entry.path + '/');
  const removesOpenFile = affects(state.file);
  if (removesOpenFile && !confirmLeave()) return;
  dialog({
    eyebrow: 'RECUPERO', title: 'Sposta nel cestino',
    description: `Spostare “${entry.name}”${entry.type === 'folder' ? ' e il suo contenuto' : ''} nel cestino? Potrai ripristinarlo in seguito.`,
    submit: 'Sposta nel cestino',
    danger: true,
    async onSubmit() {
      await json('DELETE', '/api/items', { path: entry.path });
      for (const path of noteTabs.keys()) if (affects(path)) noteTabs.delete(path);
      if (affects(state.file)) {
        fileRequest++;
        state.file = null;
        showView('files');
      }
      if (affects(state.folder)) state.folder = parent(entry.path);
      renderTabs();
      renderBreadcrumbs();
      if (state.view === 'files' && !state.search) updateBrowserHeading();
      await refreshTree();
      if (state.view === 'files') await loadItems();
      notice('Elemento spostato nel cestino');
    }
  });
}
function closeContextMenu() { els['context-menu'].classList.add('hidden'); els['context-menu'].replaceChildren(); }
function showContextMenu(entry, x, y) {
  closeContextMenu();
  const options = [
    { label: 'Apri', action: () => entry.type === 'folder' ? navigate(entry.path) : openFile(entry) },
    { label: 'Copia percorso', action: () => copyPath(entry.path) },
    ...(entry.type === 'folder' ? [
      { label: 'Nuova nota qui', action: () => newNote(entry.path) },
      { label: 'Nuova sottocartella', action: () => newFolder(entry.path) }
    ] : [{ label: 'Scarica', action: () => download(entry.path) }]),
    { label: 'Rinomina', action: () => renameEntry(entry) },
    { label: 'Sposta', action: () => moveDialog(entry) },
    { label: 'Sposta nel cestino', danger: true, action: () => deleteEntry(entry) }
  ];
  for (const option of options) {
    const button = document.createElement('button'); button.type = 'button'; button.role = 'menuitem'; button.textContent = option.label;
    if (option.danger) button.classList.add('danger-text');
    button.onclick = () => { closeContextMenu(); Promise.resolve(option.action()).catch(handle); };
    els['context-menu'].append(button);
  }
  els['context-menu'].classList.remove('hidden');
  const bounds = els['context-menu'].getBoundingClientRect();
  els['context-menu'].style.left = `${Math.max(8, Math.min(x, window.innerWidth - bounds.width - 8))}px`;
  els['context-menu'].style.top = `${Math.max(8, Math.min(y, window.innerHeight - bounds.height - 8))}px`;
  els['context-menu'].querySelector('button')?.focus();
}
async function copyPath(path) {
  try {
    if (isDesktop) await native('copy_path', { path });
    else await navigator.clipboard.writeText(path);
  } catch {
    notice('Impossibile copiare il percorso negli appunti.', true);
    return;
  }
  notice('Percorso copiato negli appunti.');
}
function download(path) {
  if (isDesktop) { native('export_file', { path }).catch(handle); return; }
  const a = document.createElement('a'); a.href = `/api/file?path=${encodeURIComponent(path)}&download=1`; a.download = pathName(path); document.body.append(a); a.click(); a.remove();
}
let uploading = false;
async function upload(files) {
  if (!files.length) return notice('Nessun file selezionato. Le cartelle vuote non vengono importate.');
  if (uploading) return notice('Attendi il completamento del caricamento in corso.');
  uploading = true;
  const destination = state.folder;
  $('upload-button').disabled = true; $('upload-folder-button').disabled = true;
  try {
    const result = await uploadFiles(files, destination, { api, onProgress: (done, total) => notice(`Caricamento: ${done}/${total} file`) });
    await refreshTree(); if (state.view === 'files') await loadItems();
    notice(`Caricati ${result.uploaded} file${result.skipped ? ` · ${result.skipped} file nascosti ignorati` : ''}${result.errors.length ? ` · ${result.errors.length} non caricati. ${result.errors[0]}` : ''}`, result.errors.length > 0);
  } catch (error) { handle(error); }
  finally { uploading = false; $('upload-button').disabled = false; $('upload-folder-button').disabled = false; }
}
async function showTrashPage(background = false) {
  if (!background) {
    const request = ++fileRequest;
    if (!await mayLeaveFile() || request !== fileRequest) return;
    rememberTab();
    state.file = null;
    showView('trash');
    closeMobileSidebar();
  }
  const { items } = await api('/api/trash');
  if (state.view !== 'trash') return;
  const next = isDesktop && JSON.stringify(items);
  if (background && next === renderedTrash) return;
  renderedTrash = next;
  els['trash-items'].replaceChildren(); els['trash-empty'].classList.toggle('hidden', items.length > 0);
  for (const entry of items) {
    const row = document.createElement('div'); row.className = 'item-row';
    const name = document.createElement('div'); name.className = 'item-name'; name.textContent = entry.path;
    const date = document.createElement('span'); date.textContent = formatDate(entry.deletedAt);
    const type = document.createElement('span'); type.textContent = entry.type === 'folder' ? 'Cartella' : 'File';
    const restore = document.createElement('button'); restore.className = 'restore-button'; restore.textContent = 'Ripristina';
    restore.onclick = async () => { try { await json('POST', '/api/trash/restore', { id: entry.id }); await refreshTree(); await showTrashPage(); notice('Elemento ripristinato'); } catch (e) { handle(e); } };
    row.append(name, date, type, restore); els['trash-items'].append(row);
  }
}
async function openBackups() {
  try { const { backups, directory, retention } = await api('/api/backups');
    els['backup-details'].replaceChildren();
    const location = document.createElement('p'); location.textContent = `Cartella: ${directory}`; els['backup-details'].append(location);
    const count = document.createElement('p'); count.textContent = `${backups.length} ${backups.length === 1 ? 'copia disponibile' : 'copie disponibili'} · vengono conservate le ultime ${retention}.`; els['backup-details'].append(count);
    for (const name of backups) { const item = document.createElement('div'); const iso = name.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d\d\d)Z$/, 'T$1:$2:$3.$4Z'); item.className = 'backup-item'; item.textContent = Number.isNaN(Date.parse(iso)) ? name : new Date(iso).toLocaleString('it-IT'); els['backup-details'].append(item); }
    els['backup-dialog'].showModal();
  } catch (e) { handle(e); }
}
async function openHistory() {
  try { const { versions } = await api(`/api/versions?path=${encodeURIComponent(state.file)}`);
    state.selectedVersion = null; els['history-restore'].disabled = true; els['history-list'].replaceChildren(); els['history-preview'].textContent = versions.length ? 'Seleziona una versione per vederla.' : 'Non ci sono ancora versioni precedenti.';
    for (const version of versions) {
      const button = document.createElement('button'); button.className = 'history-item'; button.textContent = `${formatDate(version.createdAt)} · ${new Date(version.createdAt).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })} · ${formatSize(version.size)}`;
      button.onclick = async () => { try { const record = await api(`/api/version?id=${encodeURIComponent(version.id)}`); state.selectedVersion = version.id; els['history-preview'].textContent = record.content; els['history-restore'].disabled = false; for (const item of els['history-list'].children) item.classList.toggle('active', item === button); } catch (e) { handle(e); } };
      els['history-list'].append(button);
    }
    els['history-dialog'].showModal();
  } catch (e) { handle(e); }
}
function editProperties() {
  const props = parseProperties(state.content);
  dialog({ eyebrow: 'ORGANIZZA', title: 'Proprietà della nota', description: 'Le proprietà vengono salvate nel frontmatter YAML del file.', fields: [
    { name: 'tags', label: 'Tag (separati da virgola)', value: Array.isArray(props.tags) ? props.tags.join(', ') : props.tags || '', required: false },
    { name: 'stato', label: 'Stato', value: props.stato || '', required: false },
    { name: 'data', label: 'Data', value: props.data || '', type: 'date', required: false }
  ], submit: 'Applica', onSubmit: async values => { editor.replaceDocument(updateProperties(state.content, values)); updatePreview(); notice(isDesktop ? 'Proprietà aggiornate' : 'Proprietà aggiornate: salva la nota per confermare'); } });
}
function insertText(text, selectionOffset = text.length) {
  const { from, to } = editor.selection;
  editor.replace({ from, to, insert: text }, from + selectionOffset);
  editor.focus();
}
function formatSelection(kind) {
  const cell = document.activeElement;
  if (cell.matches('.live-table textarea')) {
    const selected = cell.value.slice(cell.selectionStart, cell.selectionEnd);
    const templates = { bold: ['**', '**'], italic: ['*', '*'], link: ['[[', ']]'] };
    if (templates[kind]) {
      const [open, close] = templates[kind];
      cell.setRangeText(open + (selected || 'testo') + close, cell.selectionStart, cell.selectionEnd, 'end');
      cell.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return;
  }
  const selected = editor.text.slice(editor.selection.from, editor.selection.to);
  if (kind === 'bold') insertText(`**${selected || 'testo'}**`, selected ? selected.length + 4 : 2);
  else if (kind === 'italic') insertText(`*${selected || 'testo'}*`, selected ? selected.length + 2 : 1);
  else if (kind === 'heading') insertText(`# ${selected || 'Titolo'}`);
  else if (kind === 'list') insertText(`- ${selected || 'Voce'}`);
  else if (kind === 'task') insertText(`- [ ] ${selected || 'Attività'}`);
  else if (kind === 'table') insertText('\n\n| Colonna 1 | Colonna 2 |\n| --- | --- |\n|   |   |\n\n');
  else if (kind === 'link') insertText(`[[${selected || 'Nome nota'}]]`, selected ? selected.length + 4 : 2);
}
async function attachFiles(files) {
  if (!state.file || !/\.(md|markdown)$/i.test(state.file)) return;
  const folder = join(parent(state.file), 'Allegati');
  try { await json('POST', '/api/folders', { path: folder }); } catch (e) { if (!/exist|exists|EEXIST/i.test(e.message)) throw e; }
  for (const file of files) {
    const name = validateName(file.name);
    let path = join(folder, name);
    try { await api(`/api/upload?path=${encodeURIComponent(path)}`, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } }); }
    catch (e) { if (!/exist|exists|EEXIST/i.test(e.message)) throw e; path = join(folder, `${Date.now()}-${name}`); await api(`/api/upload?path=${encodeURIComponent(path)}`, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } }); }
    const relative = `Allegati/${pathName(path)}`;
    const markup = /\.(png|jpe?g|gif|webp)$/i.test(name) ? `![${name}](${relative})` : `[${name}](${relative})`;
    insertText(`${editor.text && !editor.text.endsWith('\n') ? '\n' : ''}${markup}\n`);
  }
  await refreshTree(); notice(isDesktop ? 'Allegato inserito nella nota' : 'Allegato inserito nella nota: salva per confermare');
}

els['login-form'].onsubmit = async e => { e.preventDefault(); try { await json('POST', '/api/login', { password: els.password.value }); els.password.value = ''; els['login-error'].textContent = ''; showApp(); await navigate(''); } catch (err) { els['login-error'].textContent = err.message; } };
$('logout-button').onclick = async () => { if (!confirmLeave()) return; await api('/api/logout', { method: 'POST' }); state.file = null; resetWorkspace(); showLogin(); };
$('home-button').onclick = () => navigate('', { keepSidebar: true }).catch(handle); $('sidebar-new-folder').onclick = () => newFolder(); $('collapse-folders').onclick = collapseAllFolders; $('new-button').onclick = () => newNote(); $('empty-new').onclick = () => newNote();
$('subfolder-button').onclick = () => newFolder();
$('trash-button').onclick = () => showTrashPage().catch(handle); $('backups-button').onclick = openBackups;
$('graph-button').onclick = () => showGraph().catch(handle);
$('graph-global').onclick = () => showGraph().catch(handle);
$('graph-refresh').onclick = () => showGraph(graphScope).catch(handle);
$('graph-note').onclick = () => { if (isMarkdown(state.file)) showGraph(state.file).catch(handle); };
$('backup-close').onclick = () => els['backup-dialog'].close(); $('backup-now').onclick = async () => { try { $('backup-now').disabled = true; await json('POST', '/api/backups', {}); els['backup-dialog'].close(); await openBackups(); notice('Backup creato'); } catch (e) { handle(e); } finally { $('backup-now').disabled = false; } };
$('history-close').onclick = () => els['history-dialog'].close(); $('history-file').onclick = openHistory;
els['history-restore'].onclick = async () => { if (!state.selectedVersion || !confirmLeave()) return; try { const path = state.file; await json('POST', '/api/versions/restore', { id: state.selectedVersion }); els['history-dialog'].close(); state.saved = state.content; const items = (await api(`/api/items?path=${encodeURIComponent(parent(path))}`)).items; await openFile(items.find(item => item.path === path)); notice('Versione ripristinata'); } catch (e) { handle(e); } };
$('edit-properties').onclick = editProperties;
$('extract-note').onclick = extractNote;
$('merge-note').onclick = mergeNote;
$('template-file').onclick = () => dialog({ eyebrow: 'MODELLI', title: 'Salva come modello', description: 'Il contenuto della nota sarà disponibile quando crei nuove note. Puoi usare {{title}} e {{date}} come segnaposto.', fields: [{ name: 'name', label: 'Nome del modello', value: pathName(state.file).replace(/\.md$/i, '') }], submit: 'Salva modello', onSubmit: async ({ name }) => { await json('POST', '/api/templates', { name: validateName(name), content: state.content }); notice('Modello salvato'); } });
$('upload-folder-button').onclick = () => $('upload-folder-input').click(); $('upload-folder-input').onchange = () => { upload([...$('upload-folder-input').files]); $('upload-folder-input').value = ''; };
$('upload-button').onclick = () => els['upload-input'].click(); els['upload-input'].onchange = () => { upload([...els['upload-input'].files]); els['upload-input'].value = ''; };
$('preview-tab').onclick = () => selectTab(false, false, state.sourceMode, true);
$('edit-tab').onclick = () => selectTab(true, false, false, true);
$('source-tab').onclick = () => selectTab(true, false, true, true);
$('save-button').onclick = () => save().catch(handle);
$('save-draft-copy').onclick = async () => {
  const { file, content } = state;
  const name = pathName(file);
  const extension = name.slice(name.lastIndexOf('.'));
  const stem = [...name.slice(0, -extension.length)].slice(0, 40).join('');
  const basename = `${stem} (bozza Mac ${Date.now()})${extension}`;
  let path = join(parent(file), basename);
  try {
    let created;
    try { created = await json('POST', '/api/files', { path, content }); }
    catch (error) {
      if (error.status !== 404 || !parent(file)) throw error;
      path = basename;
      created = await json('POST', '/api/files', { path, content });
    }
    if (state.file !== file) return;
    if (state.content === content) state.saved = content;
    await openFile({ ...created, name: pathName(path) });
    notice('Bozza salvata in una copia locale');
  } catch (error) { handle(error); }
};
els['format-toolbar'].onmousedown = event => {
  if (document.activeElement.matches('.live-table textarea')) event.preventDefault();
};
els['format-toolbar'].onclick = e => { const button = e.target.closest('[data-format]'); if (button) formatSelection(button.dataset.format); };
$('attach-button').onclick = () => $('attachment-input').click(); $('attachment-input').onchange = () => { attachFiles([...$('attachment-input').files]).catch(handle); $('attachment-input').value = ''; };
els.editor.ondragover = e => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); };
els.editor.ondrop = e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.stopPropagation(); dragDepth = 0; els['drop-overlay'].classList.add('hidden'); attachFiles([...e.dataTransfer.files]).catch(handle); } };
$('rename-file').onclick = () => renameEntry({ path: state.file, name: pathName(state.file), type: 'file' });
$('move-file').onclick = () => moveDialog({ path: state.file, name: pathName(state.file), type: 'file' });
$('copy-file-path').onclick = () => copyPath(state.file);
$('download-file').onclick = () => download(state.file); $('delete-file').onclick = () => deleteEntry({ path: state.file, name: pathName(state.file), type: 'file' });
let searchTimer;
els.search.oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const query = els.search.value.trim();
    if (state.view !== 'files' || query.length === 1) return;
    state.search = query;
    if (!query) updateBrowserHeading();
    loadItems().catch(handle);
  }, 200);
};
document.addEventListener('keydown', event => {
  if ((!event.metaKey && !event.ctrlKey) || event.isComposing || editor.composing) return;
  const key = event.key.toLowerCase();
  if (state.view === 'file' && state.file && !els['editor-controls'].classList.contains('hidden')
    && !els.app.classList.contains('hidden') && !document.querySelector('dialog[open]')) {
    if (key === 'f' && !event.shiftKey) {
      event.preventDefault();
      noteFind.open(event.altKey);
      return;
    }
    if (key === 'h' && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      event.preventDefault();
      noteFind.open(true);
      return;
    }
  }
  if (key === 'k' && !els.app.classList.contains('hidden')) {
    event.preventDefault();
    if ($('quick-dialog').open) $('quick-dialog').close();
    else if (!document.querySelector('dialog[open]')) openQuick();
  }
  if (key === 's' && state.file && !els.dialog.open) { event.preventDefault(); save().catch(handle); }
  if (state.editing && els.editor.contains(event.target) && ['b', 'i'].includes(key)) {
    event.preventDefault();
    formatSelection(key === 'b' ? 'bold' : 'italic');
  }
});
document.addEventListener('pointerdown', e => { if (!els['context-menu'].contains(e.target)) closeContextMenu(); });
for (const menu of document.querySelectorAll('.action-menu')) {
  menu.addEventListener('click', event => {
    if (event.target.closest('.menu-panel button')) menu.open = false;
  });
  document.addEventListener('pointerdown', event => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
}
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || document.querySelector('dialog[open]') || event.isComposing) return;
  if (noteFind.close({ focus: true })) {
    event.preventDefault();
    return;
  }
  closeContextMenu();
  const menu = document.querySelector('.action-menu[open]');
  if (menu) { menu.open = false; menu.querySelector('summary').focus(); }
  else closeMobileSidebar(true);
});
document.addEventListener('scroll', closeContextMenu, true);
window.addEventListener('beforeunload', e => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });
$('dialog-close').onclick = () => els.dialog.close(); $('dialog-cancel').onclick = () => els.dialog.close();
$('menu-button').onclick = toggleSidebar;
$('sidebar-close').onclick = () => closeMobileSidebar(true);
$('sidebar-backdrop').onclick = () => closeMobileSidebar(true);
let dragDepth = 0; document.ondragenter = e => { if ([...e.dataTransfer.types].includes('Files')) { dragDepth++; els['drop-overlay'].classList.remove('hidden'); } }; document.ondragleave = e => { if ([...e.dataTransfer.types].includes('Files') && --dragDepth <= 0) { dragDepth = 0; els['drop-overlay'].classList.add('hidden'); } }; document.ondragover = e => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); }; document.ondrop = e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); dragDepth = 0; els['drop-overlay'].classList.add('hidden'); if ([...e.dataTransfer.items].some(item => item.webkitGetAsEntry?.()?.isDirectory)) notice('Per importare una cartella usa il pulsante Carica cartella.', true); else upload([...e.dataTransfer.files]); } };

async function refreshLocalView() {
  await refreshTree(true);
  const { file, folder, view, editing, contentHash, modifiedAt } = state;
  if (view === 'files') {
    try { await loadItems(true); }
    catch (error) {
      if (error.status !== 404 || state.folder !== folder || state.view !== view) throw error;
      await navigate('');
    }
    return;
  }
  if (view === 'trash') { await showTrashPage(true); return; }
  if (!file || dirty() || saving) return;
  const request = fileRequest;
  const isCurrent = () => state.file === file && request === fileRequest && !dirty() && !saving;
  let current;
  try { current = await api(`/api/file?path=${encodeURIComponent(file)}`); }
  catch (error) {
    if (error.status !== 404) throw error;
    if (isCurrent()) {
      noteTabs.delete(file);
      await navigate('');
    }
    return;
  }
  if (isCurrent() && ((current.contentHash || '') !== contentHash || current.modifiedAt !== modifiedAt)) {
    const { anchor, head } = editor.selection;
    const wasFocused = editor.focused;
    const scroll = els['file-view'].scrollTop;
    displayFile({ ...current, name: pathName(file) }, current, editing, wasFocused, state.sourceMode);
    els['file-view'].scrollTop = scroll;
    if (editing) editor.select(anchor, head);
  }
}

for (const key of ['theme', 'accent']) {
  const select = $('appearance-' + key);
  try {
    const saved = localStorage.getItem('brain.' + key);
    if (Array.from(select.options).some(option => option.value === saved)) select.value = saved;
  } catch { /* Preferences still apply to this session. */ }
  document.documentElement.dataset[key] = select.value;
  select.onchange = () => {
    document.documentElement.dataset[key] = select.value;
    try { localStorage.setItem('brain.' + key, select.value); } catch { /* Session only. */ }
  };
}
$('appearance-button').onclick = () => $('appearance-dialog').showModal();

function enableDocumentWidth() {
  const key = 'brain.document-width';
  const slider = $('document-width');
  try {
    const saved = localStorage.getItem(key);
    if (saved !== null && Number.isFinite(Number(saved))) slider.value = saved;
  } catch { /* The slider still works when storage is unavailable. */ }

  function applyWidth() {
    const width = slider.valueAsNumber;
    els['file-view'].style.setProperty('--document-width-extension', width / 100);
    const label = width === 0 ? 'Larghezza di lettura' : width === 100 ? 'Tutto lo spazio disponibile' : `${width}% dell’estensione`;
    slider.setAttribute('aria-valuetext', label);
  }

  slider.addEventListener('input', applyWidth);
  slider.addEventListener('change', () => {
    try { localStorage.setItem(key, slider.value); } catch { /* Keep the current width. */ }
  });
  applyWidth();
  $('document-width-menu').classList.remove('hidden');
}

enableDocumentWidth();
if (isDesktop) {
  $('backup-description').textContent = 'Crea una copia dell’archivio in una cartella separata.';
  let closing = false;
  window.addEventListener('brain-close-request', async () => {
    if (closing) return;
    closing = true;
    try {
      if (saving) await saving.catch(() => {});
      if (dirty() && !staleDraft) await save().catch(handle);
      if (confirmLeave()) await native('close_desktop');
    } catch (error) {
      handle(error);
    } finally {
      closing = false;
    }
  });
  scheduleSync = enableDesktop({
    canChoose: () => !saving && confirmLeave(),
    onOpen: async () => {
      state.file = null; staleDraft = false; resetWorkspace();
      await navigate('');
      showApp();
    },
    onRefresh: refreshLocalView,
    report: handle
  });
} else {
  api('/api/session').then(({ authenticated }) => authenticated ? (showApp(), navigate('')) : showLogin()).catch(handle);
}
