/* Stremio Download Manager – injected userscript.
 * Loaded by src/injector.js through the DevTools protocol (QtWebEngine on
 * Linux, WebView2 on Windows). It must stay dependency-free and safe to
 * execute on every page load.
 */
(function () {
  'use strict';

  if (window.__stremioDm && window.__stremioDm.installed) {
    if (window.__stremioDm.version === '1.5.1') return;
    if (typeof window.__stremioDm._cleanup === 'function') {
      try {
        window.__stremioDm._cleanup();
      } catch (error) {
        // ignore a partially torn-down previous injection
      }
    }
  }

  var VERSION = '1.5.1';
  var BINDING = '__stremioDmBridge';
  var DAEMON = 'http://127.0.0.1:8790';
  var pending = Object.create(null);
  // Bridge messages queued for the polling transport (WebKit inspector has
  // no Runtime.addBinding). The injector drains this via Runtime.evaluate.
  var bridgeOutbox = [];
  var seq = 0;
  var toastEl = null;
  var toastTimer = null;
  var menuEl = null;

  function injectStyle() {
    if (document.getElementById('sdm-style')) return;
    var parent = document.head || document.documentElement;
    if (!parent) {
      // Called at document-start by the DevTools injector; wait for the DOM.
      document.addEventListener('DOMContentLoaded', injectStyle, { once: true });
      return;
    }
    var style = document.createElement('style');
    style.id = 'sdm-style';
    style.textContent = [
      '.sdm-toast{position:fixed;right:22px;bottom:22px;z-index:2147483647;max-width:min(420px,calc(100vw - 44px));',
      'background:rgba(15,13,38,.97);color:#fff;border:1px solid rgba(255,255,255,.12);border-radius:12px;',
      'box-shadow:0 10px 30px rgba(0,0,0,.45);padding:13px 16px;font:500 14px/1.35 "PlusJakartaSans","Helvetica Neue",Arial,sans-serif;',
      'display:flex;gap:10px;align-items:flex-start;cursor:default;transform:translateY(0);opacity:1;transition:opacity .18s ease,transform .18s ease}',
      '.sdm-toast.sdm-hide{opacity:0;transform:translateY(6px)}',
      '.sdm-toast .sdm-icon{flex:0 0 auto;width:20px;height:20px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:13px}',
      '.sdm-toast.sdm-ok .sdm-icon{background:#2ecc71;color:#06240f}',
      '.sdm-toast.sdm-err .sdm-icon{background:#ff5c5c;color:#2b0606}',
      '.sdm-toast.sdm-info .sdm-icon{background:#6c5ce7;color:#fff}',
      '.sdm-toast .sdm-text{flex:1 1 auto;min-width:0;word-wrap:break-word}',
      '.sdm-toast .sdm-sub{margin-top:3px;color:rgba(255,255,255,.62);font-size:12px;font-weight:400}',
      '.sdm-toast .sdm-action{margin-left:6px;color:#a99cff;cursor:pointer;white-space:nowrap}',
      '.sdm-menu{position:fixed;z-index:2147483646;min-width:190px;background:rgba(15,13,38,1);border:1px solid rgba(255,255,255,.10);border-radius:12px;',
      'box-shadow:0 0 4px rgba(0,0,0,.14),0 4px 8px rgba(0,0,0,.28);overflow:hidden;padding:4px 0;',
      'font:500 14px/1.3 "PlusJakartaSans","Helvetica Neue",Arial,sans-serif;color:#fff}',
      '.sdm-menu-item{display:flex;align-items:center;gap:10px;padding:11px 16px;cursor:pointer;white-space:nowrap}',
      '.sdm-menu-item:hover{background:rgba(255,255,255,.07)}',
      '.sdm-menu-item svg{width:15px;height:15px;flex:0 0 auto;opacity:.92}',
      '.sdm-menu-item.sdm-muted{opacity:.5;cursor:default}',
      '.sdm-menu-item.sdm-disabled{opacity:.5;cursor:default}',
      '.sdm-context-icon{display:inline-flex;align-items:center;justify-content:center;margin-right:9px;vertical-align:-2px}',
      '.sdm-context-icon svg{width:14px;height:14px;display:block}',
      '#sdm-skip{position:fixed;right:36px;bottom:108px;z-index:2147483000;display:flex;align-items:center;gap:9px;',
      'padding:11px 17px;border-radius:10px;border:1px solid rgba(255,255,255,.18);background:rgba(15,13,38,.94);color:#fff;',
      'font:700 14px/1 "PlusJakartaSans","Helvetica Neue",Arial,sans-serif;cursor:pointer;box-shadow:0 8px 28px rgba(0,0,0,.45);',
      'backdrop-filter:blur(8px);transition:background .15s ease,color .15s ease,opacity .15s ease;opacity:1;user-select:none}',
      '#sdm-skip:hover{background:#fff;color:#14112a;border-color:#fff}',
      '#sdm-skip.sdm-skip-hidden{display:none}',
      '#sdm-skip svg{width:16px;height:16px;flex:0 0 auto}',
      '#sdm-skip .sdm-skip-label{white-space:nowrap}',
    ].join('');
    parent.appendChild(style);
  }

  var DOWNLOAD_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
  var MANAGER_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M8 14h8"/></svg>';
  var MAGNET_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M6 3v9a6 6 0 0 0 12 0V3"/><path d="M6 3h4v6H6z"/><path d="M14 3h4v6h-4z"/></svg>';
  var SKIP_ICON =
    '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<path d="M4.5 5.5v13l9-6.5z"/><path d="M15.5 5.5h2v13h-2z"/></svg>';
  var lastMenuName = null;

  function showToast(text, options) {
    options = options || {};
    injectStyle();
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'sdm-toast';
      toastEl.innerHTML = '<div class="sdm-icon"></div><div class="sdm-text"><div class="sdm-main"></div><div class="sdm-sub"></div></div>';
      (document.body || document.documentElement).appendChild(toastEl);
    }
    var kind = options.kind || 'info';
    toastEl.className = 'sdm-toast sdm-' + kind;
    var icon = toastEl.querySelector('.sdm-icon');
    icon.textContent = kind === 'ok' ? '✓' : kind === 'err' ? '!' : '↓';
    toastEl.querySelector('.sdm-main').textContent = text;
    var sub = toastEl.querySelector('.sdm-sub');
    sub.textContent = options.sub || '';
    sub.style.display = options.sub ? '' : 'none';
    toastEl.style.cursor = options.action ? 'pointer' : 'default';
    toastEl.onclick = options.action
      ? function () {
          options.action();
        }
      : null;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.add('sdm-hide');
      setTimeout(function () {
        if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
        toastEl = null;
      }, 220);
    }, options.timeout || 4500);
  }

  function hideToast() {
    if (!toastEl) return;
    clearTimeout(toastTimer);
    if (toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
    toastEl = null;
  }

  function callBridge(payload) {
    return new Promise(function (resolve) {
      var id = 'sdm-' + Date.now().toString(36) + '-' + (++seq).toString(36);
      var timer = setTimeout(function () {
        if (pending[id]) {
          delete pending[id];
          resolve({ ok: false, error: 'The download manager did not answer. Is stremio-dm running?' });
        }
      }, 30000);
      pending[id] = function (result) {
        clearTimeout(timer);
        delete pending[id];
        resolve(result);
      };
      var message = JSON.stringify(Object.assign({ id: id }, payload));
      try {
        if (typeof window[BINDING] === 'function') {
          window[BINDING](message);
          return;
        }
      } catch (error) {
        // fall through to the polling bridge / HTTP fallback
      }
      if (window.__stremioDmBridgeMode === 'polling') {
        bridgeOutbox.push(message);
        return;
      }
      // Fallback for when the CDP injector is not attached.
      var endpoint = payload.type === 'download' ? '/api/streams/download' : null;
      if (endpoint && window.fetch) {
        fetch(DAEMON + endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload.stream || payload),
        })
          .then(function (res) {
            return res.json();
          })
          .then(function (data) {
            var callback = pending[id];
            if (callback) callback(data);
          })
          .catch(function (error) {
            var callback = pending[id];
            if (callback) callback({ ok: false, error: String(error && error.message ? error.message : error) });
          });
        return;
      }
      clearTimeout(timer);
      delete pending[id];
      resolve({ ok: false, error: 'The download bridge is not connected. Start Stremio with stremio-dm launch.' });
    });
  }

  window.__stremioDmResult = function (id, result) {
    var callback = pending[id];
    if (callback) callback(result);
  };

  window.__stremioDmTakeBridgeMessages = function () {
    if (!bridgeOutbox.length) return '';
    var drained = bridgeOutbox.slice();
    bridgeOutbox.length = 0;
    return JSON.stringify(drained);
  };

  function openManager() {
    callBridge({ type: 'open' }).then(function (result) {
      if (!result || !result.ok) showToast('Could not open the download manager', { kind: 'err' });
    });
  }

  function getInjector() {
    if (typeof window.angular === 'undefined' || !window.angular.element) return null;
    var candidates = [document.body, document.documentElement].concat(
      Array.prototype.slice.call(document.querySelectorAll('[ng-app]')),
    );
    for (var i = 0; i < candidates.length; i += 1) {
      if (!candidates[i]) continue;
      try {
        var injector = window.angular.element(candidates[i]).injector();
        if (injector) return injector;
      } catch (error) {
        // try the next candidate
      }
    }
    return null;
  }

  function getScope(element) {
    if (typeof window.angular === 'undefined' || !window.angular.element) return null;
    var current = element;
    while (current && current !== document.documentElement) {
      try {
        var scope = window.angular.element(current).scope();
        if (scope) return scope;
        var isolated = window.angular.element(current).isolateScope && window.angular.element(current).isolateScope();
        if (isolated) return isolated;
      } catch (error) {
        // continue up
      }
      current = current.parentElement;
    }
    return null;
  }

  function findStreamItem(element) {
    var scope = getScope(element);
    if (!scope) return null;
    var current = scope;
    for (var depth = 0; current && depth < 8; depth += 1) {
      if (current.streamItem) return current.streamItem;
      if (current.stream) return { stream: current.stream, addon: current.addon };
      current = current.$parent;
    }
    return null;
  }

  function safeCall(fn, fallback) {
    try {
      return typeof fn === 'function' ? fn() : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function stringList(value) {
    if (!value) return [];
    return (Array.isArray(value) ? value : [value]).filter(function (entry) {
      return entry != null && String(entry).trim();
    });
  }

  function cleanText(value, fallback) {
    if (!value) return fallback || '';
    return String(value)
      .split(/\r?\n/)
      .map(function (line) {
        return line.trim();
      })
      .filter(Boolean)
      .join(' — ')
      .slice(0, 260) || fallback || '';
  }

  function parseMagnetInfoHash(url) {
    if (!url || !/^magnet:/i.test(url)) return null;
    var match = /[?&]xt=urn:btih:([a-z0-9]+)/i.exec(url);
    return match ? match[1] : null;
  }

  function parseLocalStreamUrl(url) {
    if (!url) return null;
    var match = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/([a-f0-9]{40})\/(\d+)(?:\/.*)?$/i.exec(String(url).trim());
    return match ? { infoHash: match[1].toLowerCase(), fileIdx: Number(match[2]) } : null;
  }

  function extractDescriptor(element) {
    var streamItem = findStreamItem(element);
    if (!streamItem || !streamItem.stream) return null;
    var stream = streamItem.stream;
    var addon = streamItem.addon || {};
    var rawFileIdx = stream.fileIdx != null ? stream.fileIdx : stream.mapIdx;
    var fileIdx = Number.isInteger(rawFileIdx)
      ? rawFileIdx
      : typeof rawFileIdx === 'string' && /^\d+$/.test(rawFileIdx)
        ? Number(rawFileIdx)
        : null;
    var descriptor = {
      infoHash: stream.infoHash || null,
      fileIdx: fileIdx,
      fileMustInclude: stringList(stream.fileMustInclude),
      url: stream.url || null,
      ytId: stream.ytId || stream.yt_id || null,
      externalUrl: stream.externalUrl || null,
      filename: stream.behaviorHints && stream.behaviorHints.filename ? String(stream.behaviorHints.filename) : null,
      title: '',
      addonName: addon && addon.manifest && addon.manifest.name ? addon.manifest.name : null,
      magnet: null,
    };
    descriptor.title = cleanText(
      safeCall(function () {
        return stream.displayTitle ? stream.displayTitle() : '';
      }, ''),
      cleanText(descriptor.filename || stream.title || stream.description || stream.name, ''),
    );
    if (!descriptor.filename && descriptor.title) {
      var firstLine = descriptor.title.split(' — ')[0];
      if (/\.(mp4|mkv|avi|webm|mov|m4v|ts|wmv|mpg|mpeg|flv|srt|zip|rar)$/i.test(firstLine)) descriptor.filename = firstLine;
    }
    if (descriptor.url) {
      if (/^magnet:/i.test(descriptor.url)) {
        descriptor.magnet = descriptor.url;
        descriptor.infoHash = descriptor.infoHash || parseMagnetInfoHash(descriptor.url);
      } else {
        var local = parseLocalStreamUrl(descriptor.url);
        if (local) {
          descriptor.infoHash = descriptor.infoHash || local.infoHash;
          if (descriptor.fileIdx == null) descriptor.fileIdx = local.fileIdx;
        }
      }
    }
    return descriptor;
  }

  // ── Stremio Web / Windows (React + stremio-core) adapter ──────────────────
  // web.stremio.com does not expose Angular. Stream rows are anchors whose
  // href carries the encoded stream descriptor, and stremio-core can decode it.
  function angularAvailable() {
    return typeof window.angular !== 'undefined' && window.angular && window.angular.element;
  }

  function findWebStreamAnchor(element) {
    if (!element || !element.closest) return null;
    var anchor = element.closest('a[href*="/player/"]');
    if (!anchor) return null;
    if (!/stream/i.test(String(anchor.className || ''))) return null;
    return anchor;
  }

  function decodeWebStream(anchor) {
    var href = anchor.getAttribute('href') || '';
    var encoded = href.split('/')[2] || '';
    if (!encoded) return Promise.reject(new Error('No encoded stream in this row'));
    if (!window.core || typeof window.core.decodeStream !== 'function') {
      return Promise.reject(new Error('Stremio core is not available'));
    }
    var payload = encoded;
    try {
      payload = decodeURIComponent(encoded);
    } catch (error) {
      // keep the raw value
    }
    return Promise.resolve(window.core.decodeStream(payload));
  }

  function descriptorFromWebStream(stream, anchor) {
    if (!stream || typeof stream !== 'object') return null;
    var hints = stream.behaviorHints || {};
    var href = anchor && anchor.getAttribute ? anchor.getAttribute('href') || '' : '';
    var addonName = null;
    try {
      var addonUrl = decodeURIComponent(href.split('/')[3] || '');
      var host = new URL(addonUrl).hostname.replace(/^www\./, '');
      addonName = host.split('.')[0];
      if (addonName) addonName = addonName.charAt(0).toUpperCase() + addonName.slice(1);
    } catch (error) {
      // addon name is cosmetic
    }
    var filename = hints.filename ? String(hints.filename) : null;
    var description = stream.description ? String(stream.description).split(/\r?\n/)[0].trim() : '';
    var descriptor = {
      infoHash: stream.infoHash || null,
      fileIdx: stream.fileIdx == null ? null : Number(stream.fileIdx),
      fileMustInclude: stringList(stream.fileMustInclude),
      url: stream.url || null,
      ytId: stream.ytId || stream.yt_id || null,
      externalUrl: stream.externalUrl || null,
      filename: filename,
      title: filename || description || cleanText(stream.title || stream.name, ''),
      addonName: addonName,
      magnet: null,
    };
    if (!Number.isInteger(descriptor.fileIdx)) descriptor.fileIdx = null;
    if (descriptor.url && /^magnet:/i.test(descriptor.url)) {
      descriptor.magnet = descriptor.url;
      descriptor.infoHash = descriptor.infoHash || parseMagnetInfoHash(descriptor.url);
    }
    if (descriptor.url) {
      var local = parseLocalStreamUrl(descriptor.url);
      if (local) {
        descriptor.infoHash = descriptor.infoHash || local.infoHash;
        if (descriptor.fileIdx == null) descriptor.fileIdx = local.fileIdx;
      }
    }
    if (!descriptor.infoHash && !descriptor.magnet && !descriptor.url) return null;
    return descriptor;
  }

  function buildItems(descriptor, event) {
    var items = [
      {
        label: 'Download',
        click: function () {
          requestDownload(descriptor);
        },
      },
      {
        label: 'Open Downloads',
        click: function () {
          openManager();
        },
      },
    ];
    if (descriptor.infoHash || descriptor.magnet) {
      items.push({
        label: 'Copy magnet link',
        click: function () {
          var magnet = descriptor.magnet || 'magnet:?xt=urn:btih:' + descriptor.infoHash;
          copyText(magnet).then(function (ok) {
            showToast(ok ? 'Magnet link copied' : 'Could not copy magnet link', {
              kind: ok ? 'ok' : 'err',
              timeout: 2500,
            });
          });
        },
      });
    }
    return items;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () {
        return true;
      }).catch(function () {
        return false;
      });
    }
    return Promise.resolve(false);
  }

  function requestDownload(descriptor) {
    if (!descriptor) {
      showToast('Could not identify this stream', { kind: 'err' });
      return;
    }
    if (descriptor.ytId) {
      showToast('YouTube streams cannot be downloaded by this tool', { kind: 'err' });
      return;
    }
    if (!descriptor.infoHash && !descriptor.magnet && !descriptor.url) {
      showToast('This stream has no downloadable source', { kind: 'err' });
      return;
    }
    showToast('Adding to downloads…', { kind: 'info', timeout: 2500 });
    var payload = {
      infoHash: descriptor.infoHash || null,
      fileIdx: descriptor.fileIdx,
      fileMustInclude: descriptor.fileMustInclude,
      filename: descriptor.filename,
      title: descriptor.title,
      addonName: descriptor.addonName,
    };
    if (descriptor.magnet) payload.url = descriptor.magnet;
    else if (!descriptor.infoHash && descriptor.url) payload.url = descriptor.url;
    else if (descriptor.infoHash && descriptor.url && !parseLocalStreamUrl(descriptor.url)) payload.url = descriptor.url;
    callBridge({ type: 'download', stream: payload }).then(function (result) {
      if (!result || !result.ok) {
        showToast('Download failed', {
          kind: 'err',
          sub: (result && result.error) || 'Unknown error',
          timeout: 9000,
        });
        return;
      }
      var job = result.job || (result.result && (result.result.job || result.result));
      var name = job && (job.displayName || job.fileName);
      showToast('Added to downloads', {
        kind: 'ok',
        sub: name ? String(name).slice(0, 160) : 'Open the manager to track it',
        action: openManager,
        timeout: 6000,
      });
    });
  }

  function removeFallbackMenu() {
    if (menuEl && menuEl.parentNode) menuEl.parentNode.removeChild(menuEl);
    menuEl = null;
  }

  function showFallbackMenu(event, items) {
    removeFallbackMenu();
    injectStyle();
    menuEl = document.createElement('div');
    menuEl.className = 'sdm-menu';
    items.forEach(function (item) {
      var row = document.createElement('div');
      row.className = 'sdm-menu-item';
      row.innerHTML =
        (item.label === 'Download' ? DOWNLOAD_ICON : item.label === 'Open Downloads' ? MANAGER_ICON : MAGNET_ICON) +
        '<span></span>';
      row.querySelector('span').textContent = item.label;
      row.addEventListener('click', function (clickEvent) {
        clickEvent.stopPropagation();
        removeFallbackMenu();
        item.click();
      });
      menuEl.appendChild(row);
    });
    (document.body || document.documentElement).appendChild(menuEl);
    var left = event.clientX;
    var top = event.clientY;
    if (left + 220 > window.innerWidth) left = Math.max(8, window.innerWidth - 220);
    if (top + menuEl.offsetHeight > window.innerHeight) top = Math.max(8, window.innerHeight - menuEl.offsetHeight);
    menuEl.style.left = left + 'px';
    menuEl.style.top = top + 'px';
    setTimeout(function () {
      document.addEventListener('click', removeFallbackMenu, { once: true, capture: true });
      document.addEventListener('contextmenu', removeFallbackMenu, { once: true, capture: true });
      window.addEventListener('blur', removeFallbackMenu, { once: true });
    }, 0);
  }

  function decorateNativeMenu(name) {
    var menu = document.getElementById('contextMenu' + name);
    if (!menu) return;
    Array.prototype.forEach.call(menu.children, function (item) {
      if (item.querySelector('.sdm-context-icon')) return;
      var text = (item.textContent || '').trim();
      var icon = document.createElement('span');
      icon.className = 'sdm-context-icon';
      icon.innerHTML = text === 'Download' ? DOWNLOAD_ICON : text === 'Open Downloads' ? MANAGER_ICON : MAGNET_ICON;
      item.style.display = 'flex';
      item.style.alignItems = 'center';
      item.style.gap = '10px';
      item.insertBefore(icon, item.firstChild);
    });
  }

  function showMenu(event, items) {
    var injector = getInjector();
    if (injector) {
      try {
        var contextMenu = injector.get('contextMenu');
        if (contextMenu && typeof contextMenu.init === 'function') {
          if (lastMenuName && typeof contextMenu.destroy === 'function') {
            try {
              contextMenu.destroy(lastMenuName);
            } catch (error) {
              // ignore a menu that already closed itself
            }
          }
          var name = 'StremioDm' + Date.now().toString(36);
          contextMenu.init({ name: name, event: event, items: items });
          lastMenuName = name;
          decorateNativeMenu(name);
          return;
        }
      } catch (error) {
        // fall back to our own menu
      }
    }
    showFallbackMenu(event, items);
  }

  function onContextMenu(event) {
    var target = event.target;
    if (!target || !target.closest) return;
    if (!angularAvailable()) {
      var anchor = findWebStreamAnchor(target);
      if (!anchor) return;
      event.preventDefault();
      event.stopPropagation();
      var position = { clientX: event.clientX, clientY: event.clientY };
      decodeWebStream(anchor)
        .then(function (stream) {
          var descriptor = descriptorFromWebStream(stream, anchor);
          if (!descriptor) {
            showToast('Could not identify this stream', { kind: 'err' });
            return;
          }
          showMenu(position, buildItems(descriptor, event));
        })
        .catch(function () {
          showToast('Could not read this stream', { kind: 'err' });
        });
      return;
    }
    var row = target.closest('li.stream');
    if (!row) return;
    var descriptor = extractDescriptor(row);
    if (!descriptor) return;
    event.preventDefault();
    event.stopPropagation();
    showMenu(event, buildItems(descriptor, event));
  }

  // ── Skip Intro (IntroDB / AniSkip) ────────────────────────────────────────
  var skipState = {
    timer: null,
    button: null,
    currentKey: null,
    segments: [],
    active: null,
    suppressUntil: 0,
    lastAutoSkipKey: null,
    lastAutoSkipAt: 0,
    cache: Object.create(null),
    loading: Object.create(null),
  };

  var mpvCompat = {
    activeKey: null,
    keyStartedAt: 0,
    observedKey: null,
    appliedKey: null,
    fullscreenKey: null,
    fullscreenTimer: null,
    tracks: null,
    tracksAt: 0,
    chosenSid: null,
  };

  function getIpc() {
    var injector = getInjector();
    if (!injector) return null;
    try {
      return injector.get('ipc');
    } catch (error) {
      return null;
    }
  }

  function getPlayerScope() {
    var element = document.getElementById('player');
    if (element && typeof window.angular !== 'undefined' && window.angular.element) {
      try {
        var scope = window.angular.element(element).scope();
        for (var depth = 0; scope && depth < 8; depth += 1, scope = scope.$parent) {
          if (scope.player && scope.selected) return scope;
        }
      } catch (error) {
        // fall through to the root traversal
      }
    }
    var injector = getInjector();
    if (!injector) return null;
    var root;
    try {
      root = injector.get('$rootScope');
    } catch (error) {
      return null;
    }
    var found = null;
    var seen = Object.create(null);
    var walk = function (scope, depth) {
      if (!scope || found || depth > 12 || seen[scope.$id]) return;
      seen[scope.$id] = true;
      if (scope.player && scope.selected) {
        found = scope;
        return;
      }
      var child = scope.$$childHead;
      while (child && !found) {
        walk(child, depth + 1);
        child = child.$$nextSibling;
      }
    };
    walk(root, 0);
    return found;
  }

  function safeDecodeSegment(segment) {
    var clean = String(segment || '').split('?')[0].split('#')[0];
    try {
      return decodeURIComponent(clean);
    } catch (error) {
      return clean;
    }
  }

  function webPlayerInfo() {
    var hash = String(window.location.hash || '');
    var match = /^#\/player\/([^/]+)(?:\/([^/]*)\/([^/]*)\/([^/]*)\/([^/]*)\/([^/]*))?/.exec(hash);
    if (!match) return null;
    var type = match[4] ? safeDecodeSegment(match[4]) : '';
    var id = match[5] ? safeDecodeSegment(match[5]) : '';
    // The last segment can carry a query suffix (the Flatpak shell resumes
    // with "?position=114"); without stripping it the episode number parses
    // as NaN and no skip segment is ever looked up.
    var videoId = match[6] ? safeDecodeSegment(match[6]) : '';
    if (!id && !videoId) return null;
    var parts = (videoId || id).split(':');
    var baseId = parts[0] || id;
    var season = parts.length >= 3 ? Number(parts[1]) : null;
    var episode = parts.length >= 3 ? Number(parts[2]) : null;
    var imdbId = /^tt\d+/.test(baseId) ? baseId : (/^tt\d+/.test(id) ? id : null);
    var kitsuId = null;
    if (/^kitsu:/.test(id)) kitsuId = id.slice(6).split(':')[0];
    else if (/^kitsu:/.test(baseId)) kitsuId = baseId.slice(6);
    return {
      type: type || (season != null ? 'series' : 'movie'),
      imdbId: imdbId,
      kitsuId: kitsuId,
      season: Number.isFinite(season) ? season : null,
      episode: Number.isFinite(episode) ? episode : null,
    };
  }

  var shellPlayer = {
    transport: null,
    timeMs: 0,
    durationMs: 0,
    paused: null,
    hasTime: false,
    nextTry: 0,
  };

  function handleShellProp(event) {
    if (!event || typeof event !== 'object') return;
    var data = event.data;
    if (event.name === 'time-pos' && typeof data === 'number' && isFinite(data)) {
      shellPlayer.timeMs = Math.max(0, data * 1000);
      shellPlayer.hasTime = true;
    } else if (event.name === 'duration' && typeof data === 'number' && isFinite(data)) {
      shellPlayer.durationMs = Math.max(0, data * 1000);
    } else if (event.name === 'pause') {
      shellPlayer.paused = Boolean(data);
    }
  }

  // Native shells also play through native mpv. Their preload script exposes
  // the shell channel directly: window.ipc on Linux Flatpak, window.chrome.webview
  // on Windows WebView2 (with a window.qt.webChannelTransport.send shim added
  // by shell 5.x). Messages to the shell are {type:6, args:[name, data]}; mpv
  // property changes come back as
  // {type:1, object:'transport', args:['mpv-prop-change', {name, data}]}.
  // This is the fallback transport when the React-tree transport below
  // cannot be found.
  var ipcShell = { registered: false, listener: null, source: null, sendFn: null };

  function findIpcShellChannel() {
    try {
      if (
        window.ipc &&
        typeof window.ipc.postMessage === 'function' &&
        typeof window.ipc.addEventListener === 'function'
      ) {
        return {
          source: window.ipc,
          send: function (message) {
            window.ipc.postMessage(message);
          },
        };
      }
    } catch (error) {
      // try the next channel
    }
    try {
      var webview = window.chrome && window.chrome.webview;
      if (!webview || typeof webview.addEventListener !== 'function') return null;
      if (typeof webview.postMessage === 'function') {
        return {
          source: webview,
          send: function (message) {
            webview.postMessage(message);
          },
        };
      }
      if (
        window.qt &&
        window.qt.webChannelTransport &&
        typeof window.qt.webChannelTransport.send === 'function'
      ) {
        return {
          source: webview,
          send: function (message) {
            window.qt.webChannelTransport.send(message);
          },
        };
      }
    } catch (error) {
      // no shell channel
    }
    return null;
  }

  function sendIpcToShell(name, data) {
    // WebView2 (and the web app's own shell transport) expects the request id;
    // messages without it are ignored by shell 5.x on Windows.
    var message = JSON.stringify({ id: 0, type: 6, args: data === undefined ? [name] : [name, data] });
    if (ipcShell.sendFn) {
      try {
        ipcShell.sendFn(message);
        return true;
      } catch (error) {
        // retry the detected channel below
      }
    }
    var channel = findIpcShellChannel();
    if (!channel) return false;
    try {
      channel.send(message);
      return true;
    } catch (error) {
      return false;
    }
  }

  function handleIpcMessage(event) {
    var raw = event && event.data;
    var message = null;
    try {
      message = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (error) {
      return;
    }
    if (!message || typeof message !== 'object') return;
    var args = message.args;
    if (Array.isArray(args) && args[0] === 'mpv-prop-change' && args[1] && typeof args[1] === 'object') {
      handleShellProp({ name: args[1].name, data: args[1].data });
    }
  }

  function ensureIpcShellTransport() {
    var channel = findIpcShellChannel();
    if (!channel) return null;
    if (!ipcShell.registered || ipcShell.source !== channel.source) {
      ipcShell.registered = false;
      ipcShell.source = channel.source;
      ipcShell.sendFn = channel.send;
      ipcShell.listener = handleIpcMessage;
      try {
        channel.source.addEventListener('message', ipcShell.listener);
        ipcShell.registered = true;
      } catch (error) {
        ipcShell.registered = false;
        ipcShell.listener = null;
        ipcShell.source = null;
        ipcShell.sendFn = null;
        return null;
      }
    }
    return {
      active: true,
      isIpcShell: true,
      send: function (name, data) {
        sendIpcToShell(name, data);
      },
      on: function () {},
      off: function () {},
    };
  }

  // The Windows desktop shell renders video with native mpv. Its transport is
  // reachable through the React tree and speaks the same mpv-* protocol as the
  // player itself, so time/duration can be read and seeking is exact.
  function findShellTransport() {
    var element = document.querySelector("[class*='player-container']");
    if (!element) return null;
    var key = Object.keys(element).find(function (name) {
      return name.indexOf('__reactFiber$') === 0;
    });
    if (!key) return null;
    var root = element[key];
    while (root && root.return) root = root.return;
    var found = null;
    var seen = typeof WeakSet === 'function' ? new WeakSet() : null;
    var visit = function (fiber) {
      if (!fiber || found) return;
      if (seen) {
        if (seen.has(fiber)) return;
        seen.add(fiber);
      }
      var hook = fiber.memoizedState;
      var depth = 0;
      while (hook && depth < 60) {
        var state = hook.memoizedState;
        if (state && typeof state === 'object' && state.current) {
          var current = state.current;
          if (
            current &&
            typeof current.send === 'function' &&
            typeof current.on === 'function' &&
            current.capabilities
          ) {
            found = current;
            return;
          }
        }
        hook = hook.next;
        depth += 1;
      }
      visit(fiber.child);
      visit(fiber.sibling);
    };
    visit(root);
    return found;
  }

  function readReactPlayerState() {
    var element = document.querySelector("[class*='player-container']");
    if (!element) return null;
    var key = Object.keys(element).find(function (name) {
      return name.indexOf('__reactFiber$') === 0;
    });
    var fiber = key ? element[key] : null;
    for (var depth = 0; fiber && depth < 60; depth += 1, fiber = fiber.return) {
      var hook = fiber.memoizedState;
      var index = 0;
      while (hook && index < 80) {
        var state = hook.memoizedState;
        if (
          state &&
          typeof state === 'object' &&
          state.time !== undefined &&
          state.duration !== undefined &&
          state.paused !== undefined
        ) {
          return state;
        }
        hook = hook.next;
        index += 1;
      }
    }
    return null;
  }

  function ensureShellTransport() {
    var transport = shellPlayer.transport;
    if (transport && transport.active !== false) return transport;
    shellPlayer.transport = null;
    transport = findShellTransport() || ensureIpcShellTransport();
    if (!transport) return null;
    shellPlayer.transport = transport;
    shellPlayer.timeMs = 0;
    shellPlayer.durationMs = 0;
    shellPlayer.hasTime = false;
    try {
      transport.on('mpv-prop-change', handleShellProp);
      transport.send('mpv-observe-prop', 'time-pos');
      transport.send('mpv-observe-prop', 'duration');
      transport.send('mpv-observe-prop', 'pause');
    } catch (error) {
      // the transport may be tearing down
    }
    return transport;
  }

  function shellSeek(targetMs) {
    var transport = shellPlayer.transport;
    var seconds = Math.max(0, (Number(targetMs) || 0) / 1000);
    if (!transport || !Number.isFinite(seconds)) return;
    try {
      transport.send('mpv-set-prop', ['time-pos', seconds]);
      shellPlayer.timeMs = seconds * 1000;
      shellPlayer.hasTime = true;
    } catch (error) {
      // ignore a closed player
    }
  }

  function makeSkipContext(info, player, lengthMs) {
    return {
      player: player,
      imdbId: info.imdbId,
      kitsuId: info.kitsuId,
      malId: null,
      season: info.season,
      episode: info.episode,
      isMovie: info.type === 'movie',
      lengthMs: lengthMs,
      key: [
        info.imdbId || '',
        info.season == null ? '' : info.season,
        info.episode == null ? '' : info.episode,
        info.type,
        info.kitsuId || '',
      ].join('|'),
    };
  }

  function getWebSkipContext() {
    var info = webPlayerInfo();
    if (!info) return null;
    var video = document.querySelector('video');
    // Native-shell builds (Windows WebView2, Linux Flatpak) may keep an idle
    // <video> element around; only treat it as the player when it actually
    // has a duration, otherwise fall through to the shell mpv transport.
    if (video && Number.isFinite(Number(video.duration)) && Number(video.duration) > 0) {
      var duration = Number(video.duration);
      var videoLengthMs = Number.isFinite(duration) && duration > 0 ? duration * 1000 : 0;
      var videoPlayer = {
        get time() {
          return (Number(video.currentTime) || 0) * 1000;
        },
        set time(value) {
          var seconds = (Number(value) || 0) / 1000;
          if (!Number.isFinite(seconds)) return;
          try {
            video.currentTime = Math.max(0, seconds);
          } catch (error) {
            // ignore an unseekable stream
          }
        },
        get length() {
          return videoLengthMs;
        },
      };
      return makeSkipContext(info, videoPlayer, videoLengthMs);
    }
    if (!shellPlayer.transport && Date.now() < shellPlayer.nextTry) return null;
    shellPlayer.nextTry = Date.now() + 2000;
    var transport = ensureShellTransport();
    if (!transport) return null;
    if (!shellPlayer.hasTime) {
      // mpv does not emit time-pos while paused, so seed the first value from
      // the player component's own React state.
      var reactState = readReactPlayerState();
      if (reactState && typeof reactState.time === 'number' && isFinite(reactState.time)) {
        shellPlayer.timeMs = Math.max(0, reactState.time);
        if (typeof reactState.duration === 'number' && isFinite(reactState.duration)) {
          shellPlayer.durationMs = Math.max(0, reactState.duration);
        }
        shellPlayer.hasTime = true;
      }
    }
    if (!shellPlayer.hasTime) return null;
    var shellBackedPlayer = {
      get time() {
        return shellPlayer.timeMs;
      },
      set time(value) {
        shellSeek(value);
      },
      get length() {
        return shellPlayer.durationMs;
      },
    };
    return makeSkipContext(info, shellBackedPlayer, shellPlayer.durationMs);
  }

  function getSkipContext() {
    if (!angularAvailable()) return getWebSkipContext();
    var injector = getInjector();
    if (!injector) return null;
    var state = null;
    try {
      state = injector.get('$state');
    } catch (error) {
      return null;
    }
    if (!state || !state.current || state.current.name !== 'player') return null;

    var scope = getPlayerScope();
    if (!scope || !scope.player) return null;
    var player = scope.player;
    var selected = scope.selected || {};
    var item = selected.item || {};
    var video = selected.video || {};
    var info = scope.info;
    var ancestor = scope;
    for (var depth = 0; !info && ancestor && depth < 6; depth += 1, ancestor = ancestor.$parent) {
      info = ancestor.info;
    }
    if (!info) info = item;

    var type = info.type || item.type || 'series';
    var imdbId = video.imdb_id || item.imdb_id || info.imdb_id || null;
    var kitsuId = info.kitsu_id || info.kitsuId || null;
    if (!kitsuId && typeof info.id === 'string' && info.id.indexOf('kitsu:') === 0) kitsuId = info.id.slice(6);
    if (!kitsuId && typeof item._id === 'string' && item._id.indexOf('kitsu:') === 0) kitsuId = item._id.slice(6);
    var season = video.imdbSeason != null ? video.imdbSeason : video.season != null ? video.season : null;
    var episode = video.imdbEpisode != null ? video.imdbEpisode : video.episode != null ? video.episode : null;
    var malId = info.mal_id || info.malId || null;
    var lengthMs = Number(player.length) || 0;
    return {
      player: player,
      imdbId: imdbId,
      kitsuId: kitsuId,
      malId: malId,
      season: season,
      episode: episode,
      isMovie: type === 'movie',
      lengthMs: lengthMs,
      key: [
        imdbId || '',
        season == null ? '' : season,
        episode == null ? '' : episode,
        type,
        kitsuId || '',
        malId || '',
      ].join('|'),
    };
  }

  function normalizeDirectSegments(data) {
    if (!data || typeof data !== 'object') return [];
    var out = [];
    var add = function (type, value) {
      if (!value || typeof value !== 'object') return;
      var start = Number.isFinite(value.start_ms) ? value.start_ms : Number(value.start_sec) * 1000;
      var end = Number.isFinite(value.end_ms) ? value.end_ms : Number(value.end_sec) * 1000;
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
      out.push({
        type: type,
        startMs: Math.round(start),
        endMs: Math.round(end),
        confidence: value.confidence == null ? null : value.confidence,
      });
    };
    if (!data.no_intro) add('intro', data.intro);
    if (!data.no_recap) add('recap', data.recap);
    if (!data.no_outro) {
      add('outro', data.outro);
      add('outro', data.credits);
      add('post-credits', data.post_credits);
    }
    return out.sort(function (a, b) {
      return a.startMs - b.startMs;
    });
  }

  function fetchDirectSegments(context) {
    if (!context.imdbId) return Promise.resolve([]);
    var url = 'https://api.introdb.app/segments?imdb_id=' + encodeURIComponent(context.imdbId);
    if (context.isMovie) {
      url += '&is_movie=true';
    } else if (context.season >= 1 && context.episode >= 1) {
      url += '&season=' + encodeURIComponent(context.season) + '&episode=' + encodeURIComponent(context.episode);
    } else {
      return Promise.resolve([]);
    }
    return fetch(url, { headers: { accept: 'application/json' } })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      })
      .then(normalizeDirectSegments)
      .catch(function () {
        return [];
      });
  }

  function loadSkipSegments(context) {
    if (!context.imdbId && !context.malId && !context.kitsuId) return Promise.resolve([]);
    var key = context.key;
    var cached = skipState.cache[key];
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.segments);
    if (skipState.loading[key]) return skipState.loading[key];

    var request = callBridge({
      type: 'segments',
      imdbId: context.imdbId,
      season: context.season,
      episode: context.episode,
      isMovie: context.isMovie,
      malId: context.malId,
      kitsuId: context.kitsuId,
      episodeLengthSec: context.lengthMs ? Math.round(context.lengthMs / 1000) : null,
    })
      .then(function (result) {
        if (result && Array.isArray(result.segments)) return result.segments;
        if (result && result.result && Array.isArray(result.result.segments)) return result.result.segments;
        if (result && result.ok === false) throw new Error(result.error || 'segment lookup failed');
        return [];
      })
      .catch(function () {
        // IntroDB does not currently allow app.strem.io as a browser origin, so
        // this is only a best-effort fallback if the bridge is unavailable.
        return fetchDirectSegments(context);
      })
      .then(function (segments) {
        var list = (segments || []).filter(function (segment) {
          return segment && segment.endMs > segment.startMs;
        });
        skipState.cache[key] = {
          segments: list,
          expiresAt: Date.now() + (list.length ? 6 * 60 * 60 * 1000 : 5 * 60 * 1000),
        };
        return list;
      })
      .finally(function () {
        delete skipState.loading[key];
      });

    skipState.loading[key] = request;
    return request;
  }

  function skipLabel(type) {
    if (type === 'recap') return 'Skip Recap';
    if (type === 'outro') return 'Skip Credits';
    if (type === 'post-credits') return 'Skip End Credits';
    return 'Skip Intro';
  }

  function ensureSkipButton() {
    if (skipState.button && skipState.button.parentNode) return skipState.button;
    var button = document.createElement('div');
    button.id = 'sdm-skip';
    button.className = 'sdm-skip-hidden';
    button.innerHTML = SKIP_ICON + '<span class="sdm-skip-label"></span>';
    button.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      skipActiveSegment();
    });
    (document.body || document.documentElement).appendChild(button);
    skipState.button = button;
    return button;
  }

  function hideSkipButton() {
    if (skipState.button) skipState.button.classList.add('sdm-skip-hidden');
    skipState.active = null;
  }

  function showSkipButton(segment, context) {
    var button = ensureSkipButton();
    var label = skipLabel(segment.type);
    var labelEl = button.querySelector('.sdm-skip-label');
    if (labelEl.textContent !== label) labelEl.textContent = label;
    button.classList.remove('sdm-skip-hidden');
    skipState.active = { segment: segment, context: context };
  }

  function skipTargetMs(segment, context) {
    var player = context && context.player;
    var length = Number(player && player.length) || 0;
    var target = segment.endMs;
    if (segment.type === 'outro' || segment.type === 'post-credits') {
      target = length > 500 ? Math.min(segment.endMs, length - 500) : segment.endMs;
    } else {
      target = Math.min(segment.endMs + 250, length > 500 ? length - 500 : segment.endMs + 250);
    }
    return target;
  }

  function applySkip(segment, context) {
    if (!segment || !context || !context.player) return false;
    context.player.time = skipTargetMs(segment, context);
    skipState.suppressUntil = Date.now() + 3500;
    hideSkipButton();
    return true;
  }

  function skipActiveSegment() {
    var active = skipState.active;
    if (!active || !active.segment || !active.context || !active.context.player) return;
    if (!applySkip(active.segment, active.context)) return;
    showToast(skipLabel(active.segment.type).replace('Skip ', 'Skipped '), { kind: 'ok', timeout: 1800 });
  }

  // In Stremio's separate MPV window the web player overlay (and its buttons)
  // sits behind the video window, so skip the segment directly instead.
  function autoSkipSegment(segment, context) {
    if (!segment || !context || !context.player) return false;
    var key = [context.key || '', segment.type || '', segment.startMs, segment.endMs].join('|');
    var now = Date.now();
    if (skipState.lastAutoSkipKey === key && now - skipState.lastAutoSkipAt < 15000) return false;
    skipState.lastAutoSkipKey = key;
    skipState.lastAutoSkipAt = now;
    return applySkip(segment, context);
  }

  function isSeparateWindowMode() {
    var injector = getInjector();
    if (!injector) return false;
    try {
      var root = injector.get('$rootScope');
      return !!(root && root.mpvSeparateWindow);
    } catch (error) {
      return false;
    }
  }

  function chooseSubtitleTrack(tracks, context) {
    if (!Array.isArray(tracks)) return null;
    var injector = getInjector();
    var preferred = 'eng';
    try {
      var root = injector && injector.get('$rootScope');
      if (root && root.subsLang) preferred = String(root.subsLang).toLowerCase();
    } catch (error) {
      // keep the default
    }
    var pref2 = preferred.slice(0, 2);
    var matching = tracks.filter(function (track) {
      if (!track || track.type !== 'sub') return false;
      var lang = String(track.lang || '').toLowerCase();
      if (!lang) return false;
      return lang === preferred || lang.indexOf(pref2) === 0 || preferred.indexOf(lang) === 0;
    });
    if (!matching.length) return null;
    var score = function (track) {
      var value = 0;
      var title = String(track.title || '');
      var codec = String(track.codec || '');
      if (/dialogue/i.test(title)) value -= 10;
      if (/signs|songs/i.test(title)) value += 5;
      if (/^(ass|ssa|subrip|srt|webvtt|text)$/i.test(codec)) value -= 3;
      if (/pgs|dvd/i.test(codec)) value += 2;
      if (track.default) value -= 1;
      return value;
    };
    matching.sort(function (a, b) {
      return score(a) - score(b) || Number(a.id) - Number(b.id);
    });
    return matching[0];
  }

  function resetSeparateWindowCompat() {
    if (mpvCompat.fullscreenTimer) {
      clearTimeout(mpvCompat.fullscreenTimer);
      mpvCompat.fullscreenTimer = null;
    }
    mpvCompat.activeKey = null;
    mpvCompat.keyStartedAt = 0;
    mpvCompat.observedKey = null;
    mpvCompat.appliedKey = null;
    mpvCompat.fullscreenKey = null;
    mpvCompat.chosenSid = null;
    // Keep the last observed track-list: it may have arrived just before the
    // player scope became available for the new playback.
  }

  // In the separate MPV window, the web UI's HTML subtitles and Skip button
  // live in the hidden main window. Ask MPV itself to show an embedded subtitle
  // track in the user's subtitle language, and make the MPV window fullscreen so
  // it covers the white WebEngine surface. Both are done once per playback.
  function applySeparateWindowCompat(context) {
    if (!isSeparateWindowMode() || !context || !context.player) return;
    var ipc = getIpc();
    if (!ipc || typeof ipc.send !== 'function') return;
    var key = context.key;
    if (mpvCompat.activeKey !== key) {
      resetSeparateWindowCompat();
      mpvCompat.activeKey = key;
      mpvCompat.keyStartedAt = Date.now();
    }
    if (!mpvCompat.observedKey) {
      mpvCompat.observedKey = key;
      try {
        ipc.send('mpv-observe-prop', 'track-list');
      } catch (error) {
        // transport may still be initialising; retry on the next tick
        mpvCompat.observedKey = null;
      }
    }
    // A track-list event from the new file normally arrives just after the
    // player route appears, but allow for one that arrived slightly earlier.
    var tracksFresh =
      mpvCompat.tracks &&
      (mpvCompat.tracksAt >= mpvCompat.keyStartedAt - 1500 ||
        Date.now() - mpvCompat.keyStartedAt > 2500);
    if (mpvCompat.appliedKey !== key && tracksFresh) {
      var track = chooseSubtitleTrack(mpvCompat.tracks, context);
      if (track && track.id != null) {
        var sid = String(track.id);
        mpvCompat.appliedKey = key;
        if (mpvCompat.chosenSid !== sid) {
          var previousSid = mpvCompat.chosenSid;
          mpvCompat.chosenSid = sid;
          try {
            // Stremio's native bridge passes this as a string to mpv; a number
            // is rejected by mpv with MPV_ERROR_PROPERTY_FORMAT.
            ipc.send('mpv-set-prop', ['sid', sid]);
          } catch (error) {
            mpvCompat.appliedKey = null;
            mpvCompat.chosenSid = previousSid;
          }
        }
      } else {
        mpvCompat.appliedKey = key;
      }
    }
    if (!mpvCompat.fullscreenKey && Number(context.player.time) > 0) {
      mpvCompat.fullscreenKey = key;
      mpvCompat.fullscreenTimer = setTimeout(function () {
        mpvCompat.fullscreenTimer = null;
        if (mpvCompat.activeKey !== key || mpvCompat.fullscreenKey !== key) return;
        try {
          ipc.send('mpv-set-prop', ['fullscreen', 'yes']);
        } catch (error) {
          // ignore a closing player
        }
      }, 1200);
    }
  }

  function pickActiveSegment(segments, timeMs) {
    if (!segments || !segments.length) return null;
    var active = segments.filter(function (segment) {
      return timeMs >= segment.startMs && timeMs < segment.endMs;
    });
    if (!active.length) return null;
    var order = { recap: 0, intro: 1, outro: 2, 'post-credits': 3 };
    active.sort(function (a, b) {
      var ao = order[a.type] == null ? 9 : order[a.type];
      var bo = order[b.type] == null ? 9 : order[b.type];
      return ao - bo;
    });
    return active[0];
  }

  // Stremio's legacy QtWebEngine shell sends mpv hwdec=yes, which makes mpv try
  // Vulkan first and can leave the embedded renderer in software decoding.
  // On Linux, VA-API works on Intel GeminiLake with the full iHD driver, so
  // rewrite the prop to vaapi. Do not touch Windows/macOS hwdec values.
  //
  // On newer Mesa/QtWebEngine builds the transparent WebEngineView can paint
  // opaque white over the embedded libmpv surface. Forcing Stremio's separate
  // MPV window (vo=opengl) avoids that overlay while keeping the web UI behind
  // it; hwDec must be on for the separate window to hardware-decode.
  function installHwdecFix() {
    if (/Win|Mac/i.test(navigator.platform || '')) return true;
    var injector = getInjector();
    if (!injector) return false;
    var ipc;
    try {
      ipc = injector.get('ipc');
    } catch (error) {
      return false;
    }
    if (!ipc || typeof ipc.send !== 'function') return false;
    if (!ipc.__sdmMpvTracksListener && typeof ipc.on === 'function') {
      ipc.on('mpv-prop-change', function (event) {
        if (event && event.name === 'track-list') {
          mpvCompat.tracks = Array.isArray(event.data) ? event.data : null;
          mpvCompat.tracksAt = Date.now();
          // A new file (or a track selection change) updates track-list; let
          // the next tick re-check it. chosenSid prevents redundant sid writes.
          if (mpvCompat.activeKey) mpvCompat.appliedKey = null;
        }
      });
      ipc.__sdmMpvTracksListener = true;
    }
    try {
      var root = injector.get('$rootScope');
      if (root) {
        if (root.mpvSeparateWindow !== true) {
          root.mpvSeparateWindow = true;
          try {
            window.localStorage.setItem('mpvSeparateWindow', 'true');
          } catch (error) {
            // storage may be unavailable
          }
        }
        if (root.hwDec !== true) {
          root.hwDec = true;
          try {
            window.localStorage.setItem('hwDec', 'true');
          } catch (error) {
            // storage may be unavailable
          }
        }
      }
    } catch (error) {
      // settings are optional; playback still works with defaults
    }
    // initShellComm() replaces ipc.send after page load. Keep wrapping the
    // current transport instead of trusting a one-time wrapper on the no-op.
    if (ipc.__sdmVaapiFix && ipc.send === ipc.__sdmVaapiWrapper) return true;
    var original = ipc.send;
    var wrapper = function (channel, args) {
      var rest = Array.prototype.slice.call(arguments, 2);
      if (
        channel === 'mpv-set-prop' &&
        args &&
        args[0] === 'hwdec' &&
        (args[1] === 'yes' || args[1] === true)
      ) {
        args = ['hwdec', 'vaapi'];
        ipc.__sdmVaapiRewrites = (ipc.__sdmVaapiRewrites || 0) + 1;
      } else if (
        channel === 'mpv-set-prop' &&
        args &&
        args[0] === 'sid' &&
        (args[1] === 'no' || args[1] === false) &&
        mpvCompat.chosenSid
      ) {
        // Stremio's web player resets mpv's sid to "no" while it prepares its
        // HTML subtitle overlay. In the separate MPV window that overlay is
        // hidden, so keep the embedded subtitle track we selected.
        args = ['sid', mpvCompat.chosenSid];
        ipc.__sdmSidRewrites = (ipc.__sdmSidRewrites || 0) + 1;
      }
      return original.apply(this, [channel, args].concat(rest));
    };
    ipc.__sdmVaapiWrapper = wrapper;
    ipc.send = wrapper;
    ipc.__sdmVaapiFix = true;
    return true;
  }

  function updateSkipIntro() {
    installHwdecFix();
    var context = getSkipContext();
    if (!context) {
      resetSeparateWindowCompat();
      hideSkipButton();
      skipState.currentKey = null;
      if (skipState.suppressUntil > Date.now()) return;
      return;
    }
    applySeparateWindowCompat(context);
    if (skipState.suppressUntil > Date.now()) {
      hideSkipButton();
      return;
    }
    if (skipState.currentKey !== context.key) {
      skipState.currentKey = context.key;
      skipState.segments = [];
      loadSkipSegments(context).then(function (segments) {
        if (skipState.currentKey === context.key) skipState.segments = segments;
      });
      hideSkipButton();
      return;
    }
    // The "next video" card also lives in the bottom-right corner; don't cover it.
    var binge = document.querySelector('.binge-group');
    if (binge && binge.offsetParent !== null) {
      hideSkipButton();
      return;
    }
    var timeMs = Number(context.player.time) || 0;
    // Stremio sometimes reports length=null while Embedded MPV is still
    // starting up; the current time is enough to decide whether to show.
    if (timeMs <= 0) {
      hideSkipButton();
      return;
    }
    var segment = pickActiveSegment(skipState.segments, timeMs);
    if (!segment) {
      hideSkipButton();
      return;
    }
    if (isSeparateWindowMode()) {
      hideSkipButton();
      autoSkipSegment(segment, context);
      return;
    }
    showSkipButton(segment, context);
  }

  function installSkipIntro() {
    if (skipState.timer) return;
    injectStyle();
    installHwdecFix();
    skipState.timer = setInterval(updateSkipIntro, 300);
    setTimeout(updateSkipIntro, 500);
  }

  function cleanupInjection() {
    document.removeEventListener('contextmenu', onContextMenu, true);
    bridgeOutbox.length = 0;
    try {
      var shellSource = ipcShell.source || window.ipc;
      if (
        ipcShell.registered &&
        shellSource &&
        typeof shellSource.removeEventListener === 'function' &&
        ipcShell.listener
      ) {
        shellSource.removeEventListener('message', ipcShell.listener);
      }
    } catch (error) {
      // the shell may already be closed
    }
    ipcShell.registered = false;
    ipcShell.listener = null;
    ipcShell.source = null;
    ipcShell.sendFn = null;
    try {
      if (shellPlayer && shellPlayer.transport && typeof shellPlayer.transport.off === 'function') {
        shellPlayer.transport.off('mpv-prop-change', handleShellProp);
      }
    } catch (error) {
      // the shell may already be closed
    }
    if (shellPlayer) shellPlayer.transport = null;
    if (skipState.timer) {
      clearInterval(skipState.timer);
      skipState.timer = null;
    }
    if (skipState.button && skipState.button.parentNode) skipState.button.parentNode.removeChild(skipState.button);
    skipState.button = null;
    if (toastEl && toastEl.parentNode) toastEl.parentNode.removeChild(toastEl);
    toastEl = null;
    removeFallbackMenu();
  }

  injectStyle();
  document.addEventListener('contextmenu', onContextMenu, true);

  window.__stremioDm = {
    version: VERSION,
    installed: true,
    _cleanup: cleanupInjection,
    extractDescriptor: extractDescriptor,
    showMenu: showMenu,
    requestDownload: requestDownload,
    openManager: openManager,
    showToast: showToast,
    hwdecFix: installHwdecFix,
    skip: {
      getContext: getSkipContext,
      update: updateSkipIntro,
      load: loadSkipSegments,
      click: skipActiveSegment,
      button: function () {
        return ensureSkipButton();
      },
      state: skipState,
    },
    __test: {
      getScope: getScope,
      findStreamItem: findStreamItem,
      parseLocalStreamUrl: parseLocalStreamUrl,
      parseMagnetInfoHash: parseMagnetInfoHash,
      isSeparateWindowMode: isSeparateWindowMode,
      autoSkipSegment: autoSkipSegment,
      chooseSubtitleTrack: chooseSubtitleTrack,
      applySeparateWindowCompat: applySeparateWindowCompat,
      resetSeparateWindowCompat: resetSeparateWindowCompat,
      mpvCompat: mpvCompat,
    },
  };

  installSkipIntro();
})();
