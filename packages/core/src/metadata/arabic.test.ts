import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Load the core entry point first; the builtins' dependency graph needs it.
import '../index.js';
import { z } from 'zod';
import {
  arabicNormalized,
  containsArabic,
  francoVariants,
  latinTransliterationVariants,
  parseReleaseTiming,
  timingMatches,
  titleMatches,
  variants,
} from '../parser/arabic.js';
import FileParser from '../parser/file.js';
import {
  arabicNameOf,
  elcinemaArabicNames,
  elcinemaNames,
  englishNameOf,
  latinNamesOf,
  resetElcinemaCache,
  workIds,
} from './elcinema.js';
import {
  elcinemaLocalNames,
  findElcinemaWork,
  parseElcinemaIndex,
  resetElcinemaIndexCache,
} from './elcinema-index.js';
import { enrichArabicTitles, parseTmdbPublicTitles } from './arabic-search.js';
import {
  BaseDebridAddon,
  type SearchMetadata,
} from '../builtins/base/debrid.js';
import { IdParser, type ParsedId } from '../utils/index.js';
import { createLogger } from '../logging/logger.js';
import { initialiseConfig } from '../config/index.js';
import { closeDb, initDb } from '../db/db.js';

const TEST_DB = `/tmp/opencode/aios-arabic-test-${process.pid}.db`;

before(async () => {
  await initDb(`sqlite:${TEST_DB}`);
  await initialiseConfig();
});

after(async () => {
  await closeDb();
});

class QueryAddon extends BaseDebridAddon<Record<string, never>> {
  readonly id = 'query-test';
  readonly name = 'Query Test';
  readonly version = '1.0.0';
  readonly logger = createLogger('query-test');

  constructor() {
    super({}, z.object({}));
  }

  protected async _searchTorrents() {
    return [];
  }

  protected async _searchNzbs() {
    return [];
  }

  queries(
    parsedId: ParsedId,
    metadata: SearchMetadata,
    options?: { titleLanguages?: string[] }
  ) {
    return this.buildQueries(parsedId, metadata, options);
  }
}

