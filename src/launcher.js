'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { paths, daemonUrl, readJson, writeJsonAtomic } = require('./config');
const { ensureDaemon, spawnDetached, readPid, processAlive, stopPid, tailFile } = require('./daemon-control');

const STREMIO_BINARY_CANDIDATES = ['/usr/bin/stremio', '/opt/stremio/stremio'];
const DEBUG_PORT_RANGE = { start: 9222, end: 9299 };

function executableName(cmdline) {
  if (!cmdline || !cmdline.length) return '';
  return path.basename(cmdline[0] || '');
}

function readCmdline(pid) {
  try {
    return fs
      .readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      .split('\0')
      .filter(Boolean);
  } catch {
    return [];
  }
}

function findStremioProcesses() {
  const results = [];
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry));
  } catch {
    return results;
  }
  for (const pidText of pids) {
    const pid = Number(pidText);
    if (pid === process.pid) continue;
    const cmdline = readCmdline(pid);
    const name = executableName(cmdline);
    if (name !== 'stremio') continue;
    if (cmdline.some((arg) => /server\.js|stremio-service|stremio-runtime/.test(arg))) continue;
    const joined = cmdline.join(' ');
    const kind = /\/app\//.test(joined) ? 'flatpak' : 'native';
    let debugPort = null;
    let qtPlatform = null;
    try {
      const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      const entry = environ.find((item) => item.startsWith('QTWEBENGINE_REMOTE_DEBUGGING='));
      if (entry) {
        const value = entry.split('=').slice(1).join('=');
        const match = /(?:^|:)(\d+)$/.exec(value);
        if (match) debugPort = Number(match[1]);
      }
      const platformEntry = environ.find((item) => item.startsWith('QT_QPA_PLATFORM='));
      if (platformEntry) qtPlatform = platformEntry.split('=').slice(1).join('=') || 'auto';
    } catch {
      // ignore
    }
    results.push({ pid, kind, cmdline: joined, debugPort, qtPlatform });
  }
  return results;
}

function findNativeHelperProcesses() {
  const results = [];
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry));
  } catch {
    return results;
  }
  for (const pidText of pids) {
    const pid = Number(pidText);
    if (pid === process.pid) continue;
    const cmdline = readCmdline(pid);
    const joined = cmdline.join(' ');
    if (!joined) continue;
    if (/\/opt\/stremio\/node(?:\s|$)/.test(joined) && /\/opt\/stremio\/server\.js/.test(joined)) {
      results.push({ pid, kind: 'server', cmdline: joined });
      continue;
    }
    if (/QtWebEngineProcess/.test(joined) && /--application-name=Stremio/.test(joined)) {
      results.push({ pid, kind: 'webengine', cmdline: joined });
    }
  }
  return results;
}

function isStremioDebugInfo(data) {
  if (!data) return false;
  const text = JSON.stringify(data);
  return /stremio/i.test(text) || (/QtWebEngine/i.test(text) && /Stremio/i.test(`${data.Browser || ''} ${data['User-Agent'] || ''}`));
}

async function probeDebugPort(port, timeoutMs = 1500) {
  if (!port) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return { port, version: data, stremio: isStremioDebugInfo(data) };
  } catch {
    return null;
  }
}

async function scanDebugPorts({ start = DEBUG_PORT_RANGE.start, end = DEBUG_PORT_RANGE.end } = {}) {
  const ports = [];
  for (let port = start; port <= end; port += 1) ports.push(port);
  const probes = await Promise.all(ports.map((port) => probeDebugPort(port, 700)));
  return probes.filter((probe) => probe && probe.stremio);
}

