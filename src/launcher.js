'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { paths, daemonUrl, readJson, writeJsonAtomic } = require('./config');
const { ensureDaemon, spawnDetached, readPid, processAlive, stopPid, tailFile } = require('./daemon-control');
const { parseWebKitTargets, isWebKitInspectorUiTarget } = require('./injector');

const IS_WIN = process.platform === 'win32';

function windowsBinaryCandidates() {
  const candidates = [];
  const local = process.env.LOCALAPPDATA;
  if (local) candidates.push(path.join(local, 'Programs', 'Stremio', 'stremio-shell-ng.exe'));
  if (local) candidates.push(path.join(local, 'Programs', 'Stremio', 'stremio.exe'));
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (!base) continue;
    candidates.push(path.join(base, 'Stremio', 'stremio-shell-ng.exe'));
    candidates.push(path.join(base, 'Stremio', 'stremio.exe'));
  }
  const root = path.parse(process.execPath).root;
  if (root) candidates.push(path.join(root, 'Program Files', 'Stremio', 'stremio-shell-ng.exe'));
  return [...new Set(candidates)];
}

const STREMIO_BINARY_CANDIDATES = IS_WIN
  ? windowsBinaryCandidates()
  : ['/usr/bin/stremio', '/opt/stremio/stremio'];

const STREMIO_PROCESS_NAMES = ['stremio-shell-ng.exe', 'stremio.exe'];
const DEBUG_PORT_RANGE = { start: 9222, end: 9299 };
const FLATPAK_APP_ID = 'com.stremio.Stremio';

// Native Linux helpers loaded with LD_PRELOAD. They are built on demand from
// native/linux/ so the user does not need to ship architecture-specific
// binaries in the repository.
const LINUX_QT_FIX_DIR = path.join(paths.dataHome, 'stremio-dm', 'native');
const LINUX_QT_FIX_SPECS = [
  {
    out: 'libsdm-qtfix-qml.so',
    source: 'qtfix-qml.cpp',
    map: 'qtfix-qml.map',
    packages: ['Qt5Qml', 'Qt5Core'],
    libs: ['-ldl'],
  },
  {
    out: 'libsdm-qtfix-mpv.so',
    source: 'qtfix-mpv.cpp',
    map: null,
    packages: ['mpv', 'x11'],
    libs: ['-ldl'],
  },
];

function ensureLinuxQtFix(logger) {
  const sourceDir = path.join(paths.root, 'native', 'linux');
  const built = [];
  try {
    fs.mkdirSync(LINUX_QT_FIX_DIR, { recursive: true });
  } catch (error) {
    if (logger) logger.warn(`Could not create ${LINUX_QT_FIX_DIR}: ${error.message}`);
    return built;
  }
  for (const spec of LINUX_QT_FIX_SPECS) {
    const source = path.join(sourceDir, spec.source);
    const map = spec.map ? path.join(sourceDir, spec.map) : null;
    const out = path.join(LINUX_QT_FIX_DIR, spec.out);
    const tmp = `${out}.${process.pid}.tmp`;
    try {
      if (!fs.existsSync(source)) throw new Error(`missing ${source}`);
      const inputs = map ? [source, map] : [source];
      let needsBuild = !fs.existsSync(out);
      if (!needsBuild) {
        const builtAt = fs.statSync(out).mtimeMs;
        needsBuild = inputs.some((input) => fs.statSync(input).mtimeMs > builtAt);
      }
      if (needsBuild) {
        const cflags = execFileSync('pkg-config', ['--cflags', ...spec.packages], { encoding: 'utf8' })
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        const libs = execFileSync('pkg-config', ['--libs', ...spec.packages], { encoding: 'utf8' })
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        const args = ['-shared', '-fPIC', '-O2', '-o', tmp, source, ...cflags, ...libs, ...spec.libs];
        if (map) args.push(`-Wl,--version-script=${map}`);
        execFileSync('g++', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        fs.renameSync(tmp, out);
        if (logger) logger.info(`Built Linux QtWebEngine helper ${spec.out}`);
      }
      built.push(out);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // nothing to clean up
      }
      let detail = error && error.message ? error.message : String(error);
      if (error && error.stderr) {
        const lines = String(error.stderr).trim().split('\n').filter(Boolean);
        if (lines.length) detail = lines[lines.length - 1];
      }
      if (logger) {
        logger.warn(
          `Could not build ${spec.out}: ${detail}. Install g++, pkg-config, Qt5 QML, mpv and X11 development headers to enable the embedded video fix.`,
        );
      }
    }
  }
  return built;
}

