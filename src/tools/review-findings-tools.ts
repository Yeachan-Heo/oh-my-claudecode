/**
 * Review Findings Tool
 *
 * MCP tool `report_findings`: the findings of a code review as typed data, saved to .omc/reviews/<session>.json, so a
 * reader takes severities, confidences and outcomes from the file and not from prose. Registered only when
 * OMC_ENABLE_TOOLS names the review group (opt-in-tools.ts). The file belongs to the session: a later call in the same
 * session replaces the whole list. The checks and the sort order follow packages/core/src/tools/report-findings.ts of
 * qwen-code (Apache-2.0).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { loadSecretLiterals } from '../../scripts/lib/secret-literals.mjs';
import { maskSecretLiterals } from '../../scripts/lib/secret-mask.mjs';
import { getOmcRoot, resolveSessionStateAnchor } from '../lib/worktree-paths.js';
import { roundsEnabled } from '../features/review-rounds/switch.js';

/** A review id is the id of the session that saved it: a file name without a path. */
export const REVIEW_ID_PATTERN = /^(?!\.)[A-Za-z0-9._-]{1,200}$/;
/** The full SHA of a commit: 40 hexadecimal characters (SHA-1) or 64 (SHA-256). */
export const HEAD_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SHORT_SUMMARY_MAX = 60;

export const REVIEW_SCHEMA_VERSION = 1;
export const REVIEW_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
export const REVIEW_CONFIDENCES = ['HIGH', 'LOW'] as const;
export const REVIEW_OUTCOMES = ['fixed', 'skipped', 'no_change_needed'] as const;
export const REVIEW_SOURCES = ['review', 'build', 'test', 'probe', 'lint'] as const;
export const REVIEW_LEVELS = ['low', 'medium', 'high'] as const;
/** The direction axis: certifies-falsely reports a success that is not true; fails-closed refuses or stops where it should go on. */
export const REVIEW_DIRECTIONS = ['certifies-falsely', 'fails-closed'] as const;
/** The baseline axis: regression breaks behavior that worked before; new-surface adds behavior that had no prior version. */
export const REVIEW_BASELINES = ['regression', 'new-surface'] as const;
/** The review profile: docs-nav for a change that only relabels or re-displays a navigation file, full for any other change. */
export const REVIEW_PROFILES = ['docs-nav', 'full'] as const;

export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];
export type ReviewConfidence = (typeof REVIEW_CONFIDENCES)[number];
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number];
export type ReviewDirection = (typeof REVIEW_DIRECTIONS)[number];
export type ReviewBaseline = (typeof REVIEW_BASELINES)[number];
export type ReviewProfile = (typeof REVIEW_PROFILES)[number];

const findingSchema = z.object({
  id: z.string().max(64).optional(),
  severity: z.enum(REVIEW_SEVERITIES),
  confidence: z
    .enum(REVIEW_CONFIDENCES)
    .optional()
    .describe('Required for CRITICAL and HIGH. HIGH: verified; LOW: needs confirmation.'),
  direction: z
    .enum(REVIEW_DIRECTIONS)
    .optional()
    .describe(
      'Optional axis for CRITICAL and HIGH, only when the evidence settles it. certifies-falsely: the code reports a success that is not true. fails-closed: the code refuses or stops where it should go on.',
    ),
  baseline: z
    .enum(REVIEW_BASELINES)
    .optional()
    .describe(
      'Optional axis for CRITICAL and HIGH, only when the evidence settles it. regression: behavior that worked before now breaks. new-surface: behavior with no prior version is added.',
    ),
  source: z.enum(REVIEW_SOURCES).optional(),
  file: z.string().max(4096).describe('Repo-relative path of the finding.'),
  line: z.number().int().min(1).optional(),
  summary: z.string().max(1000).describe('One sentence stating the defect.'),
  failureScenario: z.string().max(4000).describe('The concrete trigger and the wrong outcome.'),
  category: z.string().max(64).optional(),
  outcome: z
    .enum(REVIEW_OUTCOMES)
    .optional()
    .describe('Only on a call after fixes. Give an outcome on every finding or on none.'),
  outcomeNote: z.string().max(1000).optional().describe('The reason. Required for "skipped".'),
});

export type FindingInput = z.infer<typeof findingSchema>;

