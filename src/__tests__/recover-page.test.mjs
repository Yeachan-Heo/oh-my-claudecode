/* global Response, TextEncoder */
import { describe, expect, it, vi } from 'vitest';
import process from 'process';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  isPrivateAddress,
  main,
  pivotCandidates,
  provenanceNote,
  recoverPage,
  refusalReason,
  renderJson,
  validateBody,
} from '../../scripts/recover-page.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'recover-page.mjs');
const ARTICLE_URL = 'https://ex.com/a';
// Resolver stand-in: the pivot host resolves to a public address, so the pivot tests never touch the system resolver.
const publicHost = async () => [{ address: '93.184.216.34', family: 4 }];
const WAYBACK_DISCOVERY = 'https://archive.org/wayback/available?url=';

// Fake web: the handler maps a requested URL to a canned reply ({ body, status? }, status 200 by default), or null for a 404.
function fakeWeb(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} });
    const reply = handler(String(url));
    return new globalThis.Response(reply?.body ?? '', { status: reply ? (reply.status ?? 200) : 404 });
  };
  return { fetch, calls, urls: () => calls.map((call) => call.url) };
}

// An HTML body of exactly `size` ASCII bytes with the given title and extra markup.
function page(size, title = 'Article', extra = '') {
  const head = `<html><head><title>${title}</title></head><body>${extra}<p>`;
  const tail = '</p></body></html>';
  return head + 'x'.repeat(Math.max(0, size - head.length - tail.length)) + tail;
}

function waybackSnapshot(timestamp = '20260801123000') {
  return JSON.stringify({
    archived_snapshots: {
      closest: { available: true, url: `http://web.archive.org/web/${timestamp}/https://ex.com/a`, timestamp },
    },
  });
}

