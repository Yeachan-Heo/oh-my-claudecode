/**
 * The MMDB database behind ip_lookup: opening the file the user provides, and the reader built from it. The structure
 * and messages follow the MIT-licensed geolocation extension of openclaw (extensions/geolocation/src/database-store.ts).
 * The reader comes from the maxmind package, which is loaded on first use.
 */
import { readFile, stat } from 'node:fs/promises';
import type { CityResponse, Reader } from 'maxmind';
import type { GeoipConfig } from './config.js';

export type MaxmindModule = typeof import('maxmind');
export type FetchLike = (url: string, init: { signal: AbortSignal }) => Promise<Response>;

export interface GeoipStoreOptions {
  readonly storeDir: () => string;
  readonly fetchImpl: FetchLike;
  readonly now: () => number;
  readonly loadMaxmind: () => Promise<MaxmindModule>;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class GeoipDatabaseStore {
  private readonly options: GeoipStoreOptions;
  private reader: Reader<CityResponse> | null = null;
  private readerSource: string | null = null;

  constructor(options: GeoipStoreOptions) {
    this.options = options;
  }

  /** Runs `use` with the reader of the configured database. Throws when no database can be used. */
  async withReader<T>(config: GeoipConfig, use: (reader: Reader<CityResponse>) => T): Promise<T> {
    const source = await this.ensureSource(config);
    let reader = this.reader;
    if (reader === null || this.readerSource !== source) {
      reader = await this.parse(await readFile(source));
      this.reader = reader;
      this.readerSource = source;
    }
    return use(reader);
  }

  private async ensureSource(config: GeoipConfig): Promise<string> {
    if (config.dbPath === undefined) {
      throw new Error('no database: set OMC_GEOIP_DB to an MMDB file.');
    }
    try {
      await stat(config.dbPath);
    } catch {
      throw new Error('OMC_GEOIP_DB does not point to a readable file.');
    }
    return config.dbPath;
  }

  private async parse(bytes: Buffer): Promise<Reader<CityResponse>> {
    const maxmind = await this.loadMaxmind();
    try {
      return new maxmind.Reader<CityResponse>(bytes);
    } catch (error) {
      throw new Error(`the database is not an MMDB file (${errorMessage(error)}).`);
    }
  }

  private async loadMaxmind(): Promise<MaxmindModule> {
    try {
      return await this.options.loadMaxmind();
    } catch {
      throw new Error('the optional package maxmind is not installed, so ip_lookup cannot read a database.');
    }
  }
}
