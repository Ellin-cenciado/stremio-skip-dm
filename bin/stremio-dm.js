#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const { paths, loadConfig, saveConfig, daemonUrl, ensureDirs } = require('../src/config');
const { createLogger } = require('../src/logger');
const { ensureDaemon, isDaemonUp, readPid, processAlive } = require('../src/daemon-control');
const { ServerLocator, discoverServers } = require('../src/stremio-client');
const { DownloadManager } = require('../src/download-manager');
const { createServer } = require('../src/server');
const { Injector } = require('../src/injector');
const { selectFileIndices, matchFile, formatBytes, formatSpeed, formatDuration, cleanTitle, openExternal } = require('../src/util');

const VERSION = require('../package.json').version;

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const color = {
  reset: useColor ? '\u001b[0m' : '',
  bold: useColor ? '\u001b[1m' : '',
  dim: useColor ? '\u001b[2m' : '',
  red: useColor ? '\u001b[31m' : '',
  green: useColor ? '\u001b[32m' : '',
  yellow: useColor ? '\u001b[33m' : '',
  blue: useColor ? '\u001b[34m' : '',
  magenta: useColor ? '\u001b[35m' : '',
  cyan: useColor ? '\u001b[36m' : '',
};

function parseArgv(argv) {
  const command = argv[0] && !argv[0].startsWith('-') ? argv.shift() : 'help';
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    let key = arg.slice(2);
    let value = true;
    const equals = key.indexOf('=');
    if (equals !== -1) {
      value = key.slice(equals + 1);
      key = key.slice(0, equals);
    } else if (argv[index + 1] && !argv[index + 1].startsWith('--')) {
      value = argv[index + 1];
      index += 1;
    }
    if (key === 'file') {
      flags.file = [].concat(flags.file || [], value);
    } else if (key === 'header') {
      flags.header = [].concat(flags.header || [], value);
    } else if (key === 'no-open' || key === 'no-wait') {
      flags[key.slice(3)] = false;
    } else {
      flags[key] = value;
    }
  }
  return { command, positional, flags };
}

function configFromFlags(flags) {
  const overrides = {};
  if (flags.port != null) overrides.port = Number(flags.port);
  if (flags.server != null) overrides.serverUrl = flags.server === 'auto' ? null : String(flags.server);
  if (flags.dir != null) overrides.downloadDir = String(flags.dir);
  if (flags['debug-port'] != null) overrides.debugPort = Number(flags['debug-port']);
  if (flags.concurrency != null) overrides.concurrency = Number(flags.concurrency);
  if (flags['qt-platform'] != null) overrides.stremioPlatform = String(flags['qt-platform']);
  if (flags.backend != null && flags.backend !== true) overrides.backend = String(flags.backend).toLowerCase();
  return loadConfig(overrides);
}

async function api(config, pathname, { method = 'GET', body, timeout = 120_000 } = {}) {
  const url = `${daemonUrl(config)}${pathname}`;
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    throw new Error(`Cannot reach the download manager at ${daemonUrl(config)}: ${error.message}`);
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) throw new Error((data && (data.error || data.message)) || `HTTP ${response.status}: ${text.slice(0, 300)}`);
  return data;
}

function statusColor(status) {
  if (status === 'completed') return color.green;
  if (status === 'error') return color.red;
  if (status === 'paused') return color.yellow;
  if (status === 'downloading') return color.cyan;
  if (status === 'queued') return color.blue;
  return color.dim;
}

function progressText(job) {
  if (job.status === 'completed') return '100%';
  if (!job.totalBytes) return job.downloadedBytes ? formatBytes(job.downloadedBytes) : '—';
  return `${Math.min(100, (job.downloadedBytes / job.totalBytes) * 100).toFixed(1)}%`;
}

function shortId(id) {
  return String(id || '').slice(0, 8);
}

