import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { writePhoneConfig } from '../config.js';
import { phonePaths } from '../paths.js';
import { venvPythonOf } from '../process.js';
import { disablePhoneService, enablePhoneService, phoneServiceStatus } from '../service.js';
import { writeSecrets } from '../secrets.js';

vi.mock('../../lib/security-config.js', () => ({ isExternalLLMDisabled: vi.fn(() => false) }));

/*
 * The phone as a systemd user service. Linux runs against a temporary home; `systemctl` and `loginctl` are stand-ins on PATH
 * that record their calls. macOS and Windows refuse every command before anything is read or written.
 */

const TOUCHED_ENV = [
  'HOME',
  'USERPROFILE',
  'PATH',
  'OMC_HOME',
  'OMC_PHONE',
  'OMC_COORDINATOR_MCP_ROOTS',
  'FAKE_LOG',
  'FAKE_UNIT',
  'FAKE_ACTIVE',
  'FAKE_LINGER',
  'FAKE_FAIL',
  'OPENAI_API_KEY',
  'LIVEKIT_API_SECRET',
  'OMC_SECRETS_HELPER',
  'OMC_SECRETS_OP',
  'OMC_CLAUDE_CONFIG_DIR',
] as const;

/** Records each call; a stop also records whether the unit file is still there; FAKE_FAIL makes matching calls fail. */
const SYSTEMCTL = [
  '#!/bin/sh',
  'echo "systemctl $*" >> "$FAKE_LOG"',
  'case "$*" in',
  '  *" stop "*) [ -f "$FAKE_UNIT" ] && echo "unit-present-at-stop" >> "$FAKE_LOG" ;;',
  'esac',
  'case "$*" in',
  '  *"is-active"*) echo "$FAKE_ACTIVE"; [ "$FAKE_ACTIVE" = active ]; exit $? ;;',
  '  *"is-enabled"*) echo enabled; exit 0 ;;',
  'esac',
  'if [ -n "$FAKE_FAIL" ]; then',
  '  case "$*" in *"$FAKE_FAIL"*) echo "fake failure" >&2; exit 1 ;; esac',
  'fi',
  'exit 0',
].join('\n');

const LOGINCTL = ['#!/bin/sh', 'echo "$FAKE_LINGER"', 'exit 0'].join('\n');

let root: string;
let home: string;
let bin: string;
let callLog: string;
let savedEnv: Record<string, string | undefined>;
let savedArgv: string | undefined;
let savedPlatform: PropertyDescriptor | undefined;

const unitPath = (): string => join(home, '.config', 'systemd', 'user', 'omc-phone.service');

function calls(): string[] {
  return existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function fakeProgram(name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `${body}\n`);
  chmodSync(path, 0o755);
}

/** The folder of this package's version with a finished install, as the phone's own tests make it. */
function installPhone(): void {
  const dir = phonePaths(getRuntimePackageVersion()).versionDir as string;
  mkdirSync(join(dir, 'venv', 'bin'), { recursive: true });
  writeFileSync(venvPythonOf(dir), '');
  writeFileSync(join(dir, '.installed'), 'digest\n');
}

/** Makes `omc phone start` look like it runs a voice process, by a pid record of this live test process. */
function recordVoiceRun(): void {
  const paths = phonePaths();
  mkdirSync(paths.runDir, { recursive: true });
  writeFileSync(paths.pidFile, JSON.stringify({ pid: process.pid, start: null, dir: join(root, 'voice') }));
}

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...savedPlatform, value });
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-phone-service-')));
  home = join(root, 'home');
  bin = join(root, 'bin');
  callLog = join(root, 'calls.log');
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, 'nobin'), { recursive: true });
  fakeProgram('systemctl', SYSTEMCTL);
  fakeProgram('loginctl', LOGINCTL);

  savedEnv = Object.fromEntries(TOUCHED_ENV.map((key) => [key, process.env[key]]));
  savedArgv = process.argv[1];
  savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
  process.env.OMC_HOME = join(root, 'omc');
  process.env.OMC_PHONE = '1';
  process.env.FAKE_LOG = callLog;
  process.env.FAKE_UNIT = unitPath();
  process.env.FAKE_ACTIVE = 'inactive';
  process.env.FAKE_LINGER = 'no';
  delete process.env.FAKE_FAIL;
  process.env.OPENAI_API_KEY = 'sk-test-0001';
  process.env.LIVEKIT_API_SECRET = 'lk-test-0001';
  // The program the unit starts must exist, or status reports it as gone; only the stale-program test makes it missing.
  mkdirSync(join(root, 'omc'), { recursive: true });
  writeFileSync(join(root, 'omc', 'cli.js'), '');
  process.argv[1] = join(root, 'omc', 'cli.js');
  vi.mocked(isExternalLLMDisabled).mockReturnValue(false);
});

