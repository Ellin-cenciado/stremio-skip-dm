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

function createUserscriptHarness({ hash, webview, angular, localStorage }) {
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
  if (angular) sandbox.angular = angular;
  if (localStorage) sandbox.localStorage = localStorage;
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
  assert.equal(dm.version, '1.5.1');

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


function createAngularHarness(options = {}) {
  const calls = [];
  const listeners = new Map();
  const ipc = {
    send(...args) {
      calls.push(args);
    },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
    },
  };
  const rootScope = { mpvSeparateWindow: false, hwDec: false };
  const injector = {
    get(name) {
      if (name === 'ipc') return ipc;
      if (name === '$rootScope') return rootScope;
      if (name === '$state') return { current: { name: 'board' } };
      throw new Error(`unexpected service ${name}`);
    },
  };
  const angular = {
    element() {
      return {
        injector() {
          return injector;
        },
        scope() {
          return null;
        },
      };
    },
  };
  const storage = {};
  const localStorage = {
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null;
    },
    setItem(key, value) {
      storage[key] = String(value);
    },
  };
  const harness = createUserscriptHarness({
    hash: '#/',
    angular,
    localStorage,
    ...options,
  });
  const emit = (event, payload) => {
    for (const listener of listeners.get(event) || []) listener(payload);
  };
  return { ...harness, calls, ipc, rootScope, storage, emit };
}

test('Linux legacy shell forces the separate MPV window and rewraps hwdec after initShellComm', () => {
  const harness = createAngularHarness();
  const dm = harness.sandbox.__stremioDm;

  assert.equal(harness.rootScope.mpvSeparateWindow, true);
  assert.equal(harness.rootScope.hwDec, true);
  assert.equal(harness.storage.mpvSeparateWindow, 'true');
  assert.equal(harness.storage.hwDec, 'true');
  assert.equal(dm.__test.isSeparateWindowMode(), true);
  assert.equal(harness.ipc.__sdmVaapiFix, true);

  const plain = (value) => JSON.parse(JSON.stringify(value));
  const firstSend = harness.ipc.send;
  harness.ipc.send('mpv-set-prop', ['hwdec', 'yes']);
  assert.deepEqual(plain(harness.calls.at(-1)), ['mpv-set-prop', ['hwdec', 'vaapi']]);
  assert.equal(harness.ipc.__sdmVaapiRewrites, 1);

  // The shell calls window.initShellComm() after load, replacing ipc.send with
  // the real Qt WebChannel transport. The next 300ms tick must re-wrap it.
  const realSend = (...args) => harness.calls.push(args);
  harness.ipc.send = realSend;
  assert.equal(dm.hwdecFix(), true);
  assert.notEqual(harness.ipc.send, realSend);
  assert.notEqual(harness.ipc.send, firstSend);
  harness.ipc.send('mpv-set-prop', ['hwdec', 'yes']);
  assert.deepEqual(plain(harness.calls.at(-1)), ['mpv-set-prop', ['hwdec', 'vaapi']]);
  assert.equal(harness.ipc.__sdmVaapiRewrites, 2);

  // Already wrapped: no double wrapping.
  const wrapped = harness.ipc.send;
  dm.hwdecFix();
  assert.equal(harness.ipc.send, wrapped);
  harness.ipc.send('mpv-set-prop', ['hwdec', 'yes']);
  assert.equal(harness.ipc.__sdmVaapiRewrites, 3);

  harness.ipc.send('mpv-set-prop', ['volume', 90]);
  assert.deepEqual(plain(harness.calls.at(-1)), ['mpv-set-prop', ['volume', 90]]);
});

