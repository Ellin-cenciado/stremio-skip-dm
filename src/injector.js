'use strict';

const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const { fetchSegments } = require('./skip-db');
const { openExternal } = require('./util');

const BINDING_NAME = '__stremioDmBridge';
const DEFAULT_DAEMON = 'http://127.0.0.1:8790';

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// Parses the WebKitGTK remote-inspector HTTP listing (WEBKIT_INSPECTOR_HTTP_SERVER).
// There is no /json endpoint: GET / returns a table whose rows point at a
// per-target WebSocket, /socket/<connectionId>/<targetId>/<type>. Two row
// shapes exist in the wild: WebKitGTK 2.52 puts the socket path inside a
// window.open('Main.html?ws=' + ... + '/socket/...') onclick handler, other
// builds use a plain <a href="/socket/...">title</a> anchor.
function parseWebKitTargets(html, host = '127.0.0.1', port = 9222) {
  const text = String(html || '');
  const targets = [];
  const seen = new Set();
  const push = (connectionId, targetId, targetType, title, url) => {
    const key = `${connectionId}/${targetId}/${targetType}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({
      id: key,
      connectionId: String(connectionId),
      targetId: String(targetId),
      targetType: String(targetType),
      title: decodeHtmlEntities(title || ''),
      url: decodeHtmlEntities(url || ''),
      webSocketDebuggerUrl: `ws://${host}:${port}/socket/${connectionId}/${targetId}/${targetType}`,
    });
  };
  const rowPattern = /<tr[\s\S]*?<\/tr>/gi;
  let row;
  while ((row = rowPattern.exec(text)) !== null) {
    const chunk = row[0];
    const socket = /\/socket\/(\d+)\/(\d+)\/([\w-]+)/.exec(chunk);
    if (!socket) continue;
    const name = /targetname">([^<]*)</.exec(chunk);
    const url = /targeturl">([^<]*)</.exec(chunk);
    push(socket[1], socket[2], socket[3], name ? name[1] : '', url ? url[1] : '');
  }
  const anchorPattern = /<a\b[^>]*\bhref\s*=\s*["']([^"']*?\/socket\/(\d+)\/(\d+)\/([\w-]+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let anchor;
  while ((anchor = anchorPattern.exec(text)) !== null) {
    push(anchor[2], anchor[3], anchor[4], stripTags(anchor[5]), '');
  }
  return targets;
}

function isWebKitInspectorUiTarget(target) {
  const url = String((target && target.url) || '');
  return /\/org\/webkit\/inspector\//i.test(url) || /\/Main\.html(?:[?#]|$)/i.test(url);
}

