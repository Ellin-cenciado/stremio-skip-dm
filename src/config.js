'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_NAME = 'stremio-dm';
const ROOT_DIR = path.resolve(__dirname, '..');

function firstEnv(...names) {
  for (const name of names) {
    if (process.env[name]) return process.env[name];
  }
  return null;
}

const IS_WIN = process.platform === 'win32';
const homeDir = os.homedir();
const appDataDir = firstEnv('APPDATA') || path.join(homeDir, 'AppData', 'Roaming');
const localAppDataDir = firstEnv('LOCALAPPDATA') || path.join(homeDir, 'AppData', 'Local');
const configHome = IS_WIN
  ? appDataDir
  : firstEnv('XDG_CONFIG_HOME') || path.join(homeDir, '.config');
const dataHome = IS_WIN
  ? localAppDataDir
  : firstEnv('XDG_DATA_HOME') || path.join(homeDir, '.local', 'share');
const stateHome = IS_WIN
  ? localAppDataDir
  : firstEnv('XDG_STATE_HOME') || path.join(homeDir, '.local', 'state');
const runtimeDir = firstEnv('XDG_RUNTIME_DIR') || null;

const paths = {
  root: ROOT_DIR,
  home: homeDir,
  configDir: path.join(configHome, APP_NAME),
  configFile: path.join(configHome, APP_NAME, 'config.json'),
  stateDir: path.join(stateHome, APP_NAME),
  stateFile: path.join(stateHome, APP_NAME, 'state.json'),
  logFile: path.join(stateHome, APP_NAME, 'daemon.log'),
  injectorLogFile: path.join(stateHome, APP_NAME, 'injector.log'),
  pidFile: path.join(stateHome, APP_NAME, 'daemon.pid'),
  injectorPidFile: path.join(stateHome, APP_NAME, 'injector.pid'),
  debugFile: path.join(stateHome, APP_NAME, 'debug.json'),
  torrentDir: path.join(stateHome, APP_NAME, 'torrents'),
  publicDir: path.join(ROOT_DIR, 'public'),
  userscriptFile: path.join(ROOT_DIR, 'src', 'userscript.js'),
  binFile: path.join(ROOT_DIR, 'bin', 'stremio-dm.js'),
  dataHome,
  runtimeDir,
  localBinDir: firstEnv('XDG_BIN_HOME') || path.join(homeDir, '.local', 'bin'),
  applicationsDir: path.join(dataHome, 'applications'),
  iconsDir: path.join(dataHome, 'icons', 'hicolor', 'scalable', 'apps'),
};

const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 8790,
  downloadDir: path.join(homeDir, 'Downloads', 'Stremio'),
  concurrency: 2,
  maxRetries: 3,
  requestInactivityTimeoutSec: 90,
  serverUrl: null,
  debugPort: 9222,
  // auto | wayland | xcb. "auto" lets Qt choose, as a normal KDE launch would.
  stremioPlatform: 'auto',
  // auto | native | flatpak. "auto" prefers a native /usr/bin/stremio install
  // and falls back to the com.stremio.Stremio Flatpak.
  backend: 'auto',
  autoStartInjector: true,
  theme: 'dark',
});

function ensureDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode });
  return dir;
}

function ensureDirs() {
  ensureDir(paths.configDir);
  ensureDir(paths.stateDir);
  ensureDir(paths.torrentDir);
  return paths;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadConfig(overrides = {}) {
  ensureDirs();
  const stored = readJson(paths.configFile, {});
  const config = { ...DEFAULTS, ...stored, ...overrides };
  config.port = Number(config.port) || DEFAULTS.port;
  config.concurrency = Math.max(1, Math.min(10, Number(config.concurrency) || DEFAULTS.concurrency));
  config.maxRetries = Math.max(0, Math.min(10, Number(config.maxRetries) || 0));
  config.requestInactivityTimeoutSec = Math.max(
    15,
    Number(config.requestInactivityTimeoutSec) || DEFAULTS.requestInactivityTimeoutSec,
  );
  config.debugPort = Number(config.debugPort) || DEFAULTS.debugPort;
  if (!['auto', 'native', 'flatpak'].includes(String(config.backend || '').toLowerCase())) config.backend = 'auto';
  else config.backend = String(config.backend).toLowerCase();
  config.downloadDir = path.resolve(String(config.downloadDir || DEFAULTS.downloadDir).replace(/^~(?=$|\/)/, homeDir));
  config.host = config.host || DEFAULTS.host;
  if (config.serverUrl) config.serverUrl = String(config.serverUrl).replace(/\/+$/, '');
  return config;
}

function saveConfig(config) {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (config[key] !== undefined) out[key] = config[key];
  }
  writeJsonAtomic(paths.configFile, out);
  return out;
}

function daemonUrl(config) {
  return `http://${config.host}:${config.port}`;
}

module.exports = {
  APP_NAME,
  DEFAULTS,
  paths,
  ensureDir,
  ensureDirs,
  readJson,
  writeJsonAtomic,
  loadConfig,
  saveConfig,
  daemonUrl,
};
