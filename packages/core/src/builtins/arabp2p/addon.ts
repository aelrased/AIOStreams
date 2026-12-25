import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import {
  BaseDebridAddon,
  BaseDebridConfigSchema,
  type SearchMetadata,
} from '../base/debrid.js';
import type { ParsedId } from '../../utils/id-parser.js';
import { config as appConfig } from '../../config/index.js';
import {
  createLogger,
  getTimeTakenSincePoint,
  makeRequest,
} from '../../utils/index.js';
import type { NZB, Torrent } from '../../debrid/utils.js';
import {
  containsArabic,
  latinFolded,
  originalTitleForms,
  parseReleaseTiming,
  timingMatches,
  titleMatches,
  variants,
} from '../../parser/arabic.js';
import { storeFile } from '../../torrent/metainfo/index.js';

export const ARABP2P_BASE = 'https://www.arabp2p.net';
const SESSION_TTL_MS = 15 * 60_000;
const MAX_RESULTS = 8;
const TORRENT_CACHE_TTL_MS = 6 * 60 * 60_000;
const MAX_TORRENT_CACHE = 500;
/** Stay below the tracker's 10 downloads/minute limit so one stream request fits. */
const MAX_DOWNLOAD_REQUESTS_PER_MINUTE = 8;
const DAILY_BLOCK_MS = 60 * 60_000;

const logger = createLogger('arabp2p');

export const ArabP2PAddonConfigSchema = BaseDebridConfigSchema.extend({
  username: z.string().min(1),
  password: z.string().min(1),
});

export type ArabP2PAddonConfig = z.infer<typeof ArabP2PAddonConfigSchema>;

interface Account {
  username: string;
  password: string;
}

interface Session {
  cookie: string;
  expiresAt: number;
}

interface TorrentMetadata {
  infoHash: string;
  trackers: string[];
  name?: string;
  size?: number;
  files: Array<{ name: string; size?: number }>;
}

interface CachedTorrent extends TorrentMetadata {
  expiresAt: number;
}

const sessions = new Map<string, Session>();
const torrentCache = new Map<string, CachedTorrent>();
const downloadBudget = new Map<string, number[]>();
const dailyBlocks = new Map<string, number>();

function requestTimeout(): number {
  return appConfig.builtins.arabp2p.requestTimeout;
}

function baseUrl(): string {
  return appConfig.builtins.arabp2p.url.replace(/\/+$/, '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function cachedTorrent(key: string): TorrentMetadata | undefined {
  const entry = torrentCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    torrentCache.delete(key);
    return undefined;
  }
  return entry;
}

function rememberTorrent(key: string, metadata: TorrentMetadata): void {
  if (torrentCache.size >= MAX_TORRENT_CACHE) {
    const oldest = torrentCache.keys().next().value;
    if (oldest) torrentCache.delete(oldest);
  }
  torrentCache.set(key, {
    ...metadata,
    expiresAt: Date.now() + TORRENT_CACHE_TTL_MS,
  });
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')?.trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.max(0, Number(raw) * 1000);
  const when = Date.parse(raw);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : undefined;
}

function isDailyLimitPage(body: string): boolean {
  return /(?:الاقصى|الأقصى)[\s\S]{0,80}اليوم|daily\s+(?:torrent\s+)?limit/i.test(
    body
  );
}

async function reserveDownloadSlot(budgetKey: string): Promise<void> {
  const blockedUntil = dailyBlocks.get(budgetKey);
  if (blockedUntil && blockedUntil > Date.now()) {
    throw new Error('ArabP2P daily download limit reached');
  }
  const prune = (now: number) => {
    const recent = (downloadBudget.get(budgetKey) ?? []).filter(
      (time) => now - time < 60_000
    );
    downloadBudget.set(budgetKey, recent);
    return recent;
  };
  let recent = prune(Date.now());
  if (recent.length >= MAX_DOWNLOAD_REQUESTS_PER_MINUTE) {
    const waitMs = (recent[0] ?? Date.now()) + 60_000 - Date.now();
    if (waitMs > 1_500) {
      throw new Error('ArabP2P download rate limit reached');
    }
    await sleep(waitMs);
    recent = prune(Date.now());
  }
  recent.push(Date.now());
}

function sessionKey(account: Account, base: string): string {
  return createHash('sha256')
    .update(`${base}\0${account.username}\0${account.password}`)
    .digest('hex');
}

function setCookieHeaders(headers: Headers): string[] {
  const withGetter = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetter.getSetCookie === 'function') {
    const values = withGetter.getSetCookie();
    if (values.length) return values;
  }
  const raw = headers.get('set-cookie');
  return raw ? raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/) : [];
}

