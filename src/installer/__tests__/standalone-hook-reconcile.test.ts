import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { integrityStateDir, readBaseline, storeBaseline, verifyHookIntegrity } from '../../../scripts/lib/hook-integrity.mjs';
import { captureAsk, captureWish } from '../../../scripts/lib/wishlist.mjs';

const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
const originalHome = process.env.HOME;

let testClaudeDir: string;
let testHomeDir: string;

async function loadInstaller() {
  vi.resetModules();
  return import('../index.js');
}

function writePluginFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function writeCompletePluginPayload(root: string): void {
  writePluginFile(join(root, 'dist', 'hooks', 'skill-bridge.cjs'), 'console.log("skill bridge");\n');
  writePluginFile(join(root, 'bridge', 'cli.cjs'), 'console.log("bridge");\n');
  writePluginFile(join(root, 'bridge', 'claude-md-coordinator.cjs'), 'console.log("CLAUDE.md coordinator");\n');
  writePluginFile(join(root, 'hooks', 'hooks.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node test.mjs' }] }] },
  }));
  writePluginFile(join(root, 'skills', 'plan', 'SKILL.md'), '# plan\n');
  writePluginFile(join(root, 'commands', 'omc-setup.md'), 'Read skills/omc-setup/SKILL.md and pass $ARGUMENTS.\n');
  writePluginFile(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'oh-my-claudecode',
    commands: './commands/',
    skills: ['./skills/plan/'],
  }, null, 2));
  writePluginFile(join(root, 'package.json'), JSON.stringify({ name: 'oh-my-claude-sisyphus', version: '9.9.9' }, null, 2));
  writePluginFile(
    join(root, 'docs', 'CLAUDE.md'),
    readFileSync(join(process.cwd(), 'docs', 'CLAUDE.md'), 'utf-8'),
  );
}

function shippedStandaloneHookPayload(filename: string, location: 'hooks' | 'hooks/lib'): string {
  if (location === 'hooks') {
    if (filename === 'find-node.sh' || filename === 'workflow-drift-guard.mjs') {
      return readFileSync(join(process.cwd(), 'scripts', filename), 'utf-8');
    }
    return readFileSync(join(process.cwd(), 'templates', 'hooks', filename), 'utf-8');
  }

  if (filename === 'state-lock.mjs') {
    return readFileSync(join(process.cwd(), 'templates', 'hooks', 'lib', filename), 'utf-8');
  }
  return readFileSync(join(process.cwd(), 'scripts', 'lib', filename), 'utf-8');
}

// Shared helpers the installer copies from scripts/lib into hooks/lib.
const STANDALONE_HOOK_LIB_FILES = [
  'agent-model-config.mjs',
  'atomic-write.mjs',
  'beads-detect.mjs',
  'bounded-git-timeout.mjs',
  'cache-occupancy.mjs',
  'completion-claim.mjs',
  'config-dir.mjs',
  'conflict-scan.mjs',
  'context-text-sanitize.mjs',
  'discipline.mjs',
  'edit-apply.mjs',
  'edit-file-targets.mjs',
  'effect-accept.mjs',
  'effect-guard.mjs',
  'end-gates.mjs',
  'external-llm.mjs',
  'failure-series-state.mjs',
  'finalize-config.mjs',
  'finalize-receipts.mjs',
  'finalize-verdict.mjs',
  'github-account.mjs',
  'global-state-root.mjs',
  'jev-endpoint.mjs',
  'jev-failure-series.mjs',
  'jev-failure-signature.mjs',
  'jev-mask.mjs',
  'kernel-path.mjs',
  'mcp-config.mjs',
  'mcp-list-record.mjs',
  'memory-egress.mjs',
  'memory-project.mjs',
  'memory-root.mjs',
  'memory-switch.cjs',
  'model-routing-override-message.mjs',
  'non-interactive-env.mjs',
  'off-record-gate.mjs',
  'onepassword.mjs',
  'owned-processes.mjs',
  'patch-targets.mjs',
  'precompact-publisher.mjs',
  'precompact-restore.mjs',
  'private-tags.mjs',
  'project-requirements.mjs',
  'push-check.mjs',
  'regular-file.mjs',
  'requirement-names.mjs',
  'research-gate.mjs',
  'sandbox-guard.mjs',
  'secret-audit.mjs',
  'secret-command.cjs',
  'secret-hook.mjs',
  'secret-literals.mjs',
  'secret-mask.mjs',
  'secret-store.mjs',
  'secret-substitute.mjs',
  'session-guard.mjs',
  'session-owner.mjs',
  'session-recover-host.mjs',
  'session-recover.mjs',
  'shell-options.mjs',
  'shell-parse.mjs',
  'shell-wrappers.mjs',
  'skill-curator-lock.mjs',
  'skill-entitlements.mjs',
  'skill-state-gates.mjs',
  'skill-states.mjs',
  'ssh-agent-link.mjs',
  'stalled-waiters.mjs',
  'state-root.mjs',
  'stdin.mjs',
  'stop-reasons.mjs',
  'team-api-text-command.mjs',
  'team-mail-start.mjs',
  'team-mail.mjs',
  'team-worker-reports.mjs',
  'tool-groups.mjs',
  'tool-output-redact.mjs',
  'utf8-bom.mjs',
  'whats-new-manifest.mjs',
  'whats-new-notice.mjs',
  'windows-search.mjs',
  'wishlist.mjs',
  'work-context.mjs',
  'worker-conversation.mjs',
  'workflow-profile-runtime.mjs',
  'workflow-stage-prompts.mjs',
];

// The environment of a standalone hook run: no plugin, no skip switch, and no dispatcher or opt-in switch left from the caller.
function standaloneHookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ['CLAUDE_PLUGIN_ROOT', 'DISABLE_OMC', 'OMC_HANDOFF', 'OMC_HOME', 'OMC_PLAN_TURN_GUARD', 'OMC_SKIP_HOOKS', 'OMC_STOP_DISPATCH_CHILD', 'OMC_STOP_PRIMARY']) {
    delete env[name];
  }
  return { ...env, CLAUDE_CONFIG_DIR: testClaudeDir, HOME: testHomeDir, USERPROFILE: testHomeDir, OMC_NOTIFY: '0', OMC_HOOK_BACKGROUND_CHILD: '1', ...extra };
}

function makeModifiedGitRepo(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-standalone-simplifier-repo-')));
  const identity = { GIT_AUTHOR_NAME: 'OMC Test', GIT_AUTHOR_EMAIL: 'omc-test@example.com', GIT_COMMITTER_NAME: 'OMC Test', GIT_COMMITTER_EMAIL: 'omc-test@example.com' };
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'app.ts'), 'export const value = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env: { ...process.env, ...identity }, stdio: 'ignore' });
  writeFileSync(join(dir, 'app.ts'), 'export const value = 2;\n');
  return dir;
}

function runStandaloneSimplifier(projectDir: string, omcHome: string, input: Record<string, unknown>): Record<string, unknown> {
  const run = spawnSync(process.execPath, [join(testClaudeDir, 'hooks', 'code-simplifier.mjs')], {
    input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'standalone-simplifier', cwd: projectDir, ...input }),
    encoding: 'utf-8',
    env: standaloneHookEnv({ OMC_HOME: omcHome }),
    timeout: 15000,
  });
  return JSON.parse(run.stdout.trim()) as Record<string, unknown>;
}

