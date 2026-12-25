import { Cache, makeRequest, createLogger } from '../utils/index.js';
import {
  arabicNormalized,
  containsArabic,
  francoVariants,
  latinFolded,
  originalTitleForms,
  plainTitle,
  titleMatches,
  variants,
} from '../parser/arabic.js';
import { localElcinemaNames } from './elcinema-index.js';
import type { MediaType } from './merge.js';

/**
 * elCinema bridge: Arabic works are indexed by Arabic/Franco names on releases while
 * Cinemeta/TMDB name them in Latin/English. Look up the other spelling on elCinema and
 * cache it so searches query both sides.
 */

const ELCINEMA_BASE = 'https://elcinema.com';
const SEARCH_TIMEOUT_MS = 4_000;
const TOTAL_TIMEOUT_MS = 6_000;
const CACHE_TTL = 6 * 60 * 60;

const logger = createLogger('elcinema');

const namesCache = Cache.getInstance<string, string[]>('elcinema:titles');

export interface ElcinemaLookupOptions {
  year?: number;
  type?: MediaType;
  /** IMDb id (`tt...`) for an instant local-index lookup. */
  imdbId?: string;
  /** TheTVDB numeric id for an instant local-index lookup. */
  tvdbId?: number;
  signal?: AbortSignal;
  /** Test hook: replace the network fetcher. */
  fetchPage?: (url: string, signal: AbortSignal) => Promise<string | undefined>;
}

function localLookupOptions(options: ElcinemaLookupOptions) {
  return {
    ...(options.year !== undefined ? { year: options.year } : {}),
    ...(options.type ? { type: options.type } : {}),
    ...(options.imdbId ? { imdbId: options.imdbId } : {}),
    ...(options.tvdbId !== undefined ? { tvdbId: options.tvdbId } : {}),
  };
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  lt: '<',
  gt: '>',
};

function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value
    .replace(/&#(\d+);/g, (match, code: string) => {
      const point = Number(code);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff
        ? String.fromCodePoint(point)
        : match;
    })
    .replace(/&#x([0-9a-f]+);/gi, (match, code: string) => {
      const point = Number.parseInt(code, 16);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff
        ? String.fromCodePoint(point)
        : match;
    })
    .replace(
      /&([a-z]+);/gi,
      (match, name: string) => ENTITIES[name.toLowerCase()] ?? match
    );
}

/** Test hook. */
export async function resetElcinemaCache(): Promise<void> {
  await namesCache.clear();
}

function titleText(page: string): string | undefined {
  const match = page.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match?.[1]) return undefined;
  return decodeHtmlEntities(match[1]).replace(/\s+/g, ' ').trim();
}

