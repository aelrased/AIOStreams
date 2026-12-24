import { z } from 'zod';
import { ParsedId } from '../../utils/id-parser.js';
import { constants, createLogger, fromUrlSafeBase64 } from '../../utils/index.js';
import { Torrent, NZB } from '../../debrid/index.js';
import { SearchMetadata } from '../base/debrid.js';
import { hashNzbUrl, prowlarrNzbHash } from '../../debrid/utils.js';
import { toUnixSeconds, usenetKey } from '../../release-blocklist/index.js';
import { BaseNabApi, SearchResultItem } from '../base/nab/api.js';
import {
  BaseNabAddon,
  NabAddonConfigSchema,
  NabAddonConfig,
  parseNabParsedFileInfo,
} from '../base/nab/addon.js';
import {
  ageInHoursSince,
  getTitleLanguagesForUrl,
  proxyNzbs,
} from '../utils/general.js';
import EasynewsApi, {
  EASYNEWS_BASE,
  type EasynewsDownloadInfo,
  type EasynewsSearchItem,
} from '../easynews-search/api.js';

export interface EasynewsMatchCandidate {
  item: EasynewsSearchItem;
  downloadInfo: EasynewsDownloadInfo;
}

function releaseTokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
      .split(' ')
      .filter((token) => token.length > 1)
  );
}

