import { readFileSync } from 'fs';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { atomicWriteJson } from './fs-utils.js';
import { withProcessIdentityFileLock } from './process-identity-lock.js';

/** A CLI account that is resting: no task goes to it before `until`. */
export interface RestingAccount {
  provider: string;
  dir: string;
  until: string;
  reset_known: boolean;
  at: string;
}

interface RestingRecord {
  until: string;
  reset_known: boolean;
  at: string;
}

interface RestingFile {
  schema_version: 1;
  /** Keyed `<provider>:<dir>`; the provider never holds a colon, the dir may (`C:\...`). */
  resting: Record<string, RestingRecord>;
}

/** How long an account rests when the provider does not say when its limit resets. */
const UNKNOWN_RESET_MS = 60 * 60_000;

function accountsFile(): string {
  return getGlobalOmcStatePath('team-cli-accounts.json');
}

function isRestingRecord(value: unknown): value is RestingRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.until === 'string'
    && Number.isFinite(Date.parse(record.until))
    && typeof record.reset_known === 'boolean'
    && typeof record.at === 'string';
}

/** A missing, unreadable or foreign file reads as nothing; so does an entry that is not a complete record. */
function readResting(): Record<string, RestingRecord> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(accountsFile(), 'utf8'));
  } catch {
    return {};
  }
  if (typeof raw !== 'object' || raw === null) return {};
  const file = raw as Partial<RestingFile>;
  if (file.schema_version !== 1 || typeof file.resting !== 'object' || file.resting === null || Array.isArray(file.resting)) {
    return {};
  }
  const resting: Record<string, RestingRecord> = {};
  for (const [key, value] of Object.entries(file.resting)) {
    if (key.indexOf(':') > 0 && isRestingRecord(value)) resting[key] = value;
  }
  return resting;
}

/**
 * Rests one CLI account until its reset time. An unknown reset (null, or a time that is not a date) rests it for 60 minutes.
 * When the account already rests until a later time, that later time stays.
 */
export async function restCliAccount(
  provider: string,
  dir: string,
  resetsAt: string | null,
  now: number,
): Promise<void> {
  if (provider.includes(':')) throw new Error(`invalid provider for a resting account: ${provider}`);
  const parsed = resetsAt === null ? Number.NaN : Date.parse(resetsAt);
  const resetKnown = Number.isFinite(parsed);
  const until = resetKnown ? parsed : now + UNKNOWN_RESET_MS;
  const key = `${provider}:${dir}`;
  await withProcessIdentityFileLock(`${accountsFile()}.lock`, () => {
    const resting = readResting();
    for (const [other, record] of Object.entries(resting)) {
      if (Date.parse(record.until) <= now) delete resting[other];
    }
    const current = resting[key];
    if (!current || Date.parse(current.until) <= until) {
      resting[key] = { until: new Date(until).toISOString(), reset_known: resetKnown, at: new Date(now).toISOString() };
    }
    const file: RestingFile = { schema_version: 1, resting };
    atomicWriteJson(accountsFile(), file, 0o600);
  });
}

/** The accounts still resting at `now`. A corrupt file reads as no accounts. */
export function readRestingAccounts(now: number): RestingAccount[] {
  const accounts: RestingAccount[] = [];
  for (const [key, record] of Object.entries(readResting())) {
    if (Date.parse(record.until) <= now) continue;
    const split = key.indexOf(':');
    accounts.push({
      provider: key.slice(0, split),
      dir: key.slice(split + 1),
      until: record.until,
      reset_known: record.reset_known,
      at: record.at,
    });
  }
  return accounts;
}
