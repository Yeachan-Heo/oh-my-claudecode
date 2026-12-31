/**
 * Checks of the fields in a session record, shared by the scan and by the reread before the age limits, so that both refuse the same
 * records. Plain checks without zod: the status line loads scan.ts, which must not load zod.
 */

type JsonObject = Record<string, unknown>;

/** The first of these fields that has a value (not undefined or null) which `valid` refuses. */
export function badField(value: JsonObject, names: readonly string[], valid: (field: unknown) => boolean): string | undefined {
  return names.find((name) => value[name] !== undefined && value[name] !== null && !valid(value[name]));
}

export const isString = (value: unknown): boolean => typeof value === 'string';

/** What is wrong with a session record, in the fields that the scan and the age limits judge by. Undefined when nothing is. */
export function recordProblem(record: JsonObject): string | undefined {
  const bad = badField(record, ['hostPid'], (value) => Number.isInteger(value) && Number(value) > 0)
    ?? badField(record, ['bootTime'], Number.isFinite)
    ?? badField(record, ['hostUnreadable'], (value) => typeof value === 'boolean')
    ?? badField(record, ['hostStart', 'machineId', 'hostname', 'pidNamespace', 'cwd', 'transcript_path'], isString);
  if (bad) return `${bad} has the wrong type`;
  // The hook writes both or neither. One alone names no host that could be judged.
  return (record.hostPid ?? null) === null !== ((record.hostStart ?? null) === null) ? 'only one of hostPid and hostStart is set' : undefined;
}