describe('recoverPage', () => {
  it('returns a Wayback snapshot with snapshot provenance and its date', async () => {
    const web = fakeWeb((url) => {
      if (url.startsWith(WAYBACK_DISCOVERY)) return { body: waybackSnapshot() };
      if (url.startsWith('https://web.archive.org/web/20260801123000/')) return { body: page(6144) };
      return null;
    });

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(result).toMatchObject({
      ok: true,
      code: 0,
      route: 'wayback',
      provenance: 'snapshot',
      snapshot_date: '2026-08-01',
      url: ARTICLE_URL,
      tried: [{ route: 'wayback', outcome: 'ok' }],
      next: [],
    });
    expect(result.text).toHaveLength(6144);
    expect(web.urls().some((url) => url.includes('webcache.googleusercontent.com'))).toBe(false);
  });

  it('moves past a rate-limited archive.today mirror to the next domain', async () => {
    const web = fakeWeb((url) => {
      if (url.startsWith(WAYBACK_DISCOVERY)) return { body: '{"archived_snapshots":{}}' };
      if (url === 'https://archive.ph/newest/https://ex.com/a') return { body: page(5120, 'Too Many Requests') };
      if (url === 'https://archive.md/newest/https://ex.com/a') return { body: page(6144) };
      return null;
    });

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(result).toMatchObject({ ok: true, route: 'archive.md', provenance: 'snapshot', snapshot_date: null });
    expect(result.tried).toEqual([
      { route: 'wayback', outcome: 'none' },
      { route: 'archive.ph', outcome: 'rate_limited' },
      { route: 'archive.md', outcome: 'ok' },
    ]);
    const urls = web.urls();
    expect(urls.indexOf('https://archive.ph/newest/https://ex.com/a')).toBeLessThan(
      urls.indexOf('https://archive.md/newest/https://ex.com/a'),
    );
  });

  it('rejects a 300-byte redirect stub as a stub', async () => {
    const stub = page(300, 'Redirecting', '<meta http-equiv="refresh" content="0;url=https://ex.com/a">');
    const web = fakeWeb((url) => {
      if (url.startsWith(WAYBACK_DISCOVERY)) return { body: waybackSnapshot() };
      if (url.startsWith('https://web.archive.org/web/')) return { body: stub };
      return null;
    });

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(result.ok).toBe(false);
    expect(result.tried[0]).toEqual({ route: 'wayback', outcome: 'stub' });
  });

  it('rejects a meta-refresh page that points back at the original host', async () => {
    const stub = page(4096, 'Article', '<meta http-equiv="refresh" content="0;url=https://ex.com/a">');
    const web = fakeWeb((url) => {
      if (url.startsWith(WAYBACK_DISCOVERY)) return { body: waybackSnapshot() };
      if (url.startsWith('https://web.archive.org/web/')) return { body: stub };
      return null;
    });

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(result.ok).toBe(false);
    expect(result.tried).toContainEqual({ route: 'wayback', outcome: 'stub' });
  });

  it('never calls Jina without JINA_API_KEY', async () => {
    const web = fakeWeb(() => null);

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(web.urls().some((url) => url.startsWith('https://r.jina.ai/'))).toBe(false);
    expect(result.tried.some((entry) => entry.route === 'jina')).toBe(false);
  });

  it('uses Jina with a Bearer key when JINA_API_KEY is set', async () => {
    const web = fakeWeb((url) => (url.startsWith('https://r.jina.ai/') ? { body: page(1024) } : null));

    const result = await recoverPage(ARTICLE_URL, {
      fetch: web.fetch,
      env: { JINA_API_KEY: 'key-1' },
      now: () => 0,
    });

    expect(result).toMatchObject({ ok: true, route: 'jina', provenance: 'live', snapshot_date: null });
    const jina = web.calls.find((call) => call.url.startsWith('https://r.jina.ai/'));
    expect(jina.headers.Authorization).toBe('Bearer key-1');
  });

  it('reports code 3 and the next steps when every route fails', async () => {
    const web = fakeWeb(() => null);

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(result).toMatchObject({
      ok: false,
      code: 3,
      text: '',
      next: {
        pivot: [
          'https://ex.com/api/a',
          'https://ex.com/a.json',
          'https://ex.com/graphql',
          'https://ex.com/feed',
          'https://ex.com/rss',
          'https://ex.com/sitemap.xml',
        ],
        browser: 'browser-tier',
      },
    });
    expect(result.tried).toEqual([
      { route: 'wayback', outcome: 'none' },
      { route: 'archive.ph', outcome: 'none' },
      { route: 'archive.md', outcome: 'none' },
      { route: 'archive.li', outcome: 'none' },
      { route: 'archive.is', outcome: 'none' },
    ]);
  });

  it('stops trying routes once the time budget is spent', async () => {
    const clock = { t: 1_000 };
    const web = fakeWeb((url) => {
      if (url.startsWith(WAYBACK_DISCOVERY)) {
        clock.t += 200_000;
        return { body: '{}' };
      }
      return null;
    });

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => clock.t });

    expect(result.ok).toBe(false);
    expect(result.tried).toContainEqual({ route: 'budget', outcome: 'exhausted' });
    expect(web.urls().some((url) => url.startsWith('https://archive.ph/'))).toBe(false);
  });

  it('rejects a URL that is not http or https', async () => {
    await expect(recoverPage('ftp://ex.com/a', { fetch: fakeWeb(() => null).fetch })).rejects.toThrow(TypeError);
  });

  it('starts no archive.today request once the hosts before it have used up the time budget', async () => {
    // Each archive.today host never answers: the request is charged 31 s of the injected clock before it fails.
    const clock = { t: 0 };
    const requested = [];
    const fetch = async (url) => {
      const text = String(url);
      requested.push(text);
      if (/^https:\/\/archive\.(ph|md|li|is)\//.test(text)) {
        clock.t += 31_000;
        throw new TypeError('fetch failed');
      }
      return new Response('', { status: 404 });
    };

    const result = await recoverPage(ARTICLE_URL, { fetch, env: {}, now: () => clock.t });

    expect(result.ok).toBe(false);
    expect(result.tried).toContainEqual({ route: 'budget', outcome: 'exhausted' });
    expect(requested.some((url) => url.startsWith('https://archive.is/'))).toBe(false);
  });
});

