'use strict';

const INTRODB_BASE = 'https://api.introdb.app';
const ANISKIP_BASE = 'https://api.aniskip.com';
const KITSU_BASE = 'https://kitsu.io/api/edge';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 5 * 60 * 1000;

const cache = new Map();

async function fetchJson(url, { timeoutMs = 12_000, headers = {} } = {}) {
  const response = await fetch(url, {
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return response.json();
}

function segmentFromObject(type, value) {
  if (!value || typeof value !== 'object') return null;
  const startMs = Number.isFinite(value.start_ms)
    ? value.start_ms
    : Number.isFinite(value.startMs)
      ? value.startMs
      : Number.isFinite(value.start_sec)
        ? value.start_sec * 1000
        : null;
  const endMs = Number.isFinite(value.end_ms)
    ? value.end_ms
    : Number.isFinite(value.endMs)
      ? value.endMs
      : Number.isFinite(value.end_sec)
        ? value.end_sec * 1000
        : null;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return {
    type,
    startMs: Math.max(0, Math.round(startMs)),
    endMs: Math.round(endMs),
    confidence: Number.isFinite(value.confidence) ? value.confidence : null,
  };
}

function normalizeIntroDbResponse(data) {
  if (!data || typeof data !== 'object') return [];
  const segments = [];
  const push = (type, value) => {
    const segment = segmentFromObject(type, value);
    if (segment) segments.push(segment);
  };
  if (!data.no_intro) push('intro', data.intro);
  if (!data.no_recap) push('recap', data.recap);
  if (!data.no_outro) {
    push('outro', data.outro);
    push('outro', data.credits);
    push('post-credits', data.post_credits);
  }
  return segments.sort((a, b) => a.startMs - b.startMs);
}

function normalizeAniSkipResponse(data) {
  if (!data || !data.found || !Array.isArray(data.results)) return [];
  const segments = [];
  for (const result of data.results) {
    const interval = result && result.interval;
    if (!interval) continue;
    const type =
      result.skipType === 'op' || result.skipType === 'mixed-op'
        ? 'intro'
        : result.skipType === 'ed' || result.skipType === 'mixed-ed'
          ? 'outro'
          : null;
    if (!type) continue;
    const segment = segmentFromObject(type, {
      start_sec: interval.startTime,
      end_sec: interval.endTime,
      confidence: 1,
    });
    if (segment) segments.push(segment);
  }
  return segments.sort((a, b) => a.startMs - b.startMs);
}

async function fetchIntroDbSegments({ imdbId, season, episode, isMovie }) {
  if (!/^tt\d{7,8}$/i.test(String(imdbId || ''))) return [];
  const url = new URL('/segments', INTRODB_BASE);
  url.searchParams.set('imdb_id', imdbId);
  if (isMovie) {
    url.searchParams.set('is_movie', 'true');
  } else {
    if (!Number.isInteger(season) || season < 1) return [];
    if (!Number.isInteger(episode) || episode < 1) return [];
    url.searchParams.set('season', String(season));
    url.searchParams.set('episode', String(episode));
  }
  const data = await fetchJson(url);
  return normalizeIntroDbResponse(data);
}

async function resolveMalIdFromKitsu(kitsuId) {
  if (!/^\d+$/.test(String(kitsuId || ''))) return null;
  const data = await fetchJson(`${KITSU_BASE}/anime/${kitsuId}/mappings`);
  for (const mapping of (data && data.data) || []) {
    const attributes = mapping && mapping.attributes;
    if (!attributes) continue;
    if (/^myanimelist\/anime$/i.test(attributes.externalSite || '')) {
      const id = Number(attributes.externalId);
      if (Number.isInteger(id) && id > 0) return id;
    }
  }
  return null;
}

async function fetchAniSkipSegments({ malId, episode, episodeLengthSec }) {
  if (!Number.isInteger(malId) || malId < 1) return [];
  if (!Number.isInteger(episode) || episode < 1) return [];
  const url = new URL(`/v2/skip-times/${malId}/${episode}`, ANISKIP_BASE);
  for (const type of ['op', 'mixed-op', 'ed', 'mixed-ed']) url.searchParams.append('types[]', type);
  url.searchParams.set('episodeLength', String(Math.max(0, Math.round(Number(episodeLengthSec) || 0))));
  const data = await fetchJson(url);
  return normalizeAniSkipResponse(data);
}

function cacheKey(query) {
  return [
    query.imdbId || '',
    query.season == null ? '' : query.season,
    query.episode == null ? '' : query.episode,
    query.isMovie ? 'movie' : 'tv',
    query.malId || '',
    query.kitsuId || '',
  ].join('|');
}

async function fetchSegments(query = {}) {
  const key = cacheKey(query);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { ...cached.value, cached: true };
  }

  const errors = [];
  let source = null;
  let segments = [];

  if (query.imdbId) {
    try {
      segments = await fetchIntroDbSegments(query);
      if (segments.length) source = 'introdb';
    } catch (error) {
      errors.push(`IntroDB: ${error.message}`);
    }
  }

  if (!segments.length) {
    let malId = Number(query.malId) || null;
    if (!malId && query.kitsuId) {
      try {
        malId = await resolveMalIdFromKitsu(query.kitsuId);
      } catch (error) {
        errors.push(`Kitsu: ${error.message}`);
      }
    }
    if (malId) {
      try {
        segments = await fetchAniSkipSegments({
          malId,
          episode: Number(query.episode),
          episodeLengthSec: query.episodeLengthSec,
        });
        if (segments.length) source = source || 'aniskip';
      } catch (error) {
        errors.push(`AniSkip: ${error.message}`);
      }
    }
  }

  const value = { source, segments, errors };
  cache.set(key, {
    value,
    expiresAt: Date.now() + (segments.length ? CACHE_TTL_MS : FAILURE_TTL_MS),
  });
  return { ...value, cached: false };
}

function clearCache() {
  cache.clear();
}

module.exports = {
  INTRODB_BASE,
  ANISKIP_BASE,
  KITSU_BASE,
  segmentFromObject,
  normalizeIntroDbResponse,
  normalizeAniSkipResponse,
  fetchIntroDbSegments,
  fetchAniSkipSegments,
  resolveMalIdFromKitsu,
  fetchSegments,
  clearCache,
};
