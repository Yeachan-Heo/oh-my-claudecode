import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { getProcessStartIdentitySync } from '../platform/process-utils.js';
import { afterAll, describe, expect, it } from 'vitest';
import { copyHookLibDir } from './helpers/hook-lib.js';
import { isUnderspecifiedForExecution } from '../hooks/keyword-detector/index.js';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
import { answerAsk, captureAsk, sharedProjectDir, stampAskOwner } from '../../scripts/lib/wishlist.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NODE = process.execPath;
const SCRIPT_PATH = join(root, 'scripts', 'keyword-detector.mjs');
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'keyword-detector-template-'));
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'keyword-detector.mjs');
copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
cpSync(join(root, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
// The standalone install places bundled skills at <config>/skills, two levels above hooks/lib.
cpSync(join(root, 'skills'), join(TEMPLATE_ROOT, 'skills'), { recursive: true });
provisionStandaloneStateLockBridge(root, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));
afterAll(() => rmSync(TEMPLATE_ROOT, { recursive: true, force: true }));

function runKeywordDetector(
  prompt: string,
  cwd = process.cwd(),
  sessionId = 'session-2053',
  env: NodeJS.ProcessEnv = {},
  detectorPath = SCRIPT_PATH,
) {
  const homeDir = mkdtempSync(join(tmpdir(), 'keyword-detector-home-'));
  const isFixtureCwd = cwd !== process.cwd();
  if (isFixtureCwd && !existsSync(join(cwd, '.git'))) {
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
  }

  const effectiveHome = env.HOME || homeDir;
  const childEnv = {
    ...process.env,
    NODE_ENV: 'test',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
    OMC_TEAM_WORKER: '',
    OMC_STATE_DIR: cwd === process.cwd() ? join(homeDir, 'omc-state') : '',
    CLAUDE_PLUGIN_ROOT: '',
    HOME: effectiveHome,
    USERPROFILE: env.USERPROFILE || effectiveHome,
    CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR || join(effectiveHome, '.claude'),
    ...env,
  };

  try {
    const raw = execFileSync(NODE, [detectorPath], {
      cwd,
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd,
        session_id: sessionId,
        prompt,
      }),
      encoding: 'utf-8',
      env: childEnv,
      timeout: 15000,
    }).trim();

    return JSON.parse(raw) as {
      continue: boolean;
      suppressOutput?: boolean;
      hookSpecificOutput?: {
        hookEventName?: string;
        additionalContext?: string;
      };
    };
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

function getRalplanStatePath(cwd: string, sessionId: string) {
  return join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralplan-state.json');
}

function currentProcessStart(): string {
  const identity = getProcessStartIdentitySync(process.pid);
  if (identity === null) throw new Error('current process identity unavailable');
  return identity;
}

describe('keyword-detector.mjs mode-message dispatch', () => {
  it('does not route a mode when the shipped lock fallback is contended', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-lock-contention-'));
    const sessionId = 'session-lock-contention';
    try {
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
      const statePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');
      const lockPath = `${statePath}.mutation.lock`;
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, JSON.stringify({
        version: 1,
        pid: process.pid,
        processStart: currentProcessStart(),
        createdAt: new Date().toISOString(),
        nonce: randomUUID(),
      }));

      const output = runKeywordDetector('ralph this task in src/app.ts', cwd, sessionId, {
        OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1',
      });
      const context = output.hookSpecificOutput?.additionalContext ?? '';

      expect(context).toContain('[OMC STATE ERROR]');
      expect(context).toContain('better_sqlite3.node');
      expect(context).toContain('No ralph state was activated.');
      expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(false);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('injects search mode for deepsearch without emitting a magic skill invocation', () => {
    const output = runKeywordDetector('deepsearch the codebase for keyword dispatch');
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.hookEventName).toBe('UserPromptSubmit');
    expect(context).toContain('<search-mode>');
    expect(context).toContain('MAXIMIZE SEARCH EFFORT');
    expect(context).not.toContain('[MAGIC KEYWORD: DEEPSEARCH]');
    expect(context).not.toContain('Skill: oh-my-claudecode:deepsearch');
  });

  it.each([
    ['deep-analyze this subsystem', '<analyze-mode>'],
    ['tdd fix the failing test', '<tdd-mode>'],
    ['code review this diff', '<code-review-mode>'],
    ['security review this auth flow', '<security-review-mode>'],
  ])('keeps mode keyword %s on the context-injection path', (prompt, marker) => {
    const output = runKeywordDetector(prompt);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain(marker);
    expect(context).not.toContain('[MAGIC KEYWORD:');
  });

  // The platform handles ultrathink natively, so the hook adds no text for it on either detector.
  it.each([
    'ultrathink the race',
    'think hard about the race',
    'think deeply about the race',
  ])('injects no text for the ultrathink keyword in "%s"', (prompt) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-ultrathink-none', {}, detectorPath);
      expect(output.hookSpecificOutput?.additionalContext ?? '').toBe('');
    }
  });

  it.each([
    ['テストファーストで実装して', '<tdd-mode>'],
    ['テスト ファースト で実装して', '<tdd-mode>'],
    ['コードレビューして', '<code-review-mode>'],
    ['セキュリティレビューお願いします', '<security-review-mode>'],
    ['ディープサーチでコードベースを探して', '<search-mode>'],
    ['ディープアナライズして', '<analyze-mode>'],
  ])('routes Japanese mode keyword %s to the context-injection path', (prompt, marker) => {
    const output = runKeywordDetector(prompt);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain(marker);
    expect(context).not.toContain('[MAGIC KEYWORD:');
  });

  it.each([
    ['ディープインタビューしたい', '[MAGIC KEYWORD: DEEP-INTERVIEW]'],
  ])('emits magic keyword invocation for Japanese skill keyword %s', (prompt, marker) => {
    const output = runKeywordDetector(prompt);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain(marker);
  });

  it.each([
    ['ultrawork fix parser', 'ultrawork'],
    ['ulw fix parser', 'ultrawork'],
    ['uw fix parser', 'ultrawork'],
    ['/ultrawork fix parser', 'ultrawork'],
    ['/ulw fix parser', 'ultrawork'],
    ['/uw fix parser', 'ultrawork'],
    ['울트라워크 돌려', 'ultrawork'],
    ['ウルトラワークで並列実行して', 'ultrawork'],
    ['ccg review this change', 'ccg'],
    ['claude-codex-gemini review this change', 'ccg'],
    ['/ccg review this change', 'ccg'],
    ['/claude-codex-gemini review this change', 'ccg'],
    ['씨씨지로 구현해', 'ccg'],
    ['シーシージーで実装して', 'ccg'],
  ] as const)('passes through retired workflow route %s in both detector copies', (prompt, stateName) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-retired-route-'));
      const sessionId = `session-retired-route-${stateName}`;
      const output = runKeywordDetector(prompt, cwd, sessionId, {}, detectorPath);
      const context = output.hookSpecificOutput?.additionalContext ?? '';

      expect(output.continue).toBe(true);
      expect(context).toBe('');
      expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, `${stateName}-state.json`))).toBe(false);
    }
  });

  it.each([
    '/ultrawork build me an app',
    '/ulw build me an app',
    '/uw build me an app',
    '/ccg deep interview this task',
    '/claude-codex-gemini deep interview this task',
    '/ccg ask codex to review',
    '/울트라워크 build me an app',
    '/ウルトラワーク build me an app',
    '/씨씨지 deep interview this task',
    '/シーシージー deep interview this task',
    '/omc:ultrawork build me an app',
    '/omc:ulw build me an app',
    '/omc:uw build me an app',
    '/omc:ccg deep interview this task',
    '/omc:claude-codex-gemini deep interview this task',
    '/omc:울트라워크 build me an app',
    '/oh-my-claudecode:ウルトラワーク build me an app',
    '/omc:씨씨지 deep interview this task',
    '/oh-my-claudecode:シーシージー deep interview this task',
    '/oh-my-claudecode:ultrawork build me an app',
    '/oh-my-claudecode:ulw build me an app',
    '/oh-my-claudecode:uw build me an app',
    '/oh-my-claudecode:ccg deep interview this task',
    '/oh-my-claudecode:claude-codex-gemini deep interview this task',
    '/ultraqa build me an app',
    '/omc:ultraqa ask codex to review',
    '/oh-my-claudecode:ultraqa deep interview this task',
    '/omc-teams 1:cursor build me an app',
    '/oh-my-claudecode:omc-teams 1:cursor deep interview this task',
  ])('passes through retired slash route before dispatching arguments: %s', (prompt) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-retired-slash-'));
      const sessionId = `session-retired-slash-${detectorPath.includes('templates') ? 'template' : 'script'}`;
      const output = runKeywordDetector(prompt, cwd, sessionId, {}, detectorPath);
      const context = output.hookSpecificOutput?.additionalContext ?? '';
      const stateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);

      expect(output.continue).toBe(true);
      expect(context).toBe('');
      for (const stateName of ['autopilot', 'deep-interview', 'ralplan', 'ultrawork', 'ccg']) {
        expect(existsSync(join(stateDir, `${stateName}-state.json`))).toBe(false);
      }
    }
  });

  it.each([
    ['コードレビューとは何ですか', '<code-review-mode>'],
    ['テストファーストの使い方を教えて', '<tdd-mode>'],
    ['ディープサーチと普通の検索の違いを教えて', '<search-mode>'],
    ['ディープアナライズと分析の違いを教えて', '<analyze-mode>'],
  ])('suppresses Japanese informational question %s', (prompt, marker) => {
    const output = runKeywordDetector(prompt);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).not.toContain(marker);
  });

  it.each([
    ['docs/コードレビュー.mdを読んで', '<code-review-mode>'],
    ['src/セキュリティレビュー.ts を開いて', '<security-review-mode>'],
    ['notes/ディープアナライズ.md を見て', '<analyze-mode>'],
  ])('does not activate a mode for a CJK file path %s', (prompt, marker) => {
    const output = runKeywordDetector(prompt);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).not.toContain(marker);
  });

  // Regression: a no-space Japanese directive after a path must NOT be eaten by the
  // path stripper (the .ext anchor bounds the match at the file name) — issue r3367755945.
  it.each([
    ['src/auth.tsをコードレビューして', '<code-review-mode>'],
    ['lib/parser.tsをディープアナライズして', '<analyze-mode>'],
  ])('still activates a mode when a no-space CJK directive follows a path %s', (prompt, marker) => {
    const output = runKeywordDetector(prompt);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain(marker);
  });

  it('still emits magic keyword invocation for true skills like ralplan', () => {
    const output = runKeywordDetector('ralplan fix issue #2053');
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(context).toContain('Preferred invocation: /oh-my-claudecode:ralplan');
    expect(context).not.toContain('name: ralplan');
  });

  it('routes ai-slop-cleaner only when cleanup action and smell share a sentence, never on no-implement prompts', () => {
    const slop = (p: string) => runKeywordDetector(p).hookSpecificOutput?.additionalContext ?? '';
    // Long review prompt: smell and action words far apart, implementation forbidden.
    const review = [
      'INDEPENDENT ARCHITECTURE CHALLENGE',
      'Failure modes to cover:',
      '* Duplicate execution',
      ...Array(40).fill('* Another requirement line'),
      'Identify opportunities to simplify the architecture.',
      'Do not implement anything until the architecture review is complete.',
    ].join('\n');
    expect(slop(review)).not.toContain('AI-SLOP-CLEANER');
    expect(slop('Clean up the duplicated code in utils. Do not implement anything new.')).not.toContain('AI-SLOP-CLEANER');
    expect(slop('clean up the duplicated code in utils')).toContain('[MAGIC KEYWORD: AI-SLOP-CLEANER]');
    expect(slop('deslop this file')).toContain('[MAGIC KEYWORD: AI-SLOP-CLEANER]');
  });

  it('drops code-editing modes when the prompt forbids implementation, unless it is a slash command', () => {
    const ctx = (p: string) => runKeywordDetector(p).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx('ralph: review the auth module. Read-only review, no code changes.')).not.toContain('RALPH');
    expect(ctx('/oh-my-claudecode:ralph review src/auth.ts, no code changes')).toContain('RALPH');
  });

  it('keeps ralph state off on the template detector for a read-only review, and writes it for a plain fix', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-template-no-implement-'));
    try {
      const reviewSession = 'session-template-read-only-review';
      const review = runKeywordDetector('ralph: review src/auth.ts, read-only review, no code changes', cwd, reviewSession, {}, TEMPLATE_PATH);
      expect(review).toEqual({ continue: true, suppressOutput: true });
      expect(review.hookSpecificOutput?.additionalContext ?? '').not.toContain('[MAGIC KEYWORD: RALPH]');
      expect(existsSync(join(cwd, '.omc', 'state', 'sessions', reviewSession, 'ralph-state.json'))).toBe(false);

      const fixSession = 'session-template-plain-fix';
      const fix = runKeywordDetector('ralph: fix the cron in src/cron.ts.\nRead the workflow docs first.', cwd, fixSession, {}, TEMPLATE_PATH);
      expect(fix.hookSpecificOutput?.additionalContext ?? '').toContain('[MAGIC KEYWORD: RALPH]');
      expect(existsSync(join(cwd, '.omc', 'state', 'sessions', fixSession, 'ralph-state.json'))).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([SCRIPT_PATH, TEMPLATE_PATH])('needs cleanup action and smell in one sentence for ai-slop-cleaner on %s', (detectorPath) => {
    const ctx = (p: string) => runKeywordDetector(p, process.cwd(), 'session-slop-sentence', {}, detectorPath).hookSpecificOutput?.additionalContext ?? '';
    expect(ctx('Duplicate execution is possible in utils. Please simplify the architecture later.')).not.toContain('AI-SLOP-CLEANER');
    expect(ctx('clean up the duplicated code in utils')).toContain('[MAGIC KEYWORD: AI-SLOP-CLEANER]');
  });

  it.each([
    ['ralph: fix the cron in src/cron.ts.\nRead the workflow docs first.', 'RALPH'],
    ['/oh-my-claudecode:ralph fix the cron in src/cron.ts.\nRead the workflow docs first.', 'RALPH'],
    ['autopilot: lot 2.\nRead the docs first.', 'AUTOPILOT'],
    ['ralplan: plan the lot.\nRead the docs first.', 'RALPLAN'],
    ['ralph: fix M-4 in src/m4.ts.\nSteps: red → green.', 'RALPH'],
  ] as const)('routes leading explicit invocation %s in both shipped hooks', (prompt, keyword) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), `session-4550-${keyword}`, {}, detectorPath);
      const context = output.hookSpecificOutput?.additionalContext ?? '';

      expect(context).toContain(`[MAGIC KEYWORD: ${keyword}]`);
    }
  });

  it.each([
    'Fix the cron first.\nautopilot test the API',
    'Fix the cron first.\nautopilot review the patch',
    'Fix the cron first.\nautopilot: bring the db up',
    'Fix the cron first.\nautopilot: ping the server',
    'Fix the cron first.\nautopilot: seed the database',
    'Please use the full auto on this task',
    'Please use the fullsend on this task',
  ])('activates autopilot for the command "%s" in both shipped hooks', (prompt) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-5007-positive', {}, detectorPath);
      expect(output.hookSpecificOutput?.additionalContext ?? '').toContain('[MAGIC KEYWORD: AUTOPILOT]');
    }
  });

  it.each([
    'Fix the cron first.\nautopilot, fix the parser',
    'Fix the cron first.\nautopilot; fix the parser',
    'Fix the cron first.\nautopilot \u2014 fix the parser',
    'Fix the cron first.\nautopilot - fix the parser',
    `${'please autopilot? what is it?\n'.repeat(25)}Then do the work.\n/autopilot fix the bug`,
  ])('activates autopilot for the separator or late slash command "%s" in both shipped hooks', (prompt) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-5007-separator', {}, detectorPath);
      expect(output.hookSpecificOutput?.additionalContext ?? '').toContain('[MAGIC KEYWORD: AUTOPILOT]');
    }
  });

  it.each([
    'When you are ready, build me a CLI for invoices.',
    'When ready build me a CLI for invoices.',
    'What I need is for you to build me a CLI for invoices.',
    '- When you are ready, build me a CLI for invoices.',
    '1. What I need is for you to build me a CLI for invoices.',
    'Where possible, build me a CLI for invoices.',
    'Based on commit abc1234 build me a CLI for invoices.',
    'Implement this request: "When ready build me a CLI for invoices."',
    'Implement this request: (When ready build me a CLI for invoices.)',
  ])('activates autopilot for the creation request "%s" in both shipped hooks', (prompt) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-5417-creation', {}, detectorPath);
      expect(output.hookSpecificOutput?.additionalContext ?? '').toContain('[MAGIC KEYWORD: AUTOPILOT]');
    }
  });

  it.each([
    'When you are ready, should I build me a CLI for invoices',
    'When do I build me a CLI for invoices?',
    'Where possible, should I build me a CLI for invoices?',
    'Implement this request: "When do I build me a CLI for invoices?"',
  ])('keeps the conditional question "%s" out of autopilot in both shipped hooks', (prompt) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-5417-conditional-question', {}, detectorPath);
      expect(output.hookSpecificOutput?.additionalContext ?? '').not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    }
  });

  it.each([
    'Fix the cron first.\nautopilot: waiting for a task',
    'Fix the cron first.\nautopilot: complete',
    'Fix the cron first.\nautopilot test suite is red',
    'Fix the cron first.\nautopilot review is done',
    'Fix the cron first.\nautopilot, which is nice',
    'The full auto mode is neat',
  ])('does not activate autopilot for the status or prose line "%s" in both shipped hooks', (prompt) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-5007-negative', {}, detectorPath);
      expect(output.hookSpecificOutput?.additionalContext ?? '').not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    }
  });

  it('continues suppressing reference prose that mentions modes mid-sentence in both shipped hooks', () => {
    const prompt = 'The article compares ralph and autopilot workflows, and explains how they differ.';

    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-4550-reference', {}, detectorPath);
      const context = output.hookSpecificOutput?.additionalContext ?? '';

      expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
      expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    }
  });

  it('does not emit or activate ralplan for informational/question mentions', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralplan-info-'));
    const sessionId = 'session-2619-info';
    const output = runKeywordDetector(
      'Verify the actual UserPromptSubmit/stop-hook path that activates ralplan state, reproduce the false activation on non-task keyword mention.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const ralplanStatePath = getRalplanStatePath(cwd, sessionId);

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(existsSync(ralplanStatePath)).toBe(false);
  });

  it('still activates ralplan state for a true ralplan task invocation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralplan-task-'));
    const sessionId = 'session-2619-task';
    const output = runKeywordDetector('please use ralplan to plan issue #2053', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const ralplanStatePath = getRalplanStatePath(cwd, sessionId);

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(existsSync(ralplanStatePath)).toBe(true);

    const state = JSON.parse(readFileSync(ralplanStatePath, 'utf-8')) as {
      active?: boolean;
      awaiting_confirmation?: boolean;
    };
    expect(state.active).toBe(true);
    expect(state.awaiting_confirmation).toBe(true);
  });

  it('launches the approved Team follow-up instead of re-entering ralplan when OMX planning artifacts already exist', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralplan-followup-'));
    const sessionId = 'session-2714-followup';
    const sessionStateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);
    const omxPlansDir = join(cwd, '.omx', 'plans');

    mkdirSync(sessionStateDir, { recursive: true });
    mkdirSync(omxPlansDir, { recursive: true });

    writeFileSync(
      join(sessionStateDir, 'ralplan-state.json'),
      JSON.stringify(
        {
          active: false,
          session_id: sessionId,
          current_phase: 'complete',
          completed_at: new Date().toISOString(),
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(omxPlansDir, 'prd-capture-page-ui-draft.md'),
      [
        '# PRD',
        '',
        '## Acceptance criteria',
        '- done',
        '',
        '## Requirement coverage map',
        '- req -> impl',
        '',
        'omx team ".omx/plans/ralplan-capture-page-ui-draft-v7.md"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(omxPlansDir, 'test-spec-capture-page-ui-draft.md'),
      [
        '# Test Spec',
        '',
        '## Unit coverage',
        '- unit',
        '',
        '## Verification mapping',
        '- verify',
        '',
      ].join('\n'),
    );

    const output = runKeywordDetector('team', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('TEAM');
    expect(context).not.toContain('[MAGIC KEYWORD: RALPLAN]');
  });

  /** An approved ralplan follow-up project: a completed ralplan state, the PRD and test spec, and a launch hint. Plus two document files, so the knowledge note can decide. */
  function approvedFollowupProject(prefix: string, sessionId: string, launchHint: string): string {
    const cwd = mkdtempSync(join(tmpdir(), prefix));
    mkdirSync(join(cwd, '.omc', 'state', 'sessions', sessionId), { recursive: true });
    mkdirSync(join(cwd, '.omx', 'plans'), { recursive: true });
    mkdirSync(join(cwd, 'notes'));
    writeFileSync(join(cwd, 'notes', 'a.md'), '');
    writeFileSync(join(cwd, 'notes', 'b.docx'), '');
    writeFileSync(
      join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralplan-state.json'),
      JSON.stringify({ active: false, session_id: sessionId, current_phase: 'complete', completed_at: new Date().toISOString() }, null, 2),
    );
    writeFileSync(
      join(cwd, '.omx', 'plans', 'prd-capture-page-ui-draft.md'),
      ['# PRD', '', '## Acceptance criteria', '- done', '', '## Requirement coverage map', '- req -> impl', '', launchHint, ''].join('\n'),
    );
    writeFileSync(
      join(cwd, '.omx', 'plans', 'test-spec-capture-page-ui-draft.md'),
      ['# Test Spec', '', '## Unit coverage', '- unit', '', '## Verification mapping', '- verify', ''].join('\n'),
    );
    return cwd;
  }

  it('gives the knowledge note on the approved Team follow-up only with OMC_KNOWLEDGE_MODE=1', () => {
    const hint = 'omx team ".omx/plans/ralplan-capture-page-ui-draft-v7.md"';
    const on = runKeywordDetector('team', approvedFollowupProject('keyword-detector-team-note-on-', 'session-km-team-on', hint), 'session-km-team-on', { OMC_KNOWLEDGE_MODE: '1' });
    const onContext = on.hookSpecificOutput?.additionalContext ?? '';
    expect(onContext).toContain('[OMC WORK CONTEXT: knowledge]');
    expect(onContext).toContain('TEAM');

    const off = runKeywordDetector('team', approvedFollowupProject('keyword-detector-team-note-off-', 'session-km-team-off', hint), 'session-km-team-off', { OMC_KNOWLEDGE_MODE: '' });
    const offContext = off.hookSpecificOutput?.additionalContext ?? '';
    expect(offContext).not.toContain('[OMC WORK CONTEXT');
    expect(offContext).toContain('TEAM');
  });

  it('gives the knowledge note on the approved Ralph follow-up only with OMC_KNOWLEDGE_MODE=1', () => {
    const hint = 'omx ralph ".omx/plans/ralplan-capture-page-ui-draft-v7.md"';
    const on = runKeywordDetector('ralph', approvedFollowupProject('keyword-detector-ralph-note-on-', 'session-km-ralph-on', hint), 'session-km-ralph-on', { OMC_KNOWLEDGE_MODE: '1' });
    const onContext = on.hookSpecificOutput?.additionalContext ?? '';
    expect(onContext).toContain('[OMC WORK CONTEXT: knowledge]');
    expect(onContext).not.toContain('[MAGIC KEYWORD: RALPLAN]');

    const off = runKeywordDetector('ralph', approvedFollowupProject('keyword-detector-ralph-note-off-', 'session-km-ralph-off', hint), 'session-km-ralph-off', { OMC_KNOWLEDGE_MODE: '' });
    const offContext = off.hookSpecificOutput?.additionalContext ?? '';
    expect(offContext).not.toContain('[OMC WORK CONTEXT');
    expect(offContext).not.toContain('[MAGIC KEYWORD: RALPLAN]');
  });

  it('does not launch execution follow-up while ralplan is still active after compact continuation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralplan-compact-readonly-'));
    const sessionId = 'session-3122-compact-active';
    const sessionStateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);
    const omxPlansDir = join(cwd, '.omx', 'plans');

    mkdirSync(sessionStateDir, { recursive: true });
    mkdirSync(omxPlansDir, { recursive: true });

    writeFileSync(
      join(sessionStateDir, 'ralplan-state.json'),
      JSON.stringify(
        {
          active: true,
          session_id: sessionId,
          current_phase: 'ralplan',
          started_at: new Date().toISOString(),
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(omxPlansDir, 'prd-compact-readonly.md'),
      [
        '# PRD',
        '',
        '## Acceptance criteria',
        '- done',
        '',
        '## Requirement coverage map',
        '- req -> impl',
        '',
        'omx team ".omx/plans/ralplan-compact-readonly.md"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(omxPlansDir, 'test-spec-compact-readonly.md'),
      [
        '# Test Spec',
        '',
        '## Unit coverage',
        '- unit',
        '',
        '## Verification mapping',
        '- verify',
        '',
      ].join('\n'),
    );

    for (const prompt of ['team', 'ralph']) {
      const output = runKeywordDetector(prompt, cwd, sessionId);
      const context = output.hookSpecificOutput?.additionalContext ?? '';

      expect(output.continue).toBe(true);
      expect(context).not.toContain('TEAM');
      expect(context).not.toContain('RALPH');
      expect(context).not.toContain('[MAGIC KEYWORD: RALPLAN]');
    }
  });

  it('does not launch execution follow-up from a pending approval plan without a launch hint', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralplan-no-hint-'));
    const sessionId = 'session-3122-no-hint';
    const sessionStateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);
    const omxPlansDir = join(cwd, '.omx', 'plans');

    mkdirSync(sessionStateDir, { recursive: true });
    mkdirSync(omxPlansDir, { recursive: true });

    writeFileSync(
      join(sessionStateDir, 'ralplan-state.json'),
      JSON.stringify(
        {
          active: false,
          session_id: sessionId,
          current_phase: 'pending_approval',
          completed_at: new Date().toISOString(),
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(omxPlansDir, 'prd-compact-readonly.md'),
      [
        '# PRD',
        '',
        '## Acceptance criteria',
        '- done',
        '',
        '## Requirement coverage map',
        '- req -> impl',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(omxPlansDir, 'test-spec-compact-readonly.md'),
      [
        '# Test Spec',
        '',
        '## Unit coverage',
        '- unit',
        '',
        '## Verification mapping',
        '- verify',
        '',
      ].join('\n'),
    );

    for (const prompt of ['team', 'ralph']) {
      const output = runKeywordDetector(prompt, cwd, sessionId);
      const context = output.hookSpecificOutput?.additionalContext ?? '';

      expect(output.continue).toBe(true);
      expect(context).not.toContain('TEAM');
      expect(context).not.toContain('RALPH');
      expect(context).not.toContain('[MAGIC KEYWORD: RALPLAN]');
    }
  });

  it.each([
    '/ask muse',
    '/oh-my-claudecode:ask muse', '/ask copilot', '/oh-my-claudecode:ask copilot',
    '/ask antigravity',
    '/ask agy',
    '/ask cursor',
  ])('does not activate modes from a delegated %s payload in both detector copies', (command) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const tempDir = mkdtempSync(join(tmpdir(), 'keyword-detector-ask-provider-'));
      try {
        const sessionId = 'ask-provider-session';
        const output = runKeywordDetector(`${command} ralplan ralph ultrawork autopilot review`, tempDir, sessionId, {}, detectorPath);
        expect(output.continue).toBe(true);
        expect(output.suppressOutput).toBe(true);
        expect(output.hookSpecificOutput).toBeUndefined();
        for (const mode of ['ralplan', 'ralph', 'ultrawork', 'autopilot']) {
          expect(existsSync(join(tempDir, '.omc', 'state', 'sessions', sessionId, `${mode}-state.json`))).toBe(false);
        }
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  it('does not activate ralplan from a delegated /ask codex payload', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'keyword-detector-ask-codex-'));

    try {
      const sessionId = 'ask-codex-session';
      const output = runKeywordDetector(
        '/ask codex 지금까지 논의한걸 ralplan으로 계획서 작성해줘',
        tempDir,
        sessionId,
      );

      expect(output.continue).toBe(true);
      expect(output.suppressOutput).toBe(true);
      expect(output.hookSpecificOutput).toBeUndefined();
      expect(existsSync(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralplan-state.json'))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not activate a magic keyword from a delegated /ask antigravity payload', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'keyword-detector-ask-antigravity-'));

    try {
      const sessionId = 'ask-antigravity-session';
      const output = runKeywordDetector(
        '/ask antigravity please ralph through the remaining cleanup tasks',
        tempDir,
        sessionId,
      );

      expect(output.continue).toBe(true);
      expect(output.suppressOutput).toBe(true);
      expect(output.hookSpecificOutput).toBeUndefined();
      expect(existsSync(join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('initializes ralplan startup state and init context for explicit /ralplan slash invoke', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'keyword-detector-ralplan-slash-'));

    try {
      const sessionId = 'slash-ralplan-session';
      const output = runKeywordDetector('/oh-my-claudecode:ralplan issue #2622', tempDir, sessionId);
      const context = output.hookSpecificOutput?.additionalContext ?? '';

      expect(output.continue).toBe(true);
      expect(output.hookSpecificOutput?.hookEventName).toBe('UserPromptSubmit');
      expect(context).toContain('[RALPLAN INIT]');
      expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');

      const statePath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ralplan-state.json');
      expect(existsSync(statePath)).toBe(true);

      const state = JSON.parse(readFileSync(statePath, 'utf-8')) as {
        active?: boolean;
        current_phase?: string;
        awaiting_confirmation?: boolean;
        awaiting_confirmation_set_at?: string;
        original_prompt?: string;
      };

      expect(state.active).toBe(true);
      expect(state.current_phase).toBe('ralplan');
      expect(state.awaiting_confirmation).toBe(true);
      expect(typeof state.awaiting_confirmation_set_at).toBe('string');
      expect(state.original_prompt).toBe('/oh-my-claudecode:ralplan issue #2622');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('ignores HTML comments that mention ralph and autopilot during normal review text', () => {
    const output = runKeywordDetector(`Please review this draft document for tone and clarity:

<!-- ralph: rewrite intro section with more urgency -->
<!-- autopilot note: Why Artificially Inflating GitHub Star Counts Is Harmful:
popularity without merit misleads developers, distorts discovery, unfairly rewards dishonest projects, and erodes trust in GitHub stars as a community signal. -->

Final draft:

Why Artificially Inflating GitHub Star Counts Is Harmful
=========================================================

This article argues that fake popularity signals damage trust in open source.`);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(context).toBe('');
  });

  it('does not activate ultrawork for issue #2474 explanatory comparison text', () => {
    const output = runKeywordDetector(`🦌 DeerFlow vs ⚡ OMC Ultrawork - 완전 비교!
...
OMC Ultrawork = "특수부대 작전 반"
...
결론: "순식간에 많은 작업" → OMC Ultrawork ⚡
이런대화가 한번이라면 몇번할수있을까 오픈라우터 20달러 결제기준 api로`);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAWORK]');
    expect(context).toBe('');
  });

  it('does not re-trigger on quoted follow-up references to ultrawork', () => {
    const output = runKeywordDetector('The article said "OMC Ultrawork", but why is the answer the same?');
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAWORK]');
    expect(context).toBe('');
  });

  it('does not activate ultrawork for single-mode explanatory definitions followed by a budget question', () => {
    const output = runKeywordDetector('OMC Ultrawork = "special ops". how much would it cost?');
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAWORK]');
    expect(context).toBe('');
  });

  it('does not branch pasted skill transcript payloads into a fresh Ralph invocation', () => {
    const output = runKeywordDetector(`Investigate why this pasted transcript branched sessions:

[MAGIC KEYWORD: RALPH]
Skill: oh-my-claudecode:ralph
User request:
ralph fix parser`);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(context).toBe('');
  });

  it('does not branch pasted shell transcript lines into fresh skill invocations', () => {
    const output = runKeywordDetector(`Summarize this log:
$ ralph fix parser
$ ultrawork search the codebase`);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toBe('');
  });

  it('does not branch pasted git diff hunks into fresh skill invocations', () => {
    const output = runKeywordDetector(`Please explain this diff:
diff --git a/a b/b
--- a/a
+++ b/b
@@ -1,2 +1,2 @@
+ ralph fix parser
+ autopilot build me an app`);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toBe('');
  });

  // Regression: issue #2541 — review-seed echo must not trip code-review / security-review alerts
  it('does not activate code-review when prompt is echoed review-instruction text with approve/request-changes/merge-ready', () => {
    const prompt = [
      'You are performing a code review of PR #2541.',
      'Reply with exactly one verdict:',
      '- approve',
      '- request-changes',
      '- merge-ready',
    ].join('\n');
    const output = runKeywordDetector(prompt);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: CODE-REVIEW]');
    expect(context).not.toContain('<code-review-mode>');
    expect(context).toBe('');
  });

  it('does not activate security-review when prompt is echoed review-instruction text with approve/request-changes/blocked', () => {
    const prompt = [
      'You are performing a security review.',
      'Choose one verdict:',
      '- approve',
      '- request-changes',
      '- blocked',
    ].join('\n');
    const output = runKeywordDetector(prompt);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: SECURITY-REVIEW]');
    expect(context).not.toContain('<security-review-mode>');
    expect(context).toBe('');
  });

  it('still activates code-review for a genuine user request (positive control)', () => {
    const output = runKeywordDetector('code review this diff');
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('<code-review-mode>');
    expect(context).not.toContain('[MAGIC KEYWORD: CODE-REVIEW]');
  });

  it.each([
    'so does this not print out status each epoch via rich cli? don\'t stop anything',
    'spawn subagent. Ralph is randomly trigger. open issue ...',
  ])('does not activate ralph for issue #3411 false-positive prompt: %s', (prompt) => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-3411-negative-'));
    const sessionId = `session-3411-negative-${prompt.replace(/\W+/g, '-').slice(0, 80)}`;
    const output = runKeywordDetector(prompt, cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const ralphStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(ralphStatePath)).toBe(false);
  });

  it.each([
    '/oh-my-claudecode:ralph issue #3411',
    'ralph this in src/app.ts',
  ])('still activates ralph for issue #3411 explicit invocation: %s', (prompt) => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-3411-positive-'));
    const sessionId = `session-3411-positive-${prompt.replace(/\W+/g, '-').slice(0, 80)}`;
    const output = runKeywordDetector(prompt, cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const ralphStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(ralphStatePath)).toBe(true);
  });

  it('does not activate ralph for Korean banter/question wording from issue #3162', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-banter-'));
    const sessionId = 'session-3162-ralph-banter';
    const output = runKeywordDetector('너도 ralph라도 쥐어줘야해?ㅋㅋ', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const ralphStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(ralphStatePath)).toBe(false);
  });

  it('does not activate ralph or ultrawork for Korean relationship meta-question from issue #3162', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ultrawork-meta-'));
    const sessionId = 'session-3162-ultrawork-meta';
    const output = runKeywordDetector('울트라워크랑 랄프는 무슨 관계야?', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const stateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAWORK]');
    expect(existsSync(join(stateDir, 'ralph-state.json'))).toBe(false);
    expect(existsSync(join(stateDir, 'ultrawork-state.json'))).toBe(false);
  });

  it('still activates ralph for explicit imperative prompts from issue #3162', () => {
    const cases = [
      { prompt: '/ralph fix parser in src/parser.ts', mode: 'ralph' },
      { prompt: 'run ralph on this issue #42', mode: 'ralph' },
      { prompt: '랄프 켜 src/app.ts', mode: 'ralph' },
    ] as const;

    for (const { prompt, mode } of cases) {
      const cwd = mkdtempSync(join(tmpdir(), `keyword-detector-${mode}-positive-`));
      const sessionId = `session-3162-${mode}-positive-${prompt.replace(/\W+/g, '-')}`;
      const output = runKeywordDetector(prompt, cwd, sessionId);
      const context = output.hookSpecificOutput?.additionalContext ?? '';

      expect(context).toContain(`[MAGIC KEYWORD: ${mode.toUpperCase()}]`);
      expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, `${mode}-state.json`))).toBe(true);
    }
  });

  it('keeps Ralph state independent from retired ultrawork in both detector copies', () => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-independent-'));
      const sessionId = `session-ralph-independent-${detectorPath.includes('templates') ? 'template' : 'script'}`;
      const output = runKeywordDetector('ralph fix parser in src/parser.ts', cwd, sessionId, {}, detectorPath);
      const context = output.hookSpecificOutput?.additionalContext ?? '';
      const stateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);
      const ralphStatePath = join(stateDir, 'ralph-state.json');

      expect(output.continue).toBe(true);
      expect(context).toContain('[MAGIC KEYWORD: RALPH]');
      expect(existsSync(ralphStatePath)).toBe(true);
      expect(existsSync(join(stateDir, 'ultrawork-state.json'))).toBe(false);

      const state = JSON.parse(readFileSync(ralphStatePath, 'utf-8')) as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(state, 'linked_ultrawork')).toBe(false);
    }
  });

  it('passes through retired ultrawork in mixed Korean meta-plus-imperative prompts', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-mixed-intent-'));
    const sessionId = 'session-3162-mixed-intent';
    const output = runKeywordDetector('랄프랑 울트라워크는 무슨 관계야? 울트라워크 돌려', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const stateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);

    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAWORK]');
    expect(context).toBe('');
    expect(existsSync(join(stateDir, 'ralph-state.json'))).toBe(false);
    expect(existsSync(join(stateDir, 'ultrawork-state.json'))).toBe(false);
  });

  it('passes through retired uw alias in Korean banter/question wording', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-uw-banter-'));
    const sessionId = 'session-3162-uw-banter';
    const output = runKeywordDetector('너도 uw라도 쥐어줘야해?ㅋㅋ', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAWORK]');
    expect(context).toBe('');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ultrawork-state.json'))).toBe(false);
  });

  // Regression: "autonomous" appearing in technical / research prose must not
  // trigger autopilot (false positive previously created spurious
  // autopilot-state.json and a stop-hook loop). The TS source and the
  // templates/hooks mjs already exclude the word; this test guards the
  // deployed scripts/keyword-detector.mjs against drift.
  it('does not activate autopilot when "autonomous" appears in technical prose', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-autonomous-'));
    const sessionId = 'session-autonomous-regression';
    const output = runKeywordDetector(
      'DriveVLA-W0: World Models Amplify Data Scaling Law in Autonomous Driving — please summarize this paper.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const autopilotStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json');

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(autopilotStatePath)).toBe(false);
  });

  it('still activates autopilot for an explicit autopilot invocation (positive control)', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-autopilot-positive-'));
    const sessionId = 'session-autopilot-positive';
    const output = runKeywordDetector('autopilot build a todo CLI', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const autopilotStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json');

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(autopilotStatePath)).toBe(true);
  });

  it.each([
    [
      'ทำไม autopilot มันชอบทำงานเองนะ',
      '[MAGIC KEYWORD: AUTOPILOT]',
      'autopilot-state.json',
    ],
    [
      'ผมอยากเพิ่ม rule ให้ถามกลับเหมือน skill deep interview แต่ระบบเดิมก็ทำได้อยู่แล้วถูกมั้ย',
      '[MAGIC KEYWORD: DEEP-INTERVIEW]',
      'deep-interview-state.json',
    ],
    [
      'autopilot คืออะไร ใช้งานยังไง',
      '[MAGIC KEYWORD: AUTOPILOT]',
      'autopilot-state.json',
    ],
  ] as const)('does not activate workflow for informational Thai prompt "%s"', (prompt, marker, stateFile) => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-thai-info-'));
    const sessionId = 'session-thai-info';
    const output = runKeywordDetector(prompt, cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain(marker);
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, stateFile))).toBe(false);
  });

  it.each([
    'build me a website เหมือน Airbnb',
    'I want a dashboard เกี่ยวกับ sales',
  ])('activates autopilot for Thai-adjacent creation alias "%s"', (prompt) => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-autopilot-thai-creation-'));
    const sessionId = 'session-autopilot-thai-creation';
    const output = runKeywordDetector(prompt, cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(true);
  });

  it('does not activate autopilot for colon-prefixed heading help question', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-autopilot-colon-help-'));
    const sessionId = 'session-autopilot-colon-help';
    const output = runKeywordDetector('autopilot: what is it and how do I use it?', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(false);
  });

  it('does not activate autopilot for English help-style use questions in the script copy', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-autopilot-help-question-'));
    const sessionId = 'session-autopilot-help-question';
    const output = runKeywordDetector('How do I use autopilot?', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(false);
  });

  it.each([
    'autopilot: build me a todo app',
    'autopilot: ทำเว็บเหมือน Trello',
    'autopilot: แก้บั๊กเกี่ยวกับ auth',
  ])('still activates autopilot for colon-prefixed command "%s"', (prompt) => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-autopilot-colon-positive-'));
    const sessionId = 'session-autopilot-colon-positive';
    const output = runKeywordDetector(prompt, cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(true);
  });

  // The creation phrases go through the explicit autopilot gate: a question or a quoted example does not start it.
  it.each<[string, boolean]>([
    ['what if you build me an app for invoices?', false],
    ['the docs say "build me an app for invoices" is an example', false],
    ['build me an app for invoices', true],
    ['Do build me a CLI to list local files.', true],
    ['Do me a favor and build me a CLI for invoices.', true],
    ['Do you build me a CLI for invoices', false],
    ['I want a dashboard with the heading "What changed?"', true],
    ['Build me a CLI with the prompt “Ready?”', true],
    ['Build me a CLI with the prompt “Ready?” or not?', false],
    ['what if you make me a tool for invoices?', false],
    ['the docs say "make me a tool for invoices" is an example', false],
    ['make me a tool for invoices', true],
    ['what if I want a dashboard for invoices?', false],
    ['the docs say "I want a dashboard for invoices" is an example', false],
    ['I want a dashboard for invoices', true],
    ['what if I want an api for invoices?', false],
    ['the docs say "I want an api for invoices" is an example', false],
    ['I want an api for invoices', true],
    ['Thanks. Now build me an app for invoices.', true],
    ['Thanks. Now I want a dashboard for invoices', true],
    ['Build me a CLI: it should list local files.', true],
    ['Build me a CLI: should it support local files?', true],
    ['I want a dashboard: the data comes from Postgres.', true],
    ['Thanks. Now build me a CLI: it should list local files.', true],
    ['Thanks. Now build me a CLI: should it support local files?', true],
    ['Build me a CLI, should it support local files?', false],
    ['Implement this request: "build me an app for invoices".', true],
  ])('starts autopilot for "%s" only when the phrase is the command (expected %s)', (prompt, expected) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-build-me-gate', {}, detectorPath);
      const context = output.hookSpecificOutput?.additionalContext ?? '';
      expect(context.includes('[MAGIC KEYWORD: AUTOPILOT]')).toBe(expected);
    }
  });

  // Regression (issue #3380): a keyword quoted inside reported/example text
  // (e.g. an example sentence like `"use autopilot"` embedded in prose
  // discussing that exact phrasing) must not activate. This guards the
  // deployed scripts/keyword-detector.mjs against drift from
  // src/hooks/keyword-detector/index.ts, since this exact false positive was
  // fixed in the TS source but initially missed in this standalone copy.
  it('does not activate autopilot for a keyword quoted inside reported speech', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-quoted-span-'));
    const sessionId = 'session-quoted-span-3380';
    const output = runKeywordDetector(
      'Your last message contained "I thought if I told it to use autopilot, it would just continue..." — that\'s reported speech about a hypothetical.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const autopilotStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json');

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(autopilotStatePath)).toBe(false);
  });

  it('still activates ralph when quoted for emphasis alongside an execution directive (issue #3380 regression guard)', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-quoted-directive-'));
    const sessionId = 'session-quoted-directive-3380';
    const output = runKeywordDetector('"ralph" fix the auth bug in src/auth.ts', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
  });

  // Regression (issue #3380, QA round 2): the execution-directive check that
  // gates the quote exemption must be scoped to the specific quoted span, not
  // the generic ±80-char context window shared with unrelated keywords in the
  // same message — otherwise a genuine directive-bearing command elsewhere in
  // the message wrongly neutralizes the exemption for a keyword that is
  // purely quoted as an example.
  it('does not activate the quoted keyword when an unrelated genuine command appears elsewhere in the message', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-mixed-message-'));
    const sessionId = 'session-mixed-message-3380';
    const output = runKeywordDetector(
      'Docs say "use autopilot" as an example, but can you run ralph now to fix the deployment script?',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(false);
  });

  // Regression (issue #3382): an informational/reference occurrence of a
  // keyword earlier in the same prompt must not suppress a later directive
  // occurrence of that same keyword.
  it('activates ralph for a later directive after an earlier informational mention', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-info-then-directive-'));
    const sessionId = 'session-info-then-directive-3382';
    const output = runKeywordDetector(
      'The old docs call ralph deprecated. Please ralph and fix the flaky tests in src/app.ts.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
  });

  it('does not activate ralph for an informational mention followed by a quoted please phrase', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-quoted-please-ralph-'));
    const sessionId = 'session-quoted-please-ralph-3382';
    const output = runKeywordDetector(
      'The docs say ralph is triggered by the phrase "please ralph".',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(false);
  });

  it('does not activate autopilot for an informational mention followed by a quoted please phrase', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-quoted-please-autopilot-'));
    const sessionId = 'session-quoted-please-autopilot-3382';
    const output = runKeywordDetector(
      'The docs say autopilot is triggered by the phrase "please autopilot".',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(false);
  });

  // Regression (issue #3380, repo-owner review bot finding against the round-1
  // fix commit): a bug-report/discussion prompt that describes fixing this
  // exact false positive, and happens to contain an execution-directive verb
  // near the quoted example, must not itself trigger the false positive it is
  // describing.
  it('does not activate autopilot when a bug-report prompt describes fixing the false positive itself', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-bugreport-fix-'));
    const sessionId = 'session-bugreport-fix-3380';
    const output = runKeywordDetector(
      'Please fix the detector: it activates when the user writes "use autopilot" in a bug report.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(false);
  });

  it('does not activate autopilot when asked to implement a regression test for the quoted phrase', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-implement-test-'));
    const sessionId = 'session-implement-test-3380';
    const output = runKeywordDetector(
      'Implement a regression test for the sentence "use autopilot" so it no longer activates.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(false);
  });

  it('does not activate ralph when asked to address a false positive describing the quoted phrase', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-address-fp-'));
    const sessionId = 'session-address-fp-3380';
    const output = runKeywordDetector(
      'Please address this false positive: "run ralph on this" should be treated as docs text.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(false);
  });

  // Regression (issue #3380, QA round 3): the execution-directive check must
  // NOT include the quoted text's own interior — only text immediately
  // outside the quote's boundaries. Otherwise a directive word used INSIDE a
  // narrated/reported quote (extremely common: "she said 'fix X'") makes the
  // quote self-report as directive-bearing and defeats the exemption for
  // exactly the reported-speech case issue #3380 exists to catch.
  it('does not activate autopilot when the execution directive is INSIDE the quoted text itself', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-inside-quote-directive-'));
    const sessionId = 'session-inside-quote-directive-3380';
    const output = runKeywordDetector(
      'The old ticket said "please fix autopilot" and closed without action.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(false);
  });

  it('does not activate autopilot for a narrated quote containing a directive, while still detecting an unrelated genuine command', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-inside-quote-mixed-'));
    const sessionId = 'session-inside-quote-mixed-3380';
    const output = runKeywordDetector(
      'The FAQ says "please fix autopilot" is a common typo people made in 2023. Separately, ralph the test suite until it passes.',
      cwd,
      sessionId,
    );
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(false);
  });

  // Regression (issue #3380, repo-owner review bot finding against commit
  // 0d6cf924): the near-quote command check must also recognize activation
  // verbs (use/run/start/enable/activate/invoke/trigger/launch), not just
  // execution-directive verbs (fix/debug/...) — otherwise a genuine command
  // that quotes only the mode name for emphasis (e.g. `run "ralph" on this
  // issue`) is wrongly suppressed, even though it activated before the
  // quote-exemption existed.
  it('still activates ralph when the mode name alone is quoted for emphasis after an activation verb', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-quoted-activation-verb-ralph-'));
    const sessionId = 'session-quoted-activation-verb-ralph-3380';
    const output = runKeywordDetector('run "ralph" on this issue #42', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
  });

  it('still activates autopilot when the mode name alone is quoted for emphasis after an activation verb', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-quoted-activation-verb-autopilot-'));
    const sessionId = 'session-quoted-activation-verb-autopilot-3380';
    const output = runKeywordDetector('use "autopilot" on this task', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'))).toBe(true);
  });

  it('passes through retired ultrawork when the mode name is quoted for emphasis after an activation verb', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-quoted-activation-verb-ultrawork-'));
    const sessionId = 'session-quoted-activation-verb-ultrawork-3380';
    const output = runKeywordDetector('start "ultrawork" on this repo', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAWORK]');
    expect(context).toBe('');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ultrawork-state.json'))).toBe(false);
  });

  // Japanese full-width katakana variants must continue routing surviving
  // workflows while retired names pass through on the deployed runtime hook.
  it('activates ralph for "ラルフ 起動" katakana invocation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-katakana-'));
    const sessionId = 'session-katakana-ralph';
    const output = runKeywordDetector('ラルフ 起動 src/app.ts', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
  });

  it('passes through retired "ウルトラワークで並列実行して" katakana invocation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ultrawork-katakana-'));
    const sessionId = 'session-katakana-ultrawork';
    const output = runKeywordDetector('ウルトラワークで並列実行して', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAWORK]');
    expect(context).toBe('');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ultrawork-state.json'))).toBe(false);
  });

  it('activates ralplan for bare "ラルプラン" katakana invocation', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralplan-katakana-'));
    const sessionId = 'session-katakana-ralplan';
    const output = runKeywordDetector('ラルプラン', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(existsSync(getRalplanStatePath(cwd, sessionId))).toBe(true);
  });

  it('does not activate ralph for "ラルフローレンのシャツ" (Ralph Lauren exclusion)', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-lauren-'));
    const sessionId = 'session-katakana-ralph-lauren';
    const output = runKeywordDetector('ラルフローレンのシャツ', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(false);
  });

  it('does not activate ralph for Japanese complaint "ラルフ、また失敗した"', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-jp-complaint-'));
    const sessionId = 'session-katakana-ralph-complaint';
    const output = runKeywordDetector('ラルフ、また失敗した', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(false);
  });

  it.each([
    ['ウルトラワークについて教えて', '[MAGIC KEYWORD: ULTRAWORK]', 'ultrawork-state.json'],
    ['オートパイロットについて教えて', '[MAGIC KEYWORD: AUTOPILOT]', 'autopilot-state.json'],
    ['ラルフについて教えて', '[MAGIC KEYWORD: RALPH]', 'ralph-state.json'],
  ] as const)('does not activate workflow for informational Japanese prompt "%s"', (prompt, marker, stateFile) => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-jp-info-'));
    const sessionId = 'session-jp-info';
    const output = runKeywordDetector(prompt, cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain(marker);
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, stateFile))).toBe(false);
  });

  it('activates ralph for Japanese execution request that asks for the result', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-jp-ralph-exec-'));
    const sessionId = 'session-jp-ralph-exec';
    const output = runKeywordDetector('ラルフを実行して結果を教えて src/app.ts', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
  });

  it('does not activate ralph for a leading proper-noun mention ("Ralph Step 0a wiring")', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-proper-noun-'));
    const sessionId = 'session-ralph-proper-noun';
    const output = runKeywordDetector('Ralph Step 0a wiring is advisory, not a hook.', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const ralphStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(ralphStatePath)).toBe(false);
  });

  it('does not activate ralph for a hyphenated identifier mention ("wire ralph-step-0a.sh")', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-hyphen-'));
    const sessionId = 'session-ralph-hyphen';
    const output = runKeywordDetector('wire ralph-step-0a.sh into its callers', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const ralphStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(ralphStatePath)).toBe(false);
  });

  it('does not activate ralph for a hyphenated state filename mention ("ralph-state.json")', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-state-file-'));
    const sessionId = 'session-ralph-state-file';
    const output = runKeywordDetector('inspect ralph-state.json without starting the hook', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const ralphStatePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(ralphStatePath)).toBe(false);
  });

  it('still activates ralph for a leading imperative task ("ralph fix the tests")', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-leading-imperative-'));
    const sessionId = 'session-ralph-leading-imperative';
    const output = runKeywordDetector('ralph fix the tests in src/app.ts', cwd, sessionId);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
  });
});