/** The finding fields without the direction and baseline axes: the shape offered while OMC_REVIEW_ROUNDS is not 1. */
const findingSchemaWithoutAxes = findingSchema.omit({ direction: true, baseline: true });

const REPORT_FINDINGS_LIST = 'The complete list. An empty array means nothing was found.';
const HEAD_SHA_DESCRIPTION =
  'Full SHA (40 or 64 hexadecimal characters) of the reviewed commit. For a pull request, the pull request head. omc review submit publishes only a review that names the current head.';
const headShaInput = z.string().regex(HEAD_SHA_PATTERN).optional();

/** The report_findings input while OMC_REVIEW_ROUNDS=1 is set: a required headSha, a profile, and the direction and baseline axes of each finding. */
const reportFindingsRoundsSchema = z.object({
  level: z.enum(REVIEW_LEVELS).optional().describe('The review effort the findings came from.'),
  session: z.string().max(200).optional().describe('Session to save under; default: the session the server started in'),
  headSha: headShaInput.describe(
    `${HEAD_SHA_DESCRIPTION} Required while OMC_REVIEW_ROUNDS=1: for a review without a pull request, pass the output of git rev-parse HEAD. A review of a new head starts a new round.`,
  ),
  profile: z
    .enum(REVIEW_PROFILES)
    .optional()
    .describe('docs-nav when the diff only relabels one navigation file (rounds classify prints it); full for any other change. A clean docs-nav review is COMMENT, never APPROVE. A profile saved for a head stays when a later call for that head omits it.'),
  findings: z.array(findingSchema).describe(REPORT_FINDINGS_LIST),
});

/** The report_findings input while OMC_REVIEW_ROUNDS is not 1: an optional headSha, no profile, and findings without the axes. */
const reportFindingsPlainSchema = reportFindingsRoundsSchema.omit({ profile: true }).extend({
  headSha: headShaInput.describe(HEAD_SHA_DESCRIPTION),
  findings: z.array(findingSchemaWithoutAxes).describe(REPORT_FINDINGS_LIST),
});

/** The report_findings input, typed from the schema that carries every field. */
type ReportFindingsInput = z.infer<typeof reportFindingsRoundsSchema>;

/** The schema of the report_findings input, read on each call so it follows OMC_REVIEW_ROUNDS. */
function reportFindingsSchema(roundsOn: boolean) {
  return roundsOn ? reportFindingsRoundsSchema : reportFindingsPlainSchema;
}

export interface StoredFinding {
  id?: string;
  severity: ReviewSeverity;
  confidence?: ReviewConfidence;
  direction?: ReviewDirection;
  baseline?: ReviewBaseline;
  source?: (typeof REVIEW_SOURCES)[number];
  file: string;
  line?: number;
  summary: string;
  shortSummary: string;
  failureScenario: string;
  category?: string;
  outcome?: ReviewOutcome;
  outcomeNote?: string;
}

export type ReviewVerdict = 'APPROVE' | 'REQUEST CHANGES' | 'COMMENT';

export interface StoredReview {
  schemaVersion: typeof REVIEW_SCHEMA_VERSION;
  reviewId: string;
  level?: (typeof REVIEW_LEVELS)[number];
  /** Full SHA of the reviewed commit, as given to report_findings; absent when the review does not name one. */
  headSha?: string;
  /** The review profile, when the review carries one (OMC_REVIEW_ROUNDS=1). */
  profile?: ReviewProfile;
  updatedAt: string;
  verdict: ReviewVerdict;
  openQuestions: StoredFinding[];
  findings: StoredFinding[];
  /** Absolute path of the Markdown report, attached by `omc review save-artifact`. */
  reportPath?: string;
}

export const storedFindingSchema = z.object({
  id: z.string().optional(),
  severity: z.enum(REVIEW_SEVERITIES),
  confidence: z.enum(REVIEW_CONFIDENCES).optional(),
  direction: z.enum(REVIEW_DIRECTIONS).optional(),
  baseline: z.enum(REVIEW_BASELINES).optional(),
  source: z.enum(REVIEW_SOURCES).optional(),
  file: z.string(),
  line: z.number().int().optional(),
  summary: z.string(),
  shortSummary: z.string(),
  failureScenario: z.string(),
  category: z.string().optional(),
  outcome: z.enum(REVIEW_OUTCOMES).optional(),
  outcomeNote: z.string().optional(),
});

