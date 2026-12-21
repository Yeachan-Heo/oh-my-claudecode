/**
 * Parity of the judgment-point registry (scripts/lib/jev-points.mjs) with the
 * definitions that exist in the code today.
 *
 * Three groups:
 * - TypeScript runtime values (src/hooks/jev): compared as imported values.
 * - Script constants (scripts/*.mjs, scripts/lib/*.mjs): read out of the file
 *   source. The scripts bind them to the registry, so the extraction evaluates
 *   with the registry in scope; these assertions lock each script's binding to
 *   the registry set the script sends.
 * - The compaction hooks module (hooks/jev-compaction.mjs): read out of the
 *   file source the same way; its assertions check that the module builds its
 *   questions from the registry, and stay while the module has those functions.
 *
 * The docs status block is checked against the registry with the same command
 * the repository gate uses (`npm run jev-points:check`).
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import { NOUL_YES_THRESHOLD as TS_NOUL_YES_THRESHOLD } from '../client.js';
import {
  NAMED_ONLY_POINTS as TS_NAMED_ONLY_POINTS,
  POINT_DEFAULT_EXCERPT_CHARS as TS_POINT_EXCERPT_CHARS,
} from '../config.js';
import { getAllKeywords, KEYWORD_PRIORITY } from '../../keyword-detector/index.js';
import { JUDGMENT_POINTS } from '../points.js';
import {
  BREAKER_MAX_SECONDS,
  BREAKER_SECONDS,
  DEFAULT_EXCERPT_CHARS,
  JEV_POINTS,
  JEV_POINT_NAMES,
  NAMED_ONLY_POINTS,
  NAMED_ONLY_POINTS as REGISTRY_NAMED_ONLY_POINTS,
  NOUL_YES_THRESHOLD,
  POINT_DEFAULT_EXCERPT_CHARS,
  POINT_DEFAULT_EXCERPT_CHARS as REGISTRY_POINT_DEFAULT_EXCERPT_CHARS,
  POINT_PRIORITY,
  PRIORITY_SHARE,
} from '../../../../scripts/lib/jev-points.mjs';
import {
  BREAKER_MAX_SECONDS as BREAKER_LIBRARY_MAX_SECONDS,
  BREAKER_SECONDS as BREAKER_LIBRARY_SECONDS,
  POINT_PRIORITY as BREAKER_LIBRARY_POINT_PRIORITY,
  PRIORITY_SHARE as BREAKER_LIBRARY_PRIORITY_SHARE,
} from '../../../../scripts/lib/jev-breaker.mjs';
import type { JevCompactionHookVariant, JevPointVariant, JevQuestions } from '../../../../scripts/lib/jev-points.mjs';
import type { JudgmentPointName } from '../types.js';

const REPO_ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');

/**
 * Read named `const`/`function` declarations out of a script's source and
 * evaluate them. Returns the declarations by name; list the names in
 * dependency order (a declaration may reference the earlier ones). The
 * judgment-point registry is in scope, under the names the scripts import it
 * by (JEV_POINTS, REGISTRY_NAMED_ONLY_POINTS, REGISTRY_POINT_DEFAULT_EXCERPT_CHARS).
 */
export function extractDeclarations(relativePath: string, names: string[]): Record<string, unknown> {
  const source = readFileSync(join(REPO_ROOT, relativePath), 'utf8');
  const snippets = names.map((name) => declarationSource(source, relativePath, name));
  const evaluationScope = { JEV_POINTS, REGISTRY_NAMED_ONLY_POINTS, REGISTRY_POINT_DEFAULT_EXCERPT_CHARS };
  return runInNewContext(`${snippets.join('\n')}\n({ ${names.join(', ')} })`, evaluationScope) as Record<string, unknown>;
}

/** The source of one `const NAME = ...` or `function NAME(...) {...}` declaration. */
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

/** Index of the last character of the statement that starts at `start` (the top-level `;`). */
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

/** Index of the bracket closing the one open at `start` (strings, templates and comments skipped). */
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

// --- registry access helpers ---

