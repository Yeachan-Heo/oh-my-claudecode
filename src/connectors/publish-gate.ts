/**
 * Publish gate: records a draft in the audit log when an owner consent file names the draft's channel and account.
 * It is a record and a consistency check, not enforcement. It does not evaluate the consent's scope or approval time,
 * cannot tell who wrote the consent file, and cannot stop a publish made with another tool. OMC never publishes.
 *
 * Audit fields (body, account, time, source map, stop conditions) follow loopx value-connectors (Apache-2.0),
 * docs/agent-reach-ops-source-map.md (publish record and content-ops drafting rules).
 */

import { Ajv } from 'ajv';

const ISO_TIME = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$';

const ajv = new Ajv({ allErrors: true });

const validateDraftSchema = ajv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['body', 'channel', 'account', 'sources', 'stop_conditions'],
  properties: {
    body: { type: 'string', minLength: 1 },
    channel: { type: 'string', minLength: 1 },
    account: { type: 'string', minLength: 1 },
    sources: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
    stop_conditions: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
  },
});

const validateConsentSchema = ajv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['approved_by', 'channel', 'account', 'scope', 'approved_at'],
  properties: {
    approved_by: { const: 'owner' },
    channel: { type: 'string', minLength: 1 },
    account: { type: 'string', minLength: 1 },
    scope: { type: 'string', minLength: 1 },
    approved_at: { type: 'string', pattern: ISO_TIME },
  },
});

export interface PublishDraft {
  body: string;
  channel: string;
  account: string;
  sources: string[];
  stop_conditions: string[];
}

export interface PublishConsent {
  approved_by: 'owner';
  channel: string;
  account: string;
  scope: string;
  approved_at: string;
}

export function parsePublishDraft(value: unknown): PublishDraft {
  if (!validateDraftSchema(value)) {
    throw new Error(`draft is invalid: ${ajv.errorsText(validateDraftSchema.errors, { dataVar: 'draft' })}`);
  }
  return value as PublishDraft;
}

export function parseConsent(value: unknown): PublishConsent {
  if (!validateConsentSchema(value)) {
    throw new Error(`consent is invalid: ${ajv.errorsText(validateConsentSchema.errors, { dataVar: 'consent' })}`);
  }
  return value as PublishConsent;
}

/** The text of the first mismatch between a draft and the consent scope, or null when the consent covers the draft. */
export function consentMismatch(draft: PublishDraft, consent: PublishConsent): string | null {
  if (draft.channel !== consent.channel) {
    return `consent covers channel ${consent.channel}, the draft names ${draft.channel}`;
  }
  if (draft.account !== consent.account) {
    return `consent covers account ${consent.account}, the draft names ${draft.account}`;
  }
  return null;
}
