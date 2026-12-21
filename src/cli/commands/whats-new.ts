/**
 * `omc whats-new [--json]` lists switches that wait for a decision and the ones blocked by a
 * missing requirement. `omc whats-new record <id> on|off|later` stores the answer; `on` also writes
 * the switch into the user's settings.json. Nothing here changes routing or gates on its own.
 */

import { z } from 'zod';
import {
  SwitchConflictError,
  WHATS_NEW_MANIFEST,
  buildWhatsNewReport,
  defaultRequirementMet,
  ledgerPath,
  readLedger,
  writeLedger,
  writeSwitchToUserSettings,
  type WhatsNewEntry,
  type WhatsNewReport,
  type WhatsNewRequirement,
} from '../../features/whats-new/index.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';

export interface WhatsNewCommandOptions {
  manifest?: readonly WhatsNewEntry[];
  requirementMet?: (requirement: WhatsNewRequirement) => boolean;
  currentVersion?: string;
}

export interface WhatsNewCommandResult {
  exitCode: number;
  output: string;
}

const DecisionSchema = z.enum(['on', 'off', 'later']);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function currentReport(options: WhatsNewCommandOptions): WhatsNewReport {
  return buildWhatsNewReport({
    manifest: options.manifest ?? WHATS_NEW_MANIFEST,
    ledger: readLedger(ledgerPath()),
    currentVersion: options.currentVersion ?? getRuntimePackageVersion(),
    requirementMet: options.requirementMet ?? defaultRequirementMet,
  });
}

function renderText(report: WhatsNewReport): string {
  const lines: string[] = [];
  if (report.offer.length === 0) {
    lines.push('No switch waits for a decision.');
  } else {
    lines.push(`${report.offer.length} switch(es) wait for a decision:`);
    for (const entry of report.offer) {
      lines.push(`  ${entry.id} (${entry.env}=${entry.value}): ${entry.summary}`);
    }
    lines.push('Answer each with: omc whats-new record <id> on|off|later');
  }
  for (const entry of report.blocked) {
    lines.push(`BLOCKED ${entry.id}: needs ${entry.requires}; no decision is asked until it is set up.`);
  }
  return lines.join('\n');
}

export function whatsNewList(options: WhatsNewCommandOptions & { json?: boolean }): WhatsNewCommandResult {
  try {
    const report = currentReport(options);
    return {
      exitCode: 0,
      output: options.json ? JSON.stringify(report, null, 2) : renderText(report),
    };
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) };
  }
}

export function whatsNewRecord(
  options: WhatsNewCommandOptions & { id: string; decision: string; force?: boolean },
): WhatsNewCommandResult {
  const { id } = options;
  const parsedDecision = DecisionSchema.safeParse(options.decision);
  if (!parsedDecision.success) {
    return { exitCode: 2, output: `decision must be on, off or later: ${options.decision}` };
  }
  const decision = parsedDecision.data;
  const entry = (options.manifest ?? WHATS_NEW_MANIFEST).find((candidate) => candidate.id === id);
  if (!entry) return { exitCode: 2, output: `unknown switch: ${id}` };
  if (entry.decision !== 'required') return { exitCode: 2, output: `${id} does not ask for a decision` };

  const requirementMet = options.requirementMet ?? defaultRequirementMet;
  if (decision === 'on' && entry.requires && !requirementMet(entry.requires)) {
    return { exitCode: 2, output: `${id} needs ${entry.requires}; set it up before answering on` };
  }

  try {
    // The ledger is read first, so a corrupt ledger fails before settings.json changes. Then the settings write, and the
    // ledger write last: a failed settings write leaves the ledger unanswered, so the switch is offered again. The whole
    // read-modify-write runs under the ledger lock so two sessions cannot replace each other's answers with stale copies.
    const path = ledgerPath();
    return withFileLockSync(
      lockPathFor(path),
      () => {
        const ledger = readLedger(path);
        if (decision === 'on') writeSwitchToUserSettings(entry, { force: options.force === true });
        ledger.answered[id] = decision;
        ledger.seenVersion = options.currentVersion ?? getRuntimePackageVersion();
        writeLedger(path, ledger);
        return { exitCode: 0, output: `${id}: ${decision}` };
      },
      { timeoutMs: 5000 },
    );
  } catch (error) {
    if (error instanceof SwitchConflictError) return { exitCode: 2, output: error.message };
    return { exitCode: 1, output: errorMessage(error) };
  }
}
