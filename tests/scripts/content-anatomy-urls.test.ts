// Tests of skills/content-anatomy/scripts/validate-urls.mjs. DNS is a fake resolver passed in as a
// parameter; no test performs a real lookup. The command-line cases read URLs from stdin and use
// IP literals, the usage check or non-https URLs, so they never reach DNS.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookup } from 'node:dns/promises';
import { describe, expect, it, vi } from 'vitest';
import { validateUrl, validateUrls } from '../../skills/content-anatomy/scripts/validate-urls.mjs';

// Only the default resolver is replaced; the tests that pass resolveHost never reach it.
vi.mock('node:dns/promises', async (importOriginal) => ({ ...(await importOriginal<typeof import('node:dns/promises')>()), lookup: vi.fn() }));

const SKILL_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'skills', 'content-anatomy');
const SCRIPT = join(SKILL_DIR, 'scripts', 'validate-urls.mjs');
const PUBLIC_ANSWER = ['93.184.216.34'];

function fakeResolver(answer: string[]) {
  const calls: string[] = [];
  const resolveHost = async (host: string) => {
    calls.push(host);
    return answer;
  };
  return { resolveHost, calls };
}

const noLookup = async (host: string): Promise<string[]> => {
  throw new Error(`unexpected DNS lookup: ${host}`);
};