describe('Arabic title helpers', () => {
  it('builds Arabic/Franco variants and matches Franco release names', () => {
    const title = 'الفيل الأزرق';
    assert.ok(containsArabic(title));
    const franco = francoVariants(title);
    assert.ok(franco.length > 0);
    assert.ok(franco.some((name) => /fil/i.test(name)));
    assert.ok(variants(title).some((name) => containsArabic(name)));
    assert.ok(
      titleMatches(
        [...variants(title), ...franco],
        'El.Feel.El.Azraq.2014.1080p.WEB-DL'
      )
    );
  });

  it('folds all Arabic hamza forms and marks for matching', () => {
    assert.equal(arabicNormalized('آخر'), 'اخر');
    assert.equal(arabicNormalized('مسؤول'), 'مسوول');
    assert.equal(arabicNormalized('مسئول'), 'مسيول');
    assert.equal(arabicNormalized('رسائل'), 'رسايل');
    assert.equal(arabicNormalized('جزء'), 'جز');
    assert.equal(arabicNormalized('مُسْتَشْفَى'), 'مستشفي');
    assert.equal(arabicNormalized('مدرسة'), 'مدرسه');
  });

  it('matches Arabic title words in any order and folded hamza spellings', () => {
    assert.ok(titleMatches(['الفيل الأزرق'], 'الأزرق.الفيل.2014.1080p.WEB-DL'));
    assert.ok(titleMatches(['آخر من يحبك'], 'من.يحبك.اخر.2025.1080p.WEB-DL'));
    assert.ok(titleMatches(['رسائل'], 'رسايل.2024.1080p.WEB-DL'));
    assert.ok(titleMatches(['طالع نازل'], 'نازل.طالع.الحلقة.3.1080p'));
    assert.ok(
      titleMatches(['طالع نازل: الحب اللي كان'], 'نازل.طالع.2026.1080p')
    );
    // A missing title word or a one-word title inside a longer release must not match.
    assert.equal(
      titleMatches(['الفيل الأزرق'], 'الأزرق.2014.1080p.WEB-DL'),
      false
    );
    assert.equal(
      titleMatches(['الفيل'], 'الفيل.الأزرق.2014.1080p.WEB-DL'),
      false
    );
  });

  it('matches Franco transliterations and Arabic episode timing', () => {
    const bases = ["Tale' Nazel: El Hob Elli Kan", "Tale' Nazel", 'طالع نازل'];
    assert.ok(
      titleMatches(
        bases,
        'Tale.Nazel.El.Hob.Elli.Kan.S01E03.2160p.SHAHID.WEB-DL'
      )
    );
    assert.ok(titleMatches(bases, 'Talea.Nazel.S01E03.2160p.SHAHID.WEB-DL'));
    assert.deepEqual(parseReleaseTiming('Tale.Nazel.S01E03.1080p'), {
      season: 1,
      episode: 3,
    });
    assert.equal(
      timingMatches(parseReleaseTiming('طالع نازل الحلقة 3'), 1, 3, 2026),
      true
    );
    assert.equal(
      timingMatches(parseReleaseTiming('طالع نازل الحلقة 4'), 1, 3, 2026),
      false
    );
  });

  it('accepts Franco and Arabic release titles during release validation', async () => {
    const { isTitleWrong } = await import('../debrid/utils.js');
    const titles = [
      'Up and Down',
      "Tale' Nazel: El Hob Elli Kan",
      "Tale' Nazel",
      'طالع نازل',
    ];
    assert.equal(isTitleWrong({ title: 'Talea Nazel' }, { titles }), false);
    assert.equal(
      isTitleWrong({ title: 'طالع نازل الحلقة 3' }, { titles }),
      false
    );
  });

  it('parses elCinema pages and fetches names through the injected fetcher', async () => {
    const searchPage =
      '<a href="/work/123/">فيلم</a><a href="/work/123/">x</a>';
    assert.deepEqual(workIds(searchPage), ['123']);
    assert.equal(
      englishNameOf(
        '<title>El Feel El Azraq (2014) - elCinema.com</title><h1>El Feel El Azraq (2014)</h1>'
      ),
      'El Feel El Azraq'
    );
    assert.equal(
      arabicNameOf(
        '<title>الفيل الأزرق (2014) - elCinema.com</title><h1>الفيل الأزرق (2014)</h1>'
      ),
      'الفيل الأزرق'
    );
    assert.ok(
      latinNamesOf(
        '<title>The Blue Elephant (2014) - elCinema.com</title><h1>The Blue Elephant (2014)</h1>'
      ).includes('The Blue Elephant')
    );

    await resetElcinemaCache();
    const pages = new Map([
      [
        'https://elcinema.com/search/?q=' + encodeURIComponent('الفيل الأزرق'),
        '<a href="/work/9001/">work</a>',
      ],
      [
        'https://elcinema.com/en/work/9001/',
        '<title>El Feel El Azraq (2014) - elCinema.com</title><h1>El Feel El Azraq (2014)</h1>',
      ],
      [
        'https://elcinema.com/en/search/?q=' +
          encodeURIComponent('The Blue Elephant'),
        '<a href="/work/9002/">work</a>',
      ],
      [
        'https://elcinema.com/work/9002/',
        '<title>الفيل الأزرق (2014) - elCinema.com</title><h1>الفيل الأزرق (2014)</h1>',
      ],
      [
        'https://elcinema.com/en/work/9002/',
        '<title>The Blue Elephant (2014) - elCinema.com</title><h1>The Blue Elephant (2014)</h1>',
      ],
    ]);
    const fetched = await elcinemaArabicNames('The Blue Elephant', {
      year: 2014,
      fetchPage: async (url) => pages.get(url),
    });
    assert.equal(fetched[0], 'الفيل الأزرق');
    const latin = await elcinemaNames('الفيل الأزرق', {
      year: 2014,
      fetchPage: async (url) => pages.get(url),
    });
    assert.ok(latin.includes('El Feel El Azraq'));
  });

  it('enriches Arabic metadata with elCinema/Franco aliases for matching and queries', async () => {
    await resetElcinemaCache();
    const noFetch = async () => undefined;
    const result = await enrichArabicTitles(
      {
        title: 'الكذبة',
        titles: [
          { title: 'الكذبة', language: 'ar' },
          { title: 'Lie', language: 'en' },
        ],
        originalLanguage: 'ar',
        year: 2024,
      },
      { fetchPage: noFetch }
    );
    assert.ok(result.arabicTitles.some((title) => containsArabic(title)));
    assert.ok(result.arabicTitles.some((title) => /k|y/i.test(title)));
    assert.ok(result.aliases.some((alias) => containsArabic(alias.title)));
    assert.ok(result.aliases.some((alias) => !containsArabic(alias.title)));
  });

  it('skips Arabic enrichment for clearly foreign works with an Arabic translation', async () => {
    const result = await enrichArabicTitles(
      {
        title: 'Inception',
        titles: [
          { title: 'Inception', language: 'en' },
          { title: 'بداية', language: 'ar' },
        ],
        originalLanguage: 'en',
        country: 'US',
        year: 2010,
      },
      {
        fetchPage: async () => {
          throw new Error('foreign works must not trigger elCinema requests');
        },
      }
    );
    assert.deepEqual(result.aliases, []);
    assert.deepEqual(result.arabicTitles, []);
  });

  it('uses public TMDB titles for no-key Arabic works', async () => {
    const page =
      "<table><tr><td>Language</td></tr><tr><td>Tale' Nazel: El Hob Elli Kan</td></tr><tr><td>طالع نازل: الحب اللي كان</td></tr></table>";
    const publicTitles = parseTmdbPublicTitles(page);
    assert.deepEqual(publicTitles, [
      "Tale' Nazel: El Hob Elli Kan",
      'طالع نازل: الحب اللي كان',
    ]);
    const result = await enrichArabicTitles(
      {
        title: 'Up and Down',
        titles: [{ title: 'Up and Down', language: 'en' }],
        country: 'Egypt',
        year: 2026,
        publicTitles,
      },
      { fetchPage: async () => undefined }
    );
    assert.equal(result.arabicTitles[0], "Tale' Nazel: El Hob Elli Kan");
    assert.ok(result.arabicTitles.includes('طالع نازل: الحب اللي كان'));
    assert.ok(
      result.aliases.some(
        (alias) => alias.title === "Tale' Nazel: El Hob Elli Kan"
      )
    );
  });

  it('includes Arabic aliases in default built-in scraper queries', () => {
    const addon = new QueryAddon();
    const parsedId = IdParser.parse('tt1234567:1:2', 'series');
    assert.ok(parsedId);
    const metadata: SearchMetadata = {
      primaryTitle: 'Lie',
      titles: ['Lie', 'Yalan', 'الكذبة'],
      titlesWithLang: [
        { title: 'Lie', language: 'en' },
        { title: 'Yalan', language: 'tr' },
        { title: 'الكذبة', language: 'ar' },
      ],
      arabicTitles: ['Al Kedba', 'Yalan', 'الكذبة', 'Al Kethba'],
      year: 2024,
      originalLanguage: 'tr',
    };
    const queries = addon.queries(parsedId, metadata, {
      titleLanguages: ['default'],
    });
    const lowered = queries.map((query) => query.toLowerCase());
    assert.ok(lowered.includes('lie s01e02'), JSON.stringify(queries));
    assert.ok(lowered.includes('yalan s01e02'), JSON.stringify(queries));
    assert.ok(lowered.includes('al kedba s01e02'), JSON.stringify(queries));
    assert.ok(
      queries.some((query) => containsArabic(query)),
      JSON.stringify(queries)
    );
  });

  it('adds Arabic episode-name queries for series', () => {
    const addon = new QueryAddon();
    const parsedId = IdParser.parse('tt48434821:1:3', 'series');
    assert.ok(parsedId);
    const metadata: SearchMetadata = {
      primaryTitle: 'طالع نازل',
      titles: ['طالع نازل'],
      titlesWithLang: [{ title: 'طالع نازل', language: 'ar' }],
      arabicTitles: ['طالع نازل'],
      year: 2026,
      originalLanguage: 'ar',
      season: 1,
      episode: 3,
    };
    const queries = addon.queries(parsedId, metadata, {
      titleLanguages: ['default'],
    });
    assert.ok(
      queries.some((query) => query.includes('الحلقة 3')),
      JSON.stringify(queries)
    );
  });

  it('generates common Latin transliteration variants for Arabic titles', () => {
    const lower = (values: string[]) =>
      values.map((value) => value.toLowerCase());
    assert.ok(
      lower(latinTransliterationVariants('Al-Heiba')).includes('al-hayba')
    );
    assert.ok(
      lower(latinTransliterationVariants('Al-Heiba')).includes('al-haiba')
    );
    assert.ok(
      lower(latinTransliterationVariants('Abo Al Arousa')).includes(
        'abu el arousa'
      )
    );
    assert.ok(
      lower(latinTransliterationVariants('Abu El 3arosa')).includes(
        'abu el arousa'
      )
    );
  });

  it('queries Arabic and transliterated Atlas spellings for Al Hayba and Abu El Arousa', () => {
    const addon = new QueryAddon();

    const abuId = IdParser.parse('tt12323772:1:1', 'series');
    assert.ok(abuId);
    const abuQueries = addon
      .queries(
        abuId,
        {
          primaryTitle: 'Father of the Bride',
          titles: [
            'Father of the Bride',
            'Abo Al Arousa',
            'Abu El 3arosa',
            'أبو العروسة',
          ],
          titlesWithLang: [
            { title: 'Father of the Bride', language: 'en' },
            { title: 'أبو العروسة', language: 'ar' },
          ],
          arabicTitles: [
            'Abo Al Arousa',
            'Abu El 3arosa',
            'ابو العروسه',
            'أبو العروسة',
            'Abu Al Arousa',
            'Abu El Arousa',
            'Abu Al Aroussa',
            'Abu El Aroussa',
          ],
          year: 2017,
          originalLanguage: 'ar',
        },
        { titleLanguages: ['default'] }
      )
      .map((query) => query.toLowerCase());
    assert.ok(
      abuQueries.some(
        (query) =>
          query.includes('أبو العروسة') || query.includes('ابو العروسه')
      ),
      JSON.stringify(abuQueries)
    );
    assert.ok(
      abuQueries.includes('abu el arousa s01e01'),
      JSON.stringify(abuQueries)
    );
    assert.ok(
      abuQueries.includes('abu al arousa s01e01'),
      JSON.stringify(abuQueries)
    );

    const haybaId = IdParser.parse('tt7035576:1:1', 'series');
    assert.ok(haybaId);
    const haybaQueries = addon
      .queries(
        haybaId,
        {
          primaryTitle: 'Al Hayba',
          titles: ['Al Hayba', 'Al-Heiba', 'الهيبة'],
          titlesWithLang: [
            { title: 'Al Hayba', language: 'en' },
            { title: 'الهيبة', language: 'ar' },
          ],
          arabicTitles: [
            'Al-Heiba',
            'Al Hayba',
            'الهيبه',
            'الهيبة',
            'El-Heiba',
            'Al-Hayba',
            'El-Hayba',
            'Al-Haiba',
          ],
          year: 2017,
          originalLanguage: 'ar',
        },
        { titleLanguages: ['default'] }
      )
      .map((query) => query.toLowerCase());
    assert.ok(
      haybaQueries.includes('al heiba s01e01'),
      JSON.stringify(haybaQueries)
    );
    assert.ok(
      haybaQueries.includes('al hayba s01e01'),
      JSON.stringify(haybaQueries)
    );
    assert.ok(
      haybaQueries.some((query) => query.includes('الحلقة 1')),
      JSON.stringify(haybaQueries)
    );
    assert.ok(
      haybaQueries.some(
        (query) =>
          query.includes('al haiba') ||
          query.includes('al-haiba') ||
          query.includes('el hayba')
      ),
      JSON.stringify(haybaQueries)
    );
  });

  it('looks up local elCinema works instantly by IMDb and TVDB ids', () => {
    const state = parseElcinemaIndex(
      JSON.stringify({
        v: 1,
        updatedAt: 1,
        works: [
          {
            id: '9001',
            type: 'movie',
            year: 2014,
            ar: 'الفيل الأزرق',
            en: 'The Blue Elephant',
            imdbId: 'tt1234567',
          },
          {
            id: '9002',
            type: 'series',
            year: 2026,
            ar: 'طالع نازل',
            en: "Tale' Nazel",
            tvdbId: 5555,
          },
        ],
      })
    );
    assert.equal(state.works.length, 2);
    assert.equal(
      findElcinemaWork(state, 'Anything', { imdbId: 'TT1234567' })?.id,
      '9001'
    );
    assert.equal(
      findElcinemaWork(state, 'Anything', { tvdbId: 5555 })?.id,
      '9002'
    );
    assert.ok(
      elcinemaLocalNames(state, 'الفيل الأزرق', {
        imdbId: 'tt1234567',
      }).includes('The Blue Elephant')
    );
    assert.ok(
      elcinemaLocalNames(state, 'The Blue Elephant', {
        imdbId: 'tt1234567',
      }).includes('الفيل الأزرق')
    );
    assert.ok(
      elcinemaLocalNames(state, "Tale' Nazel", { tvdbId: 5555 }).includes(
        'طالع نازل'
      )
    );
  });

  it('uses the local elCinema index for enrichment without country or language', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aios-elcinema-index-'));
    const file = join(dir, 'index.json');
    await writeFile(
      file,
      JSON.stringify({
        v: 1,
        updatedAt: 1,
        works: [
          {
            id: '777',
            type: 'movie',
            year: 2024,
            ar: 'فيلم تجريبي',
            en: 'Test Local Work',
            imdbId: 'tt1234567',
          },
        ],
      })
    );
    const previous = process.env.ELCINEMA_INDEX_FILE;
    process.env.ELCINEMA_INDEX_FILE = file;
    resetElcinemaIndexCache();
    try {
      const result = await enrichArabicTitles(
        {
          title: 'Test Local Work',
          titles: [{ title: 'Test Local Work', language: 'en' }],
          year: 2024,
          type: 'movie',
          imdbId: 'tt1234567',
        },
        { fetchPage: async () => undefined }
      );
      assert.ok(result.arabicTitles.some((title) => containsArabic(title)));
      assert.ok(result.aliases.some((alias) => alias.title === 'فيلم تجريبي'));
    } finally {
      if (previous === undefined) delete process.env.ELCINEMA_INDEX_FILE;
      else process.env.ELCINEMA_INDEX_FILE = previous;
      resetElcinemaIndexCache();
    }
  });

  it('uses the local elCinema index before waiting on a slow TMDB titles lookup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aios-elcinema-fast-'));
    const file = join(dir, 'index.json');
    await writeFile(
      file,
      JSON.stringify({
        v: 1,
        updatedAt: 1,
        works: [
          {
            id: '2100300',
            type: 'series',
            year: 2026,
            ar: 'طالع نازل',
            en: 'Talae Nazil',
            imdbId: 'tt48434821',
            tvdbId: 482717,
          },
        ],
      })
    );
    const previous = process.env.ELCINEMA_INDEX_FILE;
    process.env.ELCINEMA_INDEX_FILE = file;
    resetElcinemaIndexCache();
    try {
      const result = await enrichArabicTitles(
        {
          title: 'Up and Down',
          titles: [
            { title: 'Up and Down', language: 'en' },
            { title: 'طالع نازل: الحب اللي كان', language: 'ar' },
          ],
          country: 'Egypt',
          year: 2026,
          type: 'series',
          imdbId: 'tt48434821',
          tvdbId: 482717,
          // Simulates a stalled TMDB public titles page.
          publicTitles: () => new Promise<string[]>(() => {}),
        },
        { fetchPage: async () => undefined }
      );
      assert.ok(result.arabicTitles.includes('طالع نازل'));
      assert.ok(result.arabicTitles.includes('Talea Nazel'));
      assert.ok(result.aliases.some((alias) => alias.title === 'طالع نازل'));
    } finally {
      if (previous === undefined) delete process.env.ELCINEMA_INDEX_FILE;
      else process.env.ELCINEMA_INDEX_FILE = previous;
      resetElcinemaIndexCache();
    }
  });

  it('queries short Latin transliterations for an Arabic series when TMDB has Arabic titles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aios-elcinema-atlas-'));
    const file = join(dir, 'index.json');
    await writeFile(
      file,
      JSON.stringify({
        v: 1,
        updatedAt: 1,
        works: [
          {
            id: '2100300',
            type: 'series',
            year: 2026,
            ar: 'طالع نازل',
            en: 'Talae Nazil',
            imdbId: 'tt48434821',
            tvdbId: 482717,
          },
        ],
      })
    );
    const previous = process.env.ELCINEMA_INDEX_FILE;
    process.env.ELCINEMA_INDEX_FILE = file;
    resetElcinemaIndexCache();
    try {
      const result = await enrichArabicTitles(
        {
          title: 'Up and Down',
          titles: [
            { title: 'Up and Down', language: 'en' },
            {
              title: "Tale' Nazel: El Hob Elli Kan",
              language: 'ar',
            },
            { title: 'طالع نازل: الحب اللي كان', language: 'ar' },
            { title: 'طالع نازل', language: 'ar' },
          ],
          country: 'Egypt',
          originalLanguage: 'ar',
          year: 2026,
          type: 'series',
          imdbId: 'tt48434821',
          tvdbId: 482717,
          publicTitles: [
            "Tale' Nazel: El Hob Elli Kan",
            'طالع نازل: الحب اللي كان',
          ],
        },
        { fetchPage: async () => undefined }
      );
      assert.ok(result.arabicTitles.includes('Talae Nazil'));
      assert.ok(result.arabicTitles.includes('Talea Nazel'));

      const id = IdParser.parse('tt48434821:1:3', 'series')!;
      const queries = new QueryAddon()
        .queries(
          id,
          {
            primaryTitle: 'Up and Down',
            titles: [
              'Up and Down',
              'Talae Nazil',
              'طالع نازل: الحب اللي كان',
              'طالع نازل',
            ],
            titlesWithLang: [
              { title: 'Up and Down', language: 'en' },
              { title: 'Talae Nazil', language: 'en' },
              { title: 'طالع نازل', language: 'ar' },
            ],
            arabicTitles: result.arabicTitles,
            year: 2026,
            country: 'Egypt',
            originalLanguage: 'ar',
            imdbId: 'tt48434821',
          },
          { titleLanguages: ['default'] }
        )
        .map((query) => query.toLowerCase());
      assert.ok(
        queries.includes('talea nazel s01e03'),
        JSON.stringify(queries)
      );
      assert.ok(
        queries.includes('talae nazil s01e03'),
        JSON.stringify(queries)
      );
    } finally {
      if (previous === undefined) delete process.env.ELCINEMA_INDEX_FILE;
      else process.env.ELCINEMA_INDEX_FILE = previous;
      resetElcinemaIndexCache();
    }
  });

  it('does not enrich a foreign work via a local index entry with its id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aios-elcinema-foreign-id-'));
    const file = join(dir, 'index.json');
    await writeFile(
      file,
      JSON.stringify({
        v: 1,
        updatedAt: 1,
        works: [
          {
            // A wrong/problematic mapping: the foreign series' IMDb id points
            // at an unrelated Arabic title in the local catalogue.
            id: '2028581',
            type: 'series',
            ar: 'الفخ',
            imdbId: 'tt9813792',
          },
        ],
      })
    );
    const previous = process.env.ELCINEMA_INDEX_FILE;
    process.env.ELCINEMA_INDEX_FILE = file;
    resetElcinemaIndexCache();
    try {
      const result = await enrichArabicTitles(
        {
          title: 'FROM',
          titles: [
            { title: 'FROM', language: 'en' },
            { title: 'من', language: 'ar' },
            { title: 'الفخ', language: 'ar' },
          ],
          originalLanguage: 'en',
          country: 'US',
          year: 2022,
          type: 'series',
          imdbId: 'tt9813792',
        },
        {
          fetchPage: async () => {
            throw new Error('foreign works must not trigger elCinema requests');
          },
        }
      );
      assert.deepEqual(result.aliases, []);
      assert.deepEqual(result.arabicTitles, []);
    } finally {
      if (previous === undefined) delete process.env.ELCINEMA_INDEX_FILE;
      else process.env.ELCINEMA_INDEX_FILE = previous;
      resetElcinemaIndexCache();
    }
  });

  it('ignores English-only local elCinema entries for foreign works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aios-elcinema-foreign-'));
    const file = join(dir, 'index.json');
    await writeFile(
      file,
      JSON.stringify({
        v: 1,
        updatedAt: 1,
        works: [
          {
            id: '778',
            type: 'movie',
            year: 2019,
            en: 'John Wick: Chapter 3 - Parabellum',
            imdbId: 'tt6146586',
          },
        ],
      })
    );
    const previous = process.env.ELCINEMA_INDEX_FILE;
    process.env.ELCINEMA_INDEX_FILE = file;
    resetElcinemaIndexCache();
    try {
      const result = await enrichArabicTitles(
        {
          title: 'John Wick: Chapter 3 - Parabellum',
          titles: [
            { title: 'John Wick: Chapter 3 - Parabellum', language: 'en' },
          ],
          year: 2019,
          type: 'movie',
          imdbId: 'tt6146586',
        },
        { fetchPage: async () => undefined }
      );
      assert.deepEqual(result.aliases, []);
      assert.deepEqual(result.arabicTitles, []);
    } finally {
      if (previous === undefined) delete process.env.ELCINEMA_INDEX_FILE;
      else process.env.ELCINEMA_INDEX_FILE = previous;
      resetElcinemaIndexCache();
    }
  });

  it('still asks elCinema when TMDB public titles are Latin-only', async () => {
    await resetElcinemaCache();
    const localMiss = join(
      await mkdtemp(join(tmpdir(), 'aios-elcinema-empty-')),
      'missing.json'
    );
    const previous = process.env.ELCINEMA_INDEX_FILE;
    process.env.ELCINEMA_INDEX_FILE = localMiss;
    resetElcinemaIndexCache();
    const fetched: string[] = [];
    try {
      const result = await enrichArabicTitles(
        {
          title: 'Some English Title',
          titles: [{ title: 'Some English Title', language: 'en' }],
          country: 'Egypt',
          year: 2024,
          publicTitles: ['Some English Title'],
        },
        {
          fetchPage: async (url) => {
            fetched.push(url);
            if (url.includes('/en/search/'))
              return '<a href="/work/42/">work</a>';
            if (url === 'https://elcinema.com/work/42/')
              return '<title>العنوان العربي (2024) - elCinema.com</title><h1>العنوان العربي (2024)</h1>';
            if (url.includes('/en/work/42/'))
              return '<title>Some English Title (2024) - elCinema.com</title><h1>Some English Title (2024)</h1>';
            return undefined;
          },
        }
      );
      assert.ok(fetched.length > 0);
      assert.ok(result.arabicTitles.includes('العنوان العربي'));
      assert.ok(
        result.aliases.some((alias) => alias.title === 'العنوان العربي')
      );
    } finally {
      if (previous === undefined) delete process.env.ELCINEMA_INDEX_FILE;
      else process.env.ELCINEMA_INDEX_FILE = previous;
      resetElcinemaIndexCache();
    }
  });

  it('strips Arabic tracker prefixes when matching release titles', () => {
    const bases = ['الفيل الأزرق'];
    for (const prefix of [
      'arabp2p.',
      'egybest.',
      'cimaclub.',
      'mycima.',
      'wecima.',
      'shahid.',
      'watchit.',
      'akwam.',
      'faselhd.',
      'cimanow.',
      'laroza.',
    ]) {
      assert.ok(
        titleMatches(bases, `${prefix}الفيل.الأزرق.2014.1080p.WEB-DL`),
        prefix
      );
    }
  });

  it('detects streaming platforms from release names and bracket tags', () => {
    assert.equal(
      FileParser.parse(
        'El.Gawahergy.2026.1080p.SHAHID.WEB-DL.AAC2.0.H.264-GROUP.mkv'
      ).platform,
      'Shahid'
    );
    assert.equal(
      FileParser.parse(
        '[Yango].Series.Name.S01E01.1080p.WEB-DL.H.264-GROUP.mkv'
      ).platform,
      'Yango'
    );
    assert.equal(
      FileParser.parse('Film.Name.2025.1080p.WATCHIT.WEB-DL').platform,
      'Watch It'
    );
    assert.equal(
      FileParser.parse('Film.Name.2025.1080p.OSN.WEB-DL').platform,
      'OSN'
    );
    assert.equal(
      FileParser.parse('Film.Name.2025.1080p.NF.WEB-DL').platform,
      'Netflix'
    );
    assert.equal(
      FileParser.parse('Film.Name.2025.1080p.AMZN.WEB-DL').platform,
      'Prime Video'
    );
    assert.equal(
      FileParser.parse('Film.Name.2025.1080p.WEB-DL.H.264-GROUP').platform,
      undefined
    );
  });

  it('detects Arabic language tags and excludes subtitle-only releases', () => {
    assert.ok(
      FileParser.parse('فيلم.عربي.مدبلج.2024.1080p').languages.includes(
        'Arabic'
      )
    );
    assert.ok(
      FileParser.parse('Film.2024.عربي.1080p').languages.includes('Arabic')
    );
    assert.ok(
      FileParser.parse('Film.2024.بالعربية.1080p').languages.includes('Arabic')
    );
    assert.ok(
      !FileParser.parse('Film.2024.1080p.Arabic.مترجم').languages.includes(
        'Arabic'
      )
    );
    assert.ok(
      !FileParser.parse('Film.2024.1080p.مترجم').languages.includes('Arabic')
    );
    assert.ok(
      !FileParser.parse('Film.2024.1080p.مترجمه').languages.includes('Arabic')
    );
    assert.ok(
      FileParser.parse('Film.2024.1080p.Arabic.Dubbed').languages.includes(
        'Arabic'
      )
    );
    assert.ok(
      FileParser.parse('طالع نازل الحلقة 3 1080p').languages.includes('Arabic')
    );
  });

  it('parses Arabic episode markers into title, season and episode', () => {
    const parsed = FileParser.parse('طالع نازل الحلقة 3 1080p WEB-DL');
    assert.equal(parsed.title, 'طالع نازل');
    assert.deepEqual(parsed.episodes, [3]);
    assert.equal(parsed.seasons, undefined);
    const withSeason = FileParser.parse('مسلسل تجريبي الموسم 2 الحلقة 5 720p');
    assert.equal(withSeason.title, 'مسلسل تجريبي');
    assert.deepEqual(withSeason.seasons, [2]);
    assert.deepEqual(withSeason.episodes, [5]);
    assert.ok(withSeason.seasonPack === false);
  });
});
