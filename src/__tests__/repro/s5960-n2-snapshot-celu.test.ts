// s5960-n2: a shell text (bash -c, sh -c) runs in the directory of the command that holds it. Its target is certain unless the text moves
// the directory itself (cd, or a -C with a variable), so the snapshot is taken of the right repository.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only; the import is untyped, so destructiveCommandTargets is any.
import { destructiveCommandTargets } from '../../../scripts/git-guardrails.mjs';

let repo = '';

beforeAll(() => {
  vi.stubEnv('OMC_GIT_GUARDRAILS', '1');
  repo = mkdtempSync(join(tmpdir(), 'git-guardrails-target-'));
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.name', 'test']);
  git(['config', 'user.email', 'test@example.com']);
  writeFileSync(join(repo, 't.txt'), 'one\n');
  git(['add', 't.txt']);
  git(['commit', '-q', '-m', 'one']);
  writeFileSync(join(repo, 't.txt'), 'two\n');
  mkdirSync(join(repo, 'sub'));
});

afterAll(() => {
  vi.unstubAllEnvs();
});

function targetOf(command: string): { label?: string; dir?: string; targetUncertain?: boolean } | undefined {
  return destructiveCommandTargets(command, repo).find((target: { label?: string }) => target.label);
}

describe('destructive targets of shell texts (s5960-n2)', () => {
  it.each([
    ["bash -c 'git reset --hard'", () => repo],
    ["sh -c 'git reset --hard'", () => repo],
    ["cd sub && bash -c 'git reset --hard'", () => join(repo, 'sub')],
    ["bash -c \"bash -c 'git reset --hard'\"", () => repo],
    ["cd sub; echo ok && bash -c 'git reset --hard'", () => join(repo, 'sub')],
  ])('%s is certain and runs in the directory that holds it', (command, expectedDir) => {
    const target = targetOf(command);
    expect(target?.targetUncertain).toBe(false);
    expect(target?.dir).toBe(expectedDir());
  });

  it.each([
    "bash -c 'cd sub && git reset --hard'",
    "bash -c 'bash -c \"cd sub && git reset --hard\"'",
    "bash -c 'git -C $d reset --hard'",
  ])('%s stays uncertain', (command) => {
    expect(targetOf(command)?.targetUncertain).toBe(true);
  });

  it.each([
    "env -C sub bash -c 'git reset --hard'",
    "GIT_DIR=sub/.git bash -c 'git reset --hard'",
    "sudo bash -c 'git reset --hard'",
    "eval 'cd sub'; bash -c 'git reset --hard'",
    "cd sub & bash -c 'git reset --hard'",
    "cd sub || bash -c 'git reset --hard'",
    "false && cd sub; bash -c 'git reset --hard'",
    "bash -c 'eval \"cd sub\"; git reset --hard'",
    "bash -c '. e.sh; git reset --hard'",
    "f(){ bash -c 'git reset --hard'; }; cd sub; f",
    "git -C sub -c alias.x='!git reset --hard' x",
  ])('%s is uncertain: the shell does not run in a known directory', (command) => {
    expect(targetOf(command)?.targetUncertain).toBe(true);
  });
});