function runCli(stdin: string) {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', input: stdin });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('content-anatomy URL validation', () => {
  it('accepts https only', async () => {
    const r = await validateUrl('http://example.com/a', { resolveHost: noLookup });
    expect(r).toMatchObject({ url: 'http://example.com/a', ok: false, reason: 'https-only', fetch_url: null });
  });

  it('rejects localhost, private IPv4 literals and numeric host forms without a lookup', async () => {
    const cases: Record<string, string> = {
      'https://localhost/x': 'localhost',
      'https://10.0.0.5/': 'private-address',
      'https://172.20.1.1/': 'private-address',
      'https://192.168.0.1/': 'private-address',
      'https://169.254.169.254/latest': 'private-address',
      'https://127.0.0.1/': 'private-address',
      'https://0x7f000001/': 'ip-literal-form',
      'https://2130706433/': 'ip-literal-form',
      'https://0177.0.0.1/': 'ip-literal-form',
    };
    for (const [url, reason] of Object.entries(cases)) {
      const r = await validateUrl(url, { resolveHost: noLookup });
      expect(r, url).toMatchObject({ ok: false, reason, fetch_url: null });
    }
  });

  it('rejects every blocked IPv4 range and IPv6 form, as a literal and as a DNS answer', async () => {
    const literals: Record<string, string> = {
      'https://0.0.0.1/': 'private-address',
      'https://100.64.0.1/': 'private-address',
      'https://100.127.255.254/': 'private-address',
      'https://192.0.0.8/': 'private-address',
      'https://198.18.0.1/': 'private-address',
      'https://198.19.255.254/': 'private-address',
      'https://224.0.0.1/': 'private-address',
      'https://240.0.0.1/': 'private-address',
      'https://[::ffff:127.0.0.1]/': 'private-address',
      'https://[64:ff9b::7f00:1]/': 'private-address',
      'https://[2002:7f00:1::1]/': 'private-address',
      'https://[fec0::1]/': 'private-address',
      'https://[ff02::1]/': 'private-address',
    };
    for (const [url, reason] of Object.entries(literals)) {
      expect(await validateUrl(url, { resolveHost: noLookup }), url).toMatchObject({ ok: false, reason });
    }
    const answers = ['0.0.0.1', '100.64.1.1', '198.18.0.5', '192.0.0.8', '224.0.0.1', '240.0.0.1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::1', 'fec0::1', 'ff02::1'];
    for (const answer of answers) {
      const r = await validateUrl('https://example.com/', { resolveHost: fakeResolver([answer]).resolveHost });
      expect(r, answer).toMatchObject({ ok: false, reason: 'dns-private' });
    }
  });

  it('rejects userinfo in the URL', async () => {
    const r = await validateUrl('https://user:p@example.com/', { resolveHost: noLookup });
    expect(r).toMatchObject({ ok: false, reason: 'credentials' });
  });

  it('rejects loopback, link-local, unique-local and mapped IPv6 literals and accepts a public one', async () => {
    for (const url of ['https://[::1]/', 'https://[fe80::1]/', 'https://[fc00::1]/', 'https://[fd12:3456::1]/', 'https://[::ffff:7f00:1]/', 'https://[::]/']) {
      const r = await validateUrl(url, { resolveHost: noLookup });
      expect(r, url).toMatchObject({ ok: false, reason: 'private-address' });
    }
    const pub = await validateUrl('https://[2606:4700:4700::1111]/', { resolveHost: noLookup });
    expect(pub).toMatchObject({ ok: true, reason: null, fetch_url: 'https://[2606:4700:4700::1111]/' });
  });

  it('accepts a public IPv4 literal without a lookup', async () => {
    const r = await validateUrl('https://93.184.216.34/', { resolveHost: noLookup });
    expect(r).toMatchObject({ ok: true, fetch_url: 'https://93.184.216.34/' });
  });

  it('resolves a name once and accepts public answers', async () => {
    const dns = fakeResolver(PUBLIC_ANSWER);
    const r = await validateUrl('https://example.com/', { resolveHost: dns.resolveHost });
    expect(r).toMatchObject({ url: 'https://example.com/', ok: true, reason: null, fetch_url: 'https://example.com/' });
    expect(dns.calls).toEqual(['example.com']);
  });

  it('rejects a name whose DNS answer is private', async () => {
    const r = await validateUrl('https://example.com/', { resolveHost: fakeResolver(['192.168.1.9']).resolveHost });
    expect(r).toMatchObject({ ok: false, reason: 'dns-private', fetch_url: null });
  });

  it('rejects a name when any answer is private, including IPv6 answers', async () => {
    const mixed = await validateUrl('https://example.com/', { resolveHost: fakeResolver(['93.184.216.34', '10.0.0.1']).resolveHost });
    expect(mixed).toMatchObject({ ok: false, reason: 'dns-private' });
    const v6 = await validateUrl('https://example.com/', { resolveHost: fakeResolver(['fe80::1']).resolveHost });
    expect(v6).toMatchObject({ ok: false, reason: 'dns-private' });
  });

  it('uses the default resolver for all answers, without network, and rejects a private one', async () => {
    vi.mocked(lookup).mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ] as never);
    const r = await validateUrl('https://example.com/');
    expect(lookup).toHaveBeenLastCalledWith('example.com', { all: true });
    expect(r).toMatchObject({ ok: false, reason: 'dns-private', fetch_url: null });
    vi.mocked(lookup).mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }] as never);
    expect(await validateUrl('https://example.com/')).toMatchObject({ ok: true, fetch_url: 'https://example.com/' });
  });

  it('accepts a name whose answers are public IPv4 and public IPv6', async () => {
    const r = await validateUrl('https://example.com/', { resolveHost: fakeResolver(['93.184.216.34', '2606:4700:4700::1111']).resolveHost });
    expect(r).toMatchObject({ ok: true, reason: null, fetch_url: 'https://example.com/' });
  });

  it('fails closed when the lookup throws or answers nothing', async () => {
    const failing = await validateUrl('https://example.com/', {
      resolveHost: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(failing).toMatchObject({ ok: false, reason: 'dns-failed' });
    const empty = await validateUrl('https://example.com/', { resolveHost: fakeResolver([]).resolveHost });
    expect(empty).toMatchObject({ ok: false, reason: 'dns-failed' });
  });

  it('rejects a name without a dot and the GCP metadata host without a lookup', async () => {
    const single = await validateUrl('https://intranet/', { resolveHost: noLookup });
    expect(single).toMatchObject({ ok: false, reason: 'single-label-host' });
    const meta = await validateUrl('https://metadata.google.internal/computeMetadata/v1/', { resolveHost: noLookup });
    expect(meta).toMatchObject({ ok: false, reason: 'metadata-host' });
  });

  it('maps an X or Twitter status URL to FxTwitter without a lookup', async () => {
    for (const url of ['https://x.com/jan/status/123', 'https://twitter.com/jan/status/123', 'https://www.x.com/jan/status/123']) {
      const r = await validateUrl(url, { resolveHost: noLookup });
      expect(r, url).toMatchObject({ url, ok: true, fetch_url: 'https://api.fxtwitter.com/jan/status/123' });
    }
  });

  it('treats lookalike hosts and X URLs without a status as ordinary names', async () => {
    const lookalike = await validateUrl('https://x.com.evil.example/jan/status/123', { resolveHost: fakeResolver(PUBLIC_ANSWER).resolveHost });
    expect(lookalike).toMatchObject({ ok: true, fetch_url: 'https://x.com.evil.example/jan/status/123' });
    const profile = await validateUrl('https://x.com/jan', { resolveHost: fakeResolver(PUBLIC_ANSWER).resolveHost });
    expect(profile).toMatchObject({ ok: true, fetch_url: 'https://x.com/jan' });
  });

  it('limits the URL length to 2000 characters', async () => {
    const atLimit = `https://example.com/${'a'.repeat(1980)}`;
    expect(atLimit.length).toBe(2000);
    expect(await validateUrl(atLimit, { resolveHost: fakeResolver(PUBLIC_ANSWER).resolveHost })).toMatchObject({ ok: true });
    const over = `https://example.com/${'a'.repeat(1981)}`;
    expect(over.length).toBe(2001);
    expect(await validateUrl(over, { resolveHost: noLookup })).toMatchObject({ ok: false, reason: 'too-long' });
  });

  it('rejects text that is not a URL', async () => {
    expect(await validateUrl('not a url', { resolveHost: noLookup })).toMatchObject({ ok: false, reason: 'invalid-url' });
  });

  it('validates a list and keeps the input order', async () => {
    const out = await validateUrls(['https://93.184.216.34/', 'http://example.com/'], { resolveHost: noLookup });
    expect(out.map((r) => [r.url, r.ok])).toEqual([
      ['https://93.184.216.34/', true],
      ['http://example.com/', false],
    ]);
  });
});

