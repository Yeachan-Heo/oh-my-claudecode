import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createMemoryEgress, MemoryEgressRefused } from '../../../scripts/lib/memory-egress.mjs';

const REMOTE = 'https://embeddings.example.test/v1/embeddings';
const LOOPBACK = 'http://127.0.0.1:11434/v1/embeddings';
const SWITCH = '{ "security": { "disableExternalLLM": true } }';

type Facts = Parameters<typeof createMemoryEgress>[0];

let base = '';
let home = '';
let elsewhere = '';
let fetchMock: ReturnType<typeof makeFetch>;
let restoreCwd: (() => void) | undefined;
const savedHome = process.env.HOME;
const savedUserProfile = process.env.USERPROFILE;

function makeFetch() {
  return vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1]) => new Response('{}'));
}

function setSwitch(dir: string): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), SWITCH);
}

function clearSwitch(dir: string): void {
  rmSync(join(dir, '.claude', 'omc.jsonc'), { force: true });
}

// The user configuration lives where externalLlmDisabled reads it: APPDATA on Windows, XDG_CONFIG_HOME elsewhere.
function userConfigDir(): string {
  return process.platform === 'win32' ? join(home, 'AppData', 'Roaming') : join(home, '.config');
}

// The user configuration and the environment are fixed here, so no real config of the machine applies.
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { XDG_CONFIG_HOME: join(home, '.config'), APPDATA: join(home, 'AppData', 'Roaming'), ...extra };
}

function facts(overrides: Partial<Facts> = {}): Facts {
  return {
    cwd: elsewhere,
    gitTop: null,
    anchor: elsewhere,
    root: elsewhere,
    memoryRoot: null,
    locationUnknown: false,
    env: env(),
    fetchImpl: fetchMock,
    ...overrides,
  };
}

function newDir(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-egress-')));
  home = join(base, 'home');
  elsewhere = newDir('elsewhere');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);
  restoreCwd = () => cwd.mockRestore();
  fetchMock = makeFetch();
});

