import tls from 'node:tls';
import { Readable } from 'node:stream';
import { XMLParser } from 'fast-xml-parser';
import {
  appConfig,
  createLogger,
  decryptString,
  encryptString,
  getSimpleTextHash,
  makeRequest,
} from '../utils/index.js';
import type { ByteRangeRequest, OpenedByteStream } from '../shares/types.js';
import { parseReleaseTiming, timingMatches } from '../parser/arabic.js';

const logger = createLogger('easynews-nntp');

/** Easynews NNTP endpoint used to relay Usenet segments on demand. */
const NNTP_HOST = 'news.easynews.com';
const NNTP_PORT = 563;
const BODY_END = Buffer.from('\r\n.\r\n');
const CRLF = Buffer.from('\r\n');
const VIDEO_EXTENSIONS = new Set([
  'mkv',
  'mp4',
  'm4v',
  'avi',
  'mov',
  'webm',
  'wmv',
  'ts',
  'm2ts',
  'mpg',
  'mpeg',
  'flv',
  '3gp',
  'ogv',
]);

export interface EasynewsNntpToken {
  /** Version */
  v: 1;
  /** Easynews username */
  u: string;
  /** Easynews password */
  p: string;
  /** NZB URL */
  n: string;
  /** Requested/display filename */
  f?: string;
  /** Release title, used only to prefer the right file inside a pack */
  t?: string;
  season?: number;
  episode?: number;
  year?: number;
}

export function encodeEasynewsNntpToken(token: EasynewsNntpToken): string {
  const encrypted = encryptString(JSON.stringify(token));
  if (!encrypted.success || !encrypted.data) {
    throw new Error('Failed to encrypt Easynews NNTP token');
  }
  return encrypted.data;
}

export function decodeEasynewsNntpToken(
  value: string
): EasynewsNntpToken | undefined {
  const decrypted = decryptString(value);
  if (!decrypted.success || !decrypted.data) return undefined;
  try {
    const token = JSON.parse(decrypted.data) as Partial<EasynewsNntpToken>;
    if (
      token?.v !== 1 ||
      typeof token.u !== 'string' ||
      typeof token.p !== 'string' ||
      typeof token.n !== 'string'
    ) {
      return undefined;
    }
    return token as EasynewsNntpToken;
  } catch {
    return undefined;
  }
}

export interface NntpSegment {
  number: number;
  bytes?: number;
  messageId: string;
}

export interface NzbFileEntry {
  name: string;
  subject: string;
  segments: NntpSegment[];
}

type ParsedXmlNode = Record<string, unknown>;

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (value && typeof value === 'object') {
    const text = (value as ParsedXmlNode)['#text'];
    if (typeof text === 'string' || typeof text === 'number')
      return String(text).trim();
  }
  return '';
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, code) =>
      String.fromCodePoint(Number.parseInt(code, 16))
    );
}

function filenameFromSubject(subject: string): string {
  const decoded = decodeHtmlEntities(subject).replace(/\s+/g, ' ').trim();
  const quoted = decoded.match(/"([^"]+)"/);
  if (quoted?.[1]?.trim()) return quoted[1].trim();
  const yenc = decoded.search(/\s+yEnc\b/i);
  return decoded
    .slice(0, yenc >= 0 ? yenc : undefined)
    .replace(/^\[[^\]]+\]\s*-\s*/, '')
    .trim();
}

/** Parse an NZB document into video files with ordered segment message-ids. */
export function parseNzb(xml: string): NzbFileEntry[] {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: true,
    parseTagValue: false,
    parseAttributeValue: false,
    isArray: (name) => name === 'file' || name === 'segment',
  });
  const parsed = parser.parse(xml) as ParsedXmlNode;
  const root = parsed.nzb as ParsedXmlNode | undefined;
  const files = asArray(
    root?.file as ParsedXmlNode[] | ParsedXmlNode | undefined
  );
  const out: NzbFileEntry[] = [];
  for (const file of files) {
    const subject = decodeHtmlEntities(String(file['@_subject'] ?? ''));
    const name = filenameFromSubject(subject);
    if (!name) continue;
    const segmentsRoot = file.segments as ParsedXmlNode | undefined;
    const segments = asArray(
      segmentsRoot?.segment as
        | ParsedXmlNode[]
        | ParsedXmlNode
        | undefined
    )
      .map((segment) => {
        const messageId = textOf(segment);
        const number = Number(segment['@_number'] ?? 0);
        const bytes = Number(segment['@_bytes']);
        if (!messageId || !Number.isFinite(number)) return undefined;
        return {
          number,
          ...(Number.isFinite(bytes) && bytes > 0 ? { bytes } : {}),
          messageId,
        } satisfies NntpSegment;
      })
      .filter((segment): segment is NntpSegment => Boolean(segment))
      .sort((a, b) => a.number - b.number);
    if (segments.length) out.push({ name, subject, segments });
  }
  return out;
}

