import { Addon, Option, UserData } from '../db/index.js';
import { appConfig, constants, ServiceId } from '../utils/index.js';
import { BuiltinAddonPreset } from './builtin.js';

export class ArabP2PPreset extends BuiltinAddonPreset {
  static override get METADATA() {
    const supportedResources = [constants.STREAM_RESOURCE];
    const options: Option[] = [
      {
        id: 'name',
        name: 'Name',
        description: 'What to call this addon',
        type: 'string',
        required: true,
        default: 'ArabP2P',
      },
      {
        id: 'timeout',
        name: 'Timeout (ms)',
        description: 'The timeout for this addon',
        type: 'number',
        required: true,
        default:
          appConfig.builtins.arabp2p.defaultTimeout ??
          appConfig.presets.defaultTimeout,
        constraints: {
          min: appConfig.userLimits.timeouts.minTimeout,
          max: appConfig.userLimits.timeouts.maxTimeout,
          forceInUi: false,
        },
      },
      {
        id: 'username',
        name: 'ArabP2P username',
        description:
          'Your ArabP2P account username. ArabP2P is a private tracker and requires an account to search and download torrents.',
        type: 'string',
        required: true,
      },
      {
        id: 'password',
        name: 'ArabP2P password',
        description: 'Your ArabP2P account password.',
        type: 'password',
        required: true,
      },
      {
        id: 'services',
        name: 'Services',
        description:
          'Optionally override the services that are used. If not specified, then the services that are enabled and supported will be used.',
        type: 'multi-select',
        required: false,
        showInSimpleMode: false,
        options: this.torrentServices.map((service) => ({
          value: service,
          label: constants.SERVICE_DETAILS[service].name,
        })),
        default: undefined,
        emptyIsUndefined: true,
      },
      {
        id: 'mediaTypes',
        name: 'Media Types',
        description:
          'Limits this addon to the selected media types for streams. For example, selecting "Movie" means this addon will only be used for movie streams (if the addon supports them). Leave empty to allow all.',
        type: 'multi-select',
        required: false,
        showInSimpleMode: false,
        options: [
          { label: 'Movie', value: 'movie' },
          { label: 'Series', value: 'series' },
          { label: 'Anime', value: 'anime' },
        ],
        default: [],
      },
      this.torrentLookupOption,
      {
        id: 'useMultipleInstances',
        name: 'Use Multiple Instances',
        description:
          'ArabP2P supports multiple services in one instance of the addon - which is used by default. If this is enabled, then the addon will be created for each service.',
        type: 'boolean',
        default: false,
        showInSimpleMode: false,
      },
    ];

    return {
      ID: 'arabp2p',
      NAME: 'ArabP2P',
      LOGO: '',
      URL: [`${appConfig.bootstrap.internalUrl}/builtins/arabp2p`],
      TIMEOUT:
        appConfig.builtins.arabp2p.defaultTimeout ??
        appConfig.presets.defaultTimeout,
      USER_AGENT: appConfig.http.defaultUserAgent,
      SUPPORTED_SERVICES: this.torrentServices,
      DESCRIPTION:
        'An Arabic private tracker addon for movies, series and anime. Searches Arabic, Franco and elCinema titles, resolves Arabic episode names (الحلقة) and adds the fetched private torrent files to your debrid services.',
      OPTIONS: options,
      SUPPORTED_STREAM_TYPES: [constants.DEBRID_STREAM_TYPE],
      SUPPORTED_RESOURCES: supportedResources,
      BUILTIN: true,
    };
  }

  static async generateAddons(
    userData: UserData,
    options: Record<string, any>
  ): Promise<Addon[]> {
    if (!options.username || !options.password) {
      throw new Error(
        `${this.METADATA.NAME} requires your ArabP2P username and password.`
      );
    }
    const usableServices = this.getUsableServices(
      userData,
      options.services,
      options.name
    );
    if (!usableServices || usableServices.length === 0) {
      throw new Error(
        `${this.METADATA.NAME} requires at least one usable service, but none were found. Please enable at least one of the following services: ${this.METADATA.SUPPORTED_SERVICES.join(
          ', '
        )}`
      );
    }
    return options.useMultipleInstances
      ? usableServices.map((service) =>
          this.generateAddon(userData, options, [service.id])
        )
      : [
          this.generateAddon(
            userData,
            options,
            usableServices.map((service) => service.id)
          ),
        ];
  }

  private static generateAddon(
    userData: UserData,
    options: Record<string, any>,
    services: ServiceId[]
  ): Addon {
    return {
      name: options.name || this.METADATA.NAME,
      manifestUrl: this.generateManifestUrl(userData, services, options),
      identifier:
        services.length > 1
          ? 'multi'
          : constants.SERVICE_DETAILS[services[0]].shortName,
      displayIdentifier: services
        .map((id) => constants.SERVICE_DETAILS[id].shortName)
        .join(' | '),
      enabled: true,
      library: options.libraryAddon ?? false,
      resources: options.resources || undefined,
      mediaTypes: options.mediaTypes || [],
      timeout: options.timeout || this.METADATA.TIMEOUT,
      preset: {
        id: '',
        type: this.METADATA.ID,
        options,
      },
      formatPassthrough:
        options.formatPassthrough ?? options.streamPassthrough ?? false,
      resultPassthrough: options.resultPassthrough ?? false,
      headers: {
        'User-Agent': this.METADATA.USER_AGENT,
      },
    };
  }

  protected static generateManifestUrl(
    userData: UserData,
    services: ServiceId[],
    options: Record<string, any>
  ): string {
    return `${this.DEFAULT_URL}/${this.base64EncodeJSON(
      {
        ...this.getBaseConfig(userData, services),
        username: options.username,
        password: options.password,
        torrentLookup: options.torrentLookup,
      },
      'urlSafe'
    )}/manifest.json`;
  }
}
