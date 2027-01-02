import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhoneConfig } from '../config.js';
import { phonePaths } from '../paths.js';
import { type CommandResult, type RunCommand } from '../python-env.js';
import { voiceEnvironment } from '../process.js';
import { readSecrets, secretForRun, writeSecrets } from '../secrets.js';
import { runSetup, type SetupIo } from '../setup.js';
import type { SessionDriver } from '../session-driver.js';

vi.mock('../process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../process.js')>()),
  callActive: vi.fn(() => false),
  voiceRunning: vi.fn(() => false),
  startVoice: vi.fn(async () => ({ pid: 1, alreadyRunning: false })),
  stopVoice: vi.fn(async () => {}),
}));
vi.mock('../../lib/security-config.js', () => ({ isExternalLLMDisabled: vi.fn(() => false) }));

// Made-up values only. None of them is a real key or token.
const ACCOUNT_SID = `AC${'a'.repeat(32)}`;
const OWNER = '+48500100200';
const TWILIO_NUMBER = '+48600300400';
const ENV_TOKEN = 'twilio-env-token-0001';
const STORED_TOKEN = 'twilio-file-token-0001';
const LIVEKIT_KEY = 'lk-test-key-0001';
const LIVEKIT_SECRET = 'lk-test-secret-0001';
/** The answers of a first run that asks everything the environment does not give. */
const FIRST_RUN_ANSWERS = [ACCOUNT_SID, OWNER, 'pl-PL', 'voice-test-0001', 'WORK_DIR', 'yes'];
const ENV_KEYS = [
  'OMC_PHONE',
  'OMC_HOME',
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'OMC_TWILIO_AUTH_TOKEN',
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'OPENAI_API_KEY',
  'OMC_FISH_API_KEY',
];

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

/** Answers the questions in order and answers programs and HTTP the way a fake Twilio and Python do. */
class FakeIo implements SetupIo {
  readonly printed: string[] = [];
  readonly asked: string[] = [];
  readonly trunkEnvs: NodeJS.ProcessEnv[] = [];

  constructor(private readonly answers: string[]) {}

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
    if (command === 'claude') return ok('2.1.345 (Claude Code)\n');
    if (args[0] === '-c' && args[1]?.includes('sys.version_info')) {
      return command === 'python3' ? ok('3.13\n') : { code: 127, stdout: '', stderr: '' };
    }
    if (args[0] === '-m' && args[1] === 'venv') {
      mkdirSync(join(args[2], 'bin'), { recursive: true });
      writeFileSync(join(args[2], 'bin', 'python'), '');
      return ok('');
    }
    if (args[0] === '-m' && args[1] === 'pip') return ok('');
    if (args[0] === '-c' && args[1]?.includes('twilio_trunk')) {
      this.trunkEnvs.push(options?.env ?? {});
      return ok('ST_testtrunk1\n');
    }
    return { code: 1, stdout: '', stderr: 'unexpected command' };
  };

  fetch = async (url: string): Promise<Response> => {
    if (url.includes('IncomingPhoneNumbers')) {
      const body = { incoming_phone_numbers: [{ phone_number: TWILIO_NUMBER, capabilities: { voice: true } }], next_page_uri: null };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response(JSON.stringify({ type: 'Full' }), { status: 200 });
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

let root: string;
let workDir: string;
let saved: Record<string, string | undefined>;

/** Marks the phone folder's parent as trusted, so setup asks nothing about trust. */
function trust(): void {
  writeFileSync(join(root, 'claude', '.claude.json'), JSON.stringify({ projects: { [root]: { hasTrustDialogAccepted: true } } }));
}

const answersWithWorkDir = (answers: string[]): string[] => answers.map((answer) => (answer === 'WORK_DIR' ? workDir : answer));

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'phone-token-')));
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
    OMC_TWILIO_AUTH_TOKEN: ENV_TOKEN,
    LIVEKIT_URL: 'wss://lk.example.test',
    LIVEKIT_API_KEY: LIVEKIT_KEY,
    LIVEKIT_API_SECRET: LIVEKIT_SECRET,
    OPENAI_API_KEY: 'sk-test-openai-0001',
    OMC_FISH_API_KEY: 'fish-test-0001',
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('the Twilio auth token in omc phone setup', () => {
  it('a first setup takes the token from the environment for the trunk, and stores no token', async () => {
    trust();
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.trunkEnvs[0]?.OMC_TWILIO_AUTH_TOKEN).toBe(ENV_TOKEN);
    expect(readSecrets()).not.toHaveProperty('OMC_TWILIO_AUTH_TOKEN');
    expect(io.printed.join('\n')).not.toContain(ENV_TOKEN);
  });

  it('a first setup keeps the token already in secrets.env, and the environment token is the one the trunk uses', async () => {
    trust();
    writeSecrets({ OMC_TWILIO_AUTH_TOKEN: STORED_TOKEN });
    const io = new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS));
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.trunkEnvs[0]?.OMC_TWILIO_AUTH_TOKEN).toBe(ENV_TOKEN);
    expect(readSecrets().OMC_TWILIO_AUTH_TOKEN).toBe(STORED_TOKEN);
    expect(io.printed.join('\n')).not.toContain(STORED_TOKEN);
  });

  it('a second setup keeps the token in secrets.env and asks for no token', async () => {
    trust();
    expect(await runSetup(new FakeIo(answersWithWorkDir(FIRST_RUN_ANSWERS)), fakeDriver())).toBe(0);
    writeSecrets({ ...readSecrets(), OMC_TWILIO_AUTH_TOKEN: STORED_TOKEN });
    delete process.env.OMC_TWILIO_AUTH_TOKEN;

    const io = new FakeIo([]);
    expect(await runSetup(io, fakeDriver())).toBe(0);
    expect(io.asked).toEqual([]);
    expect(readSecrets()).toMatchObject({ OMC_TWILIO_AUTH_TOKEN: STORED_TOKEN, LIVEKIT_API_KEY: LIVEKIT_KEY });
    expect(io.printed.join('\n')).not.toContain(STORED_TOKEN);
  });
});