/** Choose the Easynews file that most closely matches a Newznab release name. */
export function findBestEasynewsItem(
  title: string,
  candidates: EasynewsMatchCandidate[]
): EasynewsMatchCandidate | undefined {
  const wanted = releaseTokens(title);
  const wantedNormalized = [...wanted].sort().join(' ');
  if (!wanted.size) return undefined;
  let best: EasynewsMatchCandidate | undefined;
  let bestScore = 0;
  for (const candidate of candidates) {
    const easyName = `${candidate.item.filename}.${candidate.item.ext}`;
    const tokens = releaseTokens(easyName);
    if (!tokens.size) continue;
    const normalized = [...tokens].sort().join(' ');
    let score = 0;
    if (normalized === wantedNormalized) score += 100;
    let common = 0;
    for (const token of wanted) if (tokens.has(token)) common += 1;
    score += (common / Math.max(wanted.size, tokens.size)) * 20;
    if (candidate.item.size > 0) {
      const parsedSize = /(\d+(?:[.,]\d+)?)\s*(TiB|GiB|MiB|TB|GB|MB)\b/i.exec(
        title
      );
      if (parsedSize) {
        const unit = (parsedSize[2] ?? '').toLowerCase();
        const multiplier =
          unit.startsWith('t') ? 1e12 : unit.startsWith('g') ? 1e9 : 1e6;
        const wantedBytes =
          Number((parsedSize[1] ?? '').replace(/,/g, '')) * multiplier;
        if (wantedBytes > 0) {
          const ratio = Math.max(wantedBytes, candidate.item.size) /
            Math.min(wantedBytes, candidate.item.size);
          if (ratio <= 1.05) score += 8;
          else if (ratio <= 1.15) score += 3;
          else if (ratio > 1.5) score -= 4;
        }
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return bestScore >= 12 ? best : undefined;
}

const logger = createLogger('newznab');

class NewznabApi extends BaseNabApi<'newznab'> {
  constructor(baseUrl: string, apiKey?: string, apiPath?: string) {
    super('newznab', logger, baseUrl, apiKey, apiPath);
  }
}

export const NewznabAddonConfigSchema = NabAddonConfigSchema.extend({
  proxyAuth: z.string().optional(),
});
export type NewznabAddonConfig = z.infer<typeof NewznabAddonConfigSchema>;

// Addon class
export class NewznabAddon extends BaseNabAddon<NewznabAddonConfig, NewznabApi> {
  readonly name = 'Newznab';
  readonly version = '1.0.0';
  readonly id = 'newznab';
  readonly logger = logger;
  readonly api: NewznabApi;
  constructor(userData: NewznabAddonConfig, clientIp?: string) {
    super(userData, NewznabAddonConfigSchema, clientIp);

    if (
      userData.services.some(
        (s: NonNullable<NewznabAddonConfig['services']>[number]) =>
          ![
            constants.TORBOX_SERVICE,
            constants.NZBDAV_SERVICE,
            constants.ALTMOUNT_SERVICE,
            constants.NNTP_SERVICE,
            constants.STREMTHRU_NEWZ_SERVICE,
            constants.EASYNEWS_SERVICE,
            constants.AIOSTREAMS_SERVICE,
          ].includes(s.id)
      )
    ) {
      throw new Error(
        'The Newznab addon only supports TorBox and NZB DAV services'
      );
    }
    this.api = new NewznabApi(
      this.userData.url,
      this.userData.apiKey,
      this.userData.apiPath
    );
  }

  private easynewsCredentials(): { username: string; password: string } | undefined {
    const service = this.userData.services.find(
      (entry) => entry.id === constants.EASYNEWS_SERVICE
    );
    if (!service?.credential) return undefined;
    try {
      const parsed = JSON.parse(fromUrlSafeBase64(service.credential)) as {
        username?: unknown;
        password?: unknown;
      };
      return typeof parsed.username === 'string' &&
        parsed.username &&
        typeof parsed.password === 'string' &&
        parsed.password
        ? { username: parsed.username, password: parsed.password }
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async easynewsMatches(
    parsedId: ParsedId,
    metadata: SearchMetadata
  ): Promise<EasynewsMatchCandidate[]> {
    const credentials = this.easynewsCredentials();
    if (!credentials || !metadata.primaryTitle) return [];
    const queries = this.buildQueries(parsedId, metadata, {
      addYear: true,
      addSeasonEpisode: true,
      titleLanguages: getTitleLanguagesForUrl(EASYNEWS_BASE, 'easynews'),
    }).slice(0, 6);
    if (!queries.length) return [];
    const api = new EasynewsApi(
      credentials.username,
      credentials.password,
      '3.0'
    );
    const settled = await Promise.allSettled(
      queries.map((query) => api.search({ query, paginate: false }))
    );
    const byHash = new Map<string, EasynewsMatchCandidate>();
    for (const result of settled) {
      if (result.status !== 'fulfilled') continue;
      for (const item of result.value.results) {
        if (!byHash.has(item.hash)) {
          byHash.set(item.hash, {
            item,
            downloadInfo: result.value.downloadInfo,
          });
        }
      }
    }
    return [...byHash.values()];
  }

  protected async _searchNzbs(parsedId: ParsedId): Promise<NZB[]> {
    const metadata = await this.getSearchMetadata();
    const { results, meta } = await this.performSearch(parsedId, metadata);
    const easynewsItems = await this.easynewsMatches(parsedId, metadata).catch(
      (error) => {
        this.logger.debug(
          `Easynews matching failed for ${this.name}: ${error instanceof Error ? error.message : String(error)}`
        );
        return [] as EasynewsMatchCandidate[];
      }
    );
    const seenNzbs = new Set<string>();

    const nzbs: NZB[] = [];
    for (const result of results) {
      const enclosure = this.getEnclosure(result);
      const nzbUrl = enclosure?.url;
      if (!nzbUrl) continue;
      if (seenNzbs.has(nzbUrl)) continue;
      seenNzbs.add(nzbUrl);

      const hash =
        result.prowlarrindexer && result.guid
          ? prowlarrNzbHash(nzbUrl, result.prowlarrindexer.name, result.guid)
          : hashNzbUrl(nzbUrl);

      let date = result.pubDate?.toString();
      if (typeof result.newznab?.usenetdate === 'string') {
        date = result.newznab.usenetdate;
      }
      const age = date ? ageInHoursSince(date) : undefined;
      const parsedMediaInfo = parseNabParsedFileInfo({
        audioLanguages: result.newznab?.language,
        subtitleLanguages: result.newznab?.subs,
      });
      const matchedEasynews = findBestEasynewsItem(
        result.title,
        easynewsItems
      );
      const easynewsUrl = matchedEasynews
        ? (() => {
            const credentials = this.easynewsCredentials();
            if (!credentials) return undefined;
            const api = new EasynewsApi(
              credentials.username,
              credentials.password,
              '3.0'
            );
            return api.generateEasynewsDlUrl(
              matchedEasynews.item,
              matchedEasynews.downloadInfo
            );
          })()
        : undefined;
      const nzb: NZB = {
        confirmed: meta.searchType === 'id',
        hash,
        nzb: nzbUrl,
        ...(easynewsUrl ? { easynewsUrl } : {}),
        age: age,
        title: result.title,
        indexer:
          result.newznab?.sourceIndexerName?.toString() ??
          result.newznab?.hydraIndexerName?.toString() ??
          result.prowlarrindexer?.name ??
          meta.capabilities.server.title,
        size:
          result.size ??
          (result.newznab?.size ? Number(result.newznab.size) : undefined) ??
          enclosure?.length ??
          0,
        type: 'usenet',
        parsedMediaInfo,
        // As Prowlarr does: https://github.com/Prowlarr/Prowlarr/blob/3c6e1d97ac485a70cc9d4063dd5d17af7a77584d/src/NzbDrone.Core/Indexers/Definitions/Newznab/NewznabRssParser.cs#L123-L126
        infoUrl: result.comments?.replace(/#comments$/, ''),
      };

      const keySize =
        typeof enclosure?.length === 'number' && enclosure.length > 0
          ? enclosure.length
          : result.newznab?.size
            ? Number(result.newznab.size)
            : 0;
      const releaseKey = usenetKey(
        keySize,
        typeof result.newznab?.poster === 'string'
          ? result.newznab.poster
          : null,
        toUnixSeconds(date)
      );
      if (releaseKey) {
        nzb.releaseKey = releaseKey;
      }

      nzbs.push(nzb);
    }

    if (this.userData.proxyAuth) {
      await proxyNzbs(nzbs, this.userData.proxyAuth);
    }
    return nzbs;
  }

  protected async _searchTorrents(_parsedId: ParsedId): Promise<Torrent[]> {
    return [];
  }

  private getEnclosure(result: any) {
    return result.enclosure?.find((e: any) =>
      e.type?.toLowerCase().includes('nzb')
    );
  }
}
