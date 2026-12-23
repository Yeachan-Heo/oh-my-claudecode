/* global process, Response, TextEncoder */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverFeeds, recoverPage, refusalReason, renderJson, validateBody } from '../../scripts/recover-page.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'recover-page.mjs');
const ARTICLE_URL = 'https://ex.com/a';
const WAYBACK_DISCOVERY = 'https://archive.org/wayback/available?url=';

// Fake web: the handler maps a requested URL to a canned reply ({ body, status? }, status 200 by default), or null for a 404.
function fakeWeb(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} });
    const reply = handler(String(url));
    return new Response(reply?.body ?? '', { status: reply ? (reply.status ?? 200) : 404 });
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
      tried: [],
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
    expect(result.tried).toEqual(['wayback:http_404', 'archive.ph:rate_limited']);
    const urls = web.urls();
    expect(urls.indexOf('https://archive.ph/newest/https://ex.com/a')).toBeLessThan(
      urls.indexOf('https://archive.md/newest/https://ex.com/a'),
    );
  });

  it('rejects a 300-byte redirect stub as too small', async () => {
    const stub = page(300, 'Redirecting', '<meta http-equiv="refresh" content="0;url=https://ex.com/a">');
    const web = fakeWeb((url) => {
      if (url.startsWith(WAYBACK_DISCOVERY)) return { body: waybackSnapshot() };
      if (url.startsWith('https://web.archive.org/web/')) return { body: stub };
      return null;
    });

    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: {}, now: () => 0 });

    expect(result.ok).toBe(false);
    expect(result.tried[0]).toMatch(/^wayback:body_too_small:/);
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
    expect(result.tried).toContain('wayback:redirect_stub');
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

    expect(result).toMatchObject({ ok: false, code: 3, text: '', next: ['api-pivot', 'browser'] });
    expect(result.tried).toEqual(['wayback:http_404', 'archive.ph:http_404', 'archive.md:http_404', 'archive.li:http_404', 'archive.is:http_404']);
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
    expect(result.tried).toContain('budget:exhausted');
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
    expect(result.tried).toContain('budget:exhausted');
    expect(requested.some((url) => url.startsWith('https://archive.is/'))).toBe(false);
  });
});

describe('discoverFeeds', () => {
  it('returns the RSS alternate link resolved against the page URL', () => {
    const feeds = discoverFeeds('<link rel="alternate" type="application/rss+xml" href="/feed">', 'https://ex.com/a');

    expect(feeds).toContain('https://ex.com/feed');
  });

  it('returns Atom alternates and the same-host feed, RSS and sitemap candidates', () => {
    const feeds = discoverFeeds(
      '<link href="https://other.example/atom.xml" rel="alternate" type="application/atom+xml">',
      'https://ex.com/a',
    );

    expect(feeds).toEqual([
      'https://other.example/atom.xml',
      'https://ex.com/feed',
      'https://ex.com/rss',
      'https://ex.com/sitemap.xml',
    ]);
  });
});

describe('validateBody and recoverPage failure reasons', () => {
  const bytes = (text) => new TextEncoder().encode(text);

  it('reads the title of a Jina markdown page from its leading Title line, and rejects an interstitial there', () => {
    const markdown = `Title: Just a moment...\n\nURL Source: https://ex.com/a\n\n${'x'.repeat(1024)}`;
    expect(validateBody(bytes(markdown), 'jina', ARTICLE_URL)).toBe('interstitial:just a moment');
  });

  it('does not hand over a Jina page that reports the target answered with an error', async () => {
    const markdown = `Title: Page not found\n\nURL Source: https://ex.com/a\n\nWarning: Target URL returned error 403: Forbidden\n\nMarkdown Content:\n${'x'.repeat(1024)}`;
    expect(validateBody(bytes(markdown), 'jina', ARTICLE_URL)).toBe('target_error:403');
    const web = fakeWeb((url) => (url.startsWith('https://r.jina.ai/') ? { body: markdown } : null));
    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { JINA_API_KEY: 'key-1' }, now: () => 0 });
    expect(result.ok).toBe(false);
    expect(result.tried).toContain('jina:target_error:403');
  });

  it('applies the rate-limit title check to a Jina markdown page too', async () => {
    const markdown = `Title: Too Many Requests\n\nURL Source: https://ex.com/a\n\n${'x'.repeat(1024)}`;
    const web = fakeWeb((url) => (url.startsWith('https://r.jina.ai/') ? { body: markdown } : null));
    const result = await recoverPage(ARTICLE_URL, { fetch: web.fetch, env: { JINA_API_KEY: 'key-1' }, now: () => 0 });
    expect(result.ok).toBe(false);
    expect(result.tried).toContain('jina:rate_limited');
  });

  it('rejects a full-size archive.today page whose title is a Cloudflare interstitial', () => {
    expect(validateBody(bytes(page(4096, 'Just a moment...')), 'archive_today', ARTICLE_URL)).toBe(
      'interstitial:just a moment',
    );
  });

  it('rejects a full-size page titled Google Search and one titled Attention Required', () => {
    expect(validateBody(bytes(page(4096, 'Google Search')), 'wayback', ARTICLE_URL)).toBe('interstitial:google search');
    expect(validateBody(bytes(page(4096, 'Attention Required! | Cloudflare')), 'wayback', ARTICLE_URL)).toBe(
      'interstitial:attention required',
    );
  });

  it('records rate_limited for an HTTP 429 and network for a thrown fetch', async () => {
    const limited = fakeWeb(() => ({ body: 'slow down', status: 429 }));
    const rateLimited = await recoverPage(ARTICLE_URL, { fetch: limited.fetch, env: {}, now: () => 0 });
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.tried).toContain('wayback:rate_limited');

    const offline = async () => {
      throw new TypeError('fetch failed');
    };
    const network = await recoverPage(ARTICLE_URL, { fetch: offline, env: {}, now: () => 0 });
    expect(network.tried).toContain('wayback:network');
  });
});

describe('discoverFeeds on an archived copy', () => {
  it('unwraps a Wayback-rewritten feed link to the original address', () => {
    const html = '<link rel="alternate" type="application/rss+xml" href="/web/20240101000000/https://ex.com/feed/">';
    const feeds = discoverFeeds(html, ARTICLE_URL);
    expect(feeds).toContain('https://ex.com/feed/');
    expect(feeds.some((feed) => feed.includes('/web/'))).toBe(false);
  });
});

describe('renderJson', () => {
  it('puts the feeds and the status before the body, and caps the body with a truncated flag', () => {
    const result = { ok: true, code: 0, route: 'wayback', text: 'x'.repeat(300_000), tried: [], url: ARTICLE_URL };
    const out = renderJson(result, ['https://ex.com/feed/']);
    const parsed = JSON.parse(out);
    expect(parsed.feeds).toEqual(['https://ex.com/feed/']);
    expect(parsed.truncated).toBe(true);
    expect(parsed.text.length).toBeLessThanOrEqual(100_000);
    expect(out.indexOf('"feeds"')).toBeLessThan(out.indexOf('"text"'));
    expect(out.indexOf('"tried"')).toBeLessThan(out.indexOf('"text"'));
  });

  it('leaves a short body whole and says it is not truncated', () => {
    const parsed = JSON.parse(renderJson({ ok: true, code: 0, route: 'jina', text: 'short', tried: [] }, []));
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
