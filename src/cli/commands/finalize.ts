import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getOmcRoot } from "../../lib/worktree-paths.js";
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { commandProblems, FINALIZE_LANES, recordReview, repoState, runCheck } from "../../../scripts/lib/finalize-receipts.mjs";
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { evaluateFinalize } from "../../../scripts/lib/finalize-verdict.mjs";
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { requireFinalize } from "../../../scripts/lib/end-gates.mjs";
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { projectRoot, proposeFinalizeCommands, readProjectFinalizeSection, stripControlChars, writeFinalizeSection } from "../../../scripts/lib/finalize-config.mjs";
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { stripLeadingUtf8Bom } from "../../../scripts/lib/utf8-bom.mjs";

export interface FinalizeCommand {
  name: string;
  run: string;
  lane?: string;
  timeoutSec?: number;
}

export interface FinalizeReceipt {
  name: string;
  lane: string | null;
  head: string | null;
  exitCode: number | null;
  timedOut: boolean;
  changed: "head" | "tree" | null;
  runSha256: string;
  at: string;
}

const CHANGED_REASON = {
  head: "the command moved HEAD",
  tree: "the command changed the working tree outside the state directory",
} as const;

export interface FinalizeInitOptions {
  cwd: string;
  yes?: boolean;
  out?: (line: string) => void;
}

