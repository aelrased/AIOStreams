import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  decodeEasynewsNntpToken,
  decodeYenc,
  encodeEasynewsNntpToken,
  parseNzb,
} from './easynews-nntp.js';

describe('Easynews NNTP fallback', () => {
  it('parses video files and segments from an NZB', () => {
    const files = parseNzb(
      `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">
        <file poster="p" date="1" subject="[1/1] - &quot;Test.Show.S01E01.1080p.mkv&quot; yEnc (1/2)">
          <segments>
            <segment bytes="100" number="2">two@news.example</segment>
            <segment bytes="100" number="1">one@news.example</segment>
          </segments>
        </file>
      </nzb>`
    );
    assert.equal(files.length, 1);
    assert.equal(files[0]?.name, 'Test.Show.S01E01.1080p.mkv');
    assert.deepEqual(
      files[0]?.segments.map((segment) => segment.messageId),
      ['one@news.example', 'two@news.example']
    );
  });

  it('decodes a yEnc segment', () => {
    const decoded = decodeYenc(
      Buffer.from(
        '=ybegin line=128 size=3 name=x.mkv\r\n+,-\r\n=yend size=3\r\n',
        'latin1'
      )
    );
    assert.equal(decoded.size, 3);
    assert.deepEqual([...decoded.data], [1, 2, 3]);
  });

  it('round-trips the encrypted stream token', () => {
    const token = {
      v: 1 as const,
      u: 'user',
      p: 'pass',
      n: 'https://example.test/release.nzb',
      f: 'Test.Show.S01E01.1080p.mkv',
      t: 'Test.Show.S01E01.1080p.mkv',
      season: 1,
      episode: 1,
      year: 2026,
    };
    const decoded = decodeEasynewsNntpToken(encodeEasynewsNntpToken(token));
    assert.deepEqual(decoded, token);
    assert.equal(decodeEasynewsNntpToken('not-a-token'), undefined);
  });
});