describe('keyword-detector.mjs keywordDetector.disabled opt-out', () => {
  function makeCwdWithDisabled(disabled: string[]) {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-disabled-'));
    mkdirSync(join(cwd, '.claude'), { recursive: true });
    // Canonical JSONC shape: a comment and trailing commas, which parseJsonc supports.
    const list = disabled.map((name) => `"${name}",`).join(' ');
    writeFileSync(
      join(cwd, '.claude', 'omc.jsonc'),
      `{\n  // keyword-detector opt-out\n  "keywordDetector": { "disabled": [${list}] },\n}`,
    );
    return cwd;
  }

  it('activates wiki with no opt-out config (positive control)', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-wiki-default-'));
    const output = runKeywordDetector('wiki this auth finding', cwd);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: WIKI]');
  });

  it('does not activate wiki when it is in keywordDetector.disabled', () => {
    const cwd = makeCwdWithDisabled(['wiki']);
    const output = runKeywordDetector('wiki this auth finding', cwd);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(output.continue).toBe(true);
    expect(context).not.toContain('[MAGIC KEYWORD: WIKI]');
  });

  it('only disables the listed keyword, leaving others active', () => {
    const cwd = makeCwdWithDisabled(['wiki']);
    const output = runKeywordDetector('deepsearch the codebase for keyword dispatch', cwd);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain('<search-mode>');
  });

  it('never disables cancel even when listed (emergency stop protection)', () => {
    const cwd = makeCwdWithDisabled(['cancel']);
    const output = runKeywordDetector('cancelomc', cwd);
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain('[MAGIC KEYWORD: CANCEL]');
  });
});

