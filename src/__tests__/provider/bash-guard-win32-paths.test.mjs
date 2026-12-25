/* global process */
// Reproduces the Windows path defect of scripts/provider/provider-bash-guard.cjs (fileReason): the task-directory and .git
// checks compare "/"-separated strings, so Windows paths written with "\" are judged wrongly
//. Windows only.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const guard = require(fileURLToPath(new URL('../../../scripts/provider/provider-bash-guard.cjs', import.meta.url)));

const TASK = 'C:\\win32-task';
const env = { OMC_PROVIDER_FILE_ROOT: TASK };
const answer = (input) => guard.guardResponse({ tool_name: 'Write', tool_input: { file_path: input } }, env);
const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
const reasonOf = (r) => r?.hookSpecificOutput?.permissionDecisionReason ?? '';

describe.runIf(process.platform === 'win32')('provider file guard on Windows paths', () => {
  it('a write into .git under the task directory is denied for the .git rule, a write to a plain file in the task directory is allowed', () => {
    const gitWrite = answer(`${TASK}\\.git\\hooks\\pre-commit`);
    expect(denied(gitWrite), 'write into .git is denied').toBe(true);
    expect(reasonOf(gitWrite), 'the denial comes from the .git rule').toMatch(/\.git/);
    expect(denied(answer(`${TASK}\\src\\a.txt`)), 'write inside the task directory is allowed').toBe(false);
  });

  it('a user pattern written in the native spelling denies a Read of the file it names', () => {
    const guarded = { OMC_PROVIDER_FILE_ROOT: TASK, OMC_PROVIDER_GUARD: JSON.stringify({ extraProtectedPatterns: ['win32-task\\\\secret'] }) };
    const r = guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: `${TASK}\\secret.txt` } }, guarded);
    expect(denied(r), 'the native spelling of the file matches the pattern').toBe(true);
  });
});

// The POSIX side of the same change: a pattern written for the Windows spelling is matched on the command text, not on its backslashes kept.
describe.runIf(process.platform !== 'win32')('provider Bash guard on POSIX commands', () => {
  it('a pattern in the Windows spelling does not deny a command that matches it only with backslashes kept', () => {
    const guarded = { OMC_PROVIDER_GUARD: JSON.stringify({ extraProtectedPatterns: ['win32-task\\\\secret'] }) };
    const r = guard.guardResponse({ tool_name: 'Bash', tool_input: { command: 'cat /tmp/win32-task\\secret.txt' } }, guarded);
    expect(denied(r), 'the command is not denied on POSIX').toBe(false);
  });
});
