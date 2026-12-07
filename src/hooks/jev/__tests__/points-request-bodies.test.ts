/**
 * Golden request bodies of every judgment-point sending path.
 *
 * Each point-and-path pair is captured through the unchanged sending code with
 * a fixed input: the TypeScript paths through the resolver's injected
 * transport, the script paths through the real `scripts/jev-resolve.mjs`
 * child process against a loopback HTTP server (hook scripts hand their
 * request to that sender), and the compaction hooks module through its `$`
 * transport. The captured bodies are the "before" record for the changes that
 * move the question definitions onto the registry; the model-routing entries
 * cover every env-combination the paths can send.
 *
 * Regenerate the fixture after an intended wire change:
 *   OMC_REQUEST_BODY_FIXTURES_WRITE=1 npx vitest run src/hooks/jev/__tests__/points-request-bodies.test.ts
 */

import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';

import { recordJudgment } from '../points.js';
import { resetJevResolverState } from '../resolver.js';

import { JEV_POINTS } from '../../../../scripts/lib/jev-points.mjs';
const REPO_ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');
const FIXTURE_PATH = join(REPO_ROOT, 'src', 'hooks', 'jev', '__tests__', 'fixtures', 'request-bodies.json');
const WRITE_FIXTURES = process.env.OMC_REQUEST_BODY_FIXTURES_WRITE === '1';

interface PairBody {
  state: unknown;
  questions: Record<string, { type?: string; criteria?: unknown }>;
  model: string;
}

type QuestionSet = Record<string, { type?: string; criteria?: unknown }>;

// --- source extractor: named const/function declarations of a script, evaluated ---

function declarationSource(source: string, path: string, name: string): string {
  const pattern = new RegExp(`(?:const|let|var|function)\\s+${name}\\s*[=(]`);
  const match = pattern.exec(source);
  if (!match) throw new Error(`declaration of ${name} not found in ${path}`);
  const start = match.index;
  if (/function\s/.test(match[0])) {
    const openParen = source.indexOf('(', start);
    const closeParen = balancedEnd(source, openParen, '(', ')');
    const openBrace = source.indexOf('{', closeParen + 1);
    const closeBrace = balancedEnd(source, openBrace, '{', '}');
    return source.slice(start, closeBrace + 1);
  }
  const equals = source.indexOf('=', start + match[0].length - 1);
  let cursor = equals + 1;
  while (/\s/.test(source[cursor])) cursor += 1;
  const first = source[cursor];
  const end =
    first === '{' || first === '['
      ? balancedEnd(source, cursor, first, first === '{' ? '}' : ']')
      : statementEnd(source, cursor);
  return source.slice(start, end + 1);
}

function statementEnd(source: string, start: number): number {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(source, i, ch);
    } else if (ch === '`') {
      i = skipTemplate(source, i);
    } else if (ch === '/' && source[i + 1] === '/') {
      const newline = source.indexOf('\n', i);
      if (newline === -1) break;
      i = newline;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
    } else if (ch === '(' || ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === ')' || ch === '}' || ch === ']') {
      depth -= 1;
    } else if (ch === ';' && depth === 0) {
      return i;
    }
  }
  throw new Error('unterminated statement in source');
}

function balancedEnd(source: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === "'" || ch === '"') {
      i = skipQuoted(source, i, ch);
    } else if (ch === '`') {
      i = skipTemplate(source, i);
    } else if (ch === '/' && source[i + 1] === '/') {
      const newline = source.indexOf('\n', i);
      if (newline === -1) break;
      i = newline;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
    } else if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error(`unbalanced ${open}...${close} in source`);
}

function skipQuoted(source: string, start: number, quote: string): number {
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') {
      i += 1;
    } else if (source[i] === quote) {
      return i;
    }
  }
  throw new Error('unterminated string in source');
}