// Runtime.evaluate resolves to { result: { type, value }, wasThrown } on both
// Chromium CDP and WebKit's inspector protocol.
function extractEvaluateValue(result) {
  const remote = result && result.result;
  if (!remote) return '';
  if (typeof remote.value === 'string') return remote.value;
  if (remote.value != null && typeof remote.value === 'object') return JSON.stringify(remote.value);
  return '';
}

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
  constructor(wsUrl, logger, { protocol = 'cdp', webSocketImpl = null } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.logger = logger;
    // 'cdp' speaks Chromium DevTools directly. 'webkit' speaks WebKit's
    // inspector protocol through the multiplexing WebPage target: commands
    // other than Target.* must be wrapped in Target.sendMessageToTarget and
    // addressed to the page sub-target learned from Target.targetCreated.
    this.protocol = protocol === 'webkit' ? 'webkit' : 'cdp';
    this.webSocketImpl = webSocketImpl;
    this.ws = null;
    this.nextId = 0;
    this._innerId = 0;
    this.pending = new Map();
    this.pendingInner = new Map();
    this.pageTargetId = null;
    this._targetWaiters = [];
    this.bridgeMode = null;
    this.closed = false;
  }

  async connect() {
    const WebSocketImpl = this.webSocketImpl || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    if (typeof WebSocketImpl !== 'function') {
      throw new Error('This Node.js build does not provide the WebSocket global (Node >= 22 is required).');
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocketImpl(this.wsUrl);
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
      for (const { reject, timer } of this.pendingInner.values()) {
        clearTimeout(timer);
        reject(new Error('DevTools socket closed'));
      }
      this.pendingInner.clear();
      this._rejectTargetWaiters(new Error('DevTools socket closed'));
      this.emit('close');
    });
    this.ws.addEventListener('error', (event) => {
      this.logger.debug('DevTools socket error', event && event.message ? event.message : '');
    });
    return this;
  }

  _settlePending(pending, message) {
    const entry = pending.get(message.id);
    if (!entry) return false;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message || 'CDP command failed'));
    else entry.resolve(message.result);
    return true;
  }

  _setPageTarget(targetId) {
    if (!targetId || this.pageTargetId === targetId) return;
    this.pageTargetId = targetId;
    const waiters = this._targetWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(targetId);
    }
  }

  _rejectTargetWaiters(error) {
    const waiters = this._targetWaiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  waitForPageTarget(timeoutMs = 10_000) {
    if (this.pageTargetId) return Promise.resolve(this.pageTargetId);
    if (this.closed) return Promise.reject(new Error('DevTools socket closed'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._targetWaiters = this._targetWaiters.filter((waiter) => waiter.timer !== timer);
        reject(new Error('Timed out waiting for the WebKit page target'));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this._targetWaiters.push({ resolve, reject, timer });
    });
  }

  _onMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (this.protocol === 'webkit') return this._onWebKitMessage(message);
    if (message.id != null && this._settlePending(this.pending, message)) return;
    if (message.method) this.emit(message.method, message.params || {});
  }

  _onWebKitMessage(message) {
    if (message.id != null && this._settlePending(this.pending, message)) return;
    const params = message.params || {};
    if (message.method === 'Target.targetCreated') {
      const info = params.targetInfo || {};
      if (info.type === 'page' && (!info.isProvisional || !this.pageTargetId)) {
        this._setPageTarget(info.targetId);
      }
    } else if (message.method === 'Target.didCommitProvisionalTarget') {
      if (params.newTargetId && (!this.pageTargetId || params.oldTargetId === this.pageTargetId)) {
        this._setPageTarget(params.newTargetId);
      }
    } else if (message.method === 'Target.targetDestroyed') {
      if (params.targetId === this.pageTargetId) this.pageTargetId = null;
    } else if (message.method === 'Target.dispatchMessageFromTarget') {
      // Sub-target traffic arrives wrapped: { targetId, message: "<json>" }.
      if (!this.pageTargetId && /^page-/.test(String(params.targetId || ''))) {
        this._setPageTarget(params.targetId);
      }
      let inner = null;
      try {
        inner = JSON.parse(params.message || '');
      } catch {
        inner = null;
      }
      if (inner) {
        if (inner.id != null && this._settlePending(this.pendingInner, inner)) return;
        if (inner.method) this.emit(inner.method, inner.params || {});
      }
      return;
    }
    if (message.method) this.emit(message.method, params);
  }

  _sendFrame(method, params, timeoutMs, pending) {
    if (!this.ws || this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`DevTools socket is not open (${method})`));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  _sendInner(method, params, timeoutMs) {
    const id = ++this._innerId;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInner.delete(id);
        reject(new Error(`CDP command ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pendingInner.set(id, { resolve, reject, timer });
    });
    const message = JSON.stringify({ id, method, params });
    this._sendFrame('Target.sendMessageToTarget', { targetId: this.pageTargetId, message }, timeoutMs, this.pending).then(
      () => {},
      (error) => {
        const entry = this.pendingInner.get(id);
        if (!entry) return;
        this.pendingInner.delete(id);
        clearTimeout(entry.timer);
        entry.reject(error);
      },
    );
    return promise;
  }

  send(method, params = {}, timeoutMs = 15_000) {
    if (this.protocol !== 'webkit') return this._sendFrame(method, params, timeoutMs, this.pending);
    if (method.startsWith('Target.')) return this._sendFrame(method, params, timeoutMs, this.pending);
    if (!this.pageTargetId) {
      return this.waitForPageTarget(timeoutMs).then(() => this._sendInner(method, params, timeoutMs));
    }
    return this._sendInner(method, params, timeoutMs);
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
  constructor({ port, daemonUrl = DEFAULT_DAEMON, userscript, logger, pollMs = 1500, protocol = 'auto', webSocketImpl = null }) {
    this.port = Number(port);
    this.protocol = ['cdp', 'webkit', 'auto'].includes(protocol) ? protocol : 'auto';
    this.webSocketImpl = webSocketImpl;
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
      this._stopBridgePolling(connection);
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
    const errors = [];
    if (this.protocol !== 'webkit') {
      try {
        return await this.fetchCdpTargets();
      } catch (error) {
        errors.push(error);
        if (this.protocol === 'cdp') throw error;
      }
    }
    if (this.protocol !== 'cdp') {
      try {
        return await this.fetchWebKitTargets();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
    return [];
  }

  async fetchCdpTargets() {
    const response = await fetch(`http://127.0.0.1:${this.port}/json`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) throw new Error(`DevTools endpoint HTTP ${response.status}`);
    const targets = await response.json();
    if (!Array.isArray(targets)) return [];
    return targets
      .filter((target) => target && target.type === 'page' && target.webSocketDebuggerUrl)
      .map((target) => ({ ...target, protocol: 'cdp' }));
  }

  // WebKitGTK (the Flatpak shell) has no /json endpoint. Its HTTP inspector
  // server serves an HTML target list at GET / instead.
  async fetchWebKitTargets() {
    const response = await fetch(`http://127.0.0.1:${this.port}/`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) throw new Error(`WebKit inspector endpoint HTTP ${response.status}`);
    const html = await response.text();
    return parseWebKitTargets(html, '127.0.0.1', this.port)
      .filter((target) => target.webSocketDebuggerUrl && !isWebKitInspectorUiTarget(target))
      .map((target) => ({ ...target, type: 'page', protocol: 'webkit' }));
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
    const protocol = target.protocol || (this.protocol === 'auto' ? 'cdp' : this.protocol);
    const connection = new CdpConnection(target.webSocketDebuggerUrl, this.logger, {
      protocol,
      webSocketImpl: this.webSocketImpl,
    });
    await connection.connect();
    if (protocol === 'webkit') {
      connection.send('Target.setPauseOnStart', { pauseOnStart: false }, 5000).catch(() => {});
      await connection.waitForPageTarget(10_000);
    }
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
      this._stopBridgePolling(connection);
      this.connections.delete(target.id);
      this.logger.info(`Detached from ${target.id.slice(0, 8)}`);
    });

    await connection.send('Runtime.enable');
    await connection.send('Page.enable');
    let polling = false;
    try {
      await connection.send('Runtime.addBinding', { name: BINDING_NAME });
    } catch (error) {
      // WebKit's inspector protocol has no Runtime.addBinding. The userscript
      // then queues bridge messages in-page and we drain them by polling
      // Runtime.evaluate (see _drainBridge).
      polling = true;
      this.logger.info(`Runtime.addBinding unavailable (${error.message}); using polling bridge`);
    }
    connection.bridgeMode = polling ? 'polling' : 'binding';
    try {
      await connection.send('Page.addScriptToEvaluateOnNewDocument', { source: this.userscript });
    } catch (error) {
      try {
        // WebKit equivalent of addScriptToEvaluateOnNewDocument: runs before
        // any other script in every future global object.
        await connection.send('Page.setBootstrapScript', { source: this.userscript });
      } catch (bootstrapError) {
        this.logger.debug('Page script injection unsupported; relying on load re-injection');
      }
    }
    await this.reinject(connection);
    if (polling) this._startBridgePolling(connection);
    return connection;
  }

  async reinject(connection) {
    if (connection.closed) return;
    if (connection.bridgeMode !== 'polling') {
      try {
        await connection.send('Runtime.addBinding', { name: BINDING_NAME });
      } catch {
        // binding may already exist
      }
    }
    await connection.send('Runtime.evaluate', {
      expression: this.userscript,
      awaitPromise: false,
      returnByValue: false,
    });
    if (connection.bridgeMode === 'polling') {
      try {
        await connection.send('Runtime.evaluate', {
          expression: "window.__stremioDmBridgeMode = 'polling';",
          returnByValue: false,
        });
      } catch {
        // the userscript reads the flag at call time; a later re-injection retries
      }
    }
  }

  _startBridgePolling(connection) {
    if (connection._bridgePollTimer) return;
    connection._bridgePollTimer = setInterval(() => {
      this._drainBridge(connection).catch((error) => this.logger.debug('Bridge poll failed', error.message));
    }, 250);
    if (connection._bridgePollTimer.unref) connection._bridgePollTimer.unref();
  }

  _stopBridgePolling(connection) {
    if (!connection || !connection._bridgePollTimer) return;
    clearInterval(connection._bridgePollTimer);
    connection._bridgePollTimer = null;
  }

  async _drainBridge(connection) {
    if (connection.closed || connection._bridgeDraining) return;
    connection._bridgeDraining = true;
    try {
      const result = await connection.send(
        'Runtime.evaluate',
        {
          expression: 'window.__stremioDmTakeBridgeMessages ? window.__stremioDmTakeBridgeMessages() : ""',
          returnByValue: true,
        },
        5000,
      );
      const value = extractEvaluateValue(result);
      if (!value) return;
      let messages;
      try {
        messages = JSON.parse(value);
      } catch {
        return;
      }
      if (!Array.isArray(messages)) return;
      for (const message of messages) {
        await this.handleBridgeMessage(typeof message === 'string' ? message : JSON.stringify(message), connection);
      }
    } finally {
      connection._bridgeDraining = false;
    }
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

module.exports = {
  Injector,
  CdpConnection,
  BINDING_NAME,
  DEFAULT_DAEMON,
  parseWebKitTargets,
  isWebKitInspectorUiTarget,
  extractEvaluateValue,
};
