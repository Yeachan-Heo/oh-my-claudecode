#!/usr/bin/env node
// Tally the verdicts of a debate panel for the debate skill.
// Rules re-expressed from claude-octopus council-verdicts/SKILL.md (MIT):
// verdict counting, quorum, and panel independence. Written for OMC; no text copied.
//
// Usage: node scripts/debate-tally.mjs <seats.json>
// seats.json: [{ "seat": "a", "provider": "codex", "verdict": "APPROVE" }, ...]
// stdout: JSON result. Exit: 0 ok, 1 no_quorum, 2 input error,
// 3 invalid_panel, 4 unverified_panel.

import { readFileSync, realpathSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

export const VERDICTS = ['APPROVE', 'REJECT', 'ABSTAIN', 'REVISE'];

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
// the voters come from fewer than two families, else ok. A repeated seat or provider is an input error (exit 2).
export function tallyDebate(seats) {
  if (!Array.isArray(seats) || seats.length === 0) {
    throw new TypeError('seats file must hold a non-empty array of seats');
  }
  const entries = seats.map(readSeat);
  const seenSeats = new Set();
  const seenProviders = new Set();
  for (const entry of entries) {
    if (seenSeats.has(entry.seat)) throw new TypeError(`seat "${entry.seat}" appears more than once`);
    if (seenProviders.has(entry.provider)) throw new TypeError(`provider "${entry.provider}" appears more than once; each provider takes one seat`);
    seenSeats.add(entry.seat);
    seenProviders.add(entry.provider);
  }

  const counts = { APPROVE: 0, REJECT: 0, ABSTAIN: 0, REVISE: 0 };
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

  return {
    counts,
    voting: voters.length,
    quorum: { met: quorumMet, needed: quorumNeeded },
    vendors,
    unknownVendor,
    status,
    seats: entries,
  };
}

function main(argv) {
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
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return STATUS_EXIT[result.status];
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
