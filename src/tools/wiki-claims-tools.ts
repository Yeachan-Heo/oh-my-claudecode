/**
 * Claim tools (OMC_WIKI_CLAIMS=1): wiki_evidence here; the claim, query, timeline, status and report tools are
 * added alongside it. Registered by wikiToolsFor(..., claims = true), so they exist only with the switch on.
 * The calls that write ask memoryWriteRefusal first: wiki_evidence with any action but get and a dry reconcile (an unknown action too),
 * wiki_claim with any action but get, and wiki_lint with writeReports. These are the calls isMemoryWriteCall in http-invoke.ts lists.
 */

import { z } from 'zod';
import { maskForStorage } from '../../scripts/lib/tool-output-redact.mjs';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { runClaimWrite, type ClaimWriteInput } from '../hooks/wiki/claims.js';
import { claimTimeline, claimView, searchClaims } from '../hooks/wiki/claims-query.js';
import { listClaims, readClaim } from '../hooks/wiki/claims.js';
import { lintWiki } from '../hooks/wiki/lint.js';
import { renderLintReport, writeLintReport } from '../hooks/wiki/lint-report.js';
import {
  attachEvidence,
  evidenceState,
  listEvidence,
  readEvidence,
  reconcileEvidence,
  type EvidenceAttachInput,
} from '../hooks/wiki/wiki-evidence.js';
import { readOntology } from '../hooks/wiki/ontology.js';
import { getWikiDir, listPages } from '../hooks/wiki/storage.js';
import { approvableOf } from '../features/memory/approvable.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import type { ToolDefinition } from './types.js';
import { approveWithSign } from './memory-tools.js';
import { resolveWikiRoot } from './wiki-root.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function jsonResult(value: unknown): ToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function errorResult(prefix: string, error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text' as const, text: `${prefix}: ${message}` }], isError: true };
}

const wikiEvidenceSchema = {
  action: z.enum(['attach', 'get', 'reconcile']).describe('attach: record a file or a reference; get: one record with its state; reconcile: files that drifted or went missing'),
  id: z.string().max(128).optional().describe('get: evidence id'),
  kind: z.enum(['file', 'url', 'session', 'command', 'page']).optional().describe('attach: kind of evidence'),
  path: z.string().max(500).optional().describe('attach, file: path relative to the project root'),
  ref: z.string().max(2000).optional().describe('attach, other kinds: what the evidence refers to'),
  attribution: z.string().max(200).optional().describe('attach: who said or wrote it'),
  lineFrom: z.number().int().min(1).optional().describe('attach: first line of the quote'),
  lineTo: z.number().int().min(1).optional().describe('attach: last line of the quote'),
  quote: z.string().max(2000).optional().describe('attach: quote from the source'),
  weight: z.number().min(0).max(1).optional().describe('attach: how much the source counts'),
  confidence: z.enum(['high', 'medium', 'low']).optional().describe('attach: confidence in the source'),
  privacyTier: z.enum(['public', 'internal', 'private']).optional().describe('attach: privacy of the source (default internal)'),
  dryRun: z.boolean().optional().describe('reconcile: report only and change nothing (default true)'),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

/** wiki_evidence: attach a source to a claim, read it back with its state, or find files that changed. */
export const wikiEvidenceTool: ToolDefinition<typeof wikiEvidenceSchema> = {
  name: 'wiki_evidence',
  description: 'Evidence for wiki claims. attach records a file (its sha256, and a copy up to 1 MiB) or a reference (url, session, command, page) and returns its id. get returns the record and its state: ok, drift (the file changed since attach), missing, or not-hashed. reconcile lists drifted and missing files; with dryRun false it stores the current hashes and overwrites the saved copies.',
  schema: wikiEvidenceSchema,
  handler: async (args) => {
    // get and a dry reconcile only read. Attach, a reconcile that stores hashes, and any action the schema does not name write.
    const reads = args.action === 'get' || (args.action === 'reconcile' && args.dryRun !== false);
    if (!reads) {
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    }
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) return errorResult('Error in wiki evidence', resolved.error);
      const root = resolved.root;
      if (args.action === 'attach') {
        if (!args.kind) throw new Error('attach needs kind');
        const input: EvidenceAttachInput = {
          kind: args.kind,
          path: args.path,
          ref: maskForStorage(args.ref),
          attribution: maskForStorage(args.attribution),
          lines: args.lineFrom !== undefined && args.lineTo !== undefined ? { from: args.lineFrom, to: args.lineTo } : undefined,
          quote: maskForStorage(args.quote),
          weight: args.weight,
          confidence: args.confidence,
          privacyTier: args.privacyTier,
        };
        return jsonResult(attachEvidence(root, input));
      }
      if (args.action === 'get') {
        if (!args.id) throw new Error('get needs id');
        const descriptor = readEvidence(root, args.id);
        if (!descriptor) throw new Error(`evidence not found: ${args.id}`);
        return jsonResult({ ...descriptor, state: evidenceState(root, descriptor).state });
      }
      if (args.action !== 'reconcile') throw new Error(`unknown action: ${String(args.action)}`);
      return jsonResult(reconcileEvidence(root, args.dryRun !== false));
    } catch (error) {
      return errorResult('Error in wiki evidence', error);
    }
  },
};

