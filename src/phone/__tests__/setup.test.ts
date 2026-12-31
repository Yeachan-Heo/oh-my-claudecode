import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPhoneConfig, type PhoneConfig } from '../config.js';
import { callActive } from '../process.js';
import { phonePaths } from '../paths.js';
import { ensurePythonEnv, writeRuntimeFile, type CommandResult, type RunCommand } from '../python-env.js';
import { readSecrets, writeSecrets } from '../secrets.js';
import { runSetup, type SetupIo } from '../setup.js';
import type { SessionDriver } from '../session-driver.js';

vi.mock('../process.js', () => ({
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
  'CLAUDE_CONFIG_DIR',
  'XDG_RUNTIME_DIR',
  'OMC_TWILIO_AUTH_TOKEN',
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'OPENAI_API_KEY',
  'OMC_FISH_API_KEY',
];
/** Test values of the keys: they must never show up in what setup prints. */
const SECRET_VALUES = ['twilio-test-token-0001', 'lk-test-key-0001', 'lk-test-secret-0001', 'sk-test-openai-0001', 'fish-test-0001'];
/** The answers of a first run that asks everything the environment does not give. */
const FIRST_RUN_ANSWERS = [ACCOUNT_SID, OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes'];

interface FakeOptions {
  accountType?: string;
  accountStatus?: number;
  numbers?: string[];
  python?: string;
  claudeVersion?: string;
  trunkCode?: number;
  trunkStderr?: string;
}

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

/** Answers the questions in order, answers programs and HTTP as a fake Twilio and Python do, and records what it printed. */
class FakeIo implements SetupIo {
  readonly printed: string[] = [];
  readonly asked: string[] = [];
  readonly trunkEnvs: NodeJS.ProcessEnv[] = [];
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
      const numbers = this.options.numbers ?? [TWILIO_NUMBER];
      const body = { incoming_phone_numbers: numbers.map((phone_number) => ({ phone_number, capabilities: { voice: true } })) };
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

describe('phone install files', () => {
  let root: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'phone-files-')));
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
      port: 8092,
      model: 'agent',
      session: { model: 'sonnet', effort: 'medium' },
      directories: [],
      keywords: [],
      pronunciation: {},
      storeText: true,
      missedCall: false,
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
    root = realpathSync(mkdtempSync(join(tmpdir(), 'phone-setup-')));
    workDir = join(root, 'work');
    mkdirSync(workDir);
    mkdirSync(join(root, 'claude'));
    writeFileSync(join(root, 'claude', '.claude.json'), JSON.stringify({ projects: {} }));
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, {
      OMC_PHONE: '1',
      OMC_HOME: root,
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
    expect(io.printed).toContain(`  cd ${join(root, 'state', 'phone', 'session')} && claude`);
    expect(phoneHasNothingWritten()).toBe(true);
    expect(io.trunkEnvs).toHaveLength(0);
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
