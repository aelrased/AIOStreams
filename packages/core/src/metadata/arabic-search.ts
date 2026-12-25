import { Cache, makeRequest } from '../utils/index.js';
import {
  arabicNormalized,
  containsArabic,
  francoVariants,
  isArabicCountry,
  isArabicLanguage,
  normalizeDigits,
  originalTitleForms,
} from '../parser/arabic.js';
import {
  elcinemaArabicNames,
  elcinemaNames,
  type ElcinemaLookupOptions,
} from './elcinema.js';
import { localElcinemaWork } from './elcinema-index.js';
import type { MediaType } from './merge.js';
import type { MetadataTitle } from './utils.js';

const PUBLIC_TITLES_CACHE_TTL = 6 * 60 * 60;
const publicTitlesCache = Cache.getInstance<string, string[]>(
  'arabic:tmdb-public-titles'
);

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  lt: '<',
  gt: '>',
};

function decodeHtmlEntities(value: string): string {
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
      (match, name: string) => HTML_ENTITIES[name.toLowerCase()] ?? match
    );
}

/** Release-friendly transliterations from TMDB's public `/titles` page (no API key needed). */
export function parseTmdbPublicTitles(page: string): string[] {
  const out: string[] = [];
  const skip = new Set(['title', 'language', 'region', 'iso 639-1']);
  for (const match of page.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)) {
    const text = decodeHtmlEntities(
      String(match[1] ?? '').replace(/<[^>]+>/g, ' ')
    )
      .replace(/\s+/g, ' ')
      .trim();
    if (
      !text ||
      text.length > 180 ||
      skip.has(text.toLowerCase()) ||
      !/[\p{L}]/u.test(text) ||
      !/[a-z\u0600-\u06ff]/i.test(text)
    )
      continue;
    if (!out.includes(text)) out.push(text);
    if (out.length >= 12) break;
  }
  return out;
}

export async function tmdbPublicTitles(options: {
  id: number;
  mediaType: 'movie' | 'series';
  language?: string;
}): Promise<string[]> {
  const id = Math.trunc(options.id);
  if (!Number.isFinite(id) || id <= 0) return [];
  const kind = options.mediaType === 'movie' ? 'movie' : 'tv';
  const language = options.language?.trim() || 'ar';
  const key = `${kind}:${id}:${language.toLowerCase()}`;
  const cached = await publicTitlesCache.get(key);
  if (cached) return cached;
  try {
    const response = await makeRequest(
      `https://www.themoviedb.org/${kind}/${id}/titles?language=${encodeURIComponent(language)}`,
      {
        timeout: 6000,
        headers: { accept: 'text/html', 'user-agent': 'AIOStreams/1.0' },
      }
    );
    const titles = response.ok
      ? parseTmdbPublicTitles(await response.text())
      : [];
    await publicTitlesCache.set(key, titles, PUBLIC_TITLES_CACHE_TTL);
    return titles;
  } catch {
    return [];
  }
}

/** Countries whose productions commonly use Arabic release names. */
const ARAB_COUNTRIES = new Set([
  'SA',
  'AE',
  'EG',
  'QA',
  'KW',
  'BH',
  'OM',
  'JO',
  'LB',
  'SY',
  'IQ',
  'YE',
  'SD',
  'LY',
  'TN',
  'DZ',
  'MA',
  'MR',
  'SO',
  'DJ',
  'PS',
  'KM',
]);

export interface ArabicEnrichmentInput {
  title: string;
  titles: MetadataTitle[];
  originalLanguage?: string;
  country?: string;
  year?: number;
  type?: MediaType;
  imdbId?: string;
  tvdbId?: number;
  /** TMDB public `/titles` rows, or a lazy loader for no-key profiles. */
  publicTitles?: string[] | (() => Promise<string[]>);
}

export interface ArabicEnrichment {
  /** New aliases to merge into metadata.titles (Arabic, Franco and elCinema spellings). */
  aliases: MetadataTitle[];
  /** Ordered search spellings for Arabic-related works (Latin aliases first). */
  arabicTitles: string[];
}

/**
 * Builds Arabic/Franco search aliases for a work from its existing metadata titles and
 * elCinema. Used for both query generation and release-title matching.
 */
