import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mintInstallationToken } from '../app-token.js';
import { readIdentity } from '../read-identity.js';

vi.mock('../app-token.js', () => ({ mintInstallationToken: vi.fn(async () => 'minted-token') }));

const APP = { profileId: 'app', kind: 'app-installation', appId: 1, installationId: 2, permissions: { contents: 'read' } };

let root: string;
let claudeDir: string;

const writeConfig = (githubIdentity: unknown): void => {
  writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify({ githubIdentity }));
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-read-identity-'));
  claudeDir = join(root, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
  vi.stubEnv('GH_HOST', '');
  vi.stubEnv('GH_TOKEN', '');
  vi.stubEnv('GITHUB_TOKEN', '');
  vi.stubEnv('GH_CONFIG_DIR', '');
  vi.stubEnv('OMC_SECRETS_HELPER', '');
  vi.stubEnv('OMC_SECRETS_OP', '');
  vi.stubEnv('OMC_GITHUB_APP_PRIVATE_KEY', 'pem-from-test');
  vi.mocked(mintInstallationToken).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('readIdentity', () => {
  const cacheKey = async (): Promise<string | undefined> => (await readIdentity('acme/widgets').auth())?.key;

  it('gives an oauth profile without a token or hosts file no view-cache key', async () => {
    writeConfig({ profileId: 'bot', kind: 'oauth' });
    expect(await cacheKey()).toBeUndefined();
  });

  it('gives two app installations two different view-cache keys', async () => {
    writeConfig(APP);
    const first = await cacheKey();
    writeConfig({ ...APP, installationId: 3 });
    const second = await cacheKey();
    expect(first).toBeDefined();
    expect(second).not.toBe(first);
  });

  it('gives the same app installation on two API hosts two different view-cache keys', async () => {
    writeConfig(APP);
    const github = await cacheKey();
    writeConfig({ ...APP, apiBaseUrl: 'https://ghe.corp/api/v3' });
    expect(await cacheKey()).not.toBe(github);
  });

  it('mints one installation token for each fetch, for the repository it reads', async () => {
    writeConfig(APP);
    const identity = readIdentity('acme/widgets');
    expect((await identity.env()).GH_TOKEN).toBe('minted-token');
    await identity.env();
    expect(vi.mocked(mintInstallationToken)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(mintInstallationToken).mock.calls[0][0]).toMatchObject({ appId: 1, installationId: 2, repo: 'acme/widgets' });
  });

  it('refuses to read as an app profile when its private key is not set', async () => {
    vi.stubEnv('OMC_GITHUB_APP_PRIVATE_KEY', '');
    writeConfig(APP);
    await expect(readIdentity('acme/widgets').env()).rejects.toThrow(/OMC_GITHUB_APP_PRIVATE_KEY is not set/);
    expect(vi.mocked(mintInstallationToken)).not.toHaveBeenCalled();
  });

  it('sends gh to the GitHub Enterprise host of an app profile, so the token and the host match', async () => {
    writeConfig({ ...APP, apiBaseUrl: 'https://ghe.corp/api/v3' });
    const env = await readIdentity('acme/widgets').env();
    expect(env.GH_HOST).toBe('ghe.corp');
    expect(env.GH_ENTERPRISE_TOKEN).toBe('minted-token');
    expect(env.GH_TOKEN).toBeUndefined();
  });

  it('keeps the port of the API base URL in GH_HOST', async () => {
    writeConfig({ ...APP, apiBaseUrl: 'https://ghe.corp:8443/api/v3' });
    expect((await readIdentity('acme/widgets').env()).GH_HOST).toBe('ghe.corp:8443');
  });

  it('refuses an http apiBaseUrl, loopback included, before it mints a token', () => {
    writeConfig({ ...APP, apiBaseUrl: 'http://127.0.0.1:8080/api/v3' });
    expect(() => readIdentity('acme/widgets')).toThrow(/apiBaseUrl must be https/);
    expect(vi.mocked(mintInstallationToken)).not.toHaveBeenCalled();
  });

  it('sets GH_HOST to the tenant host of a ghe.com app profile whose API base URL is on api. of that tenant, with the ghe.com token variable', async () => {
    writeConfig({ ...APP, apiBaseUrl: 'https://api.tenant.ghe.com' });
    const env = await readIdentity('acme/widgets').env();
    expect(env.GH_HOST).toBe('tenant.ghe.com');
    expect(env.GH_TOKEN).toBe('minted-token');
    expect(env.GH_ENTERPRISE_TOKEN).toBeUndefined();
  });

  it('sets GH_HOST to github.com for an app profile on github.com', async () => {
    writeConfig(APP);
    expect((await readIdentity('acme/widgets').env()).GH_HOST).toBe('github.com');
  });

  it('refuses a repository on another host than an app profile, before it mints a token', () => {
    writeConfig(APP);
    expect(() => readIdentity('ghe.corp/acme/widgets')).toThrow(/is on ghe.corp/);
    expect(vi.mocked(mintInstallationToken)).not.toHaveBeenCalled();
  });

  it('refuses github.com for an enterprise app profile, before it mints a token', () => {
    writeConfig({ ...APP, apiBaseUrl: 'https://ghe.corp/api/v3' });
    expect(() => readIdentity('github.com/acme/widgets')).toThrow(/is on github.com/);
    expect(vi.mocked(mintInstallationToken)).not.toHaveBeenCalled();
  });

  it('reads a repository on the enterprise host of an app profile, with the token for that host', async () => {
    writeConfig({ ...APP, apiBaseUrl: 'https://ghe.corp/api/v3' });
    const env = await readIdentity('ghe.corp/acme/widgets').env();
    expect(env.GH_HOST).toBe('ghe.corp');
    expect(vi.mocked(mintInstallationToken).mock.calls[0][0]).toMatchObject({
      repo: 'acme/widgets',
      apiBaseUrl: 'https://ghe.corp/api/v3',
    });
  });

  it('refuses a repository on another host for a pat or oauth profile, before any token is read', () => {
    vi.stubEnv('OMC_GITHUB_BOT_TOKEN', 'bot-token');
    writeConfig({ profileId: 'bot', kind: 'pat' });
    expect(() => readIdentity('evil.example/acme/widgets')).toThrow(/is on evil.example/);
    writeConfig({ profileId: 'bot', kind: 'oauth' });
    expect(() => readIdentity('evil.example/acme/widgets')).toThrow(/is on evil.example/);
    expect(() => readIdentity('github.com/acme/widgets')).not.toThrow();
  });

  it('pins GH_HOST of a pat or oauth profile to github.com, whatever the caller set', async () => {
    vi.stubEnv('GH_HOST', 'tenant.ghe.com');
    writeConfig({ profileId: 'bot', kind: 'oauth' });
    expect((await readIdentity('acme/widgets').env()).GH_HOST).toBe('github.com');
  });
});
