import * as childProcess from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoMemoryDir, autoMemoryProjectOf } from '../../../../scripts/lib/auto-memory-store.mjs';
// @ts-expect-error the discipline counts are a standalone hook-safe JavaScript module
import { writeDisciplineConfig } from '../../../../scripts/lib/discipline.mjs';
import { getNotificationConfig } from '../../../notifications/config.js';
import { loadSecretsHelper } from '../../../notifications/secrets-helper.js';
import type { ConfigRead } from '../config-store.js';
import { checkResult, missingNeeds, type NeedContext } from '../needs.js';
import { defaultDeps, loadPanelWith } from '../panel.js';
import { READERS, type Reader, type ReaderLookup } from '../readers.js';
import type { ReaderName, Source } from '../types.js';

// The no-process test spies on the child_process module that the panel code imports. The helper is also checked by its marker file.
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

/** Layers like the panel's: the first layer that sets a variable, with its source. Every value of `values` comes from `source`. */
function layers(values: Record<string, string>, source: Source = 'shell'): ReaderLookup {
  return (name) => (Object.hasOwn(values, name) ? { value: values[name], source } : undefined);
}

let root: string;
let claudeDir: string;
let xdg: string;
let home: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fp-readers-'));
  claudeDir = join(root, 'claude');
  xdg = join(root, 'xdg');
  home = join(root, 'home');
  project = join(root, 'project');
  for (const dir of [claudeDir, xdg, home, project]) mkdirSync(dir, { recursive: true });
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const configFile = () => join(claudeDir, '.omc-config.json');
const writeConfig = (value: unknown) => writeFileSync(configFile(), JSON.stringify(value));

/** A reader context whose layers hold `env` as shell values. */
const readCtx = (env: Record<string, string> = {}, cwd = project) => ({ env, cwd, home, lookup: layers(env) });

/** The check context: the variables are given as the first layer's values. */
function checkCtx(env: Record<string, string>, cwd = project): NeedContext {
  return {
    envValue: (name) => env[name],
    processEnv: { PATH: '', ...env },
    cwd,
    featureOn: () => false,
    config: () => ({ ok: true, present: false }) as ConfigRead,
  };
}

