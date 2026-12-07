'use strict';

const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { fetchSegments } = require('./skip-db');
const { openExternal } = require('./util');

const BINDING_NAME = '__stremioDmBridge';
const DEFAULT_DAEMON = 'http://127.0.0.1:8790';

async function messageToText(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  if (data && typeof data.text === 'function') {
    try {
      return await data.text();
    } catch {
      return String(data);
    }
  }
  return String(data);
}

class CdpConnection extends EventEmitter {
  constructor(wsUrl, logger) {
    super();
    this.wsUrl = wsUrl;
    this.logger = logger;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
  }

  async connect() {
    if (typeof WebSocket !== 'function') {
      throw new Error('This Node.js build does not provide the WebSocket global (Node >= 22 is required).');
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('Timed out connecting to the DevTools socket')), 10_000);
      const onOpen = () => {
        clearTimeout(timer);
        cleanup();
        resolve();
      };
      const onError = (event) => {
        clearTimeout(timer);
        cleanup();
        reject(new Error(`DevTools socket error: ${event && event.message ? event.message : 'connection failed'}`));
      };
      const cleanup = () => {
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
      };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
    });

    this.ws.addEventListener('message', (event) => {
      messageToText(event.data)
        .then((text) => this._onMessage(text))
        .catch((error) => this.logger.debug('Could not read CDP message', error.message));
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error('DevTools socket closed'));
      }
      this.pending.clear();
      this.emit('close');
    });
    this.ws.addEventListener('error', (event) => {
      this.logger.debug('DevTools socket error', event && event.message ? event.message : '');
    });
    return this;
  }

  _onMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (message.id != null) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message || 'CDP command failed'));
      else entry.resolve(message.result);
      return;
    }
    if (message.method) this.emit(message.method, message.params || {});
  }

  send(method, params = {}, timeoutMs = 15_000) {
    if (!this.ws || this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`DevTools socket is not open (${method})`));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  close() {
    this.closed = true;
    try {
      if (this.ws) this.ws.close();
    } catch {
      // ignore
    }
  }
}

class Injector {
  constructor({ port, daemonUrl = DEFAULT_DAEMON, userscript, logger, pollMs = 1500 }) {
    this.port = Number(port);
    this.daemonUrl = daemonUrl.replace(/\/+$/, '');
    this.userscript = userscript;
    this.logger = logger;
    this.pollMs = pollMs;
    this.connections = new Map();
    this.timer = null;
    this.stopped = false;
    this.polling = false;
    this.lastUnavailableLog = 0;
    this.stats = { attached: 0, downloads: 0, segments: 0, errors: 0 };
  }