function mergeCookies(jar: Map<string, string>, headers: Headers): void {
  for (const line of setCookieHeaders(headers)) {
    const pair = line.split(';', 1)[0]?.trim();
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()]
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function isLoginPage(body: string): boolean {
  return /name=["']pwd["']/i.test(body) && !/page=logout/i.test(body);
}

async function login(
  base: string,
  account: Account,
  signal?: AbortSignal
): Promise<string> {
  const jar = new Map<string, string>();
  const loginUrl = `${base}/index.php?page=login`;
  const first = await makeRequest(loginUrl, {
    headers: {
      accept: 'text/html,application/xhtml+xml',
      'user-agent': 'Mozilla/5.0',
    },
    timeout: requestTimeout(),
    redirect: 'manual',
    ...(signal ? { signal } : {}),
  });
  mergeCookies(jar, first.headers);
  await first.body?.cancel().catch(() => undefined);

  const form = new URLSearchParams({
    uid: account.username,
    pwd: account.password,
  });
  const response = await makeRequest(`${loginUrl}&returnto=index.php`, {
    method: 'POST',
    headers: {
      accept: 'text/html,application/xhtml+xml',
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(jar),
      referer: loginUrl,
      'user-agent': 'Mozilla/5.0',
    },
    body: form.toString(),
    redirect: 'manual',
    timeout: requestTimeout(),
    ...(signal ? { signal } : {}),
  });
  mergeCookies(jar, response.headers);
  const body = await response.text().catch(() => '');
  const redirected = response.status >= 300 && response.status < 400;
  const accepted =
    redirected || (/page=logout/i.test(body) && !isLoginPage(body));
  if (!accepted || !jar.size) {
    throw new Error('ArabP2P login failed — check the username and password');
  }
  const cookie = cookieHeader(jar);
  sessions.set(sessionKey(account, base), {
    cookie,
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
  return cookie;
}

async function getCookie(
  base: string,
  account: Account,
  signal?: AbortSignal
): Promise<string> {
  const key = sessionKey(account, base);
  const cached = sessions.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.cookie;
  sessions.delete(key);
  return login(base, account, signal);
}

async function fetchPage(
  base: string,
  account: Account,
  url: string,
  signal?: AbortSignal
): Promise<string> {
  let cookie = await getCookie(base, account, signal);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await makeRequest(url, {
      headers: {
        accept: 'text/html,application/xhtml+xml',
        cookie,
        referer: `${base}/index.php?page=torrents`,
        'user-agent': 'Mozilla/5.0',
      },
      timeout: requestTimeout(),
      ...(signal ? { signal } : {}),
    });
    const body = await response.text().catch(() => '');
    const location = response.headers.get('location') ?? '';
    if (
      isLoginPage(body) ||
      (response.status >= 300 &&
        response.status < 400 &&
        /page=login/i.test(location))
    ) {
      if (attempt === 0) {
        sessions.delete(sessionKey(account, base));
        cookie = await login(base, account, signal);
        continue;
      }
      throw new Error('ArabP2P login required');
    }
    if (response.status >= 400) {
      throw new Error(`ArabP2P HTTP ${response.status}`);
    }
    return body;
  }
  throw new Error('ArabP2P request failed');
}

async function fetchTorrentFile(
  base: string,
  account: Account,
  url: string,
  referer: string,
  signal?: AbortSignal
): Promise<Buffer> {
  const key = sessionKey(account, base);
  let cookie = await getCookie(base, account, signal);
  let loginRetries = 1;
  for (let attempt = 0; attempt < 3; attempt++) {
    await reserveDownloadSlot(key);
    const response = await makeRequest(url, {
      headers: {
        accept: 'application/x-bittorrent, application/octet-stream, */*',
        cookie,
        referer,
        'user-agent': 'Mozilla/5.0',
      },
      timeout: requestTimeout(),
      ignoreCooldown: true,
      ...(signal ? { signal } : {}),
    });
    const data = Buffer.from(await response.arrayBuffer());
    if (response.status === 429 || response.status === 503) {
      const body = data.length <= 4096 ? data.toString('utf8') : '';
      if (isDailyLimitPage(body)) {
        dailyBlocks.set(key, Date.now() + DAILY_BLOCK_MS);
        throw new Error('ArabP2P daily download limit reached');
      }
      const wait = retryAfterMs(response.headers) ?? 1_000;
      if (attempt < 2 && wait <= 3_000 && !signal?.aborted) {
        await sleep(wait);
        continue;
      }
      const retryAfter = response.headers.get('retry-after');
      throw new Error(
        `ArabP2P HTTP ${response.status}${
          retryAfter ? ` (retry-after ${retryAfter})` : ''
        }`
      );
    }
    if (response.status >= 400) {
      throw new Error(`ArabP2P HTTP ${response.status}`);
    }
    const head = data
      .subarray(0, 200)
      .toString('utf8')
      .trimStart()
      .toLowerCase();
    if (
      data.length &&
      !head.startsWith('<!doctype') &&
      !head.startsWith('<html')
    ) {
      return data;
    }
    if (loginRetries > 0) {
      loginRetries -= 1;
      sessions.delete(key);
      cookie = await login(base, account, signal);
      continue;
    }
    break;
  }
  throw new Error('ArabP2P did not return a torrent file');
}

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

function stripHtml(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function absoluteUrl(href: string, base: string): string | undefined {
  try {
    return new URL(decodeHtmlEntities(href), base).toString();
  } catch {
    return undefined;
  }
}

function parseSizeText(text: string): number | undefined {
  const match = text.match(
    /(\d+(?:[.,]\d+)?)\s*(TiB|GiB|MiB|KiB|TB|GB|MB|KB)\b/i
  );
  if (!match?.[0] || !match[1] || !match[2]) return undefined;
  const value = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(value)) return undefined;
  const unit = match[2].toLowerCase();
  const factors: Record<string, number> = {
    kb: 1024,
    mb: 1024 ** 2,
    gb: 1024 ** 3,
    tb: 1024 ** 4,
  };
  const factor = factors[unit] ?? 0;
  return factor ? Math.round(value * factor) : undefined;
}

function numberFromLabel(text: string, labels: RegExp): number | undefined {
  const match = text.match(labels);
  if (!match?.[1]) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

export interface ArabP2PRow {
  id?: string;
  detailUrl: string;
  downloadUrl?: string;
  title: string;
  size?: number;
  seeders?: number;
  peers?: number;
}

/** Parse the torrent table on an xbtit search results page. */
export function parseArabP2PSearch(
  html: string,
  base = ARABP2P_BASE
): ArabP2PRow[] {
  const rows: ArabP2PRow[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const match of html.matchAll(anchorRe)) {
    const href = decodeHtmlEntities(match[1] ?? '');
    if (!/page=torrent-details\b/i.test(href)) continue;
    const detailUrl = absoluteUrl(href, base);
    if (!detailUrl || seen.has(detailUrl)) continue;
    const id = decodeHtmlEntities(href).match(/[?&]id=([^&"']+)/i)?.[1];
    const start = match.index ?? 0;
    const rowStart = html.lastIndexOf('<tr', start);
    const rowEnd = html.indexOf('</tr>', start);
    const block =
      rowStart >= 0 && rowEnd > rowStart
        ? html.slice(rowStart, rowEnd + 5)
        : html.slice(Math.max(0, start - 700), start + 700);
    const cells = [...block.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(
      (cell) => stripHtml(cell[1] ?? '')
    );
    const anchorTitle = stripHtml(match[2] ?? '');
    const fallbackTitle = cells
      .filter(
        (cell) =>
          cell.length >= 4 && !/^(?:details|تفاصيل|download|تحميل)$/i.test(cell)
      )
      .sort((a, b) => b.length - a.length)[0];
    const title =
      anchorTitle && !/^(?:details|تفاصيل|download|تحميل)$/i.test(anchorTitle)
        ? anchorTitle
        : (fallbackTitle ?? '');
    if (!title) continue;
    const blockText = stripHtml(block);
    const size = parseSizeText(blockText);
    const downloadHrefs = [
      ...block.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi),
    ]
      .map((entry) => decodeHtmlEntities(entry[1] ?? ''))
      .filter((candidate) =>
        /(?:download\.php|page=download|\.torrent(?:\?|$))/i.test(candidate)
      );
    const downloadUrl = downloadHrefs[0]
      ? absoluteUrl(downloadHrefs[0], base)
      : undefined;
    const seeders = numberFromLabel(
      blockText,
      /(?:seeders?|seeds?|بذور)\s*[:\-]?\s*(\d+)/i
    );
    const peers = numberFromLabel(
      blockText,
      /(?:leechers?|peers?|مستفيدين|مستخدمين)\s*[:\-]?\s*(\d+)/i
    );
    seen.add(detailUrl);
    rows.push({
      ...(id ? { id: decodeHtmlEntities(id) } : {}),
      detailUrl,
      ...(downloadUrl ? { downloadUrl } : {}),
      title,
      ...(size ? { size } : {}),
      ...(seeders !== undefined ? { seeders } : {}),
      ...(peers !== undefined ? { peers } : {}),
    });
  }
  return rows;
}

export interface ArabP2PDetail {
  title?: string;
  downloadUrl?: string;
  magnet?: string;
  size?: number;
  seeders?: number;
  peers?: number;
}

export function parseArabP2PDetail(
  html: string,
  base = ARABP2P_BASE
): ArabP2PDetail {
  const heading =
    html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ??
    html.match(
      /class=["'][^"']*torrent-title[^"']*["'][^>]*>([\s\S]*?)<\/(?:h\d|div|td)>/i
    )?.[1] ??
    html.match(
      /<td[^>]*class=["'][^"']*header[^"']*["'][^>]*>[\s\S]*?<b>([\s\S]*?)<\/b>/i
    )?.[1];
  const titleText = heading ? stripHtml(heading) : undefined;
  const title =
    titleText && titleText.length >= 2
      ? titleText.replace(/\s*[-|–]\s*(?:ArabP2P|عرب تورنت).*$/i, '').trim()
      : undefined;
  let downloadUrl: string | undefined;
  let magnet: string | undefined;
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi;
  for (const match of html.matchAll(anchorRe)) {
    const href = decodeHtmlEntities(match[1] ?? '');
    if (!magnet && /^magnet:\?/i.test(href)) magnet = href;
    if (
      !downloadUrl &&
      /(?:download\.php|page=download|\.torrent(?:\?|$))/i.test(href)
    ) {
      downloadUrl = absoluteUrl(href, base);
    }
  }
  const text = stripHtml(html);
  const size = parseSizeText(text);
  const seeders = numberFromLabel(
    text,
    /(?:seeders?|seeds?|بذور)\s*[:\-]?\s*(\d+)/i
  );
  const peers = numberFromLabel(
    text,
    /(?:leechers?|peers?|مستفيدين|مستخدمين)\s*[:\-]?\s*(\d+)/i
  );
  return {
    ...(title ? { title } : {}),
    ...(downloadUrl ? { downloadUrl } : {}),
    ...(magnet ? { magnet } : {}),
    ...(size ? { size } : {}),
    ...(seeders !== undefined ? { seeders } : {}),
    ...(peers !== undefined ? { peers } : {}),
  };
}

type BValue = number | Buffer | BValue[] | Map<string, BValue>;

interface BNode {
  value: BValue;
  next: number;
  start: number;
  end: number;
  info?: { start: number; end: number };
}

function decodeBencode(buf: Buffer, pos: number): BNode {
  if (pos >= buf.length) throw new Error('Truncated torrent');
  const start = pos;
  const c = buf[pos]!;
  if (c === 0x64) {
    let p = pos + 1;
    const map = new Map<string, BValue>();
    let info: BNode['info'];
    while (p < buf.length && buf[p] !== 0x65) {
      const keyNode = decodeBencode(buf, p);
      if (!Buffer.isBuffer(keyNode.value)) {
        throw new Error('Invalid torrent dictionary');
      }
      const key = keyNode.value.toString('utf8');
      p = keyNode.next;
      const valueNode = decodeBencode(buf, p);
      if (key === 'info') info = { start: valueNode.start, end: valueNode.end };
      map.set(key, valueNode.value);
      p = valueNode.next;
    }
    if (p >= buf.length) throw new Error('Truncated torrent dictionary');
    return {
      value: map,
      next: p + 1,
      start,
      end: p + 1,
      ...(info ? { info } : {}),
    };
  }
  if (c === 0x6c) {
    let p = pos + 1;
    const list: BValue[] = [];
    while (p < buf.length && buf[p] !== 0x65) {
      const node = decodeBencode(buf, p);
      list.push(node.value);
      p = node.next;
    }
    if (p >= buf.length) throw new Error('Truncated torrent list');
    return { value: list, next: p + 1, start, end: p + 1 };
  }
  if (c === 0x69) {
    const end = buf.indexOf(0x65, pos + 1);
    if (end < 0) throw new Error('Truncated torrent integer');
    const value = Number(buf.subarray(pos + 1, end).toString('ascii'));
    if (!Number.isFinite(value)) throw new Error('Invalid torrent integer');
    return { value, next: end + 1, start, end: end + 1 };
  }
  if (c >= 0x30 && c <= 0x39) {
    const colon = buf.indexOf(0x3a, pos);
    if (colon < 0) throw new Error('Truncated torrent string');
    const length = Number(buf.subarray(pos, colon).toString('ascii'));
    if (
      !Number.isInteger(length) ||
      length < 0 ||
      colon + 1 + length > buf.length
    ) {
      throw new Error('Invalid torrent string');
    }
    const end = colon + 1 + length;
    return {
      value: buf.subarray(colon + 1, end),
      next: end,
      start,
      end,
    };
  }
  throw new Error('Invalid torrent data');
}

export interface ParsedTorrent {
  infoHash: string;
  name?: string;
  trackers: string[];
  files: Array<{ name: string; size?: number }>;
  size?: number;
  private?: boolean;
}

export function parseTorrentFile(input: Buffer): ParsedTorrent | undefined {
  try {
    const buf =
      input[0] === 0x1f && input[1] === 0x8b
        ? Buffer.from(gunzipSync(input))
        : input;
    if (buf[0] !== 0x64) return undefined;
    const root = decodeBencode(buf, 0);
    if (!(root.value instanceof Map) || !root.info) return undefined;
    const infoHash = createHash('sha1')
      .update(buf.subarray(root.info.start, root.info.end))
      .digest('hex');
    const info = root.value.get('info');
    if (!(info instanceof Map)) return undefined;
    const text = (value: BValue | undefined): string | undefined =>
      Buffer.isBuffer(value)
        ? value.toString('utf8').trim() || undefined
        : typeof value === 'string'
          ? value
          : undefined;
    const name = text(info.get('name'));
    const rawTrackers: string[] = [];
    const announce = text(root.value.get('announce'));
    if (announce) rawTrackers.push(announce);
    const tiers = root.value.get('announce-list');
    if (Array.isArray(tiers)) {
      for (const tier of tiers) {
        if (!Array.isArray(tier)) continue;
        for (const tracker of tier) {
          const value = text(tracker);
          if (value) rawTrackers.push(value);
        }
      }
    }
    const trackers = [
      ...new Set(
        rawTrackers.filter((tracker) =>
          /^(?:https?|udp|wss?):\/\//i.test(tracker)
        )
      ),
    ];
    const files: Array<{ name: string; size?: number }> = [];
    const total = info.get('length');
    if (typeof total === 'number') {
      files.push({ name: name ?? 'video', size: total });
    } else if (Array.isArray(info.get('files'))) {
      for (const entry of info.get('files') as BValue[]) {
        if (!(entry instanceof Map)) continue;
        const length = entry.get('length');
        const path = Array.isArray(entry.get('path'))
          ? (entry.get('path') as BValue[])
              .map((part) => text(part) ?? '')
              .filter(Boolean)
              .join('/')
          : '';
        const fileName = path || name || 'video';
        files.push({
          name: fileName,
          ...(typeof length === 'number' ? { size: length } : {}),
        });
      }
    }
    const totalSize = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
    const privateFlag = info.get('private');
    return {
      infoHash,
      ...(name ? { name } : {}),
      trackers,
      files,
      ...(totalSize > 0 ? { size: totalSize } : {}),
      ...(privateFlag === 1 ? { private: true } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Punctuation-free search text for trackers whose title search is a literal filename match. */
export function arabP2PSearchTitleText(title: string): string {
  return title
    .replace(/[:：|]/g, ' ')
    .replace(/['’`]/g, '')
    .replace(/\s+[-–—]\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function searchWordCount(value: string): number {
  return arabP2PSearchTitleText(value).split(/\s+/).filter(Boolean).length;
}

function rawQueryTitles(
  primaryTitle: string,
  altTitles: readonly string[],
  max: number
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || out.length >= max) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  push(primaryTitle);
  for (const form of originalTitleForms(primaryTitle)) push(form);
  for (const alt of altTitles) {
    push(alt);
    for (const form of originalTitleForms(alt)) push(form);
  }
  for (const alt of altTitles) {
    for (const variant of variants(alt)) push(variant);
  }
  for (const variant of variants(primaryTitle)) push(variant);
  return out;
}

/**
 * The primary title plus alternative spellings worth querying, deduplicated and capped.
 * Arabic-audio searches put Arabic-script titles first, then original-title/Latin aliases,
 * and keep the canonical catalog title (often an English translation) last so a generic
 * foreign match cannot crowd out the Arabic release.
 */
export function arabP2PTitleList(
  primaryTitle: string,
  altTitles: readonly string[],
  arabicFocus = containsArabic(primaryTitle),
  max = 6
): string[] {
  if (!arabicFocus) return rawQueryTitles(primaryTitle, altTitles, max);
  const rawTitles = rawQueryTitles(primaryTitle, altTitles, Math.max(max, 20));
  const canonicalKey = primaryTitle.trim().toLowerCase();
  const titles: string[] = [];
  for (const title of rawTitles) {
    if (!containsArabic(title)) {
      const plain = arabP2PSearchTitleText(title).toLowerCase();
      const folded = latinFolded(plain).toLowerCase();
      const existingIndex = titles.findIndex(
        (existing) =>
          !containsArabic(existing) &&
          latinFolded(arabP2PSearchTitleText(existing)).toLowerCase() === folded
      );
      if (existingIndex >= 0) {
        const existing = titles[existingIndex] ?? '';
        const existingIsCanonical =
          existing.trim().toLowerCase() === canonicalKey;
        const currentIsCanonical = title.trim().toLowerCase() === canonicalKey;
        if (
          !existingIsCanonical &&
          (currentIsCanonical ||
            (plain === folded && existing.toLowerCase() !== folded))
        ) {
          titles[existingIndex] = title;
        }
        continue;
      }
    }
    titles.push(title);
  }
  const explicitKeys = new Set(
    [primaryTitle, ...altTitles].map((title) => title.trim().toLowerCase())
  );
  const foldedExplicitKeys = new Set(
    [primaryTitle, ...altTitles].map((title) =>
      latinFolded(title).toLowerCase()
    )
  );
  const earlyArabic = new Set<string>();
  for (const title of titles) {
    const key = title.trim().toLowerCase();
    if (key === canonicalKey || !containsArabic(title)) continue;
    if (earlyArabic.size >= 2) break;
    earlyArabic.add(key);
  }
  const ordered = [...titles].sort((a, b) => {
    const rank = (title: string): number => {
      const key = title.trim().toLowerCase();
      const canonical = key === canonicalKey;
      if (containsArabic(title)) {
        return canonical ? 0 : earlyArabic.has(key) ? 1 : 5;
      }
      if (
        !canonical &&
        (explicitKeys.has(key) || foldedExplicitKeys.has(key))
      ) {
        return searchWordCount(title) > 1 ? 2 : 3;
      }
      return canonical ? 4 : 5;
    };
    return rank(a) - rank(b);
  });
  const out = ordered.slice(0, max);
  if (out.length && !out.includes(primaryTitle.trim())) {
    const canonical =
      titles.find((title) => title.trim().toLowerCase() === canonicalKey) ??
      primaryTitle.trim();
    if (out.length >= max) out[out.length - 1] = canonical;
    else out.push(canonical);
  }
  return out;
}

export interface ArabP2PQueryInput {
  type: 'movie' | 'series';
  title: string;
  year?: number;
  season?: number;
  episode?: number;
  arabicFocus?: boolean;
}

function seasonEpisodeLabel(season?: number, episode?: number): string {
  if (season === undefined) return '';
  if (episode === undefined) return `S${String(season).padStart(2, '0')}`;
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

function searchPhraseFor(query: ArabP2PQueryInput, title: string): string {
  let phrase = title.trim();
  if (query.type === 'series' && query.season !== undefined) {
    phrase += ` ${seasonEpisodeLabel(query.season, query.episode)}`;
  } else if (query.year) {
    phrase += ` ${query.year}`;
  }
  return phrase.replace(/\s+/g, ' ').trim();
}

/**
 * ArabP2P stores Arabic episodes as `... الحلقة 1` and often inserts the subtitle between the
 * short title and the episode marker. Querying only `Title S01E01` misses all of them, so try
 * the short/punctuation-free Arabic title, Arabic episode forms and bare title before Latin forms.
 */
export function arabP2PSearchPhrases(
  query: ArabP2PQueryInput,
  titles: readonly string[]
): string[] {
  const arabicFocus =
    query.arabicFocus === true ||
    containsArabic(query.title) ||
    titles.some((title) => containsArabic(title));
  const ordered = arabicFocus
    ? [...titles].sort((a, b) => {
        const aArabic = containsArabic(a);
        const bArabic = containsArabic(b);
        if (aArabic !== bArabic) return Number(bArabic) - Number(aArabic);
        if (aArabic) return searchWordCount(a) - searchWordCount(b);
        return 0;
      })
    : [...titles];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const trimmed = value.replace(/\s+/g, ' ').trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const title of ordered) {
    if (query.type !== 'series' || query.season === undefined) {
      push(title);
      continue;
    }
    const forms: string[] = [];
    const pushForm = (value: string) => {
      const trimmed = value.replace(/\s+/g, ' ').trim();
      if (
        trimmed &&
        !forms.some(
          (existing) => existing.toLowerCase() === trimmed.toLowerCase()
        )
      ) {
        forms.push(trimmed);
      }
    };
    pushForm(title);
    if (arabicFocus || containsArabic(title)) {
      pushForm(arabP2PSearchTitleText(title));
    }
    if (query.episode !== undefined) {
      for (const form of forms) {
        if (arabicFocus || containsArabic(form)) {
          push(`${form} الحلقة ${query.episode}`);
        }
      }
    }
    for (const form of forms) push(searchPhraseFor(query, form));
    for (const form of forms) {
      if (arabicFocus || containsArabic(form)) push(form);
    }
  }
  return out.slice(0, arabicFocus ? 8 : 4);
}

async function mapLimit<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R | undefined>
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const item = items[next++];
      if (item === undefined) continue;
      try {
        const result = await worker(item);
        if (result !== undefined) results.push(result);
      } catch {
        // One bad row must not hide the other tracker results.
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => run())
  );
  return results;
}

export class ArabP2PAddon extends BaseDebridAddon<ArabP2PAddonConfig> {
  readonly id = 'arabp2p';
  readonly name = 'ArabP2P';
  readonly version = '1.0.0';
  readonly logger = logger;

  constructor(userData: ArabP2PAddonConfig, clientIp?: string) {
    super(userData, ArabP2PAddonConfigSchema, clientIp);
  }

  protected async _searchNzbs(_parsedId: ParsedId): Promise<NZB[]> {
    return [];
  }

  protected async _searchTorrents(parsedId: ParsedId): Promise<Torrent[]> {
    const start = Date.now();
    const metadata = await this.getSearchMetadata();
    const primaryTitle = metadata.primaryTitle?.trim();
    if (!primaryTitle) return [];

    const account: Account = {
      username: this.userData.username,
      password: this.userData.password,
    };
    const altTitles = [
      ...(metadata.titles ?? []),
      ...(metadata.arabicTitles ?? []),
    ];
    const arabicFocus =
      metadata.originalLanguage?.toLowerCase() === 'ar' ||
      containsArabic(primaryTitle) ||
      altTitles.some((title) => containsArabic(title));
    const query = this.buildQuery(
      metadata,
      parsedId,
      primaryTitle,
      arabicFocus
    );
    const titles = arabP2PTitleList(
      primaryTitle,
      altTitles,
      arabicFocus,
      arabicFocus ? 6 : 4
    );
    if (!titles.length) return [];
    const phrases = arabP2PSearchPhrases(query, titles);
    const matchBases = arabP2PTitleList(
      primaryTitle,
      altTitles,
      arabicFocus,
      16
    );
    const season = parsedId.mediaType === 'series' ? query.season : undefined;
    const episode = parsedId.mediaType === 'series' ? query.episode : undefined;
    const isRelevant = (title: string) =>
      titleMatches(matchBases, title) &&
      timingMatches(parseReleaseTiming(title), season, episode, metadata.year);

    const base = baseUrl();
    const rows: ArabP2PRow[] = [];
    const seen = new Set<string>();
    const relevant = new Set<string>();
    let firstError: unknown;
    let successfulPages = 0;
    const enoughRelevant = 4;
    logger.info('Performing ArabP2P search', {
      phrases,
      arabicFocus,
    });

    for (let i = 0; i < phrases.length; i += 2) {
      const batch = phrases.slice(i, i + 2);
      const batchResults = await Promise.allSettled(
        batch.map(async (phrase) => {
          const url = new URL(`${base}/index.php`);
          url.searchParams.set('page', 'torrents');
          url.searchParams.set('search', phrase);
          url.searchParams.set('category', '0');
          url.searchParams.set('options', '0');
          url.searchParams.set('active', '0');
          const html = await fetchPage(base, account, url.toString());
          return parseArabP2PSearch(html, base);
        })
      );
      for (const result of batchResults) {
        if (result.status !== 'fulfilled') {
          firstError ??= result.reason;
          logger.debug(
            `ArabP2P search failed: ${
              result.reason instanceof Error
                ? result.reason.message
                : String(result.reason)
            }`
          );
          continue;
        }
        successfulPages += 1;
        for (const row of result.value) {
          if (seen.has(row.detailUrl)) continue;
          seen.add(row.detailUrl);
          rows.push(row);
          if (isRelevant(row.title)) relevant.add(row.detailUrl);
        }
      }
      if (relevant.size >= enoughRelevant) break;
    }
    if (!rows.length) {
      if (firstError && successfulPages === 0) {
        throw firstError instanceof Error
          ? firstError
          : new Error(`ArabP2P search failed: ${String(firstError)}`);
      }
      return [];
    }

    const timingRank = (row: ArabP2PRow): number => {
      if (!relevant.has(row.detailUrl)) return 3;
      if (parsedId.mediaType === 'series' && query.episode !== undefined) {
        const timing = parseReleaseTiming(row.title);
        if (timing.episode === query.episode) return 0;
        if (timing.episode === undefined && timing.season === query.season) {
          return 1;
        }
      }
      return 2;
    };
    const pool = relevant.size
      ? rows.filter((row) => relevant.has(row.detailUrl))
      : rows;
    const orderedRows = [...pool].sort((a, b) => timingRank(a) - timingRank(b));
    const cap = relevant.size ? MAX_RESULTS : Math.min(2, MAX_RESULTS);
    const selected = orderedRows.slice(0, cap);

    const torrents = await mapLimit(
      selected,
      3,
      async (row): Promise<Torrent | undefined> => {
        let detail: ArabP2PDetail = {};
        let detailHtml = '';
        if (!row.title || !row.downloadUrl) {
          try {
            detailHtml = await fetchPage(base, account, row.detailUrl);
            detail = parseArabP2PDetail(detailHtml, base);
            if (!row.title && detail.title) row.title = detail.title;
            if (!row.downloadUrl && detail.downloadUrl) {
              row.downloadUrl = detail.downloadUrl;
            }
            if (row.size === undefined) row.size = detail.size;
            if (row.seeders === undefined) row.seeders = detail.seeders;
            if (row.peers === undefined) row.peers = detail.peers;
          } catch (error) {
            logger.debug(
              `ArabP2P detail failed: ${
                error instanceof Error ? error.message : String(error)
              }`
            );
          }
        }
        if (!row.title && detailHtml) {
          const text = stripHtml(detailHtml);
          const heading = text.slice(0, 160).trim();
          if (heading) row.title = heading;
        }

        let infoHash: string | undefined;
        let trackers: string[] = [];
        let torrentName: string | undefined;
        let files: Array<{ name: string; size?: number }> = [];
        let torrentSize: number | undefined;
        let torrentPrivate: boolean | undefined;
        let magnet = detail.magnet;
        const metadataKey = row.downloadUrl ?? row.id ?? row.detailUrl;
        const cached = cachedTorrent(metadataKey);
        if (cached) {
          infoHash = cached.infoHash;
          trackers = cached.trackers;
          torrentName = cached.name;
          files = cached.files;
          torrentSize = cached.size;
        } else if (row.downloadUrl) {
          try {
            const bytes = await fetchTorrentFile(
              base,
              account,
              row.downloadUrl,
              row.detailUrl
            );
            const torrent = parseTorrentFile(bytes);
            if (torrent) {
              infoHash = torrent.infoHash;
              trackers = torrent.trackers;
              torrentName = torrent.name;
              files = torrent.files;
              torrentSize = torrent.size;
              torrentPrivate = torrent.private;
              // Keep the private .torrent briefly in memory so debrid/qBittorrent can add it
              // with its tracker passkey instead of trying the authenticated URL later.
              storeFile(torrent.infoHash, bytes, true);
              rememberTorrent(metadataKey, {
                infoHash: torrent.infoHash,
                trackers: torrent.trackers,
                ...(torrent.name ? { name: torrent.name } : {}),
                ...(torrent.size ? { size: torrent.size } : {}),
                files: torrent.files,
              });
            }
          } catch (error) {
            logger.debug(
              `ArabP2P torrent fetch failed: ${
                error instanceof Error ? error.message : String(error)
              }`
            );
          }
        }
        if (!infoHash && magnet) {
          const match = magnet.match(/urn:btih:([a-zA-Z0-9]+)/i);
          const hash = match?.[1]
            ? match[1].length === 40
              ? match[1].toLowerCase()
              : undefined
            : undefined;
          if (hash) infoHash = hash;
          trackers = [...magnet.matchAll(/[?&]tr=([^&]+)/gi)].map((entry) => {
            try {
              return decodeURIComponent(entry[1] ?? '');
            } catch {
              return entry[1] ?? '';
            }
          });
        }
        if (!infoHash && row.id && /^[a-f0-9]{40}$/i.test(row.id)) {
          infoHash = row.id.toLowerCase();
        }
        if (!infoHash) return undefined;
        const title = row.title || torrentName || files[0]?.name || infoHash;
        const mappedFiles = files.length
          ? files.map((file, index) => ({
              id: index,
              name: file.name,
              size: file.size ?? 0,
            }))
          : undefined;
        return {
          type: 'torrent',
          title,
          hash: infoHash,
          downloadUrl: row.downloadUrl,
          sources: [...new Set(trackers)],
          indexer: 'ArabP2P',
          seeders: row.seeders,
          size: torrentSize ?? row.size ?? 0,
          files: mappedFiles,
          private: torrentPrivate ?? true,
        };
      }
    );

    logger.info(`ArabP2P search took ${getTimeTakenSincePoint(start)}`, {
      rows: rows.length,
      relevant: relevant.size,
      selected: selected.length,
      torrents: torrents.length,
    });
    return torrents.slice(0, MAX_RESULTS);
  }

  private buildQuery(
    metadata: SearchMetadata,
    parsedId: ParsedId,
    primaryTitle: string,
    arabicFocus: boolean
  ): ArabP2PQueryInput {
    const season =
      parsedId.mediaType === 'series'
        ? parsedId.season
          ? Number(parsedId.season)
          : metadata.season
        : undefined;
    const episode =
      parsedId.mediaType === 'series'
        ? parsedId.episode
          ? Number(parsedId.episode)
          : metadata.episode
        : undefined;
    return {
      type: parsedId.mediaType === 'movie' ? 'movie' : 'series',
      title: primaryTitle,
      year: metadata.year,
      season,
      episode,
      arabicFocus,
    };
  }
}

export function resetArabP2PSessionsForTests(): void {
  sessions.clear();
  torrentCache.clear();
  downloadBudget.clear();
  dailyBlocks.clear();
}
