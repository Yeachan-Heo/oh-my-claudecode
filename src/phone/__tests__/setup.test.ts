import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { readPhoneConfig, writePhoneConfig, type PhoneConfig } from '../config.js';
import { livekitDir } from '../livekit.js';
import { callActive } from '../process.js';
import { phonePaths } from '../paths.js';
import { ensurePythonEnv, writeRuntimeFile, type CommandResult, type RunCommand } from '../python-env.js';
import { removePhone } from '../remove.js';
import { readSecrets, writeSecrets } from '../secrets.js';
import { askStream, runSetup, type SetupIo } from '../setup.js';
import type { SessionDriver } from '../session-driver.js';

vi.mock('../process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../process.js')>()),
  callActive: vi.fn(() => false),
  voiceRunning: vi.fn(() => false),
  startVoice: vi.fn(async () => ({ pid: 1, alreadyRunning: false })),
  stopVoice: vi.fn(async () => {}),
}));
vi.mock('../../lib/security-config.js', () => ({ isExternalLLMDisabled: vi.fn(() => false) }));

const ACCOUNT_SID = `AC${'a'.repeat(32)}`;
const OWNER = '+48500100200';
const TWILIO_NUMBER = '+48600300400';
const ENV_KEYS = [
  'OMC_PHONE',
  'OMC_HOME',
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'XDG_RUNTIME_DIR',
  'OMC_TWILIO_AUTH_TOKEN',
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OMC_FISH_API_KEY',
];
const ANTHROPIC_KEY = 'sk-ant-test-0001';
/** Test values of the keys: they must never show up in what setup prints. */
const SECRET_VALUES = ['twilio-test-token-0001', 'lk-test-key-0001', 'lk-test-secret-0001', 'sk-test-openai-0001', 'fish-test-0001', ANTHROPIC_KEY];
/** The answers of a first run that asks everything the environment does not give. */
const FIRST_RUN_ANSWERS = [ACCOUNT_SID, OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes'];

interface FakeOptions {
  accountType?: string;
  accountStatus?: number;
  numbers?: string[];
  /** Voice numbers per page of the list; the list has one page per entry. Overrides numbers. */
  numberPages?: string[][];
  python?: string;
  claudeVersion?: string;
  trunkCode?: number;
  trunkStderr?: string;
  /** Exit code of the trunk removal; 0 when not given. */
  removeCode?: number;
}

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

/** Answers the questions in order, answers programs and HTTP as a fake Twilio and Python do, and records what it printed. */
class FakeIo implements SetupIo {
  readonly printed: string[] = [];
  readonly asked: string[] = [];
  readonly trunkEnvs: NodeJS.ProcessEnv[] = [];
  readonly removals: NodeJS.ProcessEnv[] = [];
  readonly numberUrls: string[] = [];
  readonly commands: string[] = [];

  constructor(
    private readonly answers: string[],
    private readonly options: FakeOptions = {},
  ) {}

  ask = async (question: string): Promise<string> => {
    this.asked.push(question);
    const next = this.answers.shift();
    if (next === undefined) throw new Error(`unexpected question: ${question}`);
    return next;
  };

  print = (line: string): void => {
    this.printed.push(line);
  };

  run: RunCommand = async (command, args, options) => {
    this.commands.push(`${command} ${args.join(' ')}`);
    if (command === 'claude') return ok(`${this.options.claudeVersion ?? '2.1.345'} (Claude Code)\n`);
    if (args[0] === '-c' && args[1]?.includes('sys.version_info')) {
      return command === 'python3' ? ok(`${this.options.python ?? '3.13'}\n`) : { code: 127, stdout: '', stderr: '' };
    }
    if (args[0] === '-m' && args[1] === 'venv') {
      mkdirSync(join(args[2], 'bin'), { recursive: true });
      writeFileSync(join(args[2], 'bin', 'python'), '');
      return ok('');
    }
    if (args[0] === '-m' && args[1] === 'pip') return ok('');
    if (args[0] === '-c' && args[1]?.includes('twilio_trunk.remove(cfg)')) {
      this.removals.push(options?.env ?? {});
      return this.options.removeCode === undefined ? ok('') : { code: this.options.removeCode, stdout: '', stderr: 'LiveKit refused the request' };
    }
    if (args[0] === '-c' && args[1]?.includes('twilio_trunk')) {
      this.trunkEnvs.push(options?.env ?? {});
      if (this.options.trunkCode !== undefined) {
        return { code: this.options.trunkCode, stdout: '', stderr: this.options.trunkStderr ?? '' };
      }
      return ok('ST_testtrunk1\n');
    }
    return { code: 1, stdout: '', stderr: 'unexpected command' };
  };

  fetch = async (url: string): Promise<Response> => {
    if (url.includes('IncomingPhoneNumbers')) {
      this.numberUrls.push(url);
      const pages = this.options.numberPages ?? [this.options.numbers ?? [TWILIO_NUMBER]];
      const page = Number(new URL(url).searchParams.get('Page') ?? '0');
      const numbers = pages[page] ?? [];
      const body = {
        incoming_phone_numbers: numbers.map((phone_number) => ({ phone_number, capabilities: { voice: true } })),
        next_page_uri: page + 1 < pages.length ? `/2010-04-01/Accounts/AC/IncomingPhoneNumbers.json?Page=${page + 1}` : null,
      };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response(JSON.stringify({ type: this.options.accountType ?? 'Full' }), { status: this.options.accountStatus ?? 200 });
  };
}

function fakeDriver(): SessionDriver {
  return {
    prepare: async () => {},
    ensureWaiting: async () => ({ ok: true }),
    status: async () => 'absent',
    stop: async () => {},
  };
}

describe('phone setup question', () => {
  it('returns the typed answer', async () => {
    const input = new PassThrough();
    const pending = askStream(input, new PassThrough(), 'Question');
    input.write('yes\n');
    await expect(pending).resolves.toBe('yes');
  });

  it('rejects when Ctrl+C cuts the question, so setup stops instead of ending with exit code 0', async () => {
    const input = new PassThrough();
    const pending = askStream(input, new PassThrough(), 'Question');
    input.write('\x03');
    await expect(pending).rejects.toThrow('Setup was stopped at a question.');
  });
});

describe('phone install files', () => {
  let root: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'phone-files-')));
    saved = process.env.OMC_HOME;
    process.env.OMC_HOME = root;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved;
    rmSync(root, { recursive: true, force: true });
  });

  it('pins livekit-agents and its plugins at 1.8.2, numpy at 2.6.0 and av at 19.1.0, and leaves out the owner-only packages', () => {
    const lock = readFileSync(fileURLToPath(new URL('../../../scripts/phone/requirements.lock', import.meta.url)), 'utf8');
    const pins = lock.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
    for (const pin of [
      'livekit-agents==1.8.2',
      'livekit-plugins-openai==1.8.2',
      'livekit-plugins-fishaudio==1.8.2',
      'livekit-plugins-silero==1.8.2',
      'livekit-plugins-anthropic==1.8.2',
      'numpy==2.6.0',
      'av==19.1.0',
    ]) {
      expect(pins).toContain(pin);
    }
    expect(pins.every((pin) => /^[A-Za-z0-9._-]+==[^=\s]+$/.test(pin))).toBe(true);
    expect(pins.join('\n')).not.toMatch(/deepgram|pillow|websockets/i);
  });

  it('writeRuntimeFile leaves out an empty keyword list, so the voice process uses the words of its language pack', () => {
    const config: PhoneConfig = {
      accountId: 'AC',
      from: TWILIO_NUMBER,
      ownerNumber: OWNER,
      fishVoiceId: 'voice-test-0001',
      language: 'pl-PL',
      livekitUrl: 'wss://lk.example.test',
      livekitSipUri: '',
      port: 8092,
      missedCallPort: 8093,
      model: 'agent',
      session: { model: 'sonnet', effort: 'medium' },
      directories: [],
      keywords: [],
      pronunciation: {},
      storeText: true,
      missedCall: false,
      incomingCall: false,
      callNote: false,
    };
    const file = phonePaths().runtimeFile;
    writeRuntimeFile(config);
    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('keywords');
    writeRuntimeFile({ ...config, keywords: ['OMC'] });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveProperty('keywords', ['OMC']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('phone setup', () => {
  let root: string;
  let workDir: string;
  let saved: Record<string, string | undefined>;
  let platform: PropertyDescriptor | undefined;

  const trust = (): void => {
    writeFileSync(join(root, 'claude', '.claude.json'), JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: true } } }));
  };
  const stateFile = (name: string): string => join(root, 'state', 'phone', name);
  const callsFile = (): string => join(root, 'claude', '.omc', 'voice', 'calls.json');
  const phoneHasNothingWritten = (): boolean =>
    !existsSync(join(root, 'state', 'phone')) && !existsSync(callsFile());

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'phone-setup-')));
    workDir = join(root, 'work');
    mkdirSync(workDir);
    mkdirSync(join(root, 'claude'));
    writeFileSync(join(root, 'claude', '.claude.json'), JSON.stringify({ projects: {} }));
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, {
      OMC_PHONE: '1',
      OMC_HOME: root,
      HOME: root,
      USERPROFILE: root,
      CLAUDE_CONFIG_DIR: join(root, 'claude'),
      OMC_TWILIO_AUTH_TOKEN: 'twilio-test-token-0001',
      LIVEKIT_URL: 'wss://lk.example.test',
      LIVEKIT_API_KEY: 'lk-test-key-0001',
      LIVEKIT_API_SECRET: 'lk-test-secret-0001',
      OPENAI_API_KEY: 'sk-test-openai-0001',
      OMC_FISH_API_KEY: 'fish-test-0001',
    });
    vi.mocked(callActive).mockReturnValue(false);
    platform = Object.getOwnPropertyDescriptor(process, 'platform');
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    if (platform) Object.defineProperty(process, 'platform', platform);
    rmSync(root, { recursive: true, force: true });
  });

  const answersWithWorkDir = (answers: string[]): string[] => answers.map((answer) => (answer === 'WORK_DIR' ? workDir : answer));

  it('refuses without OMC_PHONE=1 and changes nothing', async () => {
    delete process.env.OMC_PHONE;
    const io = new FakeIo([]);
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed).toContain('The phone is off. Set OMC_PHONE=1 and run setup again.');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('refuses on Windows without WSL2 and changes nothing', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const io = new FakeIo([]);
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('Windows is not supported');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('refuses Python 3.11 and changes nothing', async () => {
    const io = new FakeIo([], { python: '3.11' });
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('Python 3.12 to 3.14 is needed; found 3.11');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('refuses Claude Code older than 2.1.345 and changes nothing', async () => {
    const io = new FakeIo([], { claudeVersion: '2.1.344' });
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('Claude Code 2.1.345 or newer is needed');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('refuses during a call and changes nothing', async () => {
    vi.mocked(callActive).mockReturnValueOnce(true);
    const io = new FakeIo([]);
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('A call is in progress');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('refuses when Twilio rejects the account and changes nothing', async () => {
    const io = new FakeIo([ACCOUNT_SID], { accountStatus: 401 });
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('Twilio refused the request (HTTP 401)');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('refuses an account without a voice number and changes nothing', async () => {
    const io = new FakeIo([ACCOUNT_SID, OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes'].map((a) => (a === 'WORK_DIR' ? workDir : a)), { numbers: [] });
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('no number with voice');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('stops at an untrusted folder after Enter, and removes what it made', async () => {
    const io = new FakeIo(answersWithWorkDir([...FIRST_RUN_ANSWERS, '']));
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.asked.some((question) => question.startsWith('Press Enter'))).toBe(true);
    expect(io.printed).toContain(`  cd '${join(root, 'state', 'phone', 'session')}' && claude`);
    expect(phoneHasNothingWritten()).toBe(true);
    expect(io.trunkEnvs).toHaveLength(0);
  });

  it('prints a trust command that the shell runs in a session folder with a space and an apostrophe', async () => {
    if (process.platform === 'win32') return;
    const home = join(root, "phone's home");
    process.env.OMC_HOME = home;
    const sessionDir = join(home, 'state', 'phone', 'session');
    // Existing before setup: the rollback keeps a folder that was there, so the shell can run the command after setup refuses.
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const io = new FakeIo(answersWithWorkDir([...FIRST_RUN_ANSWERS, '']));
    expect(await runSetup(io, fakeDriver())).toBe(1);
    const line = io.printed.find((printed) => printed.startsWith('  cd '));
    expect(line).toMatch(/^ {2}cd '.*' && claude$/);
    const command = (line ?? '').trim().replace(/ && claude$/, '');
    expect(execFileSync('/bin/sh', ['-c', `${command} && pwd`], { encoding: 'utf8' }).trim()).toBe(sessionDir);
  });

  it('a refused trunk rolls back every file and leaves no secret behind', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { trunkCode: 1, trunkStderr: 'HTTP 403 forbidden' });
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('Twilio refused the trunk (HTTP 403)');
    expect(phoneHasNothingWritten()).toBe(true);
    expect(existsSync(stateFile('secrets.env'))).toBe(false);
    expect(existsSync(stateFile('runtime.json'))).toBe(false);
    expect(existsSync(join(root, 'state', 'phone', 'versions'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('a refused run puts calls.json back behind its link, and the link stays', async () => {
    trust();
    const target = join(dirname(callsFile()), 'real-calls.json');
    mkdirSync(dirname(callsFile()), { recursive: true });
    writeFileSync(target, JSON.stringify({ provider: 'mock' }));
    symlinkSync(target, callsFile());
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { trunkCode: 1, trunkStderr: 'HTTP 403 forbidden' });
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(lstatSync(callsFile()).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ provider: 'mock' });
  });

  it('a first run installs, then a second run asks for nothing and prints no key', async () => {
    trust();
    const first = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(first, fakeDriver())).toBe(0);
    expect(first.asked.some((question) => question.startsWith('Press Enter'))).toBe(false);

    const second = new FakeIo([]);
    expect(await runSetup(second, fakeDriver())).toBe(0);
    expect(second.asked).toEqual([]);
    expect(second.commands.filter((line) => line.includes('-m venv'))).toEqual([]);

    const everything = [...first.printed, ...second.printed].join('\n');
    for (const value of SECRET_VALUES) expect(everything).not.toContain(value);
    expect(everything).not.toContain(OWNER);
  });

  it('writes secrets.env with the names config.py reads, mode 0600', async () => {
    trust();
    expect(await runSetup(new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS)), fakeDriver())).toBe(0);
    const keys = Object.keys(readSecrets()).sort();
    expect(keys).toEqual(['FISH_API_KEY', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET', 'OMC_PHONE_SIP_PASSWORD', 'OPENAI_API_KEY']);
    expect(statSync(stateFile('secrets.env')).mode & 0o777).toBe(0o600);
    expect(readSecrets().FISH_API_KEY).toBe('fish-test-0001');
  });

  it('claude-api asks for the Anthropic key when it is not stored, and saves the answer', async () => {
    trust();
    mkdirSync(dirname(callsFile()), { recursive: true });
    writePhoneConfig({ model: 'claude-api' });
    const io = new FakeIo(answersWithWorkDir([ACCOUNT_SID, ANTHROPIC_KEY, OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes']));
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).toContain('Anthropic API key');
    expect(readSecrets().ANTHROPIC_API_KEY).toBe(ANTHROPIC_KEY);
    expect(io.printed.join('\n')).not.toContain(ANTHROPIC_KEY);
  });

  it('claude-api takes the Anthropic key from the environment without asking, and saves it', async () => {
    trust();
    process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY;
    mkdirSync(dirname(callsFile()), { recursive: true });
    writePhoneConfig({ model: 'claude-api' });
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).not.toContain('Anthropic API key');
    expect(readSecrets().ANTHROPIC_API_KEY).toBe(ANTHROPIC_KEY);
    expect(io.printed.join('\n')).not.toContain(ANTHROPIC_KEY);
  });

  it('another model neither asks for nor saves the Anthropic key from the environment, and keeps one already stored', async () => {
    trust();
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env-not-saved';
    writeSecrets({ ANTHROPIC_API_KEY: ANTHROPIC_KEY });
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked.join('\n')).not.toContain('Anthropic');
    expect(readSecrets().ANTHROPIC_API_KEY).toBe(ANTHROPIC_KEY);
  });

  it('a fresh install that answers the text question with an empty answer saves no call text', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir([...FIRST_RUN_ANSWERS.slice(0, -1), '']));
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).toContain('Save the text of calls? (default: no)');

    const calls = JSON.parse(readFileSync(callsFile(), 'utf8')) as { phone: Record<string, unknown> };
    expect(calls.phone.storeText).toBe(false);
    expect(readPhoneConfig().storeText).toBe(false);
    const runtime = JSON.parse(readFileSync(stateFile('runtime.json'), 'utf8')) as Record<string, unknown>;
    expect(runtime.storeText).toBe(false);
  });

  it('keeps the incoming PIN of secrets.env on a second setup, and gives it to no Python step', async () => {
    trust();
    expect(await runSetup(new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS)), fakeDriver())).toBe(0);
    writeSecrets({ ...readSecrets(), OMC_PHONE_INCOMING_PIN: '908172' });
    const second = new FakeIo([]);

    expect(await runSetup(second, fakeDriver())).toBe(0);

    expect(readSecrets().OMC_PHONE_INCOMING_PIN).toBe('908172');
    expect(second.trunkEnvs).toHaveLength(1);
    expect(second.trunkEnvs[0]).not.toHaveProperty('OMC_PHONE_INCOMING_PIN');
    expect(JSON.stringify(second.trunkEnvs)).not.toContain('908172');
  });

  it('refuses a stored incoming PIN of the wrong form before any question, and names secrets.env', async () => {
    mkdirSync(join(root, 'state', 'phone'), { recursive: true, mode: 0o700 });
    writeFileSync(stateFile('secrets.env'), 'OMC_PHONE_INCOMING_PIN=12345\n', { mode: 0o600 });
    const io = new FakeIo([]);

    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('OMC_PHONE_INCOMING_PIN in secrets.env');
    expect(io.printed.join('\n')).not.toContain('12345');
    expect(io.asked).toEqual([]);
    expect(io.trunkEnvs).toEqual([]);
  });

  it('writes the trunk id, the runtime file without keys, and a launcher that starts bridge.py of this version', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(io, fakeDriver())).toBe(0);

    const runtime = JSON.parse(readFileSync(stateFile('runtime.json'), 'utf8')) as Record<string, unknown>;
    expect(runtime.trunkId).toBe('ST_testtrunk1');
    expect(runtime.from).toBe(TWILIO_NUMBER);
    expect(runtime).not.toHaveProperty('keywords');
    expect(readFileSync(stateFile('runtime.json'), 'utf8')).not.toContain('lk-test');
    expect(statSync(stateFile('runtime.json')).mode & 0o777).toBe(0o600);

    const launcher = stateFile('bin/omc-phone-bridge');
    expect(statSync(launcher).mode & 0o777).toBe(0o700);
    const script = readFileSync(launcher, 'utf8');
    expect(script).toContain(`export OMC_PHONE_RUNTIME='${stateFile('runtime.json')}'`);
    expect(script).toMatch(/exec '.*\/venv\/bin\/python' '.*\/bridge\.py' "\$@"/);
    expect(io.trunkEnvs[0].OMC_TWILIO_AUTH_TOKEN).toBe('twilio-test-token-0001');
    expect(io.trunkEnvs[0].OMC_PHONE_RUNTIME).toBe(stateFile('runtime.json'));
  });

  it('a second run whose LiveKit trunk is refused keeps the old trunk id in both files', async () => {
    trust();
    expect(await runSetup(new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS)), fakeDriver())).toBe(0);

    const second = new FakeIo([], { trunkCode: 1, trunkStderr: 'LiveKit refused the request' });
    expect(await runSetup(second, fakeDriver())).toBe(1);
    expect(second.printed.join('\n')).toContain('Creating the Twilio trunk failed');
    expect(second.removals).toHaveLength(0);
    expect(readPhoneConfig().trunkId).toBe('ST_testtrunk1');
    expect(JSON.parse(readFileSync(stateFile('runtime.json'), 'utf8'))).toHaveProperty('trunkId', 'ST_testtrunk1');
  });

  it('the session is prepared before the trunk is created', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    const trunkCallsSeenByPrepare: number[] = [];
    const driver: SessionDriver = {
      ...fakeDriver(),
      prepare: async () => {
        trunkCallsSeenByPrepare.push(io.trunkEnvs.length);
      },
    };
    expect(await runSetup(io, driver)).toBe(0);
    expect(trunkCallsSeenByPrepare).toEqual([0]);
    expect(io.trunkEnvs).toHaveLength(1);
  });

  it('a prepare error on a second run stops before any trunk call and keeps the old trunk id', async () => {
    trust();
    expect(await runSetup(new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS)), fakeDriver())).toBe(0);

    const second = new FakeIo([]);
    const failing: SessionDriver = {
      ...fakeDriver(),
      prepare: async () => {
        throw new Error('prepare failed');
      },
    };
    expect(await runSetup(second, failing)).toBe(1);
    expect(second.printed.join('\n')).toContain('Preparing the session failed');
    expect(second.trunkEnvs).toHaveLength(0);
    expect(readPhoneConfig().trunkId).toBe('ST_testtrunk1');
    expect(JSON.parse(readFileSync(stateFile('runtime.json'), 'utf8'))).toHaveProperty('trunkId', 'ST_testtrunk1');
  });

  it('refuses an owner number the phone does not read, and changes nothing', async () => {
    trust();
    const io = new FakeIo([ACCOUNT_SID, '+1234567', '+1234567', '+1234567'].map((a) => (a === 'WORK_DIR' ? workDir : a)));
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('Too many wrong answers');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('stores the owner number in the form the voice process compares, whatever spelling was typed', async () => {
    trust();
    const answers = answersWithWorkDir(FIRST_RUN_ANSWERS).map((answer) => (answer === OWNER ? '500 100 200' : answer));
    expect(await runSetup(new FakeIo(answers), fakeDriver())).toBe(0);
    expect(readPhoneConfig().ownerNumber).toBe(OWNER);
  });

  it('reads the Twilio numbers on every page, and takes the one voice number from the last page', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { numberPages: [[], [TWILIO_NUMBER]] });
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.numberUrls.some((url) => url.includes('Page=1'))).toBe(true);
    expect(io.asked.some((question) => question.startsWith('Twilio number'))).toBe(false);
    expect(readPhoneConfig().from).toBe(TWILIO_NUMBER);
  });

  it('refuses an own server installed before the own keys moved, names what to run, and changes nothing', async () => {
    process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeSecrets({ LIVEKIT_API_KEY: 'lk-old-key-0001', LIVEKIT_API_SECRET: 'lk-old-secret-0001' });
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));

    expect(await runSetup(io, fakeDriver())).toBe(1);

    const printed = io.printed.join('\n');
    expect(printed).toContain('omc phone livekit remove');
    expect(printed).not.toContain('lk-old-key-0001');
    expect(io.trunkEnvs).toEqual([]);
    expect(readSecrets().LIVEKIT_API_KEY).toBe('lk-old-key-0001');
  });

  it('asks for no LiveKit key on an own server and gives the trunk the own pair', async () => {
    process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    writeSecrets({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));

    expect(await runSetup(io, fakeDriver())).toBe(0);

    expect(io.asked).not.toContain('LiveKit API key');
    expect(io.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'own-api-key-0001', LIVEKIT_API_SECRET: 'own-api-secret-0001' });
    expect(readSecrets()).toMatchObject({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
  });

  it('asks for the LiveKit Cloud pair when the address moves from the own server, and does not take the own pair from secrets.env', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'wss://project.livekit.cloud';
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    writeSecrets({ LIVEKIT_API_KEY: 'lk-own-key-0001', LIVEKIT_API_SECRET: 'lk-own-secret-0001' });
    trust();
    const io = new FakeIo(answersWithWorkDir([ACCOUNT_SID, 'lk-cloud-key-0001', 'lk-cloud-secret-0001', OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes']));

    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).toContain('LiveKit API key');
    expect(io.asked).toContain('LiveKit API secret');
    expect(io.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
    expect(readSecrets()).toMatchObject({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
    expect(JSON.stringify(io.trunkEnvs)).not.toContain('lk-own-key-0001');
  });

  it('refuses when Enter gives no Cloud pair after the address moves and secrets.env has none, and changes nothing', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'wss://project.livekit.cloud';
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    trust();
    const io = new FakeIo(answersWithWorkDir([ACCOUNT_SID, '']));

    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('LiveKit API key is needed.');
    expect(readSecrets()).toEqual({});
    expect(io.trunkEnvs).toHaveLength(0);
  });

  it('keeps the pair stored in secrets.env when Enter is pressed after the address moves off a manual loopback server, and shows no value', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'wss://project.livekit.cloud';
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    writeSecrets({ LIVEKIT_API_KEY: 'lk-stored-key-0001', LIVEKIT_API_SECRET: 'lk-stored-secret-0001' });
    trust();
    const io = new FakeIo(answersWithWorkDir([ACCOUNT_SID, '', '', OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes']));

    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).toContain('LiveKit API key');
    expect(io.printed.join('\n')).not.toContain('lk-stored-key-0001');
    expect(io.printed.join('\n')).not.toContain('lk-stored-secret-0001');
    expect(io.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'lk-stored-key-0001', LIVEKIT_API_SECRET: 'lk-stored-secret-0001' });
  });

  it('keeps the Cloud pair in secrets.env when the address moves from Cloud to the own server, and gives the trunk the own pair', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    writePhoneConfig({ livekitUrl: 'wss://project.livekit.cloud' });
    writeSecrets({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));

    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).not.toContain('LiveKit API key');
    expect(io.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'own-api-key-0001', LIVEKIT_API_SECRET: 'own-api-secret-0001' });
    expect(readSecrets()).toMatchObject({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
  });

  it('asks for the LiveKit pair of an own server that is not installed, and gives the trunk that pair', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
    trust();
    const io = new FakeIo(answersWithWorkDir([ACCOUNT_SID, 'lk-typed-key-0001', 'lk-typed-secret-0001', OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes']));

    expect(await runSetup(io, fakeDriver())).toBe(0);

    expect(io.asked).toContain('LiveKit API key');
    expect(io.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'lk-typed-key-0001', LIVEKIT_API_SECRET: 'lk-typed-secret-0001' });
    expect(readSecrets()).toMatchObject({ LIVEKIT_API_KEY: 'lk-typed-key-0001', LIVEKIT_API_SECRET: 'lk-typed-secret-0001' });
    expect(existsSync(livekitDir())).toBe(false);
  });

  it('asks for the Cloud pair after an installed own server when secrets.env has none', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'wss://project.livekit.cloud';
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    trust();
    const io = new FakeIo(answersWithWorkDir([ACCOUNT_SID, 'lk-cloud-key-0001', 'lk-cloud-secret-0001', OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes']));

    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).toContain('LiveKit API key');
    expect(io.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
    expect(JSON.stringify(io.trunkEnvs)).not.toContain('own-api-key-0001');
  });

  it('takes the stored Cloud pair when the address moves from an installed own server back to Cloud and Enter keeps it', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'wss://project.livekit.cloud';
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    writeSecrets({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
    trust();
    const io = new FakeIo(answersWithWorkDir([ACCOUNT_SID, '', '', OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes']));

    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).toContain('LiveKit API key');
    expect(io.printed.join('\n')).not.toContain('lk-cloud-key-0001');
    expect(io.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
    expect(JSON.stringify(io.trunkEnvs)).not.toContain('own-api-key-0001');
  });

  it('moves from an own server whose keys file is damaged to the Cloud pair', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'wss://project.livekit.cloud';
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), 'not json {', { mode: 0o600 });
    writePhoneConfig({ livekitUrl: 'ws://127.0.0.1:7880' });
    trust();
    const io = new FakeIo(answersWithWorkDir([ACCOUNT_SID, 'lk-cloud-key-0001', 'lk-cloud-secret-0001', OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes']));

    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.printed.join('\n')).not.toContain('not json');
    expect(io.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
  });

  it('a second setup on the same manual loopback server takes the stored pair and asks for nothing', async () => {
    delete process.env.LIVEKIT_API_KEY;
    delete process.env.LIVEKIT_API_SECRET;
    process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
    trust();
    const first = new FakeIo(answersWithWorkDir([ACCOUNT_SID, 'lk-typed-key-0001', 'lk-typed-secret-0001', OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes']));
    expect(await runSetup(first, fakeDriver())).toBe(0);

    const second = new FakeIo([]);
    expect(await runSetup(second, fakeDriver())).toBe(0);
    expect(second.asked).toEqual([]);
    expect(second.trunkEnvs[0]).toMatchObject({ LIVEKIT_API_KEY: 'lk-typed-key-0001', LIVEKIT_API_SECRET: 'lk-typed-secret-0001' });
  });

  it('removes the own LiveKit pair from the error of a failed trunk step', async () => {
    process.env.LIVEKIT_URL = 'ws://127.0.0.1:7880';
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), JSON.stringify({ apiKey: 'own-api-key-0001', apiSecret: 'own-api-secret-0001' }), { mode: 0o600 });
    writeSecrets({ LIVEKIT_API_KEY: 'lk-cloud-key-0001', LIVEKIT_API_SECRET: 'lk-cloud-secret-0001' });
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { trunkCode: 1, trunkStderr: 'LiveKit refused own-api-secret-0001' });

    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('[redacted]');
    expect(io.printed.join('\n')).not.toContain('own-api-secret-0001');
  });

  it('reads a LiveKit Cloud SIP address with a region label', () => {
    writePhoneConfig({ livekitSipUri: 'VJNXECM0TJK.eu.sip.livekit.cloud' });

    expect(readPhoneConfig().livekitSipUri).toBe('sip:vjnxecm0tjk.eu.sip.livekit.cloud');
  });

  it('a first install refused by Twilio removes the trunks it made, and says so', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { trunkCode: 1, trunkStderr: 'HTTP 403 forbidden' });
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.removals).toHaveLength(1);
    expect(io.printed.join('\n')).toContain('Twilio refused the trunk (HTTP 403)');
    expect(io.printed.join('\n')).toContain('The trunks this run made were removed.');
    expect(phoneHasNothingWritten()).toBe(true);
  });

  it('a first install whose trunks cannot be removed keeps the phone files for omc phone remove, and says so', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { trunkCode: 1, trunkStderr: 'LiveKit refused the request', removeCode: 1 });
    expect(await runSetup(io, fakeDriver())).toBe(1);
    expect(io.printed.join('\n')).toContain('Removing the trunks failed (LiveKit refused the request).');
    expect(io.printed.join('\n')).toContain('omc phone remove deletes the trunks');
    expect(io.printed.join('\n')).toContain('named omc-phone');
    // The runtime file names the trunk for remove; the keys and the venv it needs to delete the trunk stay with it.
    expect(JSON.parse(readFileSync(stateFile('runtime.json'), 'utf8'))).not.toHaveProperty('trunkId');
    expect(existsSync(stateFile('secrets.env'))).toBe(true);
    expect(existsSync(join(phonePaths(getRuntimePackageVersion()).versionDir as string, 'venv', 'bin', 'python'))).toBe(true);
    expect(readPhoneConfig().trunkId).toBeUndefined();
  });

  it('refuses a new setup while the trunk of a failed first install is not removed, and runs nothing', async () => {
    trust();
    const failed = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { trunkCode: 1, trunkStderr: 'LiveKit refused the request', removeCode: 1 });
    expect(await runSetup(failed, fakeDriver())).toBe(1);
    const runtimeBefore = readFileSync(stateFile('runtime.json'), 'utf8');

    const again = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(again, fakeDriver())).toBe(1);
    expect(again.printed.join('\n')).toContain('Run omc phone remove, then setup again.');
    expect(again.asked).toEqual([]);
    expect(again.commands).toEqual([]);
    expect(again.trunkEnvs).toHaveLength(0);
    expect(readFileSync(stateFile('runtime.json'), 'utf8')).toBe(runtimeBefore);
    expect(existsSync(stateFile('secrets.env'))).toBe(true);
    expect(readPhoneConfig().trunkId).toBeUndefined();
  });

  it('after omc phone remove deletes that trunk, setup runs as a first install again', async () => {
    trust();
    const failed = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { trunkCode: 1, trunkStderr: 'LiveKit refused the request', removeCode: 1 });
    expect(await runSetup(failed, fakeDriver())).toBe(1);

    const removal = new FakeIo([], { removeCode: 0 });
    expect(await removePhone({ io: removal, driver: fakeDriver() })).toBe(0);
    expect(removal.removals).toHaveLength(1);
    expect(existsSync(stateFile('runtime.json'))).toBe(false);

    const again = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(again, fakeDriver())).toBe(0);
    expect(again.asked).toContain('Twilio Account SID (starts with AC)');
    expect(readPhoneConfig().trunkId).toBe('ST_testtrunk1');
  });

  it('when the trunks of a failed first install cannot be removed, omc phone remove deletes the files after a yes and names the trunks, and setup runs again', async () => {
    trust();
    const failed = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS), { trunkCode: 1, trunkStderr: 'LiveKit refused the request', removeCode: 1 });
    expect(await runSetup(failed, fakeDriver())).toBe(1);

    const removal = new FakeIo(['yes'], { removeCode: 1 });
    expect(await removePhone({ io: removal, driver: fakeDriver() })).toBe(1);
    expect(removal.asked).toContain('Delete the phone files anyway? (yes/no)');
    expect(removal.printed.join('\n')).toContain('Answer no to keep the files and run omc phone remove again');
    expect(removal.printed.join('\n')).toContain('omc-phone-twilio');
    expect(removal.printed.join('\n')).not.toContain('The settings are kept');
    expect(existsSync(stateFile('runtime.json'))).toBe(false);
    expect(existsSync(stateFile('secrets.env'))).toBe(false);

    const again = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(again, fakeDriver())).toBe(0);
    expect(readPhoneConfig().trunkId).toBe('ST_testtrunk1');
  });

  it('refuses while another write holds the lock on calls.json, and changes nothing', async () => {
    mkdirSync(dirname(callsFile()), { recursive: true });
    const held = acquireFileLockSync(lockPathFor(callsFile()));
    if (held === null) throw new Error('the test could not take the lock');
    try {
      const io = new FakeIo([]);
      expect(await runSetup(io, fakeDriver())).toBe(1);
      expect(io.printed.join('\n')).toContain('calls.json is being written by another command');
      expect(phoneHasNothingWritten()).toBe(true);
      expect(io.trunkEnvs).toHaveLength(0);
    } finally {
      releaseFileLockSync(held);
    }
  });

  it.skipIf(process.platform === 'win32')('refuses while another live process holds the lock of the file calls.json links to, and the link stays', async () => {
    const target = join(dirname(callsFile()), 'real-calls.json');
    mkdirSync(dirname(callsFile()), { recursive: true });
    writeFileSync(target, JSON.stringify({ provider: 'mock' }));
    symlinkSync(target, callsFile());
    const other: ChildProcess = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      // The lock names another live pid, so it is not this process's lock and must not be taken over.
      writeFileSync(lockPathFor(target), JSON.stringify({ pid: other.pid, timestamp: Date.now() }));
      const io = new FakeIo([]);
      expect(await runSetup(io, fakeDriver())).toBe(1);
      expect(io.printed.join('\n')).toContain('calls.json is being written by another command');
      expect(lstatSync(callsFile()).isSymbolicLink()).toBe(true);
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ provider: 'mock' });
      expect(existsSync(join(root, 'state', 'phone'))).toBe(false);
      expect(io.trunkEnvs).toHaveLength(0);
    } finally {
      other.kill('SIGKILL');
    }
  });

  it('a trusted parent folder is enough: no trust question is asked', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked.join('\n')).not.toContain('Press Enter');
  });

  it('builds the venv once for the same lock, and reuses it', async () => {
    const commands: string[] = [];
    const run: RunCommand = async (command, args) => {
      commands.push(`${command} ${args.join(' ')}`);
      if (args[0] === '-c') return command === 'python3' ? ok('3.12\n') : { code: 127, stdout: '', stderr: '' };
      if (args[0] === '-m' && args[1] === 'venv') {
        mkdirSync(join(args[2], 'bin'), { recursive: true });
        writeFileSync(join(args[2], 'bin', 'python'), '');
      }
      return ok('');
    };
    const python = await ensurePythonEnv('9.9.9-test', run);
    expect(existsSync(python)).toBe(true);
    const built = commands.length;
    expect(built).toBeGreaterThan(0);
    await ensurePythonEnv('9.9.9-test', run);
    expect(commands).toHaveLength(built);
    rmSync(phonePaths('9.9.9-test').versionDir ?? root, { recursive: true, force: true });
  });

  it('writeSecrets refuses an unknown name or a value with a line break, and names no value', () => {
    expect(() => writeSecrets({ NOT_A_KEY: 'x' })).toThrow('NOT_A_KEY');
    expect(() => writeSecrets({ OPENAI_API_KEY: 'sk-test-openai-0001\nX=1' })).toThrow(/^secret OPENAI_API_KEY must be/);
    expect(existsSync(stateFile('secrets.env'))).toBe(false);
  });
});
