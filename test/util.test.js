'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  base32ToHex,
  parseMagnet,
  parseInfoHash,
  parseLocalStreamUrl,
  safeRelativePath,
  sanitizeSegment,
  selectFileIndices,
  chooseLargestFile,
  parseContentRange,
  parseContentDisposition,
  formatBytes,
  formatDuration,
  matchFile,
} = require('../src/util');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function hexToBase32(hex) {
  const bytes = Buffer.from(hex, 'hex');
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

test('base32ToHex decodes a 32-character BitTorrent hash', () => {
  const hex = '08ada5a7a6183aae1e09d831df6748d566095a10';
  const base32 = hexToBase32(hex);
  assert.equal(base32.length, 32);
  assert.equal(base32ToHex(base32), hex);
  assert.equal(base32ToHex(base32.toLowerCase()), hex);
  assert.equal(base32ToHex('not-base32!'), null);
});

test('parseMagnet extracts hex, base32, name and trackers', () => {
  const hex = '08ada5a7a6183aae1e09d831df6748d566095a10';
  const hexMagnet = `magnet:?xt=urn:btih:${hex}&dn=Sintel&tr=udp%3A%2F%2Ftracker.example%3A80`;
  const parsedHex = parseMagnet(hexMagnet);
  assert.equal(parsedHex.infoHash, hex);
  assert.equal(parsedHex.name, 'Sintel');
  assert.deepEqual(parsedHex.trackers, ['udp://tracker.example:80']);

  const base32 = hexToBase32(hex);
  const parsedBase32 = parseMagnet(`magnet:?xt=urn:btih:${base32}&dn=Test`);
  assert.equal(parsedBase32.infoHash, hex);

  assert.equal(parseMagnet('not a magnet'), null);
  assert.equal(parseMagnet('magnet:?dn=NoHash'), null);
});

test('parseInfoHash accepts hex, base32 and magnets', () => {
  const hex = '08ada5a7a6183aae1e09d831df6748d566095a10';
  assert.equal(parseInfoHash(hex.toUpperCase()), hex);
  assert.equal(parseInfoHash(hexToBase32(hex)), hex);
  assert.equal(parseInfoHash(`magnet:?xt=urn:btih:${hex}`), hex);
  assert.equal(parseInfoHash('nope'), null);
});

test('parseLocalStreamUrl identifies Stremio stream URLs', () => {
  const hex = 'a'.repeat(40);
  assert.deepEqual(parseLocalStreamUrl(`http://127.0.0.1:11472/${hex}/3`), { infoHash: hex, fileIdx: 3 });
  assert.deepEqual(parseLocalStreamUrl(`http://localhost:11470/${hex}/0/extra`), { infoHash: hex, fileIdx: 0 });
  assert.equal(parseLocalStreamUrl('https://example.com/video.mp4'), null);
  assert.equal(parseLocalStreamUrl(`http://127.0.0.1:11472/${hex}`), null);
});

test('safeRelativePath prevents directory traversal', () => {
  assert.equal(safeRelativePath('../../etc/passwd'), 'etc/passwd');
  assert.equal(safeRelativePath('folder\\sub/file.mp4'), 'folder/sub/file.mp4');
  assert.equal(safeRelativePath(''), 'download');
  assert.equal(sanitizeSegment('a/b:c*?'), 'a_b_c__');
});

test('selectFileIndices honours index, regex and defaults to the largest video', () => {
  const files = [
    { path: 'Show/readme.txt', name: 'readme.txt', length: 100 },
    { path: 'Show/Show.S01E01.srt', name: 'Show.S01E01.srt', length: 2000 },
    { path: 'Show/Show.S01E01.1080p.mkv', name: 'Show.S01E01.1080p.mkv', length: 900000 },
    { path: 'Show/Show.S01E02.1080p.mkv', name: 'Show.S01E02.1080p.mkv', length: 800000 },
  ];
  assert.equal(chooseLargestFile(files), 2);
  assert.deepEqual(selectFileIndices(files, {}), [2]);
  assert.deepEqual(selectFileIndices(files, { fileIdx: 3 }), [3]);
  assert.deepEqual(selectFileIndices(files, { fileMustInclude: ['E02'] }), [3]);
  assert.deepEqual(selectFileIndices(files, { filename: 'E01.1080p.mkv' }), [2]);
  assert.deepEqual(selectFileIndices(files, { all: true }), [0, 1, 2, 3]);
  assert.equal(matchFile(files[2], '/1080p\\.mkv$/i'), true);
});

test('content range and disposition parsing', () => {
  assert.deepEqual(parseContentRange('bytes 100-199/1000'), { start: 100, end: 199, total: 1000 });
  assert.deepEqual(parseContentRange('bytes 0-9/*'), { start: 0, end: 9, total: null });
  assert.equal(parseContentRange('nonsense'), null);

  assert.equal(parseContentDisposition('attachment; filename="file name.mp4"'), 'file name.mp4');
  assert.equal(parseContentDisposition("attachment; filename*=UTF-8''na%C3%AFve.mp4"), 'naïve.mp4');
  assert.equal(parseContentDisposition('inline'), null);
});

test('format helpers produce readable values', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatDuration(65), '1m 5s');
  assert.equal(formatDuration(3700), '1h 1m');
});