afterEach(() => {
  restoreCwd?.();
  restoreCwd = undefined;
  vi.unstubAllGlobals();
  rmSync(base, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
});

describe('memory egress: the switch in each directory', () => {
  it.each(['cwd', 'gitTop', 'anchor', 'root', 'memoryRoot', 'extraDirs'] as const)(
    'refuses a remote request when the switch is set only in the %s directory',
    async slot => {
      const dir = newDir(`switch-${slot}`);
      setSwitch(dir);
      const placed: Record<typeof slot, Partial<Facts>> = {
        cwd: { cwd: dir },
        gitTop: { gitTop: dir },
        anchor: { anchor: dir },
        root: { root: dir },
        memoryRoot: { memoryRoot: dir },
        extraDirs: { extraDirs: [dir] },
      };
      const egress = createMemoryEgress(facts(placed[slot]));

      expect(egress.disabled()).toBe(true);
      await expect(egress.fetch(REMOTE, {}, 'allow')).rejects.toBeInstanceOf(MemoryEgressRefused);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('refuses a remote request when the switch is set in CLAUDE_PROJECT_DIR', async () => {
    const project = newDir('project');
    setSwitch(project);
    const egress = createMemoryEgress(facts({ env: env({ CLAUDE_PROJECT_DIR: project }) }));

    await expect(egress.fetch(REMOTE, {}, 'allow')).rejects.toBeInstanceOf(MemoryEgressRefused);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses when the switch is set in the user configuration', async () => {
    const userConfig = join(userConfigDir(), 'claude-omc');
    mkdirSync(userConfig, { recursive: true });
    writeFileSync(join(userConfig, 'config.jsonc'), SWITCH);
    const egress = createMemoryEgress(facts());

    expect(egress.disabled()).toBe(true);
    await expect(egress.fetch(REMOTE, {}, 'allow')).rejects.toBeInstanceOf(MemoryEgressRefused);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a remote request unchanged when no directory sets the switch', async () => {
    const egress = createMemoryEgress(facts({ gitTop: newDir('clean-top'), memoryRoot: newDir('clean-memory') }));
    const init: NonNullable<Parameters<typeof fetch>[1]> = { method: 'POST' };

    expect(egress.disabled()).toBe(false);
    expect(egress.refuses(REMOTE, 'allow')).toBe(false);
    await egress.fetch(REMOTE, init, 'allow');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toBe(init);
    expect(fetchMock.mock.calls[0][1]?.redirect).toBeUndefined();
  });
});

describe('memory egress: the switch is read at each send (E2)', () => {
  it('refuses a switch written after the object was created, and sends again once it is lifted', async () => {
    const dir = newDir('late-switch');
    const egress = createMemoryEgress(facts({ cwd: dir }));
    await egress.fetch(REMOTE, {}, 'allow');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    setSwitch(dir);
    expect(egress.disabled()).toBe(true);
    await expect(egress.fetch(REMOTE, {}, 'allow')).rejects.toBeInstanceOf(MemoryEgressRefused);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clearSwitch(dir);
    expect(egress.disabled()).toBe(false);
    await egress.fetch(REMOTE, {}, 'allow');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('memory egress: loopback under the switch (E3)', () => {
  it('lets a literal loopback address through with redirects refused', async () => {
    const dir = newDir('loopback');
    setSwitch(dir);
    const egress = createMemoryEgress(facts({ cwd: dir }));

    expect(egress.refuses(LOOPBACK, 'allow')).toBe(false);
    await egress.fetch(LOOPBACK, { method: 'POST' }, 'allow');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'error' });
  });

  it('refuses a remote request even when loopback is allowed', async () => {
    const dir = newDir('remote-under-switch');
    setSwitch(dir);
    const egress = createMemoryEgress(facts({ cwd: dir }));

    expect(egress.refuses(REMOTE, 'allow')).toBe(true);
    await expect(egress.fetch(REMOTE, {}, 'allow')).rejects.toBeInstanceOf(MemoryEgressRefused);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses loopback when the caller does not allow it', async () => {
    const dir = newDir('loopback-refused');
    setSwitch(dir);
    const egress = createMemoryEgress(facts({ cwd: dir }));

    expect(egress.refuses(LOOPBACK, 'refuse')).toBe(true);
    await expect(egress.fetch(LOOPBACK, {}, 'refuse')).rejects.toBeInstanceOf(MemoryEgressRefused);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats localhost and an unparsable address as remote under the switch', async () => {
    const dir = newDir('not-literal');
    setSwitch(dir);
    const egress = createMemoryEgress(facts({ cwd: dir }));

    expect(egress.refuses('http://localhost:11434/v1', 'allow')).toBe(true);
    expect(egress.refuses('not a url', 'allow')).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes the request with no redirect change when the switch is not set', async () => {
    const egress = createMemoryEgress(facts());
    const init: NonNullable<Parameters<typeof fetch>[1]> = {};

    await egress.fetch(LOOPBACK, init, 'refuse');

    expect(fetchMock.mock.calls[0][1]).toBe(init);
  });

  it('reads the global fetch at the time of the send when no fetchImpl is given', async () => {
    const egress = createMemoryEgress(facts({ fetchImpl: undefined }));
    const stub = makeFetch();
    vi.stubGlobal('fetch', stub);

    await egress.fetch(REMOTE, {}, 'allow');

    expect(stub).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('memory egress: unknown location (E4)', () => {
  it('disables sends when locationUnknown is set, with no switch file anywhere', async () => {
    const egress = createMemoryEgress(facts({ locationUnknown: true }));

    expect(egress.disabled()).toBe(true);
    await expect(egress.fetch(REMOTE, {}, 'allow')).rejects.toBeInstanceOf(MemoryEgressRefused);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still lets a loopback address through when locationUnknown is set', async () => {
    const egress = createMemoryEgress(facts({ locationUnknown: true }));

    await egress.fetch(LOOPBACK, {}, 'allow');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });
});
