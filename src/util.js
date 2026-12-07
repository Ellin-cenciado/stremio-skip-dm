'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const INFO_HASH_RE = /^[a-f0-9]{40}$/i;
const BASE32_HASH_RE = /^[a-z2-7]{32}$/i;

function base32ToHex(input) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const char of String(input).toUpperCase()) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out += ((value >>> (bits - 8)) & 0xff).toString(16).padStart(2, '0');
      bits -= 8;
    }
  }
  return out.length === 40 ? out : null;
}

function normalizeInfoHash(value) {
  if (!value) return null;
  const str = String(value).trim();
  if (INFO_HASH_RE.test(str)) return str.toLowerCase();
  if (BASE32_HASH_RE.test(str)) return base32ToHex(str);
  return null;
}

function parseMagnet(magnet) {
  if (typeof magnet !== 'string' || !/^magnet:/i.test(magnet.trim())) return null;
  const raw = magnet.trim();
  const qIndex = raw.indexOf('?');
  if (qIndex === -1) return null;
  const params = new URLSearchParams(raw.slice(qIndex + 1));
  let infoHash = null;
  for (const xt of params.getAll('xt')) {
    const match = /^urn:btih:(.+)$/i.exec(xt.trim());
    if (match) {
      infoHash = normalizeInfoHash(match[1]);
      if (infoHash) break;
    }
  }
  if (!infoHash) return null;
  return {
    infoHash,
    name: params.get('dn') || '',
    trackers: params.getAll('tr').filter(Boolean),
    raw,
  };
}

function parseInfoHash(source) {
  if (!source) return null;
  const direct = normalizeInfoHash(source);
  if (direct) return direct;
  const magnet = parseMagnet(source);
  return magnet ? magnet.infoHash : null;
}

function parseLocalStreamUrl(url) {
  if (typeof url !== 'string') return null;
  const match = /^https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/([a-f0-9]{40})\/(\d+)(?:\/.*)?$/i.exec(url.trim());
  if (!match) return null;
  return { infoHash: match[1].toLowerCase(), fileIdx: Number(match[2]) };
}

function sanitizeSegment(segment) {
  let value = String(segment == null ? '' : segment)
    .replace(/[\\/\0]/g, '_')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+$/, '_');
  if (!value) value = '_';
  if (value.length > 180) {
    const ext = path.extname(value).slice(0, 20);
    value = value.slice(0, 180 - ext.length) + ext;
  }
  return value;
}

function safeRelativePath(input) {
  const normalized = String(input == null ? '' : input).replace(/\\/g, '/');
  const parts = normalized
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part && part !== '.');
  const safe = [];
  for (const part of parts) {
    if (part === '..') continue;
    safe.push(sanitizeSegment(part));
  }
  if (!safe.length) safe.push('download');
  return safe.join('/');
}

function formatBytes(bytes, decimals = 1) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / 1024 ** exp;
  return `${scaled.toFixed(exp === 0 ? 0 : decimals)} ${units[exp]}`;
}

function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  return `${formatBytes(bytesPerSecond)}/s`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchFile(file, needle) {
  if (!needle) return false;
  const haystack = `${file.path || ''} ${file.name || ''}`.toLowerCase();
  if (needle instanceof RegExp) {
    try {
      return needle.test(haystack);
    } catch {
      return false;
    }
  }
  const text = String(needle).trim().toLowerCase();
  if (!text) return false;
  if (text.startsWith('/') && text.lastIndexOf('/') > 0) {
    const last = text.lastIndexOf('/');
    const pattern = text.slice(1, last);
    const flags = text.slice(last + 1);
    try {
      return new RegExp(pattern, flags).test(haystack);
    } catch {
      return false;
    }
  }
  return haystack.includes(text);
}

const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.avi', '.webm', '.mov', '.m4v', '.wmv', '.mpg', '.mpeg', '.ts', '.m2ts', '.flv', '.ogv', '.3gp',
]);

function isVideoFile(file) {
  return VIDEO_EXTENSIONS.has(path.extname(file.name || file.path || '').toLowerCase());
}

function chooseLargestFile(files, { preferVideo = true } = {}) {
  if (!Array.isArray(files) || !files.length) return -1;
  const video = files
    .map((file, idx) => ({ file, idx }))
    .filter(({ file }) => isVideoFile(file))
    .sort((a, b) => (b.file.length || 0) - (a.file.length || 0));
  if (preferVideo && video.length) return video[0].idx;
  return files
    .map((file, idx) => ({ file, idx }))
    .sort((a, b) => (b.file.length || 0) - (a.file.length || 0))[0].idx;
}

function selectFileIndices(files, options = {}) {
  if (!Array.isArray(files) || !files.length) return [];
  const { fileIdx, fileMustInclude, filename, all } = options;
  if (Number.isInteger(fileIdx) && fileIdx >= 0 && fileIdx < files.length) return [fileIdx];
  if (all) return files.map((_, idx) => idx);

  const includes = []
    .concat(fileMustInclude || [])
    .concat(filename ? [filename] : [])
    .filter(Boolean);
  if (includes.length) {
    const matches = [];
    for (let idx = 0; idx < files.length; idx += 1) {
      if (includes.some((needle) => matchFile(files[idx], needle))) matches.push(idx);
    }
    if (matches.length) return matches;
  }
  const largest = chooseLargestFile(files);
  return largest === -1 ? [] : [largest];
}

function parseContentRange(value) {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value).trim());
  if (!match) return null;
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  };
}

function parseContentDisposition(value) {
  if (!value) return null;
  const star = /filename\*\s*=\s*([^;]+)/i.exec(value);
  if (star) {
    const raw = star[1].trim().replace(/^"|"$/g, '');
    const parts = raw.split("''");
    if (parts.length === 2) {
      try {
        return decodeURIComponent(parts[1]);
      } catch {
        return parts[1];
      }
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|([^;]+))/i.exec(value);
  if (!plain) return null;
  return (plain[2] || plain[3] || '').trim();
}

function cleanTitle(value, fallback = '') {
  if (!value) return fallback;
  return String(value)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' — ')
    .slice(0, 300) || fallback;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// Opens a URL (or a file) with the platform's default handler, without
// blocking and without flashing a console window on Windows.
function openExternal(target) {
  if (!target) return false;
  try {
    if (process.platform === 'win32') {
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', String(target)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [String(target)], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [String(target)], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

// Opens a directory in the system file manager (Explorer on Windows).
function revealPath(target) {
  if (!target) return false;
  try {
    if (process.platform === 'win32') {
      spawn('explorer.exe', [String(target)], { detached: true, stdio: 'ignore' }).unref();
    } else {
      openExternal(target);
    }
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  BASE32_ALPHABET,
  VIDEO_EXTENSIONS,
  base32ToHex,
  normalizeInfoHash,
  parseMagnet,
  parseInfoHash,
  parseLocalStreamUrl,
  sanitizeSegment,
  safeRelativePath,
  formatBytes,
  formatSpeed,
  formatDuration,
  escapeRegExp,
  matchFile,
  isVideoFile,
  chooseLargestFile,
  selectFileIndices,
  parseContentRange,
  parseContentDisposition,
  cleanTitle,
  sleep,
  clamp,
  openExternal,
  revealPath,
};
