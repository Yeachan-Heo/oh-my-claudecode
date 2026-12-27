/**
 * research_ledger: the claim ledger of a research run. Each claim gets evidence entries and a verdict (accepted,
 * rejected or uncertain). The ledger is the file .omc/research/runs/<researchSessionID>/ledger.json. Every change
 * reads and writes it inside one file lock, so parallel calls keep all their entries. Registered with the research
 * group (OMC_ENABLE_TOOLS=research), in buildOptInTools.
 */

import { readFile } from 'fs/promises';
import { join } from 'path';
import { z } from 'zod';
import { atomicWriteJson } from '../lib/atomic-write.js';
import { lockPathFor, withFileLock } from '../lib/file-lock.js';
import {
  evaluateResearchLedger,
  validateResearchEvidenceEntry,
  validateResearchPlanItem,
  type ResearchEvidenceEntry,
  type ResearchLedgerVerdict,
  type ResearchPlanItem,
} from '../lib/research-ledger.js';
import { resolveOmcPath } from '../lib/worktree-paths.js';
import { validatePathSegment } from './python-repl/paths.js';

const MAX_CLAIMS = 200;
const MAX_EVIDENCE = 2000;
const TEXT_MAX = 2000;
const LIST_MAX = 20;
// The evaluate result is shown in full up to this many bytes; a longer one is replaced by a summary and the state path.
const OUTPUT_MAX_BYTES = 2048;
const LOCK_OPTIONS = { timeoutMs: 10_000, retryDelayMs: 20 };

interface LedgerClaim extends ResearchPlanItem {
  id: string;
  evaluation?: ResearchLedgerVerdict & { evaluatedAt: string };
}

interface LedgerEvidence extends ResearchEvidenceEntry {
  claimId: string;
  addedAt: string;
}

interface LedgerState {
  claims: LedgerClaim[];
  evidence: LedgerEvidence[];
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const textField = z.string().max(TEXT_MAX);
const textList = z.array(textField).max(LIST_MAX);

const researchLedgerSchema = {
  op: z.enum(['claim', 'evidence', 'evaluate', 'status']),
  researchSessionID: z.string().describe('Research run id'),
  claimId: z.string().optional().describe('Claim id, e.g. c1'),
  claim: textField.optional().describe('Claim text'),
  confidence: z.enum(['low', 'medium', 'high']).optional(),
  unknowns: textList.optional().describe('Open questions'),
  evidenceNeeded: textList.optional().describe('Evidence still needed (1+)'),
  counterexampleQueries: textList.optional().describe('Queries that could falsify it (1+)'),
  sourceConflictPolicy: textField.optional().describe('Support/contradict conflict rule'),
  dropCondition: textField.optional().describe('When the claim is dropped'),
  verifierChecks: textList.optional().describe('Checks for a verifier (1+)'),
  source: textField.optional().describe('Evidence source'),
  verdict: z.enum(['support', 'contradict', 'uncertain']).optional(),
  note: textField.optional().describe('Short note'),
};

const researchLedgerInput = z.object(researchLedgerSchema);
type LedgerInput = z.infer<typeof researchLedgerInput>;

const text = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }] });
const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

/** Path of the ledger of a research run. Throws when the run id is not a safe path segment. */
export function researchLedgerPath(researchSessionID: string): string {
  validatePathSegment(researchSessionID, 'researchSessionID');
  return resolveOmcPath(join('research', 'runs', researchSessionID, 'ledger.json'));
}

async function readState(file: string): Promise<LedgerState> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { claims: [], evidence: [] };
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<LedgerState>;
  if (!Array.isArray(parsed.claims) || !Array.isArray(parsed.evidence)) {
    throw new Error('ledger.json has an unexpected shape');
  }
  return { claims: parsed.claims, evidence: parsed.evidence };
}

const evidenceOf = (state: LedgerState, claimId: string): LedgerEvidence[] =>
  state.evidence.filter((entry) => entry.claimId === claimId);

function countLine(verdicts: ReadonlyArray<ResearchLedgerVerdict['finalVerdict']>): string {
  const count = (name: ResearchLedgerVerdict['finalVerdict']) => verdicts.filter((v) => v === name).length;
  return `accepted: ${count('accepted')}, rejected: ${count('rejected')}, uncertain: ${count('uncertain')}`;
}

async function addClaim(file: string, input: LedgerInput): Promise<ToolResult> {
  const item: Partial<ResearchPlanItem> = {
    claim: input.claim,
    confidence: input.confidence,
    unknowns: input.unknowns ?? [],
    evidenceNeeded: input.evidenceNeeded,
    counterexampleQueries: input.counterexampleQueries,
    sourceConflictPolicy: input.sourceConflictPolicy,
    dropCondition: input.dropCondition,
    verifierChecks: input.verifierChecks,
  };
  const check = validateResearchPlanItem(item);
  if (!check.valid) return fail(`claim: ${check.errors.join('; ')}`);
  const plan = item as ResearchPlanItem;
  return withFileLock(
    lockPathFor(file),
    async () => {
      const state = await readState(file);
      if (state.claims.length >= MAX_CLAIMS) return fail(`claim: a ledger holds at most ${MAX_CLAIMS} claims`);
      const id = `c${state.claims.length + 1}`;
      state.claims.push({ id, ...plan });
      await atomicWriteJson(file, state);
      return text(`claimId: ${id}`);
    },
    LOCK_OPTIONS,
  );
}

