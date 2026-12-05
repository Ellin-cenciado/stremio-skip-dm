#!/usr/bin/env node
'use strict';

// Development helper: inspect the live Stremio page through the QtWebEngine
// DevTools protocol. Not part of the runtime.

const port = Number(process.argv[2] || 9222);

async function main() {
  const targets = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json());
  const page = targets.find((target) => target.type === 'page' && /strem/i.test(`${target.url} ${target.title}`)) || targets.find((target) => target.type === 'page');
  if (!page) throw new Error('No page target found');
  console.log('TARGET', page.title, page.url);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const expression = process.argv[3] || `(() => {
    const rows = Array.from(document.querySelectorAll('li.stream'));
    const sample = rows.slice(0, 5).map((li) => {
      let scope = null;
      let item = null;
      let error = null;
      try { scope = angular.element(li).scope(); item = scope && scope.streamItem; } catch (e) { error = String(e); }
      return {
        text: (li.innerText || '').slice(0, 180),
        hasScope: Boolean(scope),
        hasItem: Boolean(item),
        itemKeys: item ? Object.keys(item) : null,
        streamKeys: item && item.stream ? Object.keys(item.stream) : null,
        stream: item && item.stream ? {
          infoHash: item.stream.infoHash,
          fileIdx: item.stream.fileIdx,
          fileMustInclude: item.stream.fileMustInclude,
          url: item.stream.url,
          ytId: item.stream.ytId,
          externalUrl: item.stream.externalUrl,
          title: item.stream.title,
          description: item.stream.description,
          behaviorHints: item.stream.behaviorHints,
        } : null,
        error,
      };
    });
    let stateName = null;
    try { stateName = angular.element(document.body).injector().get('$state').current.name; } catch (e) {}
    return {
      title: document.title,
      url: location.href,
      state: stateName,
      angular: typeof angular,
      streamRows: rows.length,
      downloadButton: Boolean(window.__stremioDm && window.__stremioDm.installed),
      sample,
    };
  })()`;

  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  console.log(JSON.stringify(result.result && result.result.value, null, 2));
  ws.close();
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
