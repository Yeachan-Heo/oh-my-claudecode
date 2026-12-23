/**
 * Ops brief: Markdown with claims and source URLs, built from evidence cards only.
 *
 * Ported from loopx value-connectors (Apache-2.0), file
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md (ops brief sections and stop conditions).
 * Cards whose boundary is private_needs_review or forbidden are left out: the brief never carries private material.
 */

import type { EvidenceCard } from './signal-card.js';

export const BRIEF_STOP_CONDITIONS = [
  'account boundary unclear',
  'source only supports metadata, not body quote',
  'post would repeat unverified platform drama',
] as const;

const BRIEFABLE_BOUNDARIES = new Set<string>(['public_no_login', 'logged_in_read']);

/** Card text on one line: every run of whitespace, line breaks included, becomes one space. */
function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function cardLine(card: EvidenceCard): string {
  const summary = flat(card.summary) === '' ? '' : ` ${flat(card.summary)}`;
  const source = card.url ? ` Source: ${flat(card.url)}` : '';
  return `- ${flat(card.title)} (score ${card.maturity_score}, ${card.boundary}, ${card.channel}).${summary}${source}`;
}

export function renderOpsBrief(date: string, cards: readonly EvidenceCard[]): string {
  // One source URL is one signal: only the last card naming it, the newest reading, goes into the brief.
  const lastByUrl = new Map<string, number>();
  cards.forEach((card, index) => {
    if (card.url) lastByUrl.set(card.url, index);
  });
  const newest = cards.filter((card, index) => !card.url || lastByUrl.get(card.url) === index);
  const briefable = newest.filter((card) => BRIEFABLE_BOUNDARIES.has(card.boundary));
  const mature = briefable.filter((card) => card.maturity_score >= 2).sort((a, b) => b.maturity_score - a.maturity_score);
  const weak = briefable.filter((card) => card.maturity_score <= 1);
  const section = (heading: string, rows: EvidenceCard[], empty: string): string[] => [
    `## ${heading}`,
    '',
    ...(rows.length === 0 ? [empty] : rows.map(cardLine)),
    '',
  ];
  return [
    `# Connector ops brief ${date}`,
    '',
    ...section('Mature signals (score 2-3)', mature, '- none'),
    ...section('Weak signals (monitor; do not draft from them)', weak, '- none'),
    '## Stop conditions',
    '',
    ...BRIEF_STOP_CONDITIONS.map((condition) => `- ${condition}`),
    '',
  ].join('\n');
}