describe('the Twilio auth token in the voice process environment', () => {
  const config = { livekitUrl: 'wss://lk.example.test', callNote: false } as PhoneConfig;

  it('is not passed to the voice process, whether the keys or the parent environment carry it', () => {
    const env = voiceEnvironment(
      config,
      { LIVEKIT_API_KEY: LIVEKIT_KEY, OMC_TWILIO_AUTH_TOKEN: STORED_TOKEN },
      phonePaths(),
      { PATH: '/usr/bin', OMC_TWILIO_AUTH_TOKEN: ENV_TOKEN },
    );
    expect(env).not.toHaveProperty('OMC_TWILIO_AUTH_TOKEN');
    expect(JSON.stringify(env)).not.toContain(STORED_TOKEN);
    expect(JSON.stringify(env)).not.toContain(ENV_TOKEN);
    expect(env.LIVEKIT_API_KEY).toBe(LIVEKIT_KEY);
    expect(env.PATH).toBe('/usr/bin');
  });

  it('the supervisor gets the keys of secrets.env without the token', () => {
    writeSecrets({ LIVEKIT_API_KEY: LIVEKIT_KEY, LIVEKIT_API_SECRET: LIVEKIT_SECRET, OMC_TWILIO_AUTH_TOKEN: STORED_TOKEN });
    const env = voiceEnvironment(config, readSecrets(), phonePaths(), process.env);
    expect(env).not.toHaveProperty('OMC_TWILIO_AUTH_TOKEN');
    expect(env.LIVEKIT_API_SECRET).toBe(LIVEKIT_SECRET);
    expect(JSON.stringify(env)).not.toContain(STORED_TOKEN);
    expect(JSON.stringify(env)).not.toContain(ENV_TOKEN);
  });
});

describe('the Twilio auth token of a run', () => {
  const TYPED_TOKEN = 'twilio-typed-token-0001';

  /** An asker that gives the answer and records each question with its options. */
  function asker(answer: string) {
    const calls: Array<[string, { secret: true }]> = [];
    return {
      calls,
      ask: async (question: string, options: { secret: true }): Promise<string> => {
        calls.push([question, options]);
        return answer;
      },
    };
  }

  const run = (ask: ReturnType<typeof asker>) =>
    secretForRun(ask, 'OMC_TWILIO_AUTH_TOKEN', 'OMC_TWILIO_AUTH_TOKEN', 'Twilio Auth Token');

  it('the environment token comes first, and neither secrets.env nor the question is used', async () => {
    writeSecrets({ OMC_TWILIO_AUTH_TOKEN: STORED_TOKEN });
    const ask = asker(TYPED_TOKEN);
    expect(await run(ask)).toEqual({ value: ENV_TOKEN, source: 'environment' });
    expect(ask.calls).toEqual([]);
  });

  it('a token only in secrets.env is used, and no question is asked', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    writeSecrets({ OMC_TWILIO_AUTH_TOKEN: STORED_TOKEN });
    const ask = asker(TYPED_TOKEN);
    expect(await run(ask)).toEqual({ value: STORED_TOKEN, source: 'file' });
    expect(ask.calls).toEqual([]);
  });

  it('asks hidden when neither the environment nor secrets.env has the token, trims the answer, and stores nothing', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    const ask = asker(`  ${TYPED_TOKEN}  `);
    expect(await run(ask)).toEqual({ value: TYPED_TOKEN, source: 'asked' });
    expect(ask.calls).toEqual([['Twilio Auth Token', { secret: true }]]);
    expect(readSecrets()).not.toHaveProperty('OMC_TWILIO_AUTH_TOKEN');
  });

  it('an empty answer gives an empty value, for the caller to refuse', async () => {
    delete process.env.OMC_TWILIO_AUTH_TOKEN;
    expect(await run(asker('   '))).toEqual({ value: '', source: 'asked' });
  });
});
