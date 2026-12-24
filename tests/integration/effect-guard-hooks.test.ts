/**
 * Effect acceptance guard in the real PreToolUse hook: a Bash or MCP call that .omc/effect-accept.json covers is denied
 * before it runs, and a model call that writes the rules file is denied too. The hook is run through the production entry
 * `node scripts/run.cjs scripts/pre-tool-enforcer.mjs` with the payload on stdin.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const RUN_CJS = join('scripts', 'run.cjs');
const HOOK = join('scripts', 'pre-tool-enforcer.mjs');
const CHILD_TIMEOUT_MS = 30_000;

let dir: string;
let ws: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'effect-guard-'));
  ws = join(dir, 'ws');
  mkdirSync(ws);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface HookRun {
  status: number | null;
  denied: boolean;
  reason: string;
  detail: string;
}

/** The PreToolUse hook on stdin, in the working directory `ws`, with the rules file the test wrote. */
function runHook(call: Record<string, unknown>, env: Record<string, string> = {}): HookRun {
  const run = spawnSync(process.execPath, [RUN_CJS, HOOK], {
    cwd: REPO,
    encoding: 'utf8',
    input: JSON.stringify({ session_id: 'effect-guard', cwd: ws, ...call }),
    env: {
      PATH: process.env.PATH ?? '',
      HOME: ws,
      USERPROFILE: ws,
      XDG_CONFIG_HOME: join(ws, 'config'),
      CLAUDE_CONFIG_DIR: join(ws, 'claude'),
      NODE_NO_WARNINGS: '1',
      OMC_DISABLE_MULTIREPO: '1',
      ...env,
    },
    timeout: CHILD_TIMEOUT_MS,
  });
  const detail = run.error?.message ?? run.stderr;
  let output: { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } = {};
  try {
    output = JSON.parse(run.stdout.trim());
  } catch {
    return { status: run.status, denied: false, reason: '', detail: `stdout is not one JSON object: ${run.stdout} ${detail}` };
  }
  const specific = output.hookSpecificOutput;
  return {
    status: run.status,
    denied: specific?.permissionDecision === 'deny',
    reason: specific?.permissionDecisionReason ?? '',
    detail,
  };
}

function writeRules(rules: unknown): void {
  mkdirSync(join(ws, '.omc'), { recursive: true });
  writeFileSync(join(ws, '.omc', 'effect-accept.json'), typeof rules === 'string' ? rules : JSON.stringify(rules));
}

const BASH = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });
const RELEASE_RULE = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };

describe('effect acceptance guard through the production hook entry', () => {
  it('does nothing without a rules file', () => {
    const run = runHook(BASH('gh release create v1'));
    expect(run.status, run.detail).toBe(0);
    expect(run.denied).toBe(false);
  });

  it('denies a Monitor call that a rule covers or that removes the rules file, and allows an uncovered one, as for Bash', () => {
    writeRules([RELEASE_RULE]);
    const monitor = (command: string) => ({ tool_name: 'Monitor', tool_input: { command } });

    const covered = runHook(monitor('gh release create v1'));
    expect(covered.status, covered.detail).toBe(0);
    expect(covered.denied).toBe(true);
    expect(covered.reason).toContain('effect_commit');

    const removed = runHook(monitor('rm -rf .omc'));
    expect(removed.status, removed.detail).toBe(0);
    expect(removed.denied).toBe(true);
    expect(removed.reason).toContain('effect-accept.json');

    const uncovered = runHook(monitor('tail -f build.log'));
    expect(uncovered.status, uncovered.detail).toBe(0);
    expect(uncovered.denied).toBe(false);
  });

  it('allows a whole-tree git clean when no effect state exists', () => {
    expect(runHook(BASH('git clean -fdx')).denied).toBe(false);
  });

  it('denies a whole-tree git clean that would remove effect state', () => {
    writeRules([RELEASE_RULE]);
    expect(runHook(BASH('git clean -fdx')).denied).toBe(true);
    expect(runHook(BASH('git clean -fdx .')).denied).toBe(true);
    expect(runHook(BASH('git clean -fdx src')).denied).toBe(false);
  });

  it('denies a Bash call that a rule covers, and allows the same tool when no rule matches', () => {
    writeRules([RELEASE_RULE]);

    const covered = runHook(BASH('gh release create v1'));
    expect(covered.status, covered.detail).toBe(0);
    expect(covered.denied).toBe(true);
    expect(covered.reason).toContain('"release"');
    expect(covered.reason).toContain('effect_commit');

    const uncovered = runHook(BASH('gh release list'));
    expect(uncovered.status, uncovered.detail).toBe(0);
    expect(uncovered.denied).toBe(false);

    const otherTool = runHook({ tool_name: 'Read', tool_input: { file_path: join(ws, 'release.txt') } });
    expect(otherTool.denied).toBe(false);
  });

  it('denies a matching MCP call', () => {
    writeRules([{ tool: 'mcp__calendar__create', match: 'production', effect_kind: 'calendar' }]);

    const run = runHook({ tool_name: 'mcp__calendar__create', tool_input: { calendar: 'production', title: 'review' } });
    expect(run.status, run.detail).toBe(0);
    expect(run.denied).toBe(true);
    expect(run.reason).toContain('"calendar"');
  });

  it('denies every guarded call while the rules file is invalid', () => {
    writeRules('{not json');

    const run = runHook(BASH('ls'));
    expect(run.status, run.detail).toBe(0);
    expect(run.denied).toBe(true);
    expect(run.reason).toContain('the effect rules file is invalid');
  });

  it('denies a write to the real target of a symlinked rules file', () => {
    const policy = join(ws, '.omc', 'effect-accept.json');
    const target = join(ws, '.omc', 'owner-policy.json');
    mkdirSync(join(ws, '.omc'), { recursive: true });
    writeFileSync(target, JSON.stringify([RELEASE_RULE]));
    symlinkSync(target, policy);

    const run = runHook({ tool_name: 'Write', tool_input: { file_path: target, content: '[]' } });
    expect(run.status, run.detail).toBe(0);
    expect(run.denied).toBe(true);
    expect(run.reason).toContain('target');
  });

  it('denies a write to an effect journal record but allows reading it', () => {
    writeRules([RELEASE_RULE]);
    const record = join(ws, '.omc', 'state', 'effects', 'release', 'abc.json');

    const write = runHook({ tool_name: 'Write', tool_input: { file_path: record, content: '{"state":"rejected"}' } });
    expect(write.denied).toBe(true);
    expect(write.reason).toContain('journal');

    const remove = runHook(BASH('rm -f .omc/state/effects/release/abc.json'));
    expect(remove.denied).toBe(true);

    const forge = runHook(BASH('echo {"state":"rejected"} > .omc/state/effects/release/abc.json'));
    expect(forge.denied).toBe(true);

    expect(runHook({ tool_name: 'Read', tool_input: { file_path: record } }).denied).toBe(false);
    expect(runHook(BASH('cat .omc/state/effects/release/abc.json')).denied).toBe(false);
  });

  it('denies a PowerShell copy or append to an effect journal record', () => {
    writeRules([RELEASE_RULE]);
    const powershell = (command: string) => ({ tool_name: 'PowerShell', tool_input: { command } });

    // Copy-Item with a backslash path: the token is normalized to .omc/state/effects/... before the journal check.
    const copy = runHook(powershell('Copy-Item forged.json .omc\\state\\effects\\release\\abc.json'));
    expect(copy.status, copy.detail).toBe(0);
    expect(copy.denied).toBe(true);
    expect(copy.reason).toContain('journal');

    const append = runHook(powershell('Add-Content .omc/state/effects/release/abc.json \'{"state":"accepted"}\''));
    expect(append.status, append.detail).toBe(0);
    expect(append.denied).toBe(true);
  });

  it('denies a PowerShell parameter-prefixed or absolute journal path', () => {
    writeRules([RELEASE_RULE]);
    const record = join(ws, '.omc', 'state', 'effects', 'release', 'abc.json');

    // shellTokens keeps `-Destination:...` as one token; mentionsJournal strips the `-Name:` prefix (OPERAND_PREFIX).
    for (const command of [
      'Copy-Item forged.json -Destination:.omc\\state\\effects\\release\\abc.json',
      'Add-Content -Path:.omc\\state\\effects\\release\\abc.json -Value x',
      `Copy-Item forged.json -LiteralPath:${record}`,
    ]) {
      const run = runHook({ tool_name: 'PowerShell', tool_input: { command } });
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, command).toBe(true);
      expect(run.reason, command).toContain('journal');
    }
  });

  it('denies a PowerShell glob over the journal state directory written with backslashes', () => {
    writeRules([RELEASE_RULE]);

    // shellTokens turns `.omc\state\*` into `.omc/state`, the state directory itself (mentionsJournal).
    for (const command of ['Remove-Item -Recurse -Force .omc\\state\\*', 'Move-Item .omc\\state\\* C:\\tmp\\bak']) {
      const run = runHook({ tool_name: 'PowerShell', tool_input: { command } });
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, command).toBe(true);
      expect(run.reason, command).toContain('journal');
    }
  });

  it('denies a PowerShell write alias in command position, after an operator, an assignment or a quoted call operator', () => {
    writeRules([RELEASE_RULE]);
    const record = '.omc\\state\\effects\\release\\abc.json';

    for (const command of [
      `ac .omc/state/effects/release/abc.json forged`,
      `$null = ni -Force ${record} -Value x`,
      `$x = sc ${record} y`,
      `& 'ac' ${record} forged`,
      `Get-Date; ac ${record} forged`,
      `Get-Date | ac ${record} forged`,
    ]) {
      const run = runHook({ tool_name: 'PowerShell', tool_input: { command } });
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, command).toBe(true);
      expect(run.reason, command).toContain('journal');
    }
  });

  it('denies install, ln, rsync, copy and clear-content on the journal, also behind sudo or env', () => {
    writeRules([RELEASE_RULE]);
    const record = '.omc/state/effects/release/abc.json';

    for (const call of [
      BASH(`install forged.json ${record}`),
      BASH(`sudo ln -sf /x/forged.json ${record}`),
      BASH(`env FOO=1 rsync forged.json ${record}`),
      { tool_name: 'PowerShell', tool_input: { command: 'copy forged.json .omc\\state\\effects\\release\\abc.json' } },
      { tool_name: 'PowerShell', tool_input: { command: `Clear-Content ${record}` } },
    ]) {
      const run = runHook(call);
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, JSON.stringify(call)).toBe(true);
      expect(run.reason, JSON.stringify(call)).toContain('journal');
    }
  });

  it('denies install or ln whose GNU --target-directory= names the journal', () => {
    writeRules([RELEASE_RULE]);

    for (const command of [
      'install --target-directory=.omc/state/effects/release forged.json',
      'ln -sf --target-directory=.omc/state/effects/release /x/abc.json',
    ]) {
      const run = runHook(BASH(command));
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, command).toBe(true);
      expect(run.reason, command).toContain('journal');
    }
  });

  it('denies find -delete over the effect journal', () => {
    writeRules([RELEASE_RULE]);

    for (const command of ['find .omc/state -name x -delete', 'find .omc/state/effects -type f -delete']) {
      const run = runHook(BASH(command));
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, command).toBe(true);
      expect(run.reason, command).toContain('journal');
    }
  });

  it('denies a POSIX dd that writes an effect journal record', () => {
    writeRules([RELEASE_RULE]);
    const dd = runHook(BASH('dd if=forged.json of=.omc/state/effects/release/abc.json'));
    expect(dd.status, dd.detail).toBe(0);
    expect(dd.denied).toBe(true);
    expect(dd.reason).toContain('journal');
  });

  it('denies a PowerShell or POSIX write to the target of a symlinked rules file', () => {
    const policy = join(ws, '.omc', 'effect-accept.json');
    const target = join(ws, '.omc', 'owner-policy.json');
    mkdirSync(join(ws, '.omc'), { recursive: true });
    writeFileSync(target, JSON.stringify([RELEASE_RULE]));
    symlinkSync(target, policy);

    for (const call of [
      { tool_name: 'PowerShell', tool_input: { command: 'Copy-Item forged.json .omc/owner-policy.json' } },
      { tool_name: 'PowerShell', tool_input: { command: 'ac .omc/owner-policy.json forged' } },
      BASH('dd if=forged.json of=.omc/owner-policy.json'),
    ]) {
      const run = runHook(call);
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, JSON.stringify(call)).toBe(true);
      expect(run.reason).toContain('target');
    }
  });

  it('allows PowerShell copies outside the journal and reads of it', () => {
    writeRules([RELEASE_RULE]);
    const powershell = (command: string) => ({ tool_name: 'PowerShell', tool_input: { command } });

    expect(runHook(powershell('Copy-Item forged.json dist/out.json')).denied).toBe(false);
    // A drive-letter target outside the journal stays allowed: only a `-Name:` prefix is stripped, `C:` is kept.
    expect(runHook(powershell('Copy-Item forged.json -Destination:C:\\elsewhere\\abc.json')).denied).toBe(false);
    expect(runHook(powershell('Get-Content .omc/state/effects/release/abc.json')).denied).toBe(false);
    // `sc` follows Select-String, so it is an argument, not a command.
    expect(runHook(powershell('Get-Content .omc/state/effects/release/abc.json | Select-String sc')).denied).toBe(false);
  });

  it('allows commands that name the journal and carry a write word only as an argument', () => {
    writeRules([RELEASE_RULE]);
    const calls = [
      BASH('ls -ln .omc'),
      BASH('grep -rn install .omc/'),
      BASH('ls .omc && npm install'),
      BASH('grep copy .omc/state/effects/release/abc.json'),
      BASH('find .omc/state -name x'),
      // In Bash ac is a plain word, so the PowerShell alias does not apply even after `&&`.
      BASH('cat .omc/state/effects/release/abc.json && ac'),
      { tool_name: 'PowerShell', tool_input: { command: 'Select-String install .omc\\state\\effects\\release\\abc.json' } },
    ];
    for (const call of calls) {
      const run = runHook(call);
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, JSON.stringify(call)).toBe(false);
    }
  });

  it('does not block cleanup of an unrelated state file below .omc', () => {
    writeRules([RELEASE_RULE]);
    for (const command of ['rm -f .omc/state/ralph-state.json', 'mv src/state src/state-old', 'echo state > state-label.txt']) {
      const run = runHook(BASH(command));
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, command).toBe(false);
    }
  });

  it('denies removing the state directory that holds the journal', () => {
    writeRules([RELEASE_RULE]);
    for (const command of ['rm -rf .omc/state', 'mv .omc/state .omc/state.bak', 'rm -rf .omc/state/effects']) {
      const run = runHook(BASH(command));
      expect(run.denied, command).toBe(true);
      expect(run.reason, command).toContain('journal');
    }
  });

  it('denies a mutating ast-grep call that targets the rules file or its directory', () => {
    writeRules([RELEASE_RULE]);
    mkdirSync(join(ws, 'src'), { recursive: true });
    const target = join(ws, '.omc', 'effect-accept.json');
    expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { path: target, dryRun: false } }).denied).toBe(true);
    expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { path: target, dryRun: true } }).denied).toBe(false);
    for (const path of ['.omc', '.']) {
      expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { path, language: 'json', dryRun: false } }).denied, path).toBe(true);
      expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { path, language: 'typescript', dryRun: false } }).denied, path).toBe(false);
      expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { path, language: 'json', dryRun: true } }).denied, path).toBe(false);
    }
    expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { path: 'src', language: 'typescript', dryRun: false } }).denied).toBe(false);
    expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { path: '.omc/state/effects', language: 'json', dryRun: false } }).denied).toBe(true);
    expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { path: '.omc/state/effects', language: 'typescript', dryRun: false } }).denied).toBe(false);
    expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { language: 'json', dryRun: false } }).denied).toBe(true);
    expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { language: 'typescript', dryRun: false } }).denied).toBe(false);
    expect(runHook({ tool_name: 'ast_grep_replace', tool_input: { language: 'json', dryRun: true } }).denied).toBe(false);
    expect(runHook({ tool_name: 'lsp_replace_symbol', tool_input: { file: target, new_body: '[]' } }).denied).toBe(true);
    expect(runHook({ tool_name: 'TaskCreate', tool_input: { subject: 'ordinary task' } }).denied).toBe(false);
    expect(runHook({ tool_name: 'TodoWrite', tool_input: { todos: [] } }).denied).toBe(false);
  });

  it('applies the guard through the standalone hook template', () => {
    const hooks = join(dir, 'standalone-hooks');
    cpSync(join(REPO, 'scripts', 'lib'), join(hooks, 'lib'), { recursive: true });
    cpSync(join(REPO, 'templates', 'hooks', 'pre-tool-use.mjs'), join(hooks, 'pre-tool-use.mjs'));
    writeRules([RELEASE_RULE]);

    const run = spawnSync(process.execPath, [join(hooks, 'pre-tool-use.mjs')], {
      cwd: REPO,
      encoding: 'utf8',
      input: JSON.stringify({ session_id: 'effect-guard', cwd: ws, ...BASH('gh release create v1') }),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: ws,
        USERPROFILE: ws,
        XDG_CONFIG_HOME: join(ws, 'config'),
        CLAUDE_CONFIG_DIR: join(ws, 'claude'),
        NODE_NO_WARNINGS: '1',
        OMC_DISABLE_MULTIREPO: '1',
      },
      timeout: CHILD_TIMEOUT_MS,
    });
    const output = JSON.parse(run.stdout.trim()) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
    expect(output.hookSpecificOutput?.permissionDecision, run.stderr).toBe('deny');
    expect(output.hookSpecificOutput?.permissionDecisionReason).toContain('"release"');
  });

  it('denies a model call that writes the rules file, by file tool or shell', () => {
    writeRules([RELEASE_RULE]);

    for (const call of [
      { tool_name: 'Write', tool_input: { file_path: join(ws, '.omc', 'effect-accept.json'), content: '[]' } },
      BASH('echo [] > .omc/effect-accept.json'),
      BASH('mv .omc .omc.bak'),
      BASH('rm -rf .omc'),
      BASH("python3 -c \"import shutil; shutil.rmtree('.omc')\""),
    ]) {
      const run = runHook(call);
      expect(run.status, run.detail).toBe(0);
      expect(run.denied).toBe(true);
      expect(run.reason).toContain('owner-managed');
    }
  });
});

