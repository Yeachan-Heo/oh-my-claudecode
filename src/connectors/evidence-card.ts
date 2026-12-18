/**
 * Evidence card `agent_reach_ops_signal_v0`: one compact, read-only record per source signal.
 *
 * Ported from loopx value-connectors (Apache-2.0), file
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md (card shape, `operation` must be `read`).
 * Cards are stored as JSON lines. Every card is validated before it is written and again when it is read.
 */

import { Ajv } from 'ajv';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { BOUNDARIES, type Boundary } from './routes.js';

/** The card name of the source-map shape; each JSON line is the object under this key. */
export const EVIDENCE_CARD_NAME = 'agent_reach_ops_signal_v0';

export const CARD_CHANNELS = ['github', 'web', 'rss', 'v2ex', 'bilibili', 'x', 'reddit', 'xiaohongshu', 'other'] as const;
export const CARD_CONFIDENCE = ['doctor_status', 'source_metadata', 'source_body_reviewed'] as const;

export type MaturityScore = 0 | 1 | 2 | 3;

export interface EvidenceCard {
  channel: (typeof CARD_CHANNELS)[number];
  backend: string;
  query: string;
  title: string;
  url: string | null;
  summary: string;
  boundary: Boundary;
  operation: 'read';
  observed_at: string;
  confidence: (typeof CARD_CONFIDENCE)[number];
  maturity_score: MaturityScore;
  maturity_reason: string;
}

const CARD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'channel',
    'backend',
    'query',
    'title',
    'url',
    'summary',
    'boundary',
    'operation',
    'observed_at',
    'confidence',
    'maturity_score',
    'maturity_reason',
  ],
  properties: {
    channel: { enum: [...CARD_CHANNELS] },
    backend: { type: 'string', minLength: 1 },
    query: { type: 'string' },
    title: { type: 'string' },
    url: { type: ['string', 'null'] },
    summary: { type: 'string' },
    boundary: { enum: [...BOUNDARIES] },
    operation: { const: 'read' },
    observed_at: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?(Z|[+-]\\d{2}:\\d{2})$' },
    confidence: { enum: [...CARD_CONFIDENCE] },
    maturity_score: { type: 'integer', minimum: 0, maximum: 3 },
    maturity_reason: { type: 'string' },
  },
} as const;

const validateCard = new Ajv({ allErrors: true }).compile(CARD_SCHEMA);

function describeError(error: { instancePath: string; message?: string; params: Record<string, unknown> }): string {
  const path = error.instancePath || '';
  if (typeof error.params.additionalProperty === 'string') {
    return `${path}/${error.params.additionalProperty} is not allowed`;
  }
  return `${path || '/'} ${error.message ?? 'is invalid'}`;
}

/** The schema violations of a value as text, one per entry; an empty list when the value is a valid card. */
export function evidenceCardErrors(value: unknown): string[] {
  if (validateCard(value)) return [];
  return (validateCard.errors ?? []).map(describeError);
}

/** The value as a card, or an Error that names the location and every violation. */
export function parseEvidenceCard(value: unknown, where: string): EvidenceCard {
  const errors = evidenceCardErrors(value);
  if (errors.length > 0) throw new Error(`${where}: ${errors.join('; ')}`);
  return value as EvidenceCard;
}

/**
 * Appends cards to a JSON-lines file. Every card is validated first: one invalid card throws and nothing is written.
 * The file is created with owner-only permissions.
 */
export function appendEvidenceCards(file: string, cards: readonly unknown[]): number {
  const valid = cards.map((card, index) => parseEvidenceCard(card, `card ${index + 1}`));
  if (valid.length === 0) return 0;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, valid.map((card) => `${JSON.stringify(card)}\n`).join(''), { mode: 0o600 });
  return valid.length;
}

/** The cards of a JSON-lines file, in file order. A line that is not a valid card throws, with its line number. */
export function readEvidenceCards(file: string): EvidenceCard[] {
  const cards: EvidenceCard[] = [];
  readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      if (line.trim() === '') return;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        throw new Error(`${file}:${index + 1}: line is not a JSON object`);
      }
      cards.push(parseEvidenceCard(value, `${file}:${index + 1}`));
    });
  return cards;
}