function skipTemplate(source: string, start: number): number {
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') {
      i += 1;
    } else if (source[i] === '`') {
      return i;
    } else if (source[i] === '$' && source[i + 1] === '{') {
      i = balancedEnd(source, i + 1, '{', '}');
    }
  }
  throw new Error('unterminated template literal in source');
}

function extractDeclarations(relativePath: string, names: string[]): Record<string, unknown> {
  const source = readFileSync(join(REPO_ROOT, relativePath), 'utf8');
  const snippets = names.map((name) => declarationSource(source, relativePath, name));
  // The hook scripts bind their constants to the judgment-point registry, so
  // the extracted declarations evaluate with the registry in scope.
  const evaluationScope = { JEV_POINTS };
  return runInNewContext(`${snippets.join('\n')}\n({ ${names.join(', ')} })`, evaluationScope) as Record<string, unknown>;
}

// --- script-side question sources (the literals the hook scripts pass on) ---

const keywordDetector = extractDeclarations('scripts/keyword-detector.mjs', [
  'INTENT_QUESTIONS',
  'SKILL_TRIGGER_QUESTIONS',
  'TASK_SIZE_QUESTIONS',
]);
const persistentMode = extractDeclarations('scripts/persistent-mode.mjs', ['LOOP_CONTINUATION_NOUL_QUESTIONS', 'LEARNER_EXTRACTION_QUESTIONS']);
const preToolEnforcer = extractDeclarations('scripts/pre-tool-enforcer.mjs', [
  'SLOP_WARNING_QUESTIONS',
  'MODEL_ROUTING_QUESTIONS_BASE',
  'MODEL_ROUTING_HINT_EFFORT',
  'MODEL_ROUTING_HINT_HAIKU',
  'MODEL_ROUTING_DATA_NOTE',
  'isModelRoutingHintsEnabled',
  'isModelRoutingDataNoteEnabled',
  'isModelRoutingFableOptinEnabled',
  'getModelRoutingQuestions',
]);
const postToolVerifier = extractDeclarations('scripts/post-tool-verifier.mjs', ['CONTEXT_PRUNING_QUESTIONS']);
const codeSimplifier = extractDeclarations('scripts/code-simplifier.mjs', ['SIMPLIFIER_TRIGGER_QUESTIONS']);
const jevDelegation = extractDeclarations('scripts/lib/jev-delegation.mjs', ['DELEGATION_QUESTIONS', 'delegationState']);
const jevRouting = extractDeclarations('scripts/lib/jev-routing.mjs', [
  'MODEL_ROUTING_QUESTIONS_BASE',
  'MODEL_ROUTING_HINT_EFFORT',
  'MODEL_ROUTING_HINT_HAIKU',
  'MODEL_ROUTING_DATA_NOTE',
  'isModelRoutingHintsEnabled',
  'isModelRoutingDataNoteEnabled',
  'getModelRoutingQuestions',
]);

const hookGetModelRoutingQuestions = preToolEnforcer.getModelRoutingQuestions as (env: Record<string, string>) => QuestionSet;
const libGetModelRoutingQuestions = jevRouting.getModelRoutingQuestions as (env: Record<string, string>) => QuestionSet;
const delegationStateOf = jevDelegation.delegationState as (args: Record<string, unknown>) => Record<string, unknown>;

// --- fixed inputs of the pairs (the states each path builds, small and secret-free) ---

