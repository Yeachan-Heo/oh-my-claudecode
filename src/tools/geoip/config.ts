/**
 * Settings of the ip_lookup tool, read from the environment on every call. The defaults follow the MIT-licensed
 * geolocation extension of openclaw (extensions/geolocation/src/config.ts). The DB-IP City Lite data is licensed under
 * CC BY 4.0, so every answer carries its attribution.
 */

/** The environment the tool reads: passed in, so tests do not change process.env. */
export type GeoipEnv = Record<string, string | undefined>;

export const DEFAULT_DATABASE_URL = 'https://download.db-ip.com/free/dbip-city-lite-{yyyy}-{mm}.mmdb.gz';
export const DEFAULT_ATTRIBUTION_TEXT = 'IP Geolocation by DB-IP';
export const DEFAULT_ATTRIBUTION_URL = 'https://db-ip.com';
/** A downloaded database older than this is refreshed on the next lookup. */
export const REFRESH_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

export interface GeoipConfig {
  /** OMC_GEOIP_DB: a database file the user provides. It is read as it is: never downloaded, never refreshed. */
  readonly dbPath: string | undefined;
  /** OMC_GEOIP_DOWNLOAD=0 turns the download of the database off. */
  readonly download: boolean;
  /** OMC_GEOIP_DB_URL: release URL template; {yyyy} and {mm} are the UTC year and month. */
  readonly databaseUrl: string;
  readonly attribution: { readonly text: string; readonly url: string };
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function readGeoipConfig(env: GeoipEnv = process.env): GeoipConfig {
  return {
    dbPath: optional(env.OMC_GEOIP_DB),
    download: env.OMC_GEOIP_DOWNLOAD?.trim() !== '0',
    databaseUrl: optional(env.OMC_GEOIP_DB_URL) ?? DEFAULT_DATABASE_URL,
    attribution: {
      text: optional(env.OMC_GEOIP_ATTRIBUTION_TEXT) ?? DEFAULT_ATTRIBUTION_TEXT,
      url: optional(env.OMC_GEOIP_ATTRIBUTION_URL) ?? DEFAULT_ATTRIBUTION_URL,
    },
  };
}
