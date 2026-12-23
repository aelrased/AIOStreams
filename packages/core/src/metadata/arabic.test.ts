import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; the builtins' dependency graph needs it.
import '../index.js';
import { z } from 'zod';
import {
  containsArabic,
  francoVariants,
  titleMatches,
  variants,
} from '../parser/arabic.js';
import {
  arabicNameOf,
  elcinemaArabicNames,
  elcinemaNames,
  englishNameOf,
  latinNamesOf,
  resetElcinemaCache,
  workIds,
} from './elcinema.js';
import { enrichArabicTitles } from './arabic-search.js';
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
        title: 'Lie',
        titles: [
          { title: 'Lie', language: 'en' },
          { title: 'Yalan', language: 'tr' },
          { title: 'الكذبة', language: 'ar' },
        ],
        originalLanguage: 'tr',
        year: 2024,
      },
      { fetchPage: noFetch }
    );
    assert.ok(result.arabicTitles.some((title) => containsArabic(title)));
    assert.ok(result.arabicTitles.some((title) => /k|y/i.test(title)));
    assert.ok(result.aliases.some((alias) => containsArabic(alias.title)));
    assert.ok(result.aliases.some((alias) => !containsArabic(alias.title)));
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
});
