import { createHash } from 'crypto';

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, sortKeys(record[key])]));
  }
  return value;
}

/** JSON with object keys sorted at every depth, so equal values serialize identically. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

export function sha256Text(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

export function sha256Entry(entry: unknown): string {
  return sha256Text(canonicalJson(entry));
}
