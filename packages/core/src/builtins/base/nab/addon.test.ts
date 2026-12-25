import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
// Use the normal core entry point to initialise the builtins' dependency graph.
import '../../index.js';
import {
  BaseNabAddon,
  NabAddonConfigSchema,
  type NabAddonConfig,
} from './addon.js';
import type { Capabilities, SearchResponse } from './api.js';
import { nabQueryStyle } from './query-styles.js';
import { createLogger } from '../../../logging/logger.js';
import { IdParser } from '../../../utils/index.js';
import { initialiseConfig } from '../../../config/index.js';
import { closeDb, initDb } from '../../../db/db.js';

const logger = createLogger('newznab-test');
const TEST_DB = `/tmp/opencode/aios-nab-test-${process.pid}.db`;

before(async () => {
  await initDb(`sqlite:${TEST_DB}`);
  await initialiseConfig();
});

after(async () => {
  await closeDb();
});

const CAPABILITIES: Capabilities = {
  server: { title: 'NZB Atlas' },
  searching: {
    search: {
      available: true,
      supportedParams: ['q'],
    },
    'movie-search': {
      available: true,
      supportedParams: ['q', 'imdbid', 'tmdbid', 'year'],
    },
    'tv-search': {
      available: true,
      supportedParams: ['q', 'tvdbid', 'imdbid', 'season', 'ep'],
    },
  } as unknown as Capabilities['searching'],
};

class TestNabAddon extends BaseNabAddon<NabAddonConfig, any> {
  readonly id = 'newznab';
  readonly name = 'Newznab';
  readonly version = '1.0.0';
  readonly logger = logger;
  readonly api: any;

  constructor(api: any) {
    super(
      {
        url: 'https://nzbatlas.com/api',
        apiKey: 'test-key',
        services: [],
      } as unknown as NabAddonConfig,
      NabAddonConfigSchema
    );
    this.api = api;
  }

  protected async _searchNzbs() {
    return [];
  }

  protected async _searchTorrents() {
    return [];
  }

  exposePerformSearch(
    parsedId: ReturnType<typeof IdParser.parse>,
    metadata: any
  ) {
    return this.performSearch(parsedId!, metadata);
  }
}

function fakeApi(
  idResults: SearchResponse<'newznab'>['results'],
  queryResults: SearchResponse<'newznab'>['results']
) {
  const calls: Array<{
    searchFunction: string;
    params: Record<string, string>;
  }> = [];
  const api = {
    style: nabQueryStyle(undefined),
    getCapabilities: async () => CAPABILITIES,
    search: async (searchFunction: string, params: Record<string, string>) => {
      calls.push({ searchFunction, params: { ...params } });
      return searchFunction === 'search'
        ? { results: queryResults, total: queryResults.length }
        : { results: idResults, total: idResults.length };
    },
  };
  return { api, calls };
}

const result = {
  title: 'Salma.2024.1080p.SHAHID.WEB-DL.AAC2.0.H.264-POWER.mkv',
  guid: 'salma-guid',
  pubDate: new Date().toUTCString(),
  size: 2_000_000_000,
  enclosure: [
    {
      url: 'https://nzbatlas.com/getnzb/salma.nzb',
      type: 'application/x-nzb',
      length: 2_000_000_000,
    },
  ],
  newznab: {},
} as any;

describe('Newznab Easynews matching', () => {
  it('picks the Easynews file closest to the Newznab release name', async () => {
    const { findBestEasynewsItem } = await import('../../newznab/addon.js');
    const downloadInfo = {
      dlFarm: 'auto',
      dlPort: '443',
      downURL: 'https://members.easynews.com/dl',
    };
    const wanted = findBestEasynewsItem(
      'Cairo.Station.1958.1080p.AMZN.WEB-DL.DDP2.0.H.264-TEPES.mkv',
      [
        {
          item: {
            hash: 'other',
            filename: 'Cairo.Station.1958.576p.ORBIT.WEB-DL.AAC2.0.H.264-POWER',
            ext: 'mkv',
            size: 1_500_000_000,
            title: 'Cairo Station',
          },
          downloadInfo,
        },
        {
          item: {
            hash: 'right',
            filename: 'Cairo.Station.1958.1080p.AMZN.WEB-DL.DDP2.0.H.264-TEPES',
            ext: 'mkv',
            size: 5_700_000_000,
            title: 'Cairo Station',
          },
          downloadInfo,
        },
      ]
    );
    assert.equal(wanted?.item.hash, 'right');
  });
});