/** Every file under a directory, sorted. Used to show that a read wrote nothing. */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? listFiles(path) : [path];
    })
    .sort();
}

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
    const name = basename(autoMemoryDir(root, autoMemoryProjectOf(project)));
    mkdirSync(join(claudeDir, '.omc'), { recursive: true });
    const consent = join(claudeDir, '.omc', 'auto-memory-consent.json');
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
    expect(reader('AUTO_CHECKPOINT')(readCtx({}, repo))).toEqual({ on: true, source: 'default' });
  });

  it('AUTO_CHECKPOINT is off when the switch says 0, even inside a repository', () => {
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    expect(reader('AUTO_CHECKPOINT')(readCtx({ OMC_AUTO_CHECKPOINT: '0' }, repo))).toEqual({ on: false, source: 'default' });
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

  it('HOMEASSISTANT is on through a list that names it, and the source is the layer of that list', () => {
    expect(reader('HOMEASSISTANT')({ ...readCtx(), lookup: layers({ OMC_CHANNEL_SOURCES: 'inbox,homeassistant' }, 'shell') })).toEqual({
      on: true,
      source: 'shell',
    });
    expect(reader('HOMEASSISTANT')({ ...readCtx(), lookup: layers({ OMC_ENABLE_TOOLS: 'homeassistant' }, 'project') })).toEqual({
      on: true,
      source: 'project',
    });
  });

  it('HOMEASSISTANT names the settings file as its source when the list is set there, not the shell', () => {
    const ctx = { ...readCtx(), lookup: layers({ OMC_ENABLE_TOOLS: 'homeassistant' }, 'settings') };
    expect(reader('HOMEASSISTANT')(ctx)).toEqual({ on: true, source: 'settings' });
  });

  it('HOMEASSISTANT takes the first list in order when both name it', () => {
    const ctx = {
      ...readCtx(),
      lookup: (name: string) =>
        name === 'OMC_ENABLE_TOOLS'
          ? { value: 'homeassistant', source: 'settings' as const }
          : { value: 'homeassistant', source: 'shell' as const },
    };
    expect(reader('HOMEASSISTANT')(ctx)).toEqual({ on: true, source: 'settings' });
  });

  it('HOMEASSISTANT is off when a list is set but does not name it', () => {
    expect(reader('HOMEASSISTANT')({ ...readCtx(), lookup: layers({ OMC_CHANNEL_SOURCES: 'inbox' }) })).toEqual({
      on: false,
      source: 'default',
    });
  });

  it('HOMEASSISTANT is off when no list is set', () => {
    expect(reader('HOMEASSISTANT')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('HOMEASSISTANT_TOOLS is on only for OMC_HOMEASSISTANT=1, and the source is the layer of that value', () => {
    expect(reader('HOMEASSISTANT_TOOLS')({ ...readCtx(), lookup: layers({ OMC_HOMEASSISTANT: '1' }, 'settings') })).toEqual({
      on: true,
      source: 'settings',
    });
  });

  it('HOMEASSISTANT_TOOLS is off for 0, for another value, for a list that names homeassistant, and when nothing is set', () => {
    expect(reader('HOMEASSISTANT_TOOLS')(readCtx({ OMC_HOMEASSISTANT: '0' }))).toEqual({ on: false, source: 'shell' });
    expect(reader('HOMEASSISTANT_TOOLS')(readCtx({ OMC_HOMEASSISTANT: 'true' }))).toEqual({ on: false, source: 'shell' });
    expect(
      reader('HOMEASSISTANT_TOOLS')(readCtx({ OMC_CHANNEL_SOURCES: 'homeassistant', OMC_ENABLE_TOOLS: 'homeassistant' })),
    ).toEqual({ on: false, source: 'default' });
    expect(reader('HOMEASSISTANT_TOOLS')(readCtx())).toEqual({ on: false, source: 'default' });
  });

  it('the panel has no reader for the budget or the git guard: their whenUnset state is shown', () => {
    expect(READERS).not.toHaveProperty('BUDGET_ENFORCE');
    expect(READERS).not.toHaveProperty('GIT_GUARDRAILS');
  });
});

describe('checks: met, not met, and not checked', () => {
  it('telegram-token is met by a token in the config file', () => {
    writeConfig({ notifications: { enabled: true, telegram: { enabled: true, botToken: '123:abc', chatId: '42' } } });
    expect(checkResult('telegram-token', checkCtx({})).met).toBe(true);
  });

  it('telegram-token is not met with no token, and the helper is off', () => {
    writeConfig({});
    expect(checkResult('telegram-token', checkCtx({})).met).toBe(false);
  });

  it('telegram-token is not checked when the helper could hold the token', () => {
    writeConfig({});
    expect(checkResult('telegram-token', checkCtx({ OMC_SECRETS_HELPER: '1' })).met).toBeNull();
  });

  it('vision-model is met by a vision model in the provider profile', () => {
    const file = writeProfile(root, { vision: true });
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: file })).met).toBe(true);
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: file, OMC_VISION_MODEL: 'v' })).met).toBe(true);
  });

  it('vision-model is not met when the profile has no vision model, or OMC_VISION_MODEL names another model', () => {
    const file = writeProfile(root, { vision: false });
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: file })).met).toBe(false);
    const withVision = writeProfile(root, { vision: true });
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: withVision, OMC_VISION_MODEL: 'missing' })).met).toBe(false);
  });

  it('vision-model is not met when no provider profile file exists', () => {
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: join(root, 'absent.jsonc') })).met).toBe(false);
  });

  it('vision-model reads the extraModels of a profile that extends a catalog provider, and writes nothing', () => {
    writeCatalog(root);
    const withVision = writeProfile(root, { vision: true, extends: 'catalog:acme' });
    const withoutVision = writeProfile(root, { vision: false, extends: 'catalog:acme' });
    const before = listFiles(root);
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: withVision })).met).toBe(true);
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: withoutVision })).met).toBe(false);
    expect(listFiles(root)).toEqual(before);
    expect(existsSync(join(root, 'state', 'catalog', 'pins.json'))).toBe(false);
  });

  it('vision-model is not checked for a profile without a model id for opus, which loadProfile rejects', () => {
    const file = join(root, 'no-opus.jsonc');
    const profile = {
      baseUrl: 'https://llm.acme.example/anthropic',
      models: { sonnet: { id: 'acme-large' } },
      extraModels: { v: { id: 'acme-vision', vision: true } },
    };
    writeFileSync(file, JSON.stringify({ defaultProfile: 'acme', profiles: { acme: profile } }));
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: file })).met).toBeNull();
  });

  it('vision-model is not checked for a profile whose opus id is blank, which loadProfile rejects', () => {
    const file = join(root, 'blank-opus.jsonc');
    const profile = {
      baseUrl: 'https://llm.acme.example/anthropic',
      models: { opus: { id: ' ' }, sonnet: { id: 'acme-large' } },
      extraModels: { v: { id: 'acme-vision', vision: true } },
    };
    writeFileSync(file, JSON.stringify({ defaultProfile: 'acme', profiles: { acme: profile } }));
    expect(checkResult('vision-model', checkCtx({ OMC_PROVIDER_PROFILES_FILE: file })).met).toBeNull();
  });

  it('media-provider is met by a model with its key, or by a command', () => {
    writeConfig({ media: { models: { video: { fal: 'fal-model' } } } });
    expect(checkResult('media-provider', checkCtx({ FAL_KEY: 'key' })).met).toBe(true);
    writeConfig({ media: { models: { music: { command: ['make-music'] } } } });
    expect(checkResult('media-provider', checkCtx({})).met).toBe(true);
  });

  it('media-provider reads OMC_VIDEO_PROVIDER from the layer that sets it, so letta is met when a project file names it', () => {
    writeConfig({ media: { models: { video: { letta: 'letta-video' } } } });
    const ctx = checkCtx({ LETTA_BASE_URL: 'https://api.letta.example', LETTA_API_KEY: 'letta-test-key' });
    expect(checkResult('media-provider', ctx).met).toBe(false);
    const fromProject = { ...ctx, envValue: (name: string) => (name === 'OMC_VIDEO_PROVIDER' ? 'letta' : ctx.envValue(name)) };
    expect(checkResult('media-provider', fromProject).met).toBe(true);
  });

  it('media-provider is not met by a model without its key, and not met with no config', () => {
    writeConfig({ media: { models: { video: { fal: 'fal-model' } } } });
    expect(checkResult('media-provider', checkCtx({})).met).toBe(false);
    rmSync(configFile());
    expect(checkResult('media-provider', checkCtx({ FAL_KEY: 'key' })).met).toBe(false);
  });

  it('browser-found is met by CHROME_PATH when it names an executable file', () => {
    const exe = join(root, 'chrome');
    writeFileSync(exe, '');
    chmodSync(exe, 0o755);
    expect(checkResult('browser-found', checkCtx({ CHROME_PATH: exe, XDG_CONFIG_HOME: xdg })).met).toBe(true);
  });

  it('browser-found is not met by a CHROME_PATH that is not an executable, and says so', () => {
    const result = checkResult('browser-found', checkCtx({ CHROME_PATH: join(root, 'missing'), XDG_CONFIG_HOME: xdg }));
    expect(result.met).toBe(false);
    expect(result.text).toContain('CHROME_PATH');
  });

  it('browser-found for a playwright Firefox profile is met by Playwright Firefox, and says how to install it when missing', () => {
    writeUserBrowserConfig({ omc: { browser: 'firefox', driver: 'playwright' } });
    const cache = join(root, 'pw');
    mkdirSync(join(cache, 'firefox-1234'), { recursive: true });
    expect(checkResult('browser-found', checkCtx({ XDG_CONFIG_HOME: xdg, PLAYWRIGHT_BROWSERS_PATH: cache })).met).toBe(true);

    const empty = join(root, 'empty');
    mkdirSync(empty);
    const missing = checkResult('browser-found', checkCtx({ XDG_CONFIG_HOME: xdg, PLAYWRIGHT_BROWSERS_PATH: empty }));
    expect(missing.met).toBe(false);
    expect(missing.text).toContain('install-browser firefox');
  });

  it('browser-found for a native Firefox profile is met by the executablePath it names, and says how to install Firefox when missing', () => {
    const exe = join(root, 'firefox');
    writeFileSync(exe, '');
    chmodSync(exe, 0o755);
    writeUserBrowserConfig({ omc: { browser: 'firefox', executablePath: exe } });
    expect(checkResult('browser-found', checkCtx({ XDG_CONFIG_HOME: xdg })).met).toBe(true);

    writeUserBrowserConfig({ omc: { browser: 'firefox', executablePath: join(root, 'no-firefox') } });
    const missing = checkResult('browser-found', checkCtx({ XDG_CONFIG_HOME: xdg }));
    expect(missing.met).toBe(false);
    expect(missing.text).toContain('Install Firefox');
    // The native driver starts an installed Firefox: the Playwright install command is not its advice.
    expect(missing.text).not.toContain('install-browser');
  });

  it('browser-found for an attach profile needs no program, so no browser is looked for', () => {
    writeUserBrowserConfig({ omc: { mode: 'attach', cdpUrl: 'http://127.0.0.1:9222' } });
    // CHROME_PATH is invalid: a managed profile would fail on it, an attach profile does not look for a browser.
    expect(checkResult('browser-found', checkCtx({ XDG_CONFIG_HOME: xdg, CHROME_PATH: join(root, 'missing') })).met).toBe(true);
  });

  it('browser-found is not checked when the browser profiles cannot be read', () => {
    mkdirSync(join(xdg, 'claude-omc'), { recursive: true });
    writeFileSync(join(xdg, 'claude-omc', 'config.jsonc'), '{"browser": ');
    expect(checkResult('browser-found', checkCtx({ XDG_CONFIG_HOME: xdg })).met).toBeNull();
  });

  it('telegram-token check does not warn about an unknown OMC_NOTIFY_PROFILE, while the config reader still does', () => {
    writeConfig({ notifications: { enabled: true } });
    vi.stubEnv('OMC_NOTIFY_PROFILE', 'absent-profile');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      checkResult('telegram-token', checkCtx({}));
      expect(warn).not.toHaveBeenCalled();
      // Control: without the quiet option the same profile gives the warning.
      getNotificationConfig('absent-profile', () => ({}));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('a missing check gives its sentence, and a not-checked one says so', () => {
    writeConfig({});
    expect(missingNeeds([{ kind: 'check', name: 'telegram-token' }], checkCtx({ OMC_SECRETS_HELPER: '1' }))).toEqual([
      'Not checked by the panel: Add a Telegram bot token and chat id to the notification settings.',
    ]);
  });
});