function printJobs(jobs, { json = false } = {}) {
  if (json) {
    process.stdout.write(`${JSON.stringify(jobs, null, 2)}\n`);
    return;
  }
  if (!jobs.length) {
    console.log(`${color.dim}No downloads yet. Right-click a stream in Stremio, or run: stremio-dm add <magnet|url>${color.reset}`);
    return;
  }
  const header = ['ID', 'STATUS', 'PROGRESS', 'SIZE', 'SPEED', 'ETA', 'NAME'];
  const rows = jobs.map((job) => [
    shortId(job.id),
    `${statusColor(job.status)}${job.status}${color.reset}`,
    progressText(job),
    job.totalBytes ? formatBytes(job.totalBytes) : formatBytes(job.downloadedBytes),
    job.status === 'downloading' ? formatSpeed(job.speedBps) : '—',
    job.status === 'downloading' ? formatDuration(job.etaSec) : '—',
    String(job.displayName || job.fileName || '').slice(0, 64),
  ]);
  const widths = header.map((title, index) => Math.max(title.length, ...rows.map((row) => stripAnsi(row[index]).length)));
  const line = (cells) => cells.map((cell, index) => cell + ' '.repeat(Math.max(0, widths[index] - stripAnsi(cell).length))).join('  ');
  console.log(color.bold + line(header) + color.reset);
  for (const row of rows) console.log(line(row));
  for (const job of jobs) {
    if (job.error) console.log(`${color.red}!${color.reset} ${shortId(job.id)} ${job.error}`);
  }
}

function stripAnsi(value) {
  return String(value).replace(/\u001b\[[0-9;]*m/g, '');
}

async function resolveJobId(config, idOrPrefix) {
  if (!idOrPrefix) throw new Error('A job id (or id prefix) is required');
  const state = await api(config, '/api/state');
  const jobs = state.jobs || [];
  const exact = jobs.find((job) => job.id === idOrPrefix);
  if (exact) return exact.id;
  const matches = jobs.filter((job) => job.id.startsWith(idOrPrefix));
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) throw new Error(`Ambiguous job id prefix "${idOrPrefix}" (${matches.length} matches)`);
  throw new Error(`No download found with id "${idOrPrefix}"`);
}

function pickIndices(files, flags) {
  if (flags.all) return files.map((file) => file.idx);
  const requested = [].concat(flags.file || []).filter((value) => value !== true && value !== 'true');
  if (requested.length) {
    const indices = new Set();
    for (const value of requested) {
      if (/^\d+$/.test(String(value))) {
        const idx = Number(value);
        if (!files.some((file) => file.idx === idx)) throw new Error(`No file with index ${idx}`);
        indices.add(idx);
        continue;
      }
      const matches = files.filter((file) => matchFile(file, value));
      if (!matches.length) throw new Error(`No file matches "${value}"`);
      for (const file of matches) indices.add(file.idx);
    }
    return [...indices];
  }
  return selectFileIndices(files, {});
}

function printFiles(files) {
  const header = ['#', 'SIZE', 'NAME'];
  const rows = files.map((file) => [String(file.idx), formatBytes(file.length), file.path || file.name]);
  const widths = header.map((title, index) => Math.max(title.length, ...rows.map((row) => row[index].length)));
  const line = (cells) => cells.map((cell, index) => cell + ' '.repeat(Math.max(0, widths[index] - cell.length))).join('  ');
  console.log(color.bold + line(header) + color.reset);
  for (const row of rows) console.log(line(row));
}

