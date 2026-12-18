/* global Buffer, Response */
// Kiro device login with an injected fetch: the device grant, the 0600 token file, and a definitive refresh refusal.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PROVIDER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'provider');
const login = require(join(PROVIDER_DIR, 'provider-kiro-login.cjs'));

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const noSleep = async () => {};

describe('Kiro device login', () => {
  let dir;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-kiro-login-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns the credential after two pending polls, and the codes reach the user only', async () => {
    const tokenAnswers = [reply(400, { error: 'authorization_pending' }), reply(400, { error: 'authorization_pending' }), reply(200, { accessToken: 'access-1', refreshToken: 'refresh-1', expiresIn: 3600 })];
    const calls = [];
    const fetchFn = async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/client/register')) return reply(200, { clientId: 'cid', clientSecret: 'csecret' });
      if (String(url).endsWith('/device_authorization')) return reply(200, { deviceCode: 'dev-1', userCode: 'ABCD-EFGH', verificationUriComplete: 'https://device.example/ABCD', interval: 1, expiresIn: 600 });
      return tokenAnswers.shift();
    };
    const shown = [];
    const credential = await login.loginIdentityCenter({ fetchFn, sleep: noSleep, onCode: (entry) => shown.push(entry) });
    expect(credential.accessToken).toBe('access-1');
    expect(credential.refreshToken).toBe('refresh-1');
    expect(credential.kind).toBe('builder-id');
    expect(calls.filter((url) => url.endsWith('/token'))).toHaveLength(3);
    expect(shown).toEqual([{ userCode: 'ABCD-EFGH', url: 'https://device.example/ABCD' }]);
  });

  it('writes the token file mode 0600', () => {
    const file = join(dir, 'kiro', 'token.json');
    login.saveCredential(file, { accessToken: 'a', refreshToken: 'r' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(login.loadCredential(file).refreshToken).toBe('r');
  });

  it('marks a refused refresh as definitive and names the login command', async () => {
    const file = join(dir, 'refresh.json');
    login.saveCredential(file, { kind: 'identity-center', accessToken: 'a', refreshToken: 'r', clientId: 'c', clientSecret: 's', oidcRegion: 'us-east-1' });
    const fetchFn = async () => reply(400, { error: 'invalid_grant' });
    let caught = null;
    try {
      await login.refreshCredential(file, { fetchFn });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(login.KiroLoginError);
    expect(caught.definitive).toBe(true);
    expect(caught.message).toContain('provider-kiro-login');
  });
});