function isVideoFilename(name: string): boolean {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (!VIDEO_EXTENSIONS.has(ext)) return false;
  return !/(?:^|[._\s-])(?:sample|trailer|preview)(?:[._\s-]|$)/i.test(
    name
  );
}

function selectNzbFile(
  files: NzbFileEntry[],
  token: EasynewsNntpToken
): NzbFileEntry | undefined {
  const videos = files.filter((file) => isVideoFilename(file.name));
  if (!videos.length) {
    // Some Obfuscated NZBs have opaque filenames; keep the largest file as a
    // last resort if nothing identifies itself as video.
    const fallback = files.filter((file) => file.segments.length);
    return fallback.sort((a, b) => fileSize(b) - fileSize(a))[0];
  }
  const episode = token.episode;
  const season = token.season;
  const matching =
    episode !== undefined
      ? videos.filter((file) =>
          timingMatches(
            parseReleaseTiming(file.name),
            season,
            episode,
            token.year
          )
        )
      : [];
  const pool = matching.length ? matching : videos;
  const wanted = (token.f || '').toLowerCase();
  return (
    pool
      .slice()
      .sort((a, b) => {
        const exactA = wanted && a.name.toLowerCase() === wanted ? 1 : 0;
        const exactB = wanted && b.name.toLowerCase() === wanted ? 1 : 0;
        return exactB - exactA || fileSize(b) - fileSize(a);
      })[0] ?? pool[0]
  );
}

function fileSize(file: NzbFileEntry): number {
  return file.segments.reduce(
    (total, segment) => total + (segment.bytes ?? 0),
    0
  );
}

interface DecodedYenc {
  data: Buffer;
  begin?: number;
  end?: number;
  size?: number;
}

function yencMeta(line: string): Record<string, string> {
  const meta: Record<string, string> = {};
  for (const match of line.matchAll(/([A-Za-z]+)=([^ ]+)/g)) {
    if (match[1] && match[2]) meta[match[1].toLowerCase()] = match[2];
  }
  return meta;
}

/** Decode one yEnc-encoded Usenet article body. */
export function decodeYenc(raw: Buffer): DecodedYenc {
  const text = raw.toString('latin1').replace(/(^|\r\n)\./g, '$1');
  const lines = text.split('\r\n');
  let index = 0;
  while (index < lines.length && !lines[index]?.startsWith('=ybegin')) index++;
  if (index >= lines.length) throw new Error('Usenet segment is not yEnc');
  const meta: Record<string, string> = { ...yencMeta(lines[index] ?? '') };
  index++;
  if (lines[index]?.startsWith('=ypart')) {
    Object.assign(meta, yencMeta(lines[index] ?? ''));
    index++;
  }
  const out = Buffer.allocUnsafe(raw.length);
  let offset = 0;
  for (; index < lines.length; index++) {
    const line = lines[index] ?? '';
    if (line.startsWith('=yend')) break;
    for (let i = 0; i < line.length; i++) {
      let byte = line.charCodeAt(i) & 0xff;
      if (byte === 0x3d) {
        i++;
        const next = i < line.length ? line.charCodeAt(i) & 0xff : 0;
        byte = (next - 42 - 64) & 0xff;
      } else {
        byte = (byte - 42) & 0xff;
      }
      out[offset++] = byte;
    }
  }
  const number = (value: string | undefined): number | undefined => {
    if (value === undefined) return undefined;
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    data: out.subarray(0, offset),
    ...(number(meta.begin) !== undefined ? { begin: number(meta.begin) } : {}),
    ...(number(meta.end) !== undefined ? { end: number(meta.end) } : {}),
    ...(number(meta.size) !== undefined ? { size: number(meta.size) } : {}),
  };
}

class ByteQueue {
  private chunks: Buffer[] = [];
  private waiting?: () => void;
  private failure?: Error;
  private closed = false;

