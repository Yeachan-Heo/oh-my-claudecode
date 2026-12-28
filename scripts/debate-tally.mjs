#!/usr/bin/env node
// Tally the verdicts of a debate panel for the debate skill.
// Rules re-expressed from claude-octopus council-verdicts/SKILL.md (MIT):
// verdict counting, quorum, and panel independence. Written for OMC; no text copied.
//
// Usage: node scripts/debate-tally.mjs <seats.json>
// seats.json: [{ "seat": "a", "provider": "codex", "verdict": "APPROVE" }, ...]
//
// Usage: node scripts/debate-tally.mjs --summary <summary.json>
// summary.json: the summary of a council debate or panel run. Each seat with an answer file contributes the verdict of
// the last VERDICT: line of that answer; a missing or malformed line is ABSTAIN and an answer without a line adds a
// warning. A blind seat (seats[].blind true) does not vote and its answer is not read. A non-empty vetoes[] keeps the
// recommendation from being act or act-with-note. A veto role with verdict none in ratified[] is a warning. The result adds a tally
// line, a recommendation and the strongest dissenting sentence, quoted verbatim.
// The verdict never changes code.
//
// stdout: JSON result. Exit: 0 ok, 1 no_quorum (or an invalid council summary), 2 input error,
// 3 invalid_panel, 4 unverified_panel.

import { readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verdictWordOf } from './lib/council/verdict.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

// A panel seat gives APPROVE, COMMENT or REJECT; a debate seat also gives ABSTAIN or REVISE. COMMENT is a counted vote
// that is not an approval. The tally line shows COMMENT and REVISE only when a seat gave them.
export const VERDICTS = ['APPROVE', 'COMMENT', 'REJECT', 'ABSTAIN', 'REVISE'];
const OPTIONAL_VERDICTS = new Set(['COMMENT', 'REVISE']);

// Model family by provider CLI name. Cursor and muse are absent on purpose:
// the CLI name does not show which model vendor answers (skills/arena/SKILL.md).
export const FAMILY_BY_PROVIDER = {
  claude: 'anthropic',
  codex: 'openai',
  gemini: 'google',
  antigravity: 'google',
  grok: 'xai',
};

const STATUS_EXIT = { ok: 0, no_quorum: 1, invalid_panel: 3, unverified_panel: 4 };

// A council summary that is not the output of a debate or council run.
export class InvalidSummary extends Error {}

function readSeat(seat, index) {
  if (!seat || typeof seat !== 'object' || typeof seat.seat !== 'string' || seat.seat.trim() === ''
    || typeof seat.provider !== 'string' || seat.provider.trim() === '') {
    throw new TypeError(`seats[${index}] needs a non-empty string "seat" and "provider"`);
  }
  const provider = seat.provider.trim().toLowerCase();
  const verdict = typeof seat.verdict === 'string' ? seat.verdict.trim().toUpperCase() : '';
  const malformed = !VERDICTS.includes(verdict);
  return {
    seat: seat.seat.trim(),
    provider,
    family: Object.hasOwn(FAMILY_BY_PROVIDER, provider) ? FAMILY_BY_PROVIDER[provider] : null,
    verdict: malformed ? 'ABSTAIN' : verdict,
    malformed,
  };
}

// A malformed or missing verdict counts as ABSTAIN. Quorum: at least two
// non-ABSTAIN votes and at least half of the seats. Status: no_quorum, then
// unverified_panel when a voter's family is unknown, then invalid_panel when
// the voters come from fewer than two families, else ok. A repeated seat or provider is an input error (exit 2); a
// council summary passes oneSeatPerProvider false, because a panel seats one provider under several personas.
export function tallyDebate(seats, { oneSeatPerProvider = true } = {}) {
  if (!Array.isArray(seats) || seats.length === 0) {
    throw new TypeError('seats file must hold a non-empty array of seats');
  }
  const entries = seats.map(readSeat);
  const seenSeats = new Set();
  const seenProviders = new Set();
  for (const entry of entries) {
    if (seenSeats.has(entry.seat)) throw new TypeError(`seat "${entry.seat}" appears more than once`);
    if (oneSeatPerProvider && seenProviders.has(entry.provider)) throw new TypeError(`provider "${entry.provider}" appears more than once; each provider takes one seat`);
    seenSeats.add(entry.seat);
    seenProviders.add(entry.provider);
  }

  const counts = Object.fromEntries(VERDICTS.map((verdict) => [verdict, 0]));
  for (const entry of entries) counts[entry.verdict] += 1;

  const voters = entries.filter((entry) => entry.verdict !== 'ABSTAIN');
  const quorumNeeded = { votes: 2, seats: Math.ceil(entries.length / 2) };
  const quorumMet = voters.length >= quorumNeeded.votes && voters.length >= quorumNeeded.seats;

  const vendors = [...new Set(voters.map((entry) => entry.family).filter(Boolean))].sort();
  const unknownVendor = [...new Set(voters.filter((entry) => !entry.family).map((entry) => entry.provider))].sort();

  let status = 'ok';
  if (!quorumMet) status = 'no_quorum';
  else if (unknownVendor.length > 0) status = 'unverified_panel';
  else if (vendors.length < 2) status = 'invalid_panel';

  const warnings = voters.length > 0 && vendors.length === 1
    ? [`all voters come from one model family (${vendors[0]}): the panel is not independent`]
    : [];

  return {
    counts,
    voting: voters.length,
    quorum: { met: quorumMet, needed: quorumNeeded },
    vendors,
    unknownVendor,
    status,
    warnings,
    seats: entries,
  };
}

