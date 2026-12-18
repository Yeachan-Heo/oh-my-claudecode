/**
 * Settings of the ip_lookup tool, read from the environment on every call. The attribution defaults follow the
 * MIT-licensed geolocation extension of openclaw (extensions/geolocation/src/config.ts). The DB-IP City Lite data is
 * licensed under CC BY 4.0, so every answer carries its attribution.
 */

/** The environment the tool reads: passed in, so tests do not change process.env. */
export type GeoipEnv = Record<string, string | undefined>;

export const DEFAULT_ATTRIBUTION_TEXT = 'IP Geolocation by DB-IP';
export const DEFAULT_ATTRIBUTION_URL = 'https://db-ip.com';

export interface GeoipConfig {
  /** OMC_GEOIP_DB: a database file the user provides. It is read as it is: never downloaded, never refreshed. */
  readonly dbPath: string | undefined;
  readonly attribution: { readonly text: string; readonly url: string };
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function readGeoipConfig(env: GeoipEnv): GeoipConfig {
  return {
    dbPath: optional(env.OMC_GEOIP_DB),
    attribution: {
      text: optional(env.OMC_GEOIP_ATTRIBUTION_TEXT) ?? DEFAULT_ATTRIBUTION_TEXT,
      url: optional(env.OMC_GEOIP_ATTRIBUTION_URL) ?? DEFAULT_ATTRIBUTION_URL,
    },
  };
}
