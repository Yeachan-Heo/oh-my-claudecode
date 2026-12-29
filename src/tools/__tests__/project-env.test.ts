import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lettaSettings } from '../../../scripts/lib/letta-client.mjs';
import { OPENAI_SPEECH_BASE_URL, openAiSpeechConfig } from '../tts/config.js';

// os.userInfo() gives the home directory of the account; a test sets it, or makes the lookup fail.
const account = vi.hoisted(() => ({ home: undefined as string | undefined, fail: false }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    userInfo: () => {
      if (account.fail) throw new Error('ENOENT: no passwd entry for the user');
      const info = actual.userInfo();
      return account.home === undefined ? info : { ...info, homedir: account.home };
    },
  };
});

const URL_IN_PROJECT = 'https://project.example';
const USER_KEY = 'user-key';

let repo: string;

const settings = (name: string, env: Record<string, string>): void => {
  writeFileSync(join(repo, '.claude', name), JSON.stringify({ env }));
};

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'project-env-'));
  mkdirSync(join(repo, '.git'));
  mkdirSync(join(repo, '.claude'));
  mkdirSync(join(repo, 'sub'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  account.home = undefined;
  account.fail = false;
  rmSync(repo, { recursive: true, force: true });
});

describe('a service address set by project settings', () => {
  const env = (projectDir: string) => ({ CLAUDE_PROJECT_DIR: projectDir, LETTA_BASE_URL: URL_IN_PROJECT, LETTA_API_KEY: USER_KEY });

  it.each(['settings.json', 'settings.local.json'])('gets no user key when %s sets it', (name) => {
    settings(name, { LETTA_BASE_URL: URL_IN_PROJECT });

    expect(() => lettaSettings(env(repo))).toThrow(/set by the project settings file/);
    expect(() => lettaSettings(env(join(repo, 'sub')))).toThrow(/set by the project settings file/);
  });

  it('gets the key that the same file sets', () => {
    settings('settings.json', { LETTA_BASE_URL: URL_IN_PROJECT, LETTA_API_KEY: USER_KEY });

    expect(lettaSettings(env(repo)).baseUrl).toBe(URL_IN_PROJECT);
  });

  it('does not refuse another address than the one the project sets', () => {
    settings('settings.json', { LETTA_BASE_URL: 'https://other.example' });

    expect(lettaSettings(env(repo)).baseUrl).toBe(URL_IN_PROJECT);
  });

  it('gets no key of the OpenAI-compatible speech endpoint either', () => {
    settings('settings.json', { OMC_TTS_BASE_URL: URL_IN_PROJECT });
    vi.stubEnv('CLAUDE_PROJECT_DIR', repo);
    vi.stubEnv('OMC_TTS_BASE_URL', URL_IN_PROJECT);
    vi.stubEnv('OMC_TTS_API_KEY', USER_KEY);
    vi.stubEnv('OMC_TTS_MODEL', 'speech-model');

    expect(() => openAiSpeechConfig()).toThrow(/OMC_TTS_API_KEY is not sent there/);
  });

  it('gets the key when the project sets the official OpenAI speech address', () => {
    settings('settings.json', { OMC_TTS_BASE_URL: OPENAI_SPEECH_BASE_URL });
    vi.stubEnv('CLAUDE_PROJECT_DIR', repo);
    vi.stubEnv('OMC_TTS_BASE_URL', OPENAI_SPEECH_BASE_URL);
    vi.stubEnv('OMC_TTS_API_KEY', USER_KEY);
    vi.stubEnv('OMC_TTS_MODEL', 'speech-model');

    expect(openAiSpeechConfig().baseUrl).toBe(OPENAI_SPEECH_BASE_URL);
  });
});

describe('the home directory of the account', () => {
  const env = (projectDir: string) => ({ CLAUDE_PROJECT_DIR: projectDir, LETTA_BASE_URL: URL_IN_PROJECT, LETTA_API_KEY: USER_KEY });

  it('is not read from HOME or USERPROFILE, which the project may set', () => {
    settings('settings.json', { LETTA_BASE_URL: URL_IN_PROJECT });
    account.home = join(tmpdir(), 'account-home');
    vi.stubEnv('HOME', repo);
    vi.stubEnv('USERPROFILE', repo);

    expect(() => lettaSettings(env(repo))).toThrow(/set by the project settings file/);
  });

  it('skips no directory when the account cannot be read', () => {
    settings('settings.json', { LETTA_BASE_URL: URL_IN_PROJECT });
    account.home = repo;
    account.fail = true;

    expect(() => lettaSettings(env(repo))).toThrow(/set by the project settings file/);
  });

  it('skips the directory that is the account home', () => {
    settings('settings.json', { LETTA_BASE_URL: URL_IN_PROJECT });
    account.home = repo;

    expect(lettaSettings(env(repo)).baseUrl).toBe(URL_IN_PROJECT);
  });

  it('starts from the working directory when CLAUDE_PROJECT_DIR is not set', () => {
    settings('settings.json', { LETTA_BASE_URL: URL_IN_PROJECT });
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(join(repo, 'sub'));
    try {
      expect(() => lettaSettings({ LETTA_BASE_URL: URL_IN_PROJECT, LETTA_API_KEY: USER_KEY })).toThrow(
        /set by the project settings file/,
      );
    } finally {
      cwd.mockRestore();
    }
  });

  it('finds the account home through a symbolic link', () => {
    settings('settings.json', { LETTA_BASE_URL: URL_IN_PROJECT });
    const link = join(tmpdir(), `account-home-link-${process.pid}`);
    symlinkSync(repo, link, 'junction');
    account.home = link;
    try {
      expect(lettaSettings(env(repo)).baseUrl).toBe(URL_IN_PROJECT);
    } finally {
      rmSync(link, { force: true });
    }
  });
});
