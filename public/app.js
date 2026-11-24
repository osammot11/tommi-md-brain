import { uploadFiles } from './upload.js';
import { renderMarkdown, parseProperties, updateProperties, fillTemplate } from './markdown.js';
import { desktopBytes, enableDesktop, isDesktop, native } from './desktop.js';

const $ = id => document.getElementById(id);
const state = { folder: '', file: null, content: '', saved: '', modifiedAt: '', contentHash: '', folders: [], search: '', editing: false, view: 'files', noticeTimer: null, selectedVersion: null };
const els = Object.fromEntries(['login','app','login-form','login-error','password','items','empty','search-empty','folder-tree','context-menu','breadcrumbs','page-title','page-subtitle','browser-view','trash-view','trash-items','trash-empty','file-view','file-title','preview','editor','binary-preview','editor-controls','preview-tab','edit-tab','save-button','dirty-indicator','search','upload-input','dialog','dialog-form','dialog-title','dialog-description','dialog-fields','dialog-submit','dialog-eyebrow','notice','drop-overlay','sidebar','properties-panel','properties-list','format-toolbar','links-panel','outbound-links','backlinks','history-dialog','history-list','history-preview','history-restore','backup-dialog','backup-details'].map(id => [id,$(id)]));
const expandedFolders = new Set();
const noteTabs = new Map();
let catalog = [];
let catalogLayout = '';
let countTimer;
const mobileLayout = matchMedia('(max-width: 760px)');
if (isDesktop) document.documentElement.classList.add('is-desktop');
const localChanges = new Set(['/api/file', '/api/files', '/api/folders', '/api/items', '/api/move', '/api/upload', '/api/trash/restore', '/api/versions/restore']);
let scheduleSync, autosaveTimer, saving, staleDraft = false, fileRequest = 0, fileSession = 0;
let renderedItems, renderedTrash;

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
function showLogin() { els.login.classList.remove('hidden'); els.app.classList.add('hidden'); els.password.focus(); }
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
  tab.scroll = els['file-view'].scrollTop;
  tab.selection = [els.editor.selectionStart, els.editor.selectionEnd];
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
        toggle.textContent = expanded ? '⌄' : '›';
        toggle.onclick = () => {
          if (expanded) expandedFolders.delete(entry.path);
          else expandedFolders.add(entry.path);
          renderTree(entry.path);
        };
      } else toggle.setAttribute('aria-hidden', 'true');
      const label = document.createElement('button');
      label.type = 'button'; label.className = 'tree-label'; label.dataset.treePath = entry.path;
      label.setAttribute('aria-current', active ? 'page' : 'false'); label.title = entry.name;
      const icon = document.createElement('span'); icon.className = isFolder ? 'tree-folder-icon' : 'tree-file-icon';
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
  state.view = view;
  els['browser-view'].classList.toggle('hidden', view !== 'files');
  els['file-view'].classList.toggle('hidden', view !== 'file');
  els['trash-view'].classList.toggle('hidden', view !== 'trash');
  $('document-status').classList.toggle('hidden', view !== 'file' || !editable);
  $('trash-button').classList.toggle('active', view === 'trash');
  renderTree();
  renderTabs();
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
  renderItems(data.items, !!search);
}
function renderItems(items, searching = false) {
  els.items.replaceChildren();
  els.empty.classList.toggle('hidden', searching || items.length > 0);
  els['search-empty'].classList.toggle('hidden', !searching || items.length > 0);
  if (searching) { els['page-title'].textContent = 'Risultati di ricerca'; els['page-subtitle'].textContent = `${items.length} risultati per “${state.search}”`; els['page-subtitle'].classList.remove('hidden'); }
  for (const entry of items) {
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
  const tab = previous || { editing: false, scroll: 0, selection: [0, 0] };
  noteTabs.set(entry.path, tab);
  const editing = file.editable && (edit ?? tab.editing);
  displayFile(entry, file, editing, editing && !focusTab);
  els['file-view'].scrollTop = tab.scroll;
  if (editing) els.editor.setSelectionRange(...tab.selection);
  if (focusTab) renderTabs(entry.path);
  return true;
}
function displayFile(entry, file, edit = false, focusEditor = edit) {
  fileSession++;
  staleDraft = false;
  state.file = entry.path; state.folder = parent(entry.path); state.saved = file.content || ''; state.content = state.saved;
  state.modifiedAt = file.modifiedAt || ''; state.contentHash = file.contentHash || ''; state.editing = false;
  revealFolder(state.folder);
  renderBreadcrumbs();
  els['file-title'].textContent = fileLabel(entry.name);
  els.editor.value = state.content;
  els['editor-controls'].classList.toggle('hidden', !file.editable);
  els['binary-preview'].classList.toggle('hidden', file.editable);
  const isMarkdown = /\.(md|markdown)$/i.test(entry.name);
  $('history-file').classList.toggle('hidden', !file.editable);
  $('template-file').classList.toggle('hidden', !isMarkdown);
  els['properties-panel'].classList.toggle('hidden', !isMarkdown);
  els['links-panel'].classList.toggle('hidden', !isMarkdown);
  renderProperties();
  if (isMarkdown) loadLinks(entry.path).catch(handle);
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
  selectTab(edit, focusEditor);
  updateDirty();
  updateCount();
  closeMobileSidebar();
}
function selectTab(edit, focusEditor = edit) {
  state.editing = edit; els.preview.classList.toggle('hidden', edit || els['editor-controls'].classList.contains('hidden'));
  els.editor.classList.toggle('hidden', !edit); els['preview-tab'].classList.toggle('selected', !edit); els['edit-tab'].classList.toggle('selected', edit);
  els['format-toolbar'].classList.toggle('hidden', !edit || !/\.(md|markdown)$/i.test(state.file || ''));
  els['preview-tab'].setAttribute('aria-pressed', String(!edit));
  els['edit-tab'].setAttribute('aria-pressed', String(edit));
  if (!edit) updatePreview(); else if (focusEditor) els.editor.focus({ preventScroll: true });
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
    renderProperties();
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
function updatePreview() {
  clearAssets(els.preview);
  els.preview.innerHTML = renderMarkdown(state.content);
  const first = els.preview.firstElementChild;
  if (first?.matches('h1') && first.textContent.trim() === els['file-title'].textContent) first.remove();
  for (const img of els.preview.querySelectorAll('[data-brain-asset]')) {
    api(`/api/resolve?from=${encodeURIComponent(state.file || '')}&target=${encodeURIComponent(img.dataset.brainAsset)}`)
      .then(({ item }) => { if (/\.(png|jpe?g|gif|webp)$/i.test(item.name)) return setAsset(img, item); img.replaceWith(document.createTextNode(img.alt)); })
      .catch(() => img.replaceWith(document.createTextNode(`Immagine non trovata: ${img.alt}`)));
  }
}
function renderProperties() {
  els['properties-list'].replaceChildren();
  if (!/\.(md|markdown)$/i.test(state.file || '')) return;
  const props = parseProperties(state.content);
  for (const key of ['tags', 'stato', 'data']) {
    const value = props[key]; if (!value || (Array.isArray(value) && !value.length)) continue;
    const chip = document.createElement('span'); chip.className = 'property-chip'; chip.textContent = `${key}: ${Array.isArray(value) ? value.join(', ') : value}`; els['properties-list'].append(chip);
  }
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
  els['dialog-form'].onsubmit = async e => { e.preventDefault(); try { const values = Object.fromEntries(new FormData(els['dialog-form'])); await onSubmit(values); els.dialog.close(); } catch (err) { handle(err); } };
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
  ], submit: 'Applica', onSubmit: async values => { state.content = updateProperties(state.content, values); els.editor.value = state.content; updateDirty(); scheduleAutosave(); scheduleCount(); renderProperties(); updatePreview(); notice(isDesktop ? 'Proprietà aggiornate' : 'Proprietà aggiornate: salva la nota per confermare'); } });
}
function insertText(text, selectionOffset = text.length) {
  const editor = els.editor; const start = editor.selectionStart, end = editor.selectionEnd;
  editor.setRangeText(text, start, end, 'end'); editor.focus(); editor.setSelectionRange(start + selectionOffset, start + selectionOffset);
  state.content = editor.value; updateDirty(); scheduleAutosave(); scheduleCount();
}
function formatSelection(kind) {
  const editor = els.editor; const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd);
  if (kind === 'bold') insertText(`**${selected || 'testo'}**`, selected ? selected.length + 4 : 2);
  else if (kind === 'italic') insertText(`*${selected || 'testo'}*`, selected ? selected.length + 2 : 1);
  else if (kind === 'heading') insertText(`# ${selected || 'Titolo'}`);
  else if (kind === 'list') insertText(`- ${selected || 'Voce'}`);
  else if (kind === 'task') insertText(`- [ ] ${selected || 'Attività'}`);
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
    insertText(`${els.editor.value && !els.editor.value.endsWith('\n') ? '\n' : ''}${markup}\n`);
  }
  await refreshTree(); notice(isDesktop ? 'Allegato inserito nella nota' : 'Allegato inserito nella nota: salva per confermare');
}