describe('recoverPage API-first pivot', () => {
  const API_URL = 'https://ex.com/api/a';
  const ladderMisses = (url) => url.startsWith(WAYBACK_DISCOVERY) || url.includes('/newest/') || url.startsWith('https://web.archive.org/');

  it('does not request any pivot candidate without OMC_PAGE_RECOVERY=1', async () => {
    const web = fakeWeb(() => ({ body: page(6144, 'Just a moment...') }));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0, pivot: true, resolve: publicHost });

    expect(web.urls().some((url) => url.startsWith('https://ex.com/'))).toBe(false);
    expect(result.next.pivot).toContain('https://ex.com/api/a');
  });

  it('returns the first API candidate that passes validation as a live copy', async () => {
    const web = fakeWeb((url) => (url === API_URL ? { body: JSON.stringify({ text: 'x'.repeat(4096) }) } : null));

    const result = await recoverPage(ARTICLE_URL, {
      fetch: web.fetch,
      env: { OMC_PAGE_RECOVERY: '1' },
      now: () => 0,
      pivot: true, resolve: publicHost,
    });

    expect(result).toMatchObject({ ok: true, code: 0, route: 'api-pivot', provenance: 'live', source: API_URL });
    expect(result.tried.at(-1)).toEqual({ route: 'api-pivot', outcome: 'ok' });
  });

  it('gives the pivot its own time budget when the archive routes have used the first one', async () => {
    let clock = 0;
    const web = fakeWeb((url) => (url === API_URL ? { body: JSON.stringify({ text: 'x'.repeat(4096) }) } : null));
    const fetch = async (url, init) => {
      if (!String(url).startsWith('https://ex.com/')) clock += 100_000;
      return web.fetch(url, init);
    };

    const result = await recoverPage(ARTICLE_URL, { fetch, env: { OMC_PAGE_RECOVERY: '1' }, now: () => clock, pivot: true, resolve: publicHost });

    expect(web.urls()).toContain(API_URL);
    expect(result).toMatchObject({ ok: true, route: 'api-pivot', source: API_URL });
  });

  it('lists as next only the addresses no JSON answer settled, after a pivot run that found nothing', async () => {
    const web = fakeWeb((url) => (ladderMisses(url) ? null : { body: page(6144, 'Just a moment...') }));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { OMC_PAGE_RECOVERY: '1' }, now: () => 0, pivot: true, resolve: publicHost });

    expect(result).toMatchObject({ ok: false, code: 3 });
    expect(result.tried.some((entry) => entry.route === 'api-pivot')).toBe(true);
    expect(result.next.pivot).toEqual(['https://ex.com/graphql']);
  });

  it('keeps a sitemap that answers in another format as a lead after a pivot run', async () => {
    const web = fakeWeb((url) => (url === 'https://ex.com/sitemap.xml' ? { body: `<urlset>${'x'.repeat(6144)}</urlset>` } : null));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { OMC_PAGE_RECOVERY: '1' }, now: () => 0, pivot: true, resolve: publicHost });

    expect(result.tried).toContainEqual({ route: 'api-pivot', outcome: 'not_json' });
    expect(result.next.pivot).toEqual(['https://ex.com/graphql', 'https://ex.com/sitemap.xml']);
  });

  it('caps the pivot at 25 s after the archive routes, so one run stays under 120 s', async () => {
    let clock = 0;
    const fetch = async (url) => {
      clock += String(url).startsWith('https://ex.com/') ? 10_000 : 91_000;
      return { status: 404, url: String(url), arrayBuffer: async () => new ArrayBuffer(0) };
    };

    const result = await recoverPage(ARTICLE_URL, { fetch, env: { OMC_PAGE_RECOVERY: '1' }, now: () => clock, pivot: true, resolve: publicHost });

    expect(result.tried.filter((entry) => entry.route === 'api-pivot')).toHaveLength(3);
    expect(result.tried.at(-1)).toEqual({ route: 'budget', outcome: 'exhausted' });
  });

  it('tries at most six candidates, never GraphQL, and reports a stub for each', async () => {
    const web = fakeWeb((url) => (ladderMisses(url) ? null : { body: page(6144, 'Just a moment...') }));

    const result = await recoverPage(ARTICLE_URL, {
      fetch: web.fetch,
      env: { OMC_PAGE_RECOVERY: '1' },
      now: () => 0,
      pivot: true, resolve: publicHost,
    });

    expect(result).toMatchObject({ ok: false, code: 3 });
    const pivotTries = result.tried.filter((entry) => entry.route === 'api-pivot');
    expect(pivotTries).toEqual([
      { route: 'api-pivot', outcome: 'stub' },
      { route: 'api-pivot', outcome: 'stub' },
      { route: 'api-pivot', outcome: 'stub' },
      { route: 'api-pivot', outcome: 'stub' },
      { route: 'api-pivot', outcome: 'stub' },
    ]);
    expect(web.urls().some((url) => url.endsWith('/graphql'))).toBe(false);
    // Every archive route misses, so no alternate feed is known: api, .json, feed, rss and sitemap are queried, GraphQL is not.
    expect(web.urls().filter((url) => url.startsWith('https://ex.com/'))).toHaveLength(5);
  });

  it('takes alternate feed links from a recovered copy into the candidates', async () => {
    const copy = page(6144, 'Just a moment...', '<link rel="alternate" type="application/rss+xml" href="/feed.xml">');
    const web = fakeWeb((url) => (url.startsWith(WAYBACK_DISCOVERY) ? null : url.startsWith('https://web.archive.org/') ? { body: copy } : null));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(result.next.pivot).toContain('https://ex.com/feed.xml');
  });

  it('does not recover an HTML or XML answer from a pivot route', async () => {
    const sitemap = `<?xml version="1.0"?><urlset>${'<url><loc>https://ex.com/a</loc></url>'.repeat(200)}</urlset>`;
    const web = fakeWeb((url) => {
      if (url === 'https://ex.com/sitemap.xml') return { body: sitemap };
      if (url.startsWith('https://ex.com/')) return { body: page(6144, 'Blog') };
      return null;
    });

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { OMC_PAGE_RECOVERY: '1' }, now: () => 0, pivot: true, resolve: publicHost });

    expect(result.ok).toBe(false);
    const pivotTries = result.tried.filter((entry) => entry.route === 'api-pivot');
    expect(pivotTries.length).toBeGreaterThan(0);
    expect(pivotTries.every((entry) => entry.outcome === 'not_json')).toBe(true);
  });

  it('does not follow a redirect from a pivot candidate to another address', async () => {
    const metadata = 'http://169.254.169.254/latest/meta-data/';
    const requested = [];
    const fetch = async (url, init = {}) => {
      const text = String(url);
      requested.push(text);
      if (text !== API_URL) return new Response('', { status: 404 });
      if (init.redirect === 'manual') return new Response('', { status: 302, headers: { location: metadata } });
      // Node follows a redirect by default: the metadata address is requested and its body is the reply.
      requested.push(metadata);
      const followed = new Response('x'.repeat(4096), { status: 200 });
      Object.defineProperty(followed, 'url', { value: metadata });
      return followed;
    };

    const result = await recoverPage(ARTICLE_URL, { fetch, env: { OMC_PAGE_RECOVERY: '1' }, now: () => 0, pivot: true, resolve: publicHost });

    expect(requested).not.toContain(metadata);
    expect(result.ok).toBe(false);
    expect(result.tried).toContainEqual({ route: 'api-pivot', outcome: 'error' });
  });

  it('sends exactly six requests to the blocked host when a recovered copy offers more feeds', async () => {
    const feeds = ['/feed-a', '/feed-b', '/feed-c', '/feed-d'].map((href) => `<link rel="alternate" type="application/rss+xml" href="${href}">`).join('');
    const copy = page(6144, 'Just a moment...', feeds);
    const web = fakeWeb((url) => (url.startsWith(WAYBACK_DISCOVERY) ? null : url.startsWith('https://web.archive.org/') ? { body: copy } : null));

    await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { OMC_PAGE_RECOVERY: '1' }, now: () => 0, pivot: true, resolve: publicHost });

    expect(web.urls().filter((url) => url.startsWith('https://ex.com/'))).toHaveLength(6);
    expect(web.urls().some((url) => url.endsWith('/graphql'))).toBe(false);
  });

  it('sends no pivot request when OMC_PAGE_RECOVERY=1 is set but pivot is not requested', async () => {
    const web = fakeWeb(() => ({ body: page(6144, 'Just a moment...') }));

    await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { OMC_PAGE_RECOVERY: '1' }, now: () => 0 });

    expect(web.urls().some((url) => url.startsWith('https://ex.com/'))).toBe(false);
  });
});

