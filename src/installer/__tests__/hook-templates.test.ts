import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { readdirSync } from 'fs';
import { basename, dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { provisionStandaloneStateLockBridge } from '../index.js';
import { copyHookLibDir } from '../../__tests__/helpers/hook-lib.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageRoot = join(__dirname, '..', '..', '..');

// Hooks with no project in their payload write state relative to cwd.
let hookProject: string;
beforeAll(() => {
  hookProject = mkdtempSync(join(tmpdir(), 'omc-hook-project-'));
  return () => rmSync(hookProject, { recursive: true, force: true });
});

const provisionedTemplatePaths = new Map<string, string>();
function provisionedTemplatePath(scriptPath: string): string {
  if (!scriptPath.includes('/templates/hooks/')) return scriptPath;
  const existing = provisionedTemplatePaths.get(scriptPath);
  if (existing) return existing;
  const root = mkdtempSync(join(tmpdir(), 'omc-template-fixture-'));
  const hooksDir = join(root, 'hooks');
  // The installer copies the shared helpers from scripts/lib into hooks/lib.
  copyHookLibDir(join(hooksDir, 'lib'));
  cpSync(dirname(scriptPath), hooksDir, { recursive: true });
  provisionStandaloneStateLockBridge(packageRoot, join(hooksDir, 'lib', 'state-lock.mjs'));
  const provisioned = join(hooksDir, basename(scriptPath));
  provisionedTemplatePaths.set(scriptPath, provisioned);
  return provisioned;
}

const STALE_PIPELINE_SNIPPETS = [
  "matches.push({ name: 'pipeline', args: '' });",
  "'pipeline','ccg','ralplan'",
  "'pipeline']);",
  "'swarm', 'pipeline'], sessionId);",
];

function runKeywordHook(scriptPath: string, prompt: string) {
  return JSON.parse(
    execFileSync('node', [provisionedTemplatePath(scriptPath)], {
      cwd: hookProject,
      input: JSON.stringify({ prompt }),
      encoding: 'utf-8',
    }),
  ) as Record<string, unknown>;
}

function runPersistentModeHook(scriptPath: string, payload: Record<string, unknown>) {
  const output = execFileSync('node', [provisionedTemplatePath(scriptPath)], {
    cwd: hookProject,
    input: JSON.stringify(payload),
    encoding: 'utf-8',
  }).trim();
  const lines = output ? output.split('\n') : [];
  return JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;
}

function runPreToolHook(scriptPath: string, command: string) {
  return runPreToolPayload(scriptPath, {
    tool_name: 'Bash',
    tool_input: { command },
  });
}

function runPreToolPayload(
  scriptPath: string,
  payload: Record<string, unknown>,
  env: Record<string, string | undefined> = {},
) {
  return JSON.parse(
    execFileSync('node', [provisionedTemplatePath(scriptPath)], {
      cwd: hookProject,
      input: JSON.stringify(payload),
      encoding: 'utf-8',
      env: { ...process.env, ...env },
    }),
  ) as Record<string, unknown>;
}

function runPreToolPayloadRaw(
  scriptPath: string,
  payload: Record<string, unknown>,
  env: Record<string, string | undefined> = {},
): string {
  return execFileSync('node', [provisionedTemplatePath(scriptPath)], {
    cwd: hookProject,
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: { ...process.env, ...env },
  }).trim();
}

describe('standalone keyword-detector answers the off-record command', () => {
  const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');

  it('says with a systemMessage that the switch did not start, for off-record and on-record', () => {
    expect(runKeywordHook(templatePath, 'omc: off-record').systemMessage).toContain('omc: off-record did not start');
    expect(runKeywordHook(templatePath, 'omc: on-record').systemMessage).toContain('omc: on-record did not start');
  });

  it('control: an ordinary prompt gets no systemMessage', () => {
    expect(runKeywordHook(templatePath, 'plain prompt').systemMessage).toBeUndefined();
  });

  it('gives the same notice when the hook is skipped with DISABLE_OMC=1', () => {
    const out = JSON.parse(
      execFileSync('node', [provisionedTemplatePath(templatePath)], {
        cwd: hookProject,
        input: JSON.stringify({ prompt: 'omc: off-record' }),
        encoding: 'utf-8',
        env: { ...process.env, DISABLE_OMC: '1' },
      }),
    ) as Record<string, unknown>;
    expect(out.systemMessage).toContain('omc: off-record did not start');
  });
});

describe('keyword-detector packaged artifacts', () => {
  it('does not ship stale pipeline keyword handling in installer templates', () => {
    const template = readFileSync(join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs'), 'utf-8');

    for (const snippet of STALE_PIPELINE_SNIPPETS) {
      expect(template).not.toContain(snippet);
    }
  });

  it('does not ship stale pipeline keyword handling in plugin scripts', () => {
    const pluginScript = readFileSync(join(packageRoot, 'scripts', 'keyword-detector.mjs'), 'utf-8');

    for (const snippet of STALE_PIPELINE_SNIPPETS) {
      expect(pluginScript).not.toContain(snippet);
    }
  });

  it('keeps installer template and plugin script aligned for supported compatibility keywords', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    for (const [prompt, expected] of [
      ['tdd implement password validation', '[TDD MODE ACTIVATED]'],
      ['deep-analyze the test failure', 'ANALYSIS MODE'],
      ['deep interview me about requirements', '[MAGIC KEYWORD: DEEP-INTERVIEW]'],
      ['deslop this module with duplicate dead code', '[MAGIC KEYWORD: AI-SLOP-CLEANER]'],
    ] as const) {
      const templateResult = JSON.stringify(runKeywordHook(templatePath, prompt));
      const pluginResult = JSON.stringify(runKeywordHook(pluginPath, prompt));
      expect(templateResult).toContain(expected);
      expect(pluginResult).toContain(expected);
    }
  });


  it('emits compact skill invocation guidance instead of full SKILL.md bodies', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    for (const scriptPath of [templatePath, pluginPath]) {
      const result = runKeywordHook(scriptPath, 'ralph fix and code review this change in src/app.ts');
      const context = JSON.stringify(result);

      expect(context).toContain('[MAGIC KEYWORD: RALPH]');
      expect(context).toContain('Preferred invocation: /oh-my-claudecode:ralph');
      expect(context).toContain('Read fallback:');
      expect(context).not.toContain('name: ralph');
      expect(context).not.toContain('[RALPH + ULTRAWORK');
      expect(context.length).toBeLessThan(2000);
    }
  });

  it('keeps multi-skill keyword payloads under a compact budget', () => {
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');
    const result = runKeywordHook(pluginPath, 'ralph this with deep interview and plan this migration in src/migrate.ts');
    const context = JSON.stringify(result);

    expect(context).toContain('[MAGIC KEYWORDS DETECTED: RALPH, DEEP-INTERVIEW]');
    expect(context).toContain('Do not inline full SKILL.md files');
    expect(context).not.toContain('[RALPH + ULTRAWORK');
    expect(context.length).toBeLessThan(4000);
  });

  it('only triggers ai-slop-cleaner for anti-slop cleanup/refactor prompts', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    const positivePrompt = 'cleanup this ai slop: remove dead code and duplicate wrappers';
    const negativePrompt = 'refactor auth to support SSO';

    const templatePositive = JSON.stringify(runKeywordHook(templatePath, positivePrompt));
    const pluginPositive = JSON.stringify(runKeywordHook(pluginPath, positivePrompt));
    const templateNegative = runKeywordHook(templatePath, negativePrompt);
    const pluginNegative = runKeywordHook(pluginPath, negativePrompt);

    expect(templatePositive).toContain('[MAGIC KEYWORD: AI-SLOP-CLEANER]');
    expect(pluginPositive).toContain('[MAGIC KEYWORD: AI-SLOP-CLEANER]');
    expect(templateNegative).toEqual({ continue: true, suppressOutput: true });
    expect(pluginNegative).toEqual({ continue: true, suppressOutput: true });
  });

  it('does not auto-trigger team mode from keyword-detector artifacts', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    const templateResult = runKeywordHook(templatePath, 'team 3 agents fix lint');
    const pluginResult = runKeywordHook(pluginPath, 'team 3 agents fix lint');

    expect(templateResult).toEqual({ continue: true, suppressOutput: true });
    expect(pluginResult).toEqual({ continue: true, suppressOutput: true });
  });


  it('marks packaged keyword-triggered states as awaiting confirmation', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    const tempDir = mkdtempSync(join(tmpdir(), 'keyword-hook-awaiting-'));
    const fakeHome = mkdtempSync(join(tmpdir(), 'keyword-hook-home-'));
    try {
      for (const [scriptPath, statePath] of [
        [templatePath, join(tempDir, '.omc', 'state', 'sessions', 'hook-session', 'ralph-state.json')],
        [pluginPath, join(tempDir, '.omc', 'state', 'sessions', 'hook-session', 'ralph-state.json')],
      ] as const) {
        execFileSync('git', ['init'], { cwd: tempDir, stdio: 'pipe' });
        execFileSync('node', [provisionedTemplatePath(scriptPath)], {
          cwd: packageRoot,
          env: { ...process.env, HOME: fakeHome },
          input: JSON.stringify({
            prompt: 'ralph fix the regression in src/hooks/bridge.ts after issue #1795',
            directory: tempDir,
            cwd: tempDir,
            session_id: 'hook-session',
          }),
          encoding: 'utf-8',
        });

        const state = JSON.parse(readFileSync(statePath, 'utf-8')) as {
          awaiting_confirmation?: boolean;
        };
        expect(state.awaiting_confirmation).toBe(true);

        rmSync(join(tempDir, '.omc'), { recursive: true, force: true });
        rmSync(join(fakeHome, '.omc'), { recursive: true, force: true });
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('preserves foreign shared-home state and every dead recovery generation during generic autopilot activation', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const projectA = mkdtempSync(join(tmpdir(), 'keyword-hook-project-a-'));
    const projectB = mkdtempSync(join(tmpdir(), 'keyword-hook-project-b-'));
    const fakeHome = mkdtempSync(join(tmpdir(), 'keyword-hook-home-'));
    const emptyXdg = mkdtempSync(join(tmpdir(), 'keyword-hook-xdg-'));
    const globalStatePath = join(fakeHome, '.omc', 'state', 'autopilot-state.json');
    const foreignState = JSON.stringify({ active: true, project_path: projectB, sentinel: 'project-b' });
    const deadTempPath = `${globalStatePath}.emergency-quarantine.00000000-0000-4000-8000-000000000001.payload.999999999.1.00000000-0000-4000-8000-000000000002.tmp`;
    try {
      execFileSync('git', ['init'], { cwd: projectA, stdio: 'pipe' });
      mkdirSync(dirname(globalStatePath), { recursive: true });
      writeFileSync(globalStatePath, foreignState);
      writeFileSync(deadTempPath, foreignState);

      execFileSync('node', [provisionedTemplatePath(templatePath)], {
        cwd: packageRoot,
        env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: emptyXdg, NODE_ENV: 'test' },
        input: JSON.stringify({ prompt: 'autopilot fix the regression', directory: projectA, cwd: projectA, session_id: 'project-a-session' }),
        encoding: 'utf-8',
      });

      expect(readFileSync(globalStatePath, 'utf-8')).toBe(foreignState);
      expect(readFileSync(deadTempPath, 'utf-8')).toBe(foreignState);
      expect(existsSync(join(projectA, '.omc', 'state', 'sessions', 'project-a-session', 'autopilot-state.json'))).toBe(true);

      const malformedJournalPath = `${globalStatePath}.emergency-journal.json`;
      writeFileSync(malformedJournalPath, '{not-json');
      execFileSync('node', [provisionedTemplatePath(templatePath)], {
        cwd: packageRoot,
        env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: emptyXdg, NODE_ENV: 'test' },
        input: JSON.stringify({ prompt: 'autopilot fix another regression', directory: projectA, cwd: projectA, session_id: 'project-a-session-2' }),
        encoding: 'utf-8',
      });

      expect(readFileSync(globalStatePath, 'utf-8')).toBe(foreignState);
      expect(readFileSync(deadTempPath, 'utf-8')).toBe(foreignState);
      expect(readFileSync(malformedJournalPath, 'utf-8')).toBe('{not-json');
    } finally {
      rmSync(projectA, { recursive: true, force: true });
      rmSync(projectB, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(emptyXdg, { recursive: true, force: true });
    }
  });

  it('does not auto-trigger informational keyword questions in packaged artifacts', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    for (const prompt of [
      'What is ralph and how do I use it?',
      'ralph 와 ralplan 은 뭐야?',
      'ralplan とは？ 使い方を教えて',
      'ralph 是什么？怎么用？',
      'What is autopilot mode now?',
      'what is ralph mode now?',
      'ralph keeps looping, investigate',
      "there's an issue with ultrawork",
      'autopilot has a bug in this repo',
      'ralph-loop이 자꾸 재실행되는 문제가 있어. 점검해줘',
      `🦌 DeerFlow vs ⚡ OMC Ultrawork - 완전 비교!
...
OMC Ultrawork = "특수부대 작전 반"
...
결론: "순식간에 많은 작업" → OMC Ultrawork ⚡
이런대화가 한번이라면 몇번할수있을까 오픈라우터 20달러 결제기준 api로`,
      'The article said "OMC Ultrawork", but why is the answer the same?',
      'OMC Ultrawork = "special ops". how much would it cost?',
    ]) {
      expect(runKeywordHook(templatePath, prompt)).toEqual({ continue: true, suppressOutput: true });
      expect(runKeywordHook(pluginPath, prompt)).toEqual({ continue: true, suppressOutput: true });
    }
  });

  it('still triggers for explicit activation requests in bug-fix context', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    const templateAutopilot = runKeywordHook(templatePath, 'use autopilot to fix bug in payments');
    const pluginAutopilot = runKeywordHook(pluginPath, 'use autopilot to fix bug in payments');
    expect(JSON.stringify(templateAutopilot)).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(JSON.stringify(pluginAutopilot)).toContain('[MAGIC KEYWORD: AUTOPILOT]');

    const templateRalph = runKeywordHook(templatePath, 'run ralph on issue #42 in parser module');
    const pluginRalph = runKeywordHook(pluginPath, 'run ralph on issue #42 in parser module');
    expect(JSON.stringify(templateRalph)).toContain('[MAGIC KEYWORD: RALPH]');
    expect(JSON.stringify(pluginRalph)).toContain('[MAGIC KEYWORD: RALPH]');

    const templateAutopilotIssue = runKeywordHook(templatePath, 'fix issue with autopilot in parser module');
    const pluginAutopilotIssue = runKeywordHook(pluginPath, 'fix issue with autopilot in parser module');
    expect(JSON.stringify(templateAutopilotIssue)).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(JSON.stringify(pluginAutopilotIssue)).toContain('[MAGIC KEYWORD: AUTOPILOT]');

    const templateRalphProblem = runKeywordHook(templatePath, 'run ralph on parser state issue #42');
    const pluginRalphProblem = runKeywordHook(pluginPath, 'run ralph on parser state issue #42');
    expect(JSON.stringify(templateRalphProblem)).toContain('[MAGIC KEYWORD: RALPH]');
    expect(JSON.stringify(pluginRalphProblem)).toContain('[MAGIC KEYWORD: RALPH]');
  });

  it('honors keywordDetector.disabled from .claude/omc.jsonc in both packaged artifacts', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    // Isolate from any real user config at ~/.config/claude-omc/config.jsonc.
    const emptyXdg = mkdtempSync(join(tmpdir(), 'keyword-hook-xdg-'));
    const disabledDir = mkdtempSync(join(tmpdir(), 'keyword-hook-disabled-'));
    const controlDir = mkdtempSync(join(tmpdir(), 'keyword-hook-control-'));

    const runInDir = (scriptPath: string, prompt: string, dir: string) =>
      JSON.parse(
        execFileSync('node', [provisionedTemplatePath(scriptPath)], {
          cwd: packageRoot,
          env: { ...process.env, XDG_CONFIG_HOME: emptyXdg },
          input: JSON.stringify({ prompt, cwd: dir, directory: dir }),
          encoding: 'utf-8',
        }),
      ) as Record<string, unknown>;

    try {
      mkdirSync(join(disabledDir, '.claude'), { recursive: true });
      // Canonical JSONC shape from the #3421 review: comment + trailing commas.
      writeFileSync(
        join(disabledDir, '.claude', 'omc.jsonc'),
        '{\n  // disable tdd auto-routing\n  "keywordDetector": { "disabled": ["tdd",], },\n}',
      );

      for (const scriptPath of [templatePath, pluginPath]) {
        // Opt-out is honored: the shipped hook does not route the disabled keyword.
        expect(runInDir(scriptPath, 'tdd implement password validation', disabledDir)).toEqual({
          continue: true,
          suppressOutput: true,
        });
        // Control: without the opt-out the same prompt still routes.
        expect(
          JSON.stringify(runInDir(scriptPath, 'tdd implement password validation', controlDir)),
        ).toContain('[TDD MODE ACTIVATED]');
      }

      // An unterminated comment makes the config invalid, so it cannot disable TDD.
      writeFileSync(
        join(disabledDir, '.claude', 'omc.jsonc'),
        '{"keywordDetector":{"disabled":["tdd"]}}/*unterminated',
      );
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(
          JSON.stringify(runInDir(scriptPath, 'tdd implement password validation', disabledDir)),
        ).toContain('[TDD MODE ACTIVATED]');
      }
    } finally {
      rmSync(emptyXdg, { recursive: true, force: true });
      rmSync(disabledDir, { recursive: true, force: true });
      rmSync(controlDir, { recursive: true, force: true });
    }
  });

  it('disambiguates bare ralph when the official ralph-loop plugin is installed and enabled (#3668)', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'keyword-detector.mjs');
    const pluginPath = join(packageRoot, 'scripts', 'keyword-detector.mjs');

    const fakeHome = mkdtempSync(join(tmpdir(), 'keyword-hook-ralph-loop-home-'));
    const projectDir = mkdtempSync(join(tmpdir(), 'keyword-hook-ralph-loop-project-'));
    const configDir = join(fakeHome, '.claude');
    const officialRoot = join(configDir, 'plugins', 'cache', 'claude-plugins-official', 'ralph-loop', '1.0.0');
    const omcRoot = join(configDir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '4.15.4');
    const registryPath = join(configDir, 'plugins', 'installed_plugins.json');
    const settingsPath = join(configDir, 'settings.json');
    const runWithEnv = (scriptPath: string, sessionId: string, prompt: string, env: Record<string, string | undefined>) => JSON.parse(
      execFileSync('node', [provisionedTemplatePath(scriptPath)], {
        cwd: packageRoot,
        env: {
          ...process.env,
          HOME: fakeHome,
          XDG_CONFIG_HOME: join(fakeHome, '.xdg'),
          CLAUDE_CONFIG_DIR: configDir,
          ...env,
        },
        input: JSON.stringify({
          prompt,
          cwd: projectDir,
          directory: projectDir,
          session_id: sessionId,
        }),
        encoding: 'utf-8',
      }),
    ) as { continue?: boolean; suppressOutput?: boolean; hookSpecificOutput?: { additionalContext?: string } };
    const runIn = (scriptPath: string, sessionId: string, prompt = '/ralph fix the parser in src/parser.ts') =>
      runWithEnv(scriptPath, sessionId, prompt, {});
    const contextOf = (result: { continue?: boolean; hookSpecificOutput?: { additionalContext?: string } }) =>
      result.hookSpecificOutput?.additionalContext ?? '';
    const writeRegistry = (plugins: Record<string, unknown[]>) => {
      mkdirSync(dirname(registryPath), { recursive: true });
      writeFileSync(registryPath, JSON.stringify({ version: 2, plugins }, null, 2));
    };
    const writeSettings = (content: unknown) => {
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify(content, null, 2));
    };
    const officialEntry = (enabledFlag?: boolean) => [
      { installPath: officialRoot, version: '1.0.0', ...(enabledFlag === undefined ? {} : { enabled: enabledFlag }) },
    ];
    try {
      mkdirSync(join(officialRoot, 'commands'), { recursive: true });
      writeFileSync(join(officialRoot, 'commands', 'ralph-loop.md'), '# official ralph-loop\n');
      mkdirSync(join(omcRoot, 'skills', 'ralph'), { recursive: true });
      writeFileSync(join(omcRoot, 'skills', 'ralph', 'SKILL.md'), '---\nname: ralph\n---\nOMC ralph\n');

      // A. Installed AND enabled via canonical settings.enabledPlugins map -> notice fires.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        const context = contextOf(runIn(scriptPath, `ralph-both-${basename(scriptPath)}`));
        expect(context).toContain('[MAGIC KEYWORD: RALPH]');
        expect(context).toContain('official Anthropic `ralph-loop` plugin is also installed');
        expect(context).toContain('use `/ralph-loop` for the official plugin');
        expect(context).toContain('ralph-loop');
      }

      // A2. enabledPlugins as an array of plugin id strings also enables the notice.
      writeSettings({ enabledPlugins: ['ralph-loop@claude-plugins-official', 'other-plugin@foo'] });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-array-${basename(scriptPath)}`))).toContain('ralph-loop');
      }

      // B. Official plugin absent from registry (even though settings enables it) -> silent.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-absent-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // C. Installed but DISABLED in canonical settings (enabledPlugins: false) -> silent.
      //    This is the Codex P2 fix: enablement comes from settings, not the registry flag.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': false } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-disabled-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // C2. Settings has neither field -> treated as not enabled (installer semantics).
      writeSettings({ env: {}, model: 'opus' });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-noenable-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // D. Settings enables, registry entry present, but command payload missing -> silent,
      //    proving we never fabricate a notice from metadata alone.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': [{ installPath: join(officialRoot, '..', '9.9.9'), version: '9.9.9', enabled: true }],
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-missing-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // E. A community plugin merely named like ralph-loop is not the official one
      //    (settings-side lookalike must not enable the notice either).
      writeSettings({ enabledPlugins: { 'my-ralph-loop@community': true } });
      writeRegistry({
        'my-ralph-loop@community': [{ installPath: officialRoot, version: '1.0.0', enabled: true }],
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-lookalike-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // F. Settings enables but no registry at all -> silent.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      rmSync(registryPath, { recursive: true, force: true });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-noreg-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // G. Non-ralph skills never carry the notice even when the official plugin is installed+enabled.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        const result = JSON.parse(
          execFileSync('node', [provisionedTemplatePath(scriptPath)], {
            cwd: packageRoot,
            env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, '.xdg'), CLAUDE_CONFIG_DIR: configDir },
            input: JSON.stringify({ prompt: 'autopilot build me a CLI', cwd: projectDir, directory: projectDir, session_id: `autopilot-${basename(scriptPath)}` }),
            encoding: 'utf-8',
          }),
        ) as { continue?: boolean; hookSpecificOutput?: { additionalContext?: string } };
        expect(result.hookSpecificOutput?.additionalContext ?? '').not.toContain('ralph-loop');
      }

      // H. The official `/ralph-loop` command never routes to OMC's ralph and never
      //    carries the notice (it is the other plugin's surface, not an alias).
      for (const scriptPath of [templatePath, pluginPath]) {
        const result = JSON.parse(
          execFileSync('node', [provisionedTemplatePath(scriptPath)], {
            cwd: packageRoot,
            env: { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, '.xdg'), CLAUDE_CONFIG_DIR: configDir },
            input: JSON.stringify({ prompt: '/ralph-loop fix the parser', cwd: projectDir, directory: projectDir, session_id: `ralphloop-cmd-${basename(scriptPath)}` }),
            encoding: 'utf-8',
          }),
        ) as { continue?: boolean; suppressOutput?: boolean; hookSpecificOutput?: { additionalContext?: string } };
        expect(result).toEqual({ continue: true, suppressOutput: true });
      }

      // I. An omc-aliased `/omc-ralph` invocation still routes to OMC's ralph and
      //    carries the notice when the official plugin is installed+enabled.
      for (const scriptPath of [templatePath, pluginPath]) {
        const context = contextOf(runIn(scriptPath, `omcralph-${basename(scriptPath)}`, '/omc-ralph fix the parser in src/parser.ts'));
        expect(context).toContain('[MAGIC KEYWORD: RALPH]');
        expect(context).toContain('official Anthropic `ralph-loop` plugin is also installed');
      }

      // J. Registry flag disagreement: registry says enabled:false but canonical
      //    settings says enabled -> the settings signal wins (registry is not
      //    authoritative for enablement).
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(false),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-regflag-${basename(scriptPath)}`))).toContain('ralph-loop');
      }

      // K. Registry flag disagreement (reverse): registry says enabled:true but
      //    settings.json is missing -> treated as not enabled (installer semantics).
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      rmSync(settingsPath, { recursive: true, force: true });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-nosettings-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // L. Legacy `plugins` map (pre-1.x field name) also enables the notice.
      writeSettings({ plugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-legacy-${basename(scriptPath)}`))).toContain('ralph-loop');
      }

      // M. Malformed settings.json -> fail closed (not enabled), no notice.
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, '{ this is not valid json');
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-malformed-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // N. Config-root variant: settings lives at HOME/.claude and CLAUDE_CONFIG_DIR is
      //    unset (HOME-derived root) -> the notice still resolves the same config root.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        const result = runWithEnv(scriptPath, `ralph-homeroot-${basename(scriptPath)}`, '/ralph fix the parser in src/parser.ts', {
          CLAUDE_CONFIG_DIR: undefined,
        });
        expect(result.hookSpecificOutput?.additionalContext ?? '').toContain('ralph-loop');
      }

      // O. Same-named COMMUNITY plugin enabled while the official one is explicitly
      //    disabled -> silent. Plugin ids are matched on the full id including the
      //    marketplace suffix, so `ralph-loop@community` never stands in for the
      //    official plugin (Codex P2: name-token matching allowed this bypass).
      writeSettings({
        enabledPlugins: {
          'ralph-loop@claude-plugins-official': false,
          'ralph-loop@community': true,
        },
      });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'ralph-loop@community': [{ installPath: officialRoot, version: '2.0.0', enabled: true }],
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-community-same-name-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // O2. Array form: only the same-named community id is enabled -> silent.
      writeSettings({ enabledPlugins: ['ralph-loop@community', 'other-plugin@foo'] });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-community-array-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // O3. Bare, marketplace-less `ralph-loop` id is not the official id -> silent.
      writeSettings({ enabledPlugins: { 'ralph-loop': true } });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-bare-id-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // O4. Canonical `enabledPlugins` disabling the official plugin wins over a
      //     stale legacy `plugins` entry that still enables it.
      writeSettings({
        enabledPlugins: { 'ralph-loop@claude-plugins-official': false },
        plugins: { 'ralph-loop@claude-plugins-official': true },
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-canonical-wins-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }

      // P. Multi-skill routing (`ralph deep interview`) carries the same notice as the
      //    single-skill path; otherwise combining keywords bypasses disambiguation.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeRegistry({
        'ralph-loop@claude-plugins-official': officialEntry(true),
        'oh-my-claudecode@omc': [{ installPath: omcRoot, version: '4.15.4', enabled: true }],
      });
      for (const scriptPath of [templatePath, pluginPath]) {
        const context = contextOf(runIn(scriptPath, `ralph-multi-${basename(scriptPath)}`, '/ralph deep interview fix the parser in src/parser.ts'));
        expect(context).toContain('[MAGIC KEYWORDS DETECTED: RALPH, DEEP-INTERVIEW]');
        expect(context).toContain('official Anthropic `ralph-loop` plugin is also installed');
        expect(context).toContain('use `/ralph-loop` for the official plugin');
      }

      // P2. Multi-skill routing without ralph never carries the notice.
      for (const scriptPath of [templatePath, pluginPath]) {
        const context = contextOf(runIn(scriptPath, `nonralph-multi-${basename(scriptPath)}`, 'autopilot and deep interview this repo'));
        expect(context).toContain('[MAGIC KEYWORDS DETECTED:');
        expect(context).not.toContain('ralph-loop');
      }

      // P3. Multi-skill routing stays silent when the official plugin is disabled.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': false } });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-multi-disabled-${basename(scriptPath)}`, '/ralph deep interview fix the parser in src/parser.ts'))).not.toContain('ralph-loop');
      }

      // Q. Plugin enablement is resolved across Claude Code settings scopes, not
      //    just the user config: project `.claude/settings.json` and
      //    `.claude/settings.local.json` override the user scope.
      const projectSettingsPath = join(projectDir, '.claude', 'settings.json');
      const projectLocalSettingsPath = join(projectDir, '.claude', 'settings.local.json');
      const writeProjectSettings = (path: string, content: unknown) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(content, null, 2));
      };
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });

      // Q1. Project scope disables what the user scope enables -> silent, on both
      //     the single-skill and the multi-skill path.
      writeProjectSettings(projectSettingsPath, { enabledPlugins: { 'ralph-loop@claude-plugins-official': false } });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-proj-off-${basename(scriptPath)}`))).not.toContain('ralph-loop');
        expect(contextOf(runIn(scriptPath, `ralph-proj-off-multi-${basename(scriptPath)}`, '/ralph deep interview fix the parser in src/parser.ts'))).not.toContain('ralph-loop');
      }

      // Q2. `.claude/settings.local.json` outranks `.claude/settings.json`.
      writeProjectSettings(projectLocalSettingsPath, { enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-proj-local-on-${basename(scriptPath)}`))).toContain('ralph-loop');
      }
      rmSync(projectLocalSettingsPath, { force: true });

      // Q3. Project-only enablement is honored even when the user scope is absent.
      rmSync(settingsPath, { force: true });
      writeProjectSettings(projectSettingsPath, { enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-proj-only-${basename(scriptPath)}`))).toContain('ralph-loop');
      }

      // Q4. A project scope that never mentions the plugin is transparent: the
      //     user scope still decides.
      writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      writeProjectSettings(projectSettingsPath, { permissions: { allow: [] } });
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-proj-silent-${basename(scriptPath)}`))).toContain('ralph-loop');
      }

      // Q5. Malformed project settings fail closed.
      mkdirSync(dirname(projectSettingsPath), { recursive: true });
      writeFileSync(projectSettingsPath, '{ not json');
      for (const scriptPath of [templatePath, pluginPath]) {
        expect(contextOf(runIn(scriptPath, `ralph-proj-malformed-${basename(scriptPath)}`))).not.toContain('ralph-loop');
      }
      rmSync(projectSettingsPath, { force: true });

      // Q6. Privacy: an enabled project scope produces the notice without ever
      //     echoing settings paths or settings content into the context.
      writeProjectSettings(projectSettingsPath, { enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
      for (const scriptPath of [templatePath, pluginPath]) {
        const context = contextOf(runIn(scriptPath, `ralph-proj-privacy-${basename(scriptPath)}`));
        expect(context).toContain('official Anthropic `ralph-loop` plugin is also installed');
        expect(context).not.toContain('enabledPlugins');
        expect(context).not.toContain('settings.local.json');
        expect(context).not.toContain(projectSettingsPath);
        expect(context).not.toContain(registryPath);
      }
      rmSync(projectSettingsPath, { force: true });

      // Q7. Path safety: the payload cwd is caller-supplied, so only an absolute
      //     path may be used as a project root. A relative fragment must never be
      //     joined onto the hook process cwd to read settings from an arbitrary
      //     directory.
      const sandboxCwd = mkdtempSync(join(tmpdir(), 'keyword-hook-ralph-loop-sandbox-'));
      try {
        writeSettings({ enabledPlugins: { 'ralph-loop@claude-plugins-official': true } });
        writeProjectSettings(
          join(sandboxCwd, 'evil', '.claude', 'settings.json'),
          { enabledPlugins: { 'ralph-loop@claude-plugins-official': false } },
        );
        const runFromSandbox = (scriptPath: string, sessionId: string, payloadCwd: string) => JSON.parse(
          execFileSync('node', [provisionedTemplatePath(scriptPath)], {
            cwd: sandboxCwd,
            env: {
              ...process.env,
              HOME: fakeHome,
              XDG_CONFIG_HOME: join(fakeHome, '.xdg'),
              CLAUDE_CONFIG_DIR: configDir,
            },
            input: JSON.stringify({
              prompt: '/ralph fix the parser in src/parser.ts',
              cwd: payloadCwd,
              directory: payloadCwd,
              session_id: sessionId,
            }),
            encoding: 'utf-8',
          }),
        ) as { hookSpecificOutput?: { additionalContext?: string } };

        for (const scriptPath of [templatePath, pluginPath]) {
          // Relative payload cwd is rejected -> the user scope still decides.
          expect(contextOf(runFromSandbox(scriptPath, `ralph-relcwd-${basename(scriptPath)}`, 'evil'))).toContain('ralph-loop');
          // Traversal fragments are equally rejected.
          expect(contextOf(runFromSandbox(scriptPath, `ralph-traversal-${basename(scriptPath)}`, join('..', basename(sandboxCwd), 'evil')))).toContain('ralph-loop');
          // Control: the very same directory as an absolute path IS honored,
          // proving the assertions above are not vacuous.
          expect(contextOf(runFromSandbox(scriptPath, `ralph-abscwd-${basename(scriptPath)}`, join(sandboxCwd, 'evil')))).not.toContain('ralph-loop');
        }
      } finally {
        rmSync(sandboxCwd, { recursive: true, force: true });
      }
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
  it('keeps SessionStart occupancy single-host: publish takes a precomputed identity and read reuses an identity map', async () => {
    const helperPaths = [join(packageRoot, 'scripts', 'lib', 'cache-occupancy.mjs')];
    const helpers = await Promise.all(helperPaths.map(async (helperPath) => import(pathToFileURL(helperPath).href)));
    const originalPlatform = process.platform;
    const tempDir = mkdtempSync(join(tmpdir(), 'cache-occupancy-single-host-'));

    try {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      for (const [index, helper] of helpers.entries()) {
        const configDir = join(tempDir, `config-${index}`);
        const pluginRoot = join(tempDir, `MiXeD-Plugin-${index}`, 'Version-1');

        // Simulate the identity resolved by the ONE batched host and hand it
        // to publish: the record must carry it verbatim (no second probe).
        const precomputed = 'ticks:638933184000000001';
        expect(helper.publishCacheOccupancy(pluginRoot, configDir, process.pid, precomputed)).toBe(true);
        const registryDir = join(configDir, '.omc', 'cache-occupancy');
        const records = readdirSync(registryDir);
        expect(records).toHaveLength(1);
        const record = JSON.parse(readFileSync(join(registryDir, records[0]!), 'utf8')) as { processStartIdentity: string };
        expect(record.processStartIdentity).toBe(precomputed);

        // The map-backed read must verify that record without spawning a
        // fresh batched host (pids absent from the map stay conservatively).
        const identityMap = new Map([[process.pid, precomputed]]);
        const occupancy = helper.readOccupiedPluginRoots(configDir, { identities: identityMap });
        expect(occupancy.unavailable).toBe(false);
        expect(occupancy.roots).toEqual(new Set([pluginRoot.toLowerCase()]));
        expect(occupancy.identities).toBe(identityMap);
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('session-start hooks resolve plugin-cache occupancy once and pass the owner identity to publish', () => {
    for (const hookPath of [
      join(packageRoot, 'scripts', 'session-start.mjs'),
      join(packageRoot, 'templates', 'hooks', 'session-start.mjs'),
    ]) {
      const source = readFileSync(hookPath, 'utf8');
      // The runtime hook reads occupancy for owner resolution, GC, and the
      // stabilization worker; the template reads it for publish and cleanup.
      // The publish call must carry the identity resolved from the relevant
      // batched host, and no hook may spawn its own PowerShell probe.
      const expectedReadCalls = hookPath.endsWith(join('scripts', 'session-start.mjs')) ? 3 : 2;
      expect(source.match(/readOccupiedPluginRoots\(/g)!.length).toBe(expectedReadCalls);
      expect(source).toMatch(/publishCacheOccupancy\([^)]*identit(?:ies\.get|y)/s);
      expect(source).not.toMatch(/spawnSync\(\s*'powershell'/);
    }
  });
});

describe('pre-tool-use packaged artifacts', () => {
  it('keeps Windows cache-occupancy tick parsing string-based in runtime helpers', () => {
    for (const helperPath of [
      join(packageRoot, 'scripts', 'lib', 'cache-occupancy.mjs'),
      join(packageRoot, 'src', 'utils', 'cache-occupancy.ts'),
    ]) {
      expect(readFileSync(helperPath, 'utf8')).toContain('[string]$_.StartTime.ToUniversalTime().Ticks');
    }
  });

  it('keeps cache occupancy path identity on the runtime helper', async () => {
    const helperPaths = [join(packageRoot, 'scripts', 'lib', 'cache-occupancy.mjs')];
    const helpers = await Promise.all(helperPaths.map(async (helperPath) => import(pathToFileURL(helperPath).href)));
    const originalPlatform = process.platform;
    const originalLocale = process.env.LC_ALL;
    process.env.LC_ALL = 'C';
    const tempDir = mkdtempSync(join(tmpdir(), 'cache-occupancy-template-parity-'));

    try {
      for (const [index, helper] of helpers.entries()) {
        const configDir = join(tempDir, `config-${index}`);
        const pluginRoot = join(tempDir, `MiXeD-Plugin-${index}`, 'Version-1');

        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
        expect(helper.pathIdentity(pluginRoot)).toBe(
          originalPlatform === 'win32' ? pluginRoot.toLowerCase() : pluginRoot,
        );
        expect(helper.publishCacheOccupancy(pluginRoot, configDir, process.pid)).toBe(true);
        expect(helper.readOccupiedPluginRoots(configDir).roots).toEqual(new Set([
          originalPlatform === 'win32' ? pluginRoot.toLowerCase() : pluginRoot,
        ]));

        Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
        expect(helper.pathIdentity(pluginRoot)).toBe(pluginRoot.toLowerCase());
        expect(helper.readOccupiedPluginRoots(configDir).roots).toEqual(new Set([pluginRoot.toLowerCase()]));
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      if (originalLocale === undefined) delete process.env.LC_ALL; else process.env.LC_ALL = originalLocale;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('warns based on the output target rather than source-like input names', () => {
    const scriptPath = join(packageRoot, 'templates', 'hooks', 'pre-tool-use.mjs');

    expect(runPreToolHook(scriptPath, 'cat settings.json > backup.txt')).toEqual({
      continue: true,
      suppressOutput: true,
    });

    expect(runPreToolHook(scriptPath, 'cat app.js > backup.txt')).toEqual({
      continue: true,
      suppressOutput: true,
    });

    expect(JSON.stringify(runPreToolHook(scriptPath, 'cat fixture.txt > src/app.js'))).toContain(
      'Bash command may modify source files',
    );

    expect(JSON.stringify(runPreToolHook(scriptPath, 'printf x | tee -- -generated.ts'))).toContain(
      'Bash command may modify source files',
    );
  });

  it('emits Codex-compatible PreToolUse output from the installed standalone template', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'pre-tool-use.mjs');
    const fakeHome = mkdtempSync(join(tmpdir(), 'pre-tool-codex-home-'));
    const configDir = join(fakeHome, '.claude');
    mkdirSync(configDir, { recursive: true });
    const env = {
      PLUGIN_ROOT: packageRoot,
      CLAUDE_PLUGIN_ROOT: packageRoot,
      CLAUDE_CONFIG_DIR: configDir,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
    };

    try {
      const noOp = runPreToolPayloadRaw(templatePath, {
        hook_event_name: 'PreToolUse',
        turn_id: 'codex-turn-4488',
        tool_name: 'Read',
        tool_input: { file_path: 'README.md' },
        cwd: packageRoot,
      }, env);
      expect(noOp).toBe('');

      const advisory = JSON.parse(runPreToolPayloadRaw(templatePath, {
        hook_event_name: 'PreToolUse',
        turn_id: 'codex-turn-4488',
        tool_name: 'Bash',
        tool_input: { command: 'cat fixture.txt > src/app.js' },
        cwd: packageRoot,
      }, env)) as Record<string, unknown>;
      const advisoryHookOutput = advisory.hookSpecificOutput as Record<string, unknown>;
      expect(advisory).not.toHaveProperty('continue');
      expect(advisory).not.toHaveProperty('suppressOutput');
      expect(advisoryHookOutput.additionalContext).toContain('Bash command may modify source files');

      const denied = JSON.parse(runPreToolPayloadRaw(templatePath, {
        hook_event_name: 'PreToolUse',
        turn_id: 'codex-turn-4488',
        tool_name: 'Task',
        tool_input: { subagent_type: 'oh-my-claudecode:ralph' },
        cwd: packageRoot,
      }, { ...env, OMC_TEAM_WORKER: 'worker-1' })) as Record<string, unknown>;
      const deniedHookOutput = denied.hookSpecificOutput as Record<string, unknown>;
      expect(denied).not.toHaveProperty('continue');
      expect(denied).not.toHaveProperty('suppressOutput');
      expect(deniedHookOutput.permissionDecision).toBe('deny');
      expect(deniedHookOutput.permissionDecisionReason).toContain('cannot spawn/delegate Task');
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('keeps the Skill-vs-Agent guard in parity with the runtime enforcer', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'pre-tool-use.mjs');
    const runtimePath = join(packageRoot, 'scripts', 'pre-tool-enforcer.mjs');
    const tempDir = mkdtempSync(join(tmpdir(), 'pre-tool-template-parity-'));
    const fakeHome = mkdtempSync(join(tmpdir(), 'pre-tool-template-home-'));
    const env = {
      CLAUDE_PLUGIN_ROOT: packageRoot,
      CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
      HOME: fakeHome,
      USER_TYPE: '',
    };

    try {
      for (const scriptPath of [templatePath, runtimePath]) {
        const denied = runPreToolPayload(
          scriptPath,
          {
            tool_name: 'Task',
            cwd: tempDir,
            directory: tempDir,
            tool_input: {
              subagent_type: 'OMC:AI-SLOP-CLEANER',
              description: 'Run the cleaner',
              prompt: 'Clean the changed files',
            },
          },
          env,
        );
        const deniedHook = denied.hookSpecificOutput as Record<string, unknown>;
        const reason = String(deniedHook.permissionDecisionReason ?? '');
        expect(denied.continue).toBe(true);
        expect(deniedHook.permissionDecision).toBe('deny');
        expect(reason).toContain('[SKILL vs AGENT]');
        expect(reason).toContain('Skill(skill="oh-my-claudecode:ai-slop-cleaner")');
        expect(reason).toContain('closest match');

        const allowed = runPreToolPayload(
          scriptPath,
          {
            tool_name: 'Agent',
            cwd: tempDir,
            directory: tempDir,
            tool_input: {
              subagent_type: 'oh-my-claudecode:code-simplifier',
              description: 'Simplify the change',
              prompt: 'Review and simplify the changed files',
            },
          },
          env,
        );
        expect(allowed.continue).toBe(true);
        expect((allowed.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBeUndefined();
        expect(JSON.stringify(allowed)).not.toContain('[SKILL vs AGENT]');

        for (const skill of ['remember', 'verify', 'debug']) {
          const visible = runPreToolPayload(
            scriptPath,
            {
              tool_name: 'Task',
              cwd: tempDir,
              directory: tempDir,
              tool_input: {
                subagent_type: `oh-my-claudecode:${skill}`,
                description: `Run ${skill}`,
                prompt: `Run the ${skill} skill`,
              },
            },
            env,
          );
          const visibleHook = visible.hookSpecificOutput as Record<string, unknown>;
          expect(visible.continue).toBe(true);
          expect(visibleHook.permissionDecision).toBe('deny');
          const reason = String(visibleHook.permissionDecisionReason ?? '');
          if (skill === 'remember') {
            expect(reason).toContain('skill-router');
            expect(reason).toContain('--load remember');
            expect(reason).not.toContain('Skill(skill="oh-my-claudecode:remember")');
          } else {
            expect(reason).toContain(`Skill(skill="oh-my-claudecode:${skill}")`);
          }
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('denies team-worker Task and Agent delegation in both runtimes', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'pre-tool-use.mjs');
    const runtimePath = join(packageRoot, 'scripts', 'pre-tool-enforcer.mjs');
    const tempDir = mkdtempSync(join(tmpdir(), 'pre-tool-template-worker-'));
    const fakeHome = mkdtempSync(join(tmpdir(), 'pre-tool-template-worker-home-'));
    const env = {
      CLAUDE_PLUGIN_ROOT: packageRoot,
      CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
      HOME: fakeHome,
      USER_TYPE: '',
    };
    const call = {
      cwd: tempDir,
      directory: tempDir,
      tool_input: { subagent_type: 'general-purpose', description: 'Nested spawn', prompt: 'Do the subtask' },
    };

    try {
      for (const scriptPath of [templatePath, runtimePath]) {
        const label = basename(scriptPath);
        for (const toolName of ['Task', 'Agent']) {
          const denied = runPreToolPayload(scriptPath, { ...call, tool_name: toolName }, { ...env, OMC_TEAM_WORKER: 'worker-1' });
          const deniedHook = denied.hookSpecificOutput as Record<string, unknown>;
          expect(deniedHook.permissionDecision, `${label} ${toolName}`).toBe('deny');
          expect(deniedHook.permissionDecisionReason, `${label} ${toolName}`).toContain('cannot spawn/delegate');
        }

        // Control: outside a team worker (neither worker variable set) no runtime refuses the call.
        const allowed = runPreToolPayload(scriptPath, { ...call, tool_name: 'Agent' }, { ...env, OMC_TEAM_WORKER: '', OMX_TEAM_WORKER: '' });
        expect((allowed.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision, label).toBeUndefined();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('guards BOM-prefixed primary skill names and aliases in both runtimes', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'pre-tool-use.mjs');
    const runtimePath = join(packageRoot, 'scripts', 'pre-tool-enforcer.mjs');
    const tempDir = mkdtempSync(join(tmpdir(), 'pre-tool-bom-skill-'));
    const fakeHome = mkdtempSync(join(tmpdir(), 'pre-tool-bom-skill-home-'));
    const pluginRoot = join(tempDir, 'plugin');
    const skillDir = join(pluginRoot, 'skills', 'debug');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '\uFEFF---\nname: omc-debug\naliases: [zz-bom-alias]\n---\nSkill body\n',
    );
    const env = {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
      HOME: fakeHome,
      USER_TYPE: '',
    };

    try {
      for (const scriptPath of [templatePath, runtimePath]) {
        for (const skill of ['omc-debug', 'zz-bom-alias']) {
          const output = runPreToolPayload(
            scriptPath,
            {
              tool_name: 'Task',
              cwd: tempDir,
              directory: tempDir,
              tool_input: {
                subagent_type: `oh-my-claudecode:${skill}`,
                description: `Run ${skill}`,
                prompt: `Run the ${skill} skill`,
              },
            },
            env,
          );
          const hook = output.hookSpecificOutput as Record<string, unknown>;
          expect(output.continue).toBe(true);
          expect(hook.permissionDecision).toBe('deny');
          expect(String(hook.permissionDecisionReason ?? '')).toContain('[SKILL vs AGENT]');
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('preserves real-agent precedence when a plugin agent collides with a skill', () => {
    const templatePath = join(packageRoot, 'templates', 'hooks', 'pre-tool-use.mjs');
    const runtimePath = join(packageRoot, 'scripts', 'pre-tool-enforcer.mjs');
    const tempDir = mkdtempSync(join(tmpdir(), 'pre-tool-template-collision-'));
    const fakeHome = mkdtempSync(join(tmpdir(), 'pre-tool-template-collision-home-'));
    const pluginRoot = join(tempDir, 'plugin');
    mkdirSync(join(pluginRoot, 'agents'), { recursive: true });
    mkdirSync(join(pluginRoot, 'skills', 'wiki'), { recursive: true });
    writeFileSync(join(pluginRoot, 'agents', 'wiki.md'), '---\nname: wiki\n---\nagent body\n');
    writeFileSync(join(pluginRoot, 'skills', 'wiki', 'SKILL.md'), '---\nname: wiki\n---\nskill body\n');
    const env = {
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'),
      HOME: fakeHome,
      USER_TYPE: '',
    };

    try {
      for (const scriptPath of [templatePath, runtimePath]) {
        const output = runPreToolPayload(
          scriptPath,
          {
            tool_name: 'Task',
            cwd: tempDir,
            directory: tempDir,
            tool_input: {
              subagent_type: 'oh-my-claudecode:WIKI',
              description: 'Use the colliding agent',
              prompt: 'Run the agent',
            },
          },
          env,
        );
        expect(output.continue).toBe(true);
        expect((output.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBeUndefined();
        expect(JSON.stringify(output)).not.toContain('[SKILL vs AGENT]');
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('resolves bundled skills and installed agents from the standalone config layout', () => {
    const sourceHookPath = join(packageRoot, 'templates', 'hooks', 'pre-tool-use.mjs');
    const configDir = mkdtempSync(join(tmpdir(), 'pre-tool-installed-layout-'));
    const fakeHome = mkdtempSync(join(tmpdir(), 'pre-tool-installed-home-'));
    const installedHookDir = join(configDir, 'hooks');
    const installedHookPath = join(installedHookDir, 'pre-tool-use.mjs');
    const installedSkillsDir = join(configDir, 'skills', 'ai-slop-cleaner');
    const installedAgentsDir = join(configDir, 'agents');

    mkdirSync(installedHookDir, { recursive: true });
    copyFileSync(sourceHookPath, installedHookPath);
    mkdirSync(join(installedHookDir, 'lib'), { recursive: true });
    copyHookLibDir(join(installedHookDir, 'lib'));
    mkdirSync(installedSkillsDir, { recursive: true });
    writeFileSync(join(installedSkillsDir, 'SKILL.md'), '---\nname: ai-slop-cleaner\n---\nBundled skill.\n');
    mkdirSync(installedAgentsDir, { recursive: true });
    writeFileSync(join(installedAgentsDir, 'executor.md'), '---\nname: executor\n---\nInstalled agent.\n');

    try {
      const env = {
        CLAUDE_CONFIG_DIR: configDir,
        CLAUDE_PLUGIN_ROOT: undefined,
        HOME: fakeHome,
        USER_TYPE: '',
      };
      const denied = runPreToolPayload(
        installedHookPath,
        {
          tool_name: 'Task',
          cwd: configDir,
          directory: configDir,
          tool_input: {
            subagent_type: 'oh-my-claudecode:ai-slop-cleaner',
            description: 'Run the cleaner',
            prompt: 'Clean the changed files',
          },
        },
        env,
      );
      const deniedHook = denied.hookSpecificOutput as Record<string, unknown>;
      expect(denied.continue).toBe(true);
      expect(deniedHook.permissionDecision).toBe('deny');
      expect(String(deniedHook.permissionDecisionReason ?? '')).toContain(
        'Skill(skill="oh-my-claudecode:ai-slop-cleaner")',
      );

      const allowed = runPreToolPayload(
        installedHookPath,
        {
          tool_name: 'Task',
          cwd: configDir,
          directory: configDir,
          tool_input: {
            subagent_type: 'oh-my-claudecode:executor',
            description: 'Implement the change',
            prompt: 'Implement the requested change',
          },
        },
        env,
      );
      expect(allowed.continue).toBe(true);
      expect((allowed.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision).toBeUndefined();
      expect(JSON.stringify(allowed)).not.toContain('[SKILL vs AGENT]');
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe('atomic write packaged helpers', () => {
  it.each([
    ['plugin helper', join(packageRoot, 'scripts', 'lib', 'atomic-write.mjs')],
  ])('allows its own recovery claim to converge while preserving foreign claim artifacts through the %s', async (_label, helperPath) => {
    const tempDir = mkdtempSync(join(tmpdir(), 'atomic-write-recovery-claim-'));
    const statePath = join(tempDir, '.omc', 'state', 'autopilot-state.json');
    const claimPath = `${statePath}.emergency-recovery.claim`;
    const projectPath = join(tempDir, 'project-a');
    const state = JSON.stringify({ active: true, project_path: projectPath });
    const foreignClaim = JSON.stringify({
      version: 1,
      pid: 424242,
      processStart: '1',
      createdAt: '2026-01-01T00:00:00.000Z',
      nonce: '00000000-0000-4000-8000-000000000001',
    });
    const foreignClaimTemp = `${claimPath}.424242.1.00000000-0000-4000-8000-000000000001.tmp`;
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(statePath, state);
      const { recoverEmergencyStateFile } = await import(pathToFileURL(helperPath).href);
      const authorizeState = (candidate: Record<string, unknown>) => candidate.project_path === projectPath;

      expect(recoverEmergencyStateFile(statePath, { authorizeState })).toBe(true);
      expect(readFileSync(statePath, 'utf-8')).toBe(state);
      expect(existsSync(claimPath)).toBe(false);

      writeFileSync(claimPath, foreignClaim);
      expect(recoverEmergencyStateFile(statePath, { authorizeState })).toBe(false);
      expect(readFileSync(claimPath, 'utf-8')).toBe(foreignClaim);
      rmSync(claimPath);

      writeFileSync(foreignClaimTemp, foreignClaim);
      expect(recoverEmergencyStateFile(statePath, { authorizeState })).toBe(false);
      expect(readFileSync(foreignClaimTemp, 'utf-8')).toBe(foreignClaim);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('workflow profile runtime packaged artifacts (#3487)', () => {
  it('ignores legacy Ultrawork state in packaged persistent hooks', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'persistent-mode-retired-ultrawork-'));
    const sessionId = 'retired-ultrawork-template-test';
    const sessionDir = join(tempDir, '.omc', 'state', 'sessions', sessionId);
    const statePath = join(sessionDir, 'ultrawork-state.json');
    const legacyState = {
      active: true,
      session_id: sessionId,
      started_at: new Date().toISOString(),
      last_checked_at: new Date().toISOString(),
      reinforcement_count: 0,
      original_prompt: 'legacy Ultrawork work must not block the stop hook',
    };

    try {
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(statePath, JSON.stringify(legacyState));
      execFileSync('git', ['init', '-q'], { cwd: tempDir });

      for (const script of [
        join(packageRoot, 'scripts', 'persistent-mode.mjs'),
        join(packageRoot, 'templates', 'hooks', 'persistent-mode.mjs'),
      ]) {
        const output = runPersistentModeHook(script, {
          cwd: tempDir,
          directory: tempDir,
          session_id: sessionId,
        });
        expect(output.continue).toBe(true);
        expect(output.decision).not.toBe('block');
        expect(JSON.parse(readFileSync(statePath, 'utf-8'))).toEqual(legacyState);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('ships the descriptor and stop-transition helper', () => {
    const pluginHelper = readFileSync(join(packageRoot, 'scripts', 'lib', 'workflow-profile-runtime.mjs'), 'utf-8');

    for (const contractTerm of ['selectWorkflowProfile', 'createWorkflowState', 'advanceWorkflowOnStop', 'profileHash', 'pipelineTracking', 'completionObservations']) {
      expect(pluginHelper).toContain(contractTerm);
    }
  });


  it('loads workflow profile transition helpers before running either persistent hook', () => {
    for (const script of [
      join(packageRoot, 'scripts', 'persistent-mode.mjs'),
      join(packageRoot, 'templates', 'hooks', 'persistent-mode.mjs'),
    ]) {
      const payload = readFileSync(script, 'utf-8');
      expect(payload).toContain('workflow-profile-runtime.mjs');
      expect(payload).toContain('advanceWorkflowOnStop');
      expect(payload).toContain('pipelineTracking?.trackingRevision');
    }
  });

});

describe('standalone persistent-mode template: a background omc team wait ends the turn', () => {
  const templatePath = join(packageRoot, 'templates', 'hooks', 'persistent-mode.mjs');
  const SESSION = 'standalone-team-wait';
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  // A project with a team in team-exec for the session; the Stop payload names the directory.
  function teamProject(): string {
    const dir = mkdtempSync(join(tmpdir(), 'persistent-mode-team-wait-'));
    roots.push(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const sessionDir = join(dir, '.omc', 'state', 'sessions', SESSION);
    mkdirSync(sessionDir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(sessionDir, 'team-state.json'), JSON.stringify({
      active: true,
      session_id: SESSION,
      current_phase: 'team-exec',
      started_at: now,
      last_checked_at: now,
    }));
    return dir;
  }

  function stopWith(dir: string, background_tasks: unknown[]) {
    return runPersistentModeHook(templatePath, { cwd: dir, directory: dir, session_id: SESSION, background_tasks });
  }

  it('lets the turn end while a running omc team wait holds the background list', () => {
    const dir = teamProject();
    const output = stopWith(dir, [{ id: 'b1', type: 'shell', status: 'running', command: 'omc team wait alpha' }]);

    expect(output.continue).toBe(true);
    expect(output.decision).toBeUndefined();
  });

  it('blocks in team-exec when the only background job is a running npm test', () => {
    const dir = teamProject();
    const output = stopWith(dir, [{ id: 'b2', type: 'shell', status: 'running', command: 'npm test' }]);

    expect(output.decision).toBe('block');
    expect(String(output.reason)).toContain('[TEAM - Phase: team-exec]');
  });

  it('blocks in team-exec when the omc team wait has already completed', () => {
    const dir = teamProject();
    const output = stopWith(dir, [{ id: 'b3', type: 'shell', status: 'completed', command: 'omc team wait alpha' }]);

    expect(output.decision).toBe('block');
    expect(String(output.reason)).toContain('[TEAM - Phase: team-exec]');
  });
});

describe('standalone persistent-mode template: a background omc team wait refreshes the live modes', () => {
  const templatePath = join(packageRoot, 'templates', 'hooks', 'persistent-mode.mjs');
  const SESSION = 'standalone-team-wait-heartbeat';
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  // A project with a git root; the Stop payload names the directory, so state is read from <dir>/.omc/state/sessions/<SESSION>.
  function waitProject(): string {
    const dir = mkdtempSync(join(tmpdir(), 'persistent-mode-team-wait-heartbeat-'));
    roots.push(dir);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    return dir;
  }

  function stateFile(dir: string, name: string): string {
    return join(dir, '.omc', 'state', 'sessions', SESSION, name);
  }

  function writeState(dir: string, name: string, value: Record<string, unknown>): void {
    mkdirSync(dirname(stateFile(dir, name)), { recursive: true });
    writeFileSync(stateFile(dir, name), JSON.stringify(value));
  }

  function ralph(startedAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      active: true,
      session_id: SESSION,
      iteration: 3,
      max_iterations: 100,
      prompt: 'ship it',
      started_at: startedAt,
      updated_at: startedAt,
      last_checked_at: startedAt,
      ...extra,
    };
  }

  function waitStop(dir: string) {
    return runPersistentModeHook(templatePath, {
      cwd: dir,
      directory: dir,
      session_id: SESSION,
      background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command: 'omc team wait alpha' }],
    });
  }

  it('stamps a ralph state 90 minutes old with a new last_checked_at and keeps its other fields', () => {
    const dir = waitProject();
    const old = minutesAgo(90);
    const before = ralph(old);
    writeState(dir, 'ralph-state.json', before);

    const output = waitStop(dir);

    expect(output.continue).toBe(true);
    const after = JSON.parse(readFileSync(stateFile(dir, 'ralph-state.json'), 'utf-8')) as Record<string, unknown>;
    expect(Date.parse(String(after.last_checked_at))).toBeGreaterThan(Date.parse(old));
    expect({ ...after, last_checked_at: old }).toEqual(before);
  });

  it('stamps a team state in team-exec 90 minutes old and keeps its other fields', () => {
    const dir = waitProject();
    const old = minutesAgo(90);
    const before = { active: true, session_id: SESSION, current_phase: 'team-exec', started_at: old, last_checked_at: old };
    writeState(dir, 'team-state.json', before);

    waitStop(dir);

    const after = JSON.parse(readFileSync(stateFile(dir, 'team-state.json'), 'utf-8')) as Record<string, unknown>;
    expect(Date.parse(String(after.last_checked_at))).toBeGreaterThan(Date.parse(old));
    expect({ ...after, last_checked_at: old }).toEqual(before);
  });

  it('leaves a ralph state three hours old untouched', () => {
    const dir = waitProject();
    writeState(dir, 'ralph-state.json', ralph(minutesAgo(180)));
    const before = readFileSync(stateFile(dir, 'ralph-state.json'), 'utf-8');

    waitStop(dir);

    expect(readFileSync(stateFile(dir, 'ralph-state.json'), 'utf-8')).toBe(before);
  });

  it('leaves an inactive ralph state untouched', () => {
    const dir = waitProject();
    writeState(dir, 'ralph-state.json', ralph(minutesAgo(90), { active: false }));
    const before = readFileSync(stateFile(dir, 'ralph-state.json'), 'utf-8');

    waitStop(dir);

    expect(readFileSync(stateFile(dir, 'ralph-state.json'), 'utf-8')).toBe(before);
  });

  it("leaves another session's ralph state untouched", () => {
    const dir = waitProject();
    const path = join(dir, '.omc', 'state', 'sessions', 'other-session', 'ralph-state.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(ralph(minutesAgo(90), { session_id: 'other-session' })));
    const before = readFileSync(path, 'utf-8');

    waitStop(dir);

    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  it('leaves a live ralph state untouched while a cancel signal is in progress', () => {
    const dir = waitProject();
    writeState(dir, 'ralph-state.json', ralph(minutesAgo(90)));
    const now = Date.now();
    writeState(dir, 'cancel-signal-state.json', {
      active: true,
      requested_at: new Date(now).toISOString(),
      expires_at: new Date(now + 20_000).toISOString(),
    });
    const before = readFileSync(stateFile(dir, 'ralph-state.json'), 'utf-8');

    waitStop(dir);

    expect(readFileSync(stateFile(dir, 'ralph-state.json'), 'utf-8')).toBe(before);
  });
});

describe('standalone state-lock bridge contract', () => {
  it('keeps the source template fail-closed and exposes installer provisioning separately', async () => {
    const template = readFileSync(join(packageRoot, 'templates', 'hooks', 'lib', 'state-lock.mjs'), 'utf8');
    expect(template).toContain('Unprovisioned standalone state-lock template');
    const installer = await import('../index.js');
    expect(typeof installer.provisionStandaloneStateLockBridge).toBe('function');
  });
});

describe('standalone failure series: the failure hook, the successful call and the Stop hook', () => {
  const failureHookPath = join(packageRoot, 'templates', 'hooks', 'post-tool-use-failure.mjs');
  const successHookPath = join(packageRoot, 'templates', 'hooks', 'post-tool-use.mjs');
  const stopHookPath = join(packageRoot, 'templates', 'hooks', 'persistent-mode.mjs');
  const SESSION = 'standalone-failure-series';
  const SECRET = 'sk-live-series-5d1e';
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  // A git repository as the project (its state root is <project>/.omc), and an OMC home that may hold a stored secret.
  function makeSandbox(storedSecret?: string) {
    const root = mkdtempSync(join(tmpdir(), 'omc-failure-series-'));
    roots.push(root);
    const project = join(root, 'repo');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    if (storedSecret !== undefined) {
      const store = join(root, 'omc-home', 'secrets');
      mkdirSync(store, { recursive: true });
      writeFileSync(join(store, 'store.json'), JSON.stringify({
        version: 1,
        entries: [{ name: 'API_KEY', kind: 'protected', value: storedSecret, allowedHosts: [], updatedAt: '2026-12-25T00:00:00.000Z' }],
        requests: [],
        nonces: [],
      }));
    }
    return { root, project };
  }

  // Runs one installed hook in the project and returns its last JSON line.
  function runHook(sb: { root: string; project: string }, scriptPath: string, payload: Record<string, unknown>, extraEnv: Record<string, string> = {}) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('OMC_') || key === 'DISABLE_OMC') delete env[key];
    }
    const home = join(sb.root, 'home');
    Object.assign(env, { HOME: home, USERPROFILE: home, OMC_HOME: join(sb.root, 'omc-home') }, extraEnv);
    const output = execFileSync('node', [provisionedTemplatePath(scriptPath)], {
      cwd: sb.project,
      input: JSON.stringify({ cwd: sb.project, session_id: SESSION, ...payload }),
      encoding: 'utf-8',
      env,
    }).trim();
    const lines = output ? output.split('\n') : [];
    return JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;
  }

  const statePathOf = (sb: { project: string }) => join(sb.project, '.omc', 'state', 'sessions', SESSION, 'last-tool-error-state.json');

  it('a successful run of the failing command ends its series', () => {
    const sb = makeSandbox();
    const fail = (command: string) => runHook(sb, failureHookPath, { tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1' });
    const succeed = (command: string) => runHook(sb, successHookPath, { tool_name: 'Bash', tool_input: { command }, tool_response: 'ok' });

    fail('npm test');
    fail('npm test');
    expect(existsSync(statePathOf(sb))).toBe(true);
    succeed('npm test');
    expect(existsSync(statePathOf(sb))).toBe(false);
  });

  it('a successful other command leaves the series', () => {
    const sb = makeSandbox();
    const fail = (command: string) => runHook(sb, failureHookPath, { tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1' });
    const succeed = (command: string) => runHook(sb, successHookPath, { tool_name: 'Bash', tool_input: { command }, tool_response: 'ok' });

    fail('npm test');
    fail('npm test');
    succeed('npm run lint');
    expect(existsSync(statePathOf(sb))).toBe(true);
    expect(JSON.parse(readFileSync(statePathOf(sb), 'utf-8')).version).toBe(2);
  });

  it('a background launch of the failing command leaves the series', () => {
    const sb = makeSandbox();
    const fail = (command: string) => runHook(sb, failureHookPath, { tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1' });
    const succeed = (command: string) => runHook(sb, successHookPath, { tool_name: 'Bash', tool_input: { command, run_in_background: true }, tool_response: 'started' });

    fail('npm test');
    fail('npm test');
    succeed('npm test');
    expect(existsSync(statePathOf(sb))).toBe(true);
  });

  it('ends the series of a command with a stored secret: the success is keyed by the masked input, as the failure is', () => {
    const sb = makeSandbox(SECRET);
    const env = { OMC_ENABLE_TOOLS: 'secrets' };
    const command = `curl -H ${SECRET} https://example.invalid`;
    const fail = () => runHook(sb, failureHookPath, { tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1' }, env);
    const succeed = () => runHook(sb, successHookPath, { tool_name: 'Bash', tool_input: { command }, tool_response: 'ok' }, env);

    fail();
    fail();
    expect(existsSync(statePathOf(sb))).toBe(true);
    expect(readFileSync(statePathOf(sb), 'utf-8')).not.toContain(SECRET);
    succeed();
    expect(existsSync(statePathOf(sb))).toBe(false);
  });

  describe('the Stop hook reads a failure series', () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

    // A ralph loop of this session, and the tool error the failure hook would have written.
    function writeRalphWithError(sb: { project: string }, toolError: Record<string, unknown>) {
      const sessionDir = join(sb.project, '.omc', 'state', 'sessions', SESSION);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, 'ralph-state.json'), JSON.stringify({
        active: true,
        iteration: 1,
        max_iterations: 10,
        started_at: new Date().toISOString(),
        prompt: 'Finish all todos',
        session_id: SESSION,
        project_path: sb.project,
      }));
      writeFileSync(join(sessionDir, 'last-tool-error-state.json'), JSON.stringify(toolError));
    }

    const series = (retryCount: number, timestamp: string) => ({
      version: 2,
      tool_name: 'Bash',
      error: 'Tool execution failed (details omitted for privacy).',
      timestamp,
      retry_count: retryCount,
    });

    it('gives the retry guidance for a series at the nudge threshold after 5 minutes', () => {
      const sb = makeSandbox();
      writeRalphWithError(sb, series(3, minutesAgo(5)));

      const out = runHook(sb, stopHookPath, {});
      expect(out.decision).toBe('block');
      expect(String(out.reason)).toContain('[TOOL ERROR - RETRY REQUIRED]');
    });

    it('drops the retry guidance for a series at the nudge threshold after 31 minutes', () => {
      const sb = makeSandbox();
      writeRalphWithError(sb, series(3, minutesAgo(31)));

      const out = runHook(sb, stopHookPath, {});
      expect(out.decision).toBe('block');
      expect(String(out.reason)).not.toContain('[TOOL ERROR');
    });

    it('drops the retry guidance for a series below the nudge threshold after 61 seconds', () => {
      const sb = makeSandbox();
      writeRalphWithError(sb, series(2, new Date(Date.now() - 61_000).toISOString()));

      const out = runHook(sb, stopHookPath, {});
      expect(out.decision).toBe('block');
      expect(String(out.reason)).not.toContain('[TOOL ERROR');
    });
  });
});