const PROMPT = 'Fix the flaky login test and report why it failed.';
const loopStateScript = {
  mode_name: 'ralph',
  session_id: 'sess-golden',
  iteration: 3,
  phase: null,
  should_block: true,
  continuation_excerpt: '[RALPH LOOP - EXTENDED] Max iterations reached; extending and continuing.',
  last_assistant_message: 'Step 3: the suite is still red on one test.',
};
const loopStateTs = {
  mode_name: 'ralph',
  session_id: 'sess-golden',
  iteration: 3,
  phase: 'build',
  should_block: true,
  continuation_excerpt: 'Iteration 3 is running the test suite.',
  tool_error_tool: null,
};
const states: Record<string, unknown> = {
  'ts/intent': { prompt: PROMPT, mode_name: 'intent' },
  'ts/loop-continuation#noul': loopStateTs,
  'ts/loop-continuation#score': loopStateTs,
  'ts/skill-trigger': { prompt: PROMPT, source: 'user-prompt-submit' },
  'ts/model-routing': { tool_name: 'Task', subagent_type: 'executor', task: PROMPT },
  'ts/context-pruning': {
    action: 'keep',
    totalTokens: 42000,
    candidateCount: 1,
    candidates: [{ tool: 'bash', tokens: 900, excerpt: 'git status --porcelain' }],
  },
  'ts/ralph-verdict': { verdict: false, prd_criteria: 'All golden tests pass in CI.', claim: 'Done; the suite is green.', critic_mode: null },
  'ts/task-size': { prompt: PROMPT, source: 'user-prompt-submit' },
  'ts/learner-extraction': {
    assistant_message: 'Learned: the flaky test fails when the clock is mocked; pin the timer before assertions.',
    user_message: null,
    source: 'learner-detection',
  },
  'ts/slop-warning': {
    tool_name: 'Write',
    tool_input: { file_path: 'src/a.ts', content: 'return null; // fallback for now' },
    source: 'pre-tool-enforcer',
  },
  'ts/simplifier-trigger': { cwd: '/home/u/proj', files: ['src/a.ts', 'src/b.ts'], source: 'code-simplifier-stop' },
  'script/intent': { prompt: PROMPT, mode_name: 'intent' },
  'script/skill-trigger': { prompt: PROMPT, source: 'user-prompt-submit' },
  'script/task-size': { prompt: PROMPT, source: 'user-prompt-submit' },
  'script/loop-continuation': loopStateScript,
  'script/learner-extraction': {
    assistant_message: 'Learned: the flaky test fails when the clock is mocked; pin the timer before assertions.',
    user_message: null,
  },
  'script/context-pruning': {
    action: 'keep',
    context_percent: 21,
    candidateCount: 1,
    candidates: [{ tool: 'bash', tokens: 900, excerpt: 'git status --porcelain' }],
  },
  'script/slop-warning': { toolName: 'Write', toolInput: { file_path: 'src/a.ts', content: 'return null; // fallback for now' } },
  'script/simplifier-trigger': { cwd: '/home/u/proj', files: ['src/a.ts', 'src/b.ts'], source: 'code-simplifier-stop' },
  'script/delegation': delegationStateOf({
    toolName: 'Task',
    toolInput: { prompt: PROMPT, subagent_type: 'explore', description: '' },
    facts: { role: 'coordinator' },
    running: 0,
  }),
};

// --- fixture handling ---

const fixture: { schema: number; pairs: Record<string, PairBody> } = WRITE_FIXTURES
  ? { schema: 1, pairs: {} }
  : (JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as { schema: number; pairs: Record<string, PairBody> });

function keep(id: string, body: PairBody): void {
  if (WRITE_FIXTURES) {
    fixture.pairs[id] = body;
    return;
  }
  const recorded = fixture.pairs[id];
  expect(recorded, `no fixture entry for ${id}`).toBeDefined();
  expect(body, id).toEqual(recorded);
}

// --- capture: TypeScript paths through the resolver's injected transport ---

async function captureTs(id: string, point: string, options: { questionSet?: number } = {}): Promise<void> {
  vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
  vi.stubEnv('OMC_JEV', `${point}:shadow`);
  vi.stubEnv('OMC_JEV_LOG_DIR', logDir);
  resetJevResolverState();
  let body: PairBody | undefined;
  const fetchFn = (async (_url: unknown, init?: { body?: string }) => {
    body = JSON.parse(String(init?.body)) as PairBody;
    return {
      ok: true,
      status: 200,
      headers: { get: () => undefined },
      json: async () => ({ answers: answersFor(body!.questions) }),
    } as unknown as Response;
  }) as typeof fetch;
  await recordJudgment(point, { state: states[id], twin: () => 'twin', questionSet: options.questionSet, fetchFn });
  for (let waited = 0; body === undefined && waited < 5000; waited += 25) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!body) throw new Error(`no request captured for ${id}`);
  keep(id, body);
}

