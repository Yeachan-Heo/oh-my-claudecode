/**
 * The judge pair. Two providers from the run's pinned pair score the same blind prompt: the candidate, the
 * criteria and the required reply shape. The prompt holds no goal, no earlier result and no author. A reply that
 * is missing, times out or does not parse is recorded as no score and is not retried.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import type { Rubric } from '../../scripts/rubric-score.mjs';
import { assertRubricUnchanged, beginPair, loadRun, loadRunRubric, RefineError } from './ledger.js';

// A prompt is one argument of the advisor's spawn: Windows limits a command line to about 32 KB (cmd.exe to 8 KB), so the limit is lower there.
export const MAX_PROMPT_BYTES = process.platform === 'win32' ? 24_000 : 100_000;
export const JUDGE_TIMEOUT_MS = 300_000;

// Token-shaped values that must never leave the machine in a prompt. The scan runs over the whole prompt.
// The sk- key is caught at the start of a word, after an escape sequence (a literal \n, \r or \t, as a JSON log writes it) or after a
// percent-encoding (%XX). It is not caught inside a word such as 'task-size'.
const SECRET_PATTERNS: RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{36}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /glpat-[A-Za-z0-9_-]{20,}/,
  /(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))sk-[A-Za-z0-9_-]{20,}/,
  /AKIA[0-9A-Z]{16}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

export interface JudgeCriterion {
  id: string;
  score: number | null;
  evidence: string;
  reason: string;
}

export type JudgeAssessment =
  | { provider: string; ok: true; criteria: JudgeCriterion[]; blockers: unknown[] }
  | { provider: string; ok: false; error: string };

export interface JudgePairAssessment {
  pairId: string;
  sha256: string;
  judges: JudgeAssessment[];
}

function invalidResponse(message: string): RefineError {
  return new RefineError('invalid-response', message);
}

export function buildJudgePrompt(input: { candidateText: string; rubric: Rubric; rubricSha256: string }): string {
  // The rubric is shown by criterion name only: no aggregate target and no weights, so the judge scores each
  // criterion on its own evidence.
  const criteria = input.rubric.criteria.map((criterion) => `- ${criterion.name}`).join('\n');
  return [
    'You are an independent reviewer. Score the candidate below against each criterion.',
    'Score each criterion from 0 to 4, or null when you cannot check it from the candidate.',
    'Quote the evidence from the candidate for each score and name any blocking defect.',
    'Reply with one JSON object and nothing else, in this shape:',
    '{"criteria":[{"id":"<criterion name>","score":<0 to 4 or null>,"evidence":"<quote or note>","reason":"<one sentence>"}],"blockers":["<defect>"]}',
    `Rubric sha256: ${input.rubricSha256}`,
    'Criteria:',
    criteria,
    '<<<CANDIDATE',
    input.candidateText,
    'CANDIDATE>>>',
  ].join('\n');
}

export function scanForSecrets(text: string): void {
  if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) {
    throw new RefineError('secret', 'the prompt contains a token-shaped value; nothing was sent');
  }
}

export function parseJudgeResponse(text: string, rubric: Rubric): { criteria: JudgeCriterion[]; blockers: unknown[] } {
  const body = text.trim().replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```$/, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalidResponse('the reply is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null) throw invalidResponse('the reply is not an object');
  const { criteria, blockers } = parsed as { criteria?: unknown; blockers?: unknown };
  if (!Array.isArray(criteria) || !Array.isArray(blockers)) throw invalidResponse('criteria and blockers must be arrays');

  const names = new Set(rubric.criteria.map((criterion) => criterion.name));
  const seen = new Set<string>();
  const typed: JudgeCriterion[] = criteria.map((entry) => {
    if (typeof entry !== 'object' || entry === null) throw invalidResponse('a criterion is not an object');
    const item = entry as Partial<JudgeCriterion>;
    if (typeof item.id !== 'string' || !names.has(item.id)) throw invalidResponse('unknown criterion id');
    if (seen.has(item.id)) throw invalidResponse('duplicate criterion id');
    seen.add(item.id);
    const score = item.score;
    if (score !== null && !(Number.isInteger(score) && (score as number) >= 0 && (score as number) <= 4)) {
      throw invalidResponse('score must be null or an integer from 0 to 4');
    }
    return { id: item.id, score: score as number | null, evidence: String(item.evidence ?? ''), reason: String(item.reason ?? '') };
  });
  if (seen.size !== names.size) throw invalidResponse('a criterion is missing');
  return { criteria: typed, blockers };
}

/**
 * Production sender: runs `omc ask <provider> --read-only --prompt <prompt>` with the same entry point as this process. `omc ask` prints the path of
 * its artifact, not the reply: the reply is in the artifact's sidecar (.json), which OMC_ASK_ARTIFACT_JSON=1 writes (as extragoal reads it).
 */