// The Flatpak build changed engines across releases: 4.x is the old
// QtWebEngine (Chromium) shell, 1.x+ is the GTK4/WebKitGTK shell. Only the
// version is needed to pick the debug-bridge variables; unknown versions
// are treated as the current WebKitGTK build.
function flatpakEngineForVersion(version) {
  return /^4\./.test(String(version || '').trim()) ? 'qtwebengine' : 'webkitgtk';
}

function parseFlatpakList(text) {
  const apps = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\t+/).filter(Boolean);
    if (parts.length < 2) continue;
    const [application, version] = parts;
    if (!application || application === 'Application ID') continue;
    apps.push({ application, version: version || '' });
  }
  return apps;
}

function findFlatpakApp(appId = FLATPAK_APP_ID) {
  if (IS_WIN) return null;
  try {
    const output = execFileSync('flatpak', ['list', '--app', '--columns=application,version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    const found = parseFlatpakList(output).find((entry) => entry.application === appId);
    if (!found) return null;
    return { ...found, appId, engine: flatpakEngineForVersion(found.version) };
  } catch {
    return null;
  }
}

function flatpakBackendDescriptor(flatpak) {
  const engine = (flatpak && flatpak.engine) || flatpakEngineForVersion(flatpak && flatpak.version);
  return {
    kind: 'flatpak',
    appId: FLATPAK_APP_ID,
    flatpak: flatpak || null,
    version: (flatpak && flatpak.version) || '',
    engine,
    protocol: engine === 'webkitgtk' ? 'webkit' : 'cdp',
    binary: null,
  };
}

// Pure backend selection, split out for testing. `requested` is the
// configured backend ('auto' | 'native' | 'flatpak').
function selectBackend({ requested = 'auto', nativeBinary = null, flatpak = null, platform = process.platform } = {}) {
  const wanted = String(requested || 'auto').toLowerCase();
  if (platform === 'win32') return { kind: 'windows', binary: nativeBinary, protocol: 'cdp', engine: 'webview2' };
  if (wanted === 'native') return { kind: 'native', binary: nativeBinary, protocol: 'cdp', engine: 'qtwebengine' };
  if (wanted === 'flatpak') return flatpakBackendDescriptor(flatpak);
  if (nativeBinary) return { kind: 'native', binary: nativeBinary, protocol: 'cdp', engine: 'qtwebengine' };
  if (flatpak) return flatpakBackendDescriptor(flatpak);
  return null;
}

function resolveBackend(config = {}) {
  return selectBackend({
    requested: config.backend || 'auto',
    nativeBinary: findNativeBinary(),
    flatpak: findFlatpakApp(),
  });
}

// Arguments for `flatpak run` that enable the debug bridge inside the
// sandbox. Host environment variables do not reliably reach the sandbox,
// so everything goes through --env. The WebKitGTK shell must NOT be given
// --dev: that opens its local inspector, which suppresses the remote
// session's Target.targetCreated events (verified against 1.3.1).
function buildFlatpakRunArgs({ appId = FLATPAK_APP_ID, port, engine = 'webkitgtk', platform = null } = {}) {
  const args = ['run'];
  if (engine === 'qtwebengine') {
    args.push(`--env=QTWEBENGINE_REMOTE_DEBUGGING=127.0.0.1:${port}`);
    if (platform) args.push(`--env=QT_QPA_PLATFORM=${platform}`);
  } else {
    args.push(`--env=WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:${port}`);
  }
  args.push(appId);
  return args;
}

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

function listWindowsStremioProcesses() {
  const results = new Map();
  for (const image of STREMIO_PROCESS_NAMES) {
    let output = '';
    try {
      output = execFileSync('tasklist.exe', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      continue;
    }
    for (const line of String(output).split(/\r?\n/)) {
      const match = /^\s*"([^"]+)","(\d+)"/.exec(line);
      if (!match) continue;
      const pid = Number(match[2]);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      results.set(pid, { pid, kind: 'native', cmdline: image, debugPort: null, debugProtocol: null, qtPlatform: null });
    }
  }
  return [...results.values()];
}

// Pure per-process classification, split out for testing. Returns null for
// processes that are not the Stremio app itself.
function describeStremioProcess(cmdline, environ = []) {
  const args = Array.isArray(cmdline) ? cmdline : [];
  if (executableName(args) !== 'stremio') return null;
  if (args.some((arg) => /server\.js|stremio-service|stremio-runtime/.test(arg))) return null;
  const joined = args.join(' ');
  const kind = /\/app\//.test(joined) ? 'flatpak' : 'native';
  let debugPort = null;
  let debugProtocol = null;
  let qtPlatform = null;
  const envValue = (name) => {
    const entry = (environ || []).find((item) => item.startsWith(`${name}=`));
    return entry ? entry.split('=').slice(1).join('=') : null;
  };
  const portFrom = (value) => {
    const match = value ? /(?:^|:)(\d+)$/.exec(value) : null;
    return match ? Number(match[1]) : null;
  };
  const qtDebug = envValue('QTWEBENGINE_REMOTE_DEBUGGING');
  const webKitDebug = envValue('WEBKIT_INSPECTOR_HTTP_SERVER') || envValue('WEBKIT_INSPECTOR_SERVER');
  if (qtDebug && portFrom(qtDebug)) {
    debugPort = portFrom(qtDebug);
    debugProtocol = 'cdp';
  } else if (webKitDebug && portFrom(webKitDebug)) {
    debugPort = portFrom(webKitDebug);
    debugProtocol = 'webkit';
  }
  const platformValue = envValue('QT_QPA_PLATFORM');
  if (platformValue != null) qtPlatform = platformValue || 'auto';
  return { kind, cmdline: joined, debugPort, debugProtocol, qtPlatform };
}

function findStremioProcesses() {
  if (IS_WIN) return listWindowsStremioProcesses();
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
    let environ = [];
    try {
      environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
    } catch {
      environ = [];
    }
    const described = describeStremioProcess(cmdline, environ);
    if (!described) continue;
    results.push({ pid, ...described });
  }
  return results;
}

