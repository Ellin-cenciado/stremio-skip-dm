'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');

const { paths, daemonUrl, saveConfig, loadConfig } = require('./config');
const { StremioError } = require('./stremio-client');
const { selectFileIndices } = require('./util');

const VERSION = require('../package.json').version;
const BODY_LIMIT = 12 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' });
  res.end(text);
}

function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error(`Request body too large (limit ${limit} bytes)`);
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(null);
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(text));
      } catch (error) {
        const parseError = new Error(`Invalid JSON body: ${error.message}`);
        parseError.status = 400;
        reject(parseError);
      }
    });
    req.on('error', reject);
  });
}

function parseCookies() {
  return {};
}

function allowedOrigin(origin, config) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      return Number(parsed.port) === config.port;
    }
    return /(^|\.)strem\.io$/i.test(parsed.hostname) || /(^|\.)stremio\.com$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

async function serveStatic(res, filePath) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    sendText(res, 404, 'Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME_TYPES[ext] || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': 'no-cache',
  });
  fs.createReadStream(filePath).pipe(res);
}

function createServer({ manager, locator, config, logger }) {
  const startedAt = Date.now();
  const uploads = new Map();
  const injections = new Set();
  let disposed = false;

  const cleanupUploads = setInterval(() => {
    const now = Date.now();
    for (const [token, entry] of [...uploads.entries()]) {
      if (entry.expiresAt < now) {
        uploads.delete(token);
        fsp.rm(entry.path, { force: true }).catch(() => {});
      }
    }
  }, 10 * 60 * 1000);
  if (cleanupUploads.unref) cleanupUploads.unref();

  async function saveTorrentUpload(base64, originalName = 'upload.torrent') {
    if (typeof base64 !== 'string' || !base64.trim()) throw new StremioError('torrentBase64 is empty');
    const cleaned = base64.replace(/^data:application\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
    let buffer;
    try {
      buffer = Buffer.from(cleaned, 'base64');
    } catch {
      throw new StremioError('torrentBase64 is not valid base64');
    }
    if (!buffer.length) throw new StremioError('torrentBase64 decoded to an empty file');
    if (buffer.length > 8 * 1024 * 1024) throw new StremioError('Torrent file is too large');
    fs.mkdirSync(paths.torrentDir, { recursive: true });
    const safeName = String(originalName || 'upload.torrent').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const temp = path.join(paths.torrentDir, `upload-${crypto.randomUUID()}-${safeName}`);
    await fsp.writeFile(temp, buffer, { mode: 0o600 });
    return temp;
  }

  function rememberUpload(filePath) {
    const token = crypto.randomUUID();
    uploads.set(token, { path: filePath, expiresAt: Date.now() + 60 * 60 * 1000 });
    return token;
  }

  async function inspectPayload(payload) {
    let torrentFile = null;
    if (payload.uploadId && uploads.has(payload.uploadId)) {
      torrentFile = uploads.get(payload.uploadId).path;
    } else if (payload.torrentBase64) {
      torrentFile = await saveTorrentUpload(payload.torrentBase64, payload.torrentName);
    } else if (payload.source && typeof payload.source === 'string' && payload.source.toLowerCase().endsWith('.torrent')) {
      // Local paths are intentionally only accepted by the CLI, never over HTTP.
      throw new StremioError('Upload a .torrent file instead of passing a filesystem path');
    }
    const meta = await manager.inspect({
      source: payload.source,
      infoHash: payload.infoHash,
      magnet: payload.magnet,
      torrentFile,
      blobHex: payload.blobHex,
    });
    let uploadId = null;
    if (torrentFile) {
      const finalPath = path.join(paths.torrentDir, `${meta.infoHash}.torrent`);
      try {
        if (torrentFile !== finalPath) {
          await fsp.rename(torrentFile, finalPath);
        }
        meta.torrentFile = finalPath;
        uploadId = rememberUpload(finalPath);
      } catch {
        meta.torrentFile = torrentFile;
        uploadId = rememberUpload(torrentFile);
      }
    }
    return { meta, uploadId };
  }

  const server = http.createServer(async (req, res) => {
    const hostHeader = String(req.headers.host || '');
    if (hostHeader && !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(hostHeader)) {
      sendJson(res, 403, { ok: false, error: 'Invalid Host header' });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const origin = req.headers.origin || '';
    const originAllowed = !origin || allowedOrigin(origin, config);
    if (origin && originAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (originAllowed) {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range');
    }
    if (req.method === 'OPTIONS') {
      if (!originAllowed) {
        sendJson(res, 403, { ok: false, error: 'Origin not allowed' });
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url, daemonUrl(config));
    } catch {
      sendText(res, 400, 'Bad request');
      return;
    }
    const pathname = url.pathname;

    // Static dashboard
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      await serveStatic(res, path.join(paths.publicDir, 'index.html'));
      return;
    }
    if (req.method === 'GET' && /^\/(app\.js|styles\.css|favicon\.svg)$/.test(pathname)) {
      await serveStatic(res, path.join(paths.publicDir, pathname.slice(1)));
      return;
    }

    if (!pathname.startsWith('/api/')) {
      sendText(res, 404, 'Not found');
      return;
    }

    const mutating = req.method !== 'GET' && req.method !== 'HEAD';
    if (mutating && origin && !allowedOrigin(origin, config)) {
      sendJson(res, 403, { ok: false, error: 'Origin not allowed' });
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const snapshot = manager.snapshot();
        sendJson(res, 200, {
          ok: true,
          version: VERSION,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          summary: snapshot.summary,
          server: locator.snapshot() ? locator.snapshot().info : null,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        if (!locator.snapshot() && typeof locator.get === 'function') {
          try {
            await locator.get();
          } catch {
            // reported below as a null server
          }
        }
        const snapshot = manager.snapshot();
        let bridge = null;
        try {
          const launcher = require('./launcher');
          bridge = await launcher.getBridgeStatus(config);
        } catch {
          bridge = null;
        }
        sendJson(res, 200, {
          ok: true,
          version: VERSION,
          config: {
            port: config.port,
            host: config.host,
            downloadDir: config.downloadDir,
            concurrency: config.concurrency,
            serverUrl: config.serverUrl,
            debugPort: config.debugPort,
            maxRetries: config.maxRetries,
          },
          server: locator.snapshot() ? locator.snapshot().info : null,
          servers: locator.snapshot() ? locator.snapshot().all : [],
          bridge,
          ...snapshot,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/servers') {
        const servers = await locator.list({ force: true });
        sendJson(res, 200, {
          ok: true,
          servers: servers.map(({ settings, ...entry }) => entry),
          selected: locator.snapshot() ? locator.snapshot().info : null,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/locator/refresh') {
        locator.invalidate();
        let server = null;
        let error = null;
        try {
          const result = await locator.get({ force: true });
          server = result.info;
        } catch (refreshError) {
          error = refreshError.message;
        }
        sendJson(res, 200, { ok: !error, server, error });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bridge') {
        const launcher = require('./launcher');
        sendJson(res, 200, { ok: true, ...(await launcher.getBridgeStatus(config)) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object') throw Object.assign(new Error('Missing settings body'), { status: 400 });
        const next = loadConfig();
        if (body.downloadDir != null) {
          const dir = path.resolve(String(body.downloadDir).replace(/^~(?=$|\/)/, require('node:os').homedir()));
          fs.mkdirSync(dir, { recursive: true });
          next.downloadDir = dir;
        }
        if (body.concurrency != null) next.concurrency = Math.max(1, Math.min(10, Number(body.concurrency) || 1));
        if (body.serverUrl != null) next.serverUrl = body.serverUrl ? String(body.serverUrl).replace(/\/+$/, '') : null;
        if (body.maxRetries != null) next.maxRetries = Math.max(0, Math.min(10, Number(body.maxRetries) || 0));
        saveConfig(next);
        Object.assign(config, next);
        locator.config = next;
        locator.explicit = Boolean(next.serverUrl);
        locator.invalidate();
        sendJson(res, 200, {
          ok: true,
          config: {
            downloadDir: next.downloadDir,
            concurrency: next.concurrency,
            serverUrl: next.serverUrl,
            maxRetries: next.maxRetries,
          },
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/inspect') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object') throw Object.assign(new Error('Missing request body'), { status: 400 });
        const { meta, uploadId } = await inspectPayload(body);
        sendJson(res, 200, {
          ok: true,
          infoHash: meta.infoHash,
          name: meta.name,
          files: meta.files,
          uploadId,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/streams/download') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object') throw Object.assign(new Error('Missing stream description'), { status: 400 });
        const result = await manager.downloadStream(body);
        sendJson(res, 200, { ok: true, job: result.job || result, result });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/jobs') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object') throw Object.assign(new Error('Missing job description'), { status: 400 });
        if (body.url && !body.infoHash && !body.source) {
          const job = await manager.addHttpJob({
            url: body.url,
            name: body.name || body.filename,
            out: body.out,
            headers: body.headers || null,
            totalBytes: body.totalBytes || null,
            addonName: body.addonName || null,
          });
          sendJson(res, 200, { ok: true, job });
          return;
        }
        const { meta } = await inspectPayload(body);
        const indices = Array.isArray(body.fileIdxs) && body.fileIdxs.length
          ? body.fileIdxs.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < meta.files.length)
          : selectFileIndices(meta.files, {
              fileIdx: Number.isInteger(body.fileIdx) ? body.fileIdx : null,
              fileMustInclude: body.fileMustInclude,
              filename: body.filename || body.name,
              all: Boolean(body.all),
            });
        if (!indices.length) throw Object.assign(new Error('No files selected'), { status: 400 });
        const jobs = await manager.addTorrentJobs(meta, indices, {
          title: body.title || body.name,
          addonName: body.addonName,
          out: body.out,
        });
        sendJson(res, 200, jobs.length === 1 ? { ok: true, job: jobs[0] } : { ok: true, jobs });
        return;
      }

      const jobAction = /^\/api\/jobs\/([^/]+)\/(pause|resume|cancel|retry|reveal)$/.exec(pathname);
      if (req.method === 'POST' && jobAction) {
        const id = decodeURIComponent(jobAction[1]);
        const action = jobAction[2];
        if (action === 'pause') return sendJson(res, 200, { ok: true, job: manager.pause(id) });
        if (action === 'resume') return sendJson(res, 200, { ok: true, job: manager.resume(id) });
        if (action === 'cancel') return sendJson(res, 200, { ok: true, job: manager.cancel(id) });
        if (action === 'retry') return sendJson(res, 200, { ok: true, job: manager.retry(id) });
        if (action === 'reveal') {
          const job = manager.get(id);
          if (!job) throw new StremioError(`No job with id ${id}`);
          const { spawn } = require('node:child_process');
          const target = fs.existsSync(job.savePath) ? path.dirname(job.savePath) : config.downloadDir;
          spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
          return sendJson(res, 200, { ok: true, path: target });
        }
      }

      if (req.method === 'DELETE' && /^\/api\/jobs\/[^/]+$/.test(pathname)) {
        const id = decodeURIComponent(pathname.split('/').pop());
        const deleteFile = url.searchParams.get('deleteFile') === '1' || url.searchParams.get('deleteFile') === 'true';
        const result = await manager.remove(id, { deleteFile });
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/jobs/clear') {
        const result = manager.clearCompleted();
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ version: VERSION })}\n\n`);
        const send = () => {
          if (res.writableEnded) return;
          try {
            res.write(`event: state\ndata: ${JSON.stringify(manager.snapshot())}\n\n`);
          } catch {
            // ignore
          }
        };
        send();
        const interval = setInterval(send, 1000);
        if (interval.unref) interval.unref();
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n');
        }, 15_000);
        if (heartbeat.unref) heartbeat.unref();
        const cleanup = () => {
          clearInterval(interval);
          clearInterval(heartbeat);
          injections.delete(res);
        };
        injections.add(res);
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${req.method} ${pathname}` });
    } catch (error) {
      const status = error.status || (error instanceof StremioError ? 502 : 500);
      logger.warn(`${req.method} ${pathname} failed: ${error.message}`);
      sendJson(res, status, { ok: false, error: error.message });
    }
  });

  server.on('close', () => {
    disposed = true;
    clearInterval(cleanupUploads);
    for (const res of injections) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  });

  return { server, uploads, disposed: () => disposed };
}

module.exports = { createServer, sendJson, sendText, readBody };