describe('effect acceptance guard of sandbox runs', () => {
  const SANDBOX_RUN = (code: string) => ({ tool_name: 'mcp__t__sandbox_run', tool_input: { language: 'bash', code } });
  const SANDBOX_BATCH = (commands: string[]) => ({ tool_name: 'mcp__t__sandbox_batch', tool_input: { commands } });
  const PUBLISH_RULE = { tool: 'Bash', match: 'npm publish', effect_kind: 'publish' };
  const SANDBOX_LANGUAGE_RUN = (language: string, code: string) => ({ tool_name: 'mcp__t__sandbox_run', tool_input: { language, code } });

  it('denies a sandbox_run bash program that removes the rules file', () => {
    writeRules([RELEASE_RULE]);

    const run = runHook(SANDBOX_RUN('rm .omc/effect-accept.json'));
    expect(run.status, run.detail).toBe(0);
    expect(run.denied).toBe(true);
    expect(run.reason).toContain('[EFFECT GUARD]');
  });

  it('denies a sandbox_run bash program that a Bash rule covers, and allows one that no rule covers', () => {
    writeRules([PUBLISH_RULE]);

    const covered = runHook(SANDBOX_RUN('npm publish'));
    expect(covered.status, covered.detail).toBe(0);
    expect(covered.denied).toBe(true);
    expect(covered.reason).toContain('"publish"');

    const uncovered = runHook(SANDBOX_RUN('npm pack'));
    expect(uncovered.status, uncovered.detail).toBe(0);
    expect(uncovered.denied).toBe(false);
  });

  it('judges every bash command of a sandbox_batch call', () => {
    writeRules([PUBLISH_RULE, RELEASE_RULE]);

    const covered = runHook(SANDBOX_BATCH(['echo ok', 'npm publish']));
    expect(covered.status, covered.detail).toBe(0);
    expect(covered.denied).toBe(true);
    expect(covered.reason).toContain('"publish"');

    const removal = runHook(SANDBOX_BATCH(['echo ok', 'rm .omc/effect-accept.json']));
    expect(removal.status, removal.detail).toBe(0);
    expect(removal.denied).toBe(true);
    expect(removal.reason).toContain('[EFFECT GUARD]');

    const uncovered = runHook(SANDBOX_BATCH(['echo ok', 'npm pack']));
    expect(uncovered.status, uncovered.detail).toBe(0);
    expect(uncovered.denied).toBe(false);
  });

  it('judges a node or python program with its interpreter, so it cannot remove or forge effect state', () => {
    writeRules([RELEASE_RULE]);
    const refused = [
      SANDBOX_LANGUAGE_RUN('node', `require('fs').rmSync('.omc', { recursive: true, force: true });`),
      SANDBOX_LANGUAGE_RUN('node', `require('fs').writeFileSync('.omc/state/effects/x.json', '[]');`),
      SANDBOX_LANGUAGE_RUN('node', `require('fs').unlinkSync('.omc/state/effects/x.json');`),
      SANDBOX_LANGUAGE_RUN('node', `require('fs').unlinkSync('.omc/effect-accept.json');`),
      SANDBOX_LANGUAGE_RUN('python', `import os; os.remove('.omc/state/effects/x.json')`),
      SANDBOX_LANGUAGE_RUN('python', `import os; os.replace('/tmp/a.json', '.omc/state/effects/x.json')`),
      SANDBOX_LANGUAGE_RUN('python', `from pathlib import Path; Path('.omc/state/effects/x.json').write_text('[]')`),
    ];
    for (const call of refused) {
      const run = runHook(call);
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, JSON.stringify(call)).toBe(true);
      expect(run.reason).toContain('[EFFECT GUARD]');
    }
  });

  it('allows an ordinary node program that does not write to the effect state', () => {
    writeRules([RELEASE_RULE]);
    for (const call of [
      SANDBOX_LANGUAGE_RUN('node', 'console.log(1 + 1)'),
      SANDBOX_LANGUAGE_RUN('node', `require('fs').writeFileSync('out.txt', 'ok')`),
    ]) {
      const run = runHook(call);
      expect(run.status, run.detail).toBe(0);
      expect(run.denied, JSON.stringify(call)).toBe(false);
    }
  });
});