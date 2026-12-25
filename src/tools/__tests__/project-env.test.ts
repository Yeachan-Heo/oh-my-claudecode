import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lettaSettings } from '../../../scripts/lib/letta-client.mjs';
import { openAiSpeechConfig } from '../tts/config.js';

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
});
