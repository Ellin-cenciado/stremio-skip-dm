'use strict';

const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { normalizeInfoHash, parseMagnet, parseInfoHash, sleep } = require('./util');

const DISCOVERY_PORTS = Array.from({ length: 21 }, (_, index) => 11470 + index);
const DISCOVERY_TTL_MS = 10_000;

class StremioError extends Error {
  constructor(message, { status = null, body = null, url = null } = {}) {
    super(message);
    this.name = 'StremioError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
  if (timer.unref) timer.unref();
  const onAbort = () => controller.abort(options.signal.reason);
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason);
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

function parsePortOwnerTable() {
  const inodeToPort = new Map();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n').slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      if (cols[3] !== '0A') continue;
      const local = cols[1];
      const port = Number.parseInt(local.split(':').pop(), 16);
      const inode = cols[9];
      if (Number.isInteger(port) && inode && inode !== '0') inodeToPort.set(inode, port);
    }
  }
  return inodeToPort;
}

function readCmdline(pid) {
  try {
    return fs
      .readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      .split('\0')
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readPpid(pid) {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^PPid:\s+(\d+)$/m.exec(status);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function isStremioAppPid(pid) {
  if (!pid) return false;
  const cmdline = readCmdline(pid);
  if (!cmdline.length) return false;
  if (!/(^|\/)stremio$/.test(cmdline[0])) return false;
  return !cmdline.some((arg) => /server\.js|stremio-service|stremio-runtime/.test(arg));
}

function isAttachedToStremio(pid) {
  let current = pid;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (isStremioAppPid(current)) return true;
    const parent = readPpid(current);
    if (!parent || parent === current || parent <= 1) return false;
    current = parent;
  }
  return false;
}

function classifyCommand(cmdline) {
  const command = cmdline.join(' ');
  if (/\/app\/(?:libexec|share)\/stremio|stremio-runtime|flatpak/i.test(command)) return 'flatpak';
  if (/\/opt\/stremio\/(?:server\.js|stremio)(?:\s|$)/i.test(command)) return 'native';
  if (/\/usr\/bin\/stremio(?:\s|$)/i.test(command)) return 'native';
  return 'unknown';
}

function portOwnerMap() {
  const inodeToPort = parsePortOwnerTable();
  const portToPid = new Map();
  if (!inodeToPort.size) return portToPid;
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry));
  } catch {
    return portToPid;
  }
  for (const pid of pids) {
    let fds = [];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let link;
      try {
        link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(link);
      if (match && inodeToPort.has(match[1])) {
        portToPid.set(inodeToPort.get(match[1]), Number(pid));
      }
    }
  }
  return portToPid;
}