afterEach(() => {
  if (savedPlatform !== undefined) Object.defineProperty(process, 'platform', savedPlatform);
  for (const key of TOUCHED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  process.argv[1] = savedArgv as string;
  rmSync(root, { recursive: true, force: true });
});

describe.each(['darwin', 'win32'] as const)('phone service on %s', (platform) => {
  it('refuses every command with the way out, and writes nothing', async () => {
    installPhone();
    setPlatform(platform);

    await expect(enablePhoneService()).rejects.toThrow('omc phone start');
    await expect(disablePhoneService()).rejects.toThrow('omc phone start');
    await expect(phoneServiceStatus()).rejects.toThrow('omc phone start');
    expect(existsSync(unitPath())).toBe(false);
    expect(calls()).toEqual([]);
  });
});

describe.runIf(process.platform === 'linux')('phone service on Linux', () => {
  it('writes the unit, reloads systemd, enables it and starts it', async () => {
    installPhone();

    const result = await enablePhoneService();

    expect(result).toEqual({ unit: unitPath(), changed: true, restarting: false, startsAtBoot: false, warning: null });
    const unit = readFileSync(unitPath(), 'utf8');
    expect(unit.split('\n')[0]).toBe('# Installed by omc service');
    expect(unit).toMatch(/^ExecStart=\S.* phone supervise$/m);
    expect(unit).toContain('Environment="OMC_PHONE=1"');
    expect(unit).toContain('KillMode=process');
    expect(unit).toContain('TimeoutStopSec=5470');
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('RestartSec=5');
    expect(unit).toContain('WantedBy=default.target');
    expect(calls()).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable omc-phone.service',
      'systemctl --user start omc-phone.service',
    ]);
  });

  it('runs the node that the PATH names with this same binary, so an upgrade that moves the node keeps the unit valid', async () => {
    installPhone();
    const node = join(bin, basename(process.execPath));
    symlinkSync(process.execPath, node);

    await enablePhoneService();

    const execStart = readFileSync(unitPath(), 'utf8').split('\n').find((line) => line.startsWith('ExecStart='));
    expect(execStart).toBe(`ExecStart=${node} ${process.argv[1]} phone supervise`);
  });

  it('stops the unit from restarting after exit 78, the exit of a supervisor that cannot run', async () => {
    installPhone();

    await enablePhoneService();

    const unit = readFileSync(unitPath(), 'utf8');
    expect(unit).toContain('Restart=always\n');
    expect(unit).toContain('RestartPreventExitStatus=78\n');
  });

  it('carries the secrets switches and the config folder names, which are not secrets, so a restarted service finds its helper and token', async () => {
    installPhone();
    process.env.OMC_SECRETS_HELPER = '1';
    process.env.OMC_SECRETS_OP = '1';
    process.env.OMC_CLAUDE_CONFIG_DIR = '/srv/claude-config';

    await enablePhoneService();

    const unit = readFileSync(unitPath(), 'utf8');
    expect(unit).toContain('Environment="OMC_SECRETS_HELPER=1"');
    expect(unit).toContain('Environment="OMC_SECRETS_OP=1"');
    expect(unit).toContain('Environment="OMC_CLAUDE_CONFIG_DIR=/srv/claude-config"');
  });

  it('warns at install when the incoming calls are on and secrets.env has no PIN', async () => {
    installPhone();
    writePhoneConfig({ incomingCall: true });

    const result = await enablePhoneService();

    expect(result.warning).toContain('secrets.env');
    expect(result.changed).toBe(true);
  });

  it('gives no warning when secrets.env holds the PIN, and keeps the PIN out of the unit', async () => {
    installPhone();
    writePhoneConfig({ incomingCall: true });
    writeSecrets({ OMC_PHONE_INCOMING_PIN: '918273645' });

    const result = await enablePhoneService();

    expect(result.warning).toBeNull();
    expect(readFileSync(unitPath(), 'utf8')).not.toContain('918273645');
  });

  it('carries the coordinator roots the shell sets, so the voice process and its sessions see them', async () => {
    installPhone();
    process.env.OMC_COORDINATOR_MCP_ROOTS = '/srv/projects';

    await enablePhoneService();

    expect(readFileSync(unitPath(), 'utf8')).toContain('Environment="OMC_COORDINATOR_MCP_ROOTS=/srv/projects"');
  });

  it('keeps every key out of the unit', async () => {
    installPhone();

    await enablePhoneService();

    const unit = readFileSync(unitPath(), 'utf8');
    expect(unit).not.toContain('sk-test-0001');
    expect(unit).not.toContain('lk-test-0001');
    expect(unit).not.toContain('OPENAI_API_KEY');
    expect(unit).not.toContain('LIVEKIT_API_SECRET');
  });

  it('enabling again with the same unit only starts it and does not restart', async () => {
    installPhone();
    await enablePhoneService();
    rmSync(callLog, { force: true });

    const result = await enablePhoneService();

    expect(result).toMatchObject({ changed: false, restarting: false });
    expect(calls()).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable omc-phone.service',
      'systemctl --user start omc-phone.service',
    ]);
  });

  it('a changed program path rewrites the unit and asks for a restart that returns at once', async () => {
    installPhone();
    await enablePhoneService();
    process.argv[1] = join(root, 'omc', 'other-cli.js');
    rmSync(callLog, { force: true });

    const result = await enablePhoneService();

    expect(result).toMatchObject({ changed: true, restarting: true });
    expect(readFileSync(unitPath(), 'utf8')).toContain('other-cli.js');
    expect(calls()).toContain('systemctl --user restart --no-block omc-phone.service');
    expect(calls()).not.toContain('systemctl --user start omc-phone.service');
  });

  it('quotes a program path with a space and doubles its %', async () => {
    installPhone();
    const program = join(root, 'dir with space %x', 'cli.js');
    process.argv[1] = program;

    await enablePhoneService();

    const quoted = `"${program.replace(/%/g, '%%')}"`;
    expect(readFileSync(unitPath(), 'utf8')).toContain(`${quoted} phone supervise`);
  });

  it('reports that the service starts at boot when lingering is on', async () => {
    installPhone();
    process.env.FAKE_LINGER = 'yes';

    const result = await enablePhoneService();

    expect(result.startsAtBoot).toBe(true);
  });

  it('refuses a unit that omc did not write, and leaves it and the systemd calls alone', async () => {
    installPhone();
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(unitPath(), '[Unit]\nDescription=written by hand\n');

    await expect(enablePhoneService()).rejects.toThrow('was not written by omc');

    expect(readFileSync(unitPath(), 'utf8')).toBe('[Unit]\nDescription=written by hand\n');
    expect(calls()).toEqual([]);
  });

  it('disables, stops before removing its unit, then removes only its own file', async () => {
    installPhone();
    await enablePhoneService();
    rmSync(callLog, { force: true });

    const result = await disablePhoneService();

    expect(result).toEqual({ unit: unitPath(), removed: true, reason: null });
    expect(existsSync(unitPath())).toBe(false);
    expect(calls()).toEqual([
      'systemctl --user disable omc-phone.service',
      'systemctl --user stop omc-phone.service',
      'unit-present-at-stop',
      'systemctl --user daemon-reload',
    ]);
  });

  it('disable leaves a unit without the OMC marker in place and runs no systemctl', async () => {
    installPhone();
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(unitPath(), '[Unit]\nDescription=written by hand\n');

    const result = await disablePhoneService();

    expect(result).toEqual({ unit: unitPath(), removed: false, reason: 'not written by omc; left as it is' });
    expect(readFileSync(unitPath(), 'utf8')).toBe('[Unit]\nDescription=written by hand\n');
    expect(calls()).toEqual([]);
  });

  it('disable with nothing installed says so and runs no systemctl', async () => {
    const result = await disablePhoneService();

    expect(result).toEqual({ unit: unitPath(), removed: false, reason: 'not installed' });
    expect(calls()).toEqual([]);
  });

  it('a failed enable puts back the unit it had replaced', async () => {
    installPhone();
    await enablePhoneService();
    const first = readFileSync(unitPath(), 'utf8');
    process.argv[1] = join(root, 'omc', 'other-cli.js');
    process.env.FAKE_FAIL = 'enable';

    await expect(enablePhoneService()).rejects.toThrow('systemctl --user enable omc-phone.service failed');

    expect(readFileSync(unitPath(), 'utf8')).toBe(first);
  });

  it('without systemctl, enable refuses and leaves no unit behind', async () => {
    installPhone();
    process.env.PATH = join(root, 'nobin');

    await expect(enablePhoneService()).rejects.toThrow('systemctl is not available');

    expect(existsSync(unitPath())).toBe(false);
  });

  it('without systemctl, disable refuses and keeps the unit', async () => {
    installPhone();
    await enablePhoneService();
    process.env.PATH = join(root, 'nobin');

    await expect(disablePhoneService()).rejects.toThrow('systemctl is not available');

    expect(existsSync(unitPath())).toBe(true);
  });

  it('status tells not installed, running, stopped and a unit omc did not write', async () => {
    installPhone();
    expect(await phoneServiceStatus()).toMatchObject({ state: 'not installed', enabled: false });

    await enablePhoneService();
    process.env.FAKE_ACTIVE = 'active';
    expect(await phoneServiceStatus()).toMatchObject({ state: 'running', enabled: true, reason: null });

    process.env.FAKE_ACTIVE = 'inactive';
    expect(await phoneServiceStatus()).toMatchObject({ state: 'stopped', reason: null });

    writeFileSync(unitPath(), '[Unit]\nDescription=written by hand\n');
    expect(await phoneServiceStatus()).toMatchObject({ state: 'not written by omc' });
  });

  it('status names a unit whose program is gone, and asks for install again', async () => {
    const gone = join(root, 'gone', 'cli.js');
    mkdirSync(dirname(unitPath()), { recursive: true });
    writeFileSync(unitPath(), `# Installed by omc service\n[Service]\nExecStart=${process.execPath} ${gone} phone supervise\n`);

    const status = await phoneServiceStatus();

    expect(status.state).toBe('stopped');
    expect(status.reason).toContain(`The program in the unit does not exist: ${gone}.`);
    expect(status.reason).toContain('omc phone service install again');
  });

  it('a reinstall while the service runs is allowed: the running supervisor is replaced by a restart', async () => {
    installPhone();
    await enablePhoneService();
    recordVoiceRun();
    rmSync(callLog, { force: true });

    await expect(enablePhoneService()).resolves.toMatchObject({ changed: false, restarting: false });
    expect(calls()).toContain('systemctl --user start omc-phone.service');
  });

  it('refuses without OMC_PHONE=1 and writes nothing', async () => {
    installPhone();
    delete process.env.OMC_PHONE;

    await expect(enablePhoneService()).rejects.toThrow('OMC_PHONE=1');

    expect(existsSync(unitPath())).toBe(false);
    expect(calls()).toEqual([]);
  });

  it('refuses when the phone is not installed, so the unit does not restart without a version', async () => {
    await expect(enablePhoneService()).rejects.toThrow('not installed');

    expect(existsSync(unitPath())).toBe(false);
  });

  it('refuses while a voice process from omc phone start runs', async () => {
    installPhone();
    recordVoiceRun();

    await expect(enablePhoneService()).rejects.toThrow('omc phone stop');

    expect(existsSync(unitPath())).toBe(false);
  });

  it('refuses when external models are disabled', async () => {
    installPhone();
    vi.mocked(isExternalLLMDisabled).mockReturnValueOnce(true);

    await expect(enablePhoneService()).rejects.toThrow('External models are disabled');

    expect(existsSync(unitPath())).toBe(false);
  });
});
