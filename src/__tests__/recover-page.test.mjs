import { describe, expect, it } from 'vitest';
import process from 'process';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pivotCandidates, recoverPage } from '../../scripts/recover-page.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'recover-page.mjs');
const ARTICLE_URL = 'https://ex.com/a';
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
    expect(result.tried.some((entry) => entry.startsWith('jina:'))).toBe(false);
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
    expect(result.tried).toContainEqual({ route: 'budget', outcome: 'error' });
    expect(web.urls().some((url) => url.startsWith('https://archive.ph/'))).toBe(false);
  });

  it('rejects a URL that is not http or https', async () => {
    await expect(recoverPage('ftp://ex.com/a', { fetch: fakeWeb(() => null).fetch })).rejects.toThrow(TypeError);
  });
});

describe('recoverPage API-first pivot', () => {
  const API_URL = 'https://ex.com/api/a';
  const ladderMisses = (url) => url.startsWith(WAYBACK_DISCOVERY) || url.includes('/newest/') || url.startsWith('https://web.archive.org/');

  it('does not request any pivot candidate without OMC_PAGE_RECOVERY=1', async () => {
    const web = fakeWeb(() => ({ body: page(6144, 'Just a moment...') }));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0, pivot: true });

    expect(web.urls().some((url) => url.startsWith('https://ex.com/'))).toBe(false);
    expect(result.next.pivot).toContain('https://ex.com/api/a');
  });

  it('returns the first API candidate that passes validation as a live copy', async () => {
    const web = fakeWeb((url) => (url === API_URL ? { body: JSON.stringify({ text: 'x'.repeat(4096) }) } : null));

    const result = await recoverPage(ARTICLE_URL, {
      fetch: web.fetch,
      env: { OMC_PAGE_RECOVERY: '1' },
      now: () => 0,
      pivot: true,
    });

    expect(result).toMatchObject({ ok: true, code: 0, route: 'api-pivot', provenance: 'live', source: API_URL });
    expect(result.tried.at(-1)).toEqual({ route: 'api-pivot', outcome: 'ok' });
  });

  it('tries at most six candidates, never GraphQL, and reports a stub for each', async () => {
    const web = fakeWeb((url) => (ladderMisses(url) ? null : { body: page(6144, 'Just a moment...') }));

    const result = await recoverPage(ARTICLE_URL, {
      fetch: web.fetch,
      env: { OMC_PAGE_RECOVERY: '1' },
      now: () => 0,
      pivot: true,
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
    expect(web.urls().filter((url) => url.startsWith('https://ex.com/')).length).toBeLessThanOrEqual(6);
  });

  it('takes alternate feed links from a recovered copy into the candidates', async () => {
    const copy = page(6144, 'Just a moment...', '<link rel="alternate" type="application/rss+xml" href="/feed.xml">');
    const web = fakeWeb((url) => (url.startsWith(WAYBACK_DISCOVERY) ? null : url.startsWith('https://web.archive.org/') ? { body: copy } : null));

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(result.next.pivot).toContain('https://ex.com/feed.xml');
  });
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
});

describe('recover-page CLI', () => {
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
