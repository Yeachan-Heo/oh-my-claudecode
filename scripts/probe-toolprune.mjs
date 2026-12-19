/* global console */
/**
 * Owner probe for tool pruning (OMC_TOOLPRUNE). It needs a logged-in Claude Code session, so it is not run in CI or in a
 * sandbox. It runs `claude -p` in two temporary repositories and prints the input-side token totals.
 *
 * First pass: two calls without deny rules, two with permissions.deny of NotebookEdit, WebSearch and WebFetch in
 * .claude/settings.local.json. A difference larger than zero that repeats means a deny rule changes the context the model
 * receives.
 *
 * Second pass: session S, turn 1, the rule is written, turn 2 with --resume S. Its cache_read_input_tokens is compared with
 * a control session that has no write. A drop keeps the quiet rule of the step; no drop removes it.
 *
 * Usage: node scripts/probe-toolprune.mjs
 */

import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomUUID } from 'crypto';

const DENY = ['NotebookEdit', 'WebSearch', 'WebFetch'];

function claude(cwd, args) {
  const result = spawnSync('claude', ['-p', 'hi', '--output-format', 'json', ...args], { cwd, encoding: 'utf8', timeout: 300000 });
  if (result.status !== 0) throw new Error(`claude exited with ${result.status}: ${String(result.stderr).slice(0, 300)}`);
  const parsed = JSON.parse(result.stdout);
  return parsed.usage ?? {};
}

function inputTokens(usage) {
  return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

function repo(root, deny) {
  const dir = mkdtempSync(join(root, 'repo-'));
  if (deny) {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny } }));
  }
  return dir;
}

const root = mkdtempSync(join(tmpdir(), 'omc-toolprune-probe-'));
try {
  const first = {
    withoutRules: [inputTokens(claude(repo(root, null), [])), inputTokens(claude(repo(root, null), []))],
    withRules: [inputTokens(claude(repo(root, DENY), [])), inputTokens(claude(repo(root, DENY), []))],
  };
  const difference = first.withoutRules[0] - first.withRules[0];

  const sessionId = randomUUID();
  const dirWrite = repo(root, null);
  claude(dirWrite, ['--session-id', sessionId]);
  mkdirSync(join(dirWrite, '.claude'), { recursive: true });
  writeFileSync(join(dirWrite, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: DENY } }));
  const resumedWithWrite = claude(dirWrite, ['--resume', sessionId]);

  const controlId = randomUUID();
  const dirControl = repo(root, null);
  claude(dirControl, ['--session-id', controlId]);
  const resumedControl = claude(dirControl, ['--resume', controlId]);

  console.log(JSON.stringify({
    firstPass: { ...first, difference },
    secondPass: {
      withWrite: resumedWithWrite.cache_read_input_tokens ?? 0,
      control: resumedControl.cache_read_input_tokens ?? 0,
    },
  }, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