function notify(title, body) {
  if (process.platform === 'win32') return;
  try {
    spawn('notify-send', ['--app-name=Stremio Download Manager', title, body], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } catch {
    // ignore
  }
}

function openUrl(url) {
  openExternal(url);
}

function printHelp() {
  console.log(`${color.bold}Stremio Download Manager${color.reset} v${VERSION}

Usage: stremio-dm <command> [options]

Commands:
  launch              Start Stremio with the right-click Download button
  restart --yes       Restart Stremio to enable the button
  serve               Run the download daemon in the foreground
  inject              Run the DevTools injector in the foreground
  open                Open the download dashboard
  add <source>        Add a magnet, info hash, .torrent file, or URL
  list                List downloads
  status              Show daemon and bridge status
  pause <id>          Pause a download
  resume <id>         Resume a download
  cancel <id>         Cancel a download
  retry <id>          Retry a failed download
  rm <id>             Remove a download from the list
  clear               Remove completed/failed entries
  files <source>      List files in a magnet or .torrent
  servers             List detected Stremio streaming servers
  doctor              Diagnose the installation
  install             Install the CLI and desktop shortcuts
  uninstall           Remove the CLI and desktop shortcuts

Options:
  --port <n>          Download daemon port (default 8790)
  --server <url>      Pin a Stremio streaming server (e.g. http://127.0.0.1:11472)
  --dir <path>        Download directory
  --debug-port <n>    Preferred DevTools port (default 9222)
  --restart-if-needed Restart Stremio only when it runs without the bridge
  --qt-platform <p>   Stremio Qt platform: auto (default), xcb, or wayland (Linux)
  --backend <b>       Stremio install: auto (default), native, or flatpak (Linux)
  --file <idx|name>   Select a torrent file (repeatable; add)
  --all               Add all files (add)
  --name <text>       Display / output name
  --out <path>        Destination directory for this download
  --delete-file       Also delete the media file (rm)
  --json              Machine-readable output
  --yes               Do not ask for confirmation (restart)
  --open              Open the dashboard after starting
  --no-open           Do not open the dashboard
`);
}

async function cmdServe(positional, flags) {
  const config = configFromFlags(flags);
  ensureDirs();
  const logger = createLogger({ file: paths.logFile, label: 'daemon' });
  const locator = new ServerLocator(config, logger);
  const manager = new DownloadManager({
    config,
    locator,
    logger,
    statePath: paths.stateFile,
  });
  await manager.init();
  try {
    await locator.get();
  } catch (error) {
    logger.warn(`Stremio streaming server not found yet: ${error.message}`);
  }
  const { server } = createServer({ manager, locator, config, logger });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  }).catch((error) => {
    if (error.code === 'EADDRINUSE') {
      throw new Error(`Port ${config.port} is already in use. Start with --port <other-port> or stop the other process.`);
    }
    throw error;
  });

  fs.writeFileSync(paths.pidFile, `${process.pid}\n`, { mode: 0o600 });
  const url = daemonUrl(config);
  logger.info(`Download manager listening on ${url}`);
  logger.info(`Download directory: ${config.downloadDir}`);
  if (flags.open === true) {
    setTimeout(() => openUrl(url), 400);
  }
  const shutdown = async (signal) => {
    logger.info(`Received ${signal}, shutting down`);
    manager.stop();
    server.close(() => {
      try {
        if (Number(fs.readFileSync(paths.pidFile, 'utf8').trim()) === process.pid) fs.rmSync(paths.pidFile, { force: true });
      } catch {
        // ignore
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return new Promise(() => {});
}

async function cmdInject(flags) {
  const config = configFromFlags(flags);
  const storedDebug = require('../src/launcher').readDebugInfo() || {};
  const port = Number(flags.port) || storedDebug.port || config.debugPort;
  const protocol =
    flags.protocol === 'webkit' || flags.protocol === 'cdp' ? flags.protocol : storedDebug.protocol || 'auto';
  const daemon = flags.daemon || daemonUrl(config);
  const userscript = fs.readFileSync(paths.userscriptFile, 'utf8');
  const logger = createLogger({ file: paths.injectorLogFile, label: 'injector' });
  const injector = new Injector({ port, daemonUrl: daemon, userscript, logger, protocol });
  fs.writeFileSync(paths.injectorPidFile, `${process.pid}\n`, { mode: 0o600 });
  logger.info(`Injector starting (pid ${process.pid})`);
  injector.start();
  const shutdown = (signal) => {
    logger.info(`Received ${signal}, stopping injector`);
    injector.stop();
    try {
      if (Number(fs.readFileSync(paths.injectorPidFile, 'utf8').trim()) === process.pid) fs.rmSync(paths.injectorPidFile, { force: true });
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return new Promise(() => {});
}

async function cmdLaunch(positional, flags) {
  const config = configFromFlags(flags);
  if (flags['qt-platform'] && flags['qt-platform'] !== 'auto') {
    const stored = loadConfig();
    stored.stremioPlatform = String(flags['qt-platform']);
    saveConfig(stored);
  }
  if (flags.backend != null && flags.backend !== true) {
    const stored = loadConfig();
    stored.backend = String(flags.backend).toLowerCase();
    saveConfig(stored);
  }
  const logger = createLogger({ file: paths.logFile, label: 'launch', mirror: Boolean(process.stdout.isTTY) });
  const launcher = require('../src/launcher');
  try {
    const result = await launcher.launch({
      config,
      logger,
      restart: Boolean(flags.restart),
      restartIfNeeded: flags['restart-if-needed'] === true,
      wait: flags.wait !== false,
    });
    console.log(`${color.green}✓${color.reset} ${result.message}`);
    if (result.backend === 'flatpak') {
      console.log(`  Backend: ${color.cyan}Flatpak ${result.flatpakAppId || ''}${result.engine ? ` (${result.engine})` : ''}${color.reset}`);
    }
    console.log(`  DevTools bridge: ${color.cyan}127.0.0.1:${result.debugPort}${color.reset}`);
    console.log(`  Download manager: ${color.cyan}${result.daemon}${color.reset}`);
    console.log(`  ${color.dim}Right-click any stream in Stremio and choose "Download".${color.reset}`);
    if (flags.open) openUrl(result.daemon);
    return result;
  } catch (error) {
    console.error(`${color.red}✗${color.reset} ${error.message}`);
    notify('Stremio Download Manager', error.message);
    process.exitCode = 1;
    return null;
  }
}

async function cmdRestart(flags) {
  if (!flags.yes) {
    if (!process.stdin.isTTY) throw new Error('Use --yes to confirm restarting Stremio');
    const readline = require('node:readline/promises');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('Restart Stremio and close the current window? [y/N] ');
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      console.log('Canceled.');
      return;
    }
  }
  return cmdLaunch({}, { ...flags, restart: true });
}

async function cmdAdd(positional, flags) {
  const config = configFromFlags(flags);
  const source = positional[0];
  if (!source) throw new Error('Usage: stremio-dm add <magnet|infohash|.torrent|url>');
  await ensureDaemon(config);

  const out = flags.out ? path.resolve(flags.out) : undefined;
  const isUrl = /^https?:\/\//i.test(source);
  if (isUrl) {
    const headers = {};
    for (const header of [].concat(flags.header || [])) {
      const separator = String(header).indexOf(':');
      if (separator > 0) headers[String(header).slice(0, separator).trim()] = String(header).slice(separator + 1).trim();
    }
    const job = await api(config, '/api/jobs', {
      method: 'POST',
      body: {
        url: source,
        name: flags.name || undefined,
        out,
        headers: Object.keys(headers).length ? headers : undefined,
      },
      timeout: 180_000,
    });
    if (flags.json) console.log(JSON.stringify(job, null, 2));
    else {
      console.log(`${color.green}✓${color.reset} Added ${shortId(job.job.id)} ${job.job.displayName}`);
      console.log(`  ${job.job.savePath}`);
    }
    return;
  }

  let body;
  if (fs.existsSync(source) && source.toLowerCase().endsWith('.torrent')) {
    const buffer = fs.readFileSync(source);
    body = { torrentBase64: buffer.toString('base64'), torrentName: path.basename(source) };
  } else {
    body = { source };
  }

  const inspected = await api(config, '/api/inspect', { method: 'POST', body });
  if (!inspected || !inspected.files || !inspected.files.length) throw new Error('No files found in this torrent');
  const indices = pickIndices(inspected.files, flags);
  if (!indices.length) throw new Error('No files selected');
  if (!flags.json) {
    console.log(`${color.bold}${inspected.name}${color.reset} ${color.dim}${inspected.infoHash}${color.reset}`);
    printFiles(inspected.files.filter((file) => indices.includes(file.idx)));
    console.log('');
  }
  const jobBody = {
    uploadId: inspected.uploadId || undefined,
    source: inspected.uploadId ? undefined : source,
    fileIdxs: indices,
    out,
    title: flags.name || undefined,
  };
  const result = await api(config, '/api/jobs', { method: 'POST', body: jobBody, timeout: 180_000 });
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const jobs = result.jobs || [result.job];
  for (const job of jobs) {
    console.log(`${color.green}✓${color.reset} Added ${shortId(job.id)} ${job.displayName}`);
    console.log(`  ${color.dim}${job.savePath}${color.reset}`);
  }
  openUrl(daemonUrl(config));
}

async function cmdList(flags) {
  const config = configFromFlags(flags);
  await ensureDaemon(config);
  const state = await api(config, '/api/state');
  printJobs(state.jobs || [], { json: Boolean(flags.json) });
}

async function cmdStatus(flags) {
  const config = configFromFlags(flags);
  const up = await isDaemonUp(config, 800);
  let health = null;
  let bridge = null;
  if (up) {
    try {
      await api(config, '/api/locator/refresh', { method: 'POST', timeout: 10_000 });
      health = await api(config, '/api/health');
      bridge = await api(config, '/api/bridge');
    } catch {
      // ignore
    }
  }
  if (flags.json) {
    console.log(JSON.stringify({ daemon: { up, url: daemonUrl(config), health }, bridge }, null, 2));
    return;
  }
  console.log(`${color.bold}Daemon${color.reset}     ${up ? color.green + 'running' : color.red + 'stopped'}${color.reset} ${color.dim}${daemonUrl(config)}${color.reset}`);
  if (health) {
    const s = health.summary || {};
    console.log(`  ${s.active || 0} active, ${s.queued || 0} queued, ${s.completed || 0} completed, ${s.failed || 0} failed · ${formatSpeed(s.speedBps || 0)}`);
    if (health.server) console.log(`  Stremio server: ${health.server.baseUrl} (${health.server.kind})`);
  }
  if (bridge) {
    console.log(`${color.bold}Bridge${color.reset}     ${bridge.debugUp ? color.green + 'open' : color.red + 'not connected'}${color.reset} on 127.0.0.1:${bridge.debugPort || '?'}`);
    console.log(`${color.bold}Injector${color.reset}   ${bridge.injectorRunning ? color.green + 'running' : color.yellow + 'stopped'}${color.reset}${bridge.injectorPid ? ` (pid ${bridge.injectorPid})` : ''}`);
    console.log(`${color.bold}Stremio${color.reset}    ${bridge.running ? color.green + 'running' : color.dim + 'not running'}${color.reset}${bridge.stremioRunning && bridge.stremioRunning.length ? ` (${bridge.stremioRunning.map((p) => `${p.pid}${p.kind === 'flatpak' ? ' · flatpak' : ''}${p.qtPlatform ? ` · ${p.qtPlatform}` : ''}`).join(', ')})` : ''}`);
    if (!bridge.debugUp && bridge.running) console.log(`  ${color.yellow}Stremio was not started by stremio-dm launch. Run "stremio-dm restart --yes" to enable the button.${color.reset}`);
    if (bridge.injectorLogTail) console.log(`${color.dim}${bridge.injectorLogTail.trim()}${color.reset}`);
  }
}

async function cmdJobAction(action, positional, flags) {
  const config = configFromFlags(flags);
  if (!positional[0]) throw new Error(`Usage: stremio-dm ${action} <id>`);
  await ensureDaemon(config);
  const id = positional[0] === 'all' ? 'all' : await resolveJobId(config, positional[0]);
  if (id === 'all') {
    const state = await api(config, '/api/state');
    for (const job of state.jobs || []) {
      if (action === 'resume' && job.status !== 'paused' && job.status !== 'error') continue;
      if (action === 'pause' && job.status !== 'downloading' && job.status !== 'queued') continue;
      try {
        await api(config, `/api/jobs/${job.id}/${action}`, { method: 'POST' });
        console.log(`${action} ${shortId(job.id)}`);
      } catch (error) {
        console.log(`${color.yellow}skip${color.reset} ${shortId(job.id)} ${error.message}`);
      }
    }
    return;
  }
  if (action === 'rm') {
    const deleteFile = Boolean(flags['delete-file']);
    const result = await api(config, `/api/jobs/${id}?deleteFile=${deleteFile ? 1 : 0}`, { method: 'DELETE' });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`${color.green}✓${color.reset} Removed ${shortId(id)}${deleteFile ? ' and its file' : ''}`);
    return;
  }
  const result = await api(config, `/api/jobs/${id}/${action}`, { method: 'POST' });
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`${color.green}✓${color.reset} ${action} ${shortId(id)} → ${result.job.status}`);
}

async function cmdClear(flags) {
  const config = configFromFlags(flags);
  await ensureDaemon(config);
  const result = await api(config, '/api/jobs/clear', { method: 'POST' });
  console.log(`${color.green}✓${color.reset} Removed ${result.removed} entries`);
}

async function cmdFiles(positional, flags) {
  const config = configFromFlags(flags);
  const source = positional[0];
  if (!source) throw new Error('Usage: stremio-dm files <magnet|infohash|.torrent>');
  await ensureDaemon(config);
  let body;
  if (fs.existsSync(source) && source.toLowerCase().endsWith('.torrent')) {
    body = { torrentBase64: fs.readFileSync(source).toString('base64'), torrentName: path.basename(source) };
  } else {
    body = { source };
  }
  const info = await api(config, '/api/inspect', { method: 'POST', body, timeout: 180_000 });
  if (flags.json) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }
  console.log(`${color.bold}${info.name}${color.reset} ${color.dim}${info.infoHash}${color.reset}`);
  printFiles(info.files || []);
}

async function cmdServers(flags) {
  const config = configFromFlags(flags);
  const servers = await discoverServers();
  if (!servers.length) {
    console.log(`${color.yellow}No Stremio streaming servers found on 127.0.0.1:11470-11490.${color.reset}`);
    return;
  }
  if (flags.json) {
    console.log(JSON.stringify(servers.map(({ settings, ...entry }) => entry), null, 2));
    return;
  }
  for (const server of servers) {
    console.log(
      `${server.baseUrl}  ${color.dim}${(server.kind || 'unknown').padEnd(8)} v${server.version || '?'} pid ${server.pid || '?'}${color.reset}`,
    );
  }
  const preferred = servers.find((server) => server.kind === 'native') || servers[0];
  console.log(`\n${color.dim}Selected:${color.reset} ${preferred.baseUrl} (${preferred.kind})`);
}

async function cmdDoctor(flags) {
  const config = configFromFlags(flags);
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  add('Node.js >= 22', Number(process.versions.node.split('.')[0]) >= 22, process.version);
  const launcherModule = require('../src/launcher');
  const backend = launcherModule.resolveBackend(config);
  if (backend && backend.kind === 'flatpak') {
    add(
      'Stremio install',
      Boolean(backend.flatpak),
      backend.flatpak
        ? `Flatpak ${backend.appId} ${backend.version || ''} (${backend.engine})`.trim()
        : `Flatpak ${backend.appId} not installed (flatpak install flathub ${backend.appId})`,
    );
  } else if (backend && backend.binary) {
    add('Stremio install', true, backend.kind === 'windows' ? backend.binary : `native ${backend.binary}`);
  } else {
    add(
      'Stremio install',
      false,
      `not found (tried native: ${launcherModule.STREMIO_BINARY_CANDIDATES.join(', ')}; ` +
        `flatpak: ${launcherModule.FLATPAK_APP_ID})`,
    );
  }
  const servers = await discoverServers();
  add('Stremio streaming server', servers.length > 0, servers.map((s) => `${s.baseUrl} (${s.kind}, v${s.version})`).join(', ') || 'none found');
  const daemonUp = await isDaemonUp(config, 800);
  add('Download daemon', daemonUp, daemonUrl(config));
  if (daemonUp) {
    try {
      const bridge = await api(config, '/api/bridge');
      add('DevTools bridge', Boolean(bridge.debugUp), bridge.debugUp ? `127.0.0.1:${bridge.debugPort}` : 'not open');
      add('Injector', Boolean(bridge.injectorRunning), bridge.injectorRunning ? `pid ${bridge.injectorPid}` : 'not running');
      add(
        'Stremio process',
        Boolean(bridge.running),
        (bridge.stremioRunning || [])
          .map((p) => `${p.pid} (${p.kind}${p.qtPlatform ? `, ${p.qtPlatform}` : ''})`)
          .join(', ') || 'not running',
      );
    } catch (error) {
      add('Bridge status', false, error.message);
    }
  }
  for (const check of checks) {
    console.log(`${check.ok ? color.green + '✓' : color.red + '✗'}${color.reset} ${check.name.padEnd(28)} ${color.dim}${check.detail}${color.reset}`);
  }
  const failed = checks.filter((check) => !check.ok);
  console.log('');
  if (failed.length) {
    console.log(`${color.yellow}${failed.length} check(s) need attention.${color.reset} Try: ${color.cyan}stremio-dm restart --yes${color.reset}`);
    process.exitCode = 1;
  } else {
    console.log(`${color.green}Everything looks good. Right-click a stream in Stremio and choose Download.${color.reset}`);
  }
}

function cmdInstall(flags) {
  if (process.platform === 'win32') {
    const script = path.join(paths.root, 'scripts', 'install-windows.ps1');
    if (!fs.existsSync(script)) throw new Error(`Installer not found: ${script}`);
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      stdio: 'inherit',
      windowsHide: false,
    });
    return new Promise((resolve) => {
      child.on('exit', (code) => {
        process.exitCode = code || 0;
        resolve();
      });
    });
  }
  const config = configFromFlags(flags);
  ensureDirs();
  fs.mkdirSync(paths.localBinDir, { recursive: true });
  const link = path.join(paths.localBinDir, 'stremio-dm');
  try {
    fs.rmSync(link, { force: true });
  } catch {
    // ignore
  }
  fs.symlinkSync(paths.binFile, link);
  fs.chmodSync(paths.binFile, 0o755);

  fs.mkdirSync(paths.applicationsDir, { recursive: true });
  fs.mkdirSync(paths.iconsDir, { recursive: true });
  const iconSource = path.join(paths.root, 'assets', 'icon.svg');
  const iconTarget = path.join(paths.iconsDir, 'stremio-dm.svg');
  if (fs.existsSync(iconSource)) fs.copyFileSync(iconSource, iconTarget);

  const template = fs.readFileSync(path.join(paths.root, 'desktop', 'stremio-with-button.desktop'), 'utf8');
  const exec = `${link} launch`;
  // For the Flatpak build, shadow Flatpak's own exported launcher
  // (com.stremio.Stremio.desktop in the exports dir) with a user-local entry
  // of the same name so the normal Stremio icon launches the bridge.
  // ~/.local/share/applications takes precedence over the exports dir.
  const backend = require('../src/launcher').resolveBackend(config);
  const isFlatpak = Boolean(backend && backend.kind === 'flatpak');
  const entry = template
    .replace(/@EXEC_RESTART@/g, `${link} restart --yes`)
    .replace(/@EXEC@/g, exec)
    .replace(/@ICON@/g, 'stremio-dm')
    .replace(/@WMCLASS@/g, isFlatpak ? backend.appId : 'stremio');
  const desktopFile = path.join(
    paths.applicationsDir,
    isFlatpak ? 'com.stremio.Stremio.desktop' : 'smartcode-stremio.desktop',
  );
  fs.writeFileSync(desktopFile, entry, { mode: 0o644 });

  const managerTemplate = fs.readFileSync(path.join(paths.root, 'desktop', 'stremio-dm.desktop'), 'utf8');
  const managerEntry = managerTemplate.replace(/@EXEC@/g, `${link} open`).replace(/@ICON@/g, 'stremio-dm');
  fs.writeFileSync(path.join(paths.applicationsDir, 'stremio-dm.desktop'), managerEntry, { mode: 0o644 });

  try {
    spawn('update-desktop-database', [paths.applicationsDir], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    // ignore
  }
  try {
    spawn('gtk-update-icon-cache', ['-f', '-t', path.join(paths.dataHome, 'icons', 'hicolor')], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } catch {
    // ignore
  }
  console.log(`${color.green}✓${color.reset} Installed ${link}`);
  console.log(`  Desktop: ${desktopFile}`);
  console.log(`  Dashboard: ${path.join(paths.applicationsDir, 'stremio-dm.desktop')}`);
  console.log(`  ${color.dim}Start Stremio from the "Stremio" launcher (now points to stremio-dm launch).${color.reset}`);
}

function cmdUninstall(flags) {
  if (process.platform === 'win32') {
    const script = path.join(paths.root, 'scripts', 'uninstall-windows.ps1');
    if (!fs.existsSync(script)) throw new Error(`Uninstaller not found: ${script}`);
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script];
    if (flags.purge) args.push('-Purge');
    const child = spawn('powershell.exe', args, { stdio: 'inherit', windowsHide: false });
    return new Promise((resolve) => {
      child.on('exit', (code) => {
        process.exitCode = code || 0;
        resolve();
      });
    });
  }
  const link = path.join(paths.localBinDir, 'stremio-dm');
  try {
    fs.rmSync(link, { force: true });
  } catch {
    // ignore
  }
  for (const name of ['smartcode-stremio.desktop', 'com.stremio.Stremio.desktop', 'stremio-dm.desktop']) {
    try {
      fs.rmSync(path.join(paths.applicationsDir, name), { force: true });
    } catch {
      // ignore
    }
  }
  try {
    fs.rmSync(path.join(paths.iconsDir, 'stremio-dm.svg'), { force: true });
  } catch {
    // ignore
  }
  try {
    require('../src/launcher').stopInjector();
  } catch {
    // ignore
  }
  try {
    const pid = readPid(paths.pidFile);
    if (pid && processAlive(pid)) process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }
  if (flags.purge) {
    fs.rmSync(paths.stateDir, { recursive: true, force: true });
    fs.rmSync(paths.configDir, { recursive: true, force: true });
    console.log(`${color.green}✓${color.reset} Removed program, state and configuration`);
  } else {
    console.log(`${color.green}✓${color.reset} Removed launchers. Downloads and state in ${paths.stateDir} were kept.`);
  }
}