describe('provenanceNote', () => {
  it('says that a pivot hit is a live API answer, not the article', () => {
    expect(provenanceNote({ route: 'api-pivot', provenance: 'live', source: 'https://ex.com/api/a' })).toMatch(/API answer/);
  });
});

describe('recover-page main with --pivot', () => {
  it('says that --pivot needs OMC_PAGE_RECOVERY=1 and sends no pivot request without it', async () => {
    const web = fakeWeb(() => ({ body: page(6144, 'Just a moment...') }));
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await main([ARTICLE_URL, '--pivot'], { env: {}, fetch: web.fetch });
      expect(code).toBe(3);
      expect(stderr.mock.calls.map((call) => String(call[0])).join('')).toContain('--pivot needs OMC_PAGE_RECOVERY=1');
      expect(web.urls().some((url) => url.startsWith('https://ex.com/'))).toBe(false);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('recover-page main with --pivot and OMC_PAGE_RECOVERY=1', () => {
  it('sends the pivot request to the API address and exits 0 with the API answer', async () => {
    const web = fakeWeb((url) => (url === 'https://ex.com/api/a' ? { body: JSON.stringify({ text: 'x'.repeat(4096) }) } : null));
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await main([ARTICLE_URL, '--pivot'], { env: { OMC_PAGE_RECOVERY: '1' }, fetch: web.fetch, resolve: publicHost });
      expect(code).toBe(0);
      expect(web.urls()).toContain('https://ex.com/api/a');
      expect(stderr.mock.calls.map((call) => String(call[0])).join('')).not.toContain('--pivot needs OMC_PAGE_RECOVERY=1');
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
});

describe('recoverPage pivot host check, redirects, leads, budget and array answers', () => {
  const API_URL = 'https://ex.com/api/a';
  const loopback = async () => [{ address: '127.0.0.1', family: 4 }];
  const pivotOpts = (overrides) => ({ env: { OMC_PAGE_RECOVERY: '1' }, now: () => 0, pivot: true, resolve: publicHost, ...overrides });

  it.each(['10.0.0.5', '127.0.0.1', '169.254.169.254', '100.64.0.1', '::1', 'fe80::1', 'fd12:3456::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe'])(
    'refuses a pivot whose host resolves to %s, and sends no request to it',
    async (address) => {
      const web = fakeWeb(() => null);
      const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, ...pivotOpts({ resolve: async () => [{ address }] }) });

      expect(result).toMatchObject({ ok: false, code: 3, next: { pivot: [] } });
      expect(result.tried).toContainEqual({ route: 'pivot-dns', outcome: 'refused:private_address' });
      expect(web.urls().some((url) => url.startsWith('https://ex.com/'))).toBe(false);
    },
  );

  it('refuses a host with one private address among public ones', async () => {
    const web = fakeWeb(() => null);
    const resolve = async () => [{ address: '93.184.216.34' }, { address: '192.168.1.9' }];

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, ...pivotOpts({ resolve }) });

    expect(result.tried).toContainEqual({ route: 'pivot-dns', outcome: 'refused:private_address' });
    expect(web.urls().some((url) => url.startsWith('https://ex.com/'))).toBe(false);
  });

  it.each([
    ['a lookup error', async () => { throw new Error('ENOTFOUND'); }],
    ['an empty answer', async () => []],
  ])('refuses the pivot on %s, and sends no request to the host', async (_label, resolve) => {
    const web = fakeWeb(() => null);

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, ...pivotOpts({ resolve }) });

    expect(result.tried).toContainEqual({ route: 'pivot-dns', outcome: 'refused:dns_failed' });
    expect(web.urls().some((url) => url.startsWith('https://ex.com/'))).toBe(false);
  });

  it('resolves the blocked host once, and before the first pivot request', async () => {
    const events = [];
    const web = fakeWeb(() => null);
    const fetch = async (url, init) => {
      if (String(url).startsWith('https://ex.com/')) events.push('request');
      return web.fetch(url, init);
    };
    const resolve = async (host) => {
      events.push(`lookup:${host}`);
      return [{ address: '93.184.216.34' }];
    };

    await recoverPage(ARTICLE_URL, { fetch, ...pivotOpts({ resolve }) });

    expect(events.filter((event) => event.startsWith('lookup:'))).toEqual(['lookup:ex.com']);
    expect(events.indexOf('lookup:ex.com')).toBeLessThan(events.indexOf('request'));
  });

  it('skips the host check with allowPrivate, so a host that resolves to loopback is queried', async () => {
    const resolve = vi.fn(loopback);
    const web = fakeWeb((url) => (url === API_URL ? { body: JSON.stringify({ text: 'x'.repeat(4096) }) } : null));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, ...pivotOpts({ resolve, allowPrivate: true }) });

    expect(result).toMatchObject({ ok: true, route: 'api-pivot', source: API_URL });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('does not follow a redirect from a pivot candidate: the target is neither looked up nor requested', async () => {
    const calls = [];
    const fetch = async (url, init = {}) => {
      calls.push(`fetch:${url}`);
      if (String(url) === API_URL) {
        calls.push(`redirect:${init.redirect}`);
        return new globalThis.Response('', { status: 302, headers: { location: 'https://internal.example/x' } });
      }
      return new globalThis.Response('', { status: 404 });
    };
    const resolve = async (host) => {
      calls.push(`lookup:${host}`);
      return [{ address: '93.184.216.34' }];
    };

    const result = await recoverPage(ARTICLE_URL, { fetch, ...pivotOpts({ resolve }) });

    expect(result.tried).toContainEqual({ route: 'api-pivot', outcome: 'error' });
    expect(calls).toContain('redirect:manual');
    expect(calls.some((call) => call.includes('internal.example'))).toBe(false);
  });

  it('settles an API or .json address that answered HTML, so it is not listed as a lead', async () => {
    const web = fakeWeb((url) => (url === API_URL || url === 'https://ex.com/a.json' ? { body: page(6144) } : null));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, ...pivotOpts() });

    expect(result.tried).toContainEqual({ route: 'api-pivot', outcome: 'not_json' });
    expect(result.next.pivot).toEqual(['https://ex.com/graphql']);
  });

  it('keeps an alternate feed that answered HTML as a lead', async () => {
    const copy = page(6144, 'Just a moment...', '<link rel="alternate" type="application/rss+xml" href="/feed.xml">');
    const web = fakeWeb((url) => {
      if (url.startsWith(WAYBACK_DISCOVERY)) return { body: waybackSnapshot() };
      if (url.startsWith('https://web.archive.org/web/')) return { body: copy };
      if (url === 'https://ex.com/feed.xml') return { body: page(6144) };
      return null;
    });

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, ...pivotOpts() });

    expect(result.tried).toContainEqual({ route: 'api-pivot', outcome: 'not_json' });
    expect(result.next.pivot).toEqual(['https://ex.com/graphql', 'https://ex.com/feed.xml']);
  });

  it('does not take a JSON array of a usable size as a pivot hit', async () => {
    const array = JSON.stringify(Array.from({ length: 300 }, (_, id) => ({ id, title: 'post' })));
    expect(validateBody(new TextEncoder().encode(array), 'api_pivot', ARTICLE_URL)).toBe('not_json');
    const web = fakeWeb((url) => (url === API_URL ? { body: array } : null));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, ...pivotOpts() });

    expect(result.ok).toBe(false);
    expect(result.tried).toContainEqual({ route: 'api-pivot', outcome: 'not_json' });
  });

  it('drops the archive budget mark when the pivot starts on its own budget and succeeds', async () => {
    let clock = 0;
    const fetch = async (url) => {
      const target = String(url);
      if (target.startsWith(WAYBACK_DISCOVERY)) clock += 91_000; // the archive phase spends the whole 90 s budget
      if (target === API_URL) return new globalThis.Response(JSON.stringify({ text: 'x'.repeat(4096) }), { status: 200 });
      return new globalThis.Response('', { status: 404 });
    };

    const result = await recoverPage(ARTICLE_URL, { fetch, ...pivotOpts({ now: () => clock }) });

    expect(result).toMatchObject({ ok: true, route: 'api-pivot', source: API_URL });
    expect(result.tried).toEqual([{ route: 'api-pivot', outcome: 'ok' }]);
  });

  it('keeps one budget mark when the archive phase and the pivot both run out of time', async () => {
    let clock = 0;
    const fetch = async (url) => {
      const target = String(url);
      if (target.startsWith(WAYBACK_DISCOVERY)) clock += 91_000;
      if (target.startsWith('https://ex.com/')) clock += 30_000; // each pivot request costs 30 s
      return new globalThis.Response('', { status: 404 });
    };

    const result = await recoverPage(ARTICLE_URL, { fetch, ...pivotOpts({ now: () => clock }) });

    expect(result.tried.filter((entry) => entry.route === 'budget')).toEqual([{ route: 'budget', outcome: 'exhausted' }]);
    expect(result.tried.at(-1)).toEqual({ route: 'budget', outcome: 'exhausted' });
  });
});