function findNativeHelperProcesses() {
  if (IS_WIN) return [];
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
    // Streaming server: native /opt/stremio/server.js or the Flatpak's
    // /app/libexec/stremio/server.js, both run under a bundled node.
    if (executableName(cmdline) === 'node' && /\/stremio\/server\.js(?:\s|$)/.test(joined)) {
      results.push({ pid, kind: 'server', cmdline: joined });
      continue;
    }
    if (/QtWebEngineProcess/.test(joined) && /--application-name=Stremio/.test(joined)) {
      results.push({ pid, kind: 'webengine', cmdline: joined });
    }
  }
  return results;
}

function isStremioDebugInfo(data, targets = [], { trusted = false } = {}) {
  if (!data) return false;
  if (Array.isArray(targets)) {
    if (targets.some((target) => /stremio/i.test(`${(target && target.url) || ''} ${(target && target.title) || ''}`))) {
      return true;
    }
  }
  const text = JSON.stringify(data);
  if (/stremio/i.test(text)) return true;
  if (/QtWebEngine/i.test(text)) return true;
  // On Windows Stremio renders with WebView2 (Edge). Its /json/version payload
  // carries no product marker, so only trust Edge when the caller already knows
  // the port belongs to us (stored debug file / just-launched instance).
  if (trusted && /Edg\//i.test(`${data.Browser || ''} ${data['User-Agent'] || ''}`)) return true;
  return false;
}

async function probeDebugPort(port, timeoutMs = 1500, { trusted = false } = {}) {
  if (!port) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) {
      const data = await response.json();
      let targets = [];
      try {
        const listResponse = await fetch(`http://127.0.0.1:${port}/json`, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (listResponse.ok) {
          const parsed = await listResponse.json();
          if (Array.isArray(parsed)) targets = parsed;
        }
      } catch {
        // the version endpoint is enough when the target list is slow
      }
      return { port, version: data, targets, stremio: isStremioDebugInfo(data, targets, { trusted }), protocol: 'cdp' };
    }
  } catch {
    // fall through to the WebKit probe: a WebKitGTK inspector port 404s /json/*
  }
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const html = await response.text();
    if (!/Inspectable targets|Remote inspector|\/socket\//.test(html)) return null;
    const targets = parseWebKitTargets(html, '127.0.0.1', port)
      .filter((target) => !isWebKitInspectorUiTarget(target))
      .map((target) => ({ ...target, type: 'page' }));
    const stremio =
      isStremioDebugInfo({}, targets, { trusted }) || /stremio/i.test(html) || (trusted && targets.length > 0);
    return { port, version: { Browser: 'WebKitGTK' }, targets, stremio, protocol: 'webkit' };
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
  // On Windows the version payload cannot prove the endpoint belongs to
  // Stremio, so only trust a stored port while a Stremio process is running.
  const trusted = IS_WIN ? findStremioProcesses().length > 0 : true;
  for (const port of candidates) {
    if (!Number.isInteger(port)) continue;
    const probe = await probeDebugPort(port, 2000, { trusted });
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

function writeDebugInfo(port, protocol = null) {
  const info = { port, startedAt: Date.now(), pid: process.pid };
  if (protocol) info.protocol = protocol;
  writeJsonAtomic(paths.debugFile, info);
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
    const info = await probeDebugPort(port, 500, { trusted: true });
    if (info && info.stremio) return info;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return null;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stopFlatpakApp(appId = FLATPAK_APP_ID) {
  try {
    execFileSync('flatpak', ['kill', appId], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function terminateStremioProcesses(processes, { logger } = {}) {
  const pids = processes.map((process) => process.pid).filter((pid) => processAlive(pid));
  if (!pids.length) return [];
  if (!IS_WIN && processes.some((entry) => entry.kind === 'flatpak')) {
    // Ask Flatpak to stop the sandbox cleanly (this also takes down its
    // WebKit/network helper processes); signal fallback below covers the rest.
    stopFlatpakApp();
    const flatpakDeadline = Date.now() + 5000;
    while (Date.now() < flatpakDeadline && pids.some((pid) => processAlive(pid))) await delay(200);
  }
  if (IS_WIN) {
    for (const pid of pids) {
      try {
        // /T also terminates the WebView2 helper processes of the host.
        execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 10_000,
        });
      } catch {
        try {
          stopPid(pid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    // Give Windows a moment to release the single-instance lock and the
    // WebView2 user-data files before a replacement process starts.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && pids.some((pid) => processAlive(pid))) await delay(200);
    if (logger) logger.info(`Stopped Stremio process(es): ${pids.join(', ')}`);
    return pids;
  }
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
  if (!pid || !processAlive(pid)) return { pid, running: false, port: null, protocol: null };
  if (IS_WIN) {
    // No /proc on Windows; the injector always follows the current bridge port.
    const info = readDebugInfo();
    return {
      pid,
      running: true,
      port: info && info.port ? Number(info.port) : null,
      protocol: (info && info.protocol) || null,
    };
  }
  const cmdline = readCmdline(pid).join(' ');
  if (!/stremio-dm(?:\.js)?\s+inject/.test(cmdline)) return { pid, running: false, port: null, protocol: null };
  const flagValue = (flag) => {
    const index = cmdline.indexOf(flag);
    if (index < 0) return null;
    const value = cmdline.slice(index + flag.length).trim().split(/\s+/)[0] || '';
    return value.replace(/^['"]|['"]$/g, '') || null;
  };
  const portValue = flagValue('--port');
  const port = portValue ? Number(portValue) : null;
  return { pid, running: true, port: Number.isInteger(port) ? port : null, protocol: flagValue('--protocol') };
}

async function ensureInjector({ port, daemon, logger, protocol = null }) {
  const status = injectorIsRunning();
  const wantedProtocol = protocol || 'auto';
  // A pre-protocol injector (no --protocol flag) speaks auto/CDP only; treat a
  // missing flag as a mismatch when a specific protocol is wanted.
  const protocolMatches =
    status.protocol != null ? status.protocol === wantedProtocol : wantedProtocol === 'auto' || wantedProtocol === 'cdp';
  if (status.running && status.port === port && protocolMatches) return { started: false, pid: status.pid };
  if (status.running) {
    if (logger) {
      logger.info(
        `Restarting injector: was on port ${status.port} (${status.protocol || 'cdp'}), now ${port} (${wantedProtocol})`,
      );
    }
    stopPid(status.pid, 'SIGTERM');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && processAlive(status.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (processAlive(status.pid)) stopPid(status.pid, 'SIGKILL');
  }
  const child = spawnDetached(
    [paths.binFile, 'inject', '--port', String(port), '--protocol', wantedProtocol, '--daemon', daemon],
    { logFile: paths.injectorLogFile },
  );
  if (logger) logger.info(`Started download-button injector (pid ${child.pid}) on DevTools port ${port} (${wantedProtocol})`);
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

function raiseStremioWindow(pid) {
  if (!IS_WIN || !pid) return;
  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        `(New-Object -ComObject WScript.Shell).AppActivate(${Number(pid)}) | Out-Null`,
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 5000 },
    );
  } catch {
    // bringing the existing window forward is best effort
  }
}

function bridgeNameForBackend(backend) {
  if (IS_WIN) return 'WebView2';
  if (backend && backend.kind === 'flatpak') return backend.engine === 'webkitgtk' ? 'WebKit inspector' : 'QtWebEngine';
  return 'QtWebEngine';
}

function backendUnavailableError(backend, requested) {
  const wanted = String(requested || (backend && backend.kind) || 'auto').toLowerCase();
  if (wanted === 'flatpak' || (backend && backend.kind === 'flatpak')) {
    return new Error(
      `The Stremio Flatpak (${FLATPAK_APP_ID}) is not installed, or the flatpak command is not available. ` +
        `Install it with: flatpak install flathub ${FLATPAK_APP_ID}`,
    );
  }
  if (wanted === 'native' || IS_WIN) {
    return new Error(`Could not find the Stremio binary. Tried: ${STREMIO_BINARY_CANDIDATES.join(', ')}`);
  }
  return new Error(
    `Could not find Stremio. Tried the native binary (${STREMIO_BINARY_CANDIDATES.join(', ')}) ` +
      `and the Flatpak (${FLATPAK_APP_ID}: flatpak install flathub ${FLATPAK_APP_ID}).`,
  );
}

async function launch({ config, logger, restart = false, restartIfNeeded = false, wait = true } = {}) {
  await ensureDaemon(config, { logger });
  const daemon = daemonUrl(config);
  const backend = resolveBackend(config);

  const existingDebug = await findExistingDebug();
  const processes = findStremioProcesses();
  const nativeProcesses = processes.filter((entry) => entry.kind === 'native');
  const effectiveRestart =
    restart || (restartIfNeeded && !existingDebug.length && processes.length > 0);

  if (existingDebug.length && !effectiveRestart) {
    const debug = existingDebug[0];
    const protocol = debug.protocol || (backend && backend.protocol) || 'auto';
    writeDebugInfo(debug.port, protocol);
    const injector = await ensureInjector({ port: debug.port, daemon, logger, protocol });
    await refreshDaemonLocator(daemon);
    raiseStremioWindow(nativeProcesses.length ? nativeProcesses[0].pid : null);
    // Do not spawn a second Stremio just to raise the existing window: depending
    // on the build/session it can create a second instance and a second server.
    // The user can raise the existing window from the taskbar.
    return {
      action: 'already-running',
      debugPort: debug.port,
      protocol,
      backend: backend ? backend.kind : null,
      engine: backend ? backend.engine || null : null,
      flatpakAppId: backend && backend.kind === 'flatpak' ? backend.appId : null,
      daemon,
      injector,
      message: `Stremio already has the download bridge on port ${debug.port}.`,
    };
  }

  if (processes.length && !effectiveRestart) {
    const pidList = processes.map((entry) => entry.pid).join(', ');
    throw new Error(
      `Stremio is already running (pid ${pidList}) without the ${bridgeNameForBackend(backend)} debug bridge. ` +
        'Close Stremio and launch it again with "stremio-dm launch", or run "stremio-dm restart --yes".',
    );
  }

  const helpers = findNativeHelperProcesses();
  if (processes.length && effectiveRestart) {
    logger.warn(`Restarting Stremio to enable the download bridge: ${processes.map((entry) => entry.pid).join(', ')}`);
    await terminateStremioProcesses([...processes, ...helpers], { logger });
    for (const leftover of findNativeHelperProcesses()) stopPid(leftover.pid, 'SIGKILL');
    if (IS_WIN) await delay(1500);
  } else if (!processes.length && helpers.length) {
    logger.warn(
      `Cleaning up stale Stremio helper process(es): ${helpers.map((entry) => `${entry.pid} (${entry.kind})`).join(', ')}`,
    );
    await terminateStremioProcesses(helpers, { logger });
    for (const leftover of findNativeHelperProcesses()) stopPid(leftover.pid, 'SIGKILL');
  }

  if (!backend || (backend.kind === 'flatpak' && !backend.flatpak) || (backend.kind !== 'flatpak' && !backend.binary)) {
    throw backendUnavailableError(backend, config.backend);
  }
  const binary = backend.kind === 'flatpak' ? null : backend.binary;
  const port = await chooseDebugPort(config.debugPort);
  writeDebugInfo(port, backend.protocol);

  let child;
  let launchedAs;
  if (backend.kind === 'flatpak') {
    const platform =
      backend.engine === 'qtwebengine' ? resolveStremioPlatform(config) : null;
    const args = buildFlatpakRunArgs({ appId: backend.appId, port, engine: backend.engine, platform });
    child = spawn('flatpak', args, {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env },
      cwd: paths.home,
    });
    launchedAs = `flatpak run ${backend.appId}${backend.version ? ` (${backend.version})` : ''}`;
  } else {
    const env = { ...process.env };
    if (IS_WIN) {
      // Stremio's Windows shell renders with WebView2; this makes its Chromium
      // DevTools endpoint available on localhost.
      env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = `--remote-debugging-port=${port}`;
      delete env.QTWEBENGINE_REMOTE_DEBUGGING;
      delete env.QT_QPA_PLATFORM;
      delete env.QT_WAYLAND_RECONNECT;
    } else {
      env.QTWEBENGINE_REMOTE_DEBUGGING = `127.0.0.1:${port}`;
      env.QT_WAYLAND_RECONNECT = process.env.QT_WAYLAND_RECONNECT || '1';
      // These are set by the agent/headless tooling on this machine, but a normal
      // KDE launch does not have them. Forcing EGL to Wayland can make Qt's
      // embedded libmpv render context produce a white video surface.
      delete env.EGL_PLATFORM;
      delete env.GDK_BACKEND;
      const platform = resolveStremioPlatform(config);
      if (platform) env.QT_QPA_PLATFORM = platform;
      else delete env.QT_QPA_PLATFORM;

      // QtWebEngine's transparent web view and libmpv's VA-API dmabuf interop
      // need an EGL OpenGL context. xcb_egl keeps the X11/XWayland window while
      // using Mesa EGL (native Wayland already uses EGL).
      if (platform !== 'wayland') {
        env.QT_XCB_GL_INTEGRATION = env.QT_XCB_GL_INTEGRATION || 'xcb_egl';
      }

      // Two Stremio-shell limits are fixed by small LD_PRELOAD helpers built
      // from native/linux/: the transparent WebEngineView re-applies its alpha
      // background instead of painting opaque white over the embedded player,
      // and libmpv's render context receives the X11 display so VA-API
      // zero-copy can initialize.
      const qtFixLibs = ensureLinuxQtFix(logger);
      if (qtFixLibs.length) {
        env.LD_PRELOAD = [...qtFixLibs, env.LD_PRELOAD].filter(Boolean).join(' ');
      }

      // Fedora's free libva-intel-media-driver omits H.264/HEVC. If a full iHD
      // driver was installed for this user (e.g. extracted from RPM Fusion's
      // intel-media-driver), prefer it so Stremio/libmpv can hardware-decode.
      // The packaged RPM Fusion install puts iHD_drv_video.so in dri-nonfree;
      // libva searches that path, but naming the driver avoids the free one.
      const userVaapiDir = path.join(os.homedir(), '.local', 'lib', 'vaapi');
      const systemIhdPaths = [
        '/usr/lib64/dri-nonfree/iHD_drv_video.so',
        '/usr/lib64/dri/iHD_drv_video.so',
        '/usr/lib/x86_64-linux-gnu/dri/iHD_drv_video.so',
        '/usr/lib/x86_64-linux-gnu/dri-nonfree/iHD_drv_video.so',
        '/usr/lib/aarch64-linux-gnu/dri/iHD_drv_video.so',
        '/usr/lib/dri/iHD_drv_video.so',
      ];
      if (fs.existsSync(path.join(userVaapiDir, 'iHD_drv_video.so'))) {
        env.LIBVA_DRIVERS_PATH = userVaapiDir;
        env.LIBVA_DRIVER_NAME = 'iHD';
      } else if (systemIhdPaths.some((candidate) => fs.existsSync(candidate))) {
        env.LIBVA_DRIVER_NAME = env.LIBVA_DRIVER_NAME || 'iHD';
      }
    }
    delete env.WEBKIT_INSPECTOR_HTTP_SERVER;
    delete env.WEBKIT_INSPECTOR_SERVER;
    child = spawn(binary, [], {
      detached: true,
      stdio: 'ignore',
      env,
      cwd: path.dirname(binary),
    });
    launchedAs = binary;
  }
  child.unref();
  logger.info(`Launched ${launchedAs} (pid ${child.pid}) with DevTools on 127.0.0.1:${port} (${backend.protocol})`);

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
  const injector = await ensureInjector({ port, daemon, logger, protocol: backend.protocol });
  await refreshDaemonLocator(daemon);
  return {
    action: 'launched',
    pid: child.pid,
    binary: backend.kind === 'flatpak' ? launchedAs : binary,
    backend: backend.kind,
    engine: backend.engine || null,
    flatpakAppId: backend.kind === 'flatpak' ? backend.appId : null,
    debugPort: port,
    protocol: backend.protocol,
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
  const probe = port ? await probeDebugPort(port, 2000, { trusted: true }) : null;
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
    protocol: (probe && probe.protocol) || (debug && debug.protocol) || null,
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
  FLATPAK_APP_ID,
  findStremioProcesses,
  describeStremioProcess,
  findNativeHelperProcesses,
  isStremioDebugInfo,
  probeDebugPort,
  scanDebugPorts,
  chooseDebugPort,
  resolveStremioPlatform,
  ensureLinuxQtFix,
  findExistingDebug,
  flatpakEngineForVersion,
  parseFlatpakList,
  findFlatpakApp,
  selectBackend,
  resolveBackend,
  buildFlatpakRunArgs,
  stopFlatpakApp,
  spawn,
  launch,
  getBridgeStatus,
  ensureInjector,
  stopInjector,
  writeDebugInfo,
  readDebugInfo,
  findNativeBinary,
};
