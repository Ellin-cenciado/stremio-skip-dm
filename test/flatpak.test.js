'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  FLATPAK_APP_ID,
  flatpakEngineForVersion,
  parseFlatpakList,
  selectBackend,
  buildFlatpakRunArgs,
  describeStremioProcess,
} = require('../src/launcher');
const {
  Injector,
  CdpConnection,
  parseWebKitTargets,
  isWebKitInspectorUiTarget,
  extractEvaluateValue,
} = require('../src/injector');

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

test('flatpakEngineForVersion distinguishes the Qt and WebKitGTK shells', () => {
  assert.equal(flatpakEngineForVersion('4.4.168'), 'qtwebengine');
  assert.equal(flatpakEngineForVersion('1.3.1'), 'webkitgtk');
  assert.equal(flatpakEngineForVersion(''), 'webkitgtk');
  assert.equal(flatpakEngineForVersion(undefined), 'webkitgtk');
});

test('parseFlatpakList parses application/version columns', () => {
  const apps = parseFlatpakList('com.stremio.Stremio\t1.3.1\norg.example.App\t2.0\n\n');
  assert.deepEqual(apps, [
    { application: 'com.stremio.Stremio', version: '1.3.1' },
    { application: 'org.example.App', version: '2.0' },
  ]);
});

test('selectBackend prefers native in auto mode and falls back to Flatpak', () => {
  const flatpak = { appId: FLATPAK_APP_ID, version: '1.3.1', engine: 'webkitgtk' };
  const linux = { platform: 'linux' };
  const native = selectBackend({ requested: 'auto', nativeBinary: '/usr/bin/stremio', flatpak, ...linux });
  assert.equal(native.kind, 'native');
  assert.equal(native.protocol, 'cdp');

  const fromFlatpak = selectBackend({ requested: 'auto', nativeBinary: null, flatpak, ...linux });
  assert.equal(fromFlatpak.kind, 'flatpak');
  assert.equal(fromFlatpak.engine, 'webkitgtk');
  assert.equal(fromFlatpak.protocol, 'webkit');

  assert.equal(selectBackend({ requested: 'auto', ...linux }), null);

  const explicitFlatpak = selectBackend({ requested: 'flatpak', nativeBinary: '/usr/bin/stremio', flatpak, ...linux });
  assert.equal(explicitFlatpak.kind, 'flatpak');

  const explicitNative = selectBackend({ requested: 'native', nativeBinary: null, flatpak, ...linux });
  assert.equal(explicitNative.kind, 'native');
  assert.equal(explicitNative.binary, null);

  const legacyQt = selectBackend({
    requested: 'flatpak',
    flatpak: { appId: FLATPAK_APP_ID, version: '4.4.168', engine: 'qtwebengine' },
    ...linux,
  });
  assert.equal(legacyQt.protocol, 'cdp');

  const windows = selectBackend({ requested: 'flatpak', nativeBinary: 'C:\\Stremio\\stremio-shell-ng.exe', platform: 'win32' });
  assert.equal(windows.kind, 'windows');
  assert.equal(windows.engine, 'webview2');
});

test('buildFlatpakRunArgs enables the right bridge per engine, without --dev', () => {
  const webkit = buildFlatpakRunArgs({ port: 9222, engine: 'webkitgtk' });
  assert.ok(webkit.includes('--env=WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:9222'));
  assert.ok(!webkit.some((arg) => arg.includes('QTWEBENGINE_REMOTE_DEBUGGING')));
  assert.ok(!webkit.includes('--dev'));
  assert.equal(webkit.at(-1), FLATPAK_APP_ID);

  const qt = buildFlatpakRunArgs({ port: 9223, engine: 'qtwebengine', platform: 'xcb' });
  assert.ok(qt.includes('--env=QTWEBENGINE_REMOTE_DEBUGGING=127.0.0.1:9223'));
  assert.ok(qt.includes('--env=QT_QPA_PLATFORM=xcb'));
  assert.ok(!qt.includes('--dev'));
  assert.equal(qt.at(-1), FLATPAK_APP_ID);
});