describe('isPrivateAddress', () => {
  it.each(['10.1.2.3', '127.0.0.1', '169.254.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.1', '100.64.0.1', '0.0.0.0', '::', '::1', 'fe80::1', 'fd00::1', 'fc00::1', '::127.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::a00:1', 'not-an-address'])(
    'treats %s as private',
    (address) => {
      expect(isPrivateAddress(address)).toBe(true);
    },
  );

  it.each(['93.184.216.34', '172.32.0.1', '100.128.0.1', '2606:2800:220:1::1', '::ffff:93.184.216.34', '64:ff9b::5db8:d822'])(
    'treats %s as public',
    (address) => {
      expect(isPrivateAddress(address)).toBe(false);
    },
  );
});

describe('pivotCandidates', () => {
  it('lists same-host API, .json, GraphQL, alternate feeds, feed, RSS and sitemap in order', () => {
    const candidates = pivotCandidates(
      'https://ex.com/a/b',
      '<link rel="alternate" type="application/rss+xml" href="/feed.xml">',
    );

    expect(candidates).toEqual([
      'https://ex.com/api/a/b',
      'https://ex.com/a/b.json',
      'https://ex.com/graphql',
      'https://ex.com/feed.xml',
      'https://ex.com/feed',
      'https://ex.com/rss',
      'https://ex.com/sitemap.xml',
    ]);
  });

  it('drops alternate links to other hosts and plain http, and duplicates', () => {
    const candidates = pivotCandidates(
      'https://ex.com/a',
      '<link rel="alternate" type="application/atom+xml" href="https://other.example/atom.xml">' +
        '<link rel="alternate" type="application/atom+xml" href="http://ex.com/atom.xml">' +
        '<link rel="alternate" type="application/rss+xml" href="/feed">',
    );

    expect(candidates.filter((url) => !url.startsWith('https://ex.com/'))).toEqual([]);
    expect(new Set(candidates).size).toBe(candidates.length);
    expect(candidates.filter((url) => url === 'https://ex.com/feed')).toHaveLength(1);
  });
});

