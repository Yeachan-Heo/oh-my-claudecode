/**
 * ip_lookup: city, region and country of IP addresses from a local DB-IP City Lite database. The group geoip is off by
 * default (OMC_ENABLE_TOOLS=geoip). The database handling is in ./geoip/db.ts; the tool and its address rules follow the
 * MIT-licensed geolocation extension of openclaw (extensions/geolocation).
 */
import { isIP } from 'node:net';
import { z } from 'zod';
import type { CityResponse, Reader } from 'maxmind';
import { getGlobalOmcConfigPath } from '../utils/paths.js';
import type { ToolDefinition } from './types.js';
import { isNonPublicAddress, unmappedAddress } from './geoip/address.js';
import { readGeoipConfig, type GeoipEnv } from './geoip/config.js';
import { errorMessage, GeoipDatabaseStore, type FetchLike, type MaxmindModule } from './geoip/db.js';

/** Most addresses one call looks up. */
const MAX_ADDRESSES = 200;

const ipLookupShape = {
  ips: z
    .array(z.string())
    .min(1)
    .max(MAX_ADDRESSES)
    .describe(`IPv4 or IPv6 addresses to look up, 1 to ${MAX_ADDRESSES}.`),
};

type AddressResult =
  | { ip: string; status: 'found'; city?: string; region?: string; country?: string; countryCode?: string }
  | { ip: string; status: 'not-found'; reason?: 'private' }
  | { ip: string; status: 'error'; error: string };

function lookupAddress(reader: Reader<CityResponse>, ip: string): AddressResult {
  if (isIP(ip) === 0) return { ip, status: 'error', error: 'not an IP address' };
  if (isNonPublicAddress(ip)) return { ip, status: 'not-found', reason: 'private' };
  // An IPv4-mapped address is looked up by its IPv4 address, the same address the privacy rule classifies it by.
  const record = reader.get(unmappedAddress(ip));
  if (record === null) return { ip, status: 'not-found' };
  return {
    ip,
    status: 'found',
    city: record.city?.names?.en,
    region: record.subdivisions?.[0]?.names?.en,
    country: record.country?.names?.en,
    countryCode: record.country?.iso_code,
  };
}

function failure(text: string): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return { content: [{ type: 'text', text }], isError: true };
}

export interface IpLookupToolOptions {
  /** Environment the settings are read from; defaults to process.env, read on every call. */
  readonly env?: GeoipEnv;
  /** Directory of the downloaded database; defaults to the geoip directory of the OMC config root. */
  readonly storeDir?: () => string;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  /** Loads the maxmind package; defaults to a dynamic import, so the package loads on first use. */
  readonly loadMaxmind?: () => Promise<MaxmindModule>;
}

export function createIpLookupTool(options: IpLookupToolOptions = {}): ToolDefinition<typeof ipLookupShape> {
  const store = new GeoipDatabaseStore({
    storeDir: options.storeDir ?? (() => getGlobalOmcConfigPath('geoip')),
    fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
    now: options.now ?? (() => Date.now()),
    loadMaxmind: options.loadMaxmind ?? (() => import('maxmind')),
  });
  return {
    name: 'ip_lookup',
    description:
      'Look up IP addresses (up to 200) in the local DB-IP City Lite database: city, region and country, with attribution. Private addresses return not-found.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: ipLookupShape,
    handler: async (args) => {
      const parsed = z.object(ipLookupShape).safeParse(args);
      if (!parsed.success) {
        return failure(`ip_lookup: ${parsed.error.issues[0]?.message ?? 'invalid arguments'}`);
      }
      const config = readGeoipConfig(options.env ?? process.env);
      try {
        const results = await store.withReader(config, (reader) =>
          parsed.data.ips.map((ip) => lookupAddress(reader, ip)),
        );
        return { content: [{ type: 'text', text: JSON.stringify({ attribution: config.attribution, results }) }] };
      } catch (error) {
        return failure(`ip_lookup unavailable: ${errorMessage(error)}`);
      }
    },
  };
}

/** The tool as the opt-in registry lists it: the default settings, read from process.env when a lookup runs. */
export const ipLookupTool = createIpLookupTool();