describe('install() standalone hook reconciliation', () => {
  beforeEach(() => {
    testClaudeDir = mkdtempSync(join(tmpdir(), 'omc-standalone-hooks-'));
    testHomeDir = mkdtempSync(join(tmpdir(), 'omc-home-'));
    mkdirSync(testHomeDir, { recursive: true });
    writeFileSync(join(testHomeDir, 'CLAUDE.md'), '# test home claude');
    process.env.CLAUDE_CONFIG_DIR = testClaudeDir;
    process.env.HOME = testHomeDir;
    delete process.env.CLAUDE_PLUGIN_ROOT;
  });

  afterEach(() => {
    rmSync(testClaudeDir, { recursive: true, force: true });
    rmSync(testHomeDir, { recursive: true, force: true });
    if (originalClaudeConfigDir !== undefined) {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    if (originalPluginRoot !== undefined) {
      process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot;
    } else {
      delete process.env.CLAUDE_PLUGIN_ROOT;
    }
    if (originalHome !== undefined) {
      process.env.HOME = originalHome;
    } else {
      delete process.env.HOME;
    }
  });

  it('restores OMC settings hooks for standalone installs during forced reconciliation', async () => {
    const settingsPath = join(testClaudeDir, 'settings.json');
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({ hooks: {} }, null, 2));

    const { install } = await loadInstaller();
    const result = install({
      force: true,
      skipClaudeCheck: true,
    });

    const writtenSettings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as {
      hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };

    expect(result.success).toBe(true);
    expect(result.hooksConfigured).toBe(true);
    expect(writtenSettings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command).toBe(
      `node "${join(testClaudeDir, 'hooks', 'keyword-detector.mjs').replace(/\\/g, '/')}"`,
    );
    expect(writtenSettings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command).toBe(
      `node "${join(testClaudeDir, 'hooks', 'session-start.mjs').replace(/\\/g, '/')}"`,
    );
    expect((writtenSettings as { statusLine?: { command?: string } }).statusLine?.command).toContain(
      `${join(testClaudeDir, 'hud', 'omc-hud.mjs').replace(/\\/g, '/')}`,
    );
    expect((writtenSettings as { statusLine?: { command?: string } }).statusLine?.command).toContain('omc-hud-cache.sh');
    expect(readFileSync(join(testClaudeDir, 'hud', 'omc-hud-cache.sh'), 'utf-8')).toContain('HUD cached statusLine launcher');
    expect(readFileSync(join(testClaudeDir, 'hud', 'omc-hud.mjs'), 'utf-8')).toContain(
      'const { getClaudeConfigDir } = await import(pathToFileURL(join(__dirname, "lib", "config-dir.mjs")).href);',
    );
    expect(readFileSync(join(testClaudeDir, 'hud', 'lib', 'config-dir.mjs'), 'utf-8')).toContain(
      'export function getClaudeConfigDir()',
    );
    expect(readFileSync(join(testClaudeDir, 'hooks', 'lib', 'config-dir.mjs'), 'utf-8')).toContain(
      'export function getClaudeConfigDir()',
    );
    expect(readFileSync(join(testClaudeDir, 'hooks', 'keyword-detector.mjs'), 'utf-8')).toContain('Ralph keywords');
    expect(readFileSync(join(testClaudeDir, 'hooks', 'pre-tool-use.mjs'), 'utf-8')).toContain('PreToolUse');
    expect(readFileSync(join(testClaudeDir, 'hooks', 'code-simplifier.mjs'), 'utf-8')).toContain('Code Simplifier');
  });

  it('copies the complete standalone hooks/lib helper set from scripts/lib', async () => {
    const { install } = await loadInstaller();
    const result = install({
      force: true,
      skipClaudeCheck: true,
    });

    expect(result.success).toBe(true);
    for (const filename of STANDALONE_HOOK_LIB_FILES) {
      expect(readFileSync(join(testClaudeDir, 'hooks', 'lib', filename))).toEqual(
        readFileSync(join(process.cwd(), 'scripts', 'lib', filename)),
      );
    }
  });

  it('lists the same helper files as the installer constant, so a later edit of either one fails here', async () => {
    const installer = await loadInstaller();
    expect([...STANDALONE_HOOK_LIB_FILES].sort()).toEqual([...installer.STANDALONE_HOOK_LIB_FILES].sort());
  });

  it('keeps the installer helper list in alphabetical order', async () => {
    const installer = await loadInstaller();
    expect([...installer.STANDALONE_HOOK_LIB_FILES]).toEqual([...installer.STANDALONE_HOOK_LIB_FILES].sort());
  });

  it('installs the Windows host reader that the installed session-recover.mjs spawns from its own directory', async () => {
    const source = readFileSync(join(process.cwd(), 'scripts', 'lib', 'session-recover.mjs'), 'utf-8');
    expect(source).toContain("new URL('./session-recover-host.mjs', import.meta.url)");
    const installer = await loadInstaller();
    expect(installer.STANDALONE_HOOK_LIB_FILES).toContain('session-recover-host.mjs');
  });

  it('loads the memory root from the installed hooks/lib, so every helper it imports is installed', async () => {
    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    expect(result.success).toBe(true);
    const rootUrl = pathToFileURL(join(testClaudeDir, 'hooks', 'lib', 'memory-root.mjs')).href;
    const loaded = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `const root = await import(${JSON.stringify(rootUrl)}); if (typeof root.memoryOmcRoot !== 'function') process.exit(3);`],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(loaded.status, loaded.stderr).toBe(0);
  });

  it('loads session-guard.mjs from the installed hooks/lib, so every helper it imports is installed', async () => {
    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    expect(result.success).toBe(true);
    const guardUrl = pathToFileURL(join(testClaudeDir, 'hooks', 'lib', 'session-guard.mjs')).href;
    const loaded = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `const guard = await import(${JSON.stringify(guardUrl)}); if (typeof guard.freezeVerdict !== 'function') process.exit(3);`],
      { encoding: 'utf8', timeout: 15_000 },
    );
    expect(loaded.status, loaded.stderr).toBe(0);
  });

  it('keeps a private block out of the state files of the installed keyword detector with OMC_PRIVATE_TAGS=1', async () => {
    const { install } = await loadInstaller();
    expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);

    const stateDir = mkdtempSync(join(tmpdir(), 'omc-standalone-private-state-'));
    const cwd = mkdtempSync(join(tmpdir(), 'omc-standalone-private-cwd-'));
    try {
      // Runs the installed template, not scripts/keyword-detector.mjs: the hook imports its private-tags helper from hooks/lib.
      execFileSync(process.execPath, [join(testClaudeDir, 'hooks', 'keyword-detector.mjs')], {
        cwd,
        input: JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          cwd,
          session_id: 'sess-standalone-private',
          prompt: 'ralph this task in src/app.ts <private>token=abc</private> now',
        }),
        encoding: 'utf-8',
        env: {
          ...process.env,
          NODE_ENV: 'test',
          DISABLE_OMC: '',
          OMC_SKIP_HOOKS: '',
          OMC_TEAM_WORKER: '',
          CLAUDE_PLUGIN_ROOT: '',
          CLAUDE_CONFIG_DIR: testClaudeDir,
          HOME: testHomeDir,
          USERPROFILE: testHomeDir,
          OMC_STATE_DIR: stateDir,
          OMC_PRIVATE_TAGS: '1',
        },
        timeout: 15000,
      });

      const jsonFiles = readdirSync(stateDir, { recursive: true, encoding: 'utf-8' }).filter((entry) => entry.endsWith('.json'));
      const stored = jsonFiles.map((entry) => readFileSync(join(stateDir, entry), 'utf-8')).join('\n');
      // The prompt is stored without its private block, so a stored prompt proves the hook ran.
      expect(stored).toContain('src/app.ts');
      expect(stored).not.toContain('token=abc');
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('counts wish turns and shows the wish summary from the standalone hooks with OMC_WISHLIST=1', async () => {
    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true, skipHud: true });
    expect(result.success).toBe(true);
    expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'wishlist.mjs'))).toBe(true);

    const repo = mkdtempSync(join(tmpdir(), 'omc-standalone-wishes-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const omcRoot = join(repo, '.omc');
      const runHook = (hook: 'keyword-detector.mjs' | 'session-start.mjs', body: Record<string, unknown>, wishlist: string): string => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: testHomeDir,
          USERPROFILE: testHomeDir,
          CLAUDE_CONFIG_DIR: testClaudeDir,
          CLAUDE_PLUGIN_ROOT: '',
          OMC_NOTIFY: '0',
          OMC_HOOK_BACKGROUND_CHILD: '1',
          OMC_WISHLIST: wishlist,
        };
        delete env.OMC_STATE_DIR;
        const run = spawnSync(process.execPath, [join(testClaudeDir, 'hooks', hook)], {
          cwd: repo,
          input: JSON.stringify({ session_id: 'standalone-wishes', cwd: repo, ...body }),
          encoding: 'utf8',
          timeout: 15_000,
          env,
        });
        expect(run.status, run.stderr).toBe(0);
        return run.stdout.trim();
      };
      const prompt = { hook_event_name: 'UserPromptSubmit', prompt: 'hello there' };
      const sessionStart = { hook_event_name: 'SessionStart', source: 'startup' };
      const capture = (wishKey: string, text: string) =>
        captureWish(omcRoot, { wish_key: wishKey, kind: 'question', text, evidence: 'src/menu.ts:3' }).status;

      runHook('keyword-detector.mjs', prompt, '1');
      expect(capture('ux:a', 'Keep the menu?')).toBe('accepted');
      expect(capture('ux:b', 'Rename the panel?')).toBe('wish_limit_turn');

      // The next prompt counts a new turn, so a second wish is accepted.
      runHook('keyword-detector.mjs', prompt, '1');
      expect(capture('ux:b', 'Rename the panel?')).toBe('accepted');

      const on = JSON.parse(runHook('session-start.mjs', sessionStart, '1')) as { hookSpecificOutput?: { additionalContext?: string } };
      expect(on.hookSpecificOutput?.additionalContext ?? '').toContain('[WISHES 2 open]');

      const off = JSON.parse(runHook('session-start.mjs', sessionStart, '')) as { hookSpecificOutput?: { additionalContext?: string } };
      expect(off.hookSpecificOutput?.additionalContext ?? '').not.toContain('[WISHES');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it('shows the open questions at the standalone SessionStart only with OMC_WISHLIST=1 and a top-level session', async () => {
    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true, skipHud: true });
    expect(result.success).toBe(true);
    expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'wishlist.mjs'))).toBe(true);

    const repo = mkdtempSync(join(tmpdir(), 'omc-standalone-questions-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const made = captureAsk(join(repo, '.omc'), { question: 'Keep the old endpoint?', assumption: 'keep going' });
      expect(made.status).toBe('accepted');
      const askId = made.ask_id ?? '';
      expect(askId).not.toBe('');

      const runHook = (wishlist: string, extraEnv: Record<string, string> = {}): { systemMessage: string; additionalContext: string } => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: testHomeDir,
          USERPROFILE: testHomeDir,
          CLAUDE_CONFIG_DIR: testClaudeDir,
          CLAUDE_PLUGIN_ROOT: '',
          OMC_NOTIFY: '0',
          OMC_HOOK_BACKGROUND_CHILD: '1',
          OMC_WISHLIST: wishlist,
        };
        delete env.OMC_STATE_DIR;
        delete env.CLAUDE_CODE_ENTRYPOINT;
        delete env.OMC_TEAM_WORKER;
        delete env.OMC_WORKER_LEAN_START;
        Object.assign(env, extraEnv);
        const run = spawnSync(process.execPath, [join(testClaudeDir, 'hooks', 'session-start.mjs')], {
          cwd: repo,
          input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'standalone-questions', cwd: repo }),
          encoding: 'utf8',
          timeout: 15_000,
          env,
        });
        expect(run.status, run.stderr).toBe(0);
        const parsed = JSON.parse(run.stdout.trim()) as { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };
        return { systemMessage: parsed.systemMessage ?? '', additionalContext: parsed.hookSpecificOutput?.additionalContext ?? '' };
      };

      const on = runHook('1');
      expect(on.systemMessage).toContain('1 question waits for your answer:');
      expect(on.systemMessage).toContain(askId);
      expect(on.systemMessage).toContain(`omc answer ${askId}`);
      // The questions are the person's; the model context gets none of them.
      expect(on.additionalContext).not.toContain('Keep the old endpoint?');

      const off = runHook('');
      expect(off.systemMessage).not.toContain('for your answer');
      expect(off.systemMessage).not.toContain(askId);

      // A headless run (claude -p) is not the session the person reads: no questions at its start.
      const headless = runHook('1', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
      expect(headless.systemMessage).not.toContain('for your answer');
      expect(headless.systemMessage).not.toContain(askId);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, 60_000);

  it('wires the opt-in beads hint into the standalone SessionStart hook with and without a workspace marker', async () => {
    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true, skipHud: true });
    expect(result.success).toBe(true);
    expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'beads-detect.mjs'))).toBe(true);

    const repo = mkdtempSync(join(tmpdir(), 'omc-standalone-beads-'));
    try {
      mkdirSync(join(repo, '.beads'));
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const runHook = (hookCwd: string, extraEnv: Record<string, string> = {}) => spawnSync(
        process.execPath,
        [join(testClaudeDir, 'hooks', 'session-start.mjs')],
        {
          cwd: hookCwd,
          input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'standalone-beads', cwd: hookCwd }),
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...process.env,
            HOME: testHomeDir,
            USERPROFILE: testHomeDir,
            CLAUDE_CONFIG_DIR: testClaudeDir,
            CLAUDE_PLUGIN_ROOT: '',
            OMC_STATE_DIR: '',
            OMC_NOTIFY: '0',
            // A detached update-cache refresh would write under CLAUDE_CONFIG_DIR after the hook returns, racing afterEach's
            // rmSync. The guard OMC_HOOK_BACKGROUND_CHILD=1 is the existing way to stop that spawn; the test does not need it.
            OMC_HOOK_BACKGROUND_CHILD: '1',
            ...extraEnv,
          },
        },
      );

      const on = runHook(repo, { OMC_BEADS_DETECT: '1' });
      expect(on.status, on.stderr).toBe(0);
      const onOutput = JSON.parse(on.stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
      expect(onOutput.hookSpecificOutput?.additionalContext ?? '').toContain('bd prime');

      const off = runHook(repo);
      expect(off.status, off.stderr).toBe(0);
      const offOutput = JSON.parse(off.stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
      expect(offOutput.hookSpecificOutput?.additionalContext ?? '').not.toContain('bd prime');

      const noWorkspace = mkdtempSync(join(tmpdir(), 'omc-standalone-beads-noworkspace-'));
      try {
        mkdirSync(join(noWorkspace, '.beads'));
        const noWorkspaceRun = runHook(noWorkspace, { OMC_BEADS_DETECT: '1' });
        expect(noWorkspaceRun.status, noWorkspaceRun.stderr).toBe(0);
        const noWorkspaceOutput = JSON.parse(noWorkspaceRun.stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
        expect(noWorkspaceOutput.hookSpecificOutput?.additionalContext ?? '').toContain('bd prime');
      } finally {
        rmSync(noWorkspace, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('wires the opt-in conflict hint into the standalone PostToolUse hook for a Read of a conflicted file', async () => {
    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true, skipHud: true });
    expect(result.success).toBe(true);
    expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'conflict-scan.mjs'))).toBe(true);
    expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'tool-groups.mjs'))).toBe(true);

    const repo = mkdtempSync(join(tmpdir(), 'omc-standalone-conflict-'));
    try {
      writeFileSync(join(repo, 'merge.txt'), 'keep\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n');
      const runHook = (toolInput: Record<string, unknown>, conflictHint: string) => spawnSync(
        process.execPath,
        [join(testClaudeDir, 'hooks', 'post-tool-use.mjs')],
        {
          cwd: repo,
          input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: toolInput, cwd: repo }),
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...process.env,
            HOME: testHomeDir,
            USERPROFILE: testHomeDir,
            CLAUDE_CONFIG_DIR: testClaudeDir,
            CLAUDE_PLUGIN_ROOT: '',
            OMC_CONFLICT_HINT: conflictHint,
          },
        },
      );
      const additionalContextOf = (run: ReturnType<typeof runHook>) => {
        expect(run.status, run.stderr).toBe(0);
        const output = JSON.parse(run.stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
        return output.hookSpecificOutput?.additionalContext ?? '';
      };

      expect(additionalContextOf(runHook({ file_path: 'merge.txt' }, '1')))
        .toContain('Merge conflict markers: 1 conflict in merge.txt, at L2-6.');
      expect(additionalContextOf(runHook({ file_path: 'merge.txt', offset: 3 }, '1'))).toBe('');
      expect(additionalContextOf(runHook({ file_path: 'merge.txt' }, ''))).toBe('');
      // A bare marker (no label) is a conflict too, as in the plugin hook.
      writeFileSync(join(repo, 'bare.txt'), 'keep\n<<<<<<<\nours\n=======\ntheirs\n>>>>>>>\n');
      expect(additionalContextOf(runHook({ file_path: 'bare.txt' }, '1')))
        .toContain('Merge conflict markers: 1 conflict in bare.txt, at L2-6.');
      // A removed character in the path is written escaped, never as the character itself.
      writeFileSync(join(repo, 'merge\u200b.txt'), 'keep\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n');
      const escaped = additionalContextOf(runHook({ file_path: 'merge\u200b.txt' }, '1'));
      expect(escaped).toContain('Merge conflict markers: 1 conflict in "merge');
      expect(escaped).not.toContain('\u200b');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('tells the standalone SessionStart hook that OMC_AUTO_MEMORY does nothing without the plugin', async () => {
    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true, skipHud: true });
    expect(result.success).toBe(true);

    const repo = mkdtempSync(join(tmpdir(), 'omc-standalone-auto-memory-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const runHook = (autoMemory: string) => spawnSync(
        process.execPath,
        [join(testClaudeDir, 'hooks', 'session-start.mjs')],
        {
          cwd: repo,
          input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'standalone-auto-memory', cwd: repo }),
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...process.env,
            HOME: testHomeDir,
            USERPROFILE: testHomeDir,
            CLAUDE_CONFIG_DIR: testClaudeDir,
            CLAUDE_PLUGIN_ROOT: '',
            OMC_STATE_DIR: '',
            OMC_NOTIFY: '0',
            OMC_HOOK_BACKGROUND_CHILD: '1',
            OMC_AUTO_MEMORY: autoMemory,
          },
        },
      );
      const notice = 'OMC_AUTO_MEMORY=1 has no effect in a standalone install';
      const on = runHook('1');
      expect(on.status, on.stderr).toBe(0);
      expect((JSON.parse(on.stdout.trim()) as { systemMessage?: string }).systemMessage ?? '').toContain(notice);

      const off = runHook('');
      expect(off.status, off.stderr).toBe(0);
      expect((JSON.parse(off.stdout.trim()) as { systemMessage?: string }).systemMessage ?? '').not.toContain(notice);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('installs every ./lib helper that a shipped hook template imports, directly or through another helper', async () => {
    const { install } = await loadInstaller();
    const result = install({
      force: true,
      skipClaudeCheck: true,
    });

    expect(result.success).toBe(true);
    const templatesHooksDir = join(process.cwd(), 'templates', 'hooks');
    const importedHelpers = new Set<string>();
    for (const entry of readdirSync(templatesHooksDir)) {
      if (!entry.endsWith('.mjs')) continue;
      const source = readFileSync(join(templatesHooksDir, entry), 'utf-8');
      for (const match of source.matchAll(/['"]\.\/lib\/([^'"]+)['"]/g)) {
        importedHelpers.add(match[1]);
      }
    }

    expect(importedHelpers.size).toBeGreaterThan(0);
    // A helper imports other helpers (work-context.mjs imports regular-file.mjs): the closure is what the hook needs at run time.
    const pending = [...importedHelpers];
    const closure = new Set<string>();
    while (pending.length > 0) {
      const filename = pending.pop()!;
      if (closure.has(filename)) continue;
      closure.add(filename);
      const source = join(process.cwd(), 'scripts', 'lib', filename);
      if (!existsSync(source)) continue; // state-lock.mjs is a bridge written by the installer, not a scripts/lib file
      for (const match of readFileSync(source, 'utf-8').matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)) {
        pending.push(match[1]);
      }
    }
    expect(closure.has('regular-file.mjs')).toBe(true);
    for (const filename of closure) {
      expect(existsSync(join(testClaudeDir, 'hooks', 'lib', filename)), filename).toBe(true);
    }
  });

  it('repairs stale partial standalone hooks/lib payloads before hook entrypoints are refreshed', async () => {
    const hooksDir = join(testClaudeDir, 'hooks');
    const hooksLibDir = join(hooksDir, 'lib');
    mkdirSync(hooksLibDir, { recursive: true });
    writeFileSync(join(hooksLibDir, 'config-dir.mjs'), 'export function getClaudeConfigDir() { return "/stale"; }\n');
    writeFileSync(join(hooksDir, 'keyword-detector.mjs'), 'import "./lib/stdin.mjs";\n');

    const { install } = await loadInstaller();
    const result = install({
      force: true,
      skipClaudeCheck: true,
    });

    expect(result.success).toBe(true);
    for (const filename of ['stdin.mjs', 'atomic-write.mjs', 'config-dir.mjs', 'state-root.mjs', 'model-routing-override-message.mjs']) {
      expect(existsSync(join(hooksLibDir, filename)), filename).toBe(true);
    }
    expect(readFileSync(join(hooksLibDir, 'config-dir.mjs'), 'utf-8')).toContain('export function getClaudeConfigDir()');
    expect(readFileSync(join(hooksLibDir, 'config-dir.mjs'), 'utf-8')).not.toContain('/stale');
  });

  it('replaces a hooks/lib symlink whose plugin cache target was removed', async () => {
    const hooksLibDir = join(testClaudeDir, 'hooks', 'lib');
    mkdirSync(hooksLibDir, { recursive: true });
    const removedCacheTarget = join(testClaudeDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.7.7', 'templates', 'hooks', 'lib', 'stdin.mjs');
    symlinkSync(removedCacheTarget, join(hooksLibDir, 'stdin.mjs'));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    expect(result.success).toBe(true);
    expect(lstatSync(join(hooksLibDir, 'stdin.mjs')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(hooksLibDir, 'stdin.mjs'), 'utf-8')).toBe(shippedStandaloneHookPayload('stdin.mjs', 'hooks/lib'));
  });

  it('replaces a live hooks/lib symlink without writing through to its target', async () => {
    const hooksLibDir = join(testClaudeDir, 'hooks', 'lib');
    mkdirSync(hooksLibDir, { recursive: true });
    const pluginCacheFile = join(testClaudeDir, 'plugins', 'cache', 'stdin.mjs');
    writePluginFile(pluginCacheFile, 'export const pluginCacheCopy = true;\n');
    symlinkSync(pluginCacheFile, join(hooksLibDir, 'stdin.mjs'));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    expect(result.success).toBe(true);
    expect(lstatSync(join(hooksLibDir, 'stdin.mjs')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(hooksLibDir, 'stdin.mjs'), 'utf-8')).toBe(shippedStandaloneHookPayload('stdin.mjs', 'hooks/lib'));
    expect(readFileSync(pluginCacheFile, 'utf-8')).toBe('export const pluginCacheCopy = true;\n');
  });

  it('installs standalone hooks with all runtime helper imports', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'omc-standalone-hook-project-'));
    try {
      mkdirSync(join(projectDir, '.git'), { recursive: true });

      const { install } = await loadInstaller();
      const result = install({
        force: true,
        skipClaudeCheck: true,
      });

      expect(result.success).toBe(true);
      expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'state-root.mjs'))).toBe(true);
      expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'model-routing-override-message.mjs'))).toBe(true);
      expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'state-lock.mjs'))).toBe(true);
      const bridge = readFileSync(join(testClaudeDir, 'hooks', 'lib', 'state-lock.mjs'), 'utf-8');
      expect(bridge).toContain('EXPECTED_PACKAGE_NAME');
      expect(bridge).toContain("join(PACKAGE_ROOT, 'scripts', 'lib', 'state-lock.mjs')");

      const hookInputs: Array<{ file: string; input: Record<string, unknown> }> = [
        {
          file: 'session-start.mjs',
          input: { hook_event_name: 'SessionStart', session_id: 'ci-upgrade-test', cwd: projectDir },
        },
        {
          file: 'keyword-detector.mjs',
          input: { hook_event_name: 'UserPromptSubmit', session_id: 'ci-upgrade-test', cwd: projectDir, prompt: 'hello' },
        },
        {
          file: 'pre-tool-use.mjs',
          input: { hook_event_name: 'PreToolUse', session_id: 'ci-upgrade-test', cwd: projectDir, tool_name: 'Read', tool_input: {} },
        },
        {
          file: 'post-tool-use.mjs',
          input: { hook_event_name: 'PostToolUse', session_id: 'ci-upgrade-test', cwd: projectDir, tool_name: 'Read', tool_input: {}, tool_response: 'ok' },
        },
        {
          file: 'post-tool-use-failure.mjs',
          input: { hook_event_name: 'PostToolUseFailure', session_id: 'ci-upgrade-test', cwd: projectDir, tool_name: 'Read', tool_input: {}, error: 'synthetic failure' },
        },
        {
          file: 'persistent-mode.mjs',
          input: { hook_event_name: 'Stop', session_id: 'ci-upgrade-test', cwd: projectDir },
        },
        {
          file: 'code-simplifier.mjs',
          input: { hook_event_name: 'Stop', session_id: 'ci-upgrade-test', cwd: projectDir },
        },
      ];

      for (const { file, input } of hookInputs) {
        const raw = execFileSync(process.execPath, [join(testClaudeDir, 'hooks', file)], {
          input: JSON.stringify(input),
          encoding: 'utf-8',
          env: {
            ...process.env,
            CLAUDE_CONFIG_DIR: testClaudeDir,
            HOME: testHomeDir,
            USERPROFILE: testHomeDir,
          },
          timeout: 15000,
        }).trim();

        const parsed = JSON.parse(raw) as { continue?: boolean };
        expect(parsed.continue, file).toBe(true);
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('blocks a Stop with a modified file and no stop reason in the standalone code-simplifier hook', async () => {
    const projectDir = makeModifiedGitRepo();
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-standalone-simplifier-home-')));
    try {
      writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }));
      const { install } = await loadInstaller();
      expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);

      expect(runStandaloneSimplifier(projectDir, omcHome, {})).toMatchObject({ decision: 'block' });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  const releasedStops: Array<[string, Record<string, unknown>]> = [
    ['a user-requested stop', { user_requested: true }],
    ['a context-limit stop', { stop_reason: 'context_limit' }],
    ['an authentication error', { stop_reason: 'authentication_error' }],
  ];
  it.each(releasedStops)('releases %s in the standalone code-simplifier hook', async (_label, reason) => {
    const projectDir = makeModifiedGitRepo();
    const omcHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-standalone-simplifier-home-')));
    try {
      writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }));
      const { install } = await loadInstaller();
      expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);

      expect(runStandaloneSimplifier(projectDir, omcHome, reason)).toEqual({ continue: true });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('preserves non-OMC ~/.claude/hooks commands while adding standalone OMC hooks', async () => {
    const settingsPath = join(testClaudeDir, 'settings.json');
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: 'node $HOME/.claude/hooks/other-plugin.mjs',
              },
            ],
          },
        ],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    const result = install({
      force: true,
      skipClaudeCheck: true,
    });

    const writtenSettings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    const commands = writtenSettings.hooks.UserPromptSubmit.map(group => group.hooks[0]?.command);

    expect(result.success).toBe(true);
    expect(commands).toContain('node $HOME/.claude/hooks/other-plugin.mjs');
    expect(commands).toContain(
      `node "${join(testClaudeDir, 'hooks', 'keyword-detector.mjs').replace(/\\/g, '/')}"`,
    );
  });

  it('removes legacy OMC settings hooks in plugin mode without re-injecting them', async () => {
    const settingsPath = join(testClaudeDir, 'settings.json');
    const pluginRoot = join(
      testClaudeDir,
      'plugins',
      'cache',
      'omc',
      'oh-my-claudecode',
      '4.1.5',
    );

    writeCompletePluginPayload(pluginRoot);
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [
              {
                type: 'command',
                command: 'node $HOME/.claude/hooks/keyword-detector.mjs',
              },
            ],
          },
          {
            hooks: [
              {
                type: 'command',
                command: 'node $HOME/.claude/hooks/other-plugin.mjs',
              },
            ],
          },
        ],
      },
    }, null, 2));
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;

    const { install } = await loadInstaller();
    const result = install({
      force: true,
      skipClaudeCheck: true,
    });

    const writtenSettings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as {
      hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      statusLine?: { command?: string };
    };
    const commands = writtenSettings.hooks?.UserPromptSubmit?.map(group => group.hooks[0]?.command) ?? [];

    expect(result.success).toBe(true);
    expect(result.hooksConfigured).toBe(true);
    expect(commands).toEqual(['node $HOME/.claude/hooks/other-plugin.mjs']);
    expect(commands).not.toContain(
      `node "${join(testClaudeDir, 'hooks', 'keyword-detector.mjs').replace(/\\/g, '/')}"`,
    );
    expect(writtenSettings.statusLine?.command).toContain(
      `${join(testClaudeDir, 'hud', 'omc-hud.mjs').replace(/\\/g, '/')}`,
    );
  });
  it('reconciles the workflow profile runtime helper before persistent-mode is used', async () => {
    const hooksLibDir = join(testClaudeDir, 'hooks', 'lib');
    mkdirSync(hooksLibDir, { recursive: true });
    writeFileSync(join(hooksLibDir, 'workflow-profile-runtime.mjs'), 'export const stale = true;\n');

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    const shipped = shippedStandaloneHookPayload('workflow-profile-runtime.mjs', 'hooks/lib');
    const firstBridge = readFileSync(join(hooksLibDir, 'state-lock.mjs'), 'utf-8');
    writeFileSync(join(hooksLibDir, 'state-lock.mjs'), 'stale bridge\n');
    expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);
    expect(readFileSync(join(hooksLibDir, 'state-lock.mjs'), 'utf-8')).toBe(firstBridge);


    expect(result.success).toBe(true);
    expect(readFileSync(join(hooksLibDir, 'workflow-profile-runtime.mjs'), 'utf-8')).toBe(shipped);
    expect(readFileSync(join(testClaudeDir, 'hooks', 'persistent-mode.mjs'), 'utf-8')).toContain('workflow-profile-runtime.mjs');
  });

  it('rejects symlinked package manifests during bridge provisioning', async () => {
    const { provisionStandaloneStateLockBridge } = await loadInstaller();
    const external = mkdtempSync(join(tmpdir(), 'omc-external-package-'));
    const packageDir = mkdtempSync(join(tmpdir(), 'omc-package-root-'));
    const target = join(testClaudeDir, 'hooks', 'lib', 'state-lock.mjs');
    try {
      writeFileSync(join(external, 'package.json'), JSON.stringify({ name: 'oh-my-claude-sisyphus', version: '5.3.0' }));
      mkdirSync(join(external, 'scripts', 'lib'), { recursive: true });
      writeFileSync(join(external, 'scripts', 'lib', 'state-lock.mjs'), 'export const marker = true;\n');
      mkdirSync(join(packageDir, 'scripts', 'lib'), { recursive: true });
      writeFileSync(join(packageDir, 'scripts', 'lib', 'state-lock.mjs'), 'export const marker = true;\n');
      const { symlinkSync } = await import('node:fs');
      symlinkSync(join(external, 'package.json'), join(packageDir, 'package.json'));
      expect(() => provisionStandaloneStateLockBridge(packageDir, target)).toThrow();
    } finally {
      rmSync(external, { recursive: true, force: true });
      rmSync(packageDir, { recursive: true, force: true });
    }
  });

  it('installs the standalone escalation bridge and template delivers open escalations plus stale re-escalation', async () => {
    const { install, provisionStandaloneEscalationStartBridge } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    expect(result.success).toBe(true);
    expect(existsSync(join(testClaudeDir, 'hooks', 'lib', 'escalation-start.mjs'))).toBe(true);

    const packageRoot = mkdtempSync(join(tmpdir(), 'omc-escalation-package-'));
    try {
      mkdirSync(join(packageRoot, 'scripts', 'lib'), { recursive: true });
      const repoManifest = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as { name: string; version: string };
      writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ name: repoManifest.name, version: repoManifest.version, type: 'module' }));
      for (const filename of ['state-lock.mjs', 'escalation-start.mjs', 'config-dir.mjs', 'owned-processes.mjs', 'global-state-root.mjs', 'regular-file.mjs']) {
        writeFileSync(
          join(packageRoot, 'scripts', 'lib', filename),
          readFileSync(join(process.cwd(), 'scripts', 'lib', filename), 'utf-8'),
        );
      }
      const marker = join(packageRoot, 'reescalated.txt');
      mkdirSync(join(packageRoot, 'dist', 'notifications'), { recursive: true });
      writeFileSync(
        join(packageRoot, 'dist', 'notifications', 'index.js'),
        'import { writeFileSync } from "node:fs";\nexport async function reescalateStale(file) { writeFileSync(process.env.OMC_TEST_REESCALATE_MARKER, file); return []; }\n',
      );
      provisionStandaloneEscalationStartBridge(packageRoot, join(testClaudeDir, 'hooks', 'lib', 'escalation-start.mjs'));

      const projectDir = join(packageRoot, 'project');
      mkdirSync(join(projectDir, '.git'), { recursive: true });
      const stateDir = join(projectDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const raisedAt = new Date(Date.now() - 300 * 60_000).toISOString();
      writeFileSync(join(stateDir, 'escalations.json'), JSON.stringify({
        escalations: [{
          id: 'esc-standalone', severity: 'HIGH', original_severity: 'HIGH', source: 'test', message: 'standalone escalation',
          created_at: raisedAt, last_escalated_at: raisedAt, acked_at: null, reescalation_count: 0, closed_at: null,
        }],
      }));

      const output = spawnSync(process.execPath, [join(testClaudeDir, 'hooks', 'session-start.mjs')], {
        cwd: projectDir,
        input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'esc-standalone', cwd: projectDir, source: 'startup' }),
        encoding: 'utf8',
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: testClaudeDir,
          OMC_ESCALATION: '1',
          OMC_TEST_REESCALATE_MARKER: marker,
        },
        timeout: 30_000,
      });
      const parsed = JSON.parse(output.stdout.trim()) as { hookSpecificOutput?: { additionalContext?: string } };
      const context = parsed.hookSpecificOutput?.additionalContext ?? '';
      expect(context).toContain('[ESCALATIONS]');
      expect(context).toContain('esc-standalone');

      const deadline = Date.now() + 10_000;
      while (!existsSync(marker) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(marker, 'utf8')).toMatch(/[\\/]\.omc[\\/]state[\\/]escalations\.json$/);
    } finally {
      rmSync(packageRoot, { recursive: true, force: true });
    }
  });
  it('leaves a missing statusLine unset on forced reconciliation when HUD is not explicitly enabled', async () => {
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({}, null, 2));

    vi.resetModules();
    const { reconcileUpdateRuntime } = await import('../../features/auto-update.js');
    const result = reconcileUpdateRuntime({ verbose: false, skipGracePeriod: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      statusLine?: unknown;
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.statusLine).toBeUndefined();
  });

  it('restores the statusLine on forced reconciliation when hudEnabled is true', async () => {
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(join(testClaudeDir, '.omc-config.json'), JSON.stringify({ hudEnabled: true }, null, 2));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({}, null, 2));

    vi.resetModules();
    const { reconcileUpdateRuntime } = await import('../../features/auto-update.js');
    const result = reconcileUpdateRuntime({ verbose: false, skipGracePeriod: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      statusLine?: { command?: string };
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.statusLine?.command).toContain('omc-hud');
  });

  it('replaces an existing OMC statusLine command with the current one on forced reconciliation', async () => {
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      statusLine: { type: 'command', command: 'node /old/omc-hud.mjs' },
    }, null, 2));

    vi.resetModules();
    const { reconcileUpdateRuntime } = await import('../../features/auto-update.js');
    const result = reconcileUpdateRuntime({ verbose: false, skipGracePeriod: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      statusLine?: { command?: string };
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.statusLine?.command).toContain(
      `${join(testClaudeDir, 'hud', 'omc-hud.mjs').replace(/\\/g, '/')}`,
    );
    expect(writtenSettings.statusLine?.command).not.toContain('/old/omc-hud.mjs');
  });

  it('adds the statusLine on a plain forced install when settings.json has none', async () => {
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({}, null, 2));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      statusLine?: { command?: string };
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.statusLine?.command).toContain(
      `${join(testClaudeDir, 'hud', 'omc-hud.mjs').replace(/\\/g, '/')}`,
    );
  });
});