// --- capture: script paths through the real jev-resolve.mjs child process ---

let server: Server;
let serverUrl = '';
let tmpDir = '';
let logDir = '';
let requestSeq = 0;
let pendingCapture: ((body: PairBody) => void) | undefined;

function answersFor(questions: QuestionSet): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  for (const [name, question] of Object.entries(questions)) {
    answers[name] =
      question.type === 'score'
        ? { type: 'score', score: 1, confidence: 0.9 }
        : question.type === 'choice'
          ? { type: 'choice', choice: Object.keys(question.criteria ?? {})[0], confidence: 0.9 }
          : { type: 'noul', noul: 0.9, confidence: 0.9 };
  }
  return answers;
}

function childEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: tmpDir,
    TYPESAFE_API_KEY: 'test-key',
    OMC_JEV_ENDPOINT: serverUrl,
    OMC_JEV_LOG_DIR: logDir,
  };
}

async function captureScript(id: string, point: string, state: unknown, questions: QuestionSet): Promise<void> {
  const requestFile = join(tmpDir, `request-${requestSeq++}.json`);
  writeFileSync(requestFile, JSON.stringify({ point, state, questions, heuristic: null, permissionMode: undefined, spawnMode: 'shadow' }));
  const body = await new Promise<PairBody>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCapture = undefined;
      reject(new Error(`no request captured for ${id}`));
    }, 15000);
    pendingCapture = (captured) => {
      clearTimeout(timer);
      pendingCapture = undefined;
      resolve(captured);
    };
    const child = spawn(process.execPath, [join(REPO_ROOT, 'scripts', 'jev-resolve.mjs'), '--request-file', requestFile], {
      env: childEnv(),
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.on('exit', (code) => {
      if (pendingCapture === (undefined as never)) return;
      if (code !== 0) {
        clearTimeout(timer);
        pendingCapture = undefined;
        reject(new Error(`jev-resolve exited with ${code} for ${id}`));
      }
    });
  });
  keep(id, body);
}

// --- capture: the compaction hooks module through its $ transport ---

type Message = Record<string, unknown>;

function conversation(n: number): Message[] {
  const rows: Message[] = [{ role: 'user', text: 'Task: review the notes and count the lines.', toolUses: [] }];
  for (let i = 1; i <= n; i++) {
    rows.push({ role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool: 'Bash', input: { command: `cat notes-${i}.txt` } }] });
    rows.push({
      role: 'user',
      text: '',
      toolUses: [],
      toolResults: [{ tool_use_id: `t${i}`, text: `RESULT-${i} NEEDED ${'x'.repeat(2000)}`, isError: false }],
    });
  }
  rows.push({ role: 'user', text: 'Good, now sum up the NEEDED results.', toolUses: [] });
  rows.push({ role: 'assistant', text: 'Summary: done.', toolUses: [] });
  return rows.map((row, k) => ({ ...row, handle: `h${k}` }));
}

const COMPACTION_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u' };

function compactionResponse(body: { questions: QuestionSet }): { ok: boolean; status: number; headers: Record<string, never>; text: string } {
  const answers: Record<string, unknown> = {};
  for (const [name, question] of Object.entries(body.questions)) {
    if (question.type === 'noul') answers[name] = { type: 'noul', noul: 0.95 };
    else answers[name] = { type: 'score', score: 3, confidence: 0.9 };
  }
  return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers }) };
}

