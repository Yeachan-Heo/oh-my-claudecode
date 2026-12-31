/**
 * Admission of one mail for the mail trigger: the single From address, the sender list, freshness, the address tokens and
 * the trust level. The level ladder is verified > asserted > unverified. mailauth gives verified when DMARC passes for the
 * From domain. The Authentication-Results header of the pinned authserv-id gives asserted. Anything else is unverified.
 * Reply-To, the display name and a header written by the sender never count.
 */
import { addressOf, authenticationResult, headerValue, parseRawMessage, type EmailHeader } from '../mcp/sources/email-message.js';

export type TrustLevel = 'unverified' | 'asserted' | 'verified';

const RANK: Record<TrustLevel, number> = { unverified: 0, asserted: 1, verified: 2 };

/** Headers that may occur once. A signature can cover only one copy, so a second copy is refused, not read. */
const SINGLE_HEADERS = ['date', 'subject', 'to', 'content-type', 'content-transfer-encoding'] as const;
/** How far a Date may lie ahead of this machine's clock before the mail is refused. */
const FUTURE_SKEW_MS = 5 * 60_000;

/** The part of the optional mailauth package that admission uses. */
export type Mailauth = Pick<typeof import('mailauth'), 'authenticate'>;
/** Loads the optional package. A missing package rejects with the code ERR_MODULE_NOT_FOUND. */
export type MailauthLoader = () => Promise<Mailauth>;
/**
 * The import that admission uses. The startup check of the trigger uses the same import, so both find the package the same
 * way, from a source tree or from the bundled bridge.
 */
export const loadMailauth: MailauthLoader = () => import('mailauth');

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
  /** Loads mailauth for the DMARC check. Absent: loadMailauth. */
  mailauth?: MailauthLoader;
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
 * Decides whether one raw message may start a run. `raw` is the mail as bytes, one char per byte, so mailauth gets the bytes
 * that arrived. Checks run from the cheap ones to the network one: a message that fails the sender gate never reaches mailauth.
 */
export async function admitMail(raw: string, cfg: AdmitConfig, nowMs: number): Promise<AdmitResult> {
  if (cfg.allowedSenders.length === 0) return { admitted: false, reason: 'account-disabled' };
  const message = parseRawMessage(raw);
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
  const minimum = cfg.min ?? 'verified';
  const dmarc = await dmarcResult(raw, cfg.mailauth ?? loadMailauth);
  if (dmarc === 'pass') return 'verified';
  if (dmarc === 'missing' && minimum === 'verified') {
    throw new Error('mailauth is not installed: min verified needs the optional mailauth package');
  }
  const pinned: TrustLevel =
    cfg.authservId !== undefined && authenticationResult(headers, cfg.authservId, sender).ok ? 'asserted' : 'unverified';
  // A temporary DNS error says nothing about the sender. It only matters when the pinned level does not already meet the
  // minimum: then the run waits and the mail is tried again.
  if (dmarc === 'temperror' && RANK[pinned] < RANK[minimum]) throw new DmarcTemporaryError();
  return pinned;
}

/** A DNS failure while checking DMARC or a DKIM key. It is not a refusal: the run throws and the mail is tried again. */
export class DmarcTemporaryError extends Error {
  constructor() {
    super('DMARC or DKIM check hit a temporary DNS error; the mail will be tried again');
    this.name = 'DmarcTemporaryError';
  }
}

/**
 * True when the loader gives the package. A missing package is false, found by its code; any other failure is thrown, so a
 * broken install is not mistaken for an absent one.
 */
export async function mailauthInstalled(load: MailauthLoader = loadMailauth): Promise<boolean> {
  try {
    await load();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return false;
    throw error;
  }
}

/**
 * DMARC through mailauth, loaded on first use: it is an optional dependency. `missing` when the package is not installed,
 * so a minimum below `verified` still admits from the pinned Authentication-Results header. A temporary DNS error in DMARC
 * or in a DKIM key check gives `temperror`, which says nothing about the sender.
 */
async function dmarcResult(raw: string, load: MailauthLoader): Promise<'pass' | 'fail' | 'missing' | 'temperror'> {
  let mailauth: Mailauth;
  try {
    mailauth = await load();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return 'missing';
    throw error;
  }
  const result = await mailauth.authenticate(Buffer.from(raw, 'latin1'), { disableArc: true, disableBimi: true });
  if (result.dmarc !== false && result.dmarc.status.result === 'pass') return 'pass';
  const dmarcTemporary = result.dmarc !== false && result.dmarc.status.result === 'temperror';
  if (dmarcTemporary || dkimStatuses(result).includes('temperror')) return 'temperror';
  return 'fail';
}

/** The result words of the DKIM checks of one mailauth run. Read defensively: only `temperror` matters here. */
function dkimStatuses(result: object): string[] {
  const dkim = (result as { dkim?: { results?: Array<{ status?: { result?: string } }> } }).dkim;
  return (dkim?.results ?? []).map((check) => check.status?.result ?? '');
}
