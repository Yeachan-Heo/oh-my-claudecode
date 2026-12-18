/**
 * Result envelope of every coordinator tool: `{ok: true, operation, data}` or
 * `{ok: false, operation, error: {code, message}}`. Errors are values, never thrown
 * past the tool boundary (see callCoordinatorTool).
 */

export interface CoordinatorSuccess<T> {
  ok: true;
  operation: string;
  data: T;
}

export interface CoordinatorFailure {
  ok: false;
  operation: string;
  error: { code: string; message: string };
}

export type CoordinatorResult<T = unknown> = CoordinatorSuccess<T> | CoordinatorFailure;

/** A refusal with a stable code. The message is for people; the code is for callers. */
export class CoordinatorError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'CoordinatorError';
  }
}

export function okResult<T>(operation: string, data: T): CoordinatorSuccess<T> {
  return { ok: true, operation, data };
}

export function failResult(operation: string, code: string, message: string): CoordinatorFailure {
  return { ok: false, operation, error: { code, message } };
}

/** Turns anything thrown inside a tool into an envelope failure. */
export function failureFrom(operation: string, error: unknown): CoordinatorFailure {
  if (error instanceof CoordinatorError) return failResult(operation, error.code, error.message);
  const message = error instanceof Error ? error.message : String(error);
  return failResult(operation, 'internal_error', message.slice(0, 500));
}