function stripTags(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function h1Text(page: string): string | undefined {
  const match = page.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  return match?.[1] ? stripTags(match[1]) : undefined;
}

/** Work ids of a search page, in order, deduplicated. */
export function workIds(page: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of page.matchAll(/\/work\/(\d+)/g)) {
    const id = match[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function titleSegments(title: string): string[] {
  return title
    .replace(/\s+-\s+/g, '|')
    .replace(/\s+–\s+/g, '|')
    .replace(/\s+\|\s+/g, '|')
    .split('|')
    .map((segment) => segment.trim())
    .filter(Boolean);
}

const KIND_WORDS = new Set([
  'movie',
  'movies',
  'series',
  'play',
  'program',
  'tv show',
  'film',
  'فيلم',
  'مسلسل',
  'مسرحيه',
  'مسرحية',
  'برنامج',
  'وثائقي',
]);

function isNoiseSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    lower.includes('elcinema') ||
    lower.includes('watch online') ||
    lower.includes('showtimes') ||
    segment.includes('مشاهدة') ||
    segment.includes('اونلاين') ||
    segment.includes('أونلاين') ||
    /^\d+$/.test(segment) ||
    /^\d{4}\b/.test(segment) ||
    KIND_WORDS.has(lower)
  );
}

function latinCount(value: string): number {
  return [...value].filter((char) => /[a-z]/i.test(char)).length;
}

function arabicCount(value: string): number {
  return [...value].filter((char) => containsArabic(char)).length;
}

/** The English name segment of a work page `<title>`. */
export function englishNameOf(page: string): string | undefined {
  const raw = titleText(page);
  if (!raw) return undefined;
  const candidates = titleSegments(raw)
    .filter((segment) => !isNoiseSegment(segment) && latinCount(segment) >= 2)
    .sort((a, b) => latinCount(b) - latinCount(a));
  const best = candidates[0];
  if (!best) return undefined;
  const withoutParen = best.match(/^(.*?)\s*\((19|20)\d{2}\)\s*$/);
  return (withoutParen?.[1] ?? best).trim() || undefined;
}

function cleanArabicName(value: string): string {
  let name = value.trim();
  for (let pass = 0; pass < 3; pass++) {
    const next = name.replace(
      /\s*\((?:ال)?(?:فيلم|مسلسل|مسرحيه|مسرحية|برنامج|وثائقي|جزء\s*\d+|\d{4})\)\s*$/u,
      ''
    );
    if (next === name) break;
    name = next.trim();
  }
  return name;
}

/** The Arabic title on an elCinema work page (`/work/<id>/`), if any. */
export function arabicNameOf(page: string): string | undefined {
  const raw = titleText(page);
  if (raw) {
    const candidates = titleSegments(raw)
      .filter(
        (segment) => !isNoiseSegment(segment) && arabicCount(segment) >= 2
      )
      .sort((a, b) => arabicCount(b) - arabicCount(a));
    const best = candidates[0];
    if (best) {
      const cleaned = cleanArabicName(best);
      if (containsArabic(cleaned)) return cleaned;
    }
  }
  const h1 = h1Text(page);
  if (!h1) return undefined;
  const beforeYear = h1.match(/^(.*?)\s*\((?:19|20)\d{2}\)/)?.[1]?.trim();
  if (beforeYear && containsArabic(beforeYear))
    return cleanArabicName(beforeYear);
  return undefined;
}

/** Year shown in the work page title, if any. */
export function workYear(page: string): number | undefined {
  const raw = titleText(page);
  const match = raw?.match(/\b(19\d{2}|20[0-2]\d)\b/);
  return match?.[1] ? Number(match[1]) : undefined;
}

/** Latin names on a work page: the English title segment plus the H1 alternate name. */
export function latinNamesOf(page: string): string[] {
  const out: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || latinCount(trimmed) < 2 || isNoiseSegment(trimmed)) return;
    if (
      !out.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())
    )
      out.push(trimmed);
  };
  const primary = englishNameOf(page);
  push(primary);
  const h1 = h1Text(page);
  if (h1) {
    const match = h1.match(/^(.*?)\s*\((19|20)\d{2}\)\s*(.*)$/);
    if (match) {
      const before = match[1]?.trim();
      const after = match[3]?.trim();
      if (after) push(after);
      if (before && latinCount(before) >= 2) push(before);
    }
  }
  return out;
}

async function defaultFetchPage(
  url: string,
  signal: AbortSignal
): Promise<string | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await makeRequest(url, {
        timeout: SEARCH_TIMEOUT_MS,
        headers: { accept: 'text/html' },
        signal,
      });
      if (response.status === 429 && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        continue;
      }
      if (response.status < 200 || response.status >= 300) return undefined;
      return await response.text();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function lookupOptions(options: ElcinemaLookupOptions) {
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(TOTAL_TIMEOUT_MS)])
    : AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const fetchPage = options.fetchPage ?? defaultFetchPage;
  return { signal, fetchPage };
}

function plainPrefix(query: string, candidate: string): boolean {
  const q = plainTitle(query);
  const c = plainTitle(candidate);
  if (!q || !c) return false;
  if (c === q) return true;
  return c.startsWith(q) || q.startsWith(c);
}

function latinRelevance(query: string, names: readonly string[]): number {
  const bases = [...variants(query), ...originalTitleForms(query)];
  let best = 0;
  for (const name of names) {
    if (titleMatches(bases, name)) best = Math.max(best, 3);
    else if (plainPrefix(query, name)) best = Math.max(best, 2);
    else {
      const queryWords = latinFolded(query)
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= 3);
      const nameWords = new Set(
        latinFolded(name)
          .split(/[^\p{L}\p{N}]+/u)
          .filter((word) => word.length >= 3)
      );
      if (queryWords.some((word) => nameWords.has(word)))
        best = Math.max(best, 1);
    }
  }
  return best;
}

/**
 * English/Latin names of an Arabic title from elCinema (search → work pages), best first.
 */
