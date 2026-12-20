import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (source: string) => unknown };
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EVALS_DIR = join(REPO_ROOT, 'evals');
const NON_CASE_DIRS = new Set(['results', 'mocks']);

const REQUIRED_CASES = [
  'ralph-trigger',
  'team-trigger',
  'deep-interview-trigger',
  'omc-doctor-trigger',
  'remember-trigger',
  'tdd-trigger',
  'tdd-prompt-guard',
  'cancel-trigger',
  'autopilot-trigger',
  'ignores-unrelated-question',
  'ignores-plain-edit',
  'remember-negative-claim',
];

type Grader = Record<string, unknown>;

interface EvalCase {
  name: string;
  prompt: string;
  graders: Grader[];
}

function readMarkdownDocument(path: string): { data: Grader; body: string } {
  const content = readFileSync(path, 'utf-8');
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { data: {}, body: content };
  const parsed = yaml.load(match[1]);
  if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new Error(`${path} frontmatter must be a YAML mapping`);
  }
  return { data: (parsed ?? {}) as Grader, body: content.slice(match[0].length) };
}

function loadCase(name: string): EvalCase {
  const dir = join(EVALS_DIR, name);
  const graders: Grader[] = [];
  let prompt = '';

  const casePath = join(dir, 'case.yaml');
  if (existsSync(casePath)) {
    const doc = (yaml.load(readFileSync(casePath, 'utf-8')) ?? {}) as Record<string, unknown>;
    const execution = (doc.execution ?? {}) as Record<string, unknown>;
    if (typeof execution.prompt === 'string') prompt = execution.prompt.trim();
    if (Array.isArray(doc.graders)) graders.push(...(doc.graders as Grader[]));
  }

  const promptPath = join(dir, 'prompt.md');
  if (!prompt && existsSync(promptPath)) {
    prompt = readMarkdownDocument(promptPath).body.trim();
  }

  const graderDir = join(dir, 'graders');
  if (existsSync(graderDir)) {
    for (const file of readdirSync(graderDir).filter((f) => f.endsWith('.md')).sort()) {
      graders.push(readMarkdownDocument(join(graderDir, file)).data);
    }
  }

  return { name, prompt, graders };
}

const caseNames = existsSync(EVALS_DIR)
  ? readdirSync(EVALS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !NON_CASE_DIRS.has(entry.name))
      .map((entry) => entry.name)
      .sort()
  : [];

describe('evals suite', () => {
  it('contains every required case', () => {
    const missing = REQUIRED_CASES.filter((name) => !caseNames.includes(name));
    expect(missing).toEqual([]);
  });

  describe.each(caseNames)('evals/%s', (name) => {
    const evalCase = loadCase(name);

    it('has a non-empty prompt in prompt.md or case.yaml execution.prompt', () => {
      expect(evalCase.prompt).not.toBe('');
    });

    it('has at least one grader with a type', () => {
      expect(evalCase.graders.some((grader) => typeof grader.type === 'string')).toBe(true);
    });

    it('runs Skill-absence graders in both arms', () => {
      const offenders = evalCase.graders.filter(
        (grader) =>
          grader.tool === 'Skill' && grader.min === 0 && grader.max === 0 && grader.arm !== 'both',
      );
      expect(offenders).toEqual([]);
    });
  });
});
