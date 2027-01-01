/**
 * `omc team hooks` for Codex and Cursor: routing, options, consent, passthrough, and exit codes. The provider functions
 * are fakes, and every provider home is a temporary one. The start tests run a team start against a fake runtime: they
 * check the hook script refresh at start and the Codex hint for a project with no OMC hooks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getGlobalOmcStatePath } from '../../../utils/paths.js';
import { teamCommand } from '../team.js';

const hooksMocks = vi.hoisted(() => ({
  codexHooksStatus: vi.fn(),
  installCodexHooks: vi.fn(),
  removeCodexHooks: vi.fn(),
  installCursorHooks: vi.fn(),
  removeCursorHooks: vi.fn(),
}));

const runtimeV2Mocks = vi.hoisted(() => ({
  isRuntimeV2Enabled: vi.fn(() => true),
  startTeamV2: vi.fn(),
  monitorTeamV2: vi.fn(),
  findActiveTeamsV2: vi.fn(async () => []),
}));

const detectionMocks = vi.hoisted(() => ({
  resolvePreflightBinaryPath: vi.fn(() => ({ path: 'codex' })),
}));

const readlineMock = vi.hoisted(() => ({
  answers: [] as string[],
  questions: [] as string[],
}));

vi.mock('../../../team/provider-hooks.js', () => ({
  codexHooksStatus: hooksMocks.codexHooksStatus,
  installCodexHooks: hooksMocks.installCodexHooks,
  removeCodexHooks: hooksMocks.removeCodexHooks,
  installCursorHooks: hooksMocks.installCursorHooks,
  removeCursorHooks: hooksMocks.removeCursorHooks,
}));

vi.mock('../../../team/runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/runtime-v2.js')>();
  return {
    ...actual,
    isRuntimeV2Enabled: runtimeV2Mocks.isRuntimeV2Enabled,
    startTeamV2: runtimeV2Mocks.startTeamV2,
    monitorTeamV2: runtimeV2Mocks.monitorTeamV2,
    findActiveTeamsV2: runtimeV2Mocks.findActiveTeamsV2,
  };
});

vi.mock('../../../team/cli-detection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/cli-detection.js')>();
  return { ...actual, resolvePreflightBinaryPath: detectionMocks.resolvePreflightBinaryPath };
});

vi.mock('node:readline/promises', () => ({
  createInterface: () => {
    const closeListeners: Array<() => void> = [];
    return {
      question: (question: string) => {
        readlineMock.questions.push(question);
        const answer = readlineMock.answers.shift();
        return answer === undefined ? Promise.reject(new Error('no fake answer')) : Promise.resolve(answer);
      },
      once: (event: string, listener: () => void) => {
        if (event === 'close') closeListeners.push(listener);
      },
      close: () => {
        for (const listener of closeListeners.splice(0)) listener();
      },
    };
  },
}));

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'CODEX_HOME',
  'OMC_TEAM_WORKER_ENV_PASSTHROUGH',
  'OMC_HOME',
  'OMC_RUNTIME_CLI_PATH',
  'OMC_RUNTIME_V2',
] as const;
const PASSTHROUGH_ERROR =
  'Workers get CODEX_HOME from OMC_TEAM_WORKER_ENV_PASSTHROUGH; name the directory with --codex-home <dir>.';

const CODEX_HOOKS_HINT =
  'Codex permission questions are read from the screen. To report them exactly run: omc team hooks install codex';
const USER_HOOKS = `${JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-stop-script', timeout: 10 }] }] } }, null, 2)}\n`;

let savedEnv: Record<string, string | undefined>;
let savedTty: PropertyDescriptor | undefined;
let home: string;
let logs: string[];
let errors: string[];

function setStdinTty(value: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
}

function codexHome(): string {
  return join(home, 'account-codex');
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key): [string, string | undefined] => [key, process.env[key]]));
  savedTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-team-hooks-')));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.CODEX_HOME;
  delete process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH;
  setStdinTty(false);
  logs = [];
  errors = [];
  readlineMock.answers = [];
  readlineMock.questions = [];
  hooksMocks.codexHooksStatus.mockReset();
  hooksMocks.installCodexHooks.mockReset();
  hooksMocks.removeCodexHooks.mockReset();
  hooksMocks.installCursorHooks.mockReset();
  hooksMocks.removeCursorHooks.mockReset();
  runtimeV2Mocks.startTeamV2.mockReset();
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedTty) Object.defineProperty(process.stdin, 'isTTY', savedTty);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  rmSync(home, { recursive: true, force: true });
  process.exitCode = undefined;
});

describe('omc team hooks', () => {
  it('status reports the hooks and does not start a team', async () => {
    hooksMocks.codexHooksStatus.mockResolvedValue({ ok: true, message: 'trusted' });

    await teamCommand(['hooks', 'status', '--codex-home', codexHome()]);

    expect(hooksMocks.codexHooksStatus).toHaveBeenCalledWith({ codexHome: codexHome() });
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
    expect(logs).toEqual(['trusted']);
    expect(process.exitCode).toBeUndefined();
  });

  it('status exits 1 with the reason when the hooks are not trusted', async () => {
    hooksMocks.codexHooksStatus.mockResolvedValue({ ok: false, message: 'untrusted: Stop' });

    await teamCommand(['hooks', 'status', '--codex-home', codexHome()]);

    expect(errors).toEqual(['untrusted: Stop']);
    expect(process.exitCode).toBe(1);
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('status uses ~/.codex by default, not the CODEX_HOME of the leader', async () => {
    process.env.CODEX_HOME = join(home, 'leader-codex');
    hooksMocks.codexHooksStatus.mockResolvedValue({ ok: true, message: 'trusted' });

    await teamCommand(['hooks', 'status']);

    expect(hooksMocks.codexHooksStatus).toHaveBeenCalledWith({ codexHome: join(home, '.codex') });
  });

  it('install without a terminal or --yes writes nothing and exits 1', async () => {
    await teamCommand(['hooks', 'install', 'codex', '--codex-home', codexHome()]);

    expect(hooksMocks.installCodexHooks).not.toHaveBeenCalled();
    expect(readlineMock.questions).toEqual([]);
    expect(errors).toEqual(['Not installed: run this in a terminal or add --yes.']);
    expect(process.exitCode).toBe(1);
  });

  it('install answered n writes nothing and exits 1', async () => {
    setStdinTty(true);
    readlineMock.answers.push('n');

    await teamCommand(['hooks', 'install', 'codex', '--codex-home', codexHome()]);

    expect(readlineMock.questions).toHaveLength(1);
    expect(readlineMock.questions[0]).toContain(`Add OMC status hooks to ${join(codexHome(), 'hooks.json')} and mark them`);
    expect(readlineMock.questions[0]).toContain('[y/N]');
    expect(hooksMocks.installCodexHooks).not.toHaveBeenCalled();
    expect(errors).toEqual(['Not installed.']);
    expect(process.exitCode).toBe(1);
  });

  it('install answered y installs into the Codex home', async () => {
    setStdinTty(true);
    readlineMock.answers.push('y');
    hooksMocks.installCodexHooks.mockResolvedValue({ ok: true, message: 'Codex trusts the OMC status hooks.' });

    await teamCommand(['hooks', 'install', 'codex', '--codex-home', codexHome()]);

    expect(hooksMocks.installCodexHooks).toHaveBeenCalledWith({ codexHome: codexHome() });
    expect(logs).toEqual(['Codex trusts the OMC status hooks.']);
    expect(process.exitCode).toBeUndefined();
  });

  it('install with --yes asks nothing and installs without a terminal', async () => {
    hooksMocks.installCodexHooks.mockResolvedValue({ ok: true, message: 'installed' });

    await teamCommand(['hooks', 'install', 'codex', '--yes', '--codex-home', codexHome()]);

    expect(readlineMock.questions).toEqual([]);
    expect(hooksMocks.installCodexHooks).toHaveBeenCalledWith({ codexHome: codexHome() });
    expect(process.exitCode).toBeUndefined();
  });

  it('install exits 1 with the reason when Codex does not accept the hooks', async () => {
    hooksMocks.installCodexHooks.mockResolvedValue({
      ok: false,
      message: 'Codex did not accept the hooks (timeout); nothing was changed.',
    });

    await teamCommand(['hooks', 'install', 'codex', '--yes', '--codex-home', codexHome()]);

    expect(errors).toEqual(['Codex did not accept the hooks (timeout); nothing was changed.']);
    expect(process.exitCode).toBe(1);
  });

  it('remove removes the hooks from the Codex home and exits 0', async () => {
    hooksMocks.removeCodexHooks.mockReturnValue({ ok: true, message: 'Codex may ask you to review hooks.' });

    await teamCommand(['hooks', 'remove', 'codex', '--codex-home', codexHome()]);

    expect(hooksMocks.removeCodexHooks).toHaveBeenCalledWith({ codexHome: codexHome() });
    expect(logs).toEqual(['Codex may ask you to review hooks.']);
    expect(process.exitCode).toBeUndefined();
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('refuses CODEX_HOME in the worker passthrough without --codex-home, for every action, and changes nothing', async () => {
    process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH = 'ANTHROPIC_API_KEY, CODEX_HOME';

    for (const args of [
      ['hooks', 'status'],
      ['hooks', 'install', 'codex', '--yes'],
      ['hooks', 'remove', 'codex'],
    ]) {
      errors = [];
      process.exitCode = undefined;
      await teamCommand(args);
      expect(errors).toEqual([PASSTHROUGH_ERROR]);
      expect(process.exitCode).toBe(1);
    }

    expect(hooksMocks.codexHooksStatus).not.toHaveBeenCalled();
    expect(hooksMocks.installCodexHooks).not.toHaveBeenCalled();
    expect(hooksMocks.removeCodexHooks).not.toHaveBeenCalled();
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('accepts the passthrough CODEX_HOME when --codex-home names the directory', async () => {
    process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH = 'CODEX_HOME';
    hooksMocks.codexHooksStatus.mockResolvedValue({ ok: true, message: 'trusted' });

    await teamCommand(['hooks', 'status', '--codex-home', codexHome()]);

    expect(hooksMocks.codexHooksStatus).toHaveBeenCalledWith({ codexHome: codexHome() });
    expect(process.exitCode).toBeUndefined();
  });

  it('refuses an unknown provider or option without starting a team', async () => {
    await teamCommand(['hooks', 'install', 'gemini', '--yes']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Usage: omc team hooks install codex');
    expect(errors[0]).toContain('| cursor');
    expect(process.exitCode).toBe(1);

    errors = [];
    process.exitCode = undefined;
    await teamCommand(['hooks', 'status', '--bogus']);
    expect(errors).toEqual(['Unknown option for omc team hooks status: --bogus']);
    expect(process.exitCode).toBe(1);

    expect(hooksMocks.installCodexHooks).not.toHaveBeenCalled();
    expect(hooksMocks.codexHooksStatus).not.toHaveBeenCalled();
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('install cursor --yes installs into ~/.cursor once and starts no team', async () => {
    hooksMocks.installCursorHooks.mockReturnValue({ ok: true, message: 'Installed the OMC status hooks.' });

    await teamCommand(['hooks', 'install', 'cursor', '--yes']);

    expect(hooksMocks.installCursorHooks).toHaveBeenCalledTimes(1);
    expect(hooksMocks.installCursorHooks).toHaveBeenCalledWith({ cursorHome: join(home, '.cursor') });
    expect(hooksMocks.installCodexHooks).not.toHaveBeenCalled();
    expect(logs).toEqual(['Installed the OMC status hooks.']);
    expect(process.exitCode).toBeUndefined();
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('install cursor exits 1 with the reason when the hooks cannot be written', async () => {
    hooksMocks.installCursorHooks.mockReturnValue({ ok: false, message: 'hooks.json is not valid JSON; nothing was changed.' });

    await teamCommand(['hooks', 'install', 'cursor', '--yes']);

    expect(errors).toEqual(['hooks.json is not valid JSON; nothing was changed.']);
    expect(process.exitCode).toBe(1);
  });

  it('remove cursor removes the hooks from ~/.cursor and starts no team', async () => {
    hooksMocks.removeCursorHooks.mockReturnValue({ ok: true, message: 'Removed the OMC status hooks from hooks.json.' });

    await teamCommand(['hooks', 'remove', 'cursor']);

    expect(hooksMocks.removeCursorHooks).toHaveBeenCalledWith({ cursorHome: join(home, '.cursor') });
    expect(logs).toEqual(['Removed the OMC status hooks from hooks.json.']);
    expect(process.exitCode).toBeUndefined();
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('install cursor without a terminal or --yes writes nothing and exits 1', async () => {
    await teamCommand(['hooks', 'install', 'cursor']);

    expect(hooksMocks.installCursorHooks).not.toHaveBeenCalled();
    expect(readlineMock.questions).toEqual([]);
    expect(errors).toEqual(['Not installed: run this in a terminal or add --yes.']);
    expect(process.exitCode).toBe(1);
  });

  it('install cursor answered n writes nothing and exits 1', async () => {
    setStdinTty(true);
    readlineMock.answers.push('n');

    await teamCommand(['hooks', 'install', 'cursor']);

    expect(readlineMock.questions).toEqual([
      `Add OMC status hooks to ${join(home, '.cursor', 'hooks.json')}? They run a small local script in every Cursor session, and it does nothing outside omc team workers. [y/N] `,
    ]);
    expect(hooksMocks.installCursorHooks).not.toHaveBeenCalled();
    expect(errors).toEqual(['Not installed.']);
    expect(process.exitCode).toBe(1);
  });

  it('install cursor refuses --codex-home and writes nothing', async () => {
    await teamCommand(['hooks', 'install', 'cursor', '--yes', '--codex-home', codexHome()]);

    expect(errors).toEqual(['Unknown option for omc team hooks install: --codex-home']);
    expect(process.exitCode).toBe(1);
    expect(hooksMocks.installCursorHooks).not.toHaveBeenCalled();
    expect(runtimeV2Mocks.startTeamV2).not.toHaveBeenCalled();
  });

  it('install cursor works when the worker passthrough names CODEX_HOME', async () => {
    process.env.OMC_TEAM_WORKER_ENV_PASSTHROUGH = 'CODEX_HOME';
    hooksMocks.installCursorHooks.mockReturnValue({ ok: true, message: 'Installed the OMC status hooks.' });

    await teamCommand(['hooks', 'install', 'cursor', '--yes']);

    expect(hooksMocks.installCursorHooks).toHaveBeenCalledWith({ cursorHome: join(home, '.cursor') });
    expect(errors).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });
});

describe('omc team start with a Codex or Cursor worker', () => {
  const originalCwd = process.cwd();
  let project: string;
  let hooksFile: string;
  let hookCopy: string;
  let sourceScript: string;

  function writeSourceScript(text: string): void {
    mkdirSync(dirname(sourceScript), { recursive: true });
    writeFileSync(sourceScript, text);
  }

  function writeHookCopy(text: string): void {
    mkdirSync(dirname(hookCopy), { recursive: true });
    writeFileSync(hookCopy, text);
  }

  beforeEach(() => {
    project = join(home, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
    process.chdir(project);
    process.env.OMC_HOME = join(home, 'omc-home');
    process.env.OMC_RUNTIME_CLI_PATH = join(home, 'bridge', 'runtime-cli.cjs');
    process.env.OMC_RUNTIME_V2 = '1';
    hookCopy = getGlobalOmcStatePath('provider-hooks', 'provider-state-hook.mjs');
    sourceScript = join(home, 'scripts', 'provider-state-hook.mjs');
    hooksFile = join(home, '.codex', 'hooks.json');
    runtimeV2Mocks.isRuntimeV2Enabled.mockReturnValue(true);
    runtimeV2Mocks.findActiveTeamsV2.mockResolvedValue([]);
    runtimeV2Mocks.monitorTeamV2.mockResolvedValue(null);
    runtimeV2Mocks.startTeamV2.mockResolvedValue({
      teamName: 'hook-team',
      sessionName: 'team-session',
      instanceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      config: { worker_count: 1 },
      startupFailures: [],
    });
    detectionMocks.resolvePreflightBinaryPath.mockReturnValue({ path: 'codex' });
  });

  afterEach(() => {
    process.chdir(originalCwd);
  });

  it('refreshes an installed hook script and leaves the user hooks.json as it is', async () => {
    mkdirSync(dirname(hooksFile), { recursive: true });
    writeFileSync(hooksFile, USER_HOOKS);
    writeHookCopy('old script\n');
    writeSourceScript('new script\n');

    await teamCommand(['1:codex', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(readFileSync(hookCopy, 'utf8')).toBe('new script\n');
    expect(readFileSync(hooksFile, 'utf8')).toBe(USER_HOOKS);
    expect(existsSync(`${hooksFile}.omc-backup`)).toBe(false);
    expect(process.exitCode).not.toBe(1);
  });

  it('without an installed copy, a start installs no hook script and creates no hooks.json', async () => {
    writeSourceScript('new script\n');

    await teamCommand(['1:codex', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(existsSync(hookCopy)).toBe(false);
    expect(existsSync(hooksFile)).toBe(false);
  });

  it('a failed refresh is a warning, and the start goes on', async () => {
    writeHookCopy('old script\n');

    await teamCommand(['1:codex', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(errors.some((line) => line.startsWith('warning: the provider hook script was not refreshed'))).toBe(true);
    expect(readFileSync(hookCopy, 'utf8')).toBe('old script\n');
    expect(process.exitCode).not.toBe(1);
  });

  it('names the hook command once per project when no OMC hooks are installed', async () => {
    await teamCommand(['1:codex', 'fix the login bug']);

    expect(errors.filter((line) => line === CODEX_HOOKS_HINT)).toHaveLength(1);
    expect(existsSync(join(project, '.omc', 'state', 'codex-hooks-hint.json'))).toBe(true);

    errors = [];
    await teamCommand(['1:codex', 'fix the login bug']);

    expect(errors.some((line) => line === CODEX_HOOKS_HINT)).toBe(false);
    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(2);
  });

  it('names no hook command when the Codex home already has an OMC hook', async () => {
    mkdirSync(dirname(hooksFile), { recursive: true });
    writeFileSync(
      hooksFile,
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node "${hookCopy}" codex` }] }] } }),
    );

    await teamCommand(['1:codex', 'fix the login bug']);

    expect(errors.some((line) => line === CODEX_HOOKS_HINT)).toBe(false);
  });

  it('a start with a Cursor worker refreshes an installed hook script and names no Codex hook command', async () => {
    writeHookCopy('old script\n');
    writeSourceScript('new script\n');

    await teamCommand(['1:cursor', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(readFileSync(hookCopy, 'utf8')).toBe('new script\n');
    expect(errors.some((line) => line === CODEX_HOOKS_HINT)).toBe(false);
    expect(existsSync(join(project, '.omc', 'state', 'codex-hooks-hint.json'))).toBe(false);
    expect(process.exitCode).not.toBe(1);
  });

  it('a start with a Cursor worker creates no hook script when none is installed', async () => {
    writeSourceScript('new script\n');

    await teamCommand(['1:cursor', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(existsSync(hookCopy)).toBe(false);
  });

  it('a start without a Codex worker refreshes nothing and names no hook command', async () => {
    writeHookCopy('old script\n');
    writeSourceScript('new script\n');

    await teamCommand(['1:claude', 'fix the login bug']);

    expect(runtimeV2Mocks.startTeamV2).toHaveBeenCalledTimes(1);
    expect(readFileSync(hookCopy, 'utf8')).toBe('old script\n');
    expect(errors.some((line) => line === CODEX_HOOKS_HINT)).toBe(false);
  });
});