test('describeStremioProcess classifies Flatpak and native processes', () => {
  const flatpak = describeStremioProcess(['/app/libexec/stremio/stremio'], [
    'WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:9222',
  ]);
  assert.equal(flatpak.kind, 'flatpak');
  assert.equal(flatpak.debugPort, 9222);
  assert.equal(flatpak.debugProtocol, 'webkit');

  const native = describeStremioProcess(['/usr/bin/stremio'], [
    'QTWEBENGINE_REMOTE_DEBUGGING=127.0.0.1:9224',
    'QT_QPA_PLATFORM=xcb',
  ]);
  assert.equal(native.kind, 'native');
  assert.equal(native.debugPort, 9224);
  assert.equal(native.debugProtocol, 'cdp');
  assert.equal(native.qtPlatform, 'xcb');

  assert.equal(describeStremioProcess(['node', '/app/libexec/stremio/server.js']), null);
  assert.equal(describeStremioProcess(['bwrap', '--', '/app/libexec/stremio/stremio']), null);
  assert.equal(describeStremioProcess(['/usr/libexec/webkitgtk-6.0/WebKitWebProcess']), null);
});

const WEBKIT_LISTING_ROW_FORMAT = `
<html><head><title>Remote inspector</title></head><body><h1>Inspectable targets</h1>
<div id='targetlist'><table>
<tbody><tr><td class="data"><div class="targetname">Stremio - Freedom to Stream</div><div class="targeturl">http://127.0.0.1:11470/proxy/d=https%3A%2F%2Fweb.stremio.com/</div></td><td class="input"><input type="button" value="Inspect" onclick="window.open('Main.html?ws=' + window.location.host + '/socket/1/1/WebPage', '_blank', 'location=no');"></td></tr></tbody>
<tbody><tr><td class="data"><div class="targetname"></div><div class="targeturl">resource:///org/webkit/inspector/UserInterface/Main.html</div></td><td class="input"><input type="button" value="Inspect" onclick="window.open('Main.html?ws=' + window.location.host + '/socket/1/2/WebPage', '_blank', 'location=no');"></td></tr></tbody>
</table></div></body></html>`;

const WEBKIT_LISTING_ANCHOR_FORMAT = `
<html><body><a href="/socket/3/7/web-page">A &amp; B</a></body></html>`;

test('parseWebKitTargets parses the WebKitGTK target listing', () => {
  const targets = parseWebKitTargets(WEBKIT_LISTING_ROW_FORMAT, '127.0.0.1', 9222);
  assert.equal(targets.length, 2);
  assert.equal(targets[0].title, 'Stremio - Freedom to Stream');
  assert.equal(targets[0].url, 'http://127.0.0.1:11470/proxy/d=https%3A%2F%2Fweb.stremio.com/');
  assert.equal(targets[0].webSocketDebuggerUrl, 'ws://127.0.0.1:9222/socket/1/1/WebPage');
  assert.equal(targets[0].id, '1/1/WebPage');
  assert.ok(isWebKitInspectorUiTarget(targets[1]));
  assert.ok(!isWebKitInspectorUiTarget(targets[0]));

  const anchors = parseWebKitTargets(WEBKIT_LISTING_ANCHOR_FORMAT, '127.0.0.1', 9229);
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].title, 'A & B');
  assert.equal(anchors[0].webSocketDebuggerUrl, 'ws://127.0.0.1:9229/socket/3/7/web-page');
});

test('extractEvaluateValue reads string results from evaluate replies', () => {
  assert.equal(extractEvaluateValue({ result: { type: 'string', value: 'hi' } }), 'hi');
  assert.equal(extractEvaluateValue({ result: { type: 'undefined' } }), '');
  assert.equal(extractEvaluateValue({ result: { value: { a: 1 } } }), '{"a":1}');
  assert.equal(extractEvaluateValue(null), '');
});

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(server.address().port);
  } finally {
    server.close();
  }
}

test('Injector discovers WebKit targets from the HTTP listing', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(WEBKIT_LISTING_ROW_FORMAT);
      } else {
        res.writeHead(404);
        res.end();
      }
    },
    async (port) => {
      const injector = new Injector({
        port,
        daemonUrl: 'http://127.0.0.1:8790',
        userscript: '',
        logger: silentLogger,
        protocol: 'auto',
      });
      const targets = await injector.fetchTargets();
      assert.equal(targets.length, 1);
      assert.equal(targets[0].protocol, 'webkit');
      assert.equal(targets[0].title, 'Stremio - Freedom to Stream');
    },
  );
});