const wikiClaimSchema = {
  action: z.enum(['add', 'annotate', 'correct', 'withdraw', 'get']).describe('add: a new claim; annotate: a claim that reaffirms, updates or contradicts another; correct: replace a claim; withdraw: stop serving a claim; get: read a claim with the state of its evidence'),
  requestId: z.string().max(128).optional().describe('Required for add, annotate, correct and withdraw; a repeat returns the same receipt'),
  id: z.string().max(128).optional().describe('annotate, correct, withdraw, get: the claim id'),
  subject: z.string().max(200).optional().describe('add: filename or slug of the wiki page the claim is about'),
  text: z.string().max(2000).optional().describe('add, annotate, correct: the statement'),
  claimKind: z.string().max(40).optional().describe('add: kind from the ontology (default kinds: fact, decision, preference, constraint, hypothesis, event, task, relation)'),
  assertionOrigin: z.enum(['source', 'user_belief', 'agent_inference']).optional().describe('add: where the statement comes from'),
  attribution: z.string().max(200).optional().describe('add: who said it'),
  confidence: z.enum(['high', 'medium', 'low']).optional().describe('add: confidence in the statement'),
  occurredAt: z.string().max(40).optional().describe('add: when the event happened (ISO)'),
  dueAt: z.string().max(40).optional().describe('add: when the task is due (ISO)'),
  validFrom: z.string().max(40).optional().describe('add: start of validity (ISO)'),
  validUntil: z.string().max(40).optional().describe('add: end of validity (ISO)'),
  expiresAt: z.string().max(40).optional().describe('add: when the claim should be checked again (ISO)'),
  evidence: z.array(z.string().max(128)).max(20).optional().describe('Evidence ids from wiki_evidence attach; add and annotate need at least one'),
  to: z.string().max(200).optional().describe('add, relation: the page the relation points to'),
  relationType: z.string().max(60).optional().describe('add, relation: relation type from the SCHEMA.md Relations table'),
  relation: z.enum(['reaffirms', 'updates', 'contradicts']).optional().describe('annotate: how the new claim relates to the old one'),
  recallSummary: z.string().max(500).optional().describe('add: short text for recall'),
  recallTriggers: z.array(z.string().max(100)).max(20).optional().describe('add: words that make the claim relevant'),
  recallImportance: z.number().min(0).max(5).optional().describe('add: importance for recall, 0 to 5'),
  recallProjects: z.array(z.string().max(100)).max(20).optional().describe('add: projects the claim belongs to'),
  expectedRevision: z.number().int().min(1).optional().describe('correct, withdraw: revision the claim must be at; annotate: optional'),
  expectedOntologyFingerprint: z.string().max(80).optional().describe('Required while ontology.json exists: its fingerprint from wiki_status'),
  reason: z.string().max(500).optional().describe('Why the change is made; kept in the receipt'),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

type WikiClaimArgs = z.infer<z.ZodObject<typeof wikiClaimSchema>>;

function claimWriteInput(args: WikiClaimArgs, requestId: string): ClaimWriteInput {
  return {
    action: args.action as ClaimWriteInput['action'],
    requestId,
    id: args.id,
    subject: args.subject,
    text: maskForStorage(args.text),
    claimKind: args.claimKind,
    assertionOrigin: args.assertionOrigin,
    attribution: maskForStorage(args.attribution),
    confidence: args.confidence,
    occurredAt: args.occurredAt,
    dueAt: args.dueAt,
    validFrom: args.validFrom,
    validUntil: args.validUntil,
    expiresAt: args.expiresAt,
    evidence: args.evidence,
    to: args.to,
    relationType: args.relationType,
    relation: args.relation,
    recallSummary: maskForStorage(args.recallSummary),
    recallTriggers: args.recallTriggers?.map(trigger => maskForStorage(trigger)),
    recallImportance: args.recallImportance,
    recallProjects: args.recallProjects,
    expectedRevision: args.expectedRevision,
    expectedOntologyFingerprint: args.expectedOntologyFingerprint,
    reason: maskForStorage(args.reason),
  };
}

const CLAIM_WRITE_ACTIONS: ReadonlySet<string> = new Set(['add', 'annotate', 'correct', 'withdraw']);

/** wiki_claim: write a claim (add, annotate, correct, withdraw) or read one (get). */
export const wikiClaimTool: ToolDefinition<typeof wikiClaimSchema> = {
  name: 'wiki_claim',
  description: 'A statement about a wiki page, backed by evidence from wiki_evidence. add writes a claim (it refuses a claim without evidence, and returns reuse:<id> instead of a duplicate). annotate adds a claim that reaffirms, updates or contradicts another; contradicts keeps both active. correct replaces a claim and marks the old one superseded. withdraw stops serving a claim. get returns a claim with the state of its evidence. Writes need expectedRevision (correct, withdraw) and a requestId; a repeat returns the same receipt.',
  schema: wikiClaimSchema,
  handler: async (args) => {
    if (args.action !== 'get') {
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    }
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) return errorResult('Error in wiki claim', resolved.error);
      const root = resolved.root;
      if (args.action === 'get') {
        if (!args.id) throw new Error('get needs id');
        const view = claimView(root, args.id);
        if (!view) throw new Error(`claim not found: ${args.id}`);
        return jsonResult(view);
      }
      if (!CLAIM_WRITE_ACTIONS.has(args.action)) throw new Error(`unknown action: ${String(args.action)}`);
      if (!args.requestId) throw new Error(`${args.action} needs requestId`);
      // With the memory switch the receipt names the wiki it wrote to, and the consent of each claim the write added.
      const before = memorySwitch('memory', process.env) ? new Set(listClaims(root).map(claim => claim.frontmatter.id)) : null;
      const outcome = runClaimWrite(root, claimWriteInput(args, args.requestId));
      if (outcome.status === 'reused') return { content: [{ type: 'text' as const, text: `reuse:${outcome.id}` }] };
      if (before === null) return jsonResult(outcome.receipt);
      if (outcome.status === 'replayed') return jsonResult({ ...outcome.receipt, place: getWikiDir(root) });
      const added = outcome.receipt.claimIds.flatMap((claimId) => {
        const claim = readClaim(root, claimId);
        return claim !== null && claim.frontmatter.lifecycle === 'active' && !before.has(claimId) ? [claim] : [];
      });
      const consent = added.length === 0 ? null : approveWithSign(root, added.map(claim => approvableOf({ kind: 'claim', claim })));
      return jsonResult({
        ...outcome.receipt,
        place: getWikiDir(root),
        ...(consent === null ? {} : { approved: consent.approved, ...(consent.approvalError === undefined ? {} : { approvalError: consent.approvalError }) }),
      });
    } catch (error) {
      return errorResult('Error in wiki claim', error);
    }
  },
};

