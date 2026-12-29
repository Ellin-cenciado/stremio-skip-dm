'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const userscriptSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'userscript.js'), 'utf8');

function createElement() {
  return {
    style: {},
    children: [],
    parentNode: null,
    textContent: '',
    innerHTML: '',
    className: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      child.parentNode = null;
      return child;
    },
    addEventListener() {},
    removeEventListener() {},
    setAttribute() {},
    getAttribute() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

function createUserscriptHarness({ hash, webview }) {
  const sent = [];
  const listeners = [];
  const webviewListeners = [];

  const webviewChannel = webview
    ? {
        postMessage(message) {
          sent.push(JSON.parse(message));
        },
        addEventListener(type, listener) {
          if (type === 'message') webviewListeners.push(listener);
        },
        removeEventListener(type, listener) {
          const index = webviewListeners.indexOf(listener);
          if (index >= 0) webviewListeners.splice(index, 1);
        },
      }
    : null;

  const document = {
    head: createElement(),
    documentElement: createElement(),
    body: createElement(),
    addEventListener() {},
    removeEventListener() {},
    getElementById() { return null; },
    createElement,
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };

  const sandbox = {
    console,
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    location: { hash, href: `https://web.stremio.com/${hash}` },
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
    fetch: async () => {
      throw new Error('fetch should not be called by getContext');
    },
    chrome: webviewChannel ? { webview: webviewChannel } : undefined,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(userscriptSource, sandbox, { filename: 'userscript.js' });

  return {
    sandbox,
    sent,
    emitShellMessage(message) {
      for (const listener of [...webviewListeners]) listener({ data: JSON.stringify(message) });
    },
    listenerCount() {
      return webviewListeners.length;
    },
  };
}

test('web skip context strips ?position= from the player route and uses the WebView2 shell fallback', () => {
  const hash =
    '#/player/stream-token/https%3A%2F%2Ftorrentio.strem.fun%2Fmanifest.json/' +
    'https%3A%2F%2Fv3-cinemeta.strem.io%2Fmanifest.json/series/tt4158110/tt4158110%3A1%3A5?position=71';
  const harness = createUserscriptHarness({ hash, webview: true });
  const dm = harness.sandbox.__stremioDm;

  assert.ok(dm && dm.installed);
  assert.equal(dm.version, '1.4.3');

  // No React shell transport is available, so the WebView2 channel is used.
  assert.equal(dm.skip.getContext(), null);
  assert.equal(harness.listenerCount(), 1);

  const observes = harness.sent.map((message) => message.args);
  assert.deepEqual(observes, [
    ['mpv-observe-prop', 'time-pos'],
    ['mpv-observe-prop', 'duration'],
    ['mpv-observe-prop', 'pause'],
  ]);
  for (const message of harness.sent) {
    assert.equal(message.id, 0);
    assert.equal(message.type, 6);
  }

  harness.emitShellMessage({
    id: 1,
    object: 'transport',
    type: 1,
    args: ['mpv-prop-change', { name: 'duration', data: 2683.306 }],
  });
  harness.emitShellMessage({
    id: 1,
    object: 'transport',
    type: 1,
    args: ['mpv-prop-change', { name: 'time-pos', data: 30 }],
  });

  const context = dm.skip.getContext();
  assert.ok(context);
  assert.equal(context.key, 'tt4158110|1|5|series|');
  assert.equal(context.season, 1);
  assert.equal(context.episode, 5);
  assert.equal(context.player.time, 30000);
  assert.equal(context.player.length, 2683306);

  context.player.time = 42000;
  const seek = harness.sent[harness.sent.length - 1];
  assert.equal(seek.id, 0);
  assert.equal(seek.type, 6);
  assert.deepEqual(seek.args, ['mpv-set-prop', ['time-pos', 42]]);
});
