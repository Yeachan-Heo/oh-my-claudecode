import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../../../installer/index.js';
import { detectKeywordsWithType } from '../index.js';
import { copyHookLibDir } from '../../../__tests__/helpers/hook-lib.js';

// The autopilot command policy lives in three copies: the exported detector
// (src/hooks/keyword-detector/index.ts), scripts/keyword-detector.mjs and
// templates/hooks/keyword-detector.mjs. Each prompt below must give the same
// answer in all three.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const SCRIPT_PATH = join(root, 'scripts', 'keyword-detector.mjs');
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'keyword-detector-parity-'));
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'keyword-detector.mjs');
copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
cpSync(join(root, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
provisionStandaloneStateLockBridge(root, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));
afterAll(() => rmSync(TEMPLATE_ROOT, { recursive: true, force: true }));

let runCounter = 0;

function hookActivatesAutopilot(detectorPath: string, prompt: string): boolean {
  const workDir = mkdtempSync(join(tmpdir(), 'keyword-detector-parity-run-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: workDir, stdio: 'pipe' });
    const raw = execFileSync(process.execPath, [detectorPath], {
      cwd: workDir,
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd: workDir,
        session_id: `session-parity-${++runCounter}`,
        prompt,
      }),
      encoding: 'utf-8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_TEAM_WORKER: '',
        OMC_STATE_DIR: '',
        CLAUDE_PLUGIN_ROOT: '',
        HOME: workDir,
        USERPROFILE: workDir,
        CLAUDE_CONFIG_DIR: join(workDir, '.claude'),
      },
      timeout: 15000,
    }).trim();
    const parsed = JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } };
    return (parsed.hookSpecificOutput?.additionalContext ?? '').includes('[MAGIC KEYWORD: AUTOPILOT]');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function exportedDetectorActivatesAutopilot(prompt: string): boolean {
  return detectKeywordsWithType(prompt).some((match) => match.type === 'autopilot');
}

