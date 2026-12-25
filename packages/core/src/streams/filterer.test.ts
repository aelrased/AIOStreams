import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import StreamFilterer from './filterer.js';
import FileParser from '../parser/file.js';
import type { ParsedStream, UserData } from '../db/schemas.js';
import type { StreamContext } from './context.js';

function packStream(opts: {
  filename: string;
  torrentTitle?: string;
  folderName?: string;
  titleOverride?: string;
}): ParsedStream {
  const parsedFile = FileParser.parse(opts.filename);
  if (opts.titleOverride !== undefined) parsedFile.title = opts.titleOverride;
  return {
    id: 'test-stream',
    type: 'debrid',
    filename: opts.filename,
    folderName: opts.folderName,
    parsedFile,
    torrent: opts.torrentTitle ? { title: opts.torrentTitle } : undefined,
    addon: {
      instanceId: 'test-instance',
      resultPassthrough: false,
      preset: { id: 'torrentio' },
    },
  } as unknown as ParsedStream;
}

const userData = {
  uuid: 'test',
  titleMatching: {
    enabled: true,
    mode: 'exact',
    similarityThreshold: 0.95,
    requestTypes: ['series'],
  },
  yearMatching: { enabled: false },
  seasonEpisodeMatching: { enabled: true, strict: true },
  episodeTitleMatching: { enabled: false },
} as unknown as UserData;

const metadata = {
  title: 'Avatar: The Last Airbender',
  titles: [
    { title: 'Avatar: The Last Airbender', language: 'en' },
    { title: 'Avatar The Last Airbender', language: 'en' },
  ],
  year: 2024,
  episodeTitles: [{ title: 'Aang', language: 'en' }],
};

const parsedId = {
  type: 'imdbId',
  value: '9018736',
  fullId: 'tt9018736:1:1',
  externalType: 'imdb_id',
  mediaType: 'series',
  season: '1',
  episode: '1',
} as unknown as StreamContext['parsedId'];

const context = {
  type: 'series',
  id: 'tt9018736:1:1',
  parsedId,
  isAnime: false,
  getPermittedPatterns: async () => ({}),
  getMetadata: async () => metadata,
  getReleaseDates: async () => undefined,
  getEpisodeAirDate: async () => undefined,
  getEpisodeRuntime: async () => undefined,
  toExpressionContext: () => ({}),
} as unknown as StreamContext;

async function keep(stream: ParsedStream): Promise<boolean> {
  const filterer = new StreamFilterer(userData);
  const out = await filterer.filter([stream], context);
  return out.length === 1;
}

describe('title matching for files inside a pack', () => {
  it('keeps a pack file named only S01E01.mkv when the pack title matches', async () => {
    const stream = packStream({
      filename: 'S01E01.mkv',
      torrentTitle:
        'Avatar.The.Last.Airbender.2024.S01.1080p.WEB-DL.DDP5.1.H.264-AOC',
    });
    assert.equal(stream.parsedFile?.title, '');
    assert.equal(await keep(stream), true);
  });

  it('keeps a pack file named by the episode title when the pack title matches', async () => {
    const stream = packStream({
      filename: 'S01E01.Aang.mkv',
      torrentTitle:
        'Avatar.The.Last.Airbender.2024.S01.1080p.WEB-DL.DDP5.1.Atmos.H264-AOC',
    });
    assert.equal(stream.parsedFile?.title, 'Aang');
    assert.equal(await keep(stream), true);
  });

  it('still rejects a release for a different show', async () => {
    const stream = packStream({
      filename: 'S01E01.mkv',
      torrentTitle: 'The.Office.US.S01.1080p.WEB-DL.DDP5.1.H.264-GROUP',
      titleOverride: 'The Office',
    });
    assert.equal(await keep(stream), false);
  });

  it('still rejects a pack file that does not match the episode', async () => {
    const stream = packStream({
      filename: 'S01E02.mkv',
      torrentTitle:
        'Avatar.The.Last.Airbender.2024.S01.1080p.WEB-DL.DDP5.1.H.264-AOC',
    });
    assert.equal(await keep(stream), false);
  });
});
