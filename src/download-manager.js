'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const {
  normalizeInfoHash,
  parseMagnet,
  parseInfoHash,
  parseLocalStreamUrl,
  safeRelativePath,
  sanitizeSegment,
  selectFileIndices,
  parseContentRange,
  cleanTitle,
} = require('./util');
const { StremioError } = require('./stremio-client');
const { readJson, writeJsonAtomic, ensureDir } = require('./config');

const ACTIVE_STATUSES = new Set(['downloading']);
const TERMINAL_STATUSES = new Set(['completed', 'canceled', 'error']);
const PERSISTED_FIELDS = [
  'id',
  'kind',
  'source',
  'magnet',
  'torrentFile',
  'infoHash',
  'fileIdx',
  'fileName',
  'filePath',
  'displayName',
  'addonName',
  'savePath',
  'totalBytes',
  'downloadedBytes',
  'status',
  'error',
  'createdAt',
  'startedAt',
  'completedAt',
  'attempts',
  'retryAt',
  'headers',
  'peers',
];

function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  for (let index = 1; index < 5000; index += 1) {
    const candidate = path.join(dir, `${base} (${index})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${base} (${Date.now()})${ext}`);
}

function destinationFor(baseDir, relative, totalBytes = 0) {
  ensureDir(baseDir);
  let target = path.join(baseDir, safeRelativePath(relative));
  ensureDir(path.dirname(target));
  if (fs.existsSync(target) && fs.statSync(target).isFile()) {
    const size = fs.statSync(target).size;
    if (totalBytes && size === totalBytes) return { savePath: target, already: true };
    target = uniquePath(target);
  }
  return { savePath: target, already: false };
}

function fileNameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const base = decodeURIComponent(path.posix.basename(parsed.pathname));
    if (base && base !== '/') return base;
  } catch {
    // ignore
  }
  return '';
}

function looksLikeHls(url) {
  try {
    return /\.m3u8$/i.test(new URL(url).pathname);
  } catch {
    return /\.m3u8($|\?)/i.test(String(url));
  }
}

class DownloadManager extends EventEmitter {
  constructor({ config, locator, client = null, logger, statePath }) {
    super();
    this.config = config;
    this.locator = locator;
    this.clientOverride = client;
    this.logger = logger;
    this.statePath = statePath;
    this.jobs = new Map();
    this.timer = null;
    this.saveTimer = null;
    this.stopping = false;
  }

  async init() {
    const saved = readJson(this.statePath, { version: 1, jobs: [] });
    const jobs = Array.isArray(saved.jobs) ? saved.jobs : [];
    for (const raw of jobs) {
      if (!raw || !raw.id) continue;
      const job = { ...raw };
      if (!job.createdAt) job.createdAt = Date.now();
      if (job.status === 'downloading' || job.status === 'resolving') job.status = 'queued';
      job.partPath = `${job.savePath}.part`;
      await this._reconcileJob(job);
      this.jobs.set(job.id, job);
    }
    this.timer = setInterval(() => this._tick(), 500);
    if (this.timer.unref) this.timer.unref();
    this.saveNow();
    this._tick();
    this.logger.info(`Loaded ${this.jobs.size} job(s) from ${this.statePath}`);
    return this;
  }

  async _reconcileJob(job) {
    let finalStat = null;
    let partStat = null;
    try {
      finalStat = await fsp.stat(job.savePath);
    } catch {
      finalStat = null;
    }
    try {
      partStat = await fsp.stat(job.partPath);
    } catch {
      partStat = null;
    }
    if (finalStat && finalStat.isFile()) {
      job.downloadedBytes = finalStat.size;
      if (job.totalBytes && finalStat.size === job.totalBytes) {
        job.status = 'completed';
        job.completedAt = job.completedAt || Date.now();
        job.error = null;
      } else if (job.status === 'completed') {
        job.status = 'error';
        job.error = `Completed file size mismatch (${finalStat.size} != ${job.totalBytes})`;
      }
      return;
    }
    if (partStat && partStat.isFile()) {
      job.downloadedBytes = partStat.size;
      if (job.totalBytes && partStat.size >= job.totalBytes) {
        try {
          await fsp.rename(job.partPath, job.savePath);
          job.downloadedBytes = job.totalBytes;
          job.status = 'completed';
          job.completedAt = Date.now();
          return;
        } catch {
          // keep as queued and let the next attempt repair it
        }
      }
      if (job.status === 'completed') {
        job.status = 'queued';
        job.completedAt = null;
      }
      return;
    }
    job.downloadedBytes = 0;
    if (job.status === 'completed') {
      job.status = 'error';
      job.error = 'File was removed from disk';
    }
  }

  stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    for (const job of this.jobs.values()) {
      if (job._abort) job._abort.abort(new Error('Shutting down'));
    }
    this.saveNow();
  }

  _publicJob(job) {
    const out = {};
    for (const key of PERSISTED_FIELDS) {
      if (job[key] !== undefined) out[key] = job[key];
    }
    out.speedBps = job.speedBps || 0;
    out.etaSec = job.etaSec === undefined ? null : job.etaSec;
    out.peers = job.peers === undefined ? null : job.peers;
    out.partPath = job.partPath;
    return out;
  }

  snapshot() {
    const jobs = [...this.jobs.values()]
      .sort((a, b) => {
        const rank = (status) => (status === 'downloading' ? 0 : status === 'queued' ? 1 : status === 'paused' ? 2 : status === 'error' ? 3 : 4);
        return rank(a.status) - rank(b.status) || (a.createdAt || 0) - (b.createdAt || 0);
      })
      .map((job) => this._publicJob(job));
    const active = jobs.filter((job) => job.status === 'downloading').length;
    const speed = jobs.reduce((sum, job) => sum + (job.status === 'downloading' ? job.speedBps || 0 : 0), 0);
    return {
      jobs,
      summary: {
        total: jobs.length,
        active,
        queued: jobs.filter((job) => job.status === 'queued').length,
        paused: jobs.filter((job) => job.status === 'paused').length,
        completed: jobs.filter((job) => job.status === 'completed').length,
        failed: jobs.filter((job) => job.status === 'error').length,
        speedBps: speed,
      },
    };
  }

  _saveSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 700);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  saveNow() {
    try {
      ensureDir(path.dirname(this.statePath));
      const jobs = [...this.jobs.values()].map((job) => {
        const out = {};
        for (const key of PERSISTED_FIELDS) {
          if (job[key] !== undefined && job[key] !== null) out[key] = job[key];
        }
        return out;
      });
      writeJsonAtomic(this.statePath, { version: 1, savedAt: Date.now(), jobs });
    } catch (error) {
      this.logger.error('Failed to save state', error);
    }
  }

  _emitJob(job) {
    this.emit('job', this._publicJob(job));
  }

  _getClient() {
    if (this.clientOverride) return Promise.resolve(this.clientOverride);
    return this.locator.get().then((result) => result.client);
  }

  _invalidateClient() {
    if (this.locator) this.locator.invalidate();
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  list() {
    return this.snapshot();
  }

  async inspect({ source, magnet, infoHash, torrentFile, blobHex, timeoutMs = 90_000 } = {}) {
    let torrent = torrentFile || null;
    let blob = blobHex || null;
    let parsedMagnet = magnet || null;
    if (source && !parsedMagnet && !infoHash && !torrent && !blob) {
      if (/^magnet:/i.test(source)) parsedMagnet = source;
      else if (/^[a-f0-9]{40}$/i.test(source) || /^[a-z2-7]{32}$/i.test(source)) infoHash = source;
      else if (fs.existsSync(source) && source.toLowerCase().endsWith('.torrent')) torrent = path.resolve(source);
      else if (/^https?:\/\//i.test(source)) {
        const local = parseLocalStreamUrl(source);
        if (local) infoHash = local.infoHash;
      }
    }
    let ih = infoHash ? normalizeInfoHash(infoHash) : null;
    if (!ih && parsedMagnet) {
      const parsed = parseMagnet(parsedMagnet);
      if (parsed) ih = parsed.infoHash;
    }
    if (!ih && torrent) {
      // The Stremio server can parse the .torrent; info hash is returned by the response.
      ih = null;
    }
    if (!ih && !torrent && !blob) throw new StremioError('Provide a magnet link, info hash, or .torrent file');

    const client = await this._getClient();
    let meta;
    try {
      meta = await client.inspectTorrent({
        magnet: parsedMagnet,
        infoHash: ih,
        torrentFile: torrent,
        blobHex: blob,
        timeoutMs,
      });
    } catch (error) {
      if (!error.status) this._invalidateClient();
      throw error;
    }
    return {
      infoHash: meta.infoHash,
      name: meta.name,
      files: meta.files.map((file, idx) => ({ idx, ...file })),
      magnet: meta.magnet || parsedMagnet || null,
      torrentFile: torrent,
    };
  }

  async downloadStream(payload = {}) {
    const {
      infoHash: rawInfoHash,
      fileIdx: rawFileIdx,
      fileMustInclude,
      filename,
      url,
      title,
      addonName,
      out,
      torrentFile,
    } = payload;

    let infoHash = rawInfoHash ? normalizeInfoHash(rawInfoHash) : null;
    let magnet = null;
    let fileIdx = Number.isInteger(rawFileIdx) ? rawFileIdx : null;

    if (url) {
      if (/^magnet:/i.test(url)) {
        magnet = url;
        const parsed = parseMagnet(url);
        infoHash = parsed ? parsed.infoHash : infoHash;
      } else {
        const local = parseLocalStreamUrl(url);
        if (local) {
          infoHash = local.infoHash;
          if (fileIdx === null) fileIdx = local.fileIdx;
        }
      }
    }

    const wantTorrent = Boolean(infoHash || magnet || torrentFile);
    if (!wantTorrent) {
      if (!url) throw new StremioError('This stream has no download URL or torrent info');
      if (looksLikeHls(url)) {
        throw new StremioError(
          'This stream is an HLS playlist (.m3u8), which is not supported yet. Pick a torrent or direct video link.',
        );
      }
      return this.addHttpJob({ url, name: filename || title, out, addonName });
    }

    const meta = await this.inspect({
      infoHash,
      magnet,
      torrentFile,
      source: magnet || infoHash,
    });
    const includes = []
      .concat(fileMustInclude || [])
      .concat(filename ? [filename] : [])
      .filter(Boolean);
    const indices = selectFileIndices(meta.files, {
      fileIdx,
      fileMustInclude: includes,
      filename,
    });
    if (!indices.length) throw new StremioError('No downloadable file was found in this torrent');
    const jobs = await this.addTorrentJobs(meta, indices, {
      title: title || filename,
      addonName,
      out,
    });
    return jobs.length === 1 ? jobs[0] : { jobs };
  }

  async addTorrentJobs(meta, indices, { title, addonName, out } = {}) {
    const added = [];
    const baseDir = out ? path.resolve(out) : this.config.downloadDir;
    for (const idx of indices) {
      const file = meta.files[idx];
      if (!file) continue;
      const existing = this._findExisting(meta.infoHash, idx);
      if (existing) {
        added.push(this._publicJob(existing));
        continue;
      }
      const relative = file.path || file.name || `${meta.name || meta.infoHash}-${idx}`;
      const dest = destinationFor(baseDir, relative, file.length);
      const job = {
        id: crypto.randomUUID(),
        kind: 'torrent',
        source: meta.magnet || null,
        magnet: meta.magnet || null,
        torrentFile: meta.torrentFile || null,
        infoHash: meta.infoHash,
        fileIdx: idx,
        fileName: file.name,
        filePath: file.path,
        displayName: cleanTitle(title || file.name || meta.name || relative, file.name || 'download'),
        addonName: addonName || null,
        savePath: dest.savePath,
        totalBytes: Number(file.length) || 0,
        downloadedBytes: 0,
        status: dest.already ? 'completed' : 'queued',
        error: null,
        createdAt: Date.now(),
        startedAt: null,
        completedAt: dest.already ? Date.now() : null,
        attempts: 0,
        retryAt: 0,
        headers: null,
        peers: null,
      };
      job.partPath = `${job.savePath}.part`;
      if (!dest.already) {
        try {
          const stat = await fsp.stat(job.partPath);
          job.downloadedBytes = stat.size;
        } catch {
          job.downloadedBytes = 0;
        }
      } else {
        job.downloadedBytes = job.totalBytes;
      }
      this.jobs.set(job.id, job);
      this._emitJob(job);
      added.push(this._publicJob(job));
    }
    this.saveNow();
    this._tick();
    return added;
  }

  _findExisting(infoHash, fileIdx) {
    for (const job of this.jobs.values()) {
      if (
        job.kind === 'torrent' &&
        job.infoHash === infoHash &&
        job.fileIdx === fileIdx &&
        job.status !== 'canceled' &&
        job.status !== 'error'
      ) {
        return job;
      }
    }
    return null;
  }

  async addHttpJob({ url, name, out, headers = null, totalBytes = null, addonName = null }) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new StremioError(`Invalid download URL: ${url}`);
    }
    if (!/^https?:$/.test(parsed.protocol)) throw new StremioError('Only HTTP and HTTPS download URLs are supported');
    if (looksLikeHls(url)) {
      throw new StremioError('HLS (.m3u8) streams are not supported yet. Pick a torrent or direct video link.');
    }
    for (const job of this.jobs.values()) {
      if (job.kind === 'http' && job.source === url && job.status !== 'canceled' && job.status !== 'error') {
        return this._publicJob(job);
      }
    }
    let fileName = name ? path.basename(String(name)) : '';
    if (!fileName) fileName = fileNameFromUrl(url);
    fileName = sanitizeSegment(fileName || 'download');
    if (!path.extname(fileName)) {
      const urlName = fileNameFromUrl(url);
      const ext = path.extname(urlName);
      if (ext) fileName += ext;
    }
    const baseDir = out ? path.resolve(out) : this.config.downloadDir;
    const dest = destinationFor(baseDir, fileName, totalBytes || 0);
    const job = {
      id: crypto.randomUUID(),
      kind: 'http',
      source: url,
      magnet: null,
      torrentFile: null,
      infoHash: null,
      fileIdx: null,
      fileName,
      filePath: fileName,
      displayName: cleanTitle(name || fileName, fileName),
      addonName,
      savePath: dest.savePath,
      totalBytes: Number(totalBytes) || 0,
      downloadedBytes: 0,
      status: dest.already ? 'completed' : 'queued',
      error: null,
      createdAt: Date.now(),
      startedAt: null,
      completedAt: dest.already ? Date.now() : null,
      attempts: 0,
      retryAt: 0,
      headers,
      peers: null,
    };
    job.partPath = `${job.savePath}.part`;
    if (!dest.already) {
      try {
        job.downloadedBytes = (await fsp.stat(job.partPath)).size;
      } catch {
        job.downloadedBytes = 0;
      }
    } else {
      job.downloadedBytes = job.totalBytes;
    }
    this.jobs.set(job.id, job);
    this._emitJob(job);
    this.saveNow();
    this._tick();
    return this._publicJob(job);
  }

  pause(id) {
    const job = this.jobs.get(id);
    if (!job) throw new StremioError(`No job with id ${id}`);
    if (TERMINAL_STATUSES.has(job.status)) return this._publicJob(job);
    job.status = 'paused';
    job.retryAt = 0;
    if (job._abort) {
      try {
        job._abort.abort(new Error('Paused by user'));
      } catch {
        // ignore
      }
    }
    this.saveNow();
    this._emitJob(job);
    return this._publicJob(job);
  }

  resume(id) {
    const job = this.jobs.get(id);
    if (!job) throw new StremioError(`No job with id ${id}`);
    if (job.status === 'completed' || job.status === 'canceled' || job.status === 'downloading') return this._publicJob(job);
    job.status = 'queued';
    job.error = null;
    job.attempts = 0;
    job.retryAt = 0;
    this.saveNow();
    this._emitJob(job);
    this._tick();
    return this._publicJob(job);
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) throw new StremioError(`No job with id ${id}`);
    if (job.status === 'completed') return this._publicJob(job);
    job.status = 'canceled';
    job.retryAt = 0;
    job._deletePartOnStop = true;
    if (job._abort) {
      try {
        job._abort.abort(new Error('Canceled by user'));
      } catch {
        // ignore
      }
    }
    this._removePart(job).catch(() => {});
    this.saveNow();
    this._emitJob(job);
    return this._publicJob(job);
  }

  async _removePart(job) {
    try {
      await fsp.rm(job.partPath, { force: true });
    } catch {
      // ignore
    }
  }

  retry(id) {
    const job = this.jobs.get(id);
    if (!job) throw new StremioError(`No job with id ${id}`);
    if (job.status === 'downloading') return this._publicJob(job);
    job.status = 'queued';
    job.error = null;
    job.attempts = 0;
    job.retryAt = 0;
    this.saveNow();
    this._emitJob(job);
    this._tick();
    return this._publicJob(job);
  }

  async remove(id, { deleteFile = false } = {}) {
    const job = this.jobs.get(id);
    if (!job) throw new StremioError(`No job with id ${id}`);
    job._removed = true;
    if (job._abort) {
      try {
        job._abort.abort(new Error('Removed'));
      } catch {
        // ignore
      }
    }
    this.jobs.delete(id);
    await this._removePart(job);
    if (deleteFile && job.savePath) {
      try {
        await fsp.rm(job.savePath, { force: true });
      } catch {
        // ignore
      }
    }
    this.saveNow();
    this.emit('removed', id);
    return { ok: true };
  }

  clearCompleted() {
    let removed = 0;
    for (const [id, job] of [...this.jobs.entries()]) {
      if (job.status === 'completed' || job.status === 'canceled' || job.status === 'error') {
        this.jobs.delete(id);
        removed += 1;
      }
    }
    this.saveNow();
    this.emit('cleared', removed);
    return { removed };
  }

  _tick() {
    if (this.stopping) return;
    const now = Date.now();
    let changed = false;
    for (const job of this.jobs.values()) {
      if (job.status === 'downloading') {
        const elapsed = (now - (job._lastTick || now)) / 1000;
        const delta = job.downloadedBytes - (job._lastBytes || job.downloadedBytes);
        if (elapsed >= 0.25) {
          const instant = Math.max(0, delta / elapsed);
          job.speedBps = job.speedBps ? job.speedBps * 0.65 + instant * 0.35 : instant;
          job._lastBytes = job.downloadedBytes;
          job._lastTick = now;
          job.etaSec =
            job.totalBytes && job.speedBps > 1024
              ? Math.max(0, Math.round((job.totalBytes - job.downloadedBytes) / job.speedBps))
              : null;
        }
      } else if (job.speedBps || job.etaSec) {
        job.speedBps = 0;
        job.etaSec = null;
        changed = true;
      }
    }

    const active = [...this.jobs.values()].filter((job) => ACTIVE_STATUSES.has(job.status)).length;
    if (active < this.config.concurrency) {
      const queued = [...this.jobs.values()]
        .filter((job) => job.status === 'queued' && (!job.retryAt || job.retryAt <= now))
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const job of queued) {
        if ([...this.jobs.values()].filter((entry) => ACTIVE_STATUSES.has(entry.status)).length >= this.config.concurrency) break;
        this._start(job);
      }
    }
    if (changed) this._saveSoon();
  }

  _start(job) {
    if (job.status !== 'queued') return;
    if (job._abort) {
      job.retryAt = Date.now() + 200;
      return;
    }
    job.status = 'downloading';
    job.error = null;
    job.startedAt = job.startedAt || Date.now();
    job.retryAt = 0;
    job._lastBytes = job.downloadedBytes;
    job._lastTick = Date.now();
    job.speedBps = 0;
    const runId = (job._runId || 0) + 1;
    job._runId = runId;
    const controller = new AbortController();
    job._abort = controller;
    this._emitJob(job);
    this._saveSoon();
    this._attempt(job, controller.signal)
      .then(() => {
        if (job._removed || job._runId !== runId || job.status !== 'downloading') return;
        job.status = 'completed';
        job.completedAt = Date.now();
        job.error = null;
        job.speedBps = 0;
        job.etaSec = null;
        job._abort = null;
        this.saveNow();
        this._emitJob(job);
        this.logger.info(`Completed ${job.displayName} -> ${job.savePath}`);
      })
      .catch(async (error) => {
        if (job._removed || job._runId !== runId) return;
        job._abort = null;
        if (job.status === 'paused' || job.status === 'canceled' || this.stopping) {
          if (job._deletePartOnStop) await this._removePart(job);
          this._saveSoon();
          this._emitJob(job);
          return;
        }
        if (error instanceof StremioError && !error.status) this._invalidateClient();
        job.attempts = (job.attempts || 0) + 1;
        job.error = error.message;
        if (job.attempts <= this.config.maxRetries) {
          const delay = Math.min(30_000, 1500 * 2 ** (job.attempts - 1));
          job.status = 'queued';
          job.retryAt = Date.now() + delay;
          this.logger.warn(`Retrying ${job.displayName} in ${delay} ms (${job.attempts}/${this.config.maxRetries}): ${error.message}`);
        } else {
          job.status = 'error';
          this.logger.error(`Failed ${job.displayName}: ${error.message}`);
        }
        this.saveNow();
        this._emitJob(job);
      });
  }

  async _attempt(job, signal) {
    let url;
    if (job.kind === 'torrent') {
      const client = await this._getClient();
      const stats = await client.ensureTorrent(job, { timeoutMs: 90_000 });
      const file = stats && stats.files && stats.files[job.fileIdx];
      if (!file) {
        throw new StremioError(`Torrent no longer contains file index ${job.fileIdx}`);
      }
      if (!job.totalBytes) job.totalBytes = Number(file.length) || 0;
      job.peers = stats.peers == null ? job.peers : stats.peers;
      url = client.streamUrl(job.infoHash, job.fileIdx);
    } else {
      url = job.source;
    }
    await this._downloadToPart(job, url, signal);
  }

  async _downloadToPart(job, url, signal) {
    const partPath = job.partPath;
    if (!partPath) throw new Error('Job has no part path');
    if (job.savePath && fs.existsSync(job.savePath)) {
      const finalStat = await fsp.stat(job.savePath);
      if (!job.totalBytes || finalStat.size === job.totalBytes) {
        job.downloadedBytes = finalStat.size;
        if (!job.totalBytes) job.totalBytes = finalStat.size;
        job.status = 'completed';
        return;
      }
    }

    let partStat = null;
    try {
      partStat = await fsp.stat(partPath);
    } catch {
      partStat = null;
    }
    let offset = partStat && partStat.isFile() ? partStat.size : 0;
    if (job.totalBytes && offset > job.totalBytes) {
      await fsp.rm(partPath, { force: true });
      offset = 0;
    }
    if (job.totalBytes && offset === job.totalBytes) {
      ensureDir(path.dirname(job.savePath));
      await fsp.rename(partPath, job.savePath);
      job.downloadedBytes = offset;
      return;
    }

    const headers = { ...(job.headers || {}) };
    if (offset > 0) headers.Range = `bytes=${offset}-`;
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason || new Error('Aborted'));
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const inactivityMs = Math.max(15, this.config.requestInactivityTimeoutSec) * 1000;
    let watchdog = setTimeout(() => controller.abort(new Error(`No data received for ${Math.round(inactivityMs / 1000)}s`)), inactivityMs);
    if (watchdog.unref) watchdog.unref();
    const touch = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(
        () => controller.abort(new Error(`No data received for ${Math.round(inactivityMs / 1000)}s`)),
        inactivityMs,
      );
      if (watchdog.unref) watchdog.unref();
    };

    let response;
    try {
      response = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
    } catch (error) {
      clearTimeout(watchdog);
      throw error;
    }

    if (response.status === 416 && job.totalBytes && offset >= job.totalBytes) {
      clearTimeout(watchdog);
      await fsp.rename(partPath, job.savePath);
      job.downloadedBytes = job.totalBytes;
      return;
    }
    if (!response.ok) {
      clearTimeout(watchdog);
      const body = await response.text().catch(() => '');
      throw new Error(`Download request failed with HTTP ${response.status}${body ? `: ${body.slice(0, 160)}` : ''}`);
    }

    if (offset > 0 && response.status === 200) {
      // Server ignored the Range request; start over rather than corrupt the file.
      offset = 0;
      await fsp.rm(partPath, { force: true });
    }

    const contentRange = parseContentRange(response.headers.get('content-range'));
    const contentLength = Number(response.headers.get('content-length'));
    if (contentRange && contentRange.total) job.totalBytes = contentRange.total;
    else if (response.status === 200 && Number.isFinite(contentLength) && contentLength > 0) job.totalBytes = contentLength;
    else if (response.status === 206 && Number.isFinite(contentLength) && contentLength >= 0) {
      job.totalBytes = offset + contentLength;
    }
    ensureDir(path.dirname(partPath));
    const writeStream = fs.createWriteStream(partPath, { flags: offset > 0 ? 'a' : 'w', mode: 0o644 });
    job.downloadedBytes = offset;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        job.downloadedBytes += chunk.length;
        touch();
        callback(null, chunk);
      },
    });

    try {
      await pipeline(Readable.fromWeb(response.body), meter, writeStream);
    } finally {
      clearTimeout(watchdog);
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    const finalSize = (await fsp.stat(partPath)).size;
    job.downloadedBytes = finalSize;
    if (job.totalBytes && finalSize < job.totalBytes) {
      throw new Error(`Download ended early (${finalSize} of ${job.totalBytes} bytes)`);
    }
    if (!job.totalBytes) job.totalBytes = finalSize;
    if (job.totalBytes && finalSize > job.totalBytes) {
      throw new Error(`Downloaded more data than expected (${finalSize} > ${job.totalBytes})`);
    }
    ensureDir(path.dirname(job.savePath));
    await fsp.rename(partPath, job.savePath);
  }
}

module.exports = {
  DownloadManager,
  uniquePath,
  destinationFor,
  fileNameFromUrl,
  looksLikeHls,
};
