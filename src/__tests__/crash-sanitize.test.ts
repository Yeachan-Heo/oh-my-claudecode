import { hostname } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

import { CRASH_RULES, sanitizeCrashText } from '../../scripts/lib/crash-sanitize.mjs';

const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF';
const EMAIL = 'jan@example.com';
const HEX40 = '0123456789abcdef0123456789abcdef01234567';
const WITHOUT_PATH_RULE = CRASH_RULES.filter((rule) => rule !== 'absolute-path');
// A UNC share as the text holds it: two backslashes, a server, one backslash, a share.
const UNC = '\\\\fileserver\\share';

describe('sanitizeCrashText', () => {
  it('removes a home path, an API key and an e-mail address, and returns text, not a refusal', () => {
    const result = sanitizeCrashText(`failed at /home/jan/projekt/x.js with ${KEY} for ${EMAIL}`, { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).not.toContain('/home/jan/projekt/x.js');
    expect(result.text).not.toContain(KEY);
    expect(result.text).not.toContain(EMAIL);
  });

  it('masks a 40-character hex string as *** and returns text, not a refusal', () => {
    const result = sanitizeCrashText(`commit ${HEX40} in the log`, { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).not.toContain(HEX40);
    expect(result.text).toContain('***');
  });

  it('masks the credential of an Authorization: Bot header, which the crash report and the relay both carry', () => {
    // A bot token has dots and is shorter than the residue scan's long-run rule, so only the Jev header mask removes it.
    const result = sanitizeCrashText('message: Authorization: Bot NTA1MjM4NTkz.mfa.AbCdEfGhIjKlMnOpQrStUvWx', { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).toBe('message: Authorization: ***');
    expect(result.text).not.toContain('NTA1MjM4NTkz');
  });

  it('refuses when a Windows absolute path survives because the path rule is off', () => {
    const result = sanitizeCrashText('stack at C:\\Users\\jan\\x.js:3', { env: {}, rules: WITHOUT_PATH_RULE });
    expect(result.refused).toBe(true);
    if (!result.refused) return;
    expect(result.reason).toMatch(/path/i);
  });

  it('removes a path listed in OMC_JEV_COMPACT_PRIVATE_PATHS from the result', () => {
    // With the path rule off only the private-path mask can hide the path: without it the residue scan refuses.
    const result = sanitizeCrashText('open /srv/client-secret-dir/file.txt now', {
      env: { OMC_JEV_COMPACT_PRIVATE_PATHS: '/srv/client-secret-dir' },
      rules: WITHOUT_PATH_RULE,
    });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).toContain('[private path]');
    expect(result.text).not.toContain('client-secret-dir');
  });

  it('removes a file:// frame path, posix and Windows forms, or refuses the text', () => {
    for (const input of ['at file:///opt/x/y.mjs:10', 'at file:///C:/Users/jan/x.mjs:10']) {
      const result = sanitizeCrashText(input, { env: {} });
      expect(result.refused || !/opt\/x|Users|jan/.test(result.text), input).toBe(true);
    }
  });

  it('removes a Windows path written with forward slashes, or refuses the text', () => {
    const result = sanitizeCrashText('stack at C:/Users/jan/x.js:3', { env: {} });
    expect(result.refused || !/Users|jan/.test(result.text)).toBe(true);
  });

  it('replaces the home directory written with forward slashes, and the path under it', () => {
    vi.stubEnv('HOME', 'C:\\Users\\jan');
    try {
      const result = sanitizeCrashText('at C:/Users/jan/projekt/x.js', { env: {} });
      expect(result.refused).toBe(false);
      if (result.refused) return;
      expect(result.text).toBe('at [path]');
      expect(result.text).not.toContain('jan');
      expect(result.text).not.toContain('projekt');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('leaves no project directory name of a path under the home directory', () => {
    vi.stubEnv('HOME', '/home/jan');
    try {
      const result = sanitizeCrashText("ENOENT: open '/home/jan/clients/acme-secret/app/hook.json'", { env: {} });
      expect(result.refused || !/acme-secret|clients/.test(result.text)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('removes the path of a tilde form that a user or a shell wrote', () => {
    const result = sanitizeCrashText('open ~/clients/acme-secret/app/hook.json now', { env: {} });
    expect(result.refused || !/acme-secret/.test(result.text)).toBe(true);
  });

  it('replaces a bare host name after a resolver or connection error', () => {
    for (const input of ['getaddrinfo ENOTFOUND git.acme-corp.com', 'connect ECONNREFUSED db.acme.com:5432']) {
      const result = sanitizeCrashText(input, { env: {} });
      expect(result.refused || !/acme/.test(result.text), input).toBe(true);
    }
  });

  it('replaces an absolute path after a JSON escape letter, a redirect or a -I flag', () => {
    for (const input of [
      '{"error":"boom\\n/srv/customer-x/run.sh failed"}',
      'cat log >/srv/customer-x/out.log',
      'cc -I/srv/customer-x/include main.c',
    ]) {
      const result = sanitizeCrashText(input, { env: {} });
      expect(result.refused || !result.text.includes('customer-x'), input).toBe(true);
    }
  });

  it('replaces an absolute path with [path] wherever it starts a token, not only after a space', () => {
    for (const [input, leaked] of [
      ['cwd:/srv/x/a.txt', '/srv/x/a.txt'],
      ['listening on [/srv/app.sock]', '/srv/app.sock'],
      ['{/srv/b/c.json}', '/srv/b/c.json'],
      ['paths,/srv/d/e.txt', '/srv/d/e.txt'],
      ['user@/srv/f/g.txt', '/srv/f/g.txt'],
    ]) {
      const result = sanitizeCrashText(input, { env: {} });
      expect(result.refused || !result.text.includes(leaked), input).toBe(true);
    }
  });

  it('replaces a UNC share with [path]', () => {
    const result = sanitizeCrashText(`open ${UNC}\\jan\\x.txt now`, { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).toBe('open [path] now');
  });

  it('refuses a UNC share when the path rule is off', () => {
    const result = sanitizeCrashText(`open ${UNC} now`, { env: {}, rules: WITHOUT_PATH_RULE });
    expect(result.refused).toBe(true);
  });

  it('replaces an IPv4 address and keeps a timestamp', () => {
    const result = sanitizeCrashText('connect ECONNREFUSED 10.1.2.3:5432 at 2026-12-19T10:20:30Z', { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).toContain('[ip]:5432');
    expect(result.text).not.toContain('10.1.2.3');
    expect(result.text).toContain('10:20:30');
  });

  it('replaces IPv6 addresses in compressed and full form', () => {
    for (const address of ['2a01:4f8:1c1::1', '::1', '2001:db8:0:0:0:0:2:1']) {
      const result = sanitizeCrashText(`connect ${address} failed`, { env: {} });
      expect(result.refused, address).toBe(false);
      if (result.refused) return;
      expect(result.text, address).toBe('connect [ip] failed');
    }
  });

  it('replaces a URL with its host and path', () => {
    const result = sanitizeCrashText('request to https://git.corp.example/api/v4/projects failed', { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).toBe('request to [url] failed');
  });

  it('replaces a host name with the .internal, .lan and .local suffix', () => {
    const result = sanitizeCrashText('ENOTFOUND build-7.corp.internal and nas.home.lan and box.local', { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).not.toMatch(/corp\.internal|home\.lan|box\.local/);
  });

  it('replaces the own host name', () => {
    const own = hostname();
    if (own.length < 3) return;
    const result = sanitizeCrashText(`reached ${own} on port 80`, { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).not.toContain(own);
  });

  it('keeps a time and a C++ scope operator as they are', () => {
    const result = sanitizeCrashText('line 12:30 in std::string::size', { env: {} });
    expect(result.refused).toBe(false);
    if (result.refused) return;
    expect(result.text).toBe('line 12:30 in std::string::size');
  });
});
