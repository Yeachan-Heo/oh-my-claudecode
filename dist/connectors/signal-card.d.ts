/**
 * Evidence card `agent_reach_ops_signal_v0`: one compact, read-only record per source signal.
 *
 * Ported from loopx value-connectors (Apache-2.0), file
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md (card shape, `operation` must be `read`).
 * Cards are stored as JSON lines. Every card is validated before it is written and again when it is read.
 */
import { type Boundary } from './routes.js';
export declare const CARD_CHANNELS: readonly ["github", "web", "rss", "v2ex", "bilibili", "x", "reddit", "xiaohongshu", "other"];
export declare const CARD_CONFIDENCE: readonly ["doctor_status", "source_metadata", "source_body_reviewed"];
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
/** The schema violations of a value as text, one per entry; an empty list when the value is a valid card. */
export declare function evidenceCardErrors(value: unknown): string[];
/** The value as a card, or an Error that names the location and every violation. */
export declare function parseEvidenceCard(value: unknown, where: string): EvidenceCard;
/**
 * Appends cards to a JSON-lines file. Every card is validated first: one invalid card throws and nothing is written.
 * The file is created with owner-only permissions.
 */
export declare function appendEvidenceCards(file: string, cards: readonly unknown[]): number;
/** The cards of a JSON-lines file, in file order. A line that is not a valid card throws, with its line number. */
export declare function readEvidenceCards(file: string): EvidenceCard[];