const wikiClaimsSchema = {
  query: z.string().max(500).describe('Words to look for; every word must match'),
  mode: z.enum(['auto', 'raw-claim', 'source-evidence', 'find-person', 'route-question']).optional().describe('auto (default): statements or evidence; raw-claim: statements; source-evidence: evidence; find-person: attribution on a person page; route-question: subjects with hit counts only'),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

/** wiki_claims: search the active claims. Each hit names the claim and the evidence it rests on. */
export const wikiClaimsTool: ToolDefinition<typeof wikiClaimsSchema> = {
  name: 'wiki_claims',
  description: 'Search the active wiki claims. Each hit has matchedClaimId, the subject page and evidenceSourceIds. route-question returns only the subjects with their hit counts.',
  schema: wikiClaimsSchema,
  handler: async (args) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) return errorResult('Error searching wiki claims', resolved.error);
      return jsonResult(searchClaims(resolved.root, args.query, args.mode ?? 'auto'));
    } catch (error) {
      return errorResult('Error searching wiki claims', error);
    }
  },
};

const wikiStatusSchema = {
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

/** wiki_status: the ontology fingerprint, the counts of pages, claims and evidence, and the evidence that drifted. */
export const wikiStatusTool: ToolDefinition<typeof wikiStatusSchema> = {
  name: 'wiki_status',
  description: 'Wiki state: the fingerprint of ontology.json (null without the file; writes name it while the file exists), the counts of pages, claims and evidence, and the evidence whose file drifted or went missing.',
  schema: wikiStatusSchema,
  handler: async (args) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) return errorResult('Error reading wiki status', resolved.error);
      const root = resolved.root;
      const ontology = readOntology(root);
      const claims = listClaims(root);
      const evidence = listEvidence(root);
      const drift = evidence.flatMap(descriptor => {
        const { state } = evidenceState(root, descriptor);
        return state === 'drift' || state === 'missing' ? [{ id: descriptor.id, state }] : [];
      });
      return jsonResult({
        ontology: { present: ontology !== null, fingerprint: ontology?.fingerprint ?? null },
        pages: listPages(root).length,
        claims: {
          total: claims.length,
          active: claims.filter(claim => claim.frontmatter.lifecycle === 'active').length,
        },
        evidence: evidence.length,
        drift,
      });
    } catch (error) {
      return errorResult('Error reading wiki status', error);
    }
  },
};