  push(chunk: Buffer): void {
    if (!chunk.length) return;
    this.chunks.push(chunk);
    this.wake();
  }

  fail(error: Error): void {
    this.failure = error;
    this.wake();
  }

  end(): void {
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const waiter = this.waiting;
    this.waiting = undefined;
    waiter?.();
  }

  indexOf(term: Buffer): number {
    let absolute = 0;
    let tail: Buffer = Buffer.alloc(0);
    for (const chunk of this.chunks) {
      const haystack = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      const found = haystack.indexOf(term);
      if (found >= 0) return absolute - tail.length + found;
      absolute += chunk.length;
      tail = chunk.subarray(Math.max(0, chunk.length - term.length + 1));
    }
    return -1;
  }

  take(count: number): Buffer {
    if (count <= 0) return Buffer.alloc(0);
    let left = count;
    const parts: Buffer[] = [];
    while (left > 0 && this.chunks.length) {
      const chunk = this.chunks[0]!;
      if (chunk.length <= left) {
        parts.push(chunk);
        this.chunks.shift();
        left -= chunk.length;
      } else {
        parts.push(chunk.subarray(0, left));
        this.chunks[0] = chunk.subarray(left);
        left = 0;
      }
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  async waitFor(
    predicate: () => boolean,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (this.failure) throw this.failure;
      if (this.closed) throw new Error('Easynews NNTP connection closed');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Easynews NNTP timed out');
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error('Easynews NNTP aborted'));
          return;
        }
        const timer = setTimeout(() => {
          this.waiting = undefined;
          reject(new Error('Easynews NNTP timed out'));
        }, remaining);
        timer.unref?.();
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          cleanup();
          reject(new Error('Easynews NNTP aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiting = () => {
          cleanup();
          resolve();
        };
      });
    }
  }
}

class NntpConnection {
  private socket?: tls.TLSSocket;
  private readonly queue = new ByteQueue();

  private waitTimeout(socket: tls.TLSSocket, timeoutMs: number): void {
    socket.setTimeout(timeoutMs, () =>
      socket.destroy(new Error('Easynews NNTP timed out'))
    );
  }

  async connect(account: { username: string; password: string }, signal?: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = tls.connect({
        host: NNTP_HOST,
        port: NNTP_PORT,
        servername: NNTP_HOST,
      });
      this.socket = socket;
      let settled = false;
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      socket.once('secureConnect', () => done());
      socket.on('data', (chunk: Buffer) => this.queue.push(chunk));
      socket.on('error', (error) => {
        this.queue.fail(error);
        done(error);
      });
      socket.on('close', () => this.queue.end());
      this.waitTimeout(socket, 20_000);
      if (signal) {
        if (signal.aborted) {
          socket.destroy();
          done(new Error('Easynews NNTP aborted'));
        } else {
          signal.addEventListener(
            'abort',
            () => {
              socket.destroy();
              done(new Error('Easynews NNTP aborted'));
            },
            { once: true }
          );
        }
      }
    });
    const banner = await this.readLine(signal);
    if (!/^20[01]\b/.test(banner)) {
      throw new Error('Easynews NNTP refused the connection');
    }
    let response = await this.command(
      `AUTHINFO USER ${account.username}`,
      signal
    );
    if (/^381\b/.test(response)) {
      response = await this.command(
        `AUTHINFO PASS ${account.password}`,
        signal
      );
    }
    if (!/^281\b/.test(response)) {
      throw new Error('Easynews NNTP authentication failed');
    }
  }

  private async command(line: string, signal?: AbortSignal): Promise<string> {
    if (!this.socket) throw new Error('Easynews NNTP is not connected');
    this.socket.write(`${line}\r\n`);
    return this.readLine(signal);
  }

  private async readLine(signal?: AbortSignal): Promise<string> {
    await this.queue.waitFor(
      () => this.queue.indexOf(CRLF) >= 0,
      20_000,
      signal
    );
    const index = this.queue.indexOf(CRLF);
    const line = this.queue.take(index).toString('latin1');
    this.queue.take(CRLF.length);
    return line;
  }

  async body(messageId: string, signal?: AbortSignal): Promise<Buffer> {
    const response = await this.command(`BODY <${messageId}>`, signal);
    if (/^430\b|^423\b/.test(response)) {
      throw new Error(`Easynews article not found: ${messageId}`);
    }
    if (!/^222\b/.test(response)) {
      throw new Error(
        `Easynews NNTP rejected article: ${response.slice(0, 80)}`
      );
    }
    await this.queue.waitFor(
      () => this.queue.indexOf(BODY_END) >= 0,
      30_000,
      signal
    );
    const index = this.queue.indexOf(BODY_END);
    const raw = this.queue.take(index);
    this.queue.take(BODY_END.length);
    return raw;
  }

  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
  }
}