class StremioClient {
  constructor(baseUrl, { timeoutMs = 15_000 } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  url(pathname) {
    return `${this.baseUrl}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
  }

  async request(pathname, { method = 'GET', body, headers = {}, timeout = this.timeoutMs, signal } = {}) {
    const url = this.url(pathname);
    const options = { method, headers: { ...headers }, signal };
    if (body !== undefined) {
      options.body = typeof body === 'string' ? body : JSON.stringify(body);
      if (!options.headers['content-type']) options.headers['content-type'] = 'application/json';
    }
    let response;
    try {
      response = await fetchWithTimeout(url, options, timeout);
    } catch (error) {
      throw new StremioError(`Cannot reach the Stremio streaming server at ${this.baseUrl}: ${error.message}`, {
        url,
      });
    }
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      throw new StremioError(
        `Stremio streaming server returned HTTP ${response.status} for ${pathname}${text ? `: ${text.slice(0, 200)}` : ''}`,
        { status: response.status, body: text, url },
      );
    }
    return data;
  }

  getSettings() {
    return this.request('/settings');
  }

  getStats(infoHash) {
    return this.request(`/${encodeURIComponent(infoHash)}/stats.json`);
  }

  getFileStats(infoHash, fileIdx) {
    return this.request(`/${encodeURIComponent(infoHash)}/${encodeURIComponent(fileIdx)}/stats.json`);
  }

  async createTorrent(infoHash, options = {}) {
    const ih = normalizeInfoHash(infoHash);
    if (!ih) throw new StremioError(`Invalid info hash: ${infoHash}`);
    const body = typeof options === 'string' ? { torrent: options } : options || {};
    return this.request(`/${ih}/create`, { method: 'POST', body, timeout: 60_000 });
  }

  async createFromTorrentFile(filePath) {
    return this.request('/create', { method: 'POST', body: { from: filePath }, timeout: 60_000 });
  }

  async createFromBlob(blobHex) {
    return this.request('/create', { method: 'POST', body: { blob: blobHex }, timeout: 60_000 });
  }

  async waitForFiles(infoHash, { timeoutMs = 90_000, signal } = {}) {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeoutMs) {
      if (signal && signal.aborted) throw new StremioError('Aborted while waiting for torrent metadata');
      try {
        const stats = await this.getStats(infoHash);
        if (stats && Array.isArray(stats.files) && stats.files.length) return stats;
        if (stats && stats.infoHash && !stats.files) lastError = 'torrent has no files yet';
      } catch (error) {
        lastError = error.message;
      }
      await sleep(800);
    }
    throw new StremioError(
      `Timed out waiting for torrent metadata for ${infoHash}${lastError ? ` (${lastError})` : ''}. ` +
        'Make sure the torrent has peers and is not blocked.',
    );
  }

  async inspectTorrent({ magnet, infoHash, torrentFile, blobHex, timeoutMs = 90_000 } = {}) {
    let ih = infoHash ? normalizeInfoHash(infoHash) : null;
    let parsedMagnet = magnet ? parseMagnet(magnet) : null;
    if (!ih && parsedMagnet) ih = parsedMagnet.infoHash;
    if (!ih && !torrentFile && !blobHex) {
      throw new StremioError('A valid info hash, magnet link or .torrent file is required');
    }

    let stats = null;
    if (torrentFile) {
      stats = await this.createFromTorrentFile(torrentFile);
    } else if (blobHex) {
      stats = await this.createFromBlob(blobHex);
    } else {
      const createBody = magnet ? { torrent: magnet } : {};
      stats = await this.createTorrent(ih, createBody);
    }
    ih = normalizeInfoHash(stats && stats.infoHash) || ih;
    if (!stats || !Array.isArray(stats.files) || !stats.files.length) {
      stats = await this.waitForFiles(ih, { timeoutMs });
    }
    return {
      infoHash: ih,
      name: stats.name || (parsedMagnet && parsedMagnet.name) || ih,
      files: stats.files,
      stats,
      magnet: magnet || (parsedMagnet && parsedMagnet.raw) || null,
    };
  }

  async ensureTorrent(job, { timeoutMs = 90_000 } = {}) {
    const ih = normalizeInfoHash(job.infoHash);
    if (!ih) throw new StremioError(`Job ${job.id} has no valid info hash`);
    let stats;
    if (job.torrentFile && fs.existsSync(job.torrentFile)) {
      stats = await this.createFromTorrentFile(job.torrentFile);
    } else if (job.magnet) {
      stats = await this.createTorrent(ih, { torrent: job.magnet });
    } else {
      stats = await this.createTorrent(ih, {});
    }
    if (!stats || !Array.isArray(stats.files) || !stats.files.length) {
      stats = await this.waitForFiles(ih, { timeoutMs });
    }
    return stats;
  }

  streamUrl(infoHash, fileIdx) {
    return this.url(`/${normalizeInfoHash(infoHash)}/${encodeURIComponent(fileIdx)}`);
  }

  remove(infoHash) {
    return this.request(`/${normalizeInfoHash(infoHash)}/remove`);
  }
}

async function probeServer(port, timeoutMs = 600) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const client = new StremioClient(baseUrl, { timeoutMs });
  try {
    const settings = await client.getSettings();
    return {
      port,
      baseUrl,
      version: (settings && settings.values && settings.values.serverVersion) || null,
      cacheRoot: (settings && settings.values && settings.values.cacheRoot) || null,
      settings,
    };
  } catch {
    return null;
  }
}

async function discoverServers({ timeoutMs = 600 } = {}) {
  const probes = await Promise.allSettled(DISCOVERY_PORTS.map((port) => probeServer(port, timeoutMs)));
  const found = probes
    .filter((entry) => entry.status === 'fulfilled' && entry.value)
    .map((entry) => entry.value);
  if (!found.length) return [];
  const owners = portOwnerMap();
  for (const server of found) {
    const pid = owners.get(server.port) || null;
    const cmdline = pid ? readCmdline(pid) : [];
    server.pid = pid;
    server.parentPid = pid ? readPpid(pid) : null;
    server.command = cmdline.join(' ');
    server.kind = classifyCommand(cmdline);
    // Prefer the server owned by the Stremio app that is actually running over
    // an orphaned server left behind by a previous launch.
    server.attached = pid ? isAttachedToStremio(pid) : false;
  }
  const rank = { native: 0, unknown: 1, flatpak: 2 };
  found.sort(
    (a, b) =>
      (a.attached === b.attached ? 0 : a.attached ? -1 : 1) ||
      (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9) ||
      a.port - b.port,
  );
  return found;
}

class ServerLocator extends EventEmitter {
  constructor(config, logger) {
    super();
    this.config = config;
    this.logger = logger;
    this.cached = null;
    this.cachedAt = 0;
    this.explicit = Boolean(config.serverUrl);
  }

  _ttl() {
    // If we are currently on an orphaned/flatpak server, re-check quickly so we
    // can switch to the server owned by the running native Stremio app.
    if (this.cached && this.cached.info && this.cached.info.attached) return 15_000;
    return 3_000;
  }

  async list({ force = false } = {}) {
    if (this.explicit) {
      if (!force && this.cached && Date.now() - this.cachedAt < 15_000) return this.cached.all;
      const info = await this.probeExplicit();
      this.cached = { all: [info], info };
      this.cachedAt = Date.now();
      return [info];
    }
    if (!force && this.cached && Date.now() - this.cachedAt < this._ttl()) return this.cached.all;
    const all = await discoverServers();
    if (!all.length) {
      this.cached = null;
      this.cachedAt = 0;
      throw new StremioError(
        'No Stremio streaming server found on 127.0.0.1:11470-11490. Start Stremio first, or pass --server.',
      );
    }
    this.cached = { all, info: all[0] };
    this.cachedAt = Date.now();
    this.logger.debug('Discovered Stremio servers', all.map((entry) => `${entry.port}:${entry.kind}`));
    return all;
  }

  async probeExplicit() {
    let raw = String(this.config.serverUrl).trim();
    if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
    const url = new URL(raw);
    const baseUrl = url.origin;
    const client = new StremioClient(baseUrl);
    let settings = null;
    try {
      settings = await client.getSettings();
    } catch (error) {
      throw new StremioError(`Configured Stremio server ${baseUrl} is not reachable: ${error.message}`);
    }
    return {
      port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80),
      baseUrl,
      version: (settings && settings.values && settings.values.serverVersion) || null,
      cacheRoot: (settings && settings.values && settings.values.cacheRoot) || null,
      settings,
      pid: null,
      command: '',
      kind: 'explicit',
      attached: true,
      client,
    };
  }

  async get({ force = false } = {}) {
    let all;
    if (this.explicit) {
      if (!force && this.cached && Date.now() - this.cachedAt < 15_000) {
        return {
          ...this.cached,
          client: new StremioClient(this.cached.info.baseUrl),
        };
      }
      const info = await this.probeExplicit();
      this.cached = { all: [info], info };
      this.cachedAt = Date.now();
      return { info, all: [info], client: info.client || new StremioClient(info.baseUrl) };
    }
    if (!force && this.cached && Date.now() - this.cachedAt < this._ttl()) {
      return {
        ...this.cached,
        client: new StremioClient(this.cached.info.baseUrl),
      };
    }
    all = await this.list({ force });
    this.cached = { all, info: all[0] };
    this.cachedAt = Date.now();
    return {
      ...this.cached,
      client: new StremioClient(this.cached.info.baseUrl),
    };
  }

  invalidate() {
    this.cached = null;
    this.cachedAt = 0;
  }

  snapshot() {
    if (!this.cached) return null;
    return {
      info: this.cached.info,
      all: this.cached.all.map(({ settings, ...entry }) => entry),
      at: this.cachedAt,
    };
  }
}

module.exports = {
  StremioClient,
  StremioError,
  ServerLocator,
  discoverServers,
  fetchWithTimeout,
  portOwnerMap,
  readCmdline,
  readPpid,
  isStremioAppPid,
  isAttachedToStremio,
  DISCOVERY_PORTS,
};
