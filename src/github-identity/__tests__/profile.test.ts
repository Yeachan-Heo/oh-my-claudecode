/**
 * githubIdentity in .omc-config.json and the environment that gh runs with for it. The gh binary is a stand-in in PATH
 * that logs the GH_CONFIG_DIR and GH_TOKEN it gets; GitHubProvider runs it through execFileSync.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const IS_WINDOWS = process.platform === 'win32';
const TOUCHED_ENV = [
  'PATH',
  'CLAUDE_CONFIG_DIR',
  'GH_CONFIG_DIR',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'OMC_GITHUB_BOT_TOKEN',
  'OMC_SECRETS_HELPER',
  'FAKE_GH_LOG',
] as const;
const savedEnv = new Map<string, string | undefined>(TOUCHED_ENV.map((name) => [name, process.env[name]]));

// The gh stand-in: it logs what the provider passed to it, then prints the JSON that `gh pr view --json` prints.
const FAKE_GH = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({
  args,
  configDir: process.env.GH_CONFIG_DIR ?? null,
  token: process.env.GH_TOKEN ?? null,
}) + '\\n');
process.stdout.write(JSON.stringify({
  title: 't', headRefName: 'h', baseRefName: 'b', body: '', url: 'https://example.test/pr/1', author: { login: 'bot' },
}));
`;

let root: string;
let claudeDir: string;
let logPath: string;

const logged = (): Array<{ args: string[]; configDir: string | null; token: string | null }> =>
  existsSync(logPath)
    ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];

const writeConfig = (value: unknown): void => {
  writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify(value));
};

const botProfile = { profileId: 'bot', kind: 'pat' } as const;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-github-identity-'));
  claudeDir = join(root, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  logPath = join(root, 'gh-calls.log');
  process.env.PATH = `${bin}${delimiter}${savedEnv.get('PATH') ?? ''}`;
  process.env.FAKE_GH_LOG = logPath;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  for (const name of ['GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'OMC_GITHUB_BOT_TOKEN', 'OMC_SECRETS_HELPER']) {
    delete process.env[name];
  }
});

afterEach(() => {
  vi.resetModules();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(IS_WINDOWS)('githubIdentity profile', () => {
  it('reads no profile when the config file is missing or has no githubIdentity key', async () => {
    const { loadGithubProfile } = await import('../profile.js');
    expect(loadGithubProfile(claudeDir)).toBeUndefined();
    writeConfig({ agents: {} });
    expect(loadGithubProfile(claudeDir)).toBeUndefined();
  });

  it('reads a pat profile with its git author', async () => {
    const { loadGithubProfile } = await import('../profile.js');
    writeConfig({ githubIdentity: { ...botProfile, gitAuthor: { name: 'OMC Bot', email: 'bot@example.test' } } });
    expect(loadGithubProfile(claudeDir)).toEqual({
      ...botProfile,
      gitAuthor: { name: 'OMC Bot', email: 'bot@example.test' },
    });
  });

  it('refuses a profile id that is not a plain name, and a key the schema does not know', async () => {
    const { loadGithubProfile } = await import('../profile.js');
    writeConfig({ githubIdentity: { profileId: '../escape', kind: 'pat' } });
    expect(() => loadGithubProfile(claudeDir)).toThrow(/githubIdentity/);
    writeConfig({ githubIdentity: { ...botProfile, repo: 'acme/widgets' } });
    expect(() => loadGithubProfile(claudeDir)).toThrow(/githubIdentity/);
  });

  it('refuses an app-installation profile without its app and installation ids', async () => {
    const { loadGithubProfile } = await import('../profile.js');
    writeConfig({ githubIdentity: { profileId: 'app', kind: 'app-installation' } });
    expect(() => loadGithubProfile(claudeDir)).toThrow(/githubIdentity/);
  });

  it('names the private gh directory after the profile, under the config directory', async () => {
    const { ghConfigDirFor } = await import('../profile.js');
    expect(ghConfigDirFor(botProfile, claudeDir)).toBe(join(claudeDir, '.omc', 'gh', 'bot'));
  });

  it('gives a pat profile its private directory and the bot token from OMC_GITHUB_BOT_TOKEN', async () => {
    const { identityEnv } = await import('../profile.js');
    process.env.OMC_GITHUB_BOT_TOKEN = 'bot-token';
    expect(identityEnv(botProfile, claudeDir)).toEqual({
      GH_CONFIG_DIR: join(claudeDir, '.omc', 'gh', 'bot'),
      GH_TOKEN: 'bot-token',
    });
  });

  it('refuses a pat profile when OMC_GITHUB_BOT_TOKEN is not set', async () => {
    const { identityEnv } = await import('../profile.js');
    expect(() => identityEnv(botProfile, claudeDir)).toThrow(/OMC_GITHUB_BOT_TOKEN/);
  });

  it('gives an oauth profile only its private directory', async () => {
    const { identityEnv } = await import('../profile.js');
    expect(identityEnv({ profileId: 'bot', kind: 'oauth' }, claudeDir)).toEqual({
      GH_CONFIG_DIR: join(claudeDir, '.omc', 'gh', 'bot'),
    });
  });

  it('takes the bot token from the secrets helper when OMC_SECRETS_HELPER is 1', async () => {
    const helper = join(root, 'helper.cjs');
    writeFileSync(helper, `process.stdout.write('OMC_GITHUB_BOT_TOKEN=from-helper\\n');\n`);
    writeConfig({ githubIdentity: botProfile, secrets: { command: [process.execPath, helper] } });
    process.env.OMC_SECRETS_HELPER = '1';
    const { identityEnv } = await import('../profile.js');
    expect(identityEnv(botProfile, claudeDir).GH_TOKEN).toBe('from-helper');
  });

  it('runs gh with the profile directory and token, and an oauth profile does not inherit the caller token', async () => {
    const { GitHubProvider } = await import('../../providers/github.js');
    const { identityEnv, identityProcessEnv } = await import('../profile.js');
    process.env.OMC_GITHUB_BOT_TOKEN = 'bot-token';
    process.env.GH_TOKEN = 'caller-token';

    const bot = new GitHubProvider(identityProcessEnv(botProfile, identityEnv(botProfile, claudeDir)));
    expect(bot.viewPR(1)?.title).toBe('t');
    expect(logged().at(-1)).toEqual({
      args: ['pr', 'view', '1', '--json', 'title,headRefName,baseRefName,body,url,author,isCrossRepository,headRepository,headRepositoryOwner,maintainerCanModify'],
      configDir: join(claudeDir, '.omc', 'gh', 'bot'),
      token: 'bot-token',
    });

    const oauthEnv = identityProcessEnv({ profileId: 'bot', kind: 'oauth' }, identityEnv({ profileId: 'bot', kind: 'oauth' }, claudeDir));
    expect(oauthEnv.GH_TOKEN).toBeUndefined();
  });

  it('no caller token variable reaches a profile run, neither with an empty overlay nor with an oauth profile', async () => {
    const { identityEnv, identityProcessEnv } = await import('../profile.js');
    const names = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
    for (const name of names) process.env[name] = `caller-${name}`;
    const bare = identityProcessEnv(botProfile, {});
    const oauth = identityProcessEnv({ profileId: 'bot', kind: 'oauth' }, identityEnv({ profileId: 'bot', kind: 'oauth' }, claudeDir));
    for (const name of names) {
      expect(bare[name], name).toBeUndefined();
      expect(oauth[name], name).toBeUndefined();
    }
  });

  it('refuses an apiBaseUrl that is not https, loopback included, and accepts https', async () => {
    const { loadGithubProfile } = await import('../profile.js');
    const app = { profileId: 'app', kind: 'app-installation', appId: 1, installationId: 2, permissions: { contents: 'read' } };
    writeConfig({ githubIdentity: { ...app, apiBaseUrl: 'http://ghe.corp/api/v3' } });
    expect(() => loadGithubProfile(claudeDir)).toThrow(/apiBaseUrl must be https/);
    writeConfig({ githubIdentity: { ...app, apiBaseUrl: 'http://127.0.0.1:8080/api/v3' } });
    expect(() => loadGithubProfile(claudeDir)).toThrow(/apiBaseUrl must be https/);
    writeConfig({ githubIdentity: { ...app, apiBaseUrl: 'https://ghe.corp/api/v3' } });
    expect(loadGithubProfile(claudeDir)?.kind).toBe('app-installation');
  });

  it('runs gh with the caller environment when no profile is given', async () => {
    const { GitHubProvider } = await import('../../providers/github.js');
    process.env.GH_CONFIG_DIR = '/caller/gh';
    process.env.GH_TOKEN = 'caller-token';
    new GitHubProvider().viewPR(1);
    expect(logged().at(-1)).toMatchObject({ configDir: '/caller/gh', token: 'caller-token' });
    expect(existsSync(join(claudeDir, '.omc', 'gh'))).toBe(false);
  });
});
