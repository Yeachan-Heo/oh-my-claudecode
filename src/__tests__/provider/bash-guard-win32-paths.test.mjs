/* global process, URL */
// Reproduces the Windows path defect of scripts/provider/provider-bash-guard.cjs (fileReason): the task-directory and .git
// checks compare "/"-separated strings, so Windows paths written with "\" are judged wrongly
//. Windows only.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';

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
    expect(reasonOf(gitWrite), 'the denial comes from the .git rule').toMatch(/write to a \.git component/);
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

// Case rules of the file guard: darwin and win32 compare path components in lower case, Linux keeps the spelling. process.platform is read on each
// call, so it is faked for one call here and restored right after it (afterwards in every case, also when the call throws).
// Skipped on Windows: there the platform is real, and the cases below fake darwin and linux for one call each.
describe.skipIf(process.platform === 'win32')('file guard case rules with the platform faked (any host)', () => {
  const { homedir, tmpdir } = require('node:os');
  const { join } = require('node:path');
  const { mkdtempSync, realpathSync } = require('node:fs');
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const TASK_DIR = realpathSync(mkdtempSync(join(tmpdir(), 's5980-zadanie-')));
  const onPlatform = (value, fn) => {
    Object.defineProperty(process, 'platform', { value });
    try { return fn(); } finally { Object.defineProperty(process, 'platform', platformDescriptor); }
  };
  const writeTo = (file_path, env = { OMC_PROVIDER_FILE_ROOT: TASK_DIR }) => guard.guardResponse({ tool_name: 'Write', tool_input: { file_path } }, env);

  it('a Write to .GIT/hooks/pre-commit under the task directory is denied on darwin, and on Linux the upper-case spelling passes as before', () => {
    const file = `${TASK_DIR}/.GIT/hooks/pre-commit`;
    const onDarwin = onPlatform('darwin', () => writeTo(file));
    expect(denied(onDarwin), 'denied on darwin').toBe(true);
    expect(reasonOf(onDarwin), 'the denial comes from the .git rule').toMatch(/write to a \.git component/);
    expect(denied(onPlatform('linux', () => writeTo(file))), 'Linux keeps the spelling: .GIT is not .git').toBe(false);
    expect(denied(onPlatform('linux', () => writeTo(`${TASK_DIR}/.git/hooks/pre-commit`))), 'the lower-case .git is denied on Linux').toBe(true);
  });

  it('a Write to ~/.CLAUDE/Settings.json (task directory = home) is denied on darwin and passes on Linux', () => {
    const env = { OMC_PROVIDER_FILE_ROOT: homedir() };
    const file = join(homedir(), '.CLAUDE', 'Settings.json');
    expect(denied(onPlatform('darwin', () => writeTo(file, env))), 'denied on darwin').toBe(true);
    expect(denied(onPlatform('linux', () => writeTo(file, env))), 'passes on Linux').toBe(false);
  });

  it('a file in the task directory written with other letter case passes on darwin and is outside the task directory on Linux', () => {
    const file = `${TASK_DIR.toUpperCase()}/plik.txt`;
    expect(denied(onPlatform('darwin', () => writeTo(file))), 'darwin compares in lower case').toBe(false);
    const onLinux = onPlatform('linux', () => writeTo(file));
    expect(denied(onLinux), 'Linux compares the spelling').toBe(true);
    expect(reasonOf(onLinux)).toMatch(/outside the task directory/);
  });

  it('an account session on darwin does not read <accounts>/state.json through Bash, whatever the letter case of the directory', () => {
    const accounts = join(homedir(), 'Konta-S5980');
    const accountEnv = { OMC_ACCOUNT_POOL: '1', OMC_ACCOUNTS_STATE_DIR: accounts };
    const bashCat = (command) => guard.guardResponse({ tool_name: 'Bash', tool_input: { command } }, accountEnv);
    expect(denied(onPlatform('darwin', () => bashCat(`cat ${accounts}/state.json`))), 'the directory as written').toBe(true);
    expect(denied(onPlatform('darwin', () => bashCat(`cat ${accounts.toLowerCase()}/state.json`))), 'the directory in lower case').toBe(true);
  });
});
