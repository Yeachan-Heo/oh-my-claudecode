import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoMemoryDir, autoMemoryProjectOf } from '../../../../scripts/lib/auto-memory-store.mjs';
import { writeDisciplineConfig } from '../../../../scripts/lib/discipline.mjs';
import { loadSecretsHelper } from '../../../notifications/secrets-helper.js';
import { checkMet, missingNeeds, type NeedContext } from '../needs.js';
import { READERS, type Reader } from '../readers.js';
import type { ReaderName } from '../types.js';

// The no-process test spies on the child_process module the panel code imports; the helper is also checked by its marker file.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(actual.spawn),
    spawnSync: vi.fn(actual.spawnSync),
    execFile: vi.fn(actual.execFile),
    execFileSync: vi.fn(actual.execFileSync),
  };
});

function reader(name: ReaderName): Reader {
  const read = READERS[name];
  if (read === undefined) throw new Error(`no reader ${name}`);
  return read;
}

let root: string;
let claudeDir: string;
let home: string;
let cwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fp-readers-'));
  claudeDir = join(root, 'claude');
  home = join(root, 'home');
  cwd = join(root, 'project');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const configFile = () => join(claudeDir, '.omc-config.json');
const writeConfig = (value: unknown) => writeFileSync(configFile(), JSON.stringify(value));
const readCtx = (env: NodeJS.ProcessEnv = {}) => ({ env, cwd, home });