async function runCompaction(env: Record<string, string>, messages: Message[]): Promise<PairBody[]> {
  const compaction: { register: (on: (event: string, hook: unknown) => void) => void } = await import('../../../../hooks/jev-compaction.mjs' as string);
/** The API form of the conversation; the module reads pasted tags from it. */
function apiFormOf(messages: Message[]): Message[] {
  return messages.map((m) =>
    m.role === 'assistant'
      ? {
          role: 'assistant',
          content: [
            ...(m.text ? [{ type: 'text', text: m.text }] : []),
            ...((m.toolUses as Array<{ tool_use_id: string; tool: string; input: unknown }>) ?? []).map((u) => ({
              type: 'tool_use',
              id: u.tool_use_id,
              name: u.tool,
              input: u.input,
            })),
          ],
        }
      : {
          role: 'user',
          content: (m.toolResults as Array<{ tool_use_id: string; text: string }> | undefined)?.length
            ? (m.toolResults as Array<{ tool_use_id: string; text: string }>).map((r) => ({
                type: 'tool_result',
                tool_use_id: r.tool_use_id,
                content: r.text,
              }))
            : [{ type: 'text', text: m.text }],
        },
  );
}

  const handlers: Record<string, ($: unknown, event: unknown, next: unknown) => Promise<unknown>> = {};
  compaction.register((event, hook) => {
    handlers[event] = hook as ($: unknown, event: unknown, next: unknown) => Promise<unknown>;
  });
  const files = new Map<string, string>();
  const calls: PairBody[] = [];
  const $ = {
    env: { get: async (name: string) => env[name] },
    settings: { read: async () => undefined },
    fs: {
      read: async (p: string) => {
        if (!files.has(p)) throw new Error('ENOENT');
        return files.get(p);
      },
      exists: async (p: string) => files.has(p),
      stat: async (p: string) => {
        if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return { kind: 'file', size: files.get(p)!.length, mtimeMs: 0, isLink: false };
      },
      write: async (p: string, text: string) => {
        files.set(p, text);
      },
      list: async () => [] as string[],
    },
    http: {
      fetch: async (_url: string, init: { body?: string }) => {
        const body = JSON.parse(String(init.body)) as PairBody;
        calls.push(body);
        return compactionResponse(body);
      },
    },
    clock: {
      after: (ms: number, fn: () => void) => {
        const t = setTimeout(fn, ms);
        return { cancel: () => clearTimeout(t) };
      },
      sleep: async () => {
        throw new Error('the module must not use $.clock.sleep');
      },
    },
    session: {
      id: async () => 'sess-golden',
      usage: async () => ({ context: { tokens: 1000, window: 200000 } }),
      messages: async (opts?: { as?: string }) => (opts?.as === 'api' ? apiFormOf(messages) : messages),
      compact: async () => ({}),
    },
    ui: { log: () => {}, toast: () => {} },
  };
  const next = async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] });
  await handlers['session.compact']($, { trigger: 'auto', messages }, next);
  return calls;
}

// --- the pairs ---

const HINTS = { OMC_JEV_MODEL_ROUTING_HINTS: '1' };
const DATA_NOTE = { OMC_JEV_MODEL_ROUTING_DATA_NOTE: '1' };
const FABLE = { OMC_JEV_MODEL_ROUTING_FABLE: '1' };
const routingState = { tool_name: 'Task', subagent_type: 'executor', task: PROMPT };
const sessionState = { tool_name: 'SessionLauncher', subagent_type: 'session-worker', task: PROMPT, description: 'nightly maintenance' };