// An answer file inside the run directory, read through its real path; null when the file is missing. A path that
// leaves the run directory, lexically or through a symlink, is an input error and is never read.
function readAnswer(runDir, answer) {
  const path = resolve(runDir, answer);
  const inside = relative(runDir, path);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
    throw new TypeError(`answer path leaves the run directory: ${answer}`);
  }
  let real;
  try {
    real = realpathSync(path);
  } catch {
    return null;
  }
  const realInside = relative(realpathSync(runDir), real);
  if (realInside === '' || realInside.startsWith('..') || isAbsolute(realInside)) {
    throw new TypeError(`answer path leaves the run directory through a link: ${answer}`);
  }
  try {
    return readFileSync(real, 'utf8');
  } catch {
    return null;
  }
}

function checkSummary(summary) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    throw new InvalidSummary('Invalid council summary: expected a JSON object');
  }
  const missing = [];
  for (const key of ['command', 'run_id', 'status']) {
    if (typeof summary[key] !== 'string' || summary[key] === '') missing.push(key);
  }
  if (!summary.quorum || typeof summary.quorum !== 'object' || typeof summary.quorum.met !== 'boolean') missing.push('quorum.met');
  if (!Array.isArray(summary.seats) || summary.seats.length === 0) missing.push('seats');
  if (missing.length > 0) {
    throw new InvalidSummary(`Invalid council summary: missing or malformed ${missing.join(', ')}`);
  }
}

// Recommendation from the counts. A unanimous APPROVE acts; an APPROVE majority with dissent acts with a note; a
// REJECT majority does not act; anything else is inconclusive and the debate should run again. COMMENT and REVISE are
// votes that did not approve, so they count as dissent.
export function recommend(counts, voting, quorumMet) {
  if (!quorumMet || voting === 0) return 'inconclusive';
  if (counts.APPROVE === voting) return 'act';
  if (counts.APPROVE * 2 > voting) return 'act-with-note';
  if (counts.REJECT * 2 > voting) return 'do-not-act';
  return 'inconclusive';
}

// The prose sentences of an answer, one list per line: a line that verdictWordOf reads as a VERDICT line is skipped (the
// same rule as the panel ratification), and so are the lines inside a fenced code block. Lines are never joined.
function proseSentences(text) {
  const sentences = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || verdictWordOf(line) !== '') continue;
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      const trimmed = sentence.trim();
      if (trimmed !== '') sentences.push(trimmed);
    }
  }
  return sentences;
}

// The longest sentence, verbatim, of the answers of the seats that dissent from the recommendation's verdict.
function strongestDissent(recommendation, seats, texts) {
  const majority = { act: 'APPROVE', 'act-with-note': 'APPROVE', 'do-not-act': 'REJECT' }[recommendation];
  if (!majority) return null;
  const sentences = seats
    .filter((seat) => seat.verdict !== 'ABSTAIN' && seat.verdict !== majority)
    .flatMap((seat) => proseSentences(texts.get(seat.seat) ?? ''));
  if (sentences.length === 0) return null;
  return sentences.reduce((longest, sentence) => (sentence.length > longest.length ? sentence : longest));
}

