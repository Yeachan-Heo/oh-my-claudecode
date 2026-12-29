import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

// Custom ultrathink words come from the project's .claude/omc.jsonc, and the ultrathink message is the marker of a match.
// Each case runs a real detector over stdin: the plugin script, and the standalone template in templates/hooks, laid out as
// the installer lays it out (hooks/lib holds the shared modules).
const root = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(root, '..', '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'keyword-detector.mjs');
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'kd-custom-words-template-'));
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'keyword-detector.mjs');
copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
cpSync(join(REPO_ROOT, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
provisionStandaloneStateLockBridge(REPO_ROOT, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));

const MARKER = 'ULTRATHINK MODE';
const base = mkdtempSync(join(tmpdir(), 'kd-custom-words-'));
const project = join(base, 'project');
const home = join(base, 'home');
mkdirSync(join(project, '.claude'), { recursive: true });
mkdirSync(home, { recursive: true });
writeFileSync(
  join(project, '.claude', 'omc.jsonc'),
  JSON.stringify({ magicKeywords: { ultrathink: ['znajdź', '찾아줘', 'reflect', '#deep', 'c++'] } }),
);

afterAll(() => {
  rmSync(TEMPLATE_ROOT, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

function hookOutputFor(detectorPath: string, prompt: string): string {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, DISABLE_OMC: '' };
  for (const name of ['OMC_SKIP_HOOKS', 'OMC_TEAM_WORKER', 'OMC_STATE_DIR']) delete childEnv[name];
  const result = spawnSync(process.execPath, [detectorPath], {
    cwd: project,
    encoding: 'utf-8',
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: project, session_id: 'custom-words-session', prompt }),
    env: childEnv,
    timeout: 30000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe.each([
  ['scripts/keyword-detector.mjs', () => SCRIPT_PATH],
  ['templates/hooks/keyword-detector.mjs', () => TEMPLATE_PATH],
])('%s: custom words use the same boundary as the built-in words', (_name, detectorPath) => {
  const run = (prompt: string) => hookOutputFor(detectorPath(), prompt);

  it('matches a custom word ending in a non-ASCII letter', () => {
    expect(run('znajdź src/hooks')).toContain(MARKER);
  });

  it('does not match a non-ASCII custom word that starts a longer word', () => {
    expect(run('znajdźmy src/hooks')).not.toContain(MARKER);
  });

  it('matches a Hangul custom word between spaces', () => {
    expect(run('지금 찾아줘 src/hooks')).toContain(MARKER);
  });

  it('matches an ASCII custom word next to CJK text, and not inside a longer ASCII word', () => {
    expect(run('帮我reflect一下')).toContain(MARKER);
    expect(run('reflecting on the bug')).not.toContain(MARKER);
  });

  it('matches #deep after a space, and not after a letter', () => {
    expect(run('zrób #deep plan')).toContain(MARKER);
    expect(run('zrób a#deep plan')).not.toContain(MARKER);
  });

  it('matches c++ before a space, and not before a letter', () => {
    expect(run('c++ jest szybki')).toContain(MARKER);
    expect(run('c++x jest szybki')).not.toContain(MARKER);
  });
});
