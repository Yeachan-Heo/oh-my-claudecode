export interface AuditRow {
  ts: string;
  name: string;
  decision: string;
  reason: string;
}

export declare class AuditError extends Error {}

export declare function auditFile(dir: string): string;
export declare function recordAudit(
  dir: string,
  input: { name: string; decision: string; reason: string },
  now?: number,
): void;
export declare function readAudit(dir: string, options?: { limit?: number }): AuditRow[];