test('separate-window auto-skip seeks to segment end, clamps credits, and debounces repeats', () => {
  const harness = createAngularHarness();
  const dm = harness.sandbox.__stremioDm;
  let time = 82000;
  let seekedTo = null;
  const context = {
    key: 'tt9054364|1|21|series||',
    player: {
      length: 1422088,
      get time() {
        return time;
      },
      set time(value) {
        time = value;
        seekedTo = value;
      },
    },
  };

  const intro = { type: 'intro', startMs: 80000, endMs: 110000 };
  assert.equal(dm.__test.autoSkipSegment(intro, context), true);
  assert.equal(time, 110250);
  assert.equal(seekedTo, 110250);
  assert.ok(dm.skip.state.suppressUntil > Date.now());

  // A tick before playback settles must not seek repeatedly.
  time = 82000;
  seekedTo = null;
  assert.equal(dm.__test.autoSkipSegment(intro, context), false);
  assert.equal(time, 82000);
  assert.equal(seekedTo, null);

  time = 1395000;
  const outro = { type: 'outro', startMs: 1380000, endMs: 1450000 };
  assert.equal(dm.__test.autoSkipSegment(outro, context), true);
  assert.equal(time, 1422088 - 500);
});


const SAMPLE_SUBTITLE_TRACKS = [
  { type: 'audio', id: 1, codec: 'ac3', lang: 'en' },
  { type: 'sub', id: 1, codec: 'hdmv_pgs_subtitle', lang: 'en', title: 'Signs & Songs@USBD' },
  { type: 'sub', id: 2, codec: 'hdmv_pgs_subtitle', lang: 'en', title: 'Dialogue@USBD' },
  { type: 'sub', id: 3, codec: 'ass', lang: 'en', title: 'Signs & Songs@EMBER', default: true },
  { type: 'sub', id: 4, codec: 'ass', lang: 'en', title: 'Dialogue@Asakura' },
];

test('separate-window subtitle selection prefers full dialogue ASS tracks in the preferred language', () => {
  const harness = createAngularHarness();
  const dm = harness.sandbox.__stremioDm;
  harness.rootScope.subsLang = 'eng';
  const chosen = dm.__test.chooseSubtitleTrack(SAMPLE_SUBTITLE_TRACKS, {});
  assert.equal(chosen.id, 4);
  assert.equal(chosen.codec, 'ass');
  harness.rootScope.subsLang = 'jpn';
  assert.equal(dm.__test.chooseSubtitleTrack(SAMPLE_SUBTITLE_TRACKS, {}), null);
  assert.equal(dm.__test.chooseSubtitleTrack(null, {}), null);
});

test('separate-window compatibility enables MPV subtitles as string ids and schedules fullscreen once', () => {
  const harness = createAngularHarness();
  const dm = harness.sandbox.__stremioDm;
  harness.rootScope.subsLang = 'eng';
  harness.calls.length = 0;
  let scheduled = null;
  harness.sandbox.setTimeout = (fn) => {
    scheduled = fn;
    return 1;
  };
  const context = {
    key: 'tt9054364|1|21|series||',
    player: { time: 5000, length: 1422088 },
  };

  dm.__test.applySeparateWindowCompat(context);
  assert.deepEqual(
    JSON.parse(JSON.stringify(harness.calls)),
    [['mpv-observe-prop', 'track-list']],
  );
  assert.equal(typeof scheduled, 'function');

  harness.emit('mpv-prop-change', { name: 'track-list', data: SAMPLE_SUBTITLE_TRACKS });
  dm.__test.applySeparateWindowCompat(context);
  let sent = JSON.parse(JSON.stringify(harness.calls));
  assert.deepEqual(sent, [
    ['mpv-observe-prop', 'track-list'],
    ['mpv-set-prop', ['sid', '4']],
  ]);

  dm.__test.applySeparateWindowCompat(context);
  sent = JSON.parse(JSON.stringify(harness.calls));
  const sidCalls = sent.filter((call) => call[0] === 'mpv-set-prop' && call[1][0] === 'sid');
  assert.equal(sidCalls.length, 1);
  assert.equal(sidCalls[0][1][1], '4');

  // Stremio's web UI resets sid=no while preparing its hidden HTML overlay.
  // Keep MPV's embedded subtitle track selected in the separate window.
  harness.ipc.send('mpv-set-prop', ['sid', 'no']);
  sent = JSON.parse(JSON.stringify(harness.calls));
  assert.deepEqual(sent.at(-1), ['mpv-set-prop', ['sid', '4']]);

  scheduled();
  sent = JSON.parse(JSON.stringify(harness.calls));
  assert.ok(sent.some((call) => call[0] === 'mpv-set-prop' && call[1][0] === 'fullscreen' && call[1][1] === 'yes'));
});
