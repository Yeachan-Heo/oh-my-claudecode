import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// Runs the real hook (scripts/keyword-detector.mjs) on a prompt. Custom ultrathink words come from the project's
// .claude/omc.jsonc; the ultrathink message is the marker of a match.
const PACKAGE_ROOT = process.cwd();
const MARKER = 'ULTRATHINK MODE';
const project = mkdtempSync(join(tmpdir(), 'kd-custom-words-project-'));
const home = mkdtempSync(join(tmpdir(), 'kd-custom-words-home-'));

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

mkdirSync(join(project, '.claude'), { recursive: true });
writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ magicKeywords: { ultrathink: ['znajdź', '찾아줘', 'reflect'] } }));

function hookOutputFor(prompt: string): string {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, DISABLE_OMC: '' };
  for (const name of ['OMC_SKIP_HOOKS', 'OMC_TEAM_WORKER', 'OMC_STATE_DIR']) delete childEnv[name];
  const result = spawnSync(process.execPath, [join(PACKAGE_ROOT, 'scripts', 'keyword-detector.mjs')], {
    cwd: project,
    encoding: 'utf-8',
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: project, session_id: 'custom-words-session', prompt }),
    env: childEnv,
    timeout: 30000,
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe('keyword-detector custom words use the same boundary as the built-in words', () => {
  it('matches a custom word ending in a non-ASCII letter', () => {
    expect(hookOutputFor('znajdź src/hooks')).toContain(MARKER);
  });

  it('does not match a non-ASCII custom word that starts a longer word', () => {
    expect(hookOutputFor('znajdźmy src/hooks')).not.toContain(MARKER);
  });

  it('matches a Hangul custom word between spaces', () => {
    expect(hookOutputFor('지금 찾아줘 src/hooks')).toContain(MARKER);
  });

  it('matches an ASCII custom word next to CJK text, and not inside a longer ASCII word', () => {
    expect(hookOutputFor('帮我reflect一下')).toContain(MARKER);
    expect(hookOutputFor('reflecting on the bug')).not.toContain(MARKER);
  });
});