describe('blocked-page-recovery skill', () => {
  const skillDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'blocked-page-recovery');

  it('ships the browser-tier reference, and SKILL.md points at it and at --pivot', () => {
    const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');

    expect(existsSync(join(skillDir, 'references', 'browser-tier.md'))).toBe(true);
    expect(skill).toContain('references/browser-tier.md');
    expect(skill).toContain('--pivot');
  });

  it('gives the --pivot command without an OMC_PAGE_RECOVERY prefix, so the model does not set the opt-in', () => {
    const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');

    expect(skill).toContain('node "${CLAUDE_PLUGIN_ROOT}/scripts/recover-page.mjs" "<url>" --json --pivot');
    expect(skill).not.toMatch(/OMC_PAGE_RECOVERY=1 node/);
  });

  it('names the api-pivot route, the not_json and exhausted outcomes', () => {
    const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');

    expect(skill).toContain('api-pivot');
    expect(skill).toContain('not_json');
    expect(skill).toContain('exhausted');
  });

  it('names --pivot in the docs row for OMC_PAGE_RECOVERY', () => {
    const reference = readFileSync(join(skillDir, '..', '..', 'docs', 'REFERENCE.md'), 'utf-8');
    const row = reference.split('\n').find((line) => line.includes('`blocked-page-recovery`'));

    expect(row).toContain('--pivot');
  });
});