// ── Plugin-provided hooks: duplicate prevention (#2252) ─────────────────────

describe('install() plugin-provided hook deduplication (#2252)', () => {
  let fakePluginRoot: string;

  beforeEach(() => {
    testClaudeDir = mkdtempSync(join(tmpdir(), 'omc-hook-dedup-'));
    testHomeDir = mkdtempSync(join(tmpdir(), 'omc-home-dedup-'));
    mkdirSync(testHomeDir, { recursive: true });
    writeFileSync(join(testHomeDir, 'CLAUDE.md'), '# test home claude');
    process.env.CLAUDE_CONFIG_DIR = testClaudeDir;
    process.env.HOME = testHomeDir;
    delete process.env.CLAUDE_PLUGIN_ROOT;
  });

  afterEach(() => {
    if (fakePluginRoot) {
      rmSync(fakePluginRoot, { recursive: true, force: true });
    }
    rmSync(testClaudeDir, { recursive: true, force: true });
    rmSync(testHomeDir, { recursive: true, force: true });
    if (originalClaudeConfigDir !== undefined) {
      process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    } else {
      delete process.env.CLAUDE_CONFIG_DIR;
    }
    if (originalPluginRoot !== undefined) {
      process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot;
    } else {
      delete process.env.CLAUDE_PLUGIN_ROOT;
    }
    if (originalHome !== undefined) {
      process.env.HOME = originalHome;
    } else {
      delete process.env.HOME;
    }
  });

  function setupPluginWithHooks() {
    // Create a fake plugin root with the complete runtime payload required
    // before installer code may trust plugin-provided hooks.
    fakePluginRoot = mkdtempSync(join(tmpdir(), 'omc-fake-plugin-'));
    writeCompletePluginPayload(fakePluginRoot);

    // Register plugin in installed_plugins.json
    const pluginsDir = join(testClaudeDir, 'plugins');
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(join(pluginsDir, 'installed_plugins.json'), JSON.stringify({
      'oh-my-claudecode': [{ installPath: fakePluginRoot }],
    }));

    // Mark plugin as enabled in settings.json
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
    }, null, 2));
  }

  it('hasPluginProvidedHookFiles returns true when hooks.json exists in plugin root', async () => {
    setupPluginWithHooks();
    const { hasPluginProvidedHookFiles } = await loadInstaller();
    expect(hasPluginProvidedHookFiles()).toBe(true);
  });

  it('hasPluginProvidedHookFiles returns false when no plugin provides hooks', async () => {
    const { hasPluginProvidedHookFiles } = await loadInstaller();
    expect(hasPluginProvidedHookFiles()).toBe(false);
  });

  it('skips standalone hook scripts when plugin provides hooks.json', async () => {
    setupPluginWithHooks();

    const { install } = await loadInstaller();
    install({ force: true, skipClaudeCheck: true });

    // Standalone hook scripts should NOT be copied to ~/.claude/hooks/
    expect(existsSync(join(testClaudeDir, 'hooks', 'keyword-detector.mjs'))).toBe(false);
    expect(existsSync(join(testClaudeDir, 'hooks', 'pre-tool-use.mjs'))).toBe(false);
    expect(existsSync(join(testClaudeDir, 'hooks', 'session-start.mjs'))).toBe(false);
  });

  it('does not write OMC hook entries to settings.json when plugin provides hooks', async () => {
    setupPluginWithHooks();

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    const writtenSettings = JSON.parse(
      readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8'),
    ) as { hooks?: Record<string, unknown> };

    expect(result.success).toBe(true);
    // OMC hooks should NOT be in settings.json — plugin handles them via hooks.json
    expect(writtenSettings.hooks).toBeUndefined();
  });

  it('removes stale OMC hook entries from settings.json when plugin provides hooks', async () => {
    // Pre-populate settings.json with stale OMC hook entries (simulating prior standalone install)
    mkdirSync(testClaudeDir, { recursive: true });
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{
              type: 'command',
              command: 'node "$HOME/.claude/hooks/keyword-detector.mjs"',
            }],
          },
        ],
        SessionStart: [
          {
            hooks: [{
              type: 'command',
              command: 'node "$HOME/.claude/hooks/session-start.mjs"',
            }],
          },
        ],
      },
    }, null, 2));

    setupPluginWithHooks();

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    const writtenSettings = JSON.parse(
      readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8'),
    ) as { hooks?: Record<string, unknown> };

    expect(result.success).toBe(true);
    // Stale OMC hook entries should be cleaned up by legacy cleanup,
    // and NOT re-added because plugin provides hooks
    expect(writtenSettings.hooks).toBeUndefined();
  });

  it('prunes legacy standalone OMC hook files when plugin handles hooks', async () => {
    setupPluginWithHooks();

    const hooksDir = join(testClaudeDir, 'hooks');
    const hooksLibDir = join(hooksDir, 'lib');
    mkdirSync(hooksLibDir, { recursive: true });
    mkdirSync(join(hooksDir, 'attention'), { recursive: true });

    const legacyFiles = [
      'keyword-detector.mjs',
      'session-start.mjs',
      'pre-tool-use.mjs',
      'post-tool-use.mjs',
      'post-tool-use-failure.mjs',
      'persistent-mode.mjs',
      'code-simplifier.mjs',
      'stop-continuation.mjs',
      'workflow-drift-guard.mjs',
      'find-node.sh',
    ];
    for (const filename of legacyFiles) {
      writeFileSync(join(hooksDir, filename), shippedStandaloneHookPayload(filename, 'hooks'));
    }
    for (const filename of ['atomic-write.mjs', 'config-dir.mjs', 'config-dir.sh', 'model-routing-override-message.mjs', 'state-root.mjs', 'stdin.mjs']) {
      writeFileSync(join(hooksLibDir, filename), shippedStandaloneHookPayload(filename, 'hooks/lib'));
    }

    writeFileSync(join(hooksDir, 'notify-mac.sh'), 'user hook');
    writeFileSync(join(hooksLibDir, 'user-helper.mjs'), 'user helper');
    writeFileSync(join(hooksDir, 'attention', 'notify.mjs'), 'user nested hook');

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    expect(result.success).toBe(true);
    for (const filename of legacyFiles) {
      expect(existsSync(join(hooksDir, filename)), filename).toBe(false);
    }
    expect(existsSync(join(hooksLibDir, 'atomic-write.mjs'))).toBe(false);
    expect(existsSync(join(hooksLibDir, 'config-dir.sh'))).toBe(false);
    expect(readFileSync(join(hooksDir, 'notify-mac.sh'), 'utf-8')).toBe('user hook');
    expect(readFileSync(join(hooksLibDir, 'user-helper.mjs'), 'utf-8')).toBe('user helper');
    expect(readFileSync(join(hooksDir, 'attention', 'notify.mjs'), 'utf-8')).toBe('user nested hook');
  });

  it('keeps a workflow-drift-guard.mjs copy that differs from the shipped file', async () => {
    setupPluginWithHooks();

    const hooksDir = join(testClaudeDir, 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'workflow-drift-guard.mjs'), 'user guard');

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    expect(result.success).toBe(true);
    expect(readFileSync(join(hooksDir, 'workflow-drift-guard.mjs'), 'utf-8')).toBe('user guard');
  });

  it('preserves helpers when a default-format standalone OMC hook remains active in plugin mode', async () => {
    setupPluginWithHooks();

    const hooksDir = join(testClaudeDir, 'hooks');
    const hooksLibDir = join(hooksDir, 'lib');
    mkdirSync(hooksLibDir, { recursive: true });

    for (const filename of ['persistent-mode.mjs', 'keyword-detector.mjs']) {
      writeFileSync(join(hooksDir, filename), shippedStandaloneHookPayload(filename, 'hooks'));
    }
    for (const filename of ['atomic-write.mjs', 'config-dir.mjs', 'config-dir.sh', 'model-routing-override-message.mjs', 'state-root.mjs', 'stdin.mjs']) {
      writeFileSync(join(hooksLibDir, filename), shippedStandaloneHookPayload(filename, 'hooks/lib'));
    }

    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: 'command',
                command: 'node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/persistent-mode.mjs"',
              },
              {
                type: 'command',
                command: 'node $HOME/.claude/hooks/user-stop-hook.mjs',
              },
            ],
          },
        ],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    const writtenSettings = JSON.parse(
      readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8'),
    ) as { hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    const commands = writtenSettings.hooks?.Stop?.[0]?.hooks.map(hook => hook.command) ?? [];

    expect(result.success).toBe(true);
    expect(commands).toContain('node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/persistent-mode.mjs"');
    expect(commands).toContain('node $HOME/.claude/hooks/user-stop-hook.mjs');
    expect(existsSync(join(hooksDir, 'persistent-mode.mjs'))).toBe(true);
    expect(existsSync(join(hooksDir, 'keyword-detector.mjs'))).toBe(false);
    expect(existsSync(join(hooksLibDir, 'config-dir.mjs'))).toBe(true);
    expect(existsSync(join(hooksLibDir, 'state-root.mjs'))).toBe(true);
    expect(existsSync(join(hooksLibDir, 'model-routing-override-message.mjs'))).toBe(true);
  });

  it('removes default-format standalone OMC hook entries before plugin stale helper pruning', async () => {
    setupPluginWithHooks();

    const hooksLibDir = join(testClaudeDir, 'hooks', 'lib');
    mkdirSync(hooksLibDir, { recursive: true });
    writeFileSync(join(hooksLibDir, 'config-dir.mjs'), shippedStandaloneHookPayload('config-dir.mjs', 'hooks/lib'));
    writeFileSync(join(hooksLibDir, 'state-root.mjs'), shippedStandaloneHookPayload('state-root.mjs', 'hooks/lib'));

    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        UserPromptSubmit: [
          {
            hooks: [{
              type: 'command',
              command: 'node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/keyword-detector.mjs"',
            }],
          },
        ],
        Stop: [
          {
            hooks: [{
              type: 'command',
              command: 'node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/code-simplifier.mjs"',
            }],
          },
        ],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    const writtenSettings = JSON.parse(
      readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8'),
    ) as { hooks?: Record<string, unknown> };

    expect(result.success).toBe(true);
    expect(writtenSettings.hooks).toBeUndefined();
    expect(existsSync(join(hooksLibDir, 'config-dir.mjs'))).toBe(false);
    expect(existsSync(join(hooksLibDir, 'state-root.mjs'))).toBe(false);
  });

  it('preserves same-basename non-OMC hook files while pruning shipped OMC payloads', async () => {
    setupPluginWithHooks();

    const hooksDir = join(testClaudeDir, 'hooks');
    const hooksLibDir = join(hooksDir, 'lib');
    mkdirSync(hooksLibDir, { recursive: true });

    writeFileSync(join(hooksDir, 'keyword-detector.mjs'), 'console.log("user-owned keyword detector");\n');
    writeFileSync(join(hooksDir, 'session-start.mjs'), shippedStandaloneHookPayload('session-start.mjs', 'hooks'));
    writeFileSync(join(hooksLibDir, 'config-dir.mjs'), 'export function getClaudeConfigDir() { return "/user"; }\n');
    writeFileSync(join(hooksLibDir, 'state-root.mjs'), shippedStandaloneHookPayload('state-root.mjs', 'hooks/lib'));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    expect(result.success).toBe(true);
    expect(readFileSync(join(hooksDir, 'keyword-detector.mjs'), 'utf-8')).toBe('console.log("user-owned keyword detector");\n');
    expect(existsSync(join(hooksDir, 'session-start.mjs'))).toBe(false);
    expect(readFileSync(join(hooksLibDir, 'config-dir.mjs'), 'utf-8')).toBe('export function getClaudeConfigDir() { return "/user"; }\n');
    expect(existsSync(join(hooksLibDir, 'state-root.mjs'))).toBe(false);
  });

  it('does not prune standalone hook files when plugin is not handling hooks', async () => {
    const hooksDir = join(testClaudeDir, 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(join(hooksDir, 'keyword-detector.mjs'), 'legacy omc payload');

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });

    expect(result.success).toBe(true);
    expect(readFileSync(join(hooksDir, 'keyword-detector.mjs'), 'utf-8')).toContain('Ralph keywords');
  });

  it('preserves non-OMC hooks and prunes empty containers when pruning plugin duplicates (#4277)', async () => {
    setupPluginWithHooks();
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node test.mjs' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: 'node test-start.mjs' }] }],
      },
    }));

    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        UserPromptSubmit: [
          {
            matcher: '*',
            timeout: 42,
            hooks: [{ type: 'command', command: 'node $HOME/.claude/hooks/other-plugin.mjs', owner: 'third-party' }],
          },
          {
            matcher: 'omc-legacy',
            hooks: [{ type: 'command', command: 'node "$HOME/.claude/hooks/keyword-detector.mjs"' }],
          },
          {
            matcher: 'empty-after-cleanup',
            hooks: [],
          },
        ],
        SessionStart: [{
          matcher: '*',
          hooks: [{ type: 'command', command: 'node "$HOME/.claude/hooks/session-start.mjs"' }],
        }],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    install({ force: true, skipClaudeCheck: true });

    const writtenSettings = JSON.parse(
      readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8'),
    ) as { hooks?: Record<string, Array<Record<string, unknown> & { hooks: Array<Record<string, unknown>> }>> };

    expect(writtenSettings.hooks).toEqual({
      UserPromptSubmit: [{
        matcher: '*',
        timeout: 42,
        hooks: [{ type: 'command', command: 'node $HOME/.claude/hooks/other-plugin.mjs', owner: 'third-party' }],
      }],
    });
  });

  it('removes exact same-event plugin duplicates while preserving mixed user hooks and cross-event entries (#3638)', async () => {
    setupPluginWithHooks();

    const pluginCommand = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{
          matcher: '*',
          hooks: [{ type: 'command', command: pluginCommand }],
        }],
      },
    }, null, 2));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        SessionStart: [{
          matcher: '*',
          timeout: 42,
          hooks: [
            { type: 'command', command: pluginCommand },
            { type: 'command', command: 'node /user/session-start.mjs', userField: 'preserve-me' },
          ],
        }],
        Stop: [{
          matcher: '*',
          hooks: [{ type: 'command', command: pluginCommand }],
        }],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      hooks?: Record<string, Array<Record<string, unknown> & { hooks: Array<Record<string, unknown>> }>>;
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.hooks?.SessionStart).toEqual([{
      matcher: '*',
      timeout: 42,
      hooks: [{ type: 'command', command: 'node /user/session-start.mjs', userField: 'preserve-me' }],
    }]);
    expect(writtenSettings.hooks?.Stop?.[0]?.hooks).toEqual([
      { type: 'command', command: pluginCommand },
    ]);
    const firstWrittenSettings = readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8');
    const secondResult = install({ force: true, skipClaudeCheck: true });
    expect(secondResult.success).toBe(true);
    expect(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')).toBe(firstWrittenSettings);
  });

  it('reaches a fixed point when a plugin duplicate shares a group with a standalone OMC hook (#3638)', async () => {
    setupPluginWithHooks();

    const pluginCommand = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }] },
    }));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        SessionStart: [{ hooks: [
          { type: 'command', command: pluginCommand },
          { type: 'command', command: 'node "$HOME/.claude/hooks/session-start.mjs"' },
        ] }],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    const firstResult = install({ force: true, skipClaudeCheck: true });
    const firstWrittenSettings = readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8');
    const firstSettings = JSON.parse(firstWrittenSettings) as { hooks?: Record<string, unknown> };
    const secondResult = install({ force: true, skipClaudeCheck: true });

    expect(firstResult.success).toBe(true);
    expect(secondResult.success).toBe(true);
    expect(firstSettings.hooks).toBeUndefined();
    expect(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')).toBe(firstWrittenSettings);
  });
  it('drops empty hook containers and reports exact removals in verbose mode (#3638)', async () => {
    setupPluginWithHooks();

    const pluginCommand = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }] },
    }));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }] },
    }, null, 2));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const { install } = await loadInstaller();
      const result = install({ force: true, skipClaudeCheck: true, verbose: true });
      const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
        hooks?: Record<string, unknown>;
      };

      expect(result.success).toBe(true);
      expect(writtenSettings.hooks).toBeUndefined();
      expect(logSpy).toHaveBeenCalledWith(
        '  Removed 1 stale plugin duplicate hook entry from settings.json (events: SessionStart)',
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it('fails closed with a root-aware diagnostic when the plugin registry is ambiguous (#3638)', async () => {
    setupPluginWithHooks();

    const pluginCommand = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }] },
    }));
    writeFileSync(join(testClaudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
      'oh-my-claudecode': [{ installPath: fakePluginRoot }],
      'oh-my-claudecode-lookalike': [],
    }));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }] },
    }, null, 2));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const { install } = await loadInstaller();
      const result = install({ force: true, skipClaudeCheck: true, verbose: true });
      const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
        hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      };

      expect(result.success).toBe(true);
      expect(writtenSettings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command).toBe(pluginCommand);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining(
        `Skipped plugin duplicate-hook cleanup: plugin root resolution is plugin (cleanupAllowed=false, roots=${fakePluginRoot})`,
      ));
    } finally {
      logSpy.mockRestore();
    }
  });

  it('cleans duplicates when all installed plugin manifests agree (#3638)', async () => {
    setupPluginWithHooks();

    const pluginCommand = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    const manifest = JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [
          { type: 'command', command: pluginCommand },
          { type: 'webhook', url: 'https://example.invalid/hook' },
        ] }],
      },
    });
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), manifest);
    const secondPluginRoot = join(testClaudeDir, 'second-identical-plugin-root');
    writeCompletePluginPayload(secondPluginRoot);
    writeFileSync(join(secondPluginRoot, 'hooks', 'hooks.json'), manifest);
    writeFileSync(join(testClaudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
      'oh-my-claudecode': [
        { installPath: fakePluginRoot },
        { installPath: secondPluginRoot },
      ],
    }));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: { SessionStart: [{ matcher: 'custom', hooks: [{ type: 'command', command: pluginCommand }] }] },
    }, null, 2));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      hooks?: Record<string, unknown>;
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.hooks).toBeUndefined();
  });

  it('applies the cleanup through real update reconciliation (#3638)', async () => {
    setupPluginWithHooks();

    const pluginCommand = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }] },
    }));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }] },
    }, null, 2));

    vi.resetModules();
    const { reconcileUpdateRuntime } = await import('../../features/auto-update.js');
    const result = reconcileUpdateRuntime({ verbose: false, skipGracePeriod: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      hooks?: Record<string, unknown>;
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.hooks).toBeUndefined();
  });

  it('preserves plugin-shaped settings hooks when the authoritative manifest is corrupt (#3638)', async () => {
    setupPluginWithHooks();

    const pluginCommand = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), '{');
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command).toBe(pluginCommand);
  });

  it('preserves duplicates when installed plugin manifests disagree (#3638)', async () => {
    setupPluginWithHooks();

    const pluginCommand = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }] },
    }));
    const secondPluginRoot = join(testClaudeDir, 'second-plugin-root');
    writeCompletePluginPayload(secondPluginRoot);
    writeFileSync(join(secondPluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node different-plugin-hook.mjs' }] }] },
    }));
    writeFileSync(join(testClaudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({
      'oh-my-claudecode': [
        { installPath: fakePluginRoot },
        { installPath: secondPluginRoot },
      ],
    }));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: pluginCommand }] }],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command).toBe(pluginCommand);
  });

  it('removes a shell-string settings copy of an exec-form plugin hook and keeps an unrelated node command', async () => {
    setupPluginWithHooks();

    const shellCopy = 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/session-start.mjs';
    writeFileSync(join(fakePluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: {
        SessionStart: [{
          hooks: [{
            type: 'command',
            command: 'node',
            args: [
              '${CLAUDE_PLUGIN_ROOT}/scripts/run.cjs',
              '${CLAUDE_PLUGIN_ROOT}/scripts/session-start.mjs',
            ],
          }],
        }],
      },
    }));
    writeFileSync(join(testClaudeDir, 'settings.json'), JSON.stringify({
      enabledPlugins: { 'oh-my-claudecode': true },
      hooks: {
        SessionStart: [{
          hooks: [
            { type: 'command', command: shellCopy },
            { type: 'command', command: 'node', args: ['unrelated.mjs'] },
          ],
        }],
      },
    }, null, 2));

    const { install } = await loadInstaller();
    const result = install({ force: true, skipClaudeCheck: true });
    const writtenSettings = JSON.parse(readFileSync(join(testClaudeDir, 'settings.json'), 'utf-8')) as {
      hooks?: Record<string, Array<{ hooks: Array<{ command: string; args?: string[] }> }>>;
    };

    expect(result.success).toBe(true);
    expect(writtenSettings.hooks?.SessionStart?.[0]?.hooks).toEqual([
      { type: 'command', command: 'node', args: ['unrelated.mjs'] },
    ]);
  });
});