const COMMANDS = [
  'autopilot build a todo CLI',
  'force: autopilot update the docs typo',
  'Task:\nforce: autopilot update the docs typo',
  'autopilot: build the thing',
  'Fix the cron first.\nautopilot test the API',
  'Fix the cron first.\nautopilot review the patch',
  'Fix the cron first.\nautopilot: bring the db up',
  'Fix the cron first.\nautopilot: ping the server',
  'Fix the cron first.\nautopilot: seed the database',
  'Fix the cron first.\nautopilot, fix the parser',
  'Fix the cron first.\nautopilot; fix the parser',
  'Fix the cron first.\nautopilot — fix the parser',
  'Fix the cron first.\nautopilot - fix the parser',
  'Please use the full auto on this task',
  'Please use the fullsend on this task',
  'use autopilot to fix the login bug',
  'use "autopilot" to implement the login page',
  'please autopilot the migration',
  'auto-pilot: refactor the parser',
  '/oh-my-claudecode:autopilot fix the bug',
  '/omc:autopilot fix the bug',
  '$autopilot ship it',
  'autopilot',
  'Do not stop using autopilot until all tests pass',
  'Without hesitation use autopilot to fix the parser',
  'turn autopilot on for this repo',
  'Task: fullsend: fix the parser',
  'Task: full auto: fix the parser',
  'build me an app for tracking habits',
  'engage autopilot for this task',
  'Fix the cron first.\nautopilot fix failed tests',
  'Fix the cron first.\nautopilot review completed work',
  'Fix the cron first.\nautopilot! fix the parser',
  'Could you use autopilot to fix the parser please',
  'If possible, could you use autopilot to fix this?',
  'Use autopilot to rename Ready? to Go.',
  'Use autopilot to replace ? with ! in the template.',
  '\nautopilot fix this',
  '\n\nautopilot fix this',
  '**Can you use autopilot to fix this?**',
  'Use autopilot to update the label from "Ready?" to "Go."',
  'What is autopilot?\nautopilot: build this',
  'Intro\n$autopilot fix this?',
  'Intro\n/autopilot fix this?',
  'Can you use autopilot to fix this?',
  'Could you please use autopilot to fix the parser?',
  'Could you, please, use autopilot to fix this?',
  'Please use my autopilot to fix this',
  'turn my autopilot on',
  'Please proceed (could you use autopilot to fix this)',
  'Fix the cron first.\nautopilot re-run the tests',
  'Fix the cron first.\nautopilot double-check the result',
  'Fix the cron first.\nautopilot check status',
  'Fix the cron first.\nautopilot generate report',
  'Fix the cron first.\nautopilot review results',
  "Don't just use autopilot; also verify every change",
  'Not only use autopilot but also run all tests',
  `${'please autopilot? what is it?\n'.repeat(25)}Then do the work.\n/autopilot fix the bug`,
  `${'please autopilot? what is it?\n'.repeat(25)}Then do the work.\nautopilot fix the bug`,
  `${'How do I use autopilot?\n'.repeat(25)}autopilot fix the bug`,
  'How do I use autopilot?\nautopilot fix the bug',
  'switch autopilot on for this repo',
  'Proszę użyj autopilot, aby naprawić testy',
  'Por favor usa autopilot para arreglar las pruebas',
  'How do I use autopilot?\n/oh-my-claudecode:autopilot fix the bug',
  `${'How do I use autopilot?\n'.repeat(25)}/oh-my-claudecode:autopilot fix the bug`,
  `${'please autopilot? what is it?\n'.repeat(25)}Then do the work.\n$autopilot fix the bug`,
  // Creation requirements behind a conditional, pseudo-cleft, or commit revision are declarative requests
  'Build me a CLI: should it support local files?',
  'Build me a CLI with the prompt "Continue? 1: Yes; 2: No".',
  'When you are ready, build me a CLI for invoices.',
  'When ready build me a CLI for invoices.',
  'Where applicable, build me a CLI for invoices.',
  'Implement this request: "When ready build me a CLI for invoices."',
  '- When you are ready, build me a CLI for invoices.',
  '1. What I need is for you to build me a CLI for invoices.',
  'What I need is for you to build me a CLI for invoices.',
  'Based on commit abc1234 build me a CLI for invoices.',
  'Implement this request: "build me a dashboard with heading What changed?"',
  // Parenthesized clause tests: keyword outside parens
  'autopilot fix the parser (why it fails)',
  'Use autopilot to implement error handling (what to do on timeout)',
  // Parenthesized clause tests: keyword inside but not a question
  'Please do the following (use autopilot to replace ? with ! in the template)',
  // Imperative do use inside parens
  'Please proceed (do use autopilot to fix the parser)',
  // Polite request inside parens
  'Please proceed (could you use autopilot to fix this)',
  // Status line with non-question parentheses (unit is not a question)
  'autopilot run failed (unit) tests',
];

