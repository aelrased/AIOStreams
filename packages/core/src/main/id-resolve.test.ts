import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveCustomStreamId,
  resetCustomIdCacheForTests,
  titleFromCustomId,
} from './id-resolve.js';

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
