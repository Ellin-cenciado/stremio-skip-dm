'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');

const { paths, daemonUrl } = require('./config');

async function isDaemonUp(config, timeoutMs = 700) {
  try {
    const response = await fetch(`${daemonUrl(config)}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const data = await response.json();
    return Boolean(data && data.ok);
  } catch {
    return false;
  }
}

function tailFile(file, maxBytes = 4000) {
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    fs.closeSync(fd);
    return buffer.toString('utf8');
  } catch {
    return '';
  }
}

function spawnDetached(args, { logFile, env = {} } = {}) {
  fs.mkdirSync(paths.stateDir, { recursive: true });
  const out = fs.openSync(logFile, 'a', 0o600);
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, SDM_MIRROR_ONLY: '1', ...env },
    cwd: paths.root,
  });
  child.unref();
  fs.closeSync(out);
  return child;
}

async function ensureDaemon(config, { logger = null, timeoutMs = 10_000, extraArgs = [] } = {}) {
  if (await isDaemonUp(config)) return { started: false, url: daemonUrl(config) };
  const args = [paths.binFile, 'serve', '--port', String(config.port), '--no-open'];
  if (config.serverUrl) args.push('--server', config.serverUrl);
  args.push(...extraArgs);
  const child = spawnDetached(args, { logFile: paths.logFile });
  if (logger) logger.info(`Starting download daemon (pid ${child.pid})`);
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await isDaemonUp(config, 500)) {
      return { started: true, url: daemonUrl(config), pid: child.pid };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const log = tailFile(paths.logFile);
  throw new Error(
    `The download daemon did not start on ${daemonUrl(config)} within ${timeoutMs} ms.` +
      (log ? `\nLast log lines:\n${log}` : ''),
  );
}

function readPid(file) {
  try {
    const value = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopPid(pid, signal = 'SIGTERM') {
  if (!processAlive(pid)) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  isDaemonUp,
  ensureDaemon,
  spawnDetached,
  readPid,
  processAlive,
  stopPid,
  tailFile,
};
