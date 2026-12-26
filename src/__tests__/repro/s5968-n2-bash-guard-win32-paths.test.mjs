/* global process, URL */
// Reproduces the Windows path defect of scripts/provider/provider-bash-guard.cjs (fileReason): the task-directory and .git
// checks compare "/"-separated strings, so Windows paths written with "\" are judged wrongly
// (D167-N1, D167-N2, D04774, D04749). Windows only.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const guard = require(fileURLToPath(new URL('../../../scripts/provider/provider-bash-guard.cjs', import.meta.url)));

const TASK = 'C:\\s5968-task';
const env = { OMC_PROVIDER_FILE_ROOT: TASK };
const answer = (input) => guard.guardResponse({ tool_name: 'Write', tool_input: { file_path: input } }, env);
const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
const reasonOf = (r) => r?.hookSpecificOutput?.permissionDecisionReason ?? '';

describe.runIf(process.platform === 'win32')('provider file guard on Windows paths', () => {
  it('[D167-N1] [D167-N2] [D04774] [D04749] a write into .git under the task directory is denied for the .git rule, a write to a plain file in the task directory is allowed', () => {
    const gitWrite = answer(`${TASK}\\.git\\hooks\\pre-commit`);
    expect(denied(gitWrite), 'write into .git is denied').toBe(true);
    expect(reasonOf(gitWrite), 'the denial comes from the .git rule').toMatch(/\.git, \.claude or \.omc/);
    expect(denied(answer(`${TASK}\\src\\a.txt`)), 'write inside the task directory is allowed').toBe(false);
  });
});