// The tally of a debate or council run summary. runDir is the directory that holds summary.json.
export function tallyDebateSummary(summary, runDir) {
  checkSummary(summary);
  const texts = new Map();
  const unparsed = [];
  const blind = [];
  const seats = summary.seats.map((seat, index) => {
    if (!seat || typeof seat !== 'object' || typeof seat.seat !== 'string' || typeof seat.provider !== 'string') {
      throw new InvalidSummary(`Invalid council summary: seats[${index}] needs "seat" and "provider"`);
    }
    // A blind seat does not vote: its answer is not read, so none of its sentences is quoted.
    if (seat.blind === true) {
      blind.push(seat.seat);
      texts.set(seat.seat, null);
      return { seat: seat.seat, provider: seat.provider, verdict: '' };
    }
    const text = typeof seat.answer === 'string' ? readAnswer(runDir, seat.answer) : null;
    texts.set(seat.seat, text);
    const verdict = text === null ? '' : verdictWordOf(text);
    if (text !== null && verdict === '') unparsed.push(seat.seat);
    return { seat: seat.seat, provider: seat.provider, verdict };
  });

  const tally = tallyDebate(seats, { oneSeatPerProvider: false });
  const quorumMet = summary.quorum.met === true;
  const status = quorumMet ? tally.status : 'no_quorum';
  // A veto in vetoes[] keeps act and act-with-note out of the result. A veto role whose ratification gave no usable verdict
  // (none, or a word outside approve, comment and reject) is only a warning.
  const vetoes = Array.isArray(summary.vetoes) ? summary.vetoes : [];
  const usableVerdicts = new Set(['approve', 'comment', 'reject']);
  const unratified = (Array.isArray(summary.ratified) ? summary.ratified : []).filter((entry) => (
    entry && entry.chair !== true && entry.blind !== true && !usableVerdicts.has(entry.verdict)
  ));
  // Only a tally with quorum from known families, at least two of them, supports a recommendation.
  const counted = recommend(tally.counts, tally.voting, status === 'ok');
  const recommendation = vetoes.length > 0 && (counted === 'act' || counted === 'act-with-note') ? 'inconclusive' : counted;
  const line = VERDICTS.filter((verdict) => !OPTIONAL_VERDICTS.has(verdict) || tally.counts[verdict] > 0)
    .map((verdict) => `${verdict} ${tally.counts[verdict]}`)
    .join(', ');
  const warnings = [
    ...tally.warnings,
    ...unparsed.map((seat) => `seat ${seat}: the answer has no parsable VERDICT line; counted as ABSTAIN`),
    ...blind.map((seat) => `seat ${seat}: blind; its vote is not counted`),
    ...vetoes.map((veto) => `veto by seat ${veto.seat} (${veto.persona}): ${veto.reason}`),
    ...unratified.map((entry) => `veto role seat ${entry.seat} (${entry.persona}) gave no usable verdict in the ratification: ${entry.verdict}`),
  ];
  if (vetoes.length > 0) warnings.push('a veto blocks act and act-with-note');
  return {
    ...tally,
    status,
    warnings,
    line,
    recommendation,
    strongest_dissent: strongestDissent(recommendation, tally.seats, texts),
    vetoes,
    unratified,
    run_id: summary.run_id,
    run_status: summary.status,
    depth: typeof summary.depth === 'string' ? summary.depth : null,
  };
}

function report(result) {
  for (const warning of result.warnings) process.stderr.write(`debate-tally: warning: ${warning}\n`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return STATUS_EXIT[result.status];
}

function main(argv) {
  if (argv[0] === '--summary') {
    const [file, ...rest] = argv.slice(1);
    if (!file || rest.length > 0) {
      process.stderr.write('usage: node scripts/debate-tally.mjs --summary <summary.json>\n');
      return 2;
    }
    let result;
    try {
      result = tallyDebateSummary(JSON.parse(readFileSync(file, 'utf8')), dirname(resolve(file)));
    } catch (error) {
      process.stderr.write(`debate-tally: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof InvalidSummary ? 1 : 2;
    }
    return report(result);
  }

  const [file, ...rest] = argv;
  if (!file || rest.length > 0) {
    process.stderr.write('usage: node scripts/debate-tally.mjs <seats.json>\n');
    return 2;
  }
  let result;
  try {
    result = tallyDebate(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    process.stderr.write(`debate-tally: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  return report(result);
}

// Both sides are realpath'd: Node gives the main module its real path, while argv[1] keeps a symlink the user started it by.
function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = main(process.argv.slice(2));
}