const NON_COMMANDS = [
  // An indented force: (on a later line) is a config key, not a command
  'options:\n  force: autopilot',
  'What if you build me a CLI that reads invoices from CSV, validates customers and line items, applies tax and discounts, reconciles partial payments, retries transient errors, writes an audit log and reconciliation report, includes tests for duplicates, malformed rows, rounding, and output formatting, and also provides sample config, status/help commands, and separate staging/production endpoints?',
  'Where should I build me a CLI?',
  'Do I want a dashboard?',
  'Fix the cron first.\nautopilot: waiting for a task',
  'Fix the cron first.\nautopilot: complete',
  'Fix the cron first.\nautopilot test suite is red',
  'Fix the cron first.\nautopilot review is done',
  'Fix the cron first.\nautopilot, which is nice',
  'The full auto mode is neat',
  'The autopilot run failed on step 3',
  'I bought a full auto test rig',
  'Camera mode full auto: lowest noise',
  'never use autopilot for this',
  'Do not stop. Do not use autopilot here',
  'Add tests (autopilot at cap; 12 of 20 done)',
  "don't use autopilot for this",
  'Docs: use autopilot for long tasks',
  '"autopilot" implement the login page',
  'How do I use autopilot?',
  'abc1234 autopilot test the thing',
  'The article compares ralph and autopilot workflows, and explains how they differ.',
  'Docs say "use autopilot" as an example.',
  'Do not use "autopilot" for this task',
  'Never run **autopilot** on production',
  'CI reports autopilot build succeeded',
  'autopilot run failed on step 3',
  "You shouldn't use autopilot for this task",
  "I can't use autopilot",
  'Do you use autopilot?',
  'Should we use autopilot for this?',
  'Full auto: lowest noise on this camera',
  "I don't want to use autopilot for this",
  'Please do not attempt to use autopilot',
  'Fix the cron first.\nautopilot lost its state during step 3',
  'Fix the cron first.\nautopilot hit the token limit',
  'Fix the cron first.\nautopilot left the repo dirty',
  'Full auto produces the lowest noise on this camera',
  'autopilot: currently idle',
  'Did autopilot run the tests?',
  'Out of curiosity, should I use autopilot for this',
  'Docs:\r\nautopilot fix the parser',
  '1) Must I use autopilot',
  '- [ ] Must I use autopilot',
  '## Documentation\nautopilot fix the parser',
  'Must I use autopilot for this',
  '**autopilot fix this?**',
  '(autopilot fix this?)',
  'Docs:\nautopilot fix the parser',
  'Docs:\n\nautopilot fix the parser',
  '- **Docs:**\nautopilot fix the parser',
  'Question: Must I use autopilot',
  '**Docs:**\nautopilot fix the parser',
  'This feature means you can autopilot this workflow',
  '**Must I use autopilot**',
  '- Must I use autopilot',
  'Documentation:\nautopilot fix the parser',
  'One question (should I use autopilot for this)',
  'Should I use autopilot for this?',
  'Please proceed (could you not use autopilot to fix this)',
  'Do not use autopilot (could you check the logs)',
  'Docs:\n---\nautopilot fix parser',
  'autopilot: stuck during step 3',
  'autopilot: hung on step 3',
  'Camera specs:\nfull auto multi-shot mode',
  'Fix the cron first.\nautopilot co-pilot integration',
  'Can autopilot fix this bug?',
  'Does autopilot fix the parser',
  `${'autopilot explain how it works?\n'.repeat(21)}`,
  'Do not use autopilot — the résumé forbids it',
  'Never run autopilot for René',
  'Yesterday autopilot test passed',
  'Fix the cron first.\nautopilot: currently idle',
  'Fix the cron first.\nautopilot: ready for a task',
  'Fix the cron first.\nautopilot: no task assigned',
  'Please proceed (could you not use autopilot to fix this)',
  'Do not use autopilot (could you check the logs)',
  'The autopilot run failed (could you check the logs)',
  // Parenthesized clause tests: keyword inside a true question
  'One question (should I use autopilot for this)',
  // Smart quotes in dialogue should not activate
  '"Should I use autopilot to fix this" she asked; fix this later',
  '“Should I use autopilot to fix this” she asked; fix this later',
  '‘Should I use autopilot to fix this’ she asked; fix this later',
  // Regression: "do" + noun + "use autopilot" should be a question, not an imperative
  'Do test runs use autopilot',
  'Do build jobs use autopilot',
];

describe('autopilot command policy parity across the three detector copies', () => {
  it.each(COMMANDS)('all copies activate autopilot for %j', (prompt) => {
    expect(exportedDetectorActivatesAutopilot(prompt)).toBe(true);
    expect(hookActivatesAutopilot(SCRIPT_PATH, prompt)).toBe(true);
    expect(hookActivatesAutopilot(TEMPLATE_PATH, prompt)).toBe(true);
  }, 60000);

  it.each(NON_COMMANDS)('no copy activates autopilot for %j', (prompt) => {
    expect(exportedDetectorActivatesAutopilot(prompt)).toBe(false);
    expect(hookActivatesAutopilot(SCRIPT_PATH, prompt)).toBe(false);
    expect(hookActivatesAutopilot(TEMPLATE_PATH, prompt)).toBe(false);
  }, 60000);

  it('reports the earliest match when a creation phrase and an alias are both commands', () => {
    const prompt = 'build me an app, then use autopilot to finish it';
    const match = detectKeywordsWithType(prompt).find((m) => m.type === 'autopilot');
    expect(match?.position).toBe(0);
    expect(match?.keyword.toLowerCase()).toBe('build me an app');
  });
});