export function askWithOmc(provider: string, prompt: string): Promise<string> {
  const entry = process.argv[1];
  if (!entry) return Promise.reject(new Error('no omc entry point is known'));
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [entry, 'ask', provider, '--read-only', '--prompt', prompt],
      { timeout: JUDGE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, OMC_ASK_ARTIFACT_JSON: '1' } },
      (error, stdout) => {
        if (error) {
          reject(new Error(error.killed ? 'timeout' : `${provider} failed`));
          return;
        }
        const reply = replyOf(stdout);
        if (reply === null) reject(new Error(`${provider} gave no reply`));
        else resolve(reply);
      },
    );
  });
}

/** The reply of the last artifact `omc ask` printed: its sidecar's stdout, or null when there is no sidecar or the provider run failed. */
function replyOf(stdout: string): string | null {
  const artifact = stdout.split('\n').map((line) => line.trim()).filter((line) => line.endsWith('.md')).at(-1);
  if (!artifact) return null;
  try {
    const sidecar = JSON.parse(readFileSync(artifact.replace(/\.md$/, '.json'), 'utf8')) as { stdout?: unknown; exitCode?: unknown };
    if (sidecar.exitCode !== 0 || typeof sidecar.stdout !== 'string') return null;
    return sidecar.stdout;
  } catch {
    return null;
  }
}

export interface JudgePairOptions {
  runDir: string;
  pairId: string;
  candidatePath: string;
  providers: string[];
  ask: (provider: string, prompt: string) => Promise<string>;
  now?: Date;
}

export async function runJudgePair(options: JudgePairOptions): Promise<JudgePairAssessment> {
  const { runDir, pairId, candidatePath, providers, ask } = options;
  const run = loadRun(runDir);
  assertRubricUnchanged(runDir, loadRunRubric(runDir));
  const bytes = readFileSync(candidatePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const prompt = buildJudgePrompt({
    candidateText: bytes.toString('utf8'),
    rubric: loadRunRubric(runDir),
    rubricSha256: run.rubricSha256,
  });
  if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new RefineError('prompt-too-large', `the prompt is over ${MAX_PROMPT_BYTES} bytes; shorten the candidate`);
  }
  scanForSecrets(prompt);
  beginPair(runDir, pairId, options.now ?? new Date());

  const rawDir = join(runDir, 'raw-results');
  mkdirSync(rawDir, { recursive: true });
  const judges: JudgeAssessment[] = [];
  for (const provider of providers) {
    let reply: string;
    try {
      reply = await ask(provider, prompt);
    } catch (error) {
      judges.push({ provider, ok: false, error: (error as Error).message });
      continue;
    }
    const rawPath = join(rawDir, `${pairId}-${provider}.txt`);
    writeFileSync(rawPath, reply);
    try {
      const parsed = parseJudgeResponse(reply, loadRunRubric(runDir));
      judges.push({ provider, ok: true, criteria: parsed.criteria, blockers: parsed.blockers });
    } catch (error) {
      judges.push({ provider, ok: false, error: (error as Error).message });
    }
  }
  return { pairId, sha256, judges };
}