test('Injector still discovers CDP targets when /json is available', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ id: 'a1', type: 'page', url: 'https://app.strem.io/', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/a1' }]));
      } else {
        res.writeHead(404);
        res.end();
      }
    },
    async (port) => {
      const injector = new Injector({
        port,
        daemonUrl: 'http://127.0.0.1:8790',
        userscript: '',
        logger: silentLogger,
        protocol: 'auto',
      });
      const targets = await injector.fetchTargets();
      assert.equal(targets.length, 1);
      assert.equal(targets[0].protocol, 'cdp');
    },
  );
});

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.listeners = {};
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this.listeners[type] || [];
    this.listeners[type] = list.filter((entry) => entry !== fn);
  }

  emit(type, event) {
    for (const fn of this.listeners[type] || []) fn(event);
  }

  open() {
    this.readyState = 1;
    this.emit('open', {});
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = 3;
    this.emit('close', {});
  }

  serverSend(value) {
    this.emit('message', { data: JSON.stringify(value) });
  }
}
FakeWebSocket.instances = [];

test('WebKit connection wraps commands in Target.sendMessageToTarget', async () => {
  FakeWebSocket.instances.length = 0;
  const connection = new CdpConnection('ws://127.0.0.1:9222/socket/1/1/WebPage', silentLogger, {
    protocol: 'webkit',
    webSocketImpl: FakeWebSocket,
  });
  const connecting = connection.connect();
  const fake = FakeWebSocket.instances.at(-1);
  fake.open();
  await connecting;

  const framesBeforeTarget = fake.sent.length;
  const evaluate = connection.send('Runtime.evaluate', { expression: '1+1', returnByValue: true });
  assert.equal(fake.sent.length, framesBeforeTarget, 'inner commands wait for the page target');

  fake.serverSend({
    method: 'Target.targetCreated',
    params: { targetInfo: { targetId: 'page-9', type: 'page' } },
  });
  await new Promise((resolve) => setImmediate(resolve));

  const wrapped = fake.sent.at(-1);
  assert.equal(wrapped.method, 'Target.sendMessageToTarget');
  assert.equal(wrapped.params.targetId, 'page-9');
  const inner = JSON.parse(wrapped.params.message);
  assert.equal(inner.method, 'Runtime.evaluate');

  fake.serverSend({
    method: 'Target.dispatchMessageFromTarget',
    params: {
      targetId: 'page-9',
      message: JSON.stringify({ id: inner.id, result: { result: { type: 'number', value: 2 }, wasThrown: false } }),
    },
  });
  assert.deepEqual(await evaluate, { result: { type: 'number', value: 2 }, wasThrown: false });

  // Outer Target.* commands go out unwrapped.
  const before = fake.sent.length;
  const pausePromise = connection.send('Target.setPauseOnStart', { pauseOnStart: false });
  const outer = fake.sent.at(-1);
  assert.equal(fake.sent.length, before + 1);
  assert.equal(outer.method, 'Target.setPauseOnStart');
  fake.serverSend({ id: outer.id, result: {} });
  assert.deepEqual(await pausePromise, {});

  // Inner events are re-emitted under their own method names.
  const loadFired = new Promise((resolve) => connection.once('Page.loadEventFired', resolve));
  fake.serverSend({
    method: 'Target.dispatchMessageFromTarget',
    params: {
      targetId: 'page-9',
      message: JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } }),
    },
  });
  assert.deepEqual(await loadFired, { timestamp: 1 });
  connection.close();
});

test('polling bridge drains queued userscript messages', async () => {
  const injector = new Injector({
    port: 9222,
    daemonUrl: 'http://127.0.0.1:8790',
    userscript: '',
    logger: silentLogger,
    protocol: 'webkit',
  });
  const handled = [];
  injector.handleBridgeMessage = async (payload) => {
    handled.push(JSON.parse(payload));
  };
  const fakeConnection = {
    closed: false,
    send: async (method, params) => {
      assert.equal(method, 'Runtime.evaluate');
      assert.ok(params.expression.includes('__stremioDmTakeBridgeMessages'));
      return {
        result: {
          type: 'string',
          value: JSON.stringify([JSON.stringify({ id: 'm1', type: 'status' })]),
        },
      };
    },
  };
  await injector._drainBridge(fakeConnection);
  assert.deepEqual(handled, [{ id: 'm1', type: 'status' }]);
});