describe('golden request bodies: TypeScript paths', () => {
  beforeEach(() => {
    resetJevResolverState();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('captures every TypeScript sending path', async () => {
    await captureTs('ts/intent', 'intent');
    await captureTs('ts/skill-trigger', 'skill-trigger');
    await captureTs('ts/task-size', 'task-size');
    await captureTs('ts/model-routing', 'model-routing');
    await captureTs('ts/context-pruning', 'context-pruning');
    await captureTs('ts/ralph-verdict', 'ralph-verdict');
    await captureTs('ts/learner-extraction', 'learner-extraction');
    await captureTs('ts/slop-warning', 'slop-warning');
    await captureTs('ts/simplifier-trigger', 'simplifier-trigger');
    await captureTs('ts/loop-continuation#noul', 'loop-continuation', { questionSet: 0 });
    await captureTs('ts/loop-continuation#score', 'loop-continuation', { questionSet: 1 });
  });
});

describe('golden request bodies: script paths (static questions)', () => {
  it('captures every script path with static question literals', async () => {
    await captureScript('script/intent', 'intent', states['script/intent'], keywordDetector.INTENT_QUESTIONS as QuestionSet);
    await captureScript('script/skill-trigger', 'skill-trigger', states['script/skill-trigger'], keywordDetector.SKILL_TRIGGER_QUESTIONS as QuestionSet);
    await captureScript('script/task-size', 'task-size', states['script/task-size'], keywordDetector.TASK_SIZE_QUESTIONS as QuestionSet);
    await captureScript(
      'script/loop-continuation',
      'loop-continuation',
      states['script/loop-continuation'],
      persistentMode.LOOP_CONTINUATION_NOUL_QUESTIONS as QuestionSet,
    );
    await captureScript(
      'script/learner-extraction',
      'learner-extraction',
      states['script/learner-extraction'],
      persistentMode.LEARNER_EXTRACTION_QUESTIONS as QuestionSet,
    );
    await captureScript(
      'script/context-pruning',
      'context-pruning',
      states['script/context-pruning'],
      postToolVerifier.CONTEXT_PRUNING_QUESTIONS as QuestionSet,
    );
    await captureScript('script/slop-warning', 'slop-warning', states['script/slop-warning'], preToolEnforcer.SLOP_WARNING_QUESTIONS as QuestionSet);
    await captureScript(
      'script/simplifier-trigger',
      'simplifier-trigger',
      states['script/simplifier-trigger'],
      codeSimplifier.SIMPLIFIER_TRIGGER_QUESTIONS as QuestionSet,
    );
    await captureScript('script/delegation', 'delegation', states['script/delegation'], jevDelegation.DELEGATION_QUESTIONS as QuestionSet);
  });
});

describe('golden request bodies: script model-routing and session-routing combinations', () => {
  it('captures the eight full-set combinations of the Agent hook', async () => {
    const combos = [
      ['hints=0,data-note=0,fable=0', {}],
      ['hints=1,data-note=0,fable=0', HINTS],
      ['hints=0,data-note=1,fable=0', DATA_NOTE],
      ['hints=0,data-note=0,fable=1', FABLE],
      ['hints=1,data-note=1,fable=0', { ...HINTS, ...DATA_NOTE }],
      ['hints=1,data-note=0,fable=1', { ...HINTS, ...FABLE }],
      ['hints=0,data-note=1,fable=1', { ...DATA_NOTE, ...FABLE }],
      ['hints=1,data-note=1,fable=1', { ...HINTS, ...DATA_NOTE, ...FABLE }],
    ] as const;
    for (const [label, env] of combos) {
      await captureScript(
        `script/model-routing#full#${label}`,
        'model-routing',
        routingState,
        hookGetModelRoutingQuestions(env) as QuestionSet,
      );
    }
  });

  it('captures the effort-only combinations of the Agent hook (a use <model> marker pins the model)', async () => {
    const combos = [['hints=0,data-note=0', {}], ['hints=1,data-note=0', HINTS], ['hints=0,data-note=1', DATA_NOTE], ['hints=1,data-note=1', { ...HINTS, ...DATA_NOTE }]] as const;
    for (const [label, env] of combos) {
      const questions = hookGetModelRoutingQuestions(env);
      await captureScript(`script/model-routing#effort-only#${label}`, 'model-routing', routingState, { effort: questions.effort });
    }
  });

  it('captures the model-tier-only combinations of the Agent hook (a use <effort> marker pins the effort)', async () => {
    const combos = [['hints=0,fable=0', {}], ['hints=1,fable=0', HINTS], ['hints=0,fable=1', FABLE], ['hints=1,fable=1', { ...HINTS, ...FABLE }]] as const;
    for (const [label, env] of combos) {
      const questions = hookGetModelRoutingQuestions(env);
      await captureScript(`script/model-routing#model-tier-only#${label}`, 'model-routing', routingState, { 'model-tier': questions['model-tier'] });
    }
  });

  it('captures the four full-set combinations of the session launcher', async () => {
    const combos = [['hints=0,data-note=0', {}], ['hints=1,data-note=0', HINTS], ['hints=0,data-note=1', DATA_NOTE], ['hints=1,data-note=1', { ...HINTS, ...DATA_NOTE }]] as const;
    for (const [label, env] of combos) {
      await captureScript(
        `script/session-routing#full#${label}`,
        'session-routing',
        sessionState,
        libGetModelRoutingQuestions(env) as QuestionSet,
      );
    }
  });

  it('captures the effort-only combinations of the session launcher (a use <model> marker pins the model)', async () => {
    const combos = [['hints=0,data-note=0', {}], ['hints=1,data-note=0', HINTS], ['hints=0,data-note=1', DATA_NOTE], ['hints=1,data-note=1', { ...HINTS, ...DATA_NOTE }]] as const;
    for (const [label, env] of combos) {
      const questions = libGetModelRoutingQuestions(env);
      await captureScript(`script/session-routing#effort-only#${label}`, 'session-routing', sessionState, { effort: questions.effort });
    }
  });
});

describe('golden request bodies: the compaction hooks module', () => {
  it('captures the main score question in the unnamed shape', async () => {
    const calls = await runCompaction(COMPACTION_ENV, conversation(30));
    expect(calls.length).toBeGreaterThan(0);
    keep('compaction/main', calls[0]);
  });

  it('captures the main score question in the named shape', async () => {
    const calls = await runCompaction({ ...COMPACTION_ENV, OMC_JEV_COMPACT_QUESTION_NAME: '1' }, conversation(30));
    expect(calls.length).toBeGreaterThan(0);
    keep('compaction/main-named', calls[0]);
  });

  it('captures the pasted-text question', async () => {
    const filler = 'alpha '.repeat(160);
    const messages = [
      { role: 'user', text: 'Task: review the notes.', toolUses: [], handle: 'h0' },
      { role: 'user', text: `Please check the report below and tell me what you think of it. <pasted_content id="1">${filler}</pasted_content>`, toolUses: [], handle: 'p0' },
      ...conversation(30).slice(1),
    ];
    const calls = await runCompaction(
      { ...COMPACTION_ENV, OMC_JEV_COMPACT_PASTES: 'active', OMC_JEV_COMPACT_PASTE_MIN_CHARS: '400', OMC_JEV_COMPACT_PASTE_YES: '0.7' },
      messages,
    );
    const pasted = calls.find((call) => call.questions.pasted);
    expect(pasted, 'no pasted-text request captured').toBeDefined();
    keep('compaction/pasted', pasted!);
  });
});

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'omc-jev-golden-'));
  logDir = join(tmpDir, 'logs');
  const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as PairBody;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answers: answersFor(body.questions) }));
      const settle = pendingCapture;
      pendingCapture = undefined;
      settle?.(body);
    });
  };
  server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  serverUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/v1/systemone`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close(() => resolve());
    setTimeout(() => reject(new Error('the loopback server did not close')), 5000);
  });
  if (WRITE_FIXTURES) {
    mkdirSync(join(REPO_ROOT, 'src', 'hooks', 'jev', '__tests__', 'fixtures'), { recursive: true });
    writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  } else {
    expect(Object.keys(fixture.pairs)).toHaveLength(47);
  }
  rmSync(tmpDir, { recursive: true, force: true });
});