describe('content-anatomy run directory', () => {
  it('gives a second run in the same second a failing mkdir and keeps the files of the first run', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'anatomy-run-'));
    const stub = mkdtempSync(join(tmpdir(), 'anatomy-date-'));
    try {
      // A fixed clock makes two runs share one timestamp.
      writeFileSync(join(stub, 'date'), '#!/bin/sh\necho 2026-12-22-120000\n');
      chmodSync(join(stub, 'date'), 0o755);
      const skillText = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf-8');
      const command = skillText.split('\n').find((line) => line.startsWith('mkdir -p .omc/content-anatomy'));
      expect(command).toContain('$(date +%F-%H%M%S)');
      const env = { PATH: `${stub}:${process.env.PATH ?? ''}` };
      const first = spawnSync('bash', ['-c', command as string], { cwd, encoding: 'utf8', env });
      expect(first.status).toBe(0);
      const runDir = join(cwd, first.stdout.trim());
      writeFileSync(join(runDir, 'content-anatomy.md'), 'first run');
      const second = spawnSync('bash', ['-c', command as string], { cwd, encoding: 'utf8', env });
      expect(second.status).not.toBe(0);
      expect(readFileSync(join(runDir, 'content-anatomy.md'), 'utf-8')).toBe('first run');
      expect(skillText).not.toContain('<YYYY-MM-DD>');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(stub, { recursive: true, force: true });
    }
  });
});

describe('content-anatomy documents the limit of the DNS check', () => {
  it('says in SKILL.md and in the security frame that the DNS check does not stop DNS rebinding', () => {
    expect(readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf-8')).toMatch(/rebinding/i);
    expect(readFileSync(join(SKILL_DIR, 'references', 'security-frame.md'), 'utf-8')).toMatch(/rebinding/i);
  });
});

describe('content-anatomy URL validation command line', () => {
  it('exits 1 with no URL on stdin and with more than five', () => {
    expect(runCli('').status).toBe(1);
    const six = Array.from({ length: 6 }, (_, i) => `https://93.184.216.${i + 1}/`).join('\n');
    const r = runCli(six);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('give 1 to 5 URLs');
  });

  it('prints one JSON record per line of stdin and exits 0', () => {
    const r = runCli('https://93.184.216.34/\nhttp://example.com/\n');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([
      { url: 'https://93.184.216.34/', ok: true, reason: null, fetch_url: 'https://93.184.216.34/' },
      { url: 'http://example.com/', ok: false, reason: 'https-only', fetch_url: null },
    ]);
  });

  it('runs when the script is started through a symbolic link', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anatomy-link-'));
    try {
      const link = join(dir, 'validate-urls.mjs');
      symlinkSync(SCRIPT, link);
      const r = spawnSync(process.execPath, [link], { encoding: 'utf8', input: 'https://93.184.216.34/\n' });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual([{ url: 'https://93.184.216.34/', ok: true, reason: null, fetch_url: 'https://93.184.216.34/' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the documented command on a URL with $(...), quotes, a space and & without executing it', () => {
    // The URL reaches the validator through the file the skill writes, so the shell only sees the path.
    const dir = mkdtempSync(join(tmpdir(), 'anatomy-urls-'));
    try {
      const marker = join(dir, 'ran');
      const hostile = `https://93.184.216.34/a$(touch ${marker})"b c&d`;
      writeFileSync(join(dir, 'urls.txt'), `${hostile}\n`);
      const skillText = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf-8');
      const command = skillText.split('\n').find((line) => line.startsWith('for H in '));
      expect(command).toBeDefined();
      const shell = (command as string).split('<run>').join(dir);
      const r = spawnSync('bash', ['-c', shell], {
        encoding: 'utf8',
        env: { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, CLAUDE_SKILL_DIR: SKILL_DIR },
      });
      expect(r.status).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(JSON.parse(r.stdout)).toEqual([{ url: hostile, ok: true, reason: null, fetch_url: new URL(hostile).href }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