describe('keyword-detector.mjs global disable values', () => {
  it.each(['1', 'true'])('short-circuits only for DISABLE_OMC=%s', (value) => {
    const output = runKeywordDetector('deepsearch this codebase', process.cwd(), 'keyword-disable', {
      DISABLE_OMC: value,
    });

    expect(output).toEqual({ continue: true });
  });

  it.each(['', '0', 'false', 'TRUE', 'yes'])('does not treat DISABLE_OMC=%s as a global disable', (value) => {
    const output = runKeywordDetector('deepsearch this codebase', process.cwd(), 'keyword-not-disabled', {
      DISABLE_OMC: value,
    });

    expect(output.hookSpecificOutput?.additionalContext).toContain('<search-mode>');
  });
});

// Regression tests for #4551 regressions
describe('keyword-detector.mjs #4551 regression tests', () => {
  it('should detect colon-invocation with execution verb even if followed by help-like text', () => {
    // Issue 1: 'ralph: fix the bug.\nExplain the change.' must activate (not suppress as informational)
    const result1 = runKeywordDetector('ralph: fix the bug in src/app.ts.\nExplain the change.', process.cwd(), 'test-4551-1');
    expect(result1.hookSpecificOutput?.additionalContext).toContain('[MAGIC KEYWORD: RALPH]');
    expect(result1.hookSpecificOutput?.additionalContext).toContain('IMPORTANT: Start the ralph workflow immediately');

    // Issue 1: 'autopilot: build an API.\nDescribe the endpoints.' must activate
    const result2 = runKeywordDetector('autopilot: build an API.\nDescribe the endpoints.', process.cwd(), 'test-4551-2');
    expect(result2.hookSpecificOutput?.additionalContext).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    expect(result2.hookSpecificOutput?.additionalContext).toContain('IMPORTANT: Start the autopilot workflow immediately');
  });

  it.each(['ralph: 설명해줘', 'autopilot: 알려줘', 'autopilot: 解释一下'])(
    'should suppress a leading invocation whose own line is a help request: %s',
    (prompt) => {
      const output = runKeywordDetector(prompt, process.cwd(), 'test-4553-help');
      expect(output.continue).toBe(true);
      expect(output.hookSpecificOutput).toBeUndefined();
    },
  );

  it.each([
    'ralph:\nExplain how this mode works',
    'autopilot:\n如何使用',
    'autopilot:\nbuild 사용법 알려줘',
    'autopilot: 如何使用 build 命令',
    'autopilot: build 사용법 알려줘',
    'autopilot: とは',
    'autopilot: what are the build options?',
    'ralph: what are the results of the last run?',
    'autopilot: what are the build options',
    'autopilot: how to use build and explain the results',
    'ralph: how do I use run and describe the results',
    'autopilot: 解释如何修复登录问题',
    'autopilot: 说明一下如何使用 build',
    'autopilot: 請解釋修復登入問題的步驟',
    'autopilot: 请解释修复登录问题的步骤',
  ])('should keep a leading help request informational: %s', (prompt) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'test-4553-followup-help', {}, detectorPath);
      expect(output.continue).toBe(true);
      expect(output.hookSpecificOutput).toBeUndefined();
    }
  });

  it('should activate a bare prefix line followed by a command', () => {
    const output = runKeywordDetector('ralph:\nfix the login bug in src/login.ts', process.cwd(), 'test-4553-followup-fix');
    expect(output.hookSpecificOutput?.additionalContext).toContain('[MAGIC KEYWORD: RALPH]');
  });

  it('should keep a leading invocation actionable when its task text contains a help word', () => {
    const output = runKeywordDetector('ralph: fix 説明文の誤字 in src/docs.ts', process.cwd(), 'test-4553-fix');
    expect(output.hookSpecificOutput?.additionalContext).toContain('[MAGIC KEYWORD: RALPH]');
  });

  it.each([
    ['autopilot: build 사용법 페이지', 'AUTOPILOT'],
    ['ralph: fix 使い方ページの誤字 in src/usage.ts', 'RALPH'],
    ['ralph: fix the login bug in src/login.ts; あとはテストを実行して', 'RALPH'],
    ['autopilot:\n사용법 페이지를 만들어줘', 'AUTOPILOT'],
    ['ralph:\n使い方ページの誤字を修正して in src/usage.ts', 'RALPH'],
    ['ralph: fix the login bug in src/login.ts; 결과 알려줘', 'RALPH'],
    ['ralph: fix the login bug in src/login.ts; 変更内容を説明して', 'RALPH'],
    ['ralph: fix the login bug in src/login.ts; 解释一下结果', 'RALPH'],
    ['autopilot: build a 说明 component', 'AUTOPILOT'],
    ['ralph: fix 说明文档中的拼写错误 in src/docs.ts', 'RALPH'],
    ['autopilot: build a button labelled "教えて"', 'AUTOPILOT'],
    ['ralph: fix the "알려줘" button in src/button.tsx', 'RALPH'],
    ['autopilot: build a button labelled "how to use"', 'AUTOPILOT'],
  ])('should keep a leading command actionable despite help-looking task text: %s', (prompt, mode) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), `test-4564-help-noun-${mode}`, {}, detectorPath);
      expect(output.hookSpecificOutput?.additionalContext).toContain(`[MAGIC KEYWORD: ${mode}]`);
    }
  });

  it.each([
    ['ralph fix 説明文の誤字 in src/docs.ts', 'RALPH'],
    ['autopilot build a 说明 component', 'AUTOPILOT'],
    ['ralph: update the explanation in README and src/app.ts', 'RALPH'],
    ['ralph: remove the explanation section in src/app.ts', 'RALPH'],
  ])('should keep a leading command actionable: %s', (prompt, mode) => {
    const output = runKeywordDetector(prompt, process.cwd(), 'test-4553-colonless');
    expect(output.hookSpecificOutput?.additionalContext).toContain(`[MAGIC KEYWORD: ${mode}]`);
  });

  it('should suppress colon-invocation with multilingual help queries', () => {
    // Issue 2: Multilingual help queries with colon prefix should NOT activate
    // Korean: "기능 알려줘" (tell me about the feature)
    const result1 = runKeywordDetector('autopilot: 기능 알려줘', process.cwd(), 'test-4551-kr');
    expect(result1.continue).toBe(true);
    expect(result1.hookSpecificOutput).toBeUndefined();

    // Japanese: "機能を説明して" (explain the feature)
    const result2 = runKeywordDetector('ralph: 機能を説明して', process.cwd(), 'test-4551-ja');
    expect(result2.continue).toBe(true);
    expect(result2.hookSpecificOutput).toBeUndefined();

    // Thai: "คืออะไร ใช้งานยังไง" (what is it, how to use it)
    const result3 = runKeywordDetector('autopilot: คืออะไร ใช้งานยังไง', process.cwd(), 'test-4551-th');
    expect(result3.continue).toBe(true);
    expect(result3.hookSpecificOutput).toBeUndefined();
  });

  describe('ralph activation confirmation', () => {
    function readRalphState(cwd: string, sessionId: string): Record<string, unknown> | null {
      const statePath = join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');
      return existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf-8')) : null;
    }

    it('treats a typed /ralph invocation as confirmed so the Stop hook keeps enforcing the loop', () => {
      const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-slash-'));
      const sessionId = 'session-ralph-slash-confirmed';
      try {
        execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });

        const output = runKeywordDetector(
          '/oh-my-claudecode:ralph 按 src/REQUIREMENTS.md 完成第 4 阶段',
          cwd,
          sessionId,
        );

        expect(output.hookSpecificOutput?.additionalContext).toContain('[MAGIC KEYWORD: RALPH]');
        const state = readRalphState(cwd, sessionId);
        expect(state).not.toBeNull();
        expect(state!.active).toBe(true);
        expect(state!.awaiting_confirmation).toBeUndefined();
        expect(state!.invocation_source).toBe('slash');
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it('keeps prose activation awaiting confirmation', () => {
      // An accidental mention ("use ralph for this") must not commit the
      // session to a blocking loop on the strength of one word.
      const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-prose-'));
      const sessionId = 'session-ralph-prose-confirmation';
      try {
        execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });

        runKeywordDetector('ralph this task in src/app.ts', cwd, sessionId);

        const state = readRalphState(cwd, sessionId);
        expect(state).not.toBeNull();
        expect(state!.awaiting_confirmation).toBe(true);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });

    it('keeps a /ralph that leads only after inline code is removed awaiting confirmation', () => {
      // Keyword detection reads the prompt without the inline code and finds ralph;
      // the confirmation is read from the raw prompt, which does not start with the command.
      const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-inline-code-'));
      const sessionId = 'session-ralph-inline-code-confirmation';
      try {
        execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });

        runKeywordDetector('`reference.txt` /ralph fix this in src/app.ts', cwd, sessionId);

        const state = readRalphState(cwd, sessionId);
        expect(state).not.toBeNull();
        expect(state!.awaiting_confirmation).toBe(true);
        expect(state!.invocation_source).toBeUndefined();
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  });
});

