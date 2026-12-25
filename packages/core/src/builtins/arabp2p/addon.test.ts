import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
// Load the core entry point first; the builtins' dependency graph needs it.
import '../../index.js';
import {
  arabP2PSearchPhrases,
  arabP2PTitleList,
  parseArabP2PDetail,
  parseArabP2PSearch,
  parseTorrentFile,
} from './addon.js';

function bencode(value: unknown): Buffer {
  if (typeof value === 'number') return Buffer.from(`i${value}e`);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value);
    return Buffer.concat([Buffer.from(`${bytes.length}:`), bytes]);
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([Buffer.from(`${value.length}:`), value]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([
      Buffer.from('l'),
      ...value.map(bencode),
      Buffer.from('e'),
    ]);
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    return Buffer.concat([
      Buffer.from('d'),
      ...entries.flatMap(([key, item]) => [bencode(key), bencode(item)]),
      Buffer.from('e'),
    ]);
  }
  throw new Error('unsupported bencode value');
}

describe('ArabP2P builtin helpers', () => {
  it('parses xbtit search rows and detail pages', () => {
    const rows = parseArabP2PSearch(
      `<table><tr>
        <td><a href="index.php?page=torrent-details&amp;id=tt-1">Cairo.Station.1958.ARABIC.1080p.WEB-DL</a></td>
        <td><a href="download.php?id=tt-1&amp;f=cairo.torrent">تحميل</a></td>
        <td>2.00 GB</td>
        <td>Seeders: 15</td>
        <td>Leechers: 3</td>
      </tr></table>`,
      'https://www.arabp2p.net'
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, 'tt-1');
    assert.equal(rows[0]?.title, 'Cairo.Station.1958.ARABIC.1080p.WEB-DL');
    assert.equal(
      rows[0]?.detailUrl,
      'https://www.arabp2p.net/index.php?page=torrent-details&id=tt-1'
    );
    assert.equal(
      rows[0]?.downloadUrl,
      'https://www.arabp2p.net/download.php?id=tt-1&f=cairo.torrent'
    );
    assert.equal(rows[0]?.size, 2 * 1024 ** 3);
    assert.equal(rows[0]?.seeders, 15);
    assert.equal(rows[0]?.peers, 3);

    const detail = parseArabP2PDetail(
      `<html><body>
        <h1>Cairo.Station.1958.ARABIC.1080p.WEB-DL</h1>
        <p>Seeders: 15</p><p>Leechers: 3</p>
        <a href="https://www.arabp2p.net/download.php?id=tt-1">download</a>
        <a href="magnet:?xt=urn:btih:${'a'.repeat(40)}">magnet</a>
      </body></html>`,
      'https://www.arabp2p.net'
    );
    assert.equal(detail.title, 'Cairo.Station.1958.ARABIC.1080p.WEB-DL');
    assert.equal(detail.seeders, 15);
    assert.equal(detail.peers, 3);
    assert.ok(detail.downloadUrl?.includes('download.php?id=tt-1'));
    assert.ok(detail.magnet?.includes('urn:btih:'));
  });

  it('parses plain and gzipped private torrent files', () => {
    const info = bencode({
      length: 2_000_000_000,
      name: 'Cairo.Station.1958.1080p.mkv',
      private: 1,
    });
    const hash = createHash('sha1').update(info).digest('hex');
    const tracker = 'https://www.arabp2p.net/announce.php?passkey=PRIVATE123';
    const torrentBytes = Buffer.concat([
      Buffer.from('d8:announce'),
      bencode(tracker),
      Buffer.from('4:info'),
      info,
      Buffer.from('e'),
    ]);

    const parsed = parseTorrentFile(torrentBytes);
    assert.equal(parsed?.infoHash, hash);
    assert.deepEqual(parsed?.trackers, [tracker]);
    assert.equal(parsed?.size, 2_000_000_000);
    assert.equal(parsed?.private, true);

    const compressed = parseTorrentFile(gzipSync(torrentBytes));
    assert.equal(compressed?.infoHash, hash);
  });

  it('builds Arabic-first episode phrases for الحلقة searches', () => {
    const phrases = arabP2PSearchPhrases(
      {
        type: 'series',
        title: 'Up and Down',
        year: 2026,
        season: 1,
        episode: 1,
        arabicFocus: true,
      },
      ['Up and Down', 'طالع نازل: الحب اللي كان', 'طالع نازل', 'Talae Nazil']
    );
    assert.equal(phrases[0], 'طالع نازل الحلقة 1');
    assert.ok(
      phrases.includes('طالع نازل الحب اللي كان الحلقة 1'),
      JSON.stringify(phrases)
    );
    assert.ok(phrases.includes('طالع نازل S01E01'), JSON.stringify(phrases));
    assert.ok(
      !phrases.slice(0, 3).some((phrase) => /Up and Down/i.test(phrase)),
      JSON.stringify(phrases)
    );
  });

  it('orders Arabic aliases before Latin titles for Arabic searches', () => {
    const titles = arabP2PTitleList(
      'Up and Down',
      ['طالع نازل: الحب اللي كان', 'طالع نازل', 'Talae Nazil'],
      true,
      6
    );
    assert.ok(
      titles.indexOf('طالع نازل') < titles.indexOf('Up and Down'),
      JSON.stringify(titles)
    );
    assert.ok(titles.includes('Up and Down'));
  });
});
