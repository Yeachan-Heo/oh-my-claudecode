/**
 * omc consent: grant, list and revoke standing consents (src/lib/standing-consents.ts).
 *
 * A grant is the user's approval given in a terminal: stdin must be a TTY, and the user types "yes" to confirm.
 * The model cannot grant one from a pipe, and the PreToolUse hook refuses Bash calls of `omc consent grant`.
 */

import { createInterface } from 'readline/promises';
import {
  consentSubject,
  grantConsent,
  listConsents,
  projectRootOf,
  revokeConsent,
  type ConsentListEntry,
} from '../../lib/standing-consents.js';

export interface ConsentGrantOptions {
  bash?: string;
  maxUses?: string;
  ttl?: string;
  global?: boolean;
}

export interface ConsentIo {
  cwd: string;
  now: Date;
  stdinIsTTY: boolean;
  confirm: (question: string) => Promise<string>;
  print: (line: string) => void;
  printError: (line: string) => void;
}

export function defaultConsentIo(): ConsentIo {
  return {
    cwd: process.cwd(),
    now: new Date(),
    stdinIsTTY: process.stdin.isTTY === true,
    confirm: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    print: (line) => console.log(line),
    printError: (line) => console.error(line),
  };
}

const DURATION = /^(\d+)([smhd])$/;
const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

// A term such as 2h, 30m, 90s or 1d. Null when the text is not a positive count with a unit.
function parseTtlMs(text: string): number | null {
  const match = DURATION.exec(text);
  if (!match) return null;
  const amount = Number(match[1]);
  if (amount < 1) return null;
  return amount * UNIT_MS[match[2]];
}

function parseMaxUses(text: string | undefined): number | null {
  if (text === undefined) return 1;
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return value >= 1 ? value : null;
}

export async function consentGrantCommand(options: ConsentGrantOptions, io: ConsentIo = defaultConsentIo()): Promise<number> {
  if (!options.bash) {
    io.printError('omc consent grant: give the command with --bash <command>');
    return 2;
  }
  const maxUses = parseMaxUses(options.maxUses);
  if (maxUses === null) {
    io.printError('omc consent grant: --max-uses takes a whole number of at least 1');
    return 2;
  }
  let ttlMs: number | undefined;
  if (options.ttl !== undefined) {
    const parsed = parseTtlMs(options.ttl);
    if (parsed === null) {
      io.printError('omc consent grant: --ttl takes a count with a unit, for example 2h, 30m, 90s or 1d');
      return 2;
    }
    ttlMs = parsed;
  }
  if (!io.stdinIsTTY) {
    io.printError('omc consent grant needs an interactive terminal (stdin is not a TTY); no consent was recorded');
    return 2;
  }

  const answer = await io.confirm(
    `Grant standing consent for exactly this command, up to ${maxUses} use(s)${ttlMs ? ` within ${options.ttl}` : ''}:\n` +
      `  ${options.bash}\nType "yes" to confirm: `,
  );
  if (answer.trim() !== 'yes') {
    io.printError('not confirmed; no consent was recorded');
    return 1;
  }

  const grant = grantConsent({
    kind: 'bash',
    subject: options.bash,
    granularity: options.global ? 'global' : 'project',
    projectRoot: projectRootOf(io.cwd),
    maxUses,
    ...(ttlMs !== undefined ? { expiresAt: new Date(io.now.getTime() + ttlMs) } : {}),
    now: io.now,
  });
  io.print(`granted ${grant.id}`);
  return 0;
}

function describeEntry(entry: ConsentListEntry): string {
  const { grant, status, uses } = entry;
  const term = grant.expires_at ? ` expires ${grant.expires_at}` : '';
  return `${grant.id} ${status} ${grant.kind} ${grant.granularity} uses ${uses}/${grant.max_uses}${term} ${consentSubject(grant)}`;
}

export async function consentListCommand(io: ConsentIo = defaultConsentIo()): Promise<number> {
  const entries = listConsents(io.now);
  if (entries.length === 0) {
    io.print('no standing consents');
    return 0;
  }
  for (const entry of entries) io.print(describeEntry(entry));
  return 0;
}

export async function consentRevokeCommand(id: string, io: ConsentIo = defaultConsentIo()): Promise<number> {
  if (!revokeConsent(id, io.now)) {
    io.printError(`omc consent revoke: no grant with id ${id}`);
    return 1;
  }
  io.print(`revoked ${id}`);
  return 0;
}
