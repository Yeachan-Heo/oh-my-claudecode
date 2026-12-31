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
  escalationPlatforms,
  escalationStorePath,
  getEscalationSettings,
  listEscalations,
  reescalateStale,
  routeEscalation,
  type EscalationRecord,
  type EscalationSeverity,
  type ReescalationChange,
} from "../../notifications/escalation.js";
import { willRetryByItself } from "../../notifications/index.js";
import type { DispatchResult, NotificationPlatform } from "../../notifications/types.js";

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

// What happened to an entry, in words: a stored entry is not a sent message.
function deliveryLine(routePlatforms: NotificationPlatform[], result: DispatchResult | null): string {
  if (routePlatforms.length === 0) return "Not sent: the route has no platform; the entry shows only in the inbox view.";
  if (result === null) return "Not sent: notifications are off, not configured, or the escalation event is disabled.";
  const sent = result.results.filter((r) => r.success).map((r) => r.platform);
  if (sent.length > 0) return `Sent to ${sent.join(", ")}.`;
  // Only a message the chat queue repeats by itself is accepted for a later try. Anything else, such as a refused key or a
  // webhook or relay entry, is named as not sent, even when another platform is queued.
  const queued = result.results.filter((r) => willRetryByItself(r)).map((r) => r.platform);
  const failed = result.results
    .filter((r) => !willRetryByItself(r))
    .map((r) => (r.error ? `${r.platform} (${r.error})` : r.platform));
  const parts: string[] = [];
  if (queued.length > 0) parts.push(`Queued for retry on ${queued.join(", ")}.`);
  if (failed.length > 0) parts.push(`Not sent: ${failed.join(", ")}.`);
  return parts.length > 0 ? parts.join(" ") : "Not sent.";
}

// A platform sent the raise directly. A dispatch with no results is a ledger hit: the message went out earlier.
function sentDirectly(dispatch: DispatchResult): boolean {
  return dispatch.results.some((r) => r.success);
}

// The chat queue took the raise and will repeat it, and no platform sent it directly.
function queuedOnly(dispatch: DispatchResult | null): boolean {
  return dispatch !== null && !sentDirectly(dispatch) && dispatch.results.some((r) => willRetryByItself(r));
}

// The JSON of a stale change: its platform answer stays out, and `queued` appears only when the queue took the raise alone.
function staleChangeJson(change: ReescalationChange): Record<string, unknown> {
  return {
    record: change.record,
    from: change.from,
    to: change.to,
    delivered: change.delivered,
    ...(queuedOnly(change.dispatch) ? { queued: true } : {}),
  };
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
  let delivery: string | null = null;
  if (!options.dryRun) {
    try {
      appendEscalation(escalationStorePath(), record);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    const routePlatforms = escalationPlatforms(getEscalationSettings().routes[record.severity]);
    delivery = deliveryLine(routePlatforms, await routeEscalation(record));
  }

  // The JSON carries the same delivery line as the text output; null when nothing was stored or sent.
  if (options.json) return printJson({ ...record, delivery });
  console.log(`${options.dryRun ? "Would record" : "Recorded"} ${record.id} (${record.severity}): ${record.message}`);
  if (delivery !== null) console.log(delivery);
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
      try {
        const records = listEscalations(escalationStorePath(), { unacked: options.unacked, stale: options.stale });
        if (options.json) return printJson(records);
        if (records.length === 0) return console.log("No open escalations.");
        for (const record of records) console.log(formatLine(record));
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    });

  command
    .command("stale")
    .description("Raise unacknowledged escalations not raised within the stale threshold by one level")
    .option("--dry-run", "show the planned changes without writing or sending")
    .option("--json", "output as JSON")
    .action(async (options: { dryRun?: boolean } & JsonFlag) => {
      try {
        const changes = await reescalateStale(escalationStorePath(), { dryRun: options.dryRun });
        if (options.json) return printJson(changes.map(staleChangeJson));
        if (changes.length === 0) return console.log("No stale escalations.");
        const prefix = options.dryRun ? "Would raise" : "Raised";
        for (const change of changes) {
          if (change.delivered === false) {
            console.log(`${change.record.id}: ${change.from} -> ${change.to} raised, not delivered; kept at ${change.from}`);
            continue;
          }
          // The level is raised and stays so, but when no platform sent it, the line says what the platforms answered.
          if (change.dispatch !== null && change.dispatch.results.length > 0 && !sentDirectly(change.dispatch)) {
            const line = deliveryLine(escalationPlatforms(getEscalationSettings().routes[change.to]), change.dispatch);
            console.log(`${change.record.id}: ${change.from} -> ${change.to} (re-escalation ${change.record.reescalation_count}). ${line}`);
            continue;
          }
          console.log(`${prefix} ${change.record.id}: ${change.from} -> ${change.to} (re-escalation ${change.record.reescalation_count})`);
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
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

  // The parent's options stop at the first subcommand name: without these checks `-s high list` would drop -s, and
  // `--dry-run stale` would raise and send for real.
  command.hook("preSubcommand", (parent, sub) => {
    if (parent.opts().severity !== undefined) {
      parent.error(`omc escalate: -s raises a new escalation, but "${sub.name()}" is a subcommand name; describe the escalation with more than one word`);
    }
    if (parent.opts().dryRun) {
      parent.error(
        sub.name() === "stale"
          ? "omc escalate: put --dry-run after the subcommand: omc escalate stale --dry-run"
          : `omc escalate: "${sub.name()}" has no --dry-run`,
      );
    }
  });

  return command;
}