async function findExistingDebug() {
  // Probe the known/stored ports first. The app can be very busy while
  // software-decoding a video, so a 350 ms scan can miss a healthy port.
  const candidates = new Set();
  const info = readDebugInfo();
  if (info && info.port) candidates.add(Number(info.port));
  for (const entry of findStremioProcesses()) {
    if (entry.debugPort) candidates.add(entry.debugPort);
  }
  for (const port of candidates) {
    if (!Number.isInteger(port)) continue;
    const probe = await probeDebugPort(port, 2000);
    if (probe && probe.stremio) return [probe];
  }
  return scanDebugPorts();
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

async function chooseDebugPort(preferred) {
  if (preferred && (await portIsFree(preferred))) return preferred;
  for (let port = DEBUG_PORT_RANGE.start; port <= DEBUG_PORT_RANGE.end; port += 1) {
    if (await portIsFree(port)) return port;
  }
  throw new Error('Could not find a free local port for the Stremio DevTools bridge');
}

function resolveStremioPlatform(config) {
  const requested = config && config.stremioPlatform ? config.stremioPlatform : 'auto';
  if (requested !== 'auto') return requested;
  // Stremio 5's embedded libmpv can produce a white video surface under a
  // Qt Wayland render context (verified on Intel/Mesa). XWayland gives it a
  // GLX context and renders correctly. Prefer XWayland when it is available.
  if (process.env.WAYLAND_DISPLAY && process.env.DISPLAY) return 'xcb';
  return null;
}

function writeDebugInfo(port) {
  writeJsonAtomic(paths.debugFile, { port, startedAt: Date.now(), pid: process.pid });
}

function readDebugInfo() {
  return readJson(paths.debugFile, null);
}

function findNativeBinary() {
  for (const candidate of STREMIO_BINARY_CANDIDATES) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try next
    }
  }
  return null;
}

async function waitForDebugPort(port, timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const info = await probeDebugPort(port, 500);
    if (info && info.stremio) return info;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return null;
}

async function terminateStremioProcesses(processes, { logger } = {}) {
  const pids = processes.map((process) => process.pid).filter((pid) => processAlive(pid));
  if (!pids.length) return [];
  for (const pid of pids) stopPid(pid, 'SIGTERM');
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !processAlive(pid))) return pids;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  for (const pid of pids) stopPid(pid, 'SIGKILL');
  if (logger) logger.warn(`Force-killed Stremio process(es): ${pids.join(', ')}`);
  return pids;
}

function injectorIsRunning() {
  const pid = readPid(paths.injectorPidFile);
  if (!pid || !processAlive(pid)) return { pid, running: false, port: null };
  const cmdline = readCmdline(pid).join(' ');
  if (!/stremio-dm(?:\.js)?\s+inject/.test(cmdline)) return { pid, running: false, port: null };
  const index = cmdline.indexOf('--port');
  const port = index >= 0 ? Number((cmdline.slice(index + 6).trim().split(/\s+/)[0] || '')) : null;
  return { pid, running: true, port: Number.isInteger(port) ? port : null };
}

