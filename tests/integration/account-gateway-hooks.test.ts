/**
 * The loopback gateway of the account pool counts as Anthropic only under the full rule: OMC_ACCOUNT_POOL=anthropic, the port of
 * OMC_ALLOW_LOOPBACK_PROXY_PORT, and http://127.0.0.1:<that port>. The rule is copied into three hook files (the plugin SessionStart script,
 * the installed SessionStart template and the PreToolUse enforcer); each copy is run as a subprocess with the same variants that
 * src/config/models.ts and scripts/provider/lib/env.cjs are checked with.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyHookLibDir } from '../../src/__tests__/helpers/hook-lib.js';

const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
// The standalone template imports ./lib/ at load time; the installer provides that directory from scripts/lib.
const STANDALONE_HOOKS_ROOT = mkdtempSync(join(tmpdir(), 'omc-account-gateway-standalone-'));
copyHookLibDir(join(STANDALONE_HOOKS_ROOT, 'lib'));
copyFileSync(join(PROJECT_ROOT, 'templates', 'hooks', 'session-start.mjs'), join(STANDALONE_HOOKS_ROOT, 'session-start.mjs'));
afterAll(() => rmSync(STANDALONE_HOOKS_ROOT, { recursive: true, force: true }));

const SESSION_START_ENTRYPOINTS = [
  ['scripts/session-start.mjs', join(PROJECT_ROOT, 'scripts', 'session-start.mjs')],
  ['templates/hooks/session-start.mjs', join(STANDALONE_HOOKS_ROOT, 'session-start.mjs')],
] as const;
const PRE_TOOL_ENFORCER = join(PROJECT_ROOT, 'scripts', 'pre-tool-enforcer.mjs');

const GATEWAY = { OMC_ACCOUNT_POOL: 'anthropic', OMC_ALLOW_LOOPBACK_PROXY_PORT: '41007', ANTHROPIC_BASE_URL: 'http://127.0.0.1:41007' };
// Each variant: the environment, and whether the copy must treat the session as a non-Claude provider.
const VARIANTS: [string, Record<string, string>, boolean][] = [
  ['a marked account-pool gateway', GATEWAY, false],
  ['a loopback URL without the marker', { ANTHROPIC_BASE_URL: 'http://127.0.0.1:41007' }, true],
  ['a gateway on another port', { ...GATEWAY, ANTHROPIC_BASE_URL: 'http://127.0.0.1:41008' }, true],
  ['a gateway on localhost', { ...GATEWAY, ANTHROPIC_BASE_URL: 'http://localhost:41007' }, true],
  ['a gateway over https', { ...GATEWAY, ANTHROPIC_BASE_URL: 'https://127.0.0.1:41007' }, true],
  ['a port marker that is not a number', { ...GATEWAY, OMC_ALLOW_LOOPBACK_PROXY_PORT: 'x41007' }, true],
  ['a marked gateway on the HTTP default port 80', { OMC_ACCOUNT_POOL: 'anthropic', OMC_ALLOW_LOOPBACK_PROXY_PORT: '80', ANTHROPIC_BASE_URL: 'http://127.0.0.1:80' }, false],
  ['a marked gateway on port 80 without the port in the URL', { OMC_ACCOUNT_POOL: 'anthropic', OMC_ALLOW_LOOPBACK_PROXY_PORT: '80', ANTHROPIC_BASE_URL: 'http://127.0.0.1' }, false],
];

describe('account-pool gateway rule in the hook copies', () => {
  let dir: string;
  let home: string;
  let project: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'account-gateway-hooks-'));
    home = join(dir, 'home');
    project = join(dir, 'project');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(project, '.git'), { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  // The model-routing override of a SessionStart hook (the model is a Claude model, so only the base URL can make the session non-Claude).
  function sessionStartContext(entrypoint: string, env: Record<string, string>): string {
    const result = spawnSync(process.execPath, [entrypoint], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'account-gateway-hooks', cwd: project }),
      encoding: 'utf-8',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, 'config'),
        CLAUDE_CONFIG_DIR: join(home, 'claude'),
        OMC_STATE_DIR: join(dir, '.omc'),
        OMC_NOTIFY: '0',
        NODE_NO_WARNINGS: '1',
        ANTHROPIC_MODEL: 'claude-sonnet-4-6',
        ...env,
      },
      timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}');
    expect(output.continue).toBe(true);
    return (output.hookSpecificOutput?.additionalContext ?? '') as string;
  }

  describe.each(SESSION_START_ENTRYPOINTS)('%s', (_name, entrypoint) => {
    it.each(VARIANTS)('%s', (_label, env, nonClaude) => {
      const text = sessionStartContext(entrypoint, env);
      if (nonClaude) expect(text).toContain('[MODEL ROUTING OVERRIDE');
      else expect(text).not.toContain('[MODEL ROUTING OVERRIDE');
    }, 20000);
  });

  // The Task gate of the PreToolUse enforcer under forceInherit. A tier alias is resolved through ANTHROPIC_DEFAULT_SONNET_MODEL only when the
  // session counts as a non-Claude provider, so the same call is denied as an Anthropic session would deny it and allowed for a non-Claude one.
  function taskGateReason(env: Record<string, string>): string {
    const result = spawnSync(process.execPath, [PRE_TOOL_ENFORCER], {
      input: JSON.stringify({
        tool_name: 'Task',
        cwd: project,
        session_id: 'account-gateway-hooks',
        transcript_path: '',
        toolInput: { subagent_type: 'probe-agent', description: 'probe', prompt: 'probe', model: 'sonnet' },
      }),
      encoding: 'utf-8',
      timeout: 10000,
      // the enforcer reads the project of the call from the working directory: the repository is not the project of the case
      cwd: project,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_STATE_DIR: '',
        CLAUDE_PLUGIN_ROOT: '',
        OMC_QUIET: '',
        OMC_ROUTING_FORCE_INHERIT: 'true',
        OMC_ACCOUNT_POOL: '',
        OMC_ALLOW_LOOPBACK_PROXY_PORT: '',
        ANTHROPIC_BASE_URL: '',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'acme-large',
        ...env,
      },
    });
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim()) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
    return String(output.hookSpecificOutput?.permissionDecisionReason ?? '');
  }

  it('the Task gate of the enforcer denies the tier alias on an Anthropic base URL (the baseline the marked gateway must match)', () => {
    expect(taskGateReason({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' })).toContain('[MODEL ROUTING]');
  });

  it.each(VARIANTS)('the Task gate of the enforcer, %s', (_label, env, nonClaude) => {
    const reason = taskGateReason(env);
    if (nonClaude) expect(reason).not.toContain('[MODEL ROUTING]');
    else expect(reason).toContain('[MODEL ROUTING]');
  });
});