async function main() {
  const { command, positional, flags } = parseArgv(process.argv.slice(2));
  if (flags.debug) process.env.SDM_DEBUG = '1';
  if (flags.port) process.env.SDM_PORT = String(flags.port);
  if (command === 'help' || flags.help) return printHelp();
  if (flags.version) return console.log(VERSION);

  switch (command) {
    case 'serve':
      return cmdServe(positional, flags);
    case 'inject':
      return cmdInject(flags);
    case 'launch':
      return cmdLaunch(positional, flags);
    case 'restart':
      return cmdRestart(flags);
    case 'open': {
      const config = configFromFlags(flags);
      await ensureDaemon(config);
      openUrl(daemonUrl(config));
      return console.log(`${color.green}✓${color.reset} Opening ${daemonUrl(config)}`);
    }
    case 'add':
      return cmdAdd(positional, flags);
    case 'list':
    case 'ls':
      return cmdList(flags);
    case 'status':
      return cmdStatus(flags);
    case 'pause':
    case 'resume':
    case 'cancel':
    case 'retry':
      return cmdJobAction(command, positional, flags);
    case 'rm':
    case 'remove':
      return cmdJobAction('rm', positional, flags);
    case 'clear':
      return cmdClear(flags);
    case 'files':
      return cmdFiles(positional, flags);
    case 'servers':
      return cmdServers(flags);
    case 'doctor':
      return cmdDoctor(flags);
    case 'install':
      return cmdInstall(flags);
    case 'uninstall':
      return cmdUninstall(flags);
    case 'version':
    case '--version':
      return console.log(VERSION);
    default:
      console.error(`Unknown command: ${command}\n`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`${color.red}${error.message}${color.reset}`);
  if (process.env.SDM_DEBUG) console.error(error.stack);
  process.exitCode = process.exitCode || 1;
});