async function ensureInjector({ port, daemon, logger }) {
  const status = injectorIsRunning();
  if (status.running && status.port === port) return { started: false, pid: status.pid };
  if (status.running && status.port !== port) {
    if (logger) logger.info(`Restarting injector: was on port ${status.port}, now ${port}`);
    stopPid(status.pid, 'SIGTERM');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && processAlive(status.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (processAlive(status.pid)) stopPid(status.pid, 'SIGKILL');
  }
  const child = spawnDetached(
    [paths.binFile, 'inject', '--port', String(port), '--daemon', daemon],
    { logFile: paths.injectorLogFile },
  );
  if (logger) logger.info(`Started download-button injector (pid ${child.pid}) on DevTools port ${port}`);
  return { started: true, pid: child.pid };
}

async function refreshDaemonLocator(daemon) {
  try {
    await fetch(`${daemon}/api/locator/refresh`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // the daemon may still be starting; it will discover the server on demand
  }
}

async function launch({ config, logger, restart = false, wait = true } = {}) {
  await ensureDaemon(config, { logger });
  const daemon = daemonUrl(config);

  const existingDebug = await findExistingDebug();
  if (existingDebug.length && !restart) {
    const debug = existingDebug[0];
    writeDebugInfo(debug.port);
    const injector = await ensureInjector({ port: debug.port, daemon, logger });
    await refreshDaemonLocator(daemon);
    // Do not spawn a second Stremio just to raise the existing window: depending
    // on the build/session it can create a second instance and a second server.
    // The user can raise the existing window from the taskbar.
    return {
      action: 'already-running',
      debugPort: debug.port,
      daemon,
      injector,
      message: `Stremio already has the download bridge on port ${debug.port}.`,
    };
  }

  const processes = findStremioProcesses();
  const nativeProcesses = processes.filter((entry) => entry.kind === 'native');
  if (nativeProcesses.length && !restart) {
    const pidList = nativeProcesses.map((entry) => entry.pid).join(', ');
    throw new Error(
      `Stremio is already running (pid ${pidList}) without the QtWebEngine debug bridge. ` +
        'Close Stremio and launch it again with "stremio-dm launch", or run "stremio-dm restart --yes".',
    );
  }

  const helpers = findNativeHelperProcesses();
  if (nativeProcesses.length && restart) {
    logger.warn(`Restarting Stremio to enable the download bridge: ${nativeProcesses.map((entry) => entry.pid).join(', ')}`);
    await terminateStremioProcesses([...nativeProcesses, ...helpers], { logger });
    for (const leftover of findNativeHelperProcesses()) stopPid(leftover.pid, 'SIGKILL');
  } else if (!nativeProcesses.length && helpers.length) {
    logger.warn(
      `Cleaning up stale Stremio helper process(es): ${helpers.map((entry) => `${entry.pid} (${entry.kind})`).join(', ')}`,
    );
    await terminateStremioProcesses(helpers, { logger });
    for (const leftover of findNativeHelperProcesses()) stopPid(leftover.pid, 'SIGKILL');
  }

  const binary = findNativeBinary();
  if (!binary) throw new Error('Could not find the Stremio binary at /usr/bin/stremio or /opt/stremio/stremio');
  const port = await chooseDebugPort(config.debugPort);
  writeDebugInfo(port);

  const env = {
    ...process.env,
    QTWEBENGINE_REMOTE_DEBUGGING: `127.0.0.1:${port}`,
    QT_WAYLAND_RECONNECT: process.env.QT_WAYLAND_RECONNECT || '1',
  };
  // These are set by the agent/headless tooling on this machine, but a normal
  // KDE launch does not have them. Forcing EGL to Wayland can make Qt's
  // embedded libmpv render context produce a white video surface.
  delete env.EGL_PLATFORM;
  delete env.GDK_BACKEND;
  const platform = resolveStremioPlatform(config);
  if (platform) env.QT_QPA_PLATFORM = platform;
  else delete env.QT_QPA_PLATFORM;

  const child = spawn(binary, [], {
    detached: true,
    stdio: 'ignore',
    env,
    cwd: path.dirname(binary),
  });
  child.unref();
  logger.info(`Launched ${binary} (pid ${child.pid}) with DevTools on 127.0.0.1:${port}`);

  let started = null;
  if (wait) {
    started = await waitForDebugPort(port, 30_000);
    if (!started) {
      throw new Error(
        `Stremio was launched but its DevTools endpoint did not appear on 127.0.0.1:${port}. ` +
          `Check that it is not showing an error. Log: ${paths.logFile}`,
      );
    }
  }
  const injector = await ensureInjector({ port, daemon, logger });
  await refreshDaemonLocator(daemon);
  return {
    action: 'launched',
    pid: child.pid,
    binary,
    debugPort: port,
    daemon,
    injector,
    message: `Stremio started with the download bridge on 127.0.0.1:${port}.`,
  };
}

async function getBridgeStatus(config) {
  const debug = readDebugInfo();
  const processes = findStremioProcesses();
  const injector = injectorIsRunning();
  const processDebugPort = processes.map((entry) => entry.debugPort).find(Boolean) || null;
  const port = (debug && debug.port) || processDebugPort || config.debugPort || null;
  const probe = port ? await probeDebugPort(port, 2000) : null;
  const debugUp = Boolean(probe && probe.stremio);
  let injectorLogTail = '';
  if (!injector.running) {
    try {
      injectorLogTail = tailFile(paths.injectorLogFile, 800);
    } catch {
      injectorLogTail = '';
    }
  }
  return {
    stremioRunning: processes,
    running: processes.length > 0,
    debugPort: port,
    debugUp,
    injectorRunning: injector.running,
    injectorPid: injector.pid,
    injectorLogTail,
    daemon: daemonUrl(config),
  };
}

function stopInjector() {
  const pid = readPid(paths.injectorPidFile);
  if (pid && processAlive(pid)) return stopPid(pid);
  return false;
}

module.exports = {
  STREMIO_BINARY_CANDIDATES,
  DEBUG_PORT_RANGE,
  findStremioProcesses,
  findNativeHelperProcesses,
  isStremioDebugInfo,
  probeDebugPort,
  scanDebugPorts,
  chooseDebugPort,
  resolveStremioPlatform,
  findExistingDebug,
  spawn,
  launch,
  getBridgeStatus,
  ensureInjector,
  stopInjector,
  writeDebugInfo,
  readDebugInfo,
  findNativeBinary,
};