export async function enrichArabicTitles(
  input: ArabicEnrichmentInput,
  options: ElcinemaLookupOptions = {}
): Promise<ArabicEnrichment> {
  const existing = input.titles.map((t) => t.title);
  const arabicExisting = unique(existing.filter(containsArabic));
  const countryRelevant = Boolean(
    input.country &&
    (ARAB_COUNTRIES.has(input.country.toUpperCase()) ||
      isArabicCountry(input.country))
  );
  const localLookup = {
    ...(input.year !== undefined ? { year: input.year } : {}),
    ...(input.type ? { type: input.type } : {}),
    ...(input.imdbId ? { imdbId: input.imdbId } : {}),
    ...(input.tvdbId !== undefined ? { tvdbId: input.tvdbId } : {}),
  };
  const metadataRelevant =
    arabicExisting.length > 0 ||
    input.originalLanguage?.toLowerCase() === 'ar' ||
    input.originalLanguage?.toLowerCase() === 'ara' ||
    isArabicLanguage(input.originalLanguage) ||
    countryRelevant;
  // A direct hit in the local elCinema catalogue is enough to enrich even when the
  // metadata source omitted the work's language and country (common for Cinemeta).
  const localMatch = metadataRelevant
    ? undefined
    : await localElcinemaWork(input.title || existing[0] || '', localLookup);
  if (!metadataRelevant && !localMatch) {
    return { aliases: [], arabicTitles: [] };
  }

  const latinNames: string[] = [];
  const extraArabic: string[] = [];
  const franco: string[] = [];

  const publicTitles =
    typeof input.publicTitles === 'function'
      ? await input.publicTitles().catch(() => [] as string[])
      : (input.publicTitles ?? []);
  for (const title of publicTitles) {
    const trimmed = title.trim();
    if (!trimmed) continue;
    if (containsArabic(trimmed)) push(extraArabic, trimmed);
    else push(latinNames, trimmed);
  }

  const lookupOptions: ElcinemaLookupOptions = {
    ...options,
    year: input.year,
    ...(input.type ? { type: input.type } : {}),
    ...(input.imdbId ? { imdbId: input.imdbId } : {}),
    ...(input.tvdbId !== undefined ? { tvdbId: input.tvdbId } : {}),
  };

  // Public TMDB aliases sometimes contain only Latin names; still ask elCinema when no
  // Arabic spelling was returned instead of skipping it merely because the list was non-empty.
  const publicHasArabic = publicTitles.some((title) => containsArabic(title));
  if (!publicHasArabic) {
    for (const title of arabicExisting.slice(0, 2)) {
      const found = await elcinemaNames(title, lookupOptions);
      for (const name of found) {
        if (containsArabic(name)) push(extraArabic, name);
        else push(latinNames, name);
      }
    }

    if (arabicExisting.length === 0) {
      const query = input.title || existing[0];
      if (query) {
        const found = await elcinemaArabicNames(query, lookupOptions);
        for (const name of found) {
          if (containsArabic(name)) push(extraArabic, name);
          else push(latinNames, name);
        }
      }
    }
  }

  for (const title of [...arabicExisting, ...extraArabic].slice(0, 2)) {
    for (const form of francoVariants(title)) push(franco, form);
  }

  const aliases: MetadataTitle[] = [];
  const seen = new Set(existing.map((title) => title.toLowerCase()));
  const addAlias = (title: string | undefined, language: string) => {
    const trimmed = title?.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push({ title: trimmed, language });
  };

  for (const name of latinNames) addAlias(name, 'ar');
  for (const name of franco) addAlias(name, 'ar');
  for (const name of extraArabic) addAlias(name, 'ar');
  for (const title of arabicExisting) {
    addAlias(normalizeDigits(arabicNormalized(title)), 'ar');
    addAlias(title, 'ar');
  }
  for (const title of existing.filter(containsArabic)) {
    addAlias(title, 'ar');
  }
  for (const title of [...existing, ...arabicExisting, ...extraArabic]) {
    for (const form of originalTitleForms(title)) addAlias(form, 'ar');
  }

  // Ordered search spellings: elCinema transliterations, Franco forms, the original-language
  // Latin title (e.g. Turkish "Yalan"), then normalized/original Arabic titles.
  const arabicTitles: string[] = [];
  const seenSearch = new Set<string>();
  const pushSearch = (title: string) => {
    const trimmed = title.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seenSearch.has(key) || arabicTitles.length >= 8) return;
    seenSearch.add(key);
    arabicTitles.push(trimmed);
  };
  for (const name of latinNames) pushSearch(name);
  if (input.originalLanguage) {
    const originalCode = input.originalLanguage.toLowerCase();
    for (const entry of input.titles) {
      if (
        entry.language?.toLowerCase() === originalCode &&
        !containsArabic(entry.title) &&
        entry.title.toLowerCase() !== input.title.toLowerCase()
      ) {
        pushSearch(entry.title);
      }
    }
  }
  for (const title of extraArabic) pushSearch(arabicNormalized(title));
  for (const title of arabicExisting) {
    pushSearch(arabicNormalized(title));
    pushSearch(title);
  }
  for (const name of franco) pushSearch(name);
  for (const title of input.titles) {
    if (containsArabic(title.title)) pushSearch(title.title);
  }

  return { aliases, arabicTitles };
}

function unique(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function push(list: string[], value: string): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  if (
    !list.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())
  ) {
    list.push(trimmed);
  }
}
