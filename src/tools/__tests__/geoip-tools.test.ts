/**
 * ip_lookup (opt-in group geoip): answers from a local MMDB database, download and refresh of the database, and the
 * release of the reader after an idle minute. The fixture database is built here: one IPv4 network, 203.0.113.0/24.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import * as maxmind from 'maxmind';
import { buildAllTools } from '../../mcp/tool-registry.js';
import { createIpLookupTool, type IpLookupToolOptions } from '../geoip-tools.js';
import { isNonPublicAddress } from '../geoip/address.js';
import { readGeoipConfig } from '../geoip/config.js';
import type { FetchLike, MaxmindModule } from '../geoip/db.js';

// 2026-12-18 12:00 UTC: the current release month is 2026-12, the previous one is 2026-11.
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

type FixtureValue = string | number | FixtureValue[] | { readonly [key: string]: FixtureValue };

const FIXTURE_RECORD = {
  city: { names: { en: 'Fixture City' } },
  country: { iso_code: 'FX', names: { en: 'Fixturia' } },
  subdivisions: [{ names: { en: 'Fixture Region' } }],
};

const METADATA_MARKER = Buffer.from('ABCDEF4D61784D696E642E636F6D', 'hex');

/** Control byte, extended type byte and size bytes of one MMDB data field (MaxMind DB format, section "Data Section"). */
function controlBytes(type: number, size: number): Buffer {
  const extended = type > 7;
  let control = (extended ? 0 : type) << 5;
  const sizeBytes: number[] = [];
  if (size < 29) {
    control |= size;
  } else if (size < 285) {
    control |= 29;
    sizeBytes.push(size - 29);
  } else if (size < 65821) {
    control |= 30;
    sizeBytes.push((size - 285) >> 8, (size - 285) & 0xff);
  } else {
    control |= 31;
    sizeBytes.push((size - 65821) >> 16, ((size - 65821) >> 8) & 0xff, (size - 65821) & 0xff);
  }
  return Buffer.from(extended ? [control, type - 7, ...sizeBytes] : [control, ...sizeBytes]);
}

function encodeField(value: FixtureValue): Buffer {
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([controlBytes(2, bytes.length), bytes]);
  }
  if (typeof value === 'number') {
    const bytes: number[] = [];
    for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
    return Buffer.concat([controlBytes(6, bytes.length), Buffer.from(bytes)]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([controlBytes(11, value.length), ...value.map((item) => encodeField(item))]);
  }
  const entries = Object.entries(value);
  return Buffer.concat([
    controlBytes(7, entries.length),
    ...entries.flatMap(([key, child]) => [encodeField(key), encodeField(child)]),
  ]);
}

/** A 24-bit record MMDB with one data record for 203.0.113.0/24: a chain of 24 tree nodes, empty elsewhere. */
function buildFixtureDatabase(record: FixtureValue): Buffer {
  const depth = 24;
  const network = ((203 << 24) | (0 << 16) | (113 << 8)) >>> 0;
  const tree = Buffer.alloc(depth * 6);
  const dataPointer = depth + 16; // node count + 16 + offset in the data section (offset 0)
  for (let node = 0; node < depth; node++) {
    const bit = (network >>> (31 - node)) & 1;
    const next = node + 1 < depth ? node + 1 : dataPointer;
    tree.writeUIntBE(bit === 0 ? next : depth, node * 6, 3);
    tree.writeUIntBE(bit === 1 ? next : depth, node * 6 + 3, 3);
  }
  const metadata = encodeField({
    node_count: depth,
    record_size: 24,
    ip_version: 4,
    database_type: 'DBIP-City-Lite-Fixture',
    languages: ['en'],
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    build_epoch: 1_767_225_600,
    description: { en: 'Fixture for the ip_lookup tests' },
  });
  return Buffer.concat([tree, Buffer.alloc(16), encodeField(record), METADATA_MARKER, metadata]);
}

const GZIPPED_FIXTURE = gzipSync(buildFixtureDatabase(FIXTURE_RECORD));

type Entry = {
  ip: string;
  status: string;
  reason?: string;
  error?: string;
  city?: string;
  region?: string;
  country?: string;
  countryCode?: string;
};
type Payload = { attribution: { text: string; url: string }; results: Entry[] };

function payloadOf(result: { content: Array<{ type: 'text'; text: string }> }): Payload {
  return JSON.parse(result.content[0].text) as Payload;
}

