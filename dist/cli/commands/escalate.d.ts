/**
 * `omc escalate`: raise, acknowledge, list, and close escalations.
 *
 *   omc escalate -s medium|high|critical "description" [-m details] [--source x] [--dry-run] [--json]
 *   omc escalate ack <id> [--note text]
 *   omc escalate list [--unacked] [--stale] [--json]
 *   omc escalate close <id> [--reason text]
 */
import { Command } from "commander";
export declare function escalateCommand(): Command;
