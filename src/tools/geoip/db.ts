/**
 * The MMDB database behind ip_lookup: the file the user provides (OMC_GEOIP_DB), or the DB-IP City Lite release that is
 * downloaded to the OMC config directory and refreshed after 30 days. The structure and messages follow the MIT-licensed
 * geolocation extension of openclaw (extensions/geolocation/src/database-store.ts). The reader comes from the maxmind
 * package, which is loaded on first use.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { CityResponse, Reader } from 'maxmind';
import { validateUrlForSSRF } from '../../utils/ssrf-guard.js';
import { REFRESH_INTERVAL_MS, type GeoipConfig } from './config.js';

export type MaxmindModule = typeof import('maxmind');
export type FetchLike = (url: string, init: { signal: AbortSignal; redirect?: 'manual' }) => Promise<Response>;

export interface GeoipStoreOptions {
  readonly storeDir: () => string;
  readonly fetchImpl: FetchLike;
  readonly now: () => number;
  readonly loadMaxmind: () => Promise<MaxmindModule>;
}

const DOWNLOAD_TIMEOUT_MS = 300_000;
/** A failed refresh of a stale copy is not retried for this long, so lookups do not wait on a broken network. */
const REFRESH_RETRY_MS = 60 * 60 * 1000;
const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
const DOWNLOAD_TOO_LARGE = 'the download is larger than the allowed size';
/** The redirects fetch follows on its own by default; the download follows them by hand, with the same limit. */
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
/** The reader is dropped this long after the last lookup; the next lookup reopens the file. */
const READER_IDLE_MS = 60_000;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The release URLs to try, in order: the current UTC month, then the previous one. One URL when the template has no date. */
export function releaseUrls(template: string, nowMs: number): string[] {
  const current = new Date(nowMs);
  const previous = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - 1, 1));
  const fill = (date: Date): string =>
    template
      .replaceAll('{yyyy}', String(date.getUTCFullYear()))
      .replaceAll('{mm}', String(date.getUTCMonth() + 1).padStart(2, '0'));
  return [...new Set([fill(current), fill(previous)])];
}

/** One cache file per release template, so a changed OMC_GEOIP_DB_URL never reuses another source's copy. */
function cacheFileName(template: string): string {
  return `ip-city-${createHash('sha256').update(template).digest('hex').slice(0, 12)}.mmdb`;
}

/** Reads a download body, and stops with an error as soon as it is larger than the cap, so the rest is never buffered. */
async function readBodyCapped(response: Response): Promise<Buffer> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_DATABASE_BYTES) {
    await response.body?.cancel();
    throw new Error(DOWNLOAD_TOO_LARGE);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_DATABASE_BYTES) {
      await reader.cancel();
      throw new Error(DOWNLOAD_TOO_LARGE);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

function isGzip(bytes: Buffer): boolean {
  return bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function modifiedTime(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).mtimeMs;
  } catch {
    return undefined;
  }
}

export class GeoipDatabaseStore {
  private readonly options: GeoipStoreOptions;
  private reader: Reader<CityResponse> | null = null;
  private readerSource: string | null = null;
  private ensuring: Promise<string> | null = null;
  private refreshFailedAt: number | null = null;
  private refreshing: Promise<void> | null = null;
  private releaseTimer: NodeJS.Timeout | null = null;

  constructor(options: GeoipStoreOptions) {
    this.options = options;
  }

  /** Runs `use` with the reader of the configured database. Throws when no database can be used. */
  async withReader<T>(config: GeoipConfig, use: (reader: Reader<CityResponse>) => T): Promise<T> {
    const source = await this.ensureSource(config);
    let reader = this.reader;
    if (reader === null || this.readerSource !== source) {
      reader = await this.parse(await readFile(source));
      this.setReader(source, reader);
    }
    this.scheduleRelease();
    return use(reader);
  }

  private ensureSource(config: GeoipConfig): Promise<string> {
    if (config.dbPath !== undefined) return this.checkUserFile(config.dbPath);
    this.ensuring ??= this.ensureStoreFile(config).finally(() => {
      this.ensuring = null;
    });
    return this.ensuring;
  }