export async function elcinemaNames(
  title: string,
  options: ElcinemaLookupOptions = {}
): Promise<string[]> {
  const trimmed = title.trim();
  if (!containsArabic(trimmed)) return [];
  const local = await localElcinemaNames(trimmed, localLookupOptions(options));
  if (local.length) return local;
  const key = `ar:${arabicNormalized(trimmed)}`;
  const cached = await namesCache.get(key);
  if (cached) return cached;
  const { signal, fetchPage } = lookupOptions(options);
  const lookup = async (): Promise<string[]> => {
    const searchPage = await fetchPage(
      `${ELCINEMA_BASE}/search/?q=${encodeURIComponent(trimmed)}`,
      signal
    );
    if (!searchPage) return [];
    const ids = workIds(searchPage).slice(0, 3);
    if (!ids.length) return [];
    const franco = [
      ...francoVariants(trimmed),
      ...francoVariants(trimmed.replace(/ة/g, 'ا')),
    ];
    const bases = franco.length ? franco : variants(trimmed);
    const out: string[] = [];
    for (const id of ids) {
      const page = await fetchPage(`${ELCINEMA_BASE}/en/work/${id}/`, signal);
      if (!page) continue;
      const names = latinNamesOf(page);
      if (!names.some((name) => titleMatches(bases, name))) continue;
      for (const name of names) {
        if (out.length >= 2) break;
        if (
          !out.some((existing) => existing.toLowerCase() === name.toLowerCase())
        ) {
          out.push(name);
        }
      }
      if (out.length) break;
    }
    return out;
  };
  try {
    const result = await lookup();
    await namesCache.set(key, result, CACHE_TTL);
    return result;
  } catch (error) {
    logger.debug(`elCinema names lookup failed for ${trimmed}: ${error}`);
    return [];
  }
}

/**
 * Arabic names of a Latin/English title from elCinema (`/en/search/` → `/work/<id>/`).
 */
export async function elcinemaArabicNames(
  title: string,
  options: ElcinemaLookupOptions = {}
): Promise<string[]> {
  const trimmed = title.trim();
  if (!trimmed || containsArabic(trimmed)) return [];
  const local = await localElcinemaNames(trimmed, localLookupOptions(options));
  if (local.length) return local;
  const key = `en:${latinFolded(trimmed)}:${options.year ?? ''}`;
  const cached = await namesCache.get(key);
  if (cached) return cached;
  const { signal, fetchPage } = lookupOptions(options);
  const lookup = async (): Promise<string[]> => {
    const searchPage = await fetchPage(
      `${ELCINEMA_BASE}/en/search/?q=${encodeURIComponent(trimmed)}`,
      signal
    );
    if (!searchPage) return [];
    const ids = workIds(searchPage).slice(0, 3);
    if (!ids.length) return [];
    const entries: Array<{
      arabic: string;
      latinNames: string[];
      relevance: number;
      year?: number;
      order: number;
    }> = [];
    for (const [order, id] of ids.entries()) {
      const page = await fetchPage(`${ELCINEMA_BASE}/work/${id}/`, signal);
      if (!page) continue;
      const arabic = arabicNameOf(page);
      if (!arabic) continue;
      const year = workYear(page);
      let latinNames = latinNamesOf(page);
      let relevance = latinRelevance(trimmed, latinNames);
      if (relevance === 0) {
        const englishPage = await fetchPage(
          `${ELCINEMA_BASE}/en/work/${id}/`,
          signal
        );
        if (!englishPage) continue;
        const englishNames = latinNamesOf(englishPage);
        relevance = latinRelevance(trimmed, englishNames);
        if (relevance === 0) continue;
        latinNames = [...latinNames, ...englishNames];
      }
      entries.push({
        arabic,
        latinNames,
        relevance,
        ...(year !== undefined ? { year } : {}),
        order,
      });
      const exactYear =
        options.year === undefined ||
        (year !== undefined && Math.abs(year - options.year) <= 1);
      if (relevance >= 3 && exactYear) break;
    }
    entries.sort((a, b) => {
      if (b.relevance !== a.relevance) return b.relevance - a.relevance;
      if (options.year !== undefined) {
        const diffA =
          a.year !== undefined ? Math.abs(a.year - options.year) : 99;
        const diffB =
          b.year !== undefined ? Math.abs(b.year - options.year) : 99;
        if (diffA !== diffB) return diffA - diffB;
      }
      return a.order - b.order;
    });
    const best = entries[0];
    if (!best) return [];
    const out = [best.arabic];
    for (const name of best.latinNames) {
      if (out.length >= 3) break;
      if (name.toLowerCase() === trimmed.toLowerCase()) continue;
      if (out.some((existing) => existing.toLowerCase() === name.toLowerCase()))
        continue;
      out.push(name);
    }
    return out;
  };
  try {
    const result = await lookup();
    await namesCache.set(key, result, CACHE_TTL);
    return result;
  } catch (error) {
    logger.debug(`elCinema Arabic lookup failed for ${trimmed}: ${error}`);
    return [];
  }
}