els['login-form'].onsubmit = async e => { e.preventDefault(); try { await json('POST', '/api/login', { password: els.password.value }); els.password.value = ''; els['login-error'].textContent = ''; showApp(); await navigate(''); } catch (err) { els['login-error'].textContent = err.message; } };
$('logout-button').onclick = async () => { if (!confirmLeave()) return; await api('/api/logout', { method: 'POST' }); state.file = null; resetWorkspace(); showLogin(); };
$('home-button').onclick = () => navigate('', { keepSidebar: true }).catch(handle); $('sidebar-new-folder').onclick = () => newFolder(); $('collapse-folders').onclick = collapseAllFolders; $('new-button').onclick = () => newNote(); $('empty-new').onclick = () => newNote();
$('subfolder-button').onclick = () => newFolder();
$('trash-button').onclick = () => showTrashPage().catch(handle); $('backups-button').onclick = openBackups;
$('backup-close').onclick = () => els['backup-dialog'].close(); $('backup-now').onclick = async () => { try { $('backup-now').disabled = true; await json('POST', '/api/backups', {}); els['backup-dialog'].close(); await openBackups(); notice('Backup creato'); } catch (e) { handle(e); } finally { $('backup-now').disabled = false; } };
$('history-close').onclick = () => els['history-dialog'].close(); $('history-file').onclick = openHistory;
els['history-restore'].onclick = async () => { if (!state.selectedVersion || !confirmLeave()) return; try { const path = state.file; await json('POST', '/api/versions/restore', { id: state.selectedVersion }); els['history-dialog'].close(); state.saved = state.content; const items = (await api(`/api/items?path=${encodeURIComponent(parent(path))}`)).items; await openFile(items.find(item => item.path === path)); notice('Versione ripristinata'); } catch (e) { handle(e); } };
$('edit-properties').onclick = editProperties;
$('template-file').onclick = () => dialog({ eyebrow: 'MODELLI', title: 'Salva come modello', description: 'Il contenuto della nota sarà disponibile quando crei nuove note. Puoi usare {{title}} e {{date}} come segnaposto.', fields: [{ name: 'name', label: 'Nome del modello', value: pathName(state.file).replace(/\.md$/i, '') }], submit: 'Salva modello', onSubmit: async ({ name }) => { await json('POST', '/api/templates', { name: validateName(name), content: state.content }); notice('Modello salvato'); } });
$('upload-folder-button').onclick = () => $('upload-folder-input').click(); $('upload-folder-input').onchange = () => { upload([...$('upload-folder-input').files]); $('upload-folder-input').value = ''; };
$('upload-button').onclick = () => els['upload-input'].click(); els['upload-input'].onchange = () => { upload([...els['upload-input'].files]); els['upload-input'].value = ''; };
$('preview-tab').onclick = () => selectTab(false); $('edit-tab').onclick = () => selectTab(true);
els.editor.oninput = () => { state.content = els.editor.value; updateDirty(); scheduleAutosave(); scheduleCount(); };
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
els['format-toolbar'].onclick = e => { const button = e.target.closest('[data-format]'); if (button) formatSelection(button.dataset.format); };
$('attach-button').onclick = () => $('attachment-input').click(); $('attachment-input').onchange = () => { attachFiles([...$('attachment-input').files]).catch(handle); $('attachment-input').value = ''; };
els.editor.ondragover = e => { if ([...e.dataTransfer.types].includes('Files')) e.preventDefault(); };
els.editor.ondrop = e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); e.stopPropagation(); dragDepth = 0; els['drop-overlay'].classList.add('hidden'); attachFiles([...e.dataTransfer.files]).catch(handle); } };
$('rename-file').onclick = () => renameEntry({ path: state.file, name: pathName(state.file), type: 'file' });
$('move-file').onclick = () => moveDialog({ path: state.file, name: pathName(state.file), type: 'file' });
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
  if (!event.metaKey && !event.ctrlKey) return;
  const key = event.key.toLowerCase();
  if (key === 'k' && !els.app.classList.contains('hidden')) {
    event.preventDefault();
    if ($('quick-dialog').open) $('quick-dialog').close();
    else if (!document.querySelector('dialog[open]')) openQuick();
  }
  if (key === 's' && state.file) { event.preventDefault(); save().catch(handle); }
  if (state.editing && event.target === els.editor && ['b', 'i'].includes(key)) {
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
  if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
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
    const { selectionStart, selectionEnd } = els.editor;
    const wasFocused = document.activeElement === els.editor;
    const scroll = els['file-view'].scrollTop;
    displayFile({ ...current, name: pathName(file) }, current, editing, wasFocused);
    els['file-view'].scrollTop = scroll;
    if (editing) els.editor.setSelectionRange(selectionStart, selectionEnd);
  }
}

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
