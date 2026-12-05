#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { CdpConnection } = require('../src/injector');

const logger = { debug() {}, info() {}, warn() {}, error() {} };

(async () => {
  const port = Number(process.argv[2] || 9222);
  const out = process.argv[3] || '/tmp/opencode/page.png';
  const targets = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json());
  const page = targets.find((target) => target.type === 'page');
  if (!page) throw new Error('No page target found');
  const connection = new CdpConnection(page.webSocketDebuggerUrl, logger);
  await connection.connect();
  await connection.send('Page.enable');
  const result = await connection.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, 20000);
  fs.writeFileSync(out, Buffer.from(result.data, 'base64'));
  console.log(out, fs.statSync(out).size, page.url.slice(0, 100));
  connection.close();
})().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