describe('Newznab ID search fallback', () => {
  it('falls back to title queries, including Arabic aliases, when ID search returns nothing', async () => {
    const { api, calls } = fakeApi([], [result]);
    const addon = new TestNabAddon(api);
    const parsedId = IdParser.parse('tt53625246', 'movie');
    const metadata = {
      primaryTitle: 'Salma',
      titles: ['Salma', 'سلمى'],
      titlesWithLang: [
        { title: 'Salma', language: 'en' },
        { title: 'سلمى', language: 'ar' },
      ],
      year: 2024,
      imdbId: 'tt53625246',
      arabicTitles: ['Salma', 'سلمى'],
    };
    const response = await addon.exposePerformSearch(parsedId, metadata);
    assert.equal(calls[0]?.searchFunction, 'movie');
    assert.equal(calls[0]?.params.imdbid, '53625246');
    const queries = calls
      .filter((call) => call.searchFunction === 'search')
      .map((call) => call.params.q);
    assert.ok(
      queries.includes('Salma 2024'),
      `queries: ${queries.join(' | ')}`
    );
    assert.ok(
      queries.some((query) => /سلم[يى]/.test(query)),
      `queries: ${queries.join(' | ')}`
    );
    assert.ok(response.results.length >= 1);
    assert.equal(response.meta.searchType, 'query');
  });

  it('does not run title queries when the ID search already returned results', async () => {
    const { api, calls } = fakeApi([result], []);
    const addon = new TestNabAddon(api);
    const parsedId = IdParser.parse('tt53625246', 'movie');
    const response = await addon.exposePerformSearch(parsedId, {
      primaryTitle: 'Salma',
      titles: ['Salma'],
      titlesWithLang: [{ title: 'Salma', language: 'en' }],
      year: 2024,
      imdbId: 'tt53625246',
      arabicTitles: ['Salma'],
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.searchFunction, 'movie');
    assert.equal(response.meta.searchType, 'id');
  });

  it('does not let a slow or failing sibling query block a relevant series episode', async () => {
    const calls: string[] = [];
    const talea = {
      ...result,
      title:
        'Tale.Nazel.El.Hob.Elli.Kan.S01E03.2160p.SHAHID.WEB-DL.MULTI.AAC2.0.H.265-POWER.mkv',
      guid: 'talea-s01e03',
      enclosure: [
        {
          url: 'https://nzbatlas.com/getnzb/talea.nzb',
          type: 'application/x-nzb',
          length: 3_000_000_000,
        },
      ],
    };
    const unrelated = {
      ...result,
      title: 'Another.Show.S01E03.1080p.WEB-DL',
      guid: 'unrelated-s01e03',
    };
    const api = {
      style: nabQueryStyle(undefined),
      getCapabilities: async () => CAPABILITIES,
      search: async (
        searchFunction: string,
        params: Record<string, string>
      ) => {
        const q = params.q ?? '';
        calls.push(q);
        if (searchFunction !== 'search') {
          return { results: [], total: 0 };
        }
        const lower = q.toLowerCase();
        if (lower === 'tale nazel s01e03') {
          return { results: [talea], total: 1 };
        }
        if (lower === 'tale nazel el hob elli kan s01e03') {
          throw new Error('sibling title failed');
        }
        if (lower.includes('el hob')) {
          return new Promise<never>(() => {});
        }
        if (lower === 'up and down s01e03') {
          return { results: [unrelated], total: 1 };
        }
        return { results: [], total: 0 };
      },
    };
    const addon = new TestNabAddon(api);
    const parsedId = IdParser.parse('tt48434821:1:3', 'series');
    const response = await Promise.race([
      addon.exposePerformSearch(parsedId, {
        primaryTitle: 'Up and Down',
        titles: [
          'Up and Down',
          "Tale' Nazel: El Hob Elli Kan",
          "Tale' Nazel",
          'طالع نازل',
        ],
        titlesWithLang: [
          { title: 'Up and Down', language: 'en' },
          { title: "Tale' Nazel", language: 'ar' },
        ],
        arabicTitles: [
          "Tale' Nazel: El Hob Elli Kan",
          "Tale' Nazel",
          'طالع نازل',
        ],
        year: 2026,
        imdbId: 'tt48434821',
        tvdbId: 12345,
        season: 1,
        episode: 3,
      }),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error('slow sibling query blocked the fallback')),
          1_500
        );
        timer.unref?.();
      }),
    ]);
    assert.equal(response.results.length, 1);
    assert.match(response.results[0]?.title ?? '', /S01E03/);
    assert.equal(response.meta.searchType, 'query');
    assert.ok(
      calls.some((query) => query.toLowerCase().includes('tale nazel s01e03'))
    );
  });

  it('finds an Arabic-titled episode when Cinemeta only gives the English title', async () => {
    const calls: string[] = [];
    const arabicRelease = {
      ...result,
      title: 'طالع نازل الحلقة 3 1080p WEB-DL',
      guid: 'talea-short-arabic-3',
    };
    const api = {
      style: nabQueryStyle(undefined),
      getCapabilities: async () => CAPABILITIES,
      search: async (
        searchFunction: string,
        params: Record<string, string>
      ) => {
        const q = params.q ?? '';
        calls.push(q);
        if (searchFunction !== 'search') {
          return { results: [], total: 0 };
        }
        if (q === 'طالع نازل الحلقة 3') {
          return { results: [arabicRelease], total: 1 };
        }
        return { results: [], total: 0 };
      },
    };
    const addon = new TestNabAddon(api);
    const parsedId = IdParser.parse('tt48434821:1:3', 'series');
    const response = await addon.exposePerformSearch(parsedId, {
      primaryTitle: 'Up and Down',
      titles: [
        'Up and Down',
        'طالع نازل: الحب اللي كان',
        'طالع نازل',
        'Talae Nazil',
      ],
      titlesWithLang: [
        { title: 'Up and Down', language: 'en' },
        { title: 'طالع نازل: الحب اللي كان', language: 'ar' },
        { title: 'طالع نازل', language: 'ar' },
      ],
      arabicTitles: [
        'Talae Nazil',
        'Talea Nazel',
        'طالع نازل: الحب اللي كان',
        'طالع نازل',
      ],
      year: 2026,
      imdbId: 'tt48434821',
      season: 1,
      episode: 3,
    });
    assert.ok(calls.includes('طالع نازل الحلقة 3'), JSON.stringify(calls));
    assert.ok(
      calls.some((query) => query.toLowerCase() === 'talea nazel s01e03'),
      JSON.stringify(calls)
    );
    assert.equal(response.results.length, 1);
    assert.equal(response.results[0]?.guid, 'talea-short-arabic-3');
  });

  it('searches Arabic episode names with الحلقة and keeps relevant releases', async () => {
    const calls: string[] = [];
    const arabicRelease = {
      ...result,
      title: 'طالع نازل الحلقة 3 1080p WEB-DL',
      guid: 'talea-arabic-3',
    };
    const api = {
      style: nabQueryStyle(undefined),
      getCapabilities: async () => CAPABILITIES,
      search: async (
        searchFunction: string,
        params: Record<string, string>
      ) => {
        const q = params.q ?? '';
        calls.push(q);
        if (searchFunction !== 'search') {
          return { results: [], total: 0 };
        }
        if (q === 'طالع نازل الحلقة 3') {
          return { results: [arabicRelease], total: 1 };
        }
        return { results: [], total: 0 };
      },
    };
    const addon = new TestNabAddon(api);
    const parsedId = IdParser.parse('tt48434821:1:3', 'series');
    const response = await addon.exposePerformSearch(parsedId, {
      primaryTitle: 'طالع نازل',
      titles: ['طالع نازل'],
      titlesWithLang: [{ title: 'طالع نازل', language: 'ar' }],
      arabicTitles: ['طالع نازل'],
      year: 2026,
      imdbId: 'tt48434821',
      season: 1,
      episode: 3,
    });
    assert.ok(calls.includes('طالع نازل الحلقة 3'));
    assert.equal(response.results.length, 1);
    assert.equal(response.results[0]?.guid, 'talea-arabic-3');
  });
});
