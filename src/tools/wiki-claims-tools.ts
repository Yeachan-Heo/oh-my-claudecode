/**
 * Claim tools (OMC_WIKI_CLAIMS=1): wiki_evidence here; the claim, query, timeline, status and report tools are
 * added alongside it. Registered by wikiToolsFor(..., claims = true), so they exist only with the switch on.
 */

import { z } from 'zod';
import {
  attachEvidence,
  evidenceState,
  readEvidence,
  reconcileEvidence,
  type EvidenceAttachInput,
} from '../hooks/wiki/evidence.js';
import type { ToolDefinition } from './types.js';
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
  description: 'Evidence for wiki claims. attach records a file (its sha256, and a copy up to 1 MiB) or a reference (url, session, command, page) and returns its id. get returns the record and its state: ok, drift (the file changed since attach), missing, or not-hashed. reconcile lists drifted and missing files; with dryRun false it stores the current hashes.',
  schema: wikiEvidenceSchema,
  handler: async (args) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) return errorResult('Error in wiki evidence', resolved.error);
      const root = resolved.root;
      if (args.action === 'attach') {
        if (!args.kind) throw new Error('attach needs kind');
        const input: EvidenceAttachInput = {
          kind: args.kind,
          path: args.path,
          ref: args.ref,
          attribution: args.attribution,
          lines: args.lineFrom !== undefined && args.lineTo !== undefined ? { from: args.lineFrom, to: args.lineTo } : undefined,
          quote: args.quote,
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
      return jsonResult(reconcileEvidence(root, args.dryRun !== false));
    } catch (error) {
      return errorResult('Error in wiki evidence', error);
    }
  },
};

/** The claim tools of a server with OMC_WIKI_CLAIMS=1 (wikiToolsFor adds them). */
export const wikiClaimTools = [wikiEvidenceTool];
