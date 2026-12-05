'use strict';

const fs = require('node:fs');
const path = require('node:path');

function timestamp() {
  return new Date().toISOString();
}

function createLogger({ file = null, label = 'stremio-dm', mirror = true } = {}) {
  let stream = null;
  // When the process is spawned with stdout/stderr already redirected to the
  // log file, writing to the file directly would duplicate every line.
  const mirrorOnly = process.env.SDM_MIRROR_ONLY === '1';
  if (file && !mirrorOnly) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) {
        fs.renameSync(file, `${file}.1`);
      }
      stream = fs.createWriteStream(file, { flags: 'a', mode: 0o600 });
    } catch {
      stream = null;
    }
  }

  const write = (level, args) => {
    const message = args
      .map((arg) => {
        if (arg instanceof Error) return arg.stack || arg.message;
        if (typeof arg === 'object') {
          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        }
        return String(arg);
      })
      .join(' ');
    const line = `${timestamp()} [${label}] ${level.toUpperCase()} ${message}`;
    if (mirror) {
      const out = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
      out.write(`${line}\n`);
    }
    if (stream) stream.write(`${line}\n`);
  };

  return {
    file,
    debug: (...args) => {
      if (process.env.SDM_DEBUG) write('debug', args);
    },
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    child: (childLabel) => createLogger({ file, label: `${label}:${childLabel}`, mirror }),
    close: () => stream && stream.end(),
  };
}

module.exports = { createLogger };
