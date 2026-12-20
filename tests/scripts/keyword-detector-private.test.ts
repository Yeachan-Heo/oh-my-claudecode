import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'keyword-detector.mjs');
const PROMPT = 'ralph this task in src/app.ts <private>token=abc</private> now';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Runs the keyword detector for one prompt and returns the prompt that the ralph state file stores.
function storedRalphPrompt(privateTagsSwitch: '1' | undefined): string {
  const home = makeDir('kd-private-home-');
  const cwd = makeDir('kd-private-cwd-');
  const stateDir = join(home, 'omc-state');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_TEAM_WORKER: '',
    OMC_DISABLE_MULTIREPO: '',
    OMC_STATE_DIR: stateDir,
    CLAUDE_PLUGIN_ROOT: '',
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_CONFIG_HOME: join(home, '.config'),
    APPDATA: join(home, 'AppData', 'Roaming'),
  };
  if (privateTagsSwitch) {
    env.OMC_PRIVATE_TAGS = privateTagsSwitch;
  } else {
    delete env.OMC_PRIVATE_TAGS;
  }

  execFileSync(process.execPath, [SCRIPT_PATH], {
    cwd,
    input: JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      cwd,
      session_id: 'sess-private-tags',
      prompt: PROMPT,
    }),
    encoding: 'utf-8',
    env,
    timeout: 15000,
  });

  const stateFiles = readdirSync(stateDir, { recursive: true, encoding: 'utf-8' }).filter((entry) =>
    entry.endsWith('ralph-state.json'),
  );
  expect(stateFiles).toHaveLength(1);
  const state = JSON.parse(readFileSync(join(stateDir, stateFiles[0]), 'utf-8')) as { prompt?: string };
  return state.prompt ?? '';
}

describe('keyword-detector.mjs — OMC_PRIVATE_TAGS', () => {
  it('keeps a private block out of the ralph state prompt when the switch is on', () => {
    const prompt = storedRalphPrompt('1');

    expect(prompt).toContain('ralph this task in src/app.ts');
    expect(prompt).not.toContain('token=abc');
  });

  it('stores the prompt as written when the switch is off', () => {
    const prompt = storedRalphPrompt(undefined);

    expect(prompt).toContain('token=abc');
  });
});
