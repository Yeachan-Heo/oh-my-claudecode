import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { phonePaths } from '../paths.js';
import { readSecrets, secretsForModel, writeSecrets } from '../secrets.js';

const ENV_KEYS = ['OMC_HOME', 'HOME', 'USERPROFILE'] as const;
const TOKEN = 'twilio-test-token-0001';
const LIVEKIT = { LIVEKIT_API_KEY: 'lk-test-key-0001', LIVEKIT_API_SECRET: 'lk-test-secret-0001' };

const saved: Record<string, string | undefined> = {};
let root: string;

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-phone-secrets-')));
  process.env.OMC_HOME = join(root, 'omc');
  process.env.HOME = root;
  process.env.USERPROFILE = root;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('the Twilio auth token in secrets.env', () => {
  it('is stored with the other keys and read back from the file', () => {
    writeSecrets({ ...LIVEKIT, OMC_TWILIO_AUTH_TOKEN: TOKEN });

    expect(readSecrets().OMC_TWILIO_AUTH_TOKEN).toBe(TOKEN);
    expect(readFileSync(phonePaths().secretsFile, 'utf8')).toContain(`OMC_TWILIO_AUTH_TOKEN=${TOKEN}\n`);
  });

  it('is read from a file that a person wrote by hand', () => {
    mkdirSync(dirname(phonePaths().secretsFile), { recursive: true });
    writeFileSync(phonePaths().secretsFile, `# comment\n${LIVEKIT.LIVEKIT_API_KEY}\nOMC_TWILIO_AUTH_TOKEN=${TOKEN}\n`);

    expect(readSecrets().OMC_TWILIO_AUTH_TOKEN).toBe(TOKEN);
  });

  it('may be absent: a file without it reads and writes as before', () => {
    expect(readSecrets()).toEqual({});

    writeSecrets({ ...LIVEKIT });

    const stored = readSecrets();
    expect(stored).toEqual(LIVEKIT);
    expect(stored).not.toHaveProperty('OMC_TWILIO_AUTH_TOKEN');
  });

  it('is refused by its value when the value is not one line, and the value stays out of the message', () => {
    const spaced = ` ${TOKEN} `;
    let message = '';
    try {
      writeSecrets({ OMC_TWILIO_AUTH_TOKEN: spaced });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('OMC_TWILIO_AUTH_TOKEN');
    expect(message).toContain('must be one non-empty line');
    expect(message).not.toContain(TOKEN);
    expect(existsSync(phonePaths().secretsFile)).toBe(false);
  });

  it('refuses a name outside the list, as before', () => {
    expect(() => writeSecrets({ TWILIO_AUTH_TOKEN: TOKEN })).toThrow('secret name is not one the phone reads: TWILIO_AUTH_TOKEN');
  });
});

describe('the Anthropic key in secrets.env', () => {
  const ANTHROPIC = 'sk-ant-test-0001';
  const OPENAI = 'sk-test-openai-0001';
  const ALL = { ...LIVEKIT, OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC };
  const WITHOUT_ANTHROPIC = { ...LIVEKIT, OPENAI_API_KEY: OPENAI };

  it('is stored with the other keys and read back from the file', () => {
    writeSecrets(ALL);

    expect(readSecrets()).toEqual(ALL);
    expect(readFileSync(phonePaths().secretsFile, 'utf8')).toContain(`ANTHROPIC_API_KEY=${ANTHROPIC}\n`);
  });

  it('reaches only the claude-api voice process: every other model gets the other keys', () => {
    expect(secretsForModel('claude-api', ALL)).toEqual(ALL);
    for (const model of ['openai', 'claude-p', 'agent'] as const) {
      expect(secretsForModel(model, ALL)).toEqual(WITHOUT_ANTHROPIC);
    }
  });

  it('a secrets.env written before the key existed reads as before, and every model gets its keys', () => {
    mkdirSync(dirname(phonePaths().secretsFile), { recursive: true });
    writeFileSync(phonePaths().secretsFile, `LIVEKIT_API_KEY=${LIVEKIT.LIVEKIT_API_KEY}\nLIVEKIT_API_SECRET=${LIVEKIT.LIVEKIT_API_SECRET}\n`);

    const stored = readSecrets();
    expect(stored).toEqual(LIVEKIT);
    expect(secretsForModel('agent', stored)).toEqual(LIVEKIT);
    expect(secretsForModel('claude-api', stored)).toEqual(LIVEKIT);
  });
});