describe('validateBody and recoverPage failure reasons', () => {
  const bytes = (text) => new TextEncoder().encode(text);

  it('reads the title of a Jina markdown page from its leading Title line, and rejects an interstitial there', () => {
    const markdown = `Title: Just a moment...\n\nURL Source: https://ex.com/a\n\n${'x'.repeat(1024)}`;
    expect(validateBody(bytes(markdown), 'jina', ARTICLE_URL)).toBe('stub');
  });

  it('does not hand over a Jina page that reports the target answered with an error', async () => {
    const markdown = `Title: Page not found\n\nURL Source: https://ex.com/a\n\nWarning: Target URL returned error 403: Forbidden\n\nMarkdown Content:\n${'x'.repeat(1024)}`;
    expect(validateBody(bytes(markdown), 'jina', ARTICLE_URL)).toBe('target_error:403');
    const web = fakeWeb((url) => (url.startsWith('https://r.jina.ai/') ? { body: markdown } : null));
    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { JINA_API_KEY: 'key-1' }, now: () => 0 });
    expect(result.ok).toBe(false);
    expect(result.tried).toContainEqual({ route: 'jina', outcome: 'target_error:403' });
  });

  it('applies the rate-limit title check to a Jina markdown page too', async () => {
    const markdown = `Title: Too Many Requests\n\nURL Source: https://ex.com/a\n\n${'x'.repeat(1024)}`;
    const web = fakeWeb((url) => (url.startsWith('https://r.jina.ai/') ? { body: markdown } : null));
    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { JINA_API_KEY: 'key-1' }, now: () => 0 });
    expect(result.ok).toBe(false);
    expect(result.tried).toContainEqual({ route: 'jina', outcome: 'rate_limited' });
  });

  it('rejects a full-size archive.today page whose title is a Cloudflare interstitial', () => {
    expect(validateBody(bytes(page(4096, 'Just a moment...')), 'archive_today', ARTICLE_URL)).toBe('stub');
  });

  it('rejects a full-size page titled Google Search and one titled Attention Required', () => {
    expect(validateBody(bytes(page(4096, 'Google Search')), 'wayback', ARTICLE_URL)).toBe('stub');
    expect(validateBody(bytes(page(4096, 'Attention Required! | Cloudflare')), 'wayback', ARTICLE_URL)).toBe('stub');
  });

  it('records rate_limited for an HTTP 429 and network for a thrown fetch', async () => {
    const limited = fakeWeb(() => ({ body: 'slow down', status: 429 }));
    const rateLimited = await recoverPage(ARTICLE_URL, { fetch: limited.fetch, env: {}, now: () => 0 });
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.tried).toContainEqual({ route: 'wayback', outcome: 'rate_limited' });

    const offline = async () => {
      throw new TypeError('fetch failed');
    };
    const network = await recoverPage(ARTICLE_URL, { fetch: offline, env: {}, now: () => 0 });
    expect(network.tried).toContainEqual({ route: 'wayback', outcome: 'error' });
  });
});

describe('pivotCandidates on an archived copy', () => {
  it('unwraps a Wayback-rewritten feed link to the original address', () => {
    const html = '<link rel="alternate" type="application/rss+xml" href="/web/20240101000000/https://ex.com/feed/">';
    const candidates = pivotCandidates(ARTICLE_URL, html);
    expect(candidates).toContain('https://ex.com/feed/');
    expect(candidates.some((candidate) => candidate.includes('/web/'))).toBe(false);
  });
});

describe('renderJson', () => {
  it('puts the status and the routes tried before the body, and caps the body with a truncated flag', () => {
    const result = { ok: true, code: 0, route: 'wayback', text: 'x'.repeat(300_000), tried: [], url: ARTICLE_URL };
    const out = renderJson(result);
    const parsed = JSON.parse(out);
    expect(parsed.truncated).toBe(true);
    expect(parsed.text.length).toBeLessThanOrEqual(100_000);
    expect(out.indexOf('"route"')).toBeLessThan(out.indexOf('"text"'));
    expect(out.indexOf('"tried"')).toBeLessThan(out.indexOf('"text"'));
  });

  it('leaves a short body whole and says it is not truncated', () => {
    const parsed = JSON.parse(renderJson({ ok: true, code: 0, route: 'jina', text: 'short', tried: [] }));
    expect(parsed.text).toBe('short');
    expect(parsed.truncated).toBe(false);
  });
});

