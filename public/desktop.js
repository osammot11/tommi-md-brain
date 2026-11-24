const invoke = globalThis.__TAURI__?.core.invoke;
export const isDesktop = !!invoke;

export async function native(command, args, options) {
  try { return await invoke(command, args, options); }
  catch (error) { throw Object.assign(new Error(error?.message || String(error)), { status: error?.status }); }
}

export async function desktopBytes(path, { method = 'GET', body, headers = {} } = {}) {
  const payload = typeof body === 'string' ? new TextEncoder().encode(body) :
    body ? new Uint8Array(await body.arrayBuffer()) : new Uint8Array();
  const data = await native('local_api', payload, {
    headers: {
      'brain-route': path,
      'brain-method': method,
      'brain-content-type': headers['Content-Type'] || 'application/json'
    }
  });
  return Array.isArray(data) ? Uint8Array.from(data) : data;
}

export function enableDesktop({ canChoose, onOpen, onRefresh, report }) {
  const $ = id => document.getElementById(id);
  const setup = $('desktop-setup');
  const settingsDialog = $('desktop-dialog');
  const syncButton = $('desktop-sync-now');
  const cloudForm = $('desktop-cloud-form');
  const cloudStatus = $('desktop-sync-status');
  const cloudOrigin = $('desktop-cloud-origin');
  const cloudToken = $('desktop-cloud-token');
  const issueList = $('desktop-sync-issues');
  let settings, running = false, refreshRunning = false, choosing = false, changingCloud = false, timer;

  function status(message) {
    $('desktop-sync-label').textContent = message;
    cloudStatus.textContent = message;
  }

  function showSettings(next) {
    settings = next;
    $('desktop-vault-path').textContent = next.vault || '';
    cloudOrigin.value = next.cloud || '';
    cloudToken.value = '';
    cloudToken.placeholder = next.cloud ? 'Salvato nel Portachiavi' : '';
    $('desktop-disconnect').hidden = !next.cloud;
    syncButton.disabled = !next.cloud;
    issueList.replaceChildren();
    status(next.cloud ? 'In attesa di sincronizzazione' : 'Solo locale');
  }

  async function openVault(next) {
    showSettings(next);
    await onOpen();
    setup.classList.add('hidden');
    await refreshAndSync();
  }

  async function choose() {
    if (running || choosing || changingCloud || !canChoose()) return;
    choosing = true;
    $('desktop-setup-choose').disabled = true;
    try {
      const next = await native('choose_vault');
      if (next) {
        if (settingsDialog.open) settingsDialog.close();
        await openVault(next);
      }
    } catch (error) {
      $('desktop-setup-error').textContent = error.message;
      report(error);
    } finally {
      choosing = false;
      $('desktop-setup-choose').disabled = false;
    }
  }

  async function refresh() {
    if (refreshRunning || !settings?.vault || choosing) return;
    refreshRunning = true;
    try { await onRefresh(); }
    catch (error) { report(error); }
    finally { refreshRunning = false; }
  }

  async function sync() {
    if (running || changingCloud || !settings?.cloud) return;
    running = true;
    syncButton.disabled = true;
    $('desktop-change-vault').disabled = true;
    $('desktop-cloud-save').disabled = true;
    $('desktop-disconnect').disabled = true;
    status('Sincronizzazione in corso…');
    try {
      const result = await native('sync_now');
      for (const item of issueList.querySelectorAll('[data-sync-issue]')) item.remove();
      for (const path of result.conflicts.slice(0, 30)) {
        const item = document.createElement('li');
        item.textContent = `${path} · Copia del conflitto salvata sul Mac e sul cloud`;
        issueList.prepend(item);
      }
      while (issueList.children.length > 30) issueList.lastElementChild.remove();
      for (const { path, message } of result.issues.slice(0, 100)) {
        const item = document.createElement('li');
        item.dataset.syncIssue = 'true';
        item.textContent = `${path} · ${message}`;
        issueList.append(item);
      }
      const time = new Intl.DateTimeFormat('it-IT', { timeStyle: 'short' }).format(new Date());
      if (result.issues.length) status(`Da verificare · ${result.issues.length} elementi`);
      else if (issueList.children.length) status(`Sincronizzato alle ${time} · vedi dettagli`);
      else status(`Sincronizzato alle ${time}`);
    } catch (error) {
      status(error.message);
    } finally {
      running = false;
      syncButton.disabled = false;
      $('desktop-change-vault').disabled = false;
      $('desktop-cloud-save').disabled = false;
      $('desktop-disconnect').disabled = false;
      await refresh();
    }
  }

  async function refreshAndSync() {
    if (choosing) return;
    await refresh();
    await sync();
  }

  $('desktop-setup-choose').onclick = choose;
  $('desktop-change-vault').onclick = choose;
  $('desktop-sync-button').onclick = () => settingsDialog.showModal();
  $('desktop-dialog-close').onclick = () => settingsDialog.close();
  $('desktop-open-vault').onclick = () => native('open_vault').catch(report);
  syncButton.onclick = sync;
  cloudForm.onsubmit = async event => {
    event.preventDefault();
    if (running || choosing || changingCloud) return;
    changingCloud = true;
    $('desktop-cloud-save').disabled = true;
    $('desktop-cloud-error').textContent = '';
    try { showSettings(await native('configure_cloud', { origin: cloudOrigin.value, token: cloudToken.value })); }
    catch (error) { $('desktop-cloud-error').textContent = error.message; return; }
    finally { changingCloud = false; $('desktop-cloud-save').disabled = false; }
    await sync();
  };
  $('desktop-disconnect').onclick = async () => {
    if (running || changingCloud) return;
    changingCloud = true;
    try { showSettings(await native('configure_cloud', { origin: null, token: null })); }
    catch (error) { $('desktop-cloud-error').textContent = error.message; }
    finally { changingCloud = false; }
  };

  $('logout-button').classList.add('hidden');
  $('desktop-sync-button').classList.remove('hidden');
  native('desktop_settings').then(next => {
    if (next.vault) return openVault(next);
    setup.classList.remove('hidden');
  }).catch(error => {
    $('desktop-setup-error').textContent = error.message;
    setup.classList.remove('hidden');
  });
  window.addEventListener('focus', refreshAndSync);
  window.addEventListener('online', refreshAndSync);
  setInterval(refreshAndSync, 20_000);

  return () => {
    clearTimeout(timer);
    timer = setTimeout(sync, 2000);
  };
}