describe('a panel load writes no file', () => {
  it('loads with a vision profile that extends a catalog, and a browser profile, and leaves the directory as it was', () => {
    writeCatalog(root);
    const file = writeProfile(root, { vision: true, extends: 'catalog:acme' });
    writeUserBrowserConfig({ omc: { browser: 'firefox' } });
    const before = listFiles(root);
    const env = {
      PATH: process.env.PATH ?? '',
      CLAUDE_CONFIG_DIR: claudeDir,
      XDG_CONFIG_HOME: xdg,
      OMC_PROVIDER_PROFILES_FILE: file,
    };
    loadPanelWith({ ...defaultDeps(), env, cwd: project, home });
    expect(listFiles(root)).toEqual(before);
    expect(existsSync(join(root, 'state', 'catalog', 'pins.json'))).toBe(false);
  });
});

describe('the secrets helper is never started by the panel', () => {
  it('runs no helper process with OMC_SECRETS_HELPER=1, while the helper itself does run', () => {
    const marker = join(root, 'helper-ran.txt');
    writeConfig({
      secrets: { command: [process.execPath, '-e', "require('fs').writeFileSync(process.env.OMC_TEST_MARKER, 'ran')"] },
    });
    vi.stubEnv('OMC_SECRETS_HELPER', '1');
    vi.stubEnv('OMC_TEST_MARKER', marker);
    const env = { PATH: process.env.PATH ?? '', CLAUDE_CONFIG_DIR: claudeDir, OMC_SECRETS_HELPER: '1', OMC_TEST_MARKER: marker };

    expect(checkResult('telegram-token', checkCtx(env)).met).toBeNull();
    expect(reader('REPLY_ENABLED')(readCtx(env))).toEqual({ on: false, source: 'default' });
    expect(reader('HOMEASSISTANT')(readCtx(env))).toEqual({ on: false, source: 'default' });
    expect(existsSync(marker)).toBe(false);

    // The spies keep the calls of the earlier panel load of this file, which reads the project root with this one git call. That call is
    // the only one allowed; any other recorded process fails the test, the helper included.
    const projectRootGit = JSON.stringify(['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel']);
    for (const spy of [childProcess.spawn, childProcess.spawnSync, childProcess.execFile, childProcess.execFileSync]) {
      const calls: unknown[][] = vi.mocked(spy).mock.calls;
      expect(calls.filter(([program, args]) => !(program === 'git' && JSON.stringify(args) === projectRootGit))).toEqual([]);
    }

    // Control: the helper does run when it is called, so the marker above proves the absence.
    loadSecretsHelper(10_000);
    expect(existsSync(marker)).toBe(true);
  });
});