function fetchStub(respond: (url: string) => Response): Mock<FetchLike> {
  return vi.fn<FetchLike>(async (url) => respond(url));
}

const UNEXPECTED_FETCH: FetchLike = () => Promise.reject(new Error('network access is not expected in this test'));

let root: string;
let storeDir: string;
let fixturePath: string;
let env: Record<string, string | undefined>;

function tool(options: IpLookupToolOptions = {}) {
  return createIpLookupTool({
    env,
    storeDir: () => storeDir,
    now: () => NOW,
    fetchImpl: UNEXPECTED_FETCH,
    ...options,
  });
}

function onlyCachedFile(): string {
  const names = readdirSync(storeDir);
  expect(names).toHaveLength(1);
  return join(storeDir, names[0]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-geoip-'));
  storeDir = join(root, 'geoip');
  fixturePath = join(root, 'fixture.mmdb');
  writeFileSync(fixturePath, buildFixtureDatabase(FIXTURE_RECORD));
  env = { OMC_GEOIP_DB: fixturePath };
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('ip_lookup registration', () => {
  it('is registered only when OMC_ENABLE_TOOLS names the geoip group, and OMC_DISABLE_TOOLS wins', () => {
    expect(buildAllTools({}).map((t) => t.name)).not.toContain('ip_lookup');
    const enabled = buildAllTools({ OMC_ENABLE_TOOLS: 'geoip' }).find((t) => t.name === 'ip_lookup');
    expect(enabled?.category).toBe('geoip');
    expect(buildAllTools({ OMC_ENABLE_TOOLS: 'geoip', OMC_DISABLE_TOOLS: 'geoip' }).map((t) => t.name)).not.toContain(
      'ip_lookup',
    );
  });
});

describe('ip_lookup with OMC_GEOIP_DB', () => {
  it('returns found and not-found per address, with the DB-IP attribution by default', async () => {
    const result = await tool().handler({ ips: ['203.0.113.7', '198.51.100.1'] });
    expect(result.isError).toBeFalsy();
    const payload = payloadOf(result);
    expect(payload.results[0]).toMatchObject({
      ip: '203.0.113.7',
      status: 'found',
      city: 'Fixture City',
      region: 'Fixture Region',
      country: 'Fixturia',
      countryCode: 'FX',
    });
    expect(payload.results[1]).toEqual({ ip: '198.51.100.1', status: 'not-found' });
    expect(payload.attribution).toEqual({ text: 'IP Geolocation by DB-IP', url: 'https://db-ip.com' });
  });

  it('takes the attribution text and link from OMC_GEOIP_ATTRIBUTION_TEXT and OMC_GEOIP_ATTRIBUTION_URL', async () => {
    env = {
      ...env,
      OMC_GEOIP_ATTRIBUTION_TEXT: 'Test source',
      OMC_GEOIP_ATTRIBUTION_URL: 'https://example.test/attribution',
    };
    const payload = payloadOf(await tool().handler({ ips: ['203.0.113.7'] }));
    expect(payload.attribution).toEqual({ text: 'Test source', url: 'https://example.test/attribution' });
  });

  it('rejects more than 200 addresses with a validation error and looks none up', async () => {
    const fetchImpl = fetchStub(() => new Response(''));
    const result = await tool({ fetchImpl }).handler({ ips: Array.from({ length: 201 }, () => '203.0.113.7') });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ip_lookup');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('gives private, loopback and link-local addresses not-found with reason private', async () => {
    const ips = ['10.0.0.1', '127.0.0.1', '::1', 'fd00::1', '169.254.1.1', '::ffff:10.1.2.3'];
    const payload = payloadOf(await tool().handler({ ips }));
    expect(payload.results.map((entry) => [entry.status, entry.reason])).toEqual(ips.map(() => ['not-found', 'private']));
  });

  it('reports an address that is not an IP as an error for that address and processes the rest', async () => {
    const result = await tool().handler({ ips: ['abc', '203.0.113.7'] });
    expect(result.isError).toBeFalsy();
    const payload = payloadOf(result);
    expect(payload.results[0]).toEqual({ ip: 'abc', status: 'error', error: 'not an IP address' });
    expect(payload.results[1]).toMatchObject({ ip: '203.0.113.7', status: 'found' });
  });

  it('says unavailable and names the variables when no database exists and downloads are off', async () => {
    env = { OMC_GEOIP_DOWNLOAD: '0' };
    const fetchImpl = fetchStub(() => new Response(''));
    const result = await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('unavailable');
    expect(result.content[0].text).toContain('OMC_GEOIP_DB');
    expect(result.content[0].text).toContain('OMC_GEOIP_DOWNLOAD');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('says unavailable when OMC_GEOIP_DB is not an MMDB file', async () => {
    const textPath = join(root, 'not-a-database.mmdb');
    writeFileSync(textPath, 'this is not a database');
    env = { OMC_GEOIP_DB: textPath };
    const result = await tool().handler({ ips: ['203.0.113.7'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('unavailable');
  });

  it('reports one sentence about the dependency when the maxmind package cannot be loaded', async () => {
    const loadMaxmind = () => Promise.reject(new Error("Cannot find package 'maxmind'"));
    const result = await tool({ loadMaxmind }).handler({ ips: ['203.0.113.7'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('maxmind');
  });
});

describe('ip_lookup address rules at the edges of each range', () => {
  it.each([
    '0.0.0.0',
    '0.255.255.255',
    '10.0.0.0',
    '10.255.255.255',
    '100.64.0.0',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.0.0',
    '169.254.255.255',
    '172.16.0.0',
    '172.31.255.255',
    '192.168.0.0',
    '192.168.255.255',
    '224.0.0.0',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::',
    'fdff::1',
    'fe80::',
    'febf::1',
    'ff00::1',
    '::ffff:10.1.2.3',
    '::ffff:10.1.2.3%eth0',
    '::ffff:a01:203',
    '0:0:0:0:0:ffff:10.0.0.1',
    '0:0:0:0:0:ffff:127.0.0.1',
  ])('treats %s as non-public', (ip) => {
    expect(isNonPublicAddress(ip)).toBe(true);
  });

  it.each([
    '1.0.0.0',
    '9.255.255.255',
    '11.0.0.0',
    '100.63.255.255',
    '100.128.0.0',
    '126.255.255.255',
    '128.0.0.0',
    '169.253.255.255',
    '169.255.0.0',
    '172.15.255.255',
    '172.32.0.0',
    '192.167.255.255',
    '192.169.0.0',
    '223.255.255.255',
    '::2',
    'fbff::1',
    'fe00::1',
    'fec0::1',
    'feff::1',
    '2001:db8::1',
    '::ffff:9.255.255.255',
    '::ffff:1.2.3.4%eth0',
    '0:0:0:0:0:ffff:8.8.8.8',
    '::1.2.3.4',
  ])('treats %s as public, so it reaches the database', (ip) => {
    expect(isNonPublicAddress(ip)).toBe(false);
  });

  it('answers public neighbours of the private ranges without reason private', async () => {
    const ips = ['100.128.0.1', '172.32.0.1', '223.255.255.1'];
    const payload = payloadOf(await tool().handler({ ips }));
    expect(payload.results).toEqual(ips.map((ip) => ({ ip, status: 'not-found' })));
  });
});

describe('ip_lookup download, cache and refresh', () => {
  beforeEach(() => {
    env = {};
  });

  it('downloads the gzip database once and answers the next lookup of the same tool without a second download', async () => {
    const fetchImpl = fetchStub(() => new Response(GZIPPED_FIXTURE));
    const lookup = tool({ fetchImpl });
    const first = payloadOf(await lookup.handler({ ips: ['203.0.113.7'] }));
    const second = payloadOf(await lookup.handler({ ips: ['203.0.113.7'] }));
    expect(first.results[0]).toMatchObject({ status: 'found', city: 'Fixture City' });
    expect(second.results[0]).toMatchObject({ status: 'found' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][0]).toContain('dbip-city-lite-2026-12.mmdb.gz');
    onlyCachedFile();
  });

  it('uses the previous month when the current month is not published yet', async () => {
    const fetchImpl = fetchStub((url) =>
      url.includes('2026-12') ? new Response('', { status: 404 }) : new Response(GZIPPED_FIXTURE),
    );
    const payload = payloadOf(await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found' });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([
      expect.stringContaining('2026-12'),
      expect.stringContaining('2026-11'),
    ]);
  });

  it('keeps serving the cached copy when the refresh of a copy older than 30 days fails', async () => {
    await tool({ fetchImpl: fetchStub(() => new Response(GZIPPED_FIXTURE)) }).handler({ ips: ['203.0.113.7'] });
    const cached = onlyCachedFile();
    const old = (NOW - 31 * DAY_MS) / 1000;
    utimesSync(cached, old, old);
    let cancelled = false;
    const failingBody = new ReadableStream<Uint8Array>({
      pull() {},
      cancel() {
        cancelled = true;
      },
    });
    const failing = fetchStub(() => new Response(failingBody, { status: 500 }));
    const payload = payloadOf(await tool({ fetchImpl: failing }).handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found' });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });

  it('keeps the cached database when the refreshed download is not an MMDB file', async () => {
    await tool({ fetchImpl: fetchStub(() => new Response(GZIPPED_FIXTURE)) }).handler({ ips: ['203.0.113.7'] });
    const cached = onlyCachedFile();
    const old = (NOW - 31 * DAY_MS) / 1000;
    utimesSync(cached, old, old);
    const before = readFileSync(cached);
    const garbage = gzipSync(Buffer.from('not a database'));
    // The lookup parses the cached copy (one load); the refresh loads the package before its download (two) and parses the
    // download (three). Once the third load has run, the refresh has settled.
    const loadMaxmind = vi.fn(() => Promise.resolve(maxmind));
    const fetchImpl = fetchStub(() => new Response(garbage));
    const lookup = tool({ fetchImpl, loadMaxmind });
    const payload = payloadOf(await lookup.handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found' });
    await vi.waitFor(() => expect(loadMaxmind).toHaveBeenCalledTimes(3));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(readFileSync(cached).equals(before)).toBe(true);
    onlyCachedFile();
    // A failed refresh is not retried within the hour.
    await lookup.handler({ ips: ['203.0.113.7'] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('replaces a stale copy with a successful refresh and answers from the new file', async () => {
    await tool({ fetchImpl: fetchStub(() => new Response(GZIPPED_FIXTURE)) }).handler({ ips: ['203.0.113.7'] });
    const cached = onlyCachedFile();
    const old = (NOW - 31 * DAY_MS) / 1000;
    utimesSync(cached, old, old);
    // The download waits until the first lookup has answered from the old copy.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshed = buildFixtureDatabase({ ...FIXTURE_RECORD, city: { names: { en: 'Second City' } } });
    const fetchImpl = vi.fn<FetchLike>(async () => {
      await gate;
      return new Response(gzipSync(refreshed));
    });
    const lookup = tool({ fetchImpl });
    const first = payloadOf(await lookup.handler({ ips: ['203.0.113.7'] }));
    expect(first.results[0]).toMatchObject({ status: 'found', city: 'Fixture City' });
    release();
    await vi.waitFor(() => expect(readFileSync(cached).equals(refreshed)).toBe(true));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = payloadOf(await lookup.handler({ ips: ['203.0.113.7'] }));
    expect(second.results[0]).toMatchObject({ status: 'found', city: 'Second City' });
    expect(statSync(cached).mtimeMs).toBeGreaterThan(old * 1000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    onlyCachedFile();
  });

  it('accepts a plain MMDB download that is not gzipped', async () => {
    const plain = buildFixtureDatabase(FIXTURE_RECORD);
    const payload = payloadOf(await tool({ fetchImpl: fetchStub(() => new Response(plain)) }).handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found', city: 'Fixture City' });
    expect(readFileSync(onlyCachedFile()).equals(plain)).toBe(true);
  });

  it('refuses a download that declares a size over the cap, before it reads the body', async () => {
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          controller.enqueue(new Uint8Array(1));
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      // Pull only when read, so the count stays at zero unless the code reads the body.
      { highWaterMark: 0 },
    );
    const declared = new Response(body, { headers: { 'content-length': String(600 * 1024 * 1024) } });
    const result = await tool({ fetchImpl: fetchStub(() => declared) }).handler({ ips: ['203.0.113.7'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('larger');
    expect(pulls).toBe(0);
    expect(cancelled).toBe(true);
    expect(() => readdirSync(storeDir)).toThrow();
  });

  it('refuses a body that grows past the cap, and stops reading it there', async () => {
    // One shared 1 MiB chunk, pulled on demand: 520 MiB in all, more than the 512 MiB cap.
    const chunk = new Uint8Array(1024 * 1024);
    const chunkCount = 520;
    let pulls = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls > chunkCount) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await tool({ fetchImpl: fetchStub(() => new Response(body)) }).handler({ ips: ['203.0.113.7'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('larger');
    expect(cancelled).toBe(true);
    // 512 chunks fit under the cap, the 513th crosses it, and one pull runs ahead of the reads.
    expect(pulls).toBeLessThanOrEqual(512 + 2);
    expect(() => readdirSync(storeDir)).toThrow();
  });

  // The https cases reach the SSRF guard on the redirect hop; the http cases stop at the https-to-http rule first.
  it.each<[number, string, string]>([
    [301, 'https://169.254.169.254/latest/meta-data/', 'blocked internal/private address'],
    [302, 'https://127.0.0.1/probe', 'blocked internal/private address'],
    [303, 'https://10.0.0.5/probe', 'blocked internal/private address'],
    [307, 'https://[::1]/probe', 'blocked internal/private address'],
    [308, 'https://localhost/probe', 'blocked internal/private address'],
    [301, 'http://169.254.169.254/latest/meta-data/', 'a redirect from https to http'],
    [302, 'http://127.0.0.1/probe', 'a redirect from https to http'],
    [303, 'http://10.0.0.5/probe', 'a redirect from https to http'],
    [307, 'http://[::1]/probe', 'a redirect from https to http'],
    [308, 'http://localhost/probe', 'a redirect from https to http'],
  ])('refuses a %i redirect to %s and never requests that address', async (status, location, reason) => {
    const requested: string[] = [];
    // Like the runtime fetch, a request that leaves redirect at its default follows the Location by itself.
    const fetchImpl = vi.fn<FetchLike>(async (url, init) => {
      requested.push(url);
      if (init.redirect === 'manual') return new Response(null, { status, headers: { location } });
      requested.push(location);
      return new Response(GZIPPED_FIXTURE);
    });
    const result = await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] });
    // A refusal is an error, so the previous month is not tried after it.
    expect(requested).toEqual([expect.stringContaining('2026-12')]);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('refused');
    expect(result.content[0].text).toContain(reason);
    expect(() => readdirSync(storeDir)).toThrow();
  });

  it('follows a relative redirect against the release host', async () => {
    env = { OMC_GEOIP_DB_URL: 'https://mirror.test/dbip-{yyyy}-{mm}.mmdb.gz' };
    const fetchImpl = fetchStub((url) =>
      url.includes('/copies/')
        ? new Response(GZIPPED_FIXTURE)
        : new Response(null, { status: 307, headers: { location: '/copies/dbip-2026-12.mmdb.gz' } }),
    );
    const payload = payloadOf(await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found' });
    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([
      'https://mirror.test/dbip-2026-12.mmdb.gz',
      'https://mirror.test/copies/dbip-2026-12.mmdb.gz',
    ]);
  });

  it('refuses a redirect from https to http, and never requests the http URL', async () => {
    env = { OMC_GEOIP_DB_URL: 'https://mirror.test/dbip-{yyyy}-{mm}.mmdb.gz' };
    const fetchImpl = fetchStub(
      () => new Response(null, { status: 302, headers: { location: 'http://mirror.test/copies/dbip-2026-12.mmdb.gz' } }),
    );
    const result = await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('refused');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('stops with an error after 20 redirects', async () => {
    let hop = 0;
    const fetchImpl = fetchStub(
      () => new Response(null, { status: 302, headers: { location: `https://download.db-ip.com/hop-${++hop}` } }),
    );
    const result = await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] });
    // The first request and 20 followed redirects: 21 requests in all.
    expect(fetchImpl).toHaveBeenCalledTimes(21);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('redirects too many times');
  });

  it('treats a redirect status without a Location as the answer, and fails on it', async () => {
    const result = await tool({ fetchImpl: fetchStub(() => new Response(null, { status: 302 })) }).handler({
      ips: ['203.0.113.7'],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('HTTP 302');
  });

  it('shares one timeout signal across the redirect hops and the next release month', async () => {
    const fetchImpl = vi.fn<FetchLike>(async (url) => {
      if (url.includes('/copies/')) return new Response('', { status: 404 });
      if (url.includes('2026-12')) {
        return new Response(null, { status: 302, headers: { location: 'https://download.db-ip.com/copies/dbip-2026-12.mmdb.gz' } });
      }
      return new Response(GZIPPED_FIXTURE);
    });
    const payload = payloadOf(await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found' });
    const signals = fetchImpl.mock.calls.map((call) => call[1].signal);
    expect(signals).toHaveLength(3);
    expect(new Set(signals).size).toBe(1);
  });

  it('says the download failed, with the HTTP status, when the first download answers 500', async () => {
    const result = await tool({ fetchImpl: fetchStub(() => new Response('', { status: 500 })) }).handler({
      ips: ['203.0.113.7'],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('unavailable');
    expect(result.content[0].text).toContain('HTTP 500');
  });

  it('answers a new tool instance from the copy on disk without a download', async () => {
    await tool({ fetchImpl: fetchStub(() => new Response(GZIPPED_FIXTURE)) }).handler({ ips: ['203.0.113.7'] });
    const cached = onlyCachedFile();
    // Set the age explicitly: a copy 30 days old or more would be refreshed, and that is what this test must catch.
    utimesSync(cached, (NOW - DAY_MS) / 1000, (NOW - DAY_MS) / 1000);
    const fetchImpl = fetchStub(() => new Response(GZIPPED_FIXTURE));
    const payload = payloadOf(await tool({ fetchImpl, now: () => NOW + 3 * DAY_MS }).handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found' });
    expect(fetchImpl).toHaveBeenCalledTimes(0);
    onlyCachedFile();
  });

  it('never refreshes a database given by OMC_GEOIP_DB, even when its file is old', async () => {
    env = { OMC_GEOIP_DB: fixturePath };
    const old = (NOW - 400 * DAY_MS) / 1000;
    utimesSync(fixturePath, old, old);
    const fetchImpl = fetchStub(() => new Response(GZIPPED_FIXTURE));
    const payload = payloadOf(await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('answers from a stale copy at once while the refresh is still running', async () => {
    await tool({ fetchImpl: fetchStub(() => new Response(GZIPPED_FIXTURE)) }).handler({ ips: ['203.0.113.7'] });
    const cached = onlyCachedFile();
    const old = (NOW - 31 * DAY_MS) / 1000;
    utimesSync(cached, old, old);
    const hanging = vi.fn<FetchLike>(() => new Promise<Response>(() => {}));
    const payload = payloadOf(await tool({ fetchImpl: hanging }).handler({ ips: ['203.0.113.7'] }));
    expect(payload.results[0]).toMatchObject({ status: 'found' });
    expect(hanging).toHaveBeenCalledTimes(1);
  });

  it('refuses a download URL on a loopback address before any request is made', async () => {
    env = { OMC_GEOIP_DB_URL: 'http://127.0.0.1/dbip-{yyyy}-{mm}.mmdb.gz' };
    const fetchImpl = fetchStub(() => new Response(GZIPPED_FIXTURE));
    const result = await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('refused');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses before any download when the maxmind package is missing, and writes nothing', async () => {
    const fetchImpl = fetchStub(() => new Response(GZIPPED_FIXTURE));
    const loadMaxmind = () => Promise.reject(new Error("Cannot find package 'maxmind'"));
    const result = await tool({ fetchImpl, loadMaxmind }).handler({ ips: ['203.0.113.7'] });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('maxmind');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(() => readdirSync(storeDir)).toThrow();
  });

  it('keeps one cache file per release template, so another source never reuses a copy', async () => {
    const fetchImpl = fetchStub(() => new Response(GZIPPED_FIXTURE));
    env = { OMC_GEOIP_DB_URL: 'https://mirror-a.test/a-{yyyy}-{mm}.mmdb.gz' };
    await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] });
    env = { OMC_GEOIP_DB_URL: 'https://mirror-b.test/b-{yyyy}-{mm}.mmdb.gz' };
    await tool({ fetchImpl }).handler({ ips: ['203.0.113.7'] });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(readdirSync(storeDir)).toHaveLength(2);
  });

  it.each([
    ['exactly 30 days old', 30 * DAY_MS, 1],
    ['one second short of 30 days', 30 * DAY_MS - 1000, 0],
  ])('starts a refresh for a copy that is %s: %i call(s)', async (_label, age, calls) => {
    await tool({ fetchImpl: fetchStub(() => new Response(GZIPPED_FIXTURE)) }).handler({ ips: ['203.0.113.7'] });
    const cached = onlyCachedFile();
    const modified = (NOW - age) / 1000;
    utimesSync(cached, modified, modified);
    const fetchImpl = fetchStub(() => new Response('', { status: 500 }));
    const loadMaxmind = () => Promise.resolve(maxmind as unknown as MaxmindModule);
    await tool({ fetchImpl, loadMaxmind }).handler({ ips: ['203.0.113.7'] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it('retries a failed refresh of a stale copy once the hour has passed, and not before', async () => {
    await tool({ fetchImpl: fetchStub(() => new Response(GZIPPED_FIXTURE)) }).handler({ ips: ['203.0.113.7'] });
    const cached = onlyCachedFile();
    const old = (NOW - 31 * DAY_MS) / 1000;
    utimesSync(cached, old, old);
    let clock = NOW;
    const failing = fetchStub(() => new Response('', { status: 500 }));
    const loadMaxmind = () => Promise.resolve(maxmind as unknown as MaxmindModule);
    const lookup = tool({ fetchImpl: failing, loadMaxmind, now: () => clock });
    await lookup.handler({ ips: ['203.0.113.7'] });
    await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    clock = NOW + 59 * 60 * 1000;
    await lookup.handler({ ips: ['203.0.113.7'] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(failing).toHaveBeenCalledTimes(1);
    clock = NOW + 61 * 60 * 1000;
    await lookup.handler({ ips: ['203.0.113.7'] });
    await vi.waitFor(() => expect(failing).toHaveBeenCalledTimes(2));
  });

  it('says unavailable when no release is published and nothing is cached', async () => {
    const result = await tool({ fetchImpl: fetchStub(() => new Response('', { status: 404 })) }).handler({
      ips: ['203.0.113.7'],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('unavailable');
  });
});

describe('ip_lookup addresses that reach the database', () => {
  it('looks up an IPv4-mapped address by its IPv4 part, and any other public address as it is', async () => {
    const seen: string[] = [];
    class RecordingReader {
      get(ip: string) {
        seen.push(ip);
        return null;
      }
    }
    const loadMaxmind = async () => ({ Reader: RecordingReader }) as unknown as MaxmindModule;
    const ips = ['::ffff:203.0.113.7', '::ffff:203.0.113.8%eth0', '0:0:0:0:0:ffff:8.8.8.8', '2001:db8::1'];
    const payload = payloadOf(await tool({ loadMaxmind }).handler({ ips }));
    expect(seen).toEqual(['203.0.113.7', '203.0.113.8', '8.8.8.8', '2001:db8::1']);
    expect(payload.results.map((entry) => entry.status)).toEqual(['not-found', 'not-found', 'not-found', 'not-found']);
  });
});

describe('ip_lookup settings', () => {
  it.each([
    [undefined, true],
    [' ', true],
    ['0', false],
    [' 0 ', false],
    ['no', true],
  ])('reads OMC_GEOIP_DOWNLOAD %j as download %s', (value, download) => {
    expect(readGeoipConfig({ OMC_GEOIP_DOWNLOAD: value }).download).toBe(download);
  });

  it('treats a blank OMC_GEOIP_DB as unset and trims a file path', () => {
    expect(readGeoipConfig({ OMC_GEOIP_DB: '  ' }).dbPath).toBeUndefined();
    expect(readGeoipConfig({ OMC_GEOIP_DB: ' /data/ip.mmdb ' }).dbPath).toBe('/data/ip.mmdb');
  });
});

describe('ip_lookup reader release', () => {
  it('releases the reader after a minute without lookups and opens it again on the next one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let built = 0;
    class CountingReader extends maxmind.Reader<maxmind.CityResponse> {
      constructor(db: Buffer) {
        super(db);
        built += 1;
      }
    }
    const loadMaxmind = async () => ({ ...maxmind, Reader: CountingReader }) as unknown as typeof maxmind;
    const lookup = tool({ loadMaxmind });
    const ask = () => lookup.handler({ ips: ['203.0.113.7'] });

    await ask();
    expect(built).toBe(1);
    vi.advanceTimersByTime(30_000);
    await ask();
    vi.advanceTimersByTime(31_000);
    await ask();
    expect(built).toBe(1);
    vi.advanceTimersByTime(61_000);
    await ask();
    expect(built).toBe(2);
  });
});
