/* global process, URL */
// The state directories of a provider session on Windows: the guard reads them from the environment as written (backslash paths),
// and it compares them with the slash form of the path a file tool names. Both spellings must match, or a credential file under
// the state directory is readable. Windows only.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';

const require = createRequire(import.meta.url);
const guard = require(fileURLToPath(new URL('../../../scripts/provider/provider-bash-guard.cjs', import.meta.url)));

const PROVIDER_STATE = 'C:\\omc-win32-state';
const ACCOUNTS_STATE = 'C:\\omc-win32-accounts';
const read = (file_path, env) => guard.guardResponse({ tool_name: 'Read', tool_input: { file_path } }, env);
const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
const reasonOf = (r) => r?.hookSpecificOutput?.permissionDecisionReason ?? '';

describe.runIf(process.platform === 'win32')('provider credential guard on Windows state directories', () => {
  it('a read of a settings copy under OMC_PROVIDER_STATE_DIR/worker-settings is denied as a credential file', () => {
    const env = { OMC_PROVIDER_STATE_DIR: PROVIDER_STATE };
    const r = read(`${PROVIDER_STATE}\\worker-settings\\session-1.json`, env);
    expect(denied(r), 'the settings copy is denied').toBe(true);
    expect(reasonOf(r), 'the denial comes from the credential-file rule').toMatch(/credential/);
  });

  it('a read of a file under OMC_ACCOUNTS_STATE_DIR is denied in an account session', () => {
    const env = { OMC_ACCOUNT_POOL: '1', OMC_ACCOUNTS_STATE_DIR: ACCOUNTS_STATE };
    const r = read(`${ACCOUNTS_STATE}\\accounts.json`, env);
    expect(denied(r), 'the accounts file is denied').toBe(true);
    expect(reasonOf(r), 'the denial comes from the credential-file rule').toMatch(/credential/);
  });

  it('a Grep of the parent of a directory in protectedDirs is denied', () => {
    const env = { OMC_ACCOUNT_POOL: '1', OMC_ACCOUNTS_GUARD: JSON.stringify({ protectedDirs: [ACCOUNTS_STATE] }) };
    const r = guard.guardResponse({ tool_name: 'Grep', tool_input: { path: 'C:\\' } }, env);
    expect(denied(r), 'the parent of the protected directory is denied').toBe(true);
    expect(reasonOf(r), 'the denial comes from the protected-directory rule').toMatch(/directory that holds credential files/);
  });
});