  private async checkUserFile(path: string): Promise<string> {
    try {
      await stat(path);
    } catch {
      throw new Error('OMC_GEOIP_DB does not point to a readable file.');
    }
    return path;
  }

  /** The downloaded copy: downloaded when missing, refreshed when stale. A failed refresh keeps the copy. */
  private async ensureStoreFile(config: GeoipConfig): Promise<string> {
    const file = join(this.options.storeDir(), cacheFileName(config.databaseUrl));
    const modifiedAt = await modifiedTime(file);
    const now = this.options.now();
    if (modifiedAt === undefined) {
      if (!config.download) {
        throw new Error(
          'no database: set OMC_GEOIP_DB to an MMDB file, or leave OMC_GEOIP_DOWNLOAD unset to download one on first use.',
        );
      }
      try {
        await this.download(config, file);
      } catch (error) {
        throw new Error(`the database download failed: ${errorMessage(error)}`);
      }
      return file;
    }
    const stale = now - modifiedAt >= REFRESH_INTERVAL_MS;
    const retryDue = this.refreshFailedAt === null || now - this.refreshFailedAt >= REFRESH_RETRY_MS;
    if (stale && config.download && retryDue) {
      this.refreshInBackground(config, file, now);
    }
    return file;
  }

  /**
   * Refreshes a stale copy while lookups answer from it, so a slow network does not hold the first lookup.
   * One refresh runs at a time. A success drops the reader so the next lookup reads the new file; a failure keeps the copy.
   */
  private refreshInBackground(config: GeoipConfig, file: string, startedAt: number): void {
    this.refreshing ??= this.download(config, file)
      .then(
        () => {
          this.refreshFailedAt = null;
          this.reader = null;
          this.readerSource = null;
        },
        () => {
          this.refreshFailedAt = startedAt;
        },
      )
      .finally(() => {
        this.refreshing = null;
      });
  }

  /** Fetches the first release that is published, validates it, and replaces the file only after validation. */
  private async download(config: GeoipConfig, file: string): Promise<void> {
    // The optional package is needed to read the file: a missing package fails here, before any request or write.
    await this.loadMaxmind();
    let body: Buffer | undefined;
    // One timeout covers the whole download: every redirect hop, the next release month and the body read.
    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    for (const url of releaseUrls(config.databaseUrl, this.options.now())) {
      const response = await this.fetchRelease(url, signal);
      if (response.status === 404) {
        await response.body?.cancel();
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status} from the download URL`);
      }
      body = await readBodyCapped(response);
      break;
    }
    if (body === undefined) throw new Error('no release is published for the current or the previous month');
    const bytes = isGzip(body) ? gunzipSync(body, { maxOutputLength: MAX_DATABASE_BYTES }) : body;
    const reader = await this.parse(bytes);
    await mkdir(dirname(file), { recursive: true });
    const staged = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(staged, bytes);
      await rename(staged, file);
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
    this.setReader(file, reader);
  }

  /** Requests one release URL. Redirects are followed here, so every Location passes the SSRF guard before it is requested. */
  private async fetchRelease(url: string, signal: AbortSignal): Promise<Response> {
    let target = url;
    for (let hop = 0; ; hop++) {
      const check = validateUrlForSSRF(target);
      if (!check.allowed) throw new Error(`the download URL is refused (${check.reason ?? 'not allowed'})`);
      const response = await this.options.fetchImpl(target, { redirect: 'manual', signal });
      const location = response.headers.get('location');
      if (!REDIRECT_STATUSES.includes(response.status) || location === null) return response;
      await response.body?.cancel();
      if (hop === MAX_REDIRECTS) throw new Error('the download URL redirects too many times');
      const next = new URL(location, target).href;
      if (new URL(target).protocol === 'https:' && new URL(next).protocol === 'http:') {
        throw new Error('the download URL is refused (a redirect from https to http)');
      }
      target = next;
    }
  }

  private scheduleRelease(): void {
    if (this.releaseTimer !== null) clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => {
      this.reader = null;
      this.readerSource = null;
      this.releaseTimer = null;
    }, READER_IDLE_MS);
    this.releaseTimer.unref();
  }

  private setReader(source: string, reader: Reader<CityResponse>): void {
    this.reader = reader;
    this.readerSource = source;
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