const wikiLintReportSchema = {
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  writeReports: z.boolean().optional().describe('Also write the report to .omc/wiki/reports/lint.md (default false)'),
};

/**
 * wiki_lint of a server with OMC_WIKI_CLAIMS=1: the same checks, with the claim checks, and writeReports.
 * wikiToolsFor puts it in place of the plain wiki_lint.
 */
export const wikiLintReportTool: ToolDefinition<typeof wikiLintReportSchema> = {
  name: 'wiki_lint',
  description: 'Run health checks on the wiki: orphan pages, stale content, broken cross-references, oversized pages, structural contradictions, and the claim checks claim-contradiction, claim-health and privacy-review. writeReports true also writes the report to .omc/wiki/reports/lint.md.',
  schema: wikiLintReportSchema,
  handler: async (args) => {
    if (args.writeReports === true) {
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    }
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) return errorResult('Error linting wiki', resolved.error);
      const report = lintWiki(resolved.root);
      const text = renderLintReport(report, new Date().toISOString());
      if (args.writeReports !== true) return { content: [{ type: 'text' as const, text }] };
      writeLintReport(resolved.root, report);
      return { content: [{ type: 'text' as const, text: `${text}\nReport written to .omc/wiki/reports/lint.md` }] };
    } catch (error) {
      return errorResult('Error linting wiki', error);
    }
  },
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

const wikiTimelineSchema = {
  field: z.enum(['occurred_at', 'recorded_at', 'updated_at', 'due_at']).describe('Date axis of the claims'),
  from: z.string().max(10).optional().describe('First day, YYYY-MM-DD (inclusive)'),
  to: z.string().max(10).optional().describe('Last day, YYYY-MM-DD (inclusive)'),
  mode: z.enum(['day', 'last_seen']).describe('day: one group per day; last_seen: one row per claim, in date order'),
  groupBy: z.enum(['source']).optional().describe('source: group the rows by the first evidence of each claim'),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

/** wiki_timeline: the active claims on a date axis. A different axis from wiki_graph timeline, which uses relation dates. */
export const wikiTimelineTool: ToolDefinition<typeof wikiTimelineSchema> = {
  name: 'wiki_timeline',
  description: 'Active wiki claims on a date axis: occurred_at, recorded_at, updated_at or due_at. Filter with from and to (YYYY-MM-DD). mode day groups by day; last_seen lists one row per claim; groupBy source groups by the first evidence.',
  schema: wikiTimelineSchema,
  handler: async (args) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) return errorResult('Error reading wiki timeline', resolved.error);
      for (const day of [args.from, args.to]) {
        if (day !== undefined && !DAY.test(day)) throw new Error(`not a day, use YYYY-MM-DD: ${day}`);
      }
      return jsonResult(claimTimeline(resolved.root, {
        field: args.field,
        from: args.from,
        to: args.to,
        mode: args.mode,
        groupBy: args.groupBy,
      }));
    } catch (error) {
      return errorResult('Error reading wiki timeline', error);
    }
  },
};

/** The claim tools of a server with OMC_WIKI_CLAIMS=1 (wikiToolsFor adds them). */
export const wikiClaimTools = [wikiEvidenceTool, wikiClaimTool, wikiClaimsTool, wikiStatusTool, wikiTimelineTool];