/** The provider profiles file with one profile that has a vision model, or none, or `extends`. Returns its path. */
function writeProfile(dir: string, options: { vision: boolean; extends?: string }): string {
  const keyFile = join(dir, `fake-${options.vision}-${options.extends ?? 'none'}.key`);
  writeFileSync(keyFile, 'test-key\n', { mode: 0o600 });
  const profile: Record<string, unknown> = {
    baseUrl: 'https://llm.acme.example/anthropic',
    apiKey: { file: keyFile },
    shimNames: [],
    stateDir: join(dir, 'state'),
    models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
    extraModels: { v: { id: 'acme-vision', vision: options.vision, agent: false } },
    modelIdPrefixes: ['acme-'],
    roles: ['executor'],
    limits: { maxSessions: 6 },
  };
  if (options.extends !== undefined) profile.extends = options.extends;
  const file = join(dir, `providers-${options.vision}-${options.extends ? 'ext' : 'plain'}.jsonc`);
  writeFileSync(file, `${JSON.stringify({ defaultProfile: 'acme', profiles: { acme: profile } }, null, 2)}\n`, { mode: 0o600 });
  return file;
}

/** A stored provider catalog with the `acme` provider that writeProfile's state directory holds. A profile that extends it pins its host on a load. */
function writeCatalog(dir: string): void {
  mkdirSync(join(dir, 'state', 'catalog'), { recursive: true });
  const catalog = {
    schema: 1,
    providers: { acme: { wireApi: 'anthropic', baseUrl: 'https://llm.acme.example/anthropic', models: [{ id: 'acme-large' }] } },
  };
  writeFileSync(join(dir, 'state', 'catalog', 'providers.json'), JSON.stringify(catalog));
}

/** The user browser config: `browser.profiles` with the given profiles, written where the panel reads it. */
function writeUserBrowserConfig(profiles: Record<string, unknown>): void {
  mkdirSync(join(xdg, 'claude-omc'), { recursive: true });
  writeFileSync(join(xdg, 'claude-omc', 'config.jsonc'), JSON.stringify({ browser: { profiles } }));
}
