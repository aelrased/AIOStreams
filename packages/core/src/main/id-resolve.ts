import { IdParser, makeRequest } from '../utils/index.js';
import {
  arabicNormalized,
  containsArabic,
  variants,
} from '../parser/arabic.js';
import { elcinemaNames } from '../metadata/elcinema.js';
import { localElcinemaWork } from '../metadata/elcinema-index.js';

/**
 * Resolve ids from other addons' catalogs (custom slugs, Tarboosh ids, embedded IMDb/TMDB ids)
 * to a canonical Stremio id AIOStreams' metadata/addons understand.
 */

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';
const CACHE_TTL_MS = 6 * 60 * 60_000;
const MAX_CACHE = 1000;

const cache = new Map<string, { value: string; expiresAt: number }>();

function cacheGet(key: string): string | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return hit.value;
}

function cacheSet(key: string, value: string): void {
  if (cache.size >= MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

export function resetCustomIdCacheForTests(): void {
  cache.clear();
}

export function splitEpisodeSuffix(id: string): {
  base: string;
  suffix: string;
} {
  const underscore = id.match(/^(.*?)_s(\d{1,3})e(\d{1,4})$/i);
  if (underscore?.[1]) {
    return {
      base: underscore[1],
      suffix: `:${Number(underscore[2])}:${Number(underscore[3])}`,
    };
  }
  const parts = id.split(':');
  if (
    parts.length >= 3 &&
    /^\d+$/.test(parts[parts.length - 1] ?? '') &&
    /^\d+$/.test(parts[parts.length - 2] ?? '')
  ) {
    return {
      base: parts.slice(0, -2).join(':'),
      suffix: `:${Number(parts[parts.length - 2])}:${Number(parts[parts.length - 1])}`,
    };
  }
  return { base: id, suffix: '' };
}

function decodeId(value: string): string {
  let out = value;
  for (let round = 0; round < 2; round++) {
    try {
      const decoded = decodeURIComponent(out.replace(/\+/g, ' '));
      if (decoded === out) break;
      out = decoded;
    } catch {
      break;
    }
  }
  return out;
}

const NOISE_SEGMENTS = new Set([
  'addon',
  'adult',
  'akoam',
  'akwam',
  'anilist',
  'arabcity',
  'arabp2p',
  'arabseed',
  'asa',
  'cimaclub',
  'egybest',
  'embed',
  'fansdb',
  'film',
  'hdtoday',
  'http',
  'https',
  'imdb',
  'javstash',
  'knaben',
  'krmzy',
  'mal',
  'movie',
  'movies',
  'mypornclub',
  'mycima',
  'play',
  'porn',
  'pornrips',
  'porndb',
  'performer',
  'recent',
  'scene',
  'scenes',
  'search',
  'studio',
  'ptube',
  'series',
  'show',
  'stash',
  'stream',
  'stremio',
  'tag',
  'tarboosh',
  'tmdb',
  'topcinema',
  'tpdb',
  'tv',
  'watch',
  'wecima',
  'wixct',
  'xxx',
  'xxxclub',
]);

function cleanDerivedTitle(value: string): string | undefined {
  let title = value.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  title = title
    .replace(
      /(^|\s)الموسم\s+(?:الاول|الأول|الثاني|الثالث|الرابع|الخامس|السادس|السابع|الثامن|التاسع|العاشر|\d+)(?=\s|$)/g,
      ' '
    )
    .replace(
      /(^|\s)(?:مدبلج|مدبلجة|مترجم|مترجمة|كامل|كاملة|حصري|اون\s*لاين|أون\s*لاين)(?=\s|$)/g,
      ' '
    )
    .replace(
      /\b(?:1080p|720p|480p|2160p|4k|web[- ]?dl|bluray|hdrip|x264|x265|hevc|aac)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
  title = title.replace(/^(?:مسلسل|مسلسلة|فيلم|برنامج|وثائقي)\s+/u, '').trim();
  if (title.length < 2 || !/\p{L}/u.test(title)) return undefined;
  return title;
}

/** Readable title hidden in ids such as `arabcity:akoam:movie:the-punisher...` or `krmzy:series~...`. */
export function titleFromCustomId(id: string): string | undefined {
  const decoded = decodeId(id);
  if (!decoded) return undefined;
  const parts = decoded.split(':');
  const candidates: Array<{ title: string; score: number }> = [];
  for (let segment of parts) {
    segment = segment.trim();
    if (
      !segment ||
      /^https?:\/\//i.test(segment) ||
      segment.includes('://') ||
      segment.includes('/')
    )
      continue;
    if (segment.includes('~')) {
      const after = segment.slice(segment.lastIndexOf('~') + 1);
      if (after) segment = after;
    }
    const lower = segment.toLowerCase();
    if (NOISE_SEGMENTS.has(lower)) continue;
    if (
      /^www\.|^[a-z0-9-]+\.(?:com|net|org|tv|me|xyz|info|co)(?:\/|$)/i.test(
        segment
      )
    )
      continue;
    const hasSeparator = /[._\-\s]/.test(segment);
    if (!hasSeparator && /[a-z]\d|\d[a-z]/i.test(segment)) continue;
    if (/^[\d\s._-]+$/.test(segment)) continue;
    if (
      /^(?:tarboosh|wixct|tmdb|mal|asa|pornrips|porndb|stash|fansdb|tpdb|jstrm|jstrg|pt)[-_]?\d/i.test(
        segment
      )
    )
      continue;
    const spaced = segment.replace(/[-_]+/g, ' ');
    const rawWords = spaced.split(/\s+/).filter(Boolean);
    if (
      rawWords.length &&
      rawWords.every((word) => /^(?:[a-z]+\d+|\d+[a-z]+\d*)$/i.test(word))
    )
      continue;
    const title = cleanDerivedTitle(spaced);
    if (!title) continue;
    const words = title.split(/\s+/).filter(Boolean);
    const score =
      words.length * 10 +
      (containsArabic(title) ? 8 : 0) +
      Math.min(title.length, 60) / 10;
    candidates.push({ title, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.title;
}

function canonicalFromText(
  decoded: string,
  type: string,
  suffix: string
): string | undefined {
  const imdb = decoded.match(/tt\d{5,10}/i);
  if (imdb?.[0]) return `${imdb[0].toLowerCase()}${suffix}`;

  const tarboosh = decoded.match(
    /^(?:tarboosh|wixct)[^:\-_]+[:\-_]([^:\-_]+)/i
  );
  if (tarboosh?.[1]) {
    const last = tarboosh[1];
    const digits = last.match(/(\d{2,9})/);
    if (digits?.[1]) {
      const id = `tmdb:${digits[1]}${suffix}`;
      if (IdParser.parse(id, type)) return id;
    }
  }

  const patterns: Array<[RegExp, string]> = [
    [/(?:the)?movie(?:db)?[:=\-_](?:tv|series|show|movie|film[:=\-_])?(\d{2,9})/i, 'tmdb'],
    [/tmdb[:=\-_](?:tv|series|show|movie|film[:=\-_])?(\d{2,9})/i, 'tmdb'],
    [/(?:the)?tvdb[:=\-_](\d{2,9})/i, 'tvdb'],
    [/(?:^|[:\-_])mal[:=\-_](\d{1,9})/i, 'mal'],
    [/(?:^|[:\-_])kitsu[:=\-_](\d{1,9})/i, 'kitsu'],
    [/(?:^|[:\-_])anilist[:=\-_](\d{1,9})/i, 'anilist'],
    [/(?:^|[:\-_])anidb[:=\-_](\d{1,9})/i, 'anidb'],
  ];
  for (const [pattern, prefix] of patterns) {
    const match = decoded.match(pattern);
    if (!match?.[1]) continue;
    const id = `${prefix}:${match[1]}${suffix}`;
    if (IdParser.parse(id, type)) return id;
  }
  return undefined;
}

function normaliseTitle(value: string): string {
  return arabicNormalized(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleScore(wanted: string, candidate: string): number {
  const q = normaliseTitle(wanted);
  const n = normaliseTitle(candidate);
  if (!q || !n) return 0;
  if (q === n) return 100;
  if (n.includes(q) || q.includes(n)) {
    return 60 + (20 * Math.min(q.length, n.length)) / Math.max(q.length, n.length);
  }
  const qTokens = new Set(q.split(' ').filter((token) => token.length > 1));
  const nTokens = new Set(n.split(' ').filter((token) => token.length > 1));
  if (!qTokens.size || !nTokens.size) return 0;
  const overlap = [...qTokens].filter((token) => nTokens.has(token)).length;
  return overlap ? (60 * overlap) / Math.max(qTokens.size, nTokens.size) : 0;
}

/**
 * Resolve a title through the local elCinema catalogue before any network call. Works for
 * Arabic, Latin and Franco titles and needs no external request; the returned id has no
 * season/episode suffix (the caller adds it).
 */
async function resolveLocalElcinemaId(
  title: string,
  type: string
): Promise<string | undefined> {
  const mediaType =
    type === 'movie' ? 'movie' : type === 'series' ? 'series' : undefined;
  try {
    const work = await localElcinemaWork(
      title,
      mediaType ? { type: mediaType } : {}
    );
    // Only redirect to an elCinema entry that actually represents an Arabic
    // title; an English-only catalogue entry must not shadow Cinemeta for a
    // foreign work.
    if (!work?.ar) return undefined;
    if (work.imdbId) return work.imdbId;
    if (mediaType === 'series' && work.tvdbId !== undefined) {
      const id = `tvdb:${work.tvdbId}`;
      if (IdParser.parse(id, type)) return id;
    }
  } catch {
    // The local catalogue is optional; Cinemeta remains the fallback.
  }
  return undefined;
}

async function searchCinemetaId(
  title: string,
  type: string
): Promise<string | undefined> {
  const queries = new Set<string>([title, ...variants(title)]);
  if (containsArabic(title)) {
    try {
      const latin = await elcinemaNames(title);
      for (const name of latin.slice(0, 4)) queries.add(name);
    } catch {
      // elCinema is best-effort; Cinemeta may still answer directly.
    }
  }
  for (const query of [...queries].slice(0, 6)) {
    try {
      const url = `${CINEMETA_BASE}/catalog/${encodeURIComponent(type)}/top/search=${encodeURIComponent(query)}.json`;
      const response = await makeRequest(url, { timeout: 5000 });
      if (!response.ok) continue;
      const body = (await response.json()) as {
        metas?: Array<{ id?: string; name?: string }>;
      };
      const rows = (body.metas ?? []).filter(
        (meta) => typeof meta.id === 'string' && /^tt\d+$/i.test(meta.id)
      );
      if (!rows.length) continue;
      let best: string | undefined;
      let bestScore = 0;
      for (const row of rows.slice(0, 8)) {
        const score = titleScore(title, row.name ?? '');
        if (score > bestScore) {
          bestScore = score;
          best = row.id;
        }
      }
      if (best && bestScore > 0) return best.toLowerCase();
      const first = rows[0]?.id;
      if (first) return first.toLowerCase();
    } catch {
      // Try the next spelling.
    }
  }
  return undefined;
}

/**
 * If `id` is already a Stremio id AIOStreams understands, return it unchanged. Otherwise map
 * embedded IDs/tarboosh slugs to a supported id, or look up a readable title on Cinemeta.
 */
export async function resolveCustomStreamId(
  type: string,
  id: string
): Promise<string> {
  if (IdParser.parse(id, type)) return id;
  const key = `${type}:${id}`;
  const cached = cacheGet(key);
  if (cached !== undefined) return cached;
  const decoded = decodeId(id);
  const { base, suffix } = splitEpisodeSuffix(decoded);
  let resolved = canonicalFromText(base, type, suffix);
  if (!resolved) {
    const title = titleFromCustomId(base);
    if (title) {
      const local = await resolveLocalElcinemaId(title, type);
      const imdb = local ? undefined : await searchCinemetaId(title, type);
      if (local) resolved = `${local}${suffix}`;
      else if (imdb) resolved = `${imdb}${suffix}`;
    }
  }
  if (resolved && IdParser.parse(resolved, type)) {
    cacheSet(key, resolved);
    return resolved;
  }
  return id;
}
