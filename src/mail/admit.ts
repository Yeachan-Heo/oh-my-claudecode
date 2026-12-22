/**
 * Admission of one mail for the mail trigger: the single From address, the sender list, freshness, the address tokens and
 * the trust level. The level ladder is verified > asserted > unverified. mailauth gives verified when DMARC passes for the
 * From domain. The Authentication-Results header of the pinned authserv-id gives asserted. Anything else is unverified.
 * Reply-To, the display name and a header written by the sender never count.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runningModuleDir } from '../mcp/channel-config.js';
import { addressOf, authenticationResult, headerValue, parseMessage, type EmailHeader } from '../mcp/sources/email-message.js';

export type TrustLevel = 'unverified' | 'asserted' | 'verified';

const RANK: Record<TrustLevel, number> = { unverified: 0, asserted: 1, verified: 2 };

/** Headers that may occur once. A signature can cover only one copy, so a second copy is refused, not read. */
const SINGLE_HEADERS = ['date', 'subject', 'to', 'content-type', 'content-transfer-encoding'] as const;
/** How far a Date may lie ahead of this machine's clock before the mail is refused. */
const FUTURE_SKEW_MS = 5 * 60_000;

export interface AdmitConfig {
  /** Addresses (`szef@firma.pl`) and whole domains (`@firma.pl`). An empty list disables the account. */
  allowedSenders: readonly string[];
  /** The lowest level that is admitted. Default `verified`. */
  min?: TrustLevel;
  /** Mail sent earlier than this many minutes before now is refused. */
  maxAgeMinutes: number;
  /** Authserv-id whose Authentication-Results header gives `asserted`. */
  authservId?: string;
  /** Address token to the one sender it admits. The token sits in the To address as `local+token@domain`. */
  tokens?: Readonly<Record<string, string>>;
}

export type AdmitRejection =
  | 'account-disabled'
  | 'invalid-from'
  | 'invalid-date'
  | 'date-in-future'
  | 'duplicate-header'
  | 'message-too-old'
  | 'sender-not-allowed'
  | 'level-below-min';

export type AdmitResult =
  | { admitted: true; sender: string; level: TrustLevel; gate: 'list' | 'token' }
  | { admitted: false; reason: AdmitRejection; level?: TrustLevel };

/**
 * Decides whether one raw message may start a run. Checks run from the cheap ones to the network one: a message that
 * fails the sender gate never reaches mailauth.
 */
export async function admitMail(raw: string, cfg: AdmitConfig, nowMs: number): Promise<AdmitResult> {
  if (cfg.allowedSenders.length === 0) return { admitted: false, reason: 'account-disabled' };
  const message = parseMessage(raw);
  const from = message.headers.filter((header) => header.name === 'from');
  const sender = from.length === 1 ? singleAddress(from[0].value) : undefined;
  if (sender === undefined) return { admitted: false, reason: 'invalid-from' };
  if (SINGLE_HEADERS.some((name) => message.headers.filter((header) => header.name === name).length > 1)) {
    return { admitted: false, reason: 'duplicate-header' };
  }
  const sentMs = Date.parse(headerValue(message.headers, 'date') ?? '');
  if (Number.isNaN(sentMs)) return { admitted: false, reason: 'invalid-date' };
  if (sentMs - nowMs > FUTURE_SKEW_MS) return { admitted: false, reason: 'date-in-future' };
  if (nowMs - sentMs > cfg.maxAgeMinutes * 60_000) return { admitted: false, reason: 'message-too-old' };
  const gate = gateOf(message.headers, sender, cfg);
  if (gate === undefined) return { admitted: false, reason: 'sender-not-allowed' };
  const level = await levelOf(raw, message.headers, sender, cfg);
  if (RANK[level] < RANK[cfg.min ?? 'verified']) return { admitted: false, reason: 'level-below-min', level };
  return { admitted: true, sender, level, gate };
}

/** The address of a From value that names exactly one mailbox. A value with two addresses is refused. */
function singleAddress(value: string): string | undefined {
  const mailboxes = value.match(/[^\s<>"',;]+@[^\s<>"',;]+/g) ?? [];
  return mailboxes.length === 1 ? addressOf(value) : undefined;
}

function gateOf(headers: readonly EmailHeader[], sender: string, cfg: AdmitConfig): 'list' | 'token' | undefined {
  const domain = sender.slice(sender.lastIndexOf('@') + 1);
  const listed = cfg.allowedSenders.some((entry) =>
    entry.startsWith('@') ? entry.slice(1).toLowerCase() === domain : entry.toLowerCase() === sender,
  );
  if (listed) return 'list';
  const to = headerValue(headers, 'to') ?? '';
  for (const match of to.matchAll(/\+([^+@\s<>,;"]+)@/g)) {
    const designated = Object.entries(cfg.tokens ?? {}).find(([token]) => token === match[1])?.[1];
    if (designated !== undefined && designated.toLowerCase() === sender) return 'token';
  }
  return undefined;
}

async function levelOf(raw: string, headers: readonly EmailHeader[], sender: string, cfg: AdmitConfig): Promise<TrustLevel> {
  const dmarc = await dmarcResult(raw);
  if (dmarc === 'pass') return 'verified';
  if (dmarc === 'missing' && (cfg.min ?? 'verified') === 'verified') {
    throw new Error('mailauth is not installed: min verified needs the optional mailauth package');
  }
  if (cfg.authservId !== undefined && authenticationResult(headers, cfg.authservId, sender).ok) return 'asserted';
  return 'unverified';
}

/** A DNS failure while checking DMARC. It is not a refusal: the run throws and the mail is tried again. */
export class DmarcTemporaryError extends Error {
  constructor() {
    super('DMARC check hit a temporary DNS error; the mail will be tried again');
    this.name = 'DmarcTemporaryError';
  }
}

/** True when the optional mailauth package is installed. It is found without loading it. */
export function mailauthInstalled(): boolean {
  try {
    createRequire(join(runningModuleDir(), 'admit.js')).resolve('mailauth');
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND';
  }
}

/**
 * DMARC through mailauth, loaded on first use: it is an optional dependency. `missing` when the package is not installed,
 * so a minimum below `verified` still admits from the pinned Authentication-Results header.
 */
async function dmarcResult(raw: string): Promise<'pass' | 'fail' | 'missing'> {
  let mailauth: typeof import('mailauth');
  try {
    mailauth = await import('mailauth');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return 'missing';
    throw error;
  }
  const result = await mailauth.authenticate(raw, { disableArc: true, disableBimi: true });
  if (result.dmarc === false) return 'fail';
  if (result.dmarc.status.result === 'temperror') throw new DmarcTemporaryError();
  return result.dmarc.status.result === 'pass' ? 'pass' : 'fail';
}