async function addEvidence(file: string, input: LedgerInput): Promise<ToolResult> {
  const claimId = input.claimId;
  if (claimId === undefined) return fail('evidence: claimId is required');
  const entry: Partial<ResearchEvidenceEntry> = {
    source: input.source,
    confidence: input.confidence,
    verdict: input.verdict,
    note: input.note,
  };
  const check = validateResearchEvidenceEntry(entry);
  if (!check.valid) return fail(`evidence: ${check.errors.join('; ')}`);
  const record = entry as ResearchEvidenceEntry;
  return withFileLock(
    lockPathFor(file),
    async () => {
      const state = await readState(file);
      if (!state.claims.some((claim) => claim.id === claimId)) return fail(`evidence: unknown claimId ${claimId}`);
      if (state.evidence.length >= MAX_EVIDENCE) {
        return fail(`evidence: a ledger holds at most ${MAX_EVIDENCE} entries`);
      }
      state.evidence.push({ claimId, ...record, addedAt: new Date().toISOString() });
      await atomicWriteJson(file, state);
      return text(`evidence recorded for ${claimId}`);
    },
    LOCK_OPTIONS,
  );
}

async function evaluateClaims(file: string, claimId: string | undefined): Promise<ToolResult> {
  return withFileLock(
    lockPathFor(file),
    async () => {
      const state = await readState(file);
      const targets = claimId === undefined ? state.claims : state.claims.filter((claim) => claim.id === claimId);
      if (claimId !== undefined && targets.length === 0) return fail(`evaluate: unknown claimId ${claimId}`);
      if (targets.length === 0) return text('no claims in the ledger');
      const evaluatedAt = new Date().toISOString();
      const rows = targets.map((claim) => {
        const verdict = evaluateResearchLedger(claim, evidenceOf(state, claim.id));
        claim.evaluation = { ...verdict, evaluatedAt };
        return { id: claim.id, verdict };
      });
      await atomicWriteJson(file, state);
      const lines = rows.map(({ id, verdict }) => {
        const reason = verdict.reason === undefined ? '' : `: ${verdict.reason}`;
        const sources =
          verdict.survivingSources.length === 0 ? '' : ` (sources: ${verdict.survivingSources.join(', ')})`;
        return `${id} ${verdict.finalVerdict}${reason}${sources}`;
      });
      const full = lines.join('\n');
      if (Buffer.byteLength(full, 'utf8') <= OUTPUT_MAX_BYTES) return text(full);
      const summary = countLine(rows.map((row) => row.verdict.finalVerdict));
      return text(`evaluated ${rows.length} claims: ${summary}. Verdicts are stored in ${file}.`);
    },
    LOCK_OPTIONS,
  );
}

async function ledgerStatus(file: string): Promise<ToolResult> {
  // A read needs no lock: every write replaces the file in one rename, so a read sees a whole ledger.
  const state = await readState(file);
  const verdicts = state.claims.map((claim) => evaluateResearchLedger(claim, evidenceOf(state, claim.id)).finalVerdict);
  return text(`claims: ${state.claims.length}, evidence: ${state.evidence.length}, ${countLine(verdicts)}`);
}

/** The ids of the claims whose verdict is uncertain. A run without a ledger has none. */
export async function uncertainClaimIds(researchSessionID: string): Promise<string[]> {
  const state = await readState(researchLedgerPath(researchSessionID));
  return state.claims
    .filter((claim) => evaluateResearchLedger(claim, evidenceOf(state, claim.id)).finalVerdict === 'uncertain')
    .map((claim) => claim.id);
}

async function runOp(input: LedgerInput): Promise<ToolResult> {
  const file = researchLedgerPath(input.researchSessionID);
  switch (input.op) {
    case 'claim':
      return addClaim(file, input);
    case 'evidence':
      return addEvidence(file, input);
    case 'evaluate':
      return evaluateClaims(file, input.claimId);
    case 'status':
      return ledgerStatus(file);
  }
}

export const researchLedgerTool = {
  name: 'research_ledger',
  description:
    'Claim ledger of a research run; a verdict per claim: accepted, rejected or uncertain. ' +
    'Ops: claim, evidence, evaluate, status.',
  annotations: { readOnlyHint: false, destructiveHint: false },
  schema: researchLedgerSchema,
  handler: async (args: unknown): Promise<ToolResult> => {
    const parsed = researchLedgerInput.safeParse(args ?? {});
    if (!parsed.success) {
      return fail(
        `research_ledger: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
      );
    }
    try {
      return await runOp(parsed.data);
    } catch (err) {
      return fail(`research_ledger: ${err instanceof Error ? err.message : String(err)}`);
    }
  },
};
