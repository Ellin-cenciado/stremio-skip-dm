'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  segmentFromObject,
  normalizeIntroDbResponse,
  normalizeAniSkipResponse,
  fetchSegments,
  resolveMalIdFromKitsu,
  clearCache,
} = require('../src/skip-db');

const INTRODB_SAMPLE = {
  imdb_id: 'tt30971467',
  media_type: 'tv',
  is_movie: false,
  season: 1,
  episode: 1,
  intro: { start_sec: 85.98, end_sec: 175.57, start_ms: 85980, end_ms: 175570, confidence: 1, submission_count: 1 },
  recap: null,
  outro: { start_sec: 1919.44, end_sec: 2010.432, start_ms: 1919440, end_ms: 2010432, confidence: 1 },
  post_credits: null,
  no_intro: false,
  no_recap: false,
  no_outro: false,
};

const ANISKIP_SAMPLE = {
  found: true,
  results: [
    { interval: { startTime: 1827, endTime: 1919 }, skipType: 'ed', skipEpisode: 1 },
    { interval: { startTime: 7, endTime: 90 }, skipType: 'op', skipEpisode: 1 },
  ],
  statusCode: 200,
};

test('segmentFromObject accepts milliseconds and seconds', () => {
  assert.deepEqual(segmentFromObject('intro', { start_ms: 1000, end_ms: 2000, confidence: 0.5 }), {
    type: 'intro',
    startMs: 1000,
    endMs: 2000,
    confidence: 0.5,
  });
  assert.deepEqual(segmentFromObject('intro', { start_sec: 1.5, end_sec: 2.5 }), {
    type: 'intro',
    startMs: 1500,
    endMs: 2500,
    confidence: null,
  });
  assert.equal(segmentFromObject('intro', { start_ms: 5000, end_ms: 1000 }), null);
  assert.equal(segmentFromObject('intro', null), null);
});

test('normalizeIntroDbResponse maps intro, recap and credits', () => {
  const segments = normalizeIntroDbResponse(INTRODB_SAMPLE);
  assert.deepEqual(
    segments.map((segment) => [segment.type, segment.startMs, segment.endMs]),
    [
      ['intro', 85980, 175570],
      ['outro', 1919440, 2010432],
    ],
  );
});

test('normalizeIntroDbResponse respects no_intro/no_outro', () => {
  const segments = normalizeIntroDbResponse({ ...INTRODB_SAMPLE, no_intro: true, no_outro: true });
  assert.equal(segments.length, 0);
});

test('normalizeAniSkipResponse maps op/ed to intro/outro', () => {
  const segments = normalizeAniSkipResponse(ANISKIP_SAMPLE);
  assert.deepEqual(
    segments.map((segment) => [segment.type, segment.startMs, segment.endMs]),
    [
      ['intro', 7000, 90000],
      ['outro', 1827000, 1919000],
    ],
  );
  assert.deepEqual(normalizeAniSkipResponse({ found: false, results: [] }), []);
});

test('fetchSegments uses IntroDB and caches the result', async (t) => {
  clearCache();
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    return { ok: true, json: async () => INTRODB_SAMPLE };
  };
  t.after(() => {
    global.fetch = originalFetch;
    clearCache();
  });

  const first = await fetchSegments({ imdbId: 'tt30971467', season: 1, episode: 1, isMovie: false });
  assert.equal(first.source, 'introdb');
  assert.equal(first.cached, false);
  assert.equal(first.segments[0].type, 'intro');
  assert.match(calls[0], /api\.introdb\.app\/segments\?/);
  assert.match(calls[0], /imdb_id=tt30971467/);
  assert.match(calls[0], /season=1/);
  assert.match(calls[0], /episode=1/);

  const second = await fetchSegments({ imdbId: 'tt30971467', season: 1, episode: 1, isMovie: false });
  assert.equal(second.cached, true);
  assert.equal(calls.length, 1);
});

test('fetchSegments falls back to AniSkip using a MAL id', async (t) => {
  clearCache();
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('introdb')) return { ok: true, json: async () => ({}) };
    return { ok: true, json: async () => ANISKIP_SAMPLE };
  };
  t.after(() => {
    global.fetch = originalFetch;
    clearCache();
  });

  const result = await fetchSegments({ malId: 57864, episode: 1, episodeLengthSec: 2010 });
  assert.equal(result.source, 'aniskip');
  assert.equal(result.segments[0].type, 'intro');
  assert.ok(calls.some((url) => /aniskip\.com\/v2\/skip-times\/57864\/1/.test(url)));
});

test('resolveMalIdFromKitsu reads the myanimelist mapping', async (t) => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      data: [
        { attributes: { externalSite: 'anilist/anime', externalId: '100815' } },
        { attributes: { externalSite: 'myanimelist/anime', externalId: '57864' } },
      ],
    }),
  });
  t.after(() => {
    global.fetch = originalFetch;
  });
  assert.equal(await resolveMalIdFromKitsu(48434), 57864);
  assert.equal(await resolveMalIdFromKitsu('not-a-number'), null);
});
