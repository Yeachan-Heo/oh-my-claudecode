/**
 * `omc ledger` commands over the notification event ledger.
 *
 * Each command returns its exit code. The CLI sets process.exitCode from it.
 */
import {
  ledgerStatus,
  queryLedger,
  verifyLedger,
  type LedgerQuery,
} from "../../notifications/ledger.js";

export function ledgerStatusCommand(): number {
  console.log(JSON.stringify(ledgerStatus(), null, 2));
  return 0;
}

export function ledgerQueryCommand(options: {
  project?: string;
  sessionId?: string;
  event?: string;
  since?: string;
  until?: string;
  keywords?: string;
  limit?: string;
}): number {
  const query: LedgerQuery = {
    project: options.project,
    sessionId: options.sessionId,
    event: options.event,
    since: options.since,
    until: options.until,
    keywords: options.keywords
      ?.split(",")
      .map((word) => word.trim().toLowerCase())
      .filter((word) => word !== ""),
    limit: options.limit !== undefined ? Number(options.limit) : undefined,
  };
  if (query.limit !== undefined && !Number.isInteger(query.limit)) {
    console.error("ledger query: --limit must be an integer");
    return 1;
  }
  try {
    console.log(JSON.stringify(queryLedger(query), null, 2));
    return 0;
  } catch (error) {
    console.error(`ledger query: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Prints the file name, line and a content-free message for each failure. */
export function ledgerVerifyCommand(): number {
  const result = verifyLedger();
  for (const error of result.errors) {
    const where = error.line !== undefined ? `${error.file}:${error.line}` : error.file;
    console.error(`ledger verify: ${where}: ${error.message}`);
  }
  if (result.ok) {
    console.log("ledger verify: ok");
    return 0;
  }
  return 1;
}
