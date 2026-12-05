'use strict';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));

const VIDEO_EXT = /\.(mp4|mkv|avi|webm|mov|m4v|wmv|mpg|mpeg|ts|m2ts|flv|ogv|3gp)$/i;

const ui = {
  state: {
    jobs: [],
    summary: {},
    config: {},
    server: null,
    bridge: null,
  },
  inspected: null,
  filter: 'all',
  dismissedBanner: false,
  sse: null,
  pollTimer: null,
  refreshTimer: null,
};

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (value !== undefined && value !== null) node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / 1024 ** exp;
  return `${scaled.toFixed(exp === 0 ? 0 : 1)} ${units[exp]}`;
}

function formatSpeed(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  return `${formatBytes(bytes)}/s`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function progress(job) {
  if (job.status === 'completed') return 100;
  if (!job.totalBytes) return job.downloadedBytes ? 0 : 0;
  return Math.max(0, Math.min(100, (job.downloadedBytes / job.totalBytes) * 100));
}

async function api(pathname, options = {}) {
  const response = await fetch(pathname, {
    method: options.method || 'GET',
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
  return data;
}

function toast(message, kind = 'ok') {
  const node = $('#toast');
  node.textContent = message;
  node.className = `toast ${kind}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add('hidden'), kind === 'err' ? 7000 : 3500);
}

function setBusy(button, busy) {
  if (!button) return;
  button.disabled = busy;
  if (busy) {
    button.dataset.label = button.textContent;
    button.textContent = 'Working…';
  } else if (button.dataset.label) {
    button.textContent = button.dataset.label;
  }
}

async function refresh() {
  try {
    const data = await api('/api/state');
    ui.state = {
      ...ui.state,
      ...data,
      jobs: data.jobs || [],
      summary: data.summary || {},
      config: data.config || {},
      server: data.server || null,
      bridge: data.bridge || null,
    };
    if (!ui.inspected) fillOutPlaceholder();
    render();
  } catch (error) {
    toast(`Cannot reach the download manager: ${error.message}`, 'err');
  }
}

function fillOutPlaceholder() {
  const input = $('#outInput');
  if (!input.value && ui.state.config.downloadDir) input.placeholder = ui.state.config.downloadDir;
}

function render() {
  const server = ui.state.server;
  const line = $('#serverLine');
  if (server) {
    line.textContent = `${server.baseUrl} · ${server.kind || 'stremio'}${server.version ? ` v${server.version}` : ''}`;
  } else {
    line.textContent = 'No Stremio streaming server detected';
  }

  const bridge = ui.state.bridge;
  const chip = $('#bridgeChip');
  let bridgeOk = false;
  let bridgeLabel = 'Bridge: not connected';
  if (bridge) {
    bridgeOk = Boolean(bridge.debugUp && bridge.injectorRunning);
    bridgeLabel = bridgeOk ? 'Bridge: ready' : bridge.debugUp ? 'Bridge: injector stopped' : 'Bridge: not connected';
  }
  chip.textContent = bridgeLabel;
  chip.className = `chip ${bridgeOk ? 'chip-ok' : 'chip-warn'}`;
  $('#bridgeBanner').classList.toggle('hidden', bridgeOk || ui.dismissedBanner);
  if (!bridgeOk && bridge) {
    const detail = !bridge.running
      ? 'Stremio is not running. Start it from the Stremio launcher or run "stremio-dm launch".'
      : !bridge.debugUp
        ? 'Stremio is running without the debug bridge. Run "stremio-dm restart --yes" once to enable the button.'
        : 'The injector is not running. Run "stremio-dm launch" to reconnect.';
    $('#bridgeBannerDetail').textContent = detail;
  }

  const summary = ui.state.summary || {};
  $('#summaryLine').textContent = [
    summary.active ? `${summary.active} active` : null,
    summary.queued ? `${summary.queued} queued` : null,
    summary.paused ? `${summary.paused} paused` : null,
    summary.speedBps ? formatSpeed(summary.speedBps) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  renderJobs();
  syncSettingsForm();
}

function visibleJobs() {
  const jobs = ui.state.jobs || [];
  if (ui.filter === 'active') return jobs.filter((job) => ['downloading', 'queued', 'paused', 'resolving'].includes(job.status));
  if (ui.filter === 'completed') return jobs.filter((job) => ['completed', 'error', 'canceled'].includes(job.status));
  return jobs;
}

function renderJobs() {
  const container = $('#jobs');
  const jobs = visibleJobs();
  container.replaceChildren();
  if (!jobs.length) {
    const empty = el('div', { class: 'empty' });
    empty.appendChild(el('strong', { text: ui.filter === 'all' ? 'No downloads yet' : 'Nothing here' }));
    empty.appendChild(
      el('span', {
        text:
          ui.filter === 'all'
            ? 'Right-click a stream in Stremio and choose “Download”, or paste a magnet above.'
            : 'Try the “All” filter.',
      }),
    );
    container.appendChild(empty);
    return;
  }
  for (const job of jobs) container.appendChild(jobCard(job));
}

function jobCard(job) {
  const card = el('article', { class: 'job' });
  const percent = progress(job);
  const badgeClass =
    job.status === 'downloading'
      ? 'badge-downloading'
      : job.status === 'completed'
        ? 'badge-completed'
        : job.status === 'error'
          ? 'badge-error'
          : job.status === 'paused'
            ? 'badge-paused'
            : 'badge-queued';

  const title = el('div', { class: 'job-title' }, [
    el('span', { text: job.displayName || job.fileName || 'Download' }),
    el('span', { class: `badge ${badgeClass}`, text: job.status }),
  ]);

  const meta = el('div', { class: 'job-meta' });
  if (job.status === 'downloading') {
    meta.appendChild(el('span', { text: `${formatBytes(job.downloadedBytes)} / ${job.totalBytes ? formatBytes(job.totalBytes) : '?'}` }));
    if (job.speedBps) meta.appendChild(el('span', { text: formatSpeed(job.speedBps) }));
    if (job.etaSec) meta.appendChild(el('span', { text: `${formatDuration(job.etaSec)} left` }));
    if (job.peers != null) meta.appendChild(el('span', { text: `${job.peers} peers` }));
  } else {
    meta.appendChild(el('span', { text: job.totalBytes ? formatBytes(job.totalBytes) : formatBytes(job.downloadedBytes) }));
    if (job.kind === 'torrent') meta.appendChild(el('span', { text: 'torrent' }));
    else meta.appendChild(el('span', { text: 'direct link' }));
    if (job.addonName) meta.appendChild(el('span', { text: job.addonName }));
  }
  if (job.status === 'completed' && job.completedAt) {
    meta.appendChild(el('span', { text: new Date(job.completedAt).toLocaleString() }));
  }

  const main = el('div', { class: 'job-main' }, [title, meta]);
  if (job.savePath) main.appendChild(el('div', { class: 'job-path', text: job.savePath }));
  if (job.error && job.status === 'error') main.appendChild(el('div', { class: 'job-error', text: job.error }));

  const actions = el('div', { class: 'job-actions' });
  const action = (label, path, options = {}) =>
    el('button', {
      class: `btn btn-small ${options.danger ? 'btn-danger' : 'btn-ghost'}`,
      type: 'button',
      text: label,
      onclick: async () => {
        try {
          await api(path, { method: options.method || 'POST', body: options.body });
          if (options.toast) toast(options.toast);
          await refresh();
        } catch (error) {
          toast(error.message, 'err');
        }
      },
    });

  if (job.status === 'downloading' || job.status === 'queued') {
    actions.appendChild(action('Pause', `/api/jobs/${job.id}/pause`));
  }
  if (job.status === 'paused' || job.status === 'error') {
    actions.appendChild(action('Resume', `/api/jobs/${job.id}/resume`));
  }
  if (job.status === 'error') {
    actions.appendChild(action('Retry', `/api/jobs/${job.id}/retry`));
  }
  if (!['completed', 'canceled'].includes(job.status)) {
    actions.appendChild(action('Cancel', `/api/jobs/${job.id}/cancel`, { danger: true }));
  }
  if (job.status === 'completed') {
    actions.appendChild(action('Open folder', `/api/jobs/${job.id}/reveal`));
  }
  actions.appendChild(
    action('Remove', `/api/jobs/${job.id}`, { method: 'DELETE', danger: true, toast: 'Removed' }),
  );
  if (job.savePath && job.status === 'completed') {
    actions.appendChild(
      el('button', {
        class: 'btn btn-small btn-danger',
        type: 'button',
        text: 'Delete file',
        onclick: async () => {
          if (!confirm('Delete the downloaded file from disk?')) return;
          try {
            await api(`/api/jobs/${job.id}?deleteFile=1`, { method: 'DELETE' });
            toast('File deleted');
            await refresh();
          } catch (error) {
            toast(error.message, 'err');
          }
        },
      }),
    );
  }

  const top = el('div', { class: 'job-top' }, [main, actions]);
  const bar = el('div', { class: 'progress' }, [
    el('div', {
      class: `progress-bar ${job.status === 'completed' ? 'completed' : job.status === 'error' ? 'error' : ''}`,
      style: `width:${job.status === 'completed' ? 100 : percent.toFixed(2)}%`,
    }),
  ]);
  card.appendChild(top);
  card.appendChild(bar);
  return card;
}

function renderInspect() {
  const box = $('#inspectResult');
  if (!ui.inspected) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  $('#inspectName').textContent = ui.inspected.name || 'Torrent';
  $('#inspectHash').textContent = ui.inspected.infoHash || '';
  const list = $('#fileList');
  list.replaceChildren();
  const files = ui.inspected.files || [];
  const videoIndices = files.filter((file) => VIDEO_EXT.test(file.name || file.path || '')).map((file) => file.idx);
  const largest = files
    .slice()
    .sort((a, b) => (b.length || 0) - (a.length || 0))[0];
  const defaultChecked = new Set(videoIndices.length ? videoIndices.slice(0, 1) : largest ? [largest.idx] : []);
  for (const file of files) {
    const checkbox = el('input', { type: 'checkbox', 'data-idx': file.idx });
    checkbox.checked = defaultChecked.has(file.idx);
    const row = el('label', { class: 'file-row' }, [
      checkbox,
      el('span', { class: 'file-name', text: file.path || file.name }),
      VIDEO_EXT.test(file.name || file.path || '') ? el('span', { class: 'file-kind', text: 'VIDEO' }) : null,
      el('span', { class: 'file-size', text: formatBytes(file.length) }),
    ]);
    list.appendChild(row);
  }
}

async function inspectMagnet() {
  const input = $('#magnetInput');
  const value = input.value.trim();
  if (!value) return toast('Paste a magnet link or info hash first', 'err');
  const button = $('#inspectBtn');
  setBusy(button, true);
  try {
    const data = await api('/api/inspect', { method: 'POST', body: { source: value } });
    ui.inspected = { ...data, source: value, type: 'magnet' };
    renderInspect();
    toast(`Found ${data.files.length} file(s)`);
  } catch (error) {
    toast(error.message, 'err');
  } finally {
    setBusy(button, false);
  }
}

async function inspectTorrentFile() {
  const input = $('#torrentFile');
  const file = input.files && input.files[0];
  if (!file) return toast('Choose a .torrent file first', 'err');
  const button = $('#torrentBtn');
  setBusy(button, true);
  try {
    const buffer = await file.arrayBuffer();
    let binary = '';
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    const data = await api('/api/inspect', {
      method: 'POST',
      body: { torrentBase64: btoa(binary), torrentName: file.name },
    });
    ui.inspected = { ...data, type: 'file' };
    renderInspect();
    toast(`Found ${data.files.length} file(s)`);
  } catch (error) {
    toast(error.message, 'err');
  } finally {
    setBusy(button, false);
  }
}

async function addSelected() {
  if (!ui.inspected) return;
  const indices = $$('#fileList input[type="checkbox"]')
    .filter((checkbox) => checkbox.checked)
    .map((checkbox) => Number(checkbox.dataset.idx));
  if (!indices.length) return toast('Select at least one file', 'err');
  const button = $('#addSelectedBtn');
  setBusy(button, true);
  try {
    const body = { fileIdxs: indices, out: $('#outInput').value.trim() || undefined };
    if (ui.inspected.uploadId) body.uploadId = ui.inspected.uploadId;
    else if (ui.inspected.source) body.source = ui.inspected.source;
    else if (ui.inspected.infoHash) body.infoHash = ui.inspected.infoHash;
    const result = await api('/api/jobs', { method: 'POST', body });
    const count = result.jobs ? result.jobs.length : 1;
    toast(`Added ${count} download${count === 1 ? '' : 's'}`);
    ui.inspected = null;
    $('#inspectResult').classList.add('hidden');
    $('#magnetInput').value = '';
    $('#torrentFile').value = '';
    await refresh();
  } catch (error) {
    toast(error.message, 'err');
  } finally {
    setBusy(button, false);
  }
}

async function addUrl() {
  const url = $('#urlInput').value.trim();
  if (!url) return toast('Paste a direct URL first', 'err');
  const button = $('#urlBtn');
  setBusy(button, true);
  try {
    const result = await api('/api/jobs', {
      method: 'POST',
      body: {
        url,
        name: $('#urlName').value.trim() || undefined,
        out: $('#outInput').value.trim() || undefined,
      },
    });
    toast(`Added ${result.job.displayName || 'download'}`);
    $('#urlInput').value = '';
    $('#urlName').value = '';
    await refresh();
  } catch (error) {
    toast(error.message, 'err');
  } finally {
    setBusy(button, false);
  }
}

function syncSettingsForm() {
  const config = ui.state.config || {};
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#settingsDialog')) return;
  $('#settingDir').value = config.downloadDir || '';
  $('#settingConcurrency').value = config.concurrency || 2;
  $('#settingServer').value = config.serverUrl || '';
}

async function saveSettings(event) {
  event.preventDefault();
  try {
    await api('/api/settings', {
      method: 'POST',
      body: {
        downloadDir: $('#settingDir').value.trim(),
        concurrency: Number($('#settingConcurrency').value),
        serverUrl: $('#settingServer').value.trim(),
      },
    });
    $('#settingsDialog').close();
    toast('Settings saved');
    await refresh();
  } catch (error) {
    toast(error.message, 'err');
  }
}

function bindTabs() {
  $('#addTabs').addEventListener('click', (event) => {
    const tab = event.target.closest('.tab');
    if (!tab) return;
    for (const button of $$('#addTabs .tab')) button.classList.toggle('active', button === tab);
    for (const panel of $$('.tab-panel')) panel.classList.toggle('hidden', panel.dataset.panel !== tab.dataset.tab);
    if (ui.inspected) {
      ui.inspected = null;
      renderInspect();
    }
  });
  $('#jobFilters').addEventListener('click', (event) => {
    const filter = event.target.closest('.filter');
    if (!filter) return;
    ui.filter = filter.dataset.filter;
    for (const button of $$('#jobFilters .filter')) button.classList.toggle('active', button === filter);
    renderJobs();
  });
}

function bindActions() {
  $('#inspectBtn').addEventListener('click', inspectMagnet);
  $('#magnetInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') inspectMagnet();
  });
  $('#torrentBtn').addEventListener('click', inspectTorrentFile);
  $('#addSelectedBtn').addEventListener('click', addSelected);
  $('#urlBtn').addEventListener('click', addUrl);
  $('#urlInput').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') addUrl();
  });
  $('#clearBtn').addEventListener('click', async () => {
    try {
      const result = await api('/api/jobs/clear', { method: 'POST' });
      toast(`Removed ${result.removed} finished entr${result.removed === 1 ? 'y' : 'ies'}`);
      await refresh();
    } catch (error) {
      toast(error.message, 'err');
    }
  });
  $('#settingsBtn').addEventListener('click', () => {
    syncSettingsForm();
    $('#settingsDialog').showModal();
  });
  $('#settingsCancel').addEventListener('click', () => $('#settingsDialog').close());
  $('#settingsForm').addEventListener('submit', saveSettings);
  $('#bannerDismiss').addEventListener('click', () => {
    ui.dismissedBanner = true;
    $('#bridgeBanner').classList.add('hidden');
  });
}

function startEvents() {
  if (typeof EventSource === 'undefined') {
    ui.pollTimer = setInterval(refresh, 2500);
    return;
  }
  try {
    ui.sse = new EventSource('/api/events');
    ui.sse.addEventListener('state', (event) => {
      try {
        const snapshot = JSON.parse(event.data);
        ui.state.jobs = snapshot.jobs || [];
        ui.state.summary = snapshot.summary || {};
        render();
      } catch {
        // ignore malformed events
      }
    });
    ui.sse.addEventListener('error', () => {
      if (ui.sse) {
        ui.sse.close();
        ui.sse = null;
      }
      if (!ui.pollTimer) ui.pollTimer = setInterval(refresh, 2500);
    });
    ui.sse.addEventListener('open', () => {
      if (ui.pollTimer) {
        clearInterval(ui.pollTimer);
        ui.pollTimer = null;
      }
    });
  } catch {
    ui.pollTimer = setInterval(refresh, 2500);
  }
}

async function init() {
  bindTabs();
  bindActions();
  fillOutPlaceholder();
  await refresh();
  startEvents();
  ui.refreshTimer = setInterval(refresh, 15_000);
}

init();