describe('refusalReason', () => {
  it('refuses a private or local name that has a dot, a trailing dot, or a reserved suffix, and CGNAT addresses', () => {
    expect(refusalReason('http://localhost./a')).toMatch(/private/);
    expect(refusalReason('https://printer.local/a')).toMatch(/private/);
    expect(refusalReason('https://wiki.internal/team/page')).toMatch(/private/);
    expect(refusalReason('https://nas.lan/a')).toMatch(/private/);
    expect(refusalReason('https://gitlab.corp/a')).toMatch(/private/);
    expect(refusalReason('https://x.home.arpa/a')).toMatch(/private/);
    expect(refusalReason('https://box.localdomain/a')).toMatch(/private/);
    expect(refusalReason('http://100.64.1.1/a')).toMatch(/private/);
  });

  it('refuses a URL with a fragment, which may carry a token, as it refuses a query string', () => {
    expect(refusalReason('https://app.example.com/cb#access_token=abc')).toMatch(/fragment/);
  });

  it('refuses a URL with credentials, a private or local host, a host without a dot, or a query string', () => {
    expect(refusalReason('https://user:pw@ex.com/a')).toMatch(/credentials/);
    expect(refusalReason('http://localhost:3000/a')).toMatch(/private/);
    expect(refusalReason('http://10.0.0.5/a')).toMatch(/private/);
    expect(refusalReason('http://169.254.1.1/a')).toMatch(/private/);
    expect(refusalReason('http://intranet/wiki')).toMatch(/dot/);
    expect(refusalReason('https://bucket.example.com/r.pdf?X-Amz-Signature=abc')).toMatch(/query/);
  });

  it('allows a plain public URL, and allows the refused kinds with --allow-private', () => {
    expect(refusalReason('https://ex.com/a')).toBeNull();
    expect(refusalReason('http://intranet/wiki?id=1', { allowPrivate: true })).toBeNull();
  });
});

describe('blocked-page-recovery skill', () => {
  it('quotes the script path in its command, so a plugin path with a space still runs', () => {
    const skill = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'blocked-page-recovery', 'SKILL.md'), 'utf8');
    expect(skill).toContain('node "${CLAUDE_PLUGIN_ROOT}/scripts/recover-page.mjs"');
    expect(skill).not.toMatch(/node \$\{CLAUDE_PLUGIN_ROOT\}/);
  });
});

describe('recover-page CLI refusal', () => {
  it('exits 2 and names the refusal for a URL with a query string, before any request', () => {
    const run = spawnSync(process.execPath, [SCRIPT, 'https://ex.com/a?token=secret'], { encoding: 'utf-8', timeout: 20_000 });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/refused.*query/);
  });
});

describe('recover-page CLI', () => {
  it('the installer hook templates do not read OMC_PAGE_RECOVERY, as the docs say (plugin hooks only)', () => {
    const templates = join(dirname(SCRIPT), '..', 'templates');
    const hits = readdirSync(templates, { recursive: true })
      .map(String)
      .filter((name) => statSync(join(templates, name)).isFile())
      .filter((name) => readFileSync(join(templates, name), 'utf8').includes('OMC_PAGE_RECOVERY'));
    expect(hits).toEqual([]);
  });

  it('runs as the entry when the script path goes through a symlinked directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'recover-page-link-'));
    try {
      const link = join(dir, 'linked');
      symlinkSync(dirname(SCRIPT), link);
      const run = spawnSync(process.execPath, [join(link, 'recover-page.mjs'), 'https://ex.com/a?token=x'], { encoding: 'utf-8', timeout: 20_000 });
      // main ran, so the refusal is printed and exit is 2; before the fix the script exited 0 with no output.
      expect(run.status, run.stderr).toBe(2);
      expect(run.stderr).toMatch(/refused.*query/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('imported with no script path (node -e), the module loads and runs nothing', () => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `import ${JSON.stringify(pathToFileURL(SCRIPT).href)};`], { encoding: 'utf-8', timeout: 20_000 });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('');
  });

  it('exits 2 for a URL that is not http or https, without any request', () => {
    const run = spawnSync(process.execPath, [SCRIPT, 'ftp://ex.com/a'], { encoding: 'utf-8' });

    expect(run.status).toBe(2);
    expect(run.stderr).toContain('usage:');
  });

  it('exits 2 when no URL is given', () => {
    const run = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf-8' });

    expect(run.status).toBe(2);
  });
});
