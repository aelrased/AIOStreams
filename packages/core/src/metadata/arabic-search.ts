import {
  arabicNormalized,
  containsArabic,
  francoVariants,
  normalizeDigits,
  originalTitleForms,
} from '../parser/arabic.js';
import {
  elcinemaArabicNames,
  elcinemaNames,
  type ElcinemaLookupOptions,
} from './elcinema.js';
import type { MetadataTitle } from './utils.js';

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
    input.country && ARAB_COUNTRIES.has(input.country.toUpperCase())
  );
  const relevant =
    arabicExisting.length > 0 ||
    input.originalLanguage?.toLowerCase() === 'ar' ||
    input.originalLanguage?.toLowerCase() === 'ara' ||
    countryRelevant;
  if (!relevant) return { aliases: [], arabicTitles: [] };

  const latinNames: string[] = [];
  const extraArabic: string[] = [];
  const franco: string[] = [];

  for (const title of arabicExisting.slice(0, 2)) {
    const found = await elcinemaNames(title, { ...options, year: input.year });
    for (const name of found) {
      if (containsArabic(name)) push(extraArabic, name);
      else push(latinNames, name);
    }
  }

  if (arabicExisting.length === 0) {
    const query = input.title || existing[0];
    if (query) {
      const found = await elcinemaArabicNames(query, {
        ...options,
        year: input.year,
      });
      for (const name of found) {
        if (containsArabic(name)) push(extraArabic, name);
        else push(latinNames, name);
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
