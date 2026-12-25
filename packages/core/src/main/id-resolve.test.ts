import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveCustomStreamId,
  resetCustomIdCacheForTests,
  titleFromCustomId,
} from './id-resolve.js';
import { resetElcinemaIndexCache } from '../metadata/elcinema-index.js';

describe('custom catalog stream ids', () => {
  it('leaves canonical Stremio ids unchanged', async () => {
    resetCustomIdCacheForTests();
    assert.equal(
      await resolveCustomStreamId('series', 'tt1234567:1:2'),
      'tt1234567:1:2'
    );
    assert.equal(await resolveCustomStreamId('movie', 'tmdb:12345'), 'tmdb:12345');
  });

  it('maps Tarboosh ids to their TMDB id with season and episode preserved', async () => {
    resetCustomIdCacheForTests();
    assert.equal(
      await resolveCustomStreamId('series', 'tarboosh3939-t338385:1:3'),
      'tmdb:338385:1:3'
    );
    assert.equal(
      await resolveCustomStreamId('series', 'tarboosh3939-c240335shahid:2:1'),
      'tmdb:240335:2:1'
    );
  });

  it('resolves Arabic custom titles through the local elCinema index first', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aios-id-resolve-'));
    const file = join(dir, 'index.json');
    await writeFile(
      file,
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
    const previous = process.env.ELCINEMA_INDEX_FILE;
    process.env.ELCINEMA_INDEX_FILE = file;
    resetElcinemaIndexCache();
    resetCustomIdCacheForTests();
    try {
      assert.equal(
        await resolveCustomStreamId(
          'movie',
          'someaddon:movie:الفيل-الأزرق'
        ),
        'tt1234567'
      );
      assert.equal(
        await resolveCustomStreamId(
          'series',
          'someaddon:series:طالع-نازل:1:3'
        ),
        'tvdb:5555:1:3'
      );
      assert.equal(
        await resolveCustomStreamId(
          'movie',
          'someaddon:movie:The-Blue-Elephant'
        ),
        'tt1234567'
      );
    } finally {
      if (previous === undefined) delete process.env.ELCINEMA_INDEX_FILE;
      else process.env.ELCINEMA_INDEX_FILE = previous;
      resetElcinemaIndexCache();
    }
  });

  it('extracts embedded IMDb/TMDB ids and readable Arabic catalog titles', async () => {
    resetCustomIdCacheForTests();
    assert.equal(
      await resolveCustomStreamId(
        'movie',
        'someaddon:movie:the-punisher-tt1234567:extra'
      ),
      'tt1234567'
    );
    assert.equal(
      titleFromCustomId(
        'arabcity:akoam:series:حلم-أشرف-الموسم-الثاني-مدبلج:https%3A%2F%2Fexample.com'
      ),
      'حلم أشرف'
    );
  });
});