describe.each([
  ['script', SCRIPT_PATH],
  ['template', TEMPLATE_PATH],
])('%s keyword-detector: autopilot needs a command, not a mention', (_label, detectorPath) => {
  function autopilotActivated(prompt: string): boolean {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-autopilot-command-'));
    const sessionId = 'session-autopilot-command';
    try {
      runKeywordDetector(prompt, cwd, sessionId, {}, detectorPath);
      return existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'autopilot-state.json'));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it.each([
    // A question the English help-question guard does not recognise, followed by pasted agent text.
    'a co to jest?\n\nAdd tests (autopilot at cap; ralph at cap) for the state reader.',
    'a co to jest?\n\nSummary: the fix keeps autopilot at the cap and reuses the existing guard.',
    'Status:\nautopilot: complete',
    'Log:\nAutopilot: waiting for child task',
    'Log:\nautopilot: build failed on step 2',
    'Docs: use autopilot to run long tasks',
    'Release notes: autopilot fix for state reader',
    "don't use autopilot for this one",
    'never run autopilot on the production branch',
    'The pump ran in full auto overnight.',
    'Last night autopilot hung on step 3 of the migration.',
    'The last autopilot run failed with exit 1',
    'the autopilot plan looks wrong to me',
    'CI said autopilot build failed on step 2',
    'git log:\nabc1234 autopilot fix cap overflow',
    'the autopilot status page is down',
  ])('does not activate autopilot from a mention: %j', (prompt) => {
    expect(autopilotActivated(prompt)).toBe(false);
  });

  it.each([
    'autopilot fix the parser',
    'autopilot: build a todo CLI',
    '/autopilot fix the parser',
    '/omc:autopilot add logging',
    '$autopilot',
    'turn on autopilot for this repo',
    'please use autopilot to fix the parser',
    'use autopilot to fix the parser',
    'I want autopilot on this task',
    'hey autopilot fix the parser',
    'ok, autopilot add a login page',
    'first a question\nautopilot: build a todo CLI',
    'Here is the spec: a todo CLI with tests.\n\nautopilot',
    'Here is the spec: a todo CLI with tests.\n\n$autopilot',
    'Here is the spec: a todo CLI with tests.\n\n/autopilot add tests',
    'Here is the spec: a todo CLI with tests.\n\nautopilot: do it',
    'Here is the spec: a todo CLI with tests.\n\nfullsend',
    'Tests are not passing yet so please run autopilot to fix them',
    'that did not work so run autopilot instead',
    'never mind, autopilot fix the parser',
    'Task: please use autopilot to fix the parser',
    'Goal: use autopilot to build a todo CLI',
    'use full auto on this task',
    "let's go full auto on this",
    'please fullsend this',
    '이거 autopilot 으로 해줘',
    'このバグをautopilotで直して',
    '请用autopilot修复这个bug',
    // Activation phrases with an article, explicit colon with any verb, namespaced command on a later line.
    'please use the autopilot to fix the parser',
    'turn on the autopilot',
    'go with the autopilot',
    'Here is the task:\nautopilot: test the API',
    'Here is the task:\nautopilot: deploy the app',
    'Here is the spec: a todo CLI with tests.\n\n/oh-my-claudecode:autopilot',
    'Here is the spec: a todo CLI with tests.\n\n/omc:autopilot add tests',
    'Please proceed (could you use autopilot to fix this)',
  ])('still activates autopilot for a command: %j', (prompt) => {
    expect(autopilotActivated(prompt)).toBe(true);
  });

  it.each([
    'Please proceed (could you not use autopilot to fix this)',
    'Do not use autopilot (could you check the logs)',
    'The autopilot run failed (could you check the logs)',
  ])('does not activate autopilot when negation or status overrides polite request in parentheses: %j', (prompt) => {
    expect(autopilotActivated(prompt)).toBe(false);
  });

  it('still activates autopilot for a command that follows many pasted mentions', () => {
    const logs = Array.from({ length: 60 }, (_, i) => `step ${i} autopilot ok`).join('\n');
    expect(autopilotActivated(`${logs}\nplease use autopilot to fix this`)).toBe(true);
  });

  it('activates autopilot for polite request with comma-separated please', () => {
    expect(autopilotActivated('Could you, please, use autopilot to fix this?')).toBe(true);
  });

  it('activates autopilot for polite request with parenthesized imperative', () => {
    expect(autopilotActivated('Please proceed (do use autopilot to fix the parser)')).toBe(true);
  });

  it('activates autopilot for polite request with parenthesized auxiliary', () => {
    expect(autopilotActivated('Please proceed (could you use autopilot to fix this)')).toBe(true);
  });

  it('arms no heavy mode from pasted text that mentions several of them', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-autopilot-others-'));
    try {
      const pasted = 'a co to jest?\n\nAdd tests (autopilot at cap; ralph at cap; ralplan at cap) for the state reader.';
      const context = runKeywordDetector(pasted, cwd, 'session-autopilot-others', {}, detectorPath).hookSpecificOutput?.additionalContext ?? '';
      for (const mode of ['AUTOPILOT', 'RALPH', 'RALPLAN']) {
        expect(context).not.toContain(`[MAGIC KEYWORD: ${mode}]`);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('stays fast when thousands of commands are all help questions', () => {
    // Every mention passes the cheap command check, so only the cap on the
    // linear informational check keeps this prompt from taking seconds.
    const prompt = 'what is use autopilot? '.repeat(10000);
    const started = Date.now();
    expect(autopilotActivated(prompt)).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

// Same text as the RALPLAN GATE message in src/hooks/bridge.ts (issue #997).
const RALPLAN_GATE_NOTE = [
  '[RALPLAN GATE] Redirecting ralph \u2192 ralplan for scoping.',
  'Tip: add a concrete anchor to run directly next time:',
  '  \u2022 "ralph fix the bug in src/auth.ts"  (file path)',
  '  \u2022 "ralph implement #42"               (issue number)',
  '  \u2022 "ralph fix processKeyword"           (symbol name)',
  'Or prefix with `force:` / `!` to bypass.',
].join('\n');

// Prose words that can follow a declaration word ("class of bugs", "method for parsing"). They name nothing, so they are no ralph anchor.
const PROSE_AFTER_DECLARATION_WORD = [
  'of', 'for', 'us', 'that', 'these', 'those', 'your', 'my', 'our', 'in', 'on', 'with', 'at', 'by', 'from', 'is', 'are', 'and', 'or', 'you', 'we', 'about',
];

describe.each([
  ['script', SCRIPT_PATH],
  ['template', TEMPLATE_PATH],
])('%s keyword-detector: ralph RALPLAN gate (issue #997)', (_label, detectorPath) => {
  function ralphStatePresent(cwd: string, sessionId: string): boolean {
    return existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'));
  }

  function detectInFreshRepo(prompt: string, sessionId: string, disabled: string[] = []) {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-ralph-gate-'));
    try {
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
      if (disabled.length) {
        mkdirSync(join(cwd, '.claude'));
        writeFileSync(join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ keywordDetector: { disabled } }));
      }
      const context = runKeywordDetector(prompt, cwd, sessionId, {}, detectorPath).hookSpecificOutput?.additionalContext ?? '';
      return {
        context,
        ralphState: ralphStatePresent(cwd, sessionId),
        ultragoalState: existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ultragoal-state.json')),
        ralplanState: existsSync(getRalplanStatePath(cwd, sessionId)),
      };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it('redirects an underspecified ralph: prompt to ralplan with the TypeScript gate text', () => {
    const { context, ralphState } = detectInFreshRepo('ralph: fix this', 'session-ralph-gate-on');

    expect(context.startsWith(`${RALPLAN_GATE_NOTE}\n\n`)).toBe(true);
    expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(false);
  });

  it('redirects mixed execution commands to ralplan alone', () => {
    const { context, ralphState } = detectInFreshRepo('/ralph /autopilot fix this', 'session-ralph-gate-mixed');

    expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(context).toContain('[RALPLAN GATE] Redirecting ralph, autopilot → ralplan for scoping.');
    expect(ralphState).toBe(false);
  });

  it('plans before invoking the retained cleanup workflow', () => {
    const { context } = detectInFreshRepo('/ralph cleanup the unused code', 'session-gate-cleanup');
    expect(context).toContain('[MAGIC KEYWORDS DETECTED: RALPLAN, AI-SLOP-CLEANER]');
  });

  it.each(['ralph fix this', '/ralph cleanup the unused code'])('respects disabled ralplan without executing %s', (prompt) => {
    const result = detectInFreshRepo(prompt, 'session-gate-disabled', ['ralplan']);
    expect(result.context).not.toContain('MAGIC KEYWORD');
    expect(result.context).not.toContain('Redirecting');
    expect(result.ralphState).toBe(false);
    expect(result.ralplanState).toBe(false);
  });

  it('keeps ralph for a well-specified ralph: prompt', () => {
    const { context, ralphState } = detectInFreshRepo('ralph: fix the bug in src/auth.ts', 'session-ralph-gate-off');

    expect(context).not.toContain('RALPLAN GATE');
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(true);
  });

  it('keeps ralph for an anchored ralph prompt', () => {
    const { context, ralphState } = detectInFreshRepo('ralph fix src/app.ts', 'session-ralph-gate-anchored');

    expect(context).not.toContain('RALPLAN GATE');
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(true);
  });

  it('drops ultragoal from the redirect and arms no ultragoal state', () => {
    const { context, ralphState, ultragoalState } = detectInFreshRepo('ralph: run ultragoal to fix this', 'session-ralph-gate-ultragoal');

    expect(context).toContain('[RALPLAN GATE] Redirecting ralph, ultragoal → ralplan for scoping.');
    expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(ralphState).toBe(false);
    expect(ultragoalState).toBe(false);
  });

  it('does not start ultragoal for a maintenance request that only names it', () => {
    const { context, ultragoalState } = detectInFreshRepo('rename the ultragoal settings label in src/ui.ts', 'session-ultragoal-mention');

    expect(context).not.toContain('[MAGIC KEYWORD: ULTRAGOAL]');
    expect(ultragoalState).toBe(false);
  });

  it('starts ultragoal for an explicit invocation', () => {
    const { context } = detectInFreshRepo('use ultragoal to finish this', 'session-ultragoal-explicit');

    expect(context).toContain('[MAGIC KEYWORD: ULTRAGOAL]');
  });

  it('keeps ralph for a backtick-quoted path, as for the same prompt without backticks', () => {
    const quoted = detectInFreshRepo('ralph fix `src/auth.ts`', 'session-ralph-gate-inline-code');
    const plain = detectInFreshRepo('ralph fix src/auth.ts', 'session-ralph-gate-inline-plain');

    expect(plain.context).not.toContain('RALPLAN GATE');
    expect(plain.ralphState).toBe(true);
    expect(quoted.context).not.toContain('RALPLAN GATE');
    expect(quoted.context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(quoted.ralphState).toBe(true);
  });

  it('does not redirect ralph: to a ralplan that the skill states turn off', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-skill-gate-'));
    const previous = process.env.OMC_SKILL_STATES;
    process.env.OMC_SKILL_STATES = '1';
    try {
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
      mkdirSync(join(cwd, '.omc'));
      writeFileSync(join(cwd, '.omc', 'config.json'), JSON.stringify({ skills: { disabled: ['ralplan'] } }));
      const context = runKeywordDetector('ralph fix this', cwd, 'session-gate-skill-off', {}, detectorPath).hookSpecificOutput?.additionalContext ?? '';
      expect(context).not.toContain('MAGIC KEYWORD');
      expect(context).not.toContain('Redirecting');
      expect(context).toContain('[RALPLAN GATE] Planning is disabled.');
    } finally {
      if (previous === undefined) delete process.env.OMC_SKILL_STATES;
      else process.env.OMC_SKILL_STATES = previous;
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps ralph for a force: prompt even when it is underspecified', () => {
    const { context } = detectInFreshRepo('force: ralph fix this', 'session-ralph-gate-force');

    expect(context).not.toContain('RALPLAN GATE');
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
  });

  it.each([
    'ralph: fix the regression',
    'ralph this task',
    'ralph fix src/auth.ts',
    'ralph implement #42',
    'ralph fix processKeyword',
    'ralph: rename the config loader across the whole repository and update every caller and every test so that nothing references the old name anymore please',
    'force: ralph fix this',
    '!ralph fix this',
    'ralph fix function login in the parser',
    '/ralph let me tidy the buttons a bit',
  ])('gates exactly when the TypeScript gate does for %j', (prompt) => {
    const gated = detectInFreshRepo(prompt, 'session-ralph-gate-parity').context.includes('[RALPLAN GATE]');

    expect(gated).toBe(isUnderspecifiedForExecution(prompt));
  });

  it.each(PROSE_AFTER_DECLARATION_WORD)('gates exactly when the TypeScript gate does for "class %s" prose', (word) => {
    const prompt = `ralph fix the class ${word} bugs in the parser`;
    const gated = detectInFreshRepo(prompt, 'session-ralph-gate-parity-prose').context.includes('[RALPLAN GATE]');

    expect(gated).toBe(isUnderspecifiedForExecution(prompt));
  });
});

// One prompt per row of the Magic Keywords table in docs/REFERENCE.md, in table order:
// [phrase, matched by the plugin detector only, prompt, marker the detector must emit].
const MAGIC_KEYWORD_CASES: Array<[phrase: string, pluginOnly: boolean, prompt: string, marker: string]> = [
  ['autopilot <command>', false, 'use autopilot to fix bug in payments', '[MAGIC KEYWORD: AUTOPILOT]'],
  ['build me', false, 'build me an app for invoices', '[MAGIC KEYWORD: AUTOPILOT]'],
  ['I want a', false, 'I want a dashboard for invoices', '[MAGIC KEYWORD: AUTOPILOT]'],
  ['deslop', false, 'deslop this file', '[MAGIC KEYWORD: AI-SLOP-CLEANER]'],
  ['anti-slop', false, 'anti-slop this file', '[MAGIC KEYWORD: AI-SLOP-CLEANER]'],
  ['ralph: <task>', false, 'run ralph on issue in src/parser.ts', '[MAGIC KEYWORD: RALPH]'],
  ['ralplan', false, 'ralplan fix issue #2053', '[MAGIC KEYWORD: RALPLAN]'],
  ['deep interview', false, 'deep interview me about requirements', '[MAGIC KEYWORD: DEEP-INTERVIEW]'],
  ['ouroboros', false, 'use ouroboros to clarify requirements', '[MAGIC KEYWORD: DEEP-INTERVIEW]'],
  ['deepsearch', false, 'deepsearch the codebase for keyword dispatch', '<search-mode>'],
  ['search the codebase', false, 'search the codebase for keyword dispatch', '<search-mode>'],
  ['search (the) code', true, 'search the code for keyword dispatch', '<search-mode>'],
  ['search (the) files', true, 'search the files for keyword dispatch', '<search-mode>'],
  ['search (the) project', true, 'search the project for keyword dispatch', '<search-mode>'],
  ['find in codebase', false, 'find in codebase the retry logic', '<search-mode>'],
  ['deepanalyze', false, 'deepanalyze the subsystem', '<analyze-mode>'],
  ['deep-analyze', false, 'deep-analyze this subsystem', '<analyze-mode>'],
  ['deep analyze', false, 'deep analyze this subsystem', '<analyze-mode>'],
  ['tdd', false, 'tdd fix the failing test', '<tdd-mode>'],
  ['test first', false, 'test first the parser', '<tdd-mode>'],
  ['red green', false, 'red green the parser', '<tdd-mode>'],
  ['code review', false, 'code review this diff', '<code-review-mode>'],
  ['review code', false, 'review code in this diff', '<code-review-mode>'],
  ['security review', false, 'security review this auth flow', '<security-review-mode>'],
  ['review security', false, 'review security of this auth flow', '<security-review-mode>'],
  ['cancelomc', false, 'cancelomc', '[MAGIC KEYWORD: CANCEL]'],
  ['stopomc', false, 'stopomc', '[MAGIC KEYWORD: CANCEL]'],
];

// Colloquial phrases with no reproduced report: they must not start anything on either detector.
const DROPPED_PHRASE_PROMPTS: Array<[prompt: string, marker: string]> = [
  ['handle it all for the release', '[MAGIC KEYWORD: AUTOPILOT]'],
  ['fix the login end to end', '[MAGIC KEYWORD: AUTOPILOT]'],
  ['e2e this checkout flow', '[MAGIC KEYWORD: AUTOPILOT]'],
  ['think hard about the race', '<think-mode>'],
];

/** Rows of the Magic Keywords table: each backticked phrase in the first column; a dagger marks a plugin-only phrase. */
function magicKeywordRowsOf(reference: string): Array<{ phrase: string; pluginOnly: boolean }> {
  const section = reference.split('\n## Magic Keywords\n')[1]?.split('\n### ')[0] ?? '';
  const rows = section.split('\n').filter((line) => line.startsWith('|'));
  // Markdown ends the table at the first non-row, even if more pipe rows follow.
  expect(section).toContain(rows.join('\n'));
  return rows
    .flatMap((line) => [...(line.split('|')[1] ?? '').matchAll(/`([^`]+)`(†)?/g)])
    .map((match) => ({ phrase: match[1], pluginOnly: match[2] === '†' }));
}

describe('keyword-detector script: review findings on dev (pasted blocks, typography, questions)', () => {
  // The template is an older build without the ralph gate, the typography patterns or the question check, so only the
  // pasted-block cases run over both shipped hooks; the other cases run on SCRIPT_PATH.
  // The question gate is on by default here (OMC_KEYWORD_QUESTION_GATE=1); the unset case has its own row at the end.
  function detectInFreshCwd(
    prompt: string,
    sessionId: string,
    detectorPath = SCRIPT_PATH,
    env: NodeJS.ProcessEnv = { OMC_KEYWORD_QUESTION_GATE: '1' },
  ) {
    const cwd = mkdtempSync(join(tmpdir(), 'keyword-detector-review-'));
    try {
      const context = runKeywordDetector(prompt, cwd, sessionId, env, detectorPath).hookSpecificOutput?.additionalContext ?? '';
      return {
        context,
        ralphState: existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json')),
      };
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it('redirects ralph to ralplan when a declaration word is followed by an ordinary word', () => {
    const { context, ralphState } = detectInFreshCwd('/ralph let me tidy the buttons a bit', 'session-review-ralph-declaration');

    expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(false);
  });

  it('keeps ralph for a declaration word followed by a plain name', () => {
    const { context, ralphState } = detectInFreshCwd('ralph fix function login in the parser', 'session-review-ralph-declaration-name');

    expect(context).not.toContain('RALPLAN GATE');
    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(true);
  });

  it.each(PROSE_AFTER_DECLARATION_WORD)('redirects ralph to ralplan when "class %s" is prose, not a name', (word) => {
    const { context, ralphState } = detectInFreshCwd(`ralph fix the class ${word} bugs in the parser`, 'session-review-ralph-declaration-prose');

    expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(false);
  });

  // "ralph" followed by prose with no verb, colon, path or name is not an invocation on the script, so the ralph gate never
  // runs for it. The parity table therefore pins only the slash form of "let me tidy"; this row pins what the plain form does.
  it('does not start ralph for a plain "ralph" followed by prose with no invocation', () => {
    const { context, ralphState } = detectInFreshCwd('ralph let me tidy the buttons a bit', 'session-review-ralph-plain-prose');

    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(false);
  });

  it.each([
    ['script', SCRIPT_PATH],
    ['template', TEMPLATE_PATH],
  ])('keeps the magic-keyword footer after a pasted block from re-arming ralph (%s)', (_label, detectorPath) => {
    const { context, ralphState } = detectInFreshCwd(
      '[MAGIC KEYWORD: RALPH]\n\nUser request (compact echo; original prompt remains authoritative):\nPlease look at the login screen.\n\nIMPORTANT: Start the ralph workflow immediately.',
      'session-review-pasted-footer',
      detectorPath,
    );

    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(false);
  });

  it.each([
    ['script', SCRIPT_PATH],
    ['template', TEMPLATE_PATH],
  ])('keeps the footer after a later paragraph of a pasted request from re-arming ralph (%s)', (_label, detectorPath) => {
    const { context, ralphState } = detectInFreshCwd(
      '[MAGIC KEYWORD: RALPH]\n\nUser request (compact echo; original prompt remains authoritative):\nPlease look at the login screen.\n\nAlso check the signup screen.\n\nIMPORTANT: Start the ralph workflow immediately.',
      'session-review-pasted-footer-paragraph',
      detectorPath,
    );

    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(false);
  });

  it.each([
    ['script', SCRIPT_PATH],
    ['template', TEMPLATE_PATH],
  ])('keeps user text after a blank line under a pasted block visible (%s)', (_label, detectorPath) => {
    const { context } = detectInFreshCwd(
      '[MAGIC KEYWORD: RALPH]\nUser request:\nPlease look at the login screen.\n\nralph fix src/auth.ts',
      'session-review-pasted-user-text',
      detectorPath,
    );

    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
  });

  it.each([
    ['script', SCRIPT_PATH],
    ['template', TEMPLATE_PATH],
  ])('keeps a cancelomc line typed under a pasted block without a blank line (%s)', (_label, detectorPath) => {
    const { context } = detectInFreshCwd(
      '[MAGIC KEYWORD: RALPH]\nSkill: oh-my-claudecode:ralph\nUser request:\nralph fix parser\ncancelomc',
      'session-review-pasted-cancel-payload',
      detectorPath,
    );

    expect(context).toContain('[MAGIC KEYWORD: CANCEL]');
  });

  it.each([
    ['script', SCRIPT_PATH],
    ['template', TEMPLATE_PATH],
  ])('keeps a cancelomc line typed under a pasted block with no request line (%s)', (_label, detectorPath) => {
    const { context } = detectInFreshCwd('[MAGIC KEYWORD: RALPH]\nthe loop is stuck\ncancelomc', 'session-review-pasted-cancel-bare', detectorPath);

    expect(context).toContain('[MAGIC KEYWORD: CANCEL]');
  });

  // The echo that cancel writes for a typed stop: the stop is the first line of the request payload, with no blank line before it.
  const cancelEcho = `[MAGIC KEYWORD: CANCEL]

Skill routing detected: cancel
Preferred invocation: /oh-my-claudecode:cancel

User request (compact echo; original prompt remains authoritative):
cancelomc

IMPORTANT: Start the cancel workflow immediately. If the slash invocation is unavailable, read the SKILL.md at the fallback path instead of relying on this compact guide.`;

  it.each([
    ['script', SCRIPT_PATH],
    ['template', TEMPLATE_PATH],
  ])('does not arm cancel from a pasted cancel echo whose first payload line is the stop (%s)', (_label, detectorPath) => {
    const { context } = detectInFreshCwd(cancelEcho, 'session-review-pasted-cancel-echo', detectorPath);

    expect(context).not.toContain('[MAGIC KEYWORD: CANCEL]');
  });

  // A cancelomc echo on the second payload line, with the template footer after it: the footer makes the stop part of the echo.
  it.each([
    ['script', SCRIPT_PATH],
    ['template', TEMPLATE_PATH],
  ])('does not arm cancel from a cancelomc echo on the second payload line when a template footer follows (%s)', (_label, detectorPath) => {
    const { context } = detectInFreshCwd(
      '[MAGIC KEYWORD: RALPH]\nSkill: oh-my-claudecode:ralph\nUser request:\nralph fix parser\ncancelomc\nIMPORTANT: Start the ralph workflow immediately. If the slash invocation is unavailable, read the SKILL.md at the fallback path instead of relying on this compact guide.',
      'session-review-pasted-cancel-footer',
      detectorPath,
    );

    expect(context).not.toContain('[MAGIC KEYWORD: CANCEL]');
  });

  it.each([
    'stopomc it keeps looping, why is it still running?',
    "cancelomc now, can't you see it loops?",
  ])('does not let a question after the emergency stop drop it: %j', (prompt) => {
    expect(detectInFreshCwd(prompt, 'session-review-cancel-question').context).toContain('[MAGIC KEYWORD: CANCEL]');
  });

  // Only a stop that opens its line is exempt from the question and informational checks. Mid-sentence it is an ordinary
  // keyword, so a question about it does not clear the running mode state.
  it.each([
    'what does cancelomc do?',
    'how do I use stopomc?',
  ])('does not cancel for a question that asks about the emergency stop mid-sentence: %j', (prompt) => {
    expect(detectInFreshCwd(prompt, 'session-review-cancel-mid-question').context).not.toContain('[MAGIC KEYWORD: CANCEL]');
  });

  it.each([
    'ralph fix the flaky login test in src/auth and check the ci config, ok?',
    'ralph fix the auth bug in src/auth ok?',
    'ralph: the login tests in src/auth, ok?',
    'use ralplan to plan this, thoughts?',
  ])('does not let a question mark later on the line drop an explicit command: %j', (prompt) => {
    const { context, ralphState } = detectInFreshCwd(prompt, 'session-review-question-command');

    expect(context).toMatch(/\[MAGIC KEYWORD: (?:RALPH|RALPLAN)\]/);
    expect(ralphState).toBe(prompt.startsWith('ralph'));
  });

  it('starts ralph for an imperative "use ralph" with a command verb and no comma before the question mark', () => {
    const { context, ralphState } = detectInFreshCwd('use ralph fix the auth bug in src/auth ok?', 'session-review-question-use-command');

    expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(true);
  });

  it.each([
    '/omc:ralph fix the auth bug in src/auth ok?',
    '!ralph the auth bug in src/auth ok?',
    '$ralph the auth bug in src/auth ok?',
  ])('keeps an omc, bang or dollar invocation prefix before a question mark: %j', (prompt) => {
    expect(detectInFreshCwd(prompt, 'session-review-prefix').context).toContain('[MAGIC KEYWORD: RALPH]');
  });

  it.each([
    'does ralph fix the bug in src/auth, or is that too big?',
    'does ralph handle merge conflicts?',
    'can ralph run the tests?',
    'will ralph plan before it builds?',
  ])('does not start ralph for a question about it that has a command verb after the keyword: %j', (prompt) => {
    const { context, ralphState } = detectInFreshCwd(prompt, 'session-review-question-verb');

    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(false);
  });

  it('drops the code-editing skills for a typographic apostrophe or hyphen in "do not implement" or "read-only"', () => {
    const apostrophe = detectInFreshCwd('don’t implement, ralph fix src/auth.ts', 'session-review-typography-apostrophe');
    const readOnly = detectInFreshCwd('read‑only review, ralph fix src/auth.ts', 'session-review-typography-hyphen');

    expect(apostrophe.context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(apostrophe.ralphState).toBe(false);
    expect(readOnly.context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(readOnly.ralphState).toBe(false);
  });

  it('still drops the code-editing skills for the ASCII form of the same request', () => {
    const { context, ralphState } = detectInFreshCwd(
      "don't implement anything, ralph fix the auth bug in src/auth.ts",
      'session-review-typography-ascii',
    );

    expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    expect(ralphState).toBe(false);
  });

  it('still starts ralph for a plain request without a negation', () => {
    expect(detectInFreshCwd('ralph fix the auth bug in src/auth.ts', 'session-review-typography-control').context).toContain(
      '[MAGIC KEYWORD: RALPH]',
    );
  });

  it.each([
    ['should I use tdd?', '<tdd-mode>'],
    ['how do I search the codebase?', '<search-mode>'],
  ])('does not start a mode for the question "%s"', (prompt, marker) => {
    expect(detectInFreshCwd(prompt, 'session-review-question').context).not.toContain(marker);
  });

  it('still starts tdd for an imperative that uses the same keyword', () => {
    expect(detectInFreshCwd('use tdd for the parser change', 'session-review-question-control').context).toContain('<tdd-mode>');
  });

  // Without OMC_KEYWORD_QUESTION_GATE=1 the question check is off, so a keyword in a question starts its mode as on dev.
  // The env is passed per run (undefined drops an inherited value), so nothing in process.env needs restoring.
  it.each([
    ['unset', undefined],
    ['0', '0'],
  ])('starts tdd for the question "should I use tdd?" when OMC_KEYWORD_QUESTION_GATE is %s (dev behavior)', (_label, value) => {
    const { context } = detectInFreshCwd('should I use tdd?', 'session-review-question-gate-off', SCRIPT_PATH, {
      OMC_KEYWORD_QUESTION_GATE: value,
    });

    expect(context).toContain('<tdd-mode>');
  });

  // With the gate off (unset or '0') each question path starts its mode, or drops the stop, as on dev. One case per path:
  // ralph (hasActionableRalphKeyword), ralplan, ultragoal (explicit), and the line-opening emergency stop.
  describe.each([
    ['unset', undefined],
    ['0', '0'],
  ])('with OMC_KEYWORD_QUESTION_GATE %s (dev behavior)', (_label, value) => {
    const env = { OMC_KEYWORD_QUESTION_GATE: value };

    it('starts ralph for the question "should I use ralph to fix src/auth.ts?"', () => {
      const { context } = detectInFreshCwd('should I use ralph to fix src/auth.ts?', 'session-review-question-gate-off-ralph', SCRIPT_PATH, env);

      expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    });

    it('starts ralplan for the question "should I use ralplan for the migration?"', () => {
      const { context } = detectInFreshCwd('should I use ralplan for the migration?', 'session-review-question-gate-off-ralplan', SCRIPT_PATH, env);

      expect(context).toContain('[MAGIC KEYWORD: RALPLAN]');
    });

    it('starts ultragoal for the question "should I use ultragoal for the migration?"', () => {
      const { context } = detectInFreshCwd('should I use ultragoal for the migration?', 'session-review-question-gate-off-ultragoal', SCRIPT_PATH, env);

      expect(context).toContain('[MAGIC KEYWORD: ULTRAGOAL]');
    });

    it('drops the line-opening stop "stopomc it keeps looping, why is it still running?" as on dev', () => {
      const { context } = detectInFreshCwd('stopomc it keeps looping, why is it still running?', 'session-review-cancel-gate-off', SCRIPT_PATH, env);

      expect(context).not.toContain('[MAGIC KEYWORD: CANCEL]');
    });

    it('starts ralph for the imperative "ralph fix src/auth.ts, ok?" as on dev', () => {
      const { context } = detectInFreshCwd('ralph fix src/auth.ts, ok?', 'session-review-gate-off-imperative', SCRIPT_PATH, env);

      expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    });

    it('starts ralph for the comma before the question mark in "should I use ralph to fix src/auth.ts, ok?" as on dev', () => {
      const { context } = detectInFreshCwd('should I use ralph to fix src/auth.ts, ok?', 'session-review-gate-off-comma', SCRIPT_PATH, env);

      expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    });

    it('arms the mid-sentence stop in "the parser is stuck, so cancelomc it now" as on dev', () => {
      const { context } = detectInFreshCwd('the parser is stuck, so cancelomc it now', 'session-review-cancel-gate-off-mid', SCRIPT_PATH, env);

      expect(context).toContain('[MAGIC KEYWORD: CANCEL]');
    });
  });
});

describe('Magic Keywords table in docs/REFERENCE.md', () => {
  const reference = readFileSync(join(root, 'docs', 'REFERENCE.md'), 'utf-8');
  const claudeMd = readFileSync(join(root, 'docs', 'CLAUDE.md'), 'utf-8');

  it('lists exactly the phrases the cases cover, marking the plugin-only ones', () => {
    expect(magicKeywordRowsOf(reference)).toEqual(
      MAGIC_KEYWORD_CASES.map(([phrase, pluginOnly]) => ({ phrase, pluginOnly })),
    );
  });

  it('keeps the trigger words listed in docs/CLAUDE.md inside the table', () => {
    const line = claudeMd.split('\n').find((text) => text.startsWith('Keyword triggers:')) ?? '';
    // The reference includes argument notation; CLAUDE.md quotes only the trigger.
    // docs/CLAUDE.md keeps ultrathink until the coordinated bridge refresh; #5430 removed it from the reference and detector.
    const removedFromDetector = new Set(['ultrathink']);
    const phrases = magicKeywordRowsOf(reference).map(({ phrase }) => phrase.replace(/ <command>$/, ''));
    const quoted = [...line.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(quoted.length).toBeGreaterThan(0);
    for (const trigger of quoted) {
      if (!removedFromDetector.has(trigger)) expect(phrases).toContain(trigger);
    }
  });

  it.each(MAGIC_KEYWORD_CASES)('"%s" emits its marker on the plugin detector', (_phrase, _pluginOnly, prompt, marker) => {
    const output = runKeywordDetector(prompt);
    expect(output.hookSpecificOutput?.additionalContext ?? '').toContain(marker);
  });

  it.each(DROPPED_PHRASE_PROMPTS)('does not start a mode for dropped phrase %s on either detector', (prompt, marker) => {
    for (const detectorPath of [SCRIPT_PATH, TEMPLATE_PATH]) {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-dropped-phrase', {}, detectorPath);
      expect(output.hookSpecificOutput?.additionalContext ?? '').not.toContain(marker);
    }
  });

  it.each(MAGIC_KEYWORD_CASES.filter(([, pluginOnly]) => !pluginOnly))(
    '"%s" emits its marker on the template detector',
    (_phrase, _pluginOnly, prompt, marker) => {
      const output = runKeywordDetector(prompt, process.cwd(), 'session-keyword-table', {}, TEMPLATE_PATH);
      expect(output.hookSpecificOutput?.additionalContext ?? '').toContain(marker);
    },
  );
});

describe('keyword-detector quota horizon (OMC_QUOTA_HORIZON=1)', () => {
  const fixtures: string[] = [];
  afterAll(() => {
    for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
  });

  function quotaFixture(): string {
    const cwd = mkdtempSync(join(tmpdir(), 'quota-horizon-hook-'));
    fixtures.push(cwd);
    mkdirSync(join(cwd, '.omc', 'ultragoal'), { recursive: true });
    writeFileSync(join(cwd, '.omc', 'ultragoal', 'goals.json'), JSON.stringify({
      version: 1,
      goals: [
        { id: 'g1', title: 'Parse the header', status: 'complete' },
        { id: 'g2', title: 'Write the importer', status: 'in_progress' },
        { id: 'g3', title: 'Document the importer', status: 'pending' },
      ],
    }));
    return cwd;
  }

  function writeHudCache(cwd: string, sessionId: string, fiveHour: number, resetsInMinutes: number): string {
    const dir = join(cwd, '.omc', 'state', 'sessions', sessionId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'hud-stdin-cache.json');
    const resetsAtSeconds = Math.floor((Date.now() + resetsInMinutes * 60_000) / 1000);
    writeFileSync(file, JSON.stringify({
      session_id: sessionId,
      rate_limits: { five_hour: { used_percentage: fiveHour, resets_at: resetsAtSeconds }, seven_day: { used_percentage: 30 } },
    }));
    return file;
  }

  const contextOf = (output: ReturnType<typeof runKeywordDetector>) => output.hookSpecificOutput?.additionalContext ?? '';
  const SWITCH = { OMC_QUOTA_HORIZON: '1' };

  it('adds one bounded packet with the core goal, the 5h figure and the reset time', () => {
    const cwd = quotaFixture();
    writeHudCache(cwd, 's1', 78, 42);
    const context = contextOf(runKeywordDetector('hello there', cwd, 's1', SWITCH));
    expect(context).toContain('[QUOTA HORIZON]');
    expect(context).toContain('5h 78%');
    expect(context).toContain('resets in 42 min');
    expect(context).toContain('Core goal: g2 Write the importer');
    expect(Buffer.byteLength(context.trim(), 'utf8')).toBeLessThanOrEqual(700);
  });

  it('sends nothing for the same state on the next prompt', () => {
    const cwd = quotaFixture();
    writeHudCache(cwd, 's1', 78, 42);
    expect(contextOf(runKeywordDetector('hello there', cwd, 's1', SWITCH))).toContain('[QUOTA HORIZON]');
    expect(contextOf(runKeywordDetector('hello again', cwd, 's1', SWITCH))).toBe('');
  });

  it('sends a critical packet when the 5h figure moves from 78% to 95%', () => {
    const cwd = quotaFixture();
    writeHudCache(cwd, 's1', 78, 42);
    runKeywordDetector('hello there', cwd, 's1', SWITCH);
    writeHudCache(cwd, 's1', 95, 42);
    const context = contextOf(runKeywordDetector('hello again', cwd, 's1', SWITCH));
    expect(context).toContain('critical');
    expect(context).toContain('5h 95%');
  });

  it('falls back to the usage cache when the session has no HUD cache', () => {
    const cwd = quotaFixture();
    const configDir = mkdtempSync(join(tmpdir(), 'quota-horizon-claude-'));
    fixtures.push(configDir);
    const pluginDir = join(configDir, 'plugins', 'oh-my-claudecode');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, '.usage-cache-anthropic.json'), JSON.stringify({
      timestamp: Date.now(),
      data: { fiveHourPercent: 78, fiveHourResetsAt: new Date(Date.now() + 42 * 60_000).toISOString() },
    }));
    const context = contextOf(runKeywordDetector('hello there', cwd, 's1', { ...SWITCH, CLAUDE_CONFIG_DIR: configDir }));
    expect(context).toContain('[QUOTA HORIZON]');
    expect(context).toContain('5h 78%');
  });

  it('sends nothing when both sources are older than 15 minutes', () => {
    const cwd = quotaFixture();
    const file = writeHudCache(cwd, 's1', 78, 42);
    const old = new Date(Date.now() - 16 * 60_000);
    utimesSync(file, old, old);
    const output = runKeywordDetector('hello there', cwd, 's1', SWITCH);
    expect(contextOf(output)).toBe('');
    expect(output.suppressOutput).toBe(true);
  });

  it('sends nothing without the switch', () => {
    const cwd = quotaFixture();
    writeHudCache(cwd, 's1', 95, 42);
    expect(contextOf(runKeywordDetector('hello there', cwd, 's1', {}))).toBe('');
  });
});

describe('keyword-detector Polish paths and quotes', () => {
  it('strips a path with Polish letters in its directories and file name, so a mode word in the name starts nothing', () => {
    const output = runKeywordDetector('Otwórz docs/zażółć/deepanalyze.md');
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).not.toContain('<analyze-mode>');
  });

  it('does not start a mode for a command quoted with the Polish low-high quotation marks', () => {
    const output = runKeywordDetector('Please fix the typo in „запусти ralph”');
    const context = output.hookSpecificOutput?.additionalContext ?? '';

    expect(context).not.toContain('[MAGIC KEYWORD');
  });

  it.each([
    ['a path whose last segment has Polish letters', 'Otwórz docs/zażółć-autopilot, żeby zaimplementować stronę logowania'],
    ['a word in Polish low-high quotation marks', 'Użyj „autopilot“, żeby zaimplementować stronę logowania'],
    ['a word in Polish guillemets', 'Użyj «autopilot», żeby zaimplementować stronę logowania'],
  ])('does not start autopilot for %s', (_label, prompt) => {
    const context = runKeywordDetector(prompt).hookSpecificOutput?.additionalContext ?? '';

    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
  });

  it('still starts autopilot for the same word outside quotation marks', () => {
    const context = runKeywordDetector('Użyj autopilot, żeby zaimplementować stronę logowania').hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
  });

  it('does not start autopilot for a keyword inside a Polish quote that holds a nested quote pair', () => {
    const context = runKeywordDetector('The old ticket said „please “use autopilot” on this task“ and closed.').hookSpecificOutput?.additionalContext ?? '';

    expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
  });

  it('still starts autopilot after a Polish quote that holds a nested quote pair', () => {
    const context = runKeywordDetector('Check „see “the FAQ” here“ first, then use autopilot on this task.').hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
  });

  it('still starts autopilot next to a Polish quote without a nested pair', () => {
    const context = runKeywordDetector('Check „the FAQ” first, then use autopilot on this task.').hookSpecificOutput?.additionalContext ?? '';

    expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
  });
});

describe('keyword-detector hand-over of an answer with a systemMessage', () => {
  it('keeps the systemMessage when an answer to an agent question is handed over', async () => {
    const sessionId = 'session-ask-systemmessage';
    const project = mkdtempSync(join(tmpdir(), 'keyword-detector-ask-project-'));
    const stateDir = mkdtempSync(join(tmpdir(), 'keyword-detector-ask-state-'));
    const savedStateDir = process.env.OMC_STATE_DIR;
    try {
      execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'pipe' });
      mkdirSync(join(project, '.claude'), { recursive: true });
      writeFileSync(join(project, '.claude', 'omc.jsonc'), JSON.stringify({ taskSizeDetection: { enabled: true } }));

      // The hook resolves the same root: the inline resolver with OMC_STATE_DIR set (CLAUDE_PLUGIN_ROOT is empty in the hook run).
      process.env.OMC_STATE_DIR = stateDir;
      const omcRoot = await resolveOmcStateRoot(sharedProjectDir(project), true);
      const { ask_id: askId } = captureAsk(omcRoot, { question: 'Keep the old API?', assumption: 'Keep it; the change is additive' }) as { ask_id: string };
      stampAskOwner(omcRoot, askId, { session_id: sessionId, agent_id: null });
      answerAsk(omcRoot, askId, 'Keep it.');

      // A muted slash prints its task-size note as systemMessage through a console.log wrapper, which must survive the answer hand-over.
      const output = runKeywordDetector('/autopilot fix the typo in the README', project, sessionId, {
        OMC_STATE_DIR: stateDir,
        OMC_WISHLIST: '1',
        OMC_SLASH_SEED_AFTER_FILTERS: '1',
      }) as { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };

      expect(output.hookSpecificOutput?.additionalContext).toContain('[OMC ANSWERS]');
      expect(output.systemMessage).toContain('[TASK-SIZE: SMALL] /autopilot runs as a skill');
    } finally {
      if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = savedStateDir;
      rmSync(project, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

// run.cjs gives a trusted prompt hook its worker and its 8 s budget only when CLAUDE_PLUGIN_ROOT is the repository.
const PLUGIN_ROOT = root;
const RUN_CJS = join(root, 'scripts', 'run.cjs');

// Stand-in git and gh for the push check. git answers the reads the check makes and logs every call to OMC_FAKE_GIT_LOG. push prints
// OMC_FAKE_PUSH_STDERR and exits with OMC_FAKE_PUSH_CODE, or sleeps 30 s with OMC_FAKE_PUSH_SLEEP=1. With OMC_FAKE_ACCOUNT=1 git reads the
// project's GitHub account. gh exits 1 with OMC_FAKE_GH_STATUS=failed, and sleeps 30 s on auth token with OMC_FAKE_GH_TOKEN_SLEEP=1.
const PUSH_FAKE_GIT = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (process.env.OMC_FAKE_GIT_LOG) appendFileSync(process.env.OMC_FAKE_GIT_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'rev-parse' && args.includes('--verify')) process.exit(0);
// The hook reads the repository root with rev-parse --show-toplevel (dist/lib/worktree-paths.js); answer with the working directory.
if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) {
  process.stdout.write(process.cwd() + '\\n');
  process.exit(0);
}
if (args[0] === 'symbolic-ref') {
  process.stdout.write('refs/heads/main\\n');
  process.exit(0);
}
if (args[0] === 'config' && args.some((arg) => arg.includes('githubaccount'))) {
  if (process.env.OMC_FAKE_ACCOUNT !== '1') process.exit(1);
  process.stdout.write('omc.githubaccount work\\nomc.githubhost github.com\\n');
  process.exit(0);
}
if (args[0] === 'config' && args.some((arg) => arg.includes('remote'))) {
  process.stdout.write('remote.origin.url\\nhttps://github.com/acme/app.git\\0');
  process.exit(0);
}
if (args[0] === 'push') {
  if (process.env.OMC_FAKE_PUSH_SLEEP === '1') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  process.stderr.write(process.env.OMC_FAKE_PUSH_STDERR ?? '');
  process.exit(Number(process.env.OMC_FAKE_PUSH_CODE ?? 0));
}
process.exit(1);
`;
const PUSH_FAKE_GH = `#!/usr/bin/env node
if (process.argv[2] === 'auth' && process.argv[3] === 'token' && process.env.OMC_FAKE_GH_TOKEN_SLEEP === '1') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
process.exit(process.env.OMC_FAKE_GH_STATUS === 'failed' ? 1 : 0);
`;

type PushOutput = { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } };

describe('keyword-detector push check (OMC_PUSH_CHECK=1)', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'keyword-detector-push-')));
  const bin = join(root, 'bin');
  const PROMPT = 'ralph: fix the cron in src/cron.ts and open a PR';
  const GUARD = 'Push check: in this mode the git guardrail refuses git push from the agent.';
  const NO_TIME = 'Push check: skipped, there was no time left. Run omc doctor push.';
  const AUTH = 'Push check: git push to origin would fail (not logged in). Run gh auth login and gh auth setup-git, or save a login for this remote.';

  mkdirSync(bin);
  writeStandIn('git', PUSH_FAKE_GIT);
  writeStandIn('gh', PUSH_FAKE_GH);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function writeStandIn(name: string, source: string): void {
    writeFileSync(join(bin, name), source, { mode: 0o755 });
    writeFileSync(join(bin, `${name}.cmd`), `@echo off\r\nnode "%~dp0\\${name}" %*\r\n`);
  }

  function readPushCalls(logPath: string): string[][] {
    const calls = existsSync(logPath)
      ? readFileSync(logPath, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as string[])
      : [];
    return calls.filter((args) => args[0] === 'push');
  }

  function runPushCheck(prompt: string, env: NodeJS.ProcessEnv, sessionId: string) {
    const cwd = realpathSync.native(mkdtempSync(join(root, 'project-')));
    const logPath = join(root, `${sessionId}-git.log`);
    const output = runKeywordDetector(prompt, cwd, sessionId, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      OMC_PUSH_CHECK: '1',
      OMC_FAKE_GIT_LOG: logPath,
      ...env,
    }) as PushOutput;
    return { cwd, output, pushCalls: readPushCalls(logPath) };
  }

  // The same hook through scripts/run.cjs, as Claude Code starts it. The output is parsed from run.cjs, and elapsedMs is the whole run.
  function runPushCheckThroughRunCjs(prompt: string, env: NodeJS.ProcessEnv, sessionId: string) {
    const cwd = realpathSync.native(mkdtempSync(join(root, 'project-')));
    // Without a .git entry the hook does not treat cwd as a repository, and its state goes to the home directory.
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
    const home = realpathSync.native(mkdtempSync(join(root, 'home-')));
    const logPath = join(root, `${sessionId}-git.log`);
    const started = Date.now();
    const run = spawnSync(NODE, [RUN_CJS, SCRIPT_PATH], {
      cwd,
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: sessionId, prompt }),
      encoding: 'utf-8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_TEAM_WORKER: '',
        OMC_STATE_DIR: '',
        CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
        OMC_PUSH_CHECK: '1',
        OMC_FAKE_GIT_LOG: logPath,
        ...env,
      },
      timeout: 30_000,
    });
    return {
      cwd,
      output: JSON.parse(run.stdout.trim()) as PushOutput,
      pushCalls: readPushCalls(logPath),
      elapsedMs: Date.now() - started,
    };
  }

  it('makes no push call and adds no push text without OMC_PUSH_CHECK=1', () => {
    const { output, pushCalls } = runPushCheck(PROMPT, { OMC_PUSH_CHECK: '', OMC_FAKE_PUSH_CODE: '1', OMC_FAKE_PUSH_STDERR: 'fatal: Authentication failed' }, 'session-push-off');

    expect(pushCalls).toEqual([]);
    expect(output.systemMessage ?? '').not.toContain('Push check:');
    expect(output.hookSpecificOutput?.additionalContext ?? '').not.toContain('Push check:');
  });

  it('makes no push call for a prompt that does not ask for a push', () => {
    const { pushCalls } = runPushCheck('ralph: fix the cron in src/cron.ts', {}, 'session-push-not-asked');

    expect(pushCalls).toEqual([]);
  });

  it('runs one dry-run push that never creates a ref', () => {
    const { pushCalls } = runPushCheck(PROMPT, {}, 'session-push-dry-run');

    expect(pushCalls).toEqual([['push', '--dry-run', '--no-verify', '--no-recurse-submodules', 'origin', 'HEAD:refs/heads/omc-push-check']]);
  });

  it('warns in the systemMessage and the context when the push fails, without the git address', () => {
    const { output, pushCalls } = runPushCheck(PROMPT, {
      OMC_FAKE_PUSH_CODE: '1',
      OMC_FAKE_PUSH_STDERR: 'fatal: Authentication failed for https://user:secret@github.com/acme/app.git',
    }, 'session-push-auth');

    expect(pushCalls).toHaveLength(1);
    expect(output.systemMessage).toContain(AUTH);
    expect(output.hookSpecificOutput?.additionalContext).toContain(`[OMC CHECK] ${AUTH}`);
    expect(JSON.stringify(output)).not.toContain('secret');
  });

  it.each([
    ['Host key verification failed.', ' (the SSH host key is unknown or has changed).'],
    ['git@github.com: Permission denied (publickey).', ' (the server did not accept your SSH key).'],
    ['fatal: could not read Username for https://github.com', ' (not logged in).'],
    ['remote: Permission to acme/app.git denied to someone.', ' (this account may not push there).'],
    ['fatal: unable to access: Could not resolve host: github.com', ' (the server cannot be reached).'],
    ['error: failed to push some refs', '. Run omc doctor push to check it again'],
  ])('gives the reason and the fixed text for the git message %j', (stderr, fragment) => {
    const { output } = runPushCheck(PROMPT, { OMC_FAKE_PUSH_CODE: '1', OMC_FAKE_PUSH_STDERR: stderr }, `session-push-row-${stderr.replace(/\W/g, '').slice(0, 40)}`);

    expect(output.systemMessage).toContain(`Push check: git push to origin would fail${fragment}`);
    expect(output.systemMessage).not.toContain(stderr);
  });

  it('warns that gh is not logged in when gh status fails', () => {
    const { output } = runPushCheck(PROMPT, { OMC_FAKE_GH_STATUS: 'failed' }, 'session-push-gh');

    expect(output.systemMessage).toContain('Push check: gh is not logged in on github.com, so a pull request cannot be opened. Run gh auth login.');
  });

  it('adds the guardrail text after a successful dry run, and not with OMC_GIT_GUARDRAILS=0', () => {
    expect(runPushCheck(PROMPT, {}, 'session-push-guard').output.systemMessage).toContain(GUARD);

    const off = runPushCheck(PROMPT, { OMC_GIT_GUARDRAILS: '0' }, 'session-push-guard-off');
    expect(off.output.systemMessage ?? '').not.toContain('Push check:');
  });

  it('answers within 8 s when git runs past the hook budget', () => {
    const started = Date.now();
    const { output } = runPushCheck(PROMPT, { OMC_FAKE_PUSH_SLEEP: '1', OMC_HOOK_DEADLINE_MS: String(started + 8000) }, 'session-push-sleep');

    expect(Date.now() - started).toBeLessThan(8000);
    expect(output.systemMessage).toContain('Push check: no answer from origin in time, so push access is unknown.');
  }, 20_000);

  it('skips the push without a git call when less than 1 s of the hook budget is left', () => {
    const { output, pushCalls } = runPushCheck(PROMPT, { OMC_HOOK_DEADLINE_MS: String(Date.now() + 2000) }, 'session-push-no-time');

    expect(pushCalls).toEqual([]);
    expect(output.systemMessage).toContain(NO_TIME);
  });

  it('warns about a failed login in a ralph run that asks for a PR, and starts the ralph state', () => {
    const sessionId = 'session-push-ralph-login';
    const { cwd, output, pushCalls } = runPushCheck('/oh-my-claudecode:ralph fix it in src/login.ts and open a PR', {
      OMC_FAKE_PUSH_CODE: '1',
      OMC_FAKE_PUSH_STDERR: 'fatal: Authentication failed for https://user:secret@github.com/acme/app.git',
    }, sessionId);

    expect(pushCalls).toHaveLength(1);
    expect(output.systemMessage).toContain('would fail (not logged in)');
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
  });

  it('runs one push for a team run that asks for a PR, and adds the guardrail text', () => {
    const { output, pushCalls } = runPushCheck('/team 2:executor "fix login and open a PR"', {}, 'session-push-team-pr');

    expect(pushCalls).toHaveLength(1);
    expect(output.systemMessage).toContain(GUARD);
  });

  it('makes no push call for a team run that does not ask for a push', () => {
    const { pushCalls } = runPushCheck('/team 2:executor "fix login"', {}, 'session-push-team-plain');

    expect(pushCalls).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('answers within 8 s through run.cjs when git push does not answer', () => {
    const { output, elapsedMs } = runPushCheckThroughRunCjs(PROMPT, { OMC_FAKE_PUSH_SLEEP: '1' }, 'session-push-run-sleep');

    expect(elapsedMs).toBeLessThan(8000);
    expect(output.systemMessage).toContain('push access is unknown');
  }, 30_000);

  it.skipIf(process.platform === 'win32')('starts the ralph state and answers within 8 s when the account token does not answer', () => {
    const sessionId = 'session-push-run-account';
    const { cwd, output, elapsedMs } = runPushCheckThroughRunCjs(PROMPT, { OMC_FAKE_ACCOUNT: '1', OMC_FAKE_GH_TOKEN_SLEEP: '1' }, sessionId);

    expect(elapsedMs).toBeLessThan(8000);
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'))).toBe(true);
    expect(output.hookSpecificOutput?.additionalContext ?? '').toContain('[MAGIC KEYWORD: RALPH]');
  }, 30_000);
});