describe('READERS: on, off and unset', () => {
  it('DISCIPLINE reads the switch file in the home directory', () => {
    writeDisciplineConfig(true, home);
    expect(reader('DISCIPLINE')(readCtx())).toEqual({ on: true, source: 'other-file' });
    writeDisciplineConfig(false, home);
    expect(reader('DISCIPLINE')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('DISCIPLINE is off when no switch file exists', () => {
    expect(reader('DISCIPLINE')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('AUTO_MEMORY follows the consent given for this project', () => {
    const project = autoMemoryProjectOf(cwd);
    const name = basename(autoMemoryDir(root, project));
    const consent = join(claudeDir, '.omc', 'auto-memory-consent.json');
    mkdirSync(join(claudeDir, '.omc'), { recursive: true });
    writeFileSync(consent, JSON.stringify({ [name]: true }));
    expect(reader('AUTO_MEMORY')(readCtx())).toEqual({ on: true, source: 'other-file' });
    writeFileSync(consent, JSON.stringify({ [name]: false }));
    expect(reader('AUTO_MEMORY')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('AUTO_MEMORY is off when no consent file exists', () => {
    expect(reader('AUTO_MEMORY')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('AUTO_CHECK is on with a repository entry in the config file', () => {
    writeConfig({ autoCheck: { repos: { '/some/repo': { lint: true } } } });
    expect(reader('AUTO_CHECK')(readCtx())).toEqual({ on: true, source: 'config-file' });
  });

  it('AUTO_CHECK is off with an empty repository list', () => {
    writeConfig({ autoCheck: { repos: {} } });
    expect(reader('AUTO_CHECK')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('AUTO_CHECK is off when the config file is absent', () => {
    expect(reader('AUTO_CHECK')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('AUTO_CHECKPOINT is on inside a git repository', () => {
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(reader('AUTO_CHECKPOINT')({ env: {}, cwd: repo, home })).toEqual({ on: true, source: 'default' });
  });

  it('AUTO_CHECKPOINT is off outside a repository when the switch is not set', () => {
    expect(reader('AUTO_CHECKPOINT')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('REPLY_ENABLED follows notifications.reply.enabled in the config file', () => {
    writeConfig({ notifications: { reply: { enabled: true } } });
    expect(reader('REPLY_ENABLED')(readCtx())).toEqual({ on: true, source: 'config-file' });
    writeConfig({ notifications: { reply: { enabled: false } } });
    expect(reader('REPLY_ENABLED')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('REPLY_ENABLED is off when the config file is absent', () => {
    expect(reader('REPLY_ENABLED')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('HOMEASSISTANT is on when the channel source list names it', () => {
    expect(reader('HOMEASSISTANT')(readCtx({ OMC_CHANNEL_SOURCES: 'inbox,homeassistant' }))).toEqual({
      on: true,
      source: 'shell',
    });
    expect(reader('HOMEASSISTANT')(readCtx({ OMC_ENABLE_TOOLS: 'homeassistant' }))).toEqual({ on: true, source: 'shell' });
  });

  it('HOMEASSISTANT is off when no list names it', () => {
    expect(reader('HOMEASSISTANT')(readCtx({ OMC_CHANNEL_SOURCES: 'inbox' }))).toEqual({ on: false, source: 'default' });
  });

  it('HOMEASSISTANT is off when neither list is set', () => {
    expect(reader('HOMEASSISTANT')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  // The reader never sees OMC_GIT_GUARDRAILS (the panel removes the switch variable), and the unattended run it stands for
  // is found per session. So from the panel the answer is always null: the feature's `whenUnset` (depends) is shown.
  it('GIT_GUARDRAILS answers null (cannot tell) when the switch is absent, as it always is from the panel', () => {
    expect(reader('GIT_GUARDRAILS')(readCtx())).toBeNull();
    expect(reader('GIT_GUARDRAILS')(readCtx({ OMC_PRESERVE_DIRTY: 'require' }))).toBeNull();
  });

  it('GIT_GUARDRAILS maps a switch value it is given to on and off', () => {
    expect(reader('GIT_GUARDRAILS')(readCtx({ OMC_GIT_GUARDRAILS: '1' }))).toEqual({ on: true, source: 'shell' });
    expect(reader('GIT_GUARDRAILS')(readCtx({ OMC_GIT_GUARDRAILS: '0' }))).toEqual({ on: false, source: 'default' });
  });
});

describe('checks without a process', () => {
  const profileFile = () => join(root, 'providers.jsonc');

  function writeProfile(vision: boolean): void {
    const keyFile = join(root, 'fake.key');
    writeFileSync(keyFile, 'test-key\n', { mode: 0o600 });
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: {
          baseUrl: 'https://llm.acme.example/anthropic',
          apiKey: { file: keyFile },
          shimNames: [],
          stateDir: join(root, 'state'),
          models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
          extraModels: { v: { id: 'acme-vision', vision, agent: false } },
          modelIdPrefixes: ['acme-'],
          roles: ['executor'],
          limits: { maxSessions: 6 },
        },
      },
    };
    writeFileSync(profileFile(), `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  }

  it('telegram-token is met by a token in the config file', () => {
    writeConfig({ notifications: { enabled: true, telegram: { enabled: true, botToken: '123:abc', chatId: '42' } } });
    expect(checkMet('telegram-token', { PATH: '' })).toBe(true);
  });

  it('telegram-token is not met with no token, and the helper is off', () => {
    writeConfig({});
    expect(checkMet('telegram-token', { PATH: '' })).toBe(false);
  });

  it('telegram-token is not checked when the helper could hold the token', () => {
    writeConfig({});
    expect(checkMet('telegram-token', { PATH: '', OMC_SECRETS_HELPER: '1' })).toBeNull();
  });

  it('vision-model is met by a vision model in the provider profile', () => {
    writeProfile(true);
    expect(checkMet('vision-model', { OMC_PROVIDER_PROFILES_FILE: profileFile() })).toBe(true);
    expect(checkMet('vision-model', { OMC_PROVIDER_PROFILES_FILE: profileFile(), OMC_VISION_MODEL: 'v' })).toBe(true);
  });

  it('vision-model is not met when the profile has no vision model, or OMC_VISION_MODEL names another model', () => {
    writeProfile(false);
    expect(checkMet('vision-model', { OMC_PROVIDER_PROFILES_FILE: profileFile() })).toBe(false);
    writeProfile(true);
    expect(checkMet('vision-model', { OMC_PROVIDER_PROFILES_FILE: profileFile(), OMC_VISION_MODEL: 'missing' })).toBe(false);
  });

  it('vision-model is not met when no provider profile file exists', () => {
    expect(checkMet('vision-model', { OMC_PROVIDER_PROFILES_FILE: join(root, 'absent.jsonc') })).toBe(false);
  });

  it('media-provider is met by a model with its key, or by a command', () => {
    writeConfig({ media: { models: { video: { fal: 'fal-model' } } } });
    expect(checkMet('media-provider', { FAL_KEY: 'key' })).toBe(true);
    writeConfig({ media: { models: { music: { command: ['make-music'] } } } });
    expect(checkMet('media-provider', {})).toBe(true);
  });

  it('media-provider is not met by a model without its key, and not met with no config', () => {
    writeConfig({ media: { models: { video: { fal: 'fal-model' } } } });
    expect(checkMet('media-provider', {})).toBe(false);
    rmSync(configFile());
    expect(checkMet('media-provider', { FAL_KEY: 'key' })).toBe(false);
  });

  it('a missing check reports its sentence, and a not-checked one says so', () => {
    const context: NeedContext = {
      valueOf: () => undefined,
      processEnv: { PATH: '', OMC_SECRETS_HELPER: '1' },
      featureOn: () => false,
      config: () => ({ ok: true, present: false }) as never,
    };
    writeConfig({});
    expect(missingNeeds([{ kind: 'check', name: 'telegram-token' }], context)).toEqual([
      'Not checked by the panel: Add a Telegram bot token to the notification settings.',
    ]);
  });
});

describe('the secrets helper is never started by the panel', () => {
  it('runs no helper process with OMC_SECRETS_HELPER=1, while the helper itself does run', async () => {
    const marker = join(root, 'helper-ran.txt');
    writeConfig({
      secrets: { command: [process.execPath, '-e', "require('fs').writeFileSync(process.env.OMC_TEST_MARKER, 'ran')"] },
    });
    vi.stubEnv('OMC_SECRETS_HELPER', '1');
    vi.stubEnv('OMC_TEST_MARKER', marker);
    const env = { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: claudeDir, OMC_SECRETS_HELPER: '1', OMC_TEST_MARKER: marker };
    const context: NeedContext = {
      valueOf: () => undefined,
      processEnv: env,
      featureOn: () => false,
      config: () => ({ ok: true, present: false }) as never,
    };

    expect(checkMet('telegram-token', env)).toBeNull();
    expect(missingNeeds([{ kind: 'check', name: 'telegram-token' }], context)).toHaveLength(1);
    expect(reader('REPLY_ENABLED')({ env, cwd, home })).toEqual({ on: false, source: 'default' });
    expect(reader('HOMEASSISTANT')({ env, cwd, home })).toEqual({ on: false, source: 'default' });
    expect(reader('GIT_GUARDRAILS')({ env, cwd, home })).toBeNull();

    expect(existsSync(marker)).toBe(false);
    const { spawn, spawnSync, execFile, execFileSync } = await import('node:child_process');
    for (const spy of [spawn, spawnSync, execFile, execFileSync]) expect(vi.mocked(spy)).not.toHaveBeenCalled();

    // Control: the helper does run when it is called, so the marker proves the absence above.
    loadSecretsHelper(10_000);
    expect(existsSync(marker)).toBe(true);
  });
});