const tsVariant = (point: string): JevPointVariant => JEV_POINTS[point].variants.ts as JevPointVariant;
const scriptVariant = (point: string): JevPointVariant => JEV_POINTS[point].variants.script as JevPointVariant;
const compactionHook = (): JevCompactionHookVariant => JEV_POINTS.compaction.variants.hook as JevCompactionHookVariant;

function tsQuestionSets(point: JudgmentPointName): unknown[] {
  return JUDGMENT_POINTS[point].questions.map((set) => (typeof set === 'function' ? set() : set));
}

const STATUSES = ['experimental', 'opt-in-evidenced', 'retired'];

// Triggers that TypeScript detects and acts on but that neither path asks Jev about:
// the script path has no detector and no action for them (codex stays in the list as it was before).
const SKILL_TRIGGER_NOT_ASKED = ['gemini', 'cursor', 'antigravity'];

describe('registry shape', () => {
  it('declares the 13 judgment points with a status of the three allowed values', () => {
    expect(JEV_POINT_NAMES).toHaveLength(13);
    for (const name of JEV_POINT_NAMES) {
      expect(STATUSES, name).toContain(JEV_POINTS[name].status);
      expect(JEV_POINTS[name].calibrationModel.length, name).toBeGreaterThan(0);
      expect(JEV_POINTS[name].event.length, name).toBeGreaterThan(0);
      expect(JEV_POINTS[name].hook.length, name).toBeGreaterThan(0);
      expect(JEV_POINTS[name].summary.length, name).toBeGreaterThan(0);
    }
  });

  it('contains no import in the registry module', () => {
    const source = readFileSync(join(REPO_ROOT, 'scripts', 'lib', 'jev-points.mjs'), 'utf8');
    expect(source.match(/^\s*import\b/m) ?? []).toEqual([]);
    expect(source.match(/\bimport\s*\(/m) ?? []).toEqual([]);
    expect(source.includes('require(')).toBe(false);
  });

  it('matches the named-only points of the TS config and the resolve script', () => {
    const jevResolve = extractDeclarations('scripts/jev-resolve.mjs', ['NAMED_ONLY_POINTS']);
    expect([...NAMED_ONLY_POINTS].sort()).toEqual([...TS_NAMED_ONLY_POINTS].sort());
    expect([...NAMED_ONLY_POINTS].sort()).toEqual([...(jevResolve.NAMED_ONLY_POINTS as Set<string>)].sort());
  });
});

describe('TypeScript runtime parity', () => {
  it('matches the declared question sets of every point with a TypeScript side', () => {
    const points: JudgmentPointName[] = [
      'intent',
      'loop-continuation',
      'skill-trigger',
      'model-routing',
      'context-pruning',
      'ralph-verdict',
      'task-size',
      'learner-extraction',
      'slop-warning',
      'simplifier-trigger',
      'compaction',
    ];
    expect(points).toHaveLength(11);
    let compared = 0;
    for (const point of points) {
      const sets = tsQuestionSets(point);
      expect(tsVariant(point).questionSets, point).toEqual(sets);
      expect(JEV_POINTS[point].blocking, point).toBe(JUDGMENT_POINTS[point].blocking);
      compared += sets.length;
    }
    expect(compared).toBe(12); // loop-continuation declares two question sets
  });

  it('sends the same skill-trigger question from the TypeScript path and the script path, in the same order', () => {
    const scriptSet = extractDeclarations('scripts/keyword-detector.mjs', ['SKILL_TRIGGER_QUESTIONS']).SKILL_TRIGGER_QUESTIONS as JevQuestions;
    const tsSet = tsQuestionSets('skill-trigger')[0] as JevQuestions;
    // The order goes on the wire and into questions_version, and toEqual ignores key order, so the order is pinned here.
    const order = [
      'cancel', 'ralph', 'autopilot', 'ralplan', 'tdd', 'code-review', 'security-review', 'ultrathink',
      'deepsearch', 'analyze', 'deep-interview', 'codex', 'ultragoal', 'ai-slop-cleaner', 'wiki', 'none',
    ];
    expect(Object.keys(tsSet['skill-trigger'].criteria ?? {})).toEqual(order);
    expect(Object.keys(scriptSet['skill-trigger'].criteria ?? {})).toEqual(order);
    expect(tsSet).toEqual(scriptSet);
  });

  it('declares one skill-trigger question object for both paths, not a copy per path', () => {
    expect(tsVariant('skill-trigger').questionSets[0]).toBe(scriptVariant('skill-trigger').questionSets[0]);
  });

  it('keeps the one skill-trigger criteria list in step with KEYWORD_PRIORITY', () => {
    // The list omits `team` (never detected) and the triggers that neither path asks about (see the next test).
    const expected = KEYWORD_PRIORITY.filter((type) => type !== 'team' && !SKILL_TRIGGER_NOT_ASKED.includes(type));
    const criteria = tsQuestionSets('skill-trigger')[0] as JevQuestions;
    expect(Object.keys(criteria['skill-trigger'].criteria ?? {}).sort()).toEqual([...expected, 'none'].sort());
  });

  it('does not ask Jev about gemini, cursor or antigravity in either path, while TypeScript detection still acts on them', () => {
    const tsCriteria = (tsQuestionSets('skill-trigger')[0] as JevQuestions)['skill-trigger'].criteria;
    const scriptCriteria = scriptVariant('skill-trigger').questionSets[0]['skill-trigger'].criteria;
    for (const trigger of SKILL_TRIGGER_NOT_ASKED) {
      expect(tsCriteria, trigger).not.toHaveProperty(trigger);
      expect(scriptCriteria, trigger).not.toHaveProperty(trigger);
    }
    expect(getAllKeywords('use gemini for UI')).toContain('gemini');
    expect(getAllKeywords('use cursor for edits')).toContain('cursor');
    expect(getAllKeywords('use antigravity for UI')).toContain('antigravity');
  });

  it('matches the excerpt defaults and the shared constants of the TS config and client', () => {
    expect(POINT_DEFAULT_EXCERPT_CHARS).toEqual(TS_POINT_EXCERPT_CHARS);
    expect(NOUL_YES_THRESHOLD).toBe(TS_NOUL_YES_THRESHOLD);
  });
});

describe('script-side parity (the scripts bind these constants to the registry)', () => {
  // The intent point has no script sender any more (retired, #5039): its registry question set is not compared.
  const keywordDetector = extractDeclarations('scripts/keyword-detector.mjs', [
    'SKILL_TRIGGER_QUESTIONS',
    'TASK_SIZE_QUESTIONS',
  ]);
  const persistentMode = extractDeclarations('scripts/persistent-mode.mjs', [
    'LOOP_CONTINUATION_NOUL_QUESTIONS',
    'LEARNER_EXTRACTION_QUESTIONS',
  ]);
  const postToolVerifier = extractDeclarations('scripts/post-tool-verifier.mjs', ['CONTEXT_PRUNING_QUESTIONS']);
  const codeSimplifier = extractDeclarations('scripts/code-simplifier.mjs', ['SIMPLIFIER_TRIGGER_QUESTIONS']);
  const jevDelegation = extractDeclarations('scripts/lib/jev-delegation.mjs', ['DELEGATION_QUESTIONS']);

  it('matches the question constants of every script sender', () => {
    expect(scriptVariant('skill-trigger').questionSets[0]).toEqual(keywordDetector.SKILL_TRIGGER_QUESTIONS);
    expect(scriptVariant('task-size').questionSets[0]).toEqual(keywordDetector.TASK_SIZE_QUESTIONS);
    expect(scriptVariant('loop-continuation').questionSets).toHaveLength(1);
    expect(scriptVariant('loop-continuation').questionSets[0]).toEqual(persistentMode.LOOP_CONTINUATION_NOUL_QUESTIONS);
    expect(scriptVariant('learner-extraction').questionSets[0]).toEqual(persistentMode.LEARNER_EXTRACTION_QUESTIONS);
    expect(scriptVariant('slop-warning').questionSets[0]).toEqual(
      extractDeclarations('scripts/pre-tool-enforcer.mjs', ['SLOP_WARNING_QUESTIONS']).SLOP_WARNING_QUESTIONS,
    );
    expect(scriptVariant('context-pruning').questionSets[0]).toEqual(postToolVerifier.CONTEXT_PRUNING_QUESTIONS);
    expect(scriptVariant('simplifier-trigger').questionSets[0]).toEqual(codeSimplifier.SIMPLIFIER_TRIGGER_QUESTIONS);
    expect(scriptVariant('delegation').questionSets[0]).toEqual(jevDelegation.DELEGATION_QUESTIONS);
  });

  it('matches the model-routing questions of the hook and of the routing library, including their env variants', () => {
    const enforcer = extractDeclarations('scripts/pre-tool-enforcer.mjs', [
      'MODEL_ROUTING_QUESTIONS_BASE',
      'MODEL_ROUTING_HINT_EFFORT',
      'MODEL_ROUTING_HINT_HAIKU',
      'MODEL_ROUTING_DATA_NOTE',
      'isModelRoutingHintsEnabled',
      'isModelRoutingDataNoteEnabled',
      'isModelRoutingFableOptinEnabled',
      'getModelRoutingQuestions',
    ]);
    const routing = extractDeclarations('scripts/lib/jev-routing.mjs', [
      'MODEL_ROUTING_QUESTIONS_BASE',
      'MODEL_ROUTING_HINT_EFFORT',
      'MODEL_ROUTING_HINT_HAIKU',
      'MODEL_ROUTING_DATA_NOTE',
      'isModelRoutingHintsEnabled',
      'isModelRoutingDataNoteEnabled',
      'getModelRoutingQuestions',
    ]);
    const hookGet = enforcer.getModelRoutingQuestions as (env: Record<string, string>) => Record<string, never>;
    const libGet = routing.getModelRoutingQuestions as (env: Record<string, string>) => Record<string, never>;
    const base = scriptVariant('model-routing').questionSets[0];
    expect(base).toEqual(enforcer.MODEL_ROUTING_QUESTIONS_BASE);
    expect(base).toEqual(routing.MODEL_ROUTING_QUESTIONS_BASE);
    expect(base).toEqual(hookGet({}));
    expect(base).toEqual(libGet({}));
    const variants = scriptVariant('model-routing').envVariants;
    expect(variants?.hints.effortInstructionsSuffix).toBe(enforcer.MODEL_ROUTING_HINT_EFFORT);
    expect(variants?.hints.effortInstructionsSuffix).toBe(routing.MODEL_ROUTING_HINT_EFFORT);
    expect(variants?.hints.modelTierHaikuSuffix).toBe(enforcer.MODEL_ROUTING_HINT_HAIKU);
    expect(variants?.hints.modelTierHaikuSuffix).toBe(routing.MODEL_ROUTING_HINT_HAIKU);
    expect(variants?.dataNote.effortInstructionsInsert).toBe(enforcer.MODEL_ROUTING_DATA_NOTE);
    expect(variants?.dataNote.effortInstructionsInsert).toBe(routing.MODEL_ROUTING_DATA_NOTE);
    expect((hookGet({ OMC_JEV_MODEL_ROUTING_FABLE: '1' })['model-tier'] as { criteria: Record<string, string> }).criteria.fable).toBe(
      variants?.fable.modelTierCriterion,
    );
    // The library is never asked about fable (a launched session is never fable).
    expect(Object.keys((libGet({ OMC_JEV_MODEL_ROUTING_FABLE: '1' })['model-tier'] as { criteria: Record<string, string> }).criteria)).not.toContain('fable');
  });

  it('shares the session-routing questions with the model-routing base', () => {
    const routing = extractDeclarations('scripts/lib/jev-routing.mjs', ['MODEL_ROUTING_QUESTIONS_BASE']);
    expect(scriptVariant('session-routing').questionSets[0]).toEqual(routing.MODEL_ROUTING_QUESTIONS_BASE);
    expect(scriptVariant('session-routing').sharedWith).toBe('model-routing');
  });
});

describe('compaction module builds its questions from the registry', () => {
  const compaction = extractDeclarations('hooks/jev-compaction.mjs', [
    'BLOCK_HEAD_CHARS',
    'COMPACTION_HOOK',
    'scoreQuestion',
    'BLOCK_LEVEL_NAMES',
    'blockQuestion',
  ]);
  const scoreQuestion = compaction.scoreQuestion as (name: string, named: boolean) => unknown;
  const blockQuestion = compaction.blockQuestion as (name: string, mode?: string) => unknown;
  const substitute = (text: string, name: string) => text.replaceAll('<NAME>', name);

  it('matches the main score question in both the unnamed and the named shape', () => {
    const hook = compactionHook();
    expect(hook.main).toEqual(scoreQuestion('r1', false));
    const template = hook.mainNamedTemplate;
    expect({
      type: template.type,
      instructions: {
        question: substitute(template.instructions.question, 'r1'),
        compare: template.instructions.compare.map((part) => substitute(part, 'r1')),
        focus: template.instructions.focus,
      },
      criteria: template.criteria,
    }).toEqual(scoreQuestion('r1', true));
  });

  it('matches the block-verdict question in the full and the shared shape', () => {
    const blocks = compactionHook().blocks;
    expect({
      type: 'score',
      instructions: {
        question: (blocks.question as string).replace('the block', 'the block `blocks.b1`'),
        compare: ['`blocks.b1`', '`task`'],
        focus: blocks.focus,
      },
      criteria: (blocks.levels as string[]).map((what) => ({ what })),
    }).toEqual(blockQuestion('b1'));
    expect(substitute(blocks.sharedInstructionsTemplate, 'b1')).toEqual((blockQuestion('b1', 'shared') as { instructions: string }).instructions);
    expect((blocks.levels as string[]).map((level) => level.split(':')[0])).toEqual(compaction.BLOCK_LEVEL_NAMES);
  });

  it('the level and rule texts name the head length that the module keeps in block traces', () => {
    const head = compaction.BLOCK_HEAD_CHARS as number;
    const blocks = compactionHook().blocks;
    expect((blocks.levels as string[])[1]).toContain(`(${head} characters)`);
    expect(blocks.rules).toContain(`(${head} characters)`);
  });
});

describe('shared constants parity', () => {
  it('matches the excerpt defaults of the config, the resolve script and the registry', () => {
    const config = extractDeclarations('src/hooks/jev/config.ts', ['DEFAULT_EXCERPT_CHARS']);
    const jevResolve = extractDeclarations('scripts/jev-resolve.mjs', ['DEFAULT_EXCERPT_CHARS', 'POINT_DEFAULT_EXCERPT_CHARS']);
    expect(DEFAULT_EXCERPT_CHARS).toBe(200);
    expect(DEFAULT_EXCERPT_CHARS).toBe(config.DEFAULT_EXCERPT_CHARS);
    expect(DEFAULT_EXCERPT_CHARS).toBe(jevResolve.DEFAULT_EXCERPT_CHARS);
    expect(POINT_DEFAULT_EXCERPT_CHARS).toEqual(jevResolve.POINT_DEFAULT_EXCERPT_CHARS);
  });

  it('matches the priority and breaker constants of the shared breaker library', () => {
    expect(POINT_PRIORITY).toEqual(BREAKER_LIBRARY_POINT_PRIORITY);
    expect(PRIORITY_SHARE).toEqual(BREAKER_LIBRARY_PRIORITY_SHARE);
    expect(BREAKER_SECONDS).toEqual(BREAKER_LIBRARY_SECONDS);
    expect(BREAKER_MAX_SECONDS).toBe(BREAKER_LIBRARY_MAX_SECONDS);
  });
});

describe('docs status block', () => {
  it('is fresh against the registry (the same condition npm run jev-points:check checks)', () => {
    let status = 0;
    try {
      execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'build-jev-points-docs.mjs'), '--check'], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    } catch (error) {
      status = (error as { status?: number }).status ?? 1;
    }
    expect(status).toBe(0);
  });
});

describe('excerpt limit of the slop-warning point', () => {
  it('has its own default, as task-size and the other judgment points have', () => {
    expect(TS_POINT_EXCERPT_CHARS['slop-warning']).toBe(4000);
  });
});