/** Proposes finalize commands from package.json. Writes `.claude/omc.jsonc` only with `yes` (the owner's confirmation). */
export function finalizeInit({ cwd, yes = false, out = console.log }: FinalizeInitOptions): number {
  const root = projectRoot(cwd);
  const packagePath = join(root, "package.json");
  if (!existsSync(packagePath)) {
    out("omc finalize init: no package.json at the repository top-level; add the commands to .claude/omc.jsonc by hand.");
    return 1;
  }
  let packageJson;
  try {
    packageJson = JSON.parse(stripLeadingUtf8Bom(readFileSync(packagePath, "utf8")));
  } catch (error) {
    out(stripControlChars(`omc finalize init: ${packagePath} cannot be read: ${error instanceof Error ? error.message : String(error)}`));
    return 1;
  }
  const proposal = proposeFinalizeCommands(packageJson) as FinalizeCommand[];
  if (proposal.length === 0) {
    out("omc finalize init: package.json has no test, lint, typecheck or build script to propose.");
    return 1;
  }
  out("Proposed finalize commands:");
  for (const command of proposal) {
    out(`  ${command.name}: ${command.run}${command.lane ? ` (lane ${command.lane})` : ""}`);
  }
  if (!yes) {
    out("Nothing written. Run `omc finalize init --yes` to save this as the finalize section of .claude/omc.jsonc.");
    return 0;
  }
  try {
    writeFinalizeSection(cwd, { commands: proposal, requirePr: false, requireReview: false });
  } catch (error) {
    out(`omc finalize init: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  out("Saved the finalize section to .claude/omc.jsonc.");
  return 0;
}

export interface FinalizeVerdict {
  verdict: "COMPLETE" | "BLOCKED" | "OWNER_CONFIRMATION_REQUIRED" | "NOT_CONFIGURED";
  reasons: string[];
  missing: string[];
}

export interface FinalizeCheckOptions {
  cwd: string;
  lanes?: string[];
  json?: boolean;
  out?: (line: string) => void;
}

function printVerdict(result: FinalizeVerdict, json: boolean, out: (line: string) => void): number {
  if (json) {
    out(JSON.stringify(result));
  } else {
    out(`verdict: ${result.verdict}`);
    for (const reason of result.reasons) out(`  - ${reason}`);
    if (result.verdict === "NOT_CONFIGURED") out("Run `omc finalize init` to propose the commands.");
  }
  return result.verdict === "COMPLETE" ? 0 : 1;
}

/** Prints the verdict for HEAD. Exit code 0 only for COMPLETE. An unreadable project config is BLOCKED, with its parse error. */
export function finalizeCheck({ cwd, lanes, json = false, out = console.log }: FinalizeCheckOptions): number {
  if (lanes !== undefined) {
    const unknown = lanes.filter((lane) => !FINALIZE_LANES.includes(lane));
    if (lanes.length === 0 || unknown.length > 0) {
      const reason = lanes.length === 0
        ? "--lanes needs at least one lane name."
        : `unknown lane ${unknown.map(stripControlChars).join(", ")}; use ${FINALIZE_LANES.join(", ")}.`;
      if (json) return printVerdict({ verdict: "BLOCKED", reasons: [reason], missing: [] }, true, out);
      out(`omc finalize check: ${reason}`);
      return 1;
    }
  }
  let config;
  try {
    config = readProjectFinalizeSection(cwd);
  } catch (error) {
    return printVerdict({ verdict: "BLOCKED", reasons: [error instanceof Error ? error.message : String(error)], missing: [] }, json, out);
  }
  const result = evaluateFinalize(cwd, {
    omcRoot: getOmcRoot(cwd),
    config,
    lanes,
    network: true,
  }) as FinalizeVerdict;
  return printVerdict(result, json, out);
}

export interface FinalizeRequireOptions {
  json?: boolean;
  cwd: string;
  session?: string;
  out?: (line: string) => void;
}

const FINALIZE_REQUIRE_WARNING = "The completion gate runs only with the plugin hooks (scripts/persistent-mode.mjs). The standalone install (templates/hooks/persistent-mode.mjs) has no finalize gate, so it does not check a completion claim in this session.";

/** Arms the finalize gate for one session. The session defaults to CLAUDE_CODE_SESSION_ID. The warning about the hooks is always printed; --json gives it as the `warning` field. */
export function finalizeRequire({ cwd, session, json = false, out = console.log }: FinalizeRequireOptions): number {
  const sessionId = session ?? process.env.CLAUDE_CODE_SESSION_ID;
  if (!sessionId) {
    out("omc finalize require: pass --session, or set CLAUDE_CODE_SESSION_ID.");
    return 1;
  }
  try {
    requireFinalize(getOmcRoot(cwd), sessionId);
  } catch (error) {
    out(`omc finalize require: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (json) {
    out(JSON.stringify({ session: sessionId, armed: true, warning: FINALIZE_REQUIRE_WARNING }));
  } else {
    out(`Finalize gate armed for session ${sessionId}.`);
    out(`Warning: ${FINALIZE_REQUIRE_WARNING}`);
  }
  return 0;
}

const REVIEW_VERDICTS = ["APPROVE", "REQUEST_CHANGES", "COMMENT", "OWNER_CONFIRMATION_REQUIRED"];

export interface FinalizeRecordReviewOptions {
  cwd: string;
  verdict: string;
  evidence: string;
  out?: (line: string) => void;
}

/** Records a review verdict for HEAD, set by hand. Only APPROVE passes the review condition of the gate. */
export function finalizeRecordReview({ cwd, verdict, evidence, out = console.log }: FinalizeRecordReviewOptions): number {
  if (!REVIEW_VERDICTS.includes(verdict)) {
    out(`omc finalize record-review: verdict must be APPROVE, REQUEST_CHANGES, COMMENT or OWNER_CONFIRMATION_REQUIRED.`);
    return 1;
  }
  if (evidence.trim() === "") {
    out("omc finalize record-review: --evidence must say what was reviewed.");
    return 1;
  }
  const state = repoState(cwd, getOmcRoot(cwd));
  if (!state.head) {
    out("omc finalize record-review: the repository has no commit to review.");
    return 1;
  }
  recordReview(state.dir, { head: state.head, verdict, evidence, source: "manual" });
  out(`Recorded ${verdict} for HEAD ${state.head.slice(0, 12)}.`);
  return 0;
}

export interface FinalizeRunOptions {
  cwd: string;
  out?: (line: string) => void;
}

/**
 * Runs every configured finalize command and writes its receipt. Exit code 0 only when every command passed. The run needs
 * a commit and a clean working tree: a receipt names the commit, so the commands must have seen exactly that commit. A command
 * that moves HEAD or dirties the working tree fails the run at once; the commands after it do not run.
 */
export async function finalizeRun({ cwd, out = console.log }: FinalizeRunOptions): Promise<number> {
  let commands;
  try {
    commands = readProjectFinalizeSection(cwd)?.commands;
  } catch (error) {
    out(`omc finalize run: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (!Array.isArray(commands) || commands.length === 0) {
    out("omc finalize run: no finalize commands configured; run `omc finalize init` first.");
    return 1;
  }
  const problems = commandProblems(commands);
  if (problems.length > 0) {
    for (const problem of problems) out(`omc finalize run: ${problem.reason}`);
    return 1;
  }
  // The commands run at the repository top-level, where the config and the receipts are.
  const root = projectRoot(cwd);
  const omcRoot = getOmcRoot(root);
  const state = repoState(root, omcRoot);
  if (!state.head) {
    out("omc finalize run: the repository has no commit to test.");
    return 1;
  }
  if (!state.clean) {
    out("omc finalize run: the working tree has uncommitted changes outside the state directory; commit them first so the receipts name a tested commit.");
    return 1;
  }
  let failed = 0;
  for (const command of commands as FinalizeCommand[]) {
    let receipt: FinalizeReceipt;
    try {
      receipt = (await runCheck(command, { cwd: root, omcRoot })) as FinalizeReceipt;
    } catch (error) {
      out(`omc finalize run: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    if (receipt.changed) {
      out(`${command.name}: failed (${CHANGED_REASON[receipt.changed]}); the run stops here.`);
      return 1;
    }
    const result = receipt.timedOut ? "timeout" : receipt.exitCode === 0 ? "passed" : `failed (exit ${receipt.exitCode})`;
    if (receipt.exitCode !== 0) failed += 1;
    out(`${command.name}: ${result}`);
  }
  return failed === 0 ? 0 : 1;
}
