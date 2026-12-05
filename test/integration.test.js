'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { DownloadManager } = require('../src/download-manager');
const { StremioClient } = require('../src/stremio-client');
const { createServer } = require('../src/server');

const INFO_HASH = 'a'.repeat(40);
const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
};

function json(res, value, status = 200) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startMockStremio({ data, chunkSize = 32 * 1024, delayMs = 0 }) {
  const requests = [];
  const stats = {
    infoHash: INFO_HASH,
    name: 'Mock Torrent',
    peers: 3,
    files: [{ path: 'Mock Torrent/test.bin', name: 'test.bin', length: data.length, offset: 0 }],
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, range: req.headers.range || null });
    if (url.pathname === '/settings') {
      json(res, { values: { serverVersion: 'test-1.0', cacheRoot: '/tmp' } });
      return;
    }
    if (url.pathname === `/${INFO_HASH}/create`) {
      req.resume();
      req.on('end', () => json(res, stats));
      return;
    }
    if (url.pathname === `/${INFO_HASH}/0/stats.json` || url.pathname === `/${INFO_HASH}/stats.json`) {
      json(res, stats);
      return;
    }
    if (url.pathname === `/${INFO_HASH}/remove`) {
      json(res, {});
      return;
    }
    if (url.pathname === `/${INFO_HASH}/0` || url.pathname === '/http/test.bin') {
      streamFile(req, res, data, { chunkSize, delayMs });
      return;
    }
    json(res, { error: 'not found' }, 404);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        requests,
        stats,
        port: server.address().port,
        url: `http://127.0.0.1:${server.address().port}`,
      });
    });
  });
}

function streamFile(req, res, data, { chunkSize, delayMs }) {
  let start = 0;
  let end = data.length - 1;
  let status = 200;
  const range = req.headers.range;
  if (range) {
    const match = /bytes=(\d+)-(\d*)/.exec(range);
    if (match) {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), data.length - 1) : data.length - 1;
      status = 206;
    }
  }
  if (start >= data.length) {
    res.writeHead(416, { 'content-range': `bytes */${data.length}` });
    res.end();
    return;
  }
  const headers = {
    'content-type': 'application/octet-stream',
    'accept-ranges': 'bytes',
    'content-length': end - start + 1,
  };
  if (status === 206) headers['content-range'] = `bytes ${start}-${end}/${data.length}`;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  let position = start;
  let closed = false;
  res.on('close', () => {
    closed = true;
  });
  const pump = () => {
    if (closed || res.destroyed) return;
    if (position > end) {
      res.end();
      return;
    }
    const next = Math.min(end + 1, position + chunkSize);
    res.write(data.subarray(position, next));
    position = next;
    if (delayMs > 0) setTimeout(pump, delayMs);
    else pump();
  };
  pump();
}

async function makeManager({ downloadDir, concurrency = 1, maxRetries = 0 } = {}) {
  const config = {
    downloadDir,
    concurrency,
    maxRetries,
    requestInactivityTimeoutSec: 5,
    host: '127.0.0.1',
    port: 8790,
    serverUrl: null,
    debugPort: 9222,
  };
  const manager = new DownloadManager({
    config,
    locator: null,
    client: null,
    logger: silentLogger,
    statePath: path.join(downloadDir, '.state.json'),
  });
  return { manager, config };
}

