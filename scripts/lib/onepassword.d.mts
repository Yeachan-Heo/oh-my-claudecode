export type OpReadStatus = 'token-missing' | 'token-unsafe' | 'timeout' | 'failed';
export type OpReadResult = { ok: true; value: string } | { ok: false; status: OpReadStatus };

export function isOpReference(ref: string): boolean;
export function opTokenFile(): string;
export function opRead(ref: string, options: { deadlineMs: number }): OpReadResult;
