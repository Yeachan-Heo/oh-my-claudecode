/**
 * `omc escalate`: raise, acknowledge, list, and close escalations.
 *
 *   omc escalate -s medium|high|critical "description" [-m details] [--source x] [--dry-run] [--json]
 *   omc escalate ack <id> [--note text]
 *   omc escalate list [--unacked] [--stale] [--json]
 *   omc escalate close <id> [--reason text]
 */

import { Command } from "commander";
import {
  ESCALATION_SEVERITIES,
  appendEscalation,
  ackEscalation,
  buildEscalation,
  closeEscalation,
  escalationStorePath,
  listEscalations,
  reescalateStale,
  routeEscalation,
  type EscalationRecord,
  type EscalationSeverity,
} from "../../notifications/escalation.js";

interface CreateOptions {
  severity?: string;
  details?: string;
  source?: string;
  dryRun?: boolean;
  json?: boolean;
}

interface JsonFlag {
  json?: boolean;
}

function fail(message: string): void {
  console.error(`omc escalate: ${message}`);
  process.exitCode = 1;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function parseSeverity(raw: string | undefined): EscalationSeverity | null {
  if (!raw) return null;
  const upper = raw.toUpperCase();
  return (ESCALATION_SEVERITIES as readonly string[]).includes(upper) ? (upper as EscalationSeverity) : null;
}

function formatLine(record: EscalationRecord): string {
  return `${record.id}  ${record.severity.padEnd(8)}  ${record.created_at}  ${record.message}`;
}

async function create(message: string | undefined, options: CreateOptions): Promise<void> {
  const severity = parseSeverity(options.severity);
  if (!severity) return fail(`--severity must be one of medium, high, critical`);
  if (!message || !message.trim()) return fail("a description is required");

  const record = buildEscalation({
    severity,
    message: message.trim(),
    details: options.details,
    source: options.source,
  });
  if (!options.dryRun) {
    appendEscalation(escalationStorePath(), record);
    await routeEscalation(record);
  }

  if (options.json) return printJson(record);
  console.log(`${options.dryRun ? "Would record" : "Recorded"} ${record.id} (${record.severity}): ${record.message}`);
}

export function escalateCommand(): Command {
  // Options after a subcommand name belong to that subcommand: `stale --dry-run` must not reach the parent's --dry-run.
  const command = new Command("escalate")
    .enablePositionalOptions()
    .description("Raise an escalation by severity, or acknowledge, list, and close them")
    .argument("[message]", "what needs attention")
    .option("-s, --severity <level>", "medium, high, or critical")
    .option("-m, --details <text>", "longer description stored with the entry")
    .option("--source <name>", "who raised the escalation")
    .option("--dry-run", "show the entry without storing or sending it")
    .option("--json", "output as JSON")
    .addHelpText("after", `
Examples:
  $ omc escalate -s high "Build is red on main"
  $ omc escalate ack esc-abc123 --note "looking at it"
  $ omc escalate list --unacked
  $ omc escalate close esc-abc123 --reason "fixed"`)
    .action(async (message: string | undefined, options: CreateOptions) => {
      await create(message, options);
    });

  command
    .command("ack <id>")
    .description("Acknowledge an escalation so it is not re-escalated")
    .option("--note <text>", "note stored with the acknowledgement")
    .option("--json", "output as JSON")
    .action((id: string, options: { note?: string } & JsonFlag) => {
      try {
        const record = ackEscalation(escalationStorePath(), id, options.note);
        if (options.json) return printJson(record);
        console.log(`Acknowledged ${record.id}`);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    });

  command
    .command("list")
    .description("List open escalations")
    .option("--unacked", "only entries nobody acknowledged")
    .option("--stale", "only unacknowledged entries not raised within the stale threshold")
    .option("--json", "output as JSON")
    .action((options: { unacked?: boolean; stale?: boolean } & JsonFlag) => {
      const records = listEscalations(escalationStorePath(), { unacked: options.unacked, stale: options.stale });
      if (options.json) return printJson(records);
      if (records.length === 0) return console.log("No open escalations.");
      for (const record of records) console.log(formatLine(record));
    });

  command
    .command("stale")
    .description("Raise unacknowledged escalations not raised within the stale threshold by one level")
    .option("--dry-run", "show the planned changes without writing or sending")
    .option("--json", "output as JSON")
    .action(async (options: { dryRun?: boolean } & JsonFlag) => {
      const changes = await reescalateStale(escalationStorePath(), { dryRun: options.dryRun });
      if (options.json) return printJson(changes);
      if (changes.length === 0) return console.log("No stale escalations.");
      const prefix = options.dryRun ? "Would raise" : "Raised";
      for (const change of changes) {
        console.log(`${prefix} ${change.record.id}: ${change.from} -> ${change.to} (re-escalation ${change.record.reescalation_count})`);
      }
    });

  command
    .command("close <id>")
    .description("Close an escalation")
    .option("--reason <text>", "reason stored with the close")
    .option("--json", "output as JSON")
    .action((id: string, options: { reason?: string } & JsonFlag) => {
      try {
        const record = closeEscalation(escalationStorePath(), id, options.reason);
        if (options.json) return printJson(record);
        console.log(`Closed ${record.id}`);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    });

  return command;
}