function parseRequestedRange(
  range: ByteRangeRequest | undefined,
  size: number
): { start: number; end: number } {
  let start = 0;
  let end = size;
  if (!range) return { start, end };
  if (range.suffixLength !== undefined) {
    start = Math.max(0, size - range.suffixLength);
  } else {
    start = Math.max(0, range.start ?? 0);
    if (range.endExclusive !== undefined) {
      end = Math.min(size, range.endExclusive);
    }
  }
  if (end < start) end = start;
  return { start, end };
}

/**
 * Open a bounded, on-demand HTTP byte stream for an NZB through the user's
 * Easynews NNTP account. Nothing is stored on disk: only the segments covering
 * the requested range are fetched while the player reads.
 */
export async function openEasynewsNntpByteStream(
  token: EasynewsNntpToken,
  range: ByteRangeRequest | undefined,
  signal?: AbortSignal
): Promise<OpenedByteStream> {
  const response = await makeRequest(token.n, {
    timeout: 25_000,
    headers: { accept: 'application/x-nzb, application/xml, */*' },
    signal,
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch NZB (${response.status})`);
  }
  const xml = await response.text();
  const files = parseNzb(xml);
  const file = selectNzbFile(files, token);
  if (!file?.segments.length) {
    throw new Error('No video file found inside the NZB');
  }
  const segments = file.segments;

  const connection = new NntpConnection();
  let firstDecoded: DecodedYenc;
  try {
    await connection.connect(
      { username: token.u, password: token.p },
      signal
    );
    firstDecoded = decodeYenc(
      await connection.body(segments[0]!.messageId, signal)
    );
  } catch (error) {
    connection.close();
    throw error;
  }
  const totalSize = firstDecoded.size;
  if (!totalSize || totalSize <= 0) {
    connection.close();
    throw new Error('Easynews did not report the video size');
  }
  const firstSize = Math.max(1, firstDecoded.data.length);
  const firstOffset =
    firstDecoded.begin !== undefined ? firstDecoded.begin - 1 : 0;
  const { start, end } = parseRequestedRange(range, totalSize);
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      connection.close();
    }
  };

  const read = async function* (
    from: number,
    to: number
  ): AsyncGenerator<Buffer> {
    let position = Math.max(0, from);
    const limit = Math.min(to, totalSize);
    if (position >= limit) {
      close();
      return;
    }
    let index = Math.max(
      0,
      Math.min(segments.length - 1, Math.floor(position / firstSize))
    );
    let cached: DecodedYenc | undefined = index === 0 ? firstDecoded : undefined;
    try {
      while (position < limit) {
        if (signal?.aborted) return;
        let decoded = cached;
        cached = undefined;
        if (!decoded) {
          const segment = segments[index];
          if (!segment) break;
          const raw = await connection.body(segment.messageId, signal);
          decoded = decodeYenc(raw);
        }
        const offset =
          decoded.begin !== undefined
            ? decoded.begin - 1
            : firstOffset + index * firstSize;
        const segmentEnd = offset + decoded.data.length;
        if (position < offset) {
          if (index === 0) break;
          index--;
          continue;
        }
        if (position < segmentEnd) {
          const startInSegment = position - offset;
          const endInSegment = Math.min(
            decoded.data.length,
            limit - offset
          );
          if (endInSegment > startInSegment) {
            yield decoded.data.subarray(startInSegment, endInSegment);
          }
          position = offset + endInSegment;
        }
        index++;
      }
    } finally {
      close();
    }
  };

  const stream = Readable.from(read(start, end));
  const etag = `"en-${getSimpleTextHash(
    `${token.n}:${file.name}:${totalSize}`
  ).slice(0, 20)}-${totalSize.toString(16)}"`;
  return {
    stream,
    size: totalSize,
    start,
    end,
    filename: file.name,
    etag,
    lastModified: new Date('2024-01-01T00:00:00Z'),
  };
}
