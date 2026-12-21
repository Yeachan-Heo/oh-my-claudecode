/**
 * omc consent: grant, list and revoke standing consents (src/lib/standing-consents.ts).
 *
 * A grant is the user's approval given in a terminal: stdin must be a TTY, and the user types "yes" to confirm.
 * With OMC_STANDING_CONSENTS=1 it is refused inside a Claude Code session (CLAUDECODE is set), and the PreToolUse hook
 * refuses Bash, PowerShell and Monitor calls that name `consent grant`. Both are guards against the model's own calls,
 * not a seal: a pseudo-terminal and an unset CLAUDECODE pass them. With the switch off, the grant runs as before.
 */

import { createInterface } from 'readline/promises';
import { resolve } from 'path';
import {
  consentSubject,
  grantConsent,
  listConsents,
  projectRootOf,
  revokeConsent,
  type ConsentKind,
  type ConsentListEntry,
} from '../../lib/standing-consents.js';

export interface ConsentGrantOptions {
  bash?: string;
  edit?: string;
  webfetch?: string;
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

const HOST = /^[a-z0-9.-]+$/i;

// The one subject of a grant: an exact Bash command, an edited path (made absolute from the working directory) or a host.
function grantSubject(options: ConsentGrantOptions, cwd: string): { kind: ConsentKind; subject: string } | null {
  const given = [options.bash, options.edit, options.webfetch].filter((value) => value !== undefined);
  if (given.length !== 1) return null;
  if (options.bash !== undefined) return options.bash === '' ? null : { kind: 'bash', subject: options.bash };
  if (options.edit !== undefined) return options.edit === '' ? null : { kind: 'edit', subject: resolve(cwd, options.edit) };
  const host = options.webfetch?.toLowerCase() ?? '';
  return HOST.test(host) ? { kind: 'webfetch', subject: host } : null;
}

export async function consentGrantCommand(options: ConsentGrantOptions, io: ConsentIo = defaultConsentIo()): Promise<number> {
  const target = grantSubject(options, io.cwd);
  if (!target) {
    io.printError('omc consent grant: give exactly one of --bash <command>, --edit <path> or --webfetch <host>');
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
  if (process.env.OMC_STANDING_CONSENTS === '1' && process.env.CLAUDECODE) {
    io.printError('omc consent grant refuses to run inside a Claude Code session (CLAUDECODE is set); open a terminal yourself, outside Claude Code, and run it there; no consent was recorded');
    return 2;
  }
  if (!io.stdinIsTTY) {
    io.printError('omc consent grant needs an interactive terminal (stdin is not a TTY); no consent was recorded');
    return 2;
  }

  const answer = await io.confirm(
    `Grant standing consent (${target.kind}) for exactly this subject, up to ${maxUses} use(s)${ttlMs ? ` within ${options.ttl}` : ''}:\n` +
      `  ${target.subject}\nType "yes" to confirm: `,
  );
  if (answer.trim() !== 'yes') {
    io.printError('not confirmed; no consent was recorded');
    return 1;
  }

  const grant = grantConsent({
    kind: target.kind,
    subject: target.subject,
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