const storedReviewSchema = z.object({
  schemaVersion: z.literal(REVIEW_SCHEMA_VERSION),
  reviewId: z.string(),
  level: z.enum(REVIEW_LEVELS).optional(),
  headSha: z.string().regex(HEAD_SHA_PATTERN).optional(),
  updatedAt: z.string(),
  verdict: z.enum(['APPROVE', 'REQUEST CHANGES', 'COMMENT']),
  openQuestions: z.array(storedFindingSchema),
  findings: z.array(storedFindingSchema),
  profile: z.enum(REVIEW_PROFILES).optional(),
  reportPath: z.string().optional(),
});

/** A saved review, read and checked against its schema. Throws with the file and the first problem when it is damaged. */
export function readStoredReview(file: string): StoredReview {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file}: cannot read the review (${error instanceof Error ? error.message : String(error)})`);
  }
  const result = storedReviewSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`${file}: not a saved review (${issue.path.join('.') || 'root'}: ${issue.message})`);
  }
  return result.data as StoredReview;
}

type ToolReply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ok = (text: string): ToolReply => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolReply => ({ content: [{ type: 'text', text }], isError: true });

/**
 * The file that holds the review of a session: <omc root>/reviews/<review id>.json. The omc root is the one of the worktree
 * (resolveSessionStateAnchor), so a subdirectory reads and writes the file of the repository root.
 */
export function reviewFilePath(reviewId: string, cwd = process.cwd()): string {
  return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'reviews', `${reviewId}.json`);
}

/** The summary in one line of at most 60 characters: a word boundary near the limit, else a hard cut, then an ellipsis. */
export function compressSummary(summary: string, max = SHORT_SUMMARY_MAX): string {
  const flat = summary.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  let head = flat.slice(0, max - 1);
  // A cut between the two halves of a surrogate pair would leave a character that is not one.
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  const space = head.lastIndexOf(' ');
  const cut = space >= max * 0.6 ? head.slice(0, space) : head;
  return `${cut.trimEnd()}…`;
}

const CONTROL_CHARACTER = /\p{Cc}/u;

// Tab and line feed are part of prose fields; every other control character (C0, DEL and C1) is refused.
function hasControlCharacter(text: string, lineBreaksAllowed: boolean): boolean {
  for (const character of text) {
    if (lineBreaksAllowed && (character === '\t' || character === '\n')) continue;
    if (CONTROL_CHARACTER.test(character)) return true;
  }
  return false;
}

const PROSE_FIELDS = new Set(['summary', 'failureScenario', 'outcomeNote']);

/** The first problem with a list of findings, or undefined when the list is valid. */
export function checkFindings(findings: FindingInput[]): string | undefined {
  const ids = new Set<string>();
  let withOutcome = 0;
  for (const [index, finding] of findings.entries()) {
    const at = `findings[${index}]`;
    const texts: Array<[string, string | undefined]> = [
      ['id', finding.id],
      ['file', finding.file],
      ['summary', finding.summary],
      ['failureScenario', finding.failureScenario],
      ['category', finding.category],
      ['outcomeNote', finding.outcomeNote],
    ];
    for (const [field, value] of texts) {
      if (value !== undefined && hasControlCharacter(value, PROSE_FIELDS.has(field))) {
        return `${at}.${field}: contains control characters`;
      }
    }
    if (finding.file.trim() === '') return `${at}.file: must not be empty`;
    if (finding.summary.trim() === '') return `${at}.summary: must not be empty`;
    if (finding.failureScenario.trim() === '') return `${at}.failureScenario: must not be empty`;
    if ((finding.severity === 'CRITICAL' || finding.severity === 'HIGH') && finding.confidence === undefined) {
      return `${at}.confidence: required for CRITICAL and HIGH findings`;
    }
    if (finding.outcome === 'skipped' && (finding.outcomeNote ?? '').trim() === '') {
      return `${at}.outcomeNote: required when outcome is "skipped"`;
    }
    const id = finding.id?.trim();
    if (id) {
      if (ids.has(id)) return `${at}.id: duplicate id "${id}"`;
      ids.add(id);
    }
    if (finding.outcome !== undefined) withOutcome++;
  }
  if (withOutcome > 0 && withOutcome < findings.length) {
    return `${withOutcome} of ${findings.length} findings carry an "outcome". Outcomes account for every finding or none: add the missing outcomes (or remove them all) and call again.`;
  }
  return undefined;
}

/** The text fields of a finding with the stored secret literals masked; the enum fields are left as they are. */
function maskFindingText(finding: FindingInput, literals: string[]): FindingInput {
  if (literals.length === 0) return finding;
  const mask = (text: string): string => maskSecretLiterals(text, literals);
  return {
    ...finding,
    ...(finding.id !== undefined ? { id: mask(finding.id) } : {}),
    file: mask(finding.file),
    summary: mask(finding.summary),
    failureScenario: mask(finding.failureScenario),
    ...(finding.category !== undefined ? { category: mask(finding.category) } : {}),
    ...(finding.outcomeNote !== undefined ? { outcomeNote: mask(finding.outcomeNote) } : {}),
  };
}

function storeFinding(finding: FindingInput): StoredFinding {
  const id = finding.id?.trim();
  const category = finding.category?.trim();
  const outcomeNote = finding.outcomeNote?.trim();
  const summary = finding.summary.trim();
  return {
    ...(id ? { id } : {}),
    severity: finding.severity,
    ...(finding.confidence ? { confidence: finding.confidence } : {}),
    ...(finding.direction ? { direction: finding.direction } : {}),
    ...(finding.baseline ? { baseline: finding.baseline } : {}),
    ...(finding.source ? { source: finding.source } : {}),
    file: finding.file.trim(),
    ...(finding.line !== undefined ? { line: finding.line } : {}),
    summary,
    shortSummary: compressSummary(summary),
    failureScenario: finding.failureScenario.trim(),
    ...(category ? { category } : {}),
    ...(finding.outcome ? { outcome: finding.outcome } : {}),
    ...(outcomeNote ? { outcomeNote } : {}),
  };
}

const isSevere = (finding: StoredFinding): boolean => finding.severity === 'CRITICAL' || finding.severity === 'HIGH';

/** A CRITICAL or HIGH finding at HIGH confidence that is not fixed: it gates the verdict. */
export const isBlockingFinding = (finding: StoredFinding): boolean =>
  isSevere(finding) && finding.confidence === 'HIGH' && finding.outcome !== 'fixed';

/**
 * The verdict of a review. REQUEST CHANGES: a blocking finding. COMMENT: no blocking finding, but at least one MEDIUM or LOW
 * finding, or the docs-nav profile, whose clean result is never APPROVE. APPROVE: neither. A CRITICAL or HIGH finding at LOW
 * confidence does not gate.
 */
export function reviewVerdict(findings: readonly StoredFinding[], profile?: ReviewProfile): ReviewVerdict {
  if (findings.some(isBlockingFinding)) return 'REQUEST CHANGES';
  if (profile === 'docs-nav' || findings.some((f) => f.severity === 'MEDIUM' || f.severity === 'LOW')) return 'COMMENT';
  return 'APPROVE';
}

/** The CRITICAL and HIGH findings at LOW confidence: surfaced to the reader, never gating. */
export function openQuestionsOf(findings: readonly StoredFinding[]): StoredFinding[] {
  return findings.filter((f) => isSevere(f) && f.confidence === 'LOW');
}

const SEVERITY_RANK: Record<ReviewSeverity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
const confidenceRank = (confidence: ReviewConfidence | undefined): number =>
  confidence === 'HIGH' ? 0 : confidence === undefined ? 1 : 2;

/** Severity, then confidence, then file and line (a missing line first), then id. */
export function sortFindings(findings: StoredFinding[]): StoredFinding[] {
  return [...findings].sort((a, b) => {
    const severity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (severity !== 0) return severity;
    const confidence = confidenceRank(a.confidence) - confidenceRank(b.confidence);
    if (confidence !== 0) return confidence;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    const line = (a.line ?? 0) - (b.line ?? 0);
    if (line !== 0) return line;
    const aId = a.id ?? '';
    const bId = b.id ?? '';
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  });
}

/** The profile the saved review of this session has for the same head, or undefined. A missing or damaged file has none. */
function savedProfileOfHead(reviewId: string, headSha: string): ReviewProfile | undefined {
  let saved: StoredReview;
  try {
    saved = readStoredReview(reviewFilePath(reviewId));
  } catch {
    return undefined;
  }
  return saved.headSha === headSha ? saved.profile : undefined;
}

async function reportFindingsHandler(args: unknown): Promise<ToolReply> {
  const roundsOn = roundsEnabled();
  const parsed = reportFindingsSchema(roundsOn).safeParse(args ?? {});
  if (!parsed.success) {
    return fail(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; '));
  }
  const input: ReportFindingsInput = parsed.data;
  if (roundsOn && input.headSha === undefined) {
    return fail(
      'headSha is required while OMC_REVIEW_ROUNDS=1: pass headSha, the head commit SHA of the pull request this review covers (the head.sha field of GET repos/<owner>/<repo>/pulls/<n>), or for a review without a pull request the output of git rev-parse HEAD.',
    );
  }
  // The server keeps the id of the session it started in, which stays the same after /clear. A reviewer that knows its session
  // passes it as `session`, and the findings are saved under that id.
  const reviewId = input.session ?? process.env.CLAUDE_CODE_SESSION_ID;
  const explicitSession = input.session !== undefined;
  if (reviewId === undefined || !REVIEW_ID_PATTERN.test(reviewId)) {
    return fail('report_findings needs a session id: pass session, or start the server with CLAUDE_CODE_SESSION_ID set. The id is a file name: letters, digits, dots, dashes and underscores.');
  }
  const problem = checkFindings(input.findings);
  if (problem !== undefined) return fail(problem);

  const file = reviewFilePath(reviewId);
  const headSha = input.headSha?.toLowerCase();
  // The report path that `omc review save-artifact` attached belongs to the head of the saved review: it carries over only to a call for
  // the same head, so a report of an earlier round is never published on a new commit. A damaged file is reported and left as it is, so
  // the path is not lost by an overwrite.
  let reportPath: string | undefined;
  try {
    const stored = existsSync(file) ? readStoredReview(file) : undefined;
    reportPath = stored !== undefined && stored.headSha === headSha ? stored.reportPath : undefined;
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)}. The findings were not saved: fix or remove the file and call again.`);
  }
  // The profile exists only while the rounds are on: then a profile saved for this head stays when the call omits it.
  const profile = roundsOn && headSha !== undefined ? (input.profile ?? savedProfileOfHead(reviewId, headSha)) : undefined;
  // The stored secret literals are masked in the text fields before the save, and before the short summary is cut, so a cut cannot leave a part of a secret.
  const { literals } = loadSecretLiterals();
  const findings = sortFindings(input.findings.map((finding) => storeFinding(maskFindingText(finding, literals))));
  const review: StoredReview = {
    schemaVersion: REVIEW_SCHEMA_VERSION,
    reviewId,
    ...(input.level ? { level: input.level } : {}),
    ...(headSha ? { headSha } : {}),
    ...(profile ? { profile } : {}),
    updatedAt: new Date().toISOString(),
    verdict: reviewVerdict(findings, profile),
    openQuestions: openQuestionsOf(findings),
    ...(reportPath !== undefined ? { reportPath } : {}),
    findings,
  };
  atomicWriteJsonSync(file, review);
  const saved = `Saved ${review.findings.length} finding(s) for review ${reviewId}: verdict ${review.verdict}. Nothing else changed.`;
  // /clear does not change the id the server started in: without `session` the findings may land on an old review's file.
  return ok(explicitSession ? saved : `${saved} The id is the session the server started in: after /clear, pass session with the current session id to save under it.`);
}

export const reportFindingsTool = {
  name: 'report_findings',
  description:
    'Record the findings of the code review in this session as typed data. A later call replaces the whole list. Pass headSha, the full SHA of the reviewed commit, so the review can be published. Outcomes go on every finding in a call after fixes, or on none.',
  /** Read on each access, so the schema offered to the agent follows OMC_REVIEW_ROUNDS. */
  get schema() {
    return reportFindingsSchema(roundsEnabled()).shape;
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async (args: unknown) => reportFindingsHandler(args),
};