  start() {
    this.logger.info(`Injector watching Stremio debugging endpoint on 127.0.0.1:${this.port}`);
    this.poll();
    // Keep this timer referenced: the injector is a background daemon and must
    // survive while Stremio is still starting (its page target may not exist yet).
    this.timer = setInterval(() => this.poll(), this.pollMs);
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const connection of this.connections.values()) {
      try {
        connection.close();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
  }

  async debugEndpointAvailable() {
    try {
      const response = await fetch(`http://127.0.0.1:${this.port}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async fetchTargets() {
    const response = await fetch(`http://127.0.0.1:${this.port}/json`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) throw new Error(`DevTools endpoint HTTP ${response.status}`);
    const targets = await response.json();
    if (!Array.isArray(targets)) return [];
    return targets.filter((target) => target && target.type === 'page' && target.webSocketDebuggerUrl);
  }

  async poll() {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      let targets = [];
      try {
        targets = await this.fetchTargets();
      } catch (error) {
        const now = Date.now();
        if (now - this.lastUnavailableLog > 30_000) {
          this.lastUnavailableLog = now;
          this.logger.debug(`Waiting for Stremio DevTools endpoint: ${error.message}`);
        }
      }
      const liveIds = new Set(targets.map((target) => target.id));
      for (const [id, connection] of [...this.connections.entries()]) {
        if (!liveIds.has(id) || connection.closed) {
          try {
            connection.close();
          } catch {
            // ignore
          }
          this.connections.delete(id);
        }
      }
      for (const target of targets) {
        if (this.connections.has(target.id)) continue;
        if (/^(devtools|chrome|about):/i.test(target.url || '')) continue;
        this.attach(target).catch((error) => {
          this.stats.errors += 1;
          this.logger.debug(`Could not attach to ${target.url || target.id}: ${error.message}`);
        });
      }
    } finally {
      this.polling = false;
    }
  }

  async attach(target) {
    const connection = new CdpConnection(target.webSocketDebuggerUrl, this.logger);
    await connection.connect();
    this.connections.set(target.id, connection);
    this.stats.attached += 1;
    this.logger.info(`Attached to ${target.title || 'Stremio page'} (${target.id.slice(0, 8)})`);

    connection.on('Runtime.bindingCalled', (params) => {
      if (params.name !== BINDING_NAME) return;
      this.handleBridgeMessage(params.payload, connection).catch((error) => {
        this.stats.errors += 1;
        this.logger.warn('Bridge message failed', error.message);
      });
    });
    connection.on('Page.loadEventFired', () => {
      this.reinject(connection).catch((error) => this.logger.debug('Re-inject after load failed', error.message));
    });
    connection.on('Page.frameNavigated', () => {
      this.reinject(connection).catch((error) => this.logger.debug('Re-inject after navigation failed', error.message));
    });
    connection.on('close', () => {
      this.connections.delete(target.id);
      this.logger.info(`Detached from ${target.id.slice(0, 8)}`);
    });

    await connection.send('Runtime.enable');
    await connection.send('Page.enable');
    await connection.send('Runtime.addBinding', { name: BINDING_NAME });
    try {
      await connection.send('Page.addScriptToEvaluateOnNewDocument', { source: this.userscript });
    } catch (error) {
      this.logger.debug('Page.addScriptToEvaluateOnNewDocument unsupported; relying on load re-injection');
    }
    await this.reinject(connection);
    return connection;
  }

  async reinject(connection) {
    if (connection.closed) return;
    try {
      await connection.send('Runtime.addBinding', { name: BINDING_NAME });
    } catch {
      // binding may already exist
    }
    await connection.send('Runtime.evaluate', {
      expression: this.userscript,
      awaitPromise: false,
      returnByValue: false,
    });
  }

  async handleBridgeMessage(rawPayload, connection) {
    let message;
    try {
      message = JSON.parse(rawPayload);
    } catch {
      this.logger.warn('Ignoring malformed bridge payload');
      return;
    }
    const id = message && message.id;
    let result;
    try {
      if (!message || !message.type) throw new Error('Bridge message has no type');
      if (message.type === 'download') {
        result = await this.download(message.stream);
        if (result && result.ok) this.stats.downloads += 1;
      } else if (message.type === 'open') {
        openExternal(this.daemonUrl);
        result = { ok: true };
      } else if (message.type === 'segments') {
        result = await this.segments(message);
        if (result && result.ok) this.stats.segments += 1;
      } else if (message.type === 'status' || message.type === 'ping') {
        result = await this.daemonJson('/api/health');
      } else {
        throw new Error(`Unknown bridge message type: ${message.type}`);
      }
    } catch (error) {
      this.stats.errors += 1;
      result = { ok: false, error: error.message };
    }
    await this.respond(connection, id, result);
  }

  async segments(message) {
    try {
      const result = await fetchSegments({
        imdbId: message.imdbId || null,
        season: Number.isInteger(message.season) ? message.season : Number(message.season) || null,
        episode: Number.isInteger(message.episode) ? message.episode : Number(message.episode) || null,
        isMovie: Boolean(message.isMovie),
        malId: Number.isInteger(message.malId) ? message.malId : Number(message.malId) || null,
        kitsuId: message.kitsuId == null ? null : String(message.kitsuId),
        episodeLengthSec: Number(message.episodeLengthSec) || 0,
      });
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, error: error.message, segments: [] };
    }
  }

  async download(stream) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Download request timed out')), 180_000);
    if (timer.unref) timer.unref();
    try {
      const response = await fetch(`${this.daemonUrl}/api/streams/download`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(stream || {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = { ok: false, error: text || `HTTP ${response.status}` };
      }
      if (!response.ok && data && data.error) return { ok: false, error: data.error };
      return data;
    } catch (error) {
      return { ok: false, error: `Download manager is not reachable: ${error.message}` };
    } finally {
      clearTimeout(timer);
    }
  }

  async daemonJson(pathname) {
    try {
      const response = await fetch(`${this.daemonUrl}${pathname}`, { signal: AbortSignal.timeout(3000) });
      const data = await response.json();
      return data;
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async respond(connection, id, result) {
    if (!id) return;
    const expression = `window.__stremioDmResult && window.__stremioDmResult(${JSON.stringify(String(id))}, ${JSON.stringify(
      result,
    )})`;
    try {
      await connection.send('Runtime.evaluate', { expression, awaitPromise: false, returnByValue: false });
    } catch (error) {
      this.logger.debug('Could not deliver bridge response', error.message);
    }
  }
}

module.exports = { Injector, CdpConnection, BINDING_NAME, DEFAULT_DAEMON };