async function waitFor(manager, id, predicate, timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = manager.get(id);
    if (job && predicate(job)) return job;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for job ${id}; current state: ${JSON.stringify(manager.get(id))}`);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

test('torrent stream downloads through the Stremio streaming server', async (t) => {
  const data = crypto.randomBytes(256 * 1024);
  const mock = await startMockStremio({ data });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sdm-test-'));
  t.after(async () => {
    mock.server.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const { manager } = await makeManager({ downloadDir: dir });
  manager.clientOverride = new StremioClient(mock.url);
  await manager.init();

  const result = await manager.downloadStream({ infoHash: INFO_HASH, fileIdx: 0, title: 'Mock Stream' });
  const id = result.id || (result.jobs && result.jobs[0] && result.jobs[0].id);
  const job = await waitFor(manager, id, (entry) => entry.status === 'completed');
  const saved = fs.readFileSync(job.savePath);
  assert.equal(saved.length, data.length);
  assert.equal(sha256(saved), sha256(data));
  assert.ok(job.savePath.endsWith(path.join('Mock Torrent', 'test.bin')));
  assert.ok(mock.requests.some((entry) => entry.path === `/${INFO_HASH}/0`));
  manager.stop();
});

test('pause keeps the partial file and resume continues with a Range request', async (t) => {
  const data = crypto.randomBytes(2 * 1024 * 1024);
  const mock = await startMockStremio({ data, chunkSize: 32 * 1024, delayMs: 10 });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sdm-test-'));
  t.after(async () => {
    mock.server.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const { manager } = await makeManager({ downloadDir: dir });
  manager.clientOverride = new StremioClient(mock.url);
  await manager.init();

  const result = await manager.downloadStream({ infoHash: INFO_HASH, fileIdx: 0 });
  const id = result.id || result.jobs[0].id;
  const partial = await waitFor(manager, id, (entry) => entry.downloadedBytes > 0);
  manager.pause(id);
  const paused = await waitFor(manager, id, (entry) => entry.status === 'paused');
  await sleep(250);
  const partSize = fs.statSync(paused.partPath).size;
  assert.ok(partSize > 0, 'partial file should be kept');
  assert.ok(partSize < data.length, 'pause should happen before completion');

  manager.resume(id);
  const completed = await waitFor(manager, id, (entry) => entry.status === 'completed', 20_000);
  assert.equal(fs.statSync(completed.savePath).size, data.length);
  assert.equal(sha256(fs.readFileSync(completed.savePath)), sha256(data));
  const ranged = mock.requests.filter((entry) => entry.path === `/${INFO_HASH}/0` && entry.range);
  assert.ok(ranged.length > 0, 'resume should use an HTTP Range request');
  assert.ok(ranged.some((entry) => Number(/bytes=(\d+)/.exec(entry.range)[1]) > 0));
  manager.stop();
});

test('direct HTTP downloads work and are written to the download directory', async (t) => {
  const data = crypto.randomBytes(96 * 1024);
  const mock = await startMockStremio({ data });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sdm-test-'));
  t.after(async () => {
    mock.server.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const { manager } = await makeManager({ downloadDir: dir });
  await manager.init();
  const job = await manager.addHttpJob({
    url: `${mock.url}/http/test.bin`,
    name: 'direct.bin',
  });
  await waitFor(manager, job.id, (entry) => entry.status === 'completed');
  const savedPath = path.join(dir, 'direct.bin');
  assert.equal(fs.statSync(savedPath).size, data.length);
  assert.equal(sha256(fs.readFileSync(savedPath)), sha256(data));
  manager.stop();
});

test('HTTP API adds a stream, reports state and completes the download', async (t) => {
  const data = crypto.randomBytes(128 * 1024);
  const mock = await startMockStremio({ data });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sdm-test-'));
  t.after(async () => {
    mock.server.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const { manager, config } = await makeManager({ downloadDir: dir });
  manager.clientOverride = new StremioClient(mock.url);
  await manager.init();
  const { server } = createServer({
    manager,
    locator: { snapshot: () => null, list: async () => [] },
    config,
    logger: silentLogger,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    manager.stop();
  });

  const response = await fetch(`${base}/api/streams/download`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ infoHash: INFO_HASH, fileIdx: 0, title: 'API Stream' }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  const id = payload.job.id;
  await waitFor(manager, id, (entry) => entry.status === 'completed');

  const stateResponse = await fetch(`${base}/api/state`);
  const state = await stateResponse.json();
  assert.equal(state.ok, true);
  assert.ok(state.jobs.some((job) => job.id === id && job.status === 'completed'));
  assert.ok(fs.existsSync(path.join(dir, 'Mock Torrent', 'test.bin')));
});