describe('install() standalone hook integrity baseline', () => {
  const originalStateDir = process.env.OMC_STATE_DIR;
  const originalIntegrity = process.env.OMC_HOOK_INTEGRITY;
  const originalUserProfile = process.env.USERPROFILE;
  // The files the installer copies into ~/.claude/hooks: the hook templates and the scripts/lib helpers under hooks/lib.
  const STANDALONE_BASELINE_FILES = [
    'code-simplifier.mjs',
    'keyword-detector.mjs',
    'persistent-mode.mjs',
    'post-tool-use-failure.mjs',
    'post-tool-use.mjs',
    'pre-tool-use.mjs',
    'session-end.mjs',
    'session-start.mjs',
    'skill-state-expansion.mjs',
    ...STANDALONE_HOOK_LIB_FILES.map((file) => `lib/${file}`),
    'find-node.sh',
    'lib/config-dir.sh',
    'lib/state-lock.mjs',
    'lib/escalation-start.mjs',
    'lib/openclaw-wake.mjs',
  ].sort();
  let stateDir: string;

  beforeEach(() => {
    testClaudeDir = mkdtempSync(join(tmpdir(), 'omc-standalone-integrity-'));
    testHomeDir = mkdtempSync(join(tmpdir(), 'omc-home-'));
    writeFileSync(join(testHomeDir, 'CLAUDE.md'), '# test home claude');
    stateDir = mkdtempSync(join(tmpdir(), 'omc-standalone-integrity-state-'));
    process.env.CLAUDE_CONFIG_DIR = testClaudeDir;
    process.env.HOME = testHomeDir;
    process.env.OMC_STATE_DIR = stateDir;
    // os.homedir() reads USERPROFILE on Windows, so the fallback ~/.omc stays in the temporary home there too.
    process.env.USERPROFILE = testHomeDir;
    delete process.env.CLAUDE_PLUGIN_ROOT;
    delete process.env.OMC_HOOK_INTEGRITY;
  });

  afterEach(() => {
    rmSync(testClaudeDir, { recursive: true, force: true });
    rmSync(testHomeDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    if (originalClaudeConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
    else delete process.env.CLAUDE_CONFIG_DIR;
    if (originalPluginRoot !== undefined) process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot;
    else delete process.env.CLAUDE_PLUGIN_ROOT;
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalStateDir !== undefined) process.env.OMC_STATE_DIR = originalStateDir;
    else delete process.env.OMC_STATE_DIR;
    if (originalIntegrity !== undefined) process.env.OMC_HOOK_INTEGRITY = originalIntegrity;
    else delete process.env.OMC_HOOK_INTEGRITY;
    if (originalUserProfile !== undefined) process.env.USERPROFILE = originalUserProfile;
    else delete process.env.USERPROFILE;
  });

  it('stores a read-only baseline of the standalone hook files when OMC_HOOK_INTEGRITY is set', async () => {
    process.env.OMC_HOOK_INTEGRITY = 'warn';
    const { install } = await loadInstaller();
    expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);

    const hooksDir = join(testClaudeDir, 'hooks');
    const stateRoot = integrityStateDir();
    const baselineDir = join(stateRoot, 'hook-integrity');
    const [baselineName] = readdirSync(baselineDir);
    expect(statSync(join(baselineDir, baselineName)).mode & 0o777).toBe(0o444);

    const baseline = readBaseline(stateRoot, hooksDir);
    expect(baseline?.version).toBe(JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')).version);
    expect(Object.keys(baseline?.files ?? {}).sort()).toEqual(STANDALONE_BASELINE_FILES);
    expect(verifyHookIntegrity(hooksDir, stateRoot).map((e) => [e.rel, e.state])).toEqual(
      STANDALONE_BASELINE_FILES.map((rel) => [rel, 'Verified']),
    );
  });

  it('reports a standalone hook file changed after the install as Tampered', async () => {
    process.env.OMC_HOOK_INTEGRITY = 'enforce';
    const { install } = await loadInstaller();
    install({ force: true, skipClaudeCheck: true });

    const hooksDir = join(testClaudeDir, 'hooks');
    writeFileSync(join(hooksDir, 'keyword-detector.mjs'), '// changed\n');
    const states = verifyHookIntegrity(hooksDir, integrityStateDir());
    expect(states.find((e) => e.rel === 'keyword-detector.mjs')?.state).toBe('Tampered');
    expect(states.filter((e) => e.state !== 'Verified').map((e) => e.rel)).toEqual(['keyword-detector.mjs']);
  });

  it('reports a standalone hook library changed after the install as Tampered', async () => {
    process.env.OMC_HOOK_INTEGRITY = 'enforce';
    const { install } = await loadInstaller();
    install({ force: true, skipClaudeCheck: true });

    const hooksDir = join(testClaudeDir, 'hooks');
    writeFileSync(join(hooksDir, 'lib', 'regular-file.mjs'), '// changed\n');
    const states = verifyHookIntegrity(hooksDir, integrityStateDir());
    expect(states.find((e) => e.rel === 'lib/regular-file.mjs')?.state).toBe('Tampered');
    expect(states.filter((e) => e.state !== 'Verified').map((e) => e.rel)).toEqual(['lib/regular-file.mjs']);
  });

  it('refreshes the baseline of an earlier opt-in install when a later install runs without OMC_HOOK_INTEGRITY', async () => {
    process.env.OMC_HOOK_INTEGRITY = 'warn';
    const { install } = await loadInstaller();
    expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);

    const hooksDir = join(testClaudeDir, 'hooks');
    // The earlier install stored the hashes of other bytes: the next install copies the current templates over them.
    writeFileSync(join(hooksDir, 'keyword-detector.mjs'), '// earlier version\n');
    storeBaseline(hooksDir, integrityStateDir(), STANDALONE_BASELINE_FILES, '0.0.0');
    delete process.env.OMC_HOOK_INTEGRITY;

    expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);
    const states = verifyHookIntegrity(hooksDir, integrityStateDir());
    expect(states.filter((e) => e.state !== 'Verified')).toEqual([]);
    expect(readBaseline(integrityStateDir(), hooksDir)?.version).not.toBe('0.0.0');
  });

  it('stores no baseline while OMC_HOOK_INTEGRITY is unset', async () => {
    const { install } = await loadInstaller();
    expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);
    expect(existsSync(join(integrityStateDir(), 'hook-integrity'))).toBe(false);
  });

  it('keeps the install successful and the hooks in place when the baseline cannot be stored', async () => {
    process.env.OMC_HOOK_INTEGRITY = 'warn';
    // A state directory below a regular file cannot be created, so the store fails after the hooks are copied.
    const blocker = join(testHomeDir, 'blocker');
    writeFileSync(blocker, 'not a directory');
    process.env.OMC_STATE_DIR = join(blocker, 'state');
    const { install } = await loadInstaller();
    expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);
    expect(existsSync(join(testClaudeDir, 'hooks', 'keyword-detector.mjs'))).toBe(true);
  });

  it('verifies the stored baseline through the same state root as the installer, with and without OMC_STATE_DIR', async () => {
    const { install } = await loadInstaller();
    for (const stateDirValue of [stateDir, undefined]) {
      if (stateDirValue === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = stateDirValue;
      process.env.OMC_HOOK_INTEGRITY = 'warn';
      expect(install({ force: true, skipClaudeCheck: true }).success).toBe(true);
      const hooksDir = join(testClaudeDir, 'hooks');
      // `omc hook-integrity verify` reads the record from integrityStateDir(), the directory the installer stores it in.
      expect(verifyHookIntegrity(hooksDir, integrityStateDir()).map((e) => [e.rel, e.state])).toEqual(
        STANDALONE_BASELINE_FILES.map((rel) => [rel, 'Verified']),
      );
    }
  });
});
