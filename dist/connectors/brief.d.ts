/**
 * Ops brief: Markdown with claims and source URLs, built from evidence cards only.
 *
 * Ported from loopx value-connectors (Apache-2.0), file
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md (ops brief sections and stop conditions).
 * Cards whose boundary is private_needs_review or forbidden are left out: the brief never carries private material.
 */
import type { EvidenceCard } from './signal-card.js';
export declare const BRIEF_STOP_CONDITIONS: readonly ["account boundary unclear", "source only supports metadata, not body quote", "post would repeat unverified platform drama"];
export declare function renderOpsBrief(date: string, cards: readonly EvidenceCard[]): string;
