import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";
// @ts-expect-error the tool policy core is a standalone hook-safe JavaScript module
import { LOG_FILE, SCOPES, decideCatalogPolicy, evaluateToolPolicies, isPackPolicyName, loadToolPolicyConfig, scopePath, setGuardSet, setMode, setPolicyEnabled, summarizeToolPolicyLog } from "../../../scripts/lib/tool-policy.mjs";
// @ts-expect-error the tool policy core is a standalone hook-safe JavaScript module
import { GUARD_SET } from "../../../scripts/lib/tool-policy-catalog.mjs";
import { POLICIES, bashPipelines, maskArgv } from "../../../scripts/lib/tool-policy-catalog.mjs";
import { maskSecrets } from "../../../scripts/lib/jev-mask.mjs";
import { searchSessionHistory } from "../../features/session-history-search/index.js";
// @ts-expect-error the tool policy core is a standalone hook-safe JavaScript module
import { packPolicyState, policyTimeoutMs, testPolicyFile, trustPolicyFile } from "../../../scripts/lib/tool-policy-custom.mjs";
// @ts-expect-error the tool policy core is a standalone hook-safe JavaScript module
import { addPack, removePack, showPack } from "../../../scripts/lib/tool-policy-packs.mjs";
import { resolveOmcStateRoot } from "../../../scripts/lib/state-root.mjs";

interface PolicyInfo {
  name: string;
  category: string;
  description: string;
  tools: string[];
}

export interface ToolPolicyContext {
  cwd: string;
  home?: string;
  out?: (line: string) => void;
}

const policies = POLICIES as PolicyInfo[];

const homeOf = (ctx: ToolPolicyContext): string => ctx.home ?? homedir();

const printerOf = (ctx: ToolPolicyContext): ((line: string) => void) => ctx.out ?? console.log;

// The escape sequences and control characters of a pack manifest are removed before `show` prints them, so a foreign manifest cannot
// move or hide the lines of the listing. The sequences are those of scripts/lib/report-metric.mjs, with the C1 controls added.
// eslint-disable-next-line no-control-regex
const ESCAPE_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]|\u009b[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/g;
const printable = (text: unknown): string => String(text).replace(ESCAPE_SEQUENCE, "").replace(CONTROL_CHARACTER, "");

async function stateDirOf(cwd: string): Promise<string> {
  return join(await resolveOmcStateRoot(cwd), "state");
}

/** Lists every catalog policy, marked on or off as the switch files enable it. */
export function toolPolicyList(ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  const config = loadToolPolicyConfig(ctx.cwd, homeOf(ctx));
  for (const policy of policies) {
    out(`${config.enabled.has(policy.name) ? "on " : "off"}  ${policy.name}  (${policy.category}; ${policy.tools.join(", ")})`);
  }
  // The enabled pack policies, with whether their file is ready: one that is not ready denies its declared tools under enforce mode.
  for (const name of [...config.enabled].filter(isPackPolicyName).sort()) {
    const { state, tools } = packPolicyState(name, homeOf(ctx)) as { state: string; tools: string[] };
    const ready = state === "ok" ? "checksum ok" : state === "missing" ? "not in its pack manifest" : "file missing or checksum mismatch";
    out(`on  ${name}  (pack policy; ${tools.map((tool) => printable(tool)).join(", ") || "no tools"}; ${ready})`);
  }
  return 0;
}

/** Describes one policy, whether it is enabled, and the parameters the switch files give it. */
export function toolPolicyShow(name: string, ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  const policy = policies.find((item) => item.name === name);
  if (!policy) {
    out(`omc tool-policy: unknown policy ${name}`);
    return 1;
  }
  const config = loadToolPolicyConfig(ctx.cwd, homeOf(ctx));
  out(policy.description);
  out(`category: ${policy.category}; tools: ${policy.tools.join(", ")}; enabled: ${config.enabled.has(name) ? "yes" : "no"}`);
  out(`parameters: ${JSON.stringify(config.paramsOf(name))}`);
  return 0;
}

// The switch files (project, local, user) that list the policy as enabled.
function filesEnabling(name: string, cwd: string, home: string): string[] {
  return (SCOPES as string[])
    .map((scope) => scopePath(scope, cwd, home) as string)
    .filter((path) => {
      if (!existsSync(path)) return false;
      try {
        const data = JSON.parse(readFileSync(path, "utf8"));
        return Array.isArray(data.enabledPolicies) && data.enabledPolicies.includes(name);
      } catch {
        return false;
      }
    });
}

/** Enables or disables a policy in one switch file (project, local or user). Disabling fails while another file still enables it. */
export function toolPolicySetEnabled(name: string, scope: string, enabled: boolean, ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  const home = homeOf(ctx);
  try {
    // The other switch files are checked before anything is written, so a refused disable leaves every file as it was.
    if (!enabled) {
      const target = scopePath(scope, ctx.cwd, home) as string;
      const holders = filesEnabling(name, ctx.cwd, home).filter((file) => file !== target);
      if (holders.length > 0) {
        out(`omc tool-policy: ${name} stays enabled by ${holders.join(", ")}; disable it in that file`);
        return 1;
      }
    }
    const path = setPolicyEnabled({ cwd: ctx.cwd, home, scope, name, enabled });
    if (!enabled && !existsSync(path)) {
      out(`${name} is not enabled in ${path}`);
      return 0;
    }
    out(`${enabled ? "enabled" : "disabled"} ${name} in ${path}`);
    return 0;
  } catch (error) {
    out(`omc tool-policy: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Enables or disables the guard set in the user switch file. Enabling logs the set's rules in observe (per rule) and never changes the global mode. */
export function toolPolicyGuardSet(action: string, ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  const home = homeOf(ctx);
  if (action !== "enable" && action !== "disable") {
    out(`omc tool-policy: guard-set takes enable or disable, not ${printable(action)}`);
    return 1;
  }
  const enabled = action === "enable";
  try {
    // Disabling checks the other switch files before anything is written, as toolPolicySetEnabled does.
    if (!enabled) {
      const user = scopePath("user", ctx.cwd, home) as string;
      const holders = [...new Set(GUARD_SET.flatMap((name: string) => filesEnabling(name, ctx.cwd, home)))].filter((file) => file !== user);
      if (holders.length > 0) {
        out(`omc tool-policy: the guard set stays enabled by ${holders.join(", ")}; disable those entries there`);
        return 1;
      }
    }
    const path = setGuardSet({ cwd: ctx.cwd, home, enabled }) as string;
    out(`${enabled ? "enabled" : "disabled"} the guard set (${GUARD_SET.join(", ")}) in ${path}`);
    if (enabled) {
      const config = loadToolPolicyConfig(ctx.cwd, home);
      const logged = GUARD_SET.filter((name: string) => config.observe.has(name));
      const enforced = GUARD_SET.filter((name: string) => config.enabled.has(name) && !config.observe.has(name));
      out(`observe (logged, not refused): ${logged.join(", ") || "none"}`);
      if (enforced.length > 0) out(`already enforced by your rules, unchanged: ${enforced.join(", ")}`);
    }
    return 0;
  } catch (error) {
    out(`omc tool-policy: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Sets the mode of the user switch file: observe logs each hit and lets the call through, enforce refuses or asks. */
export function toolPolicyMode(mode: string, ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  const home = homeOf(ctx);
  if (mode !== "observe" && mode !== "enforce") {
    out(`omc tool-policy: mode takes observe or enforce, not ${printable(mode)}`);
    return 1;
  }
  try {
    const path = setMode({ cwd: ctx.cwd, home, mode }) as string;
    out(`mode ${mode} in ${path}`);
    const effective = loadToolPolicyConfig(ctx.cwd, home).mode as string;
    if (effective !== mode) out(`the effective mode is ${effective}: another switch file sets it`);
    return 0;
  } catch (error) {
    out(`omc tool-policy: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Records the SHA-256 of a custom policy file, so the hook runs it until its bytes change. */
export function toolPolicyTrust(file: string, ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  try {
    const { path, sha256 } = trustPolicyFile({ path: resolve(ctx.cwd, file), cwd: ctx.cwd, home: homeOf(ctx) }) as { path: string; sha256: string };
    out(`trusted ${path} (sha256 ${sha256})`);
    return 0;
  } catch (error) {
    out(`omc tool-policy: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export interface PackAddOptions {
  all?: boolean;
  policies?: string[];
  categories?: string[];
  sha256?: string;
}

interface PackPolicyInfo {
  name: string;
  category: string;
  description: string;
  tools: string[];
  safeUnattended: boolean;
}

/** Installs a pack from a directory, a .tar.gz archive or an http(s) URL, and enables the selected policies. */
export async function toolPolicyPackAdd(source: string, options: PackAddOptions, ctx: ToolPolicyContext): Promise<number> {
  const out = printerOf(ctx);
  try {
    const result = (await addPack({
      source,
      cwd: ctx.cwd,
      home: homeOf(ctx),
      all: options.all === true,
      policies: options.policies ?? [],
      categories: options.categories ?? [],
      sha256Pin: options.sha256,
    })) as { name: string; enabled: string[]; removed: string[] };
    out(`added pack ${result.name}; enabled: ${result.enabled.join(", ") || "none"}`);
    if (result.removed.length > 0) out(`removed, the pack no longer has them: ${result.removed.join(", ")}`);
    return 0;
  } catch (error) {
    out(`omc tool-policy: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Prints the manifest of a pack and whether its checksums hold. No policy file is loaded. */
export async function toolPolicyPackShow(source: string, ctx: ToolPolicyContext): Promise<number> {
  const out = printerOf(ctx);
  try {
    const pack = (await showPack({ source })) as {
      name: string;
      version: string;
      minOmcVersion?: string;
      checksums: string;
      policies: PackPolicyInfo[];
    };
    out(`${printable(pack.name)} ${printable(pack.version)} (minOmcVersion ${printable(pack.minOmcVersion ?? "none")}); checksums ${pack.checksums}`);
    for (const policy of pack.policies) {
      const safe = policy.safeUnattended ? "safeUnattended" : "not safeUnattended";
      const tools = policy.tools.map((tool) => printable(tool)).join(", ");
      out(`  ${printable(policy.name)}  (${printable(policy.category)}; ${tools}; ${safe}) ${printable(policy.description)}`);
    }
    return 0;
  } catch (error) {
    out(`omc tool-policy: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** `show <name-or-source>`: a path, archive or URL that is not a catalog policy name is read as a pack. */
export async function toolPolicyShowTarget(target: string, ctx: ToolPolicyContext): Promise<number> {
  const isPack = !policies.some((item) => item.name === target) && (/[\\/]|\.(tar\.gz|tgz)$/.test(target) || existsSync(target));
  return isPack ? toolPolicyPackShow(target, ctx) : toolPolicyShow(target, ctx);
}

/** Deletes an installed pack and disables its policies. */
export function toolPolicyPackRemove(name: string, ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  try {
    removePack({ name, home: homeOf(ctx), cwd: ctx.cwd });
    out(`removed pack ${name}`);
    return 0;
  } catch (error) {
    out(`omc tool-policy: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export interface ToolPolicyTestOptions extends ToolPolicyContext {
  event?: string;
  tool: string;
  command?: string;
  path?: string;
  file?: string;
  expect: string;
}

const DECISIONS = ["allow", "ask", "deny", "instruct"];

/**
 * Runs one call through the switch (a dry run: enforce mode, no log rows), or through one policy file when --file is given.
 * Exits 0 when the decision is the expected one.
 */
export async function toolPolicyTest(options: ToolPolicyTestOptions): Promise<number> {
  const out = printerOf(options);
  const event = options.event ?? "PreToolUse";
  if (event !== "PreToolUse") {
    out(`omc tool-policy: only PreToolUse is tested, not ${event}`);
    return 1;
  }
  if (!DECISIONS.includes(options.expect)) {
    out("omc tool-policy: --expect must be allow, ask, deny or instruct");
    return 1;
  }
  if (options.file && !existsSync(resolve(options.cwd, options.file))) {
    out(`omc tool-policy: no such file ${options.file}`);
    return 2;
  }
  const toolInput = options.tool === "Bash" ? { command: options.command ?? "" } : { file_path: options.path ?? "" };
  const call = { eventType: "PreToolUse", toolName: options.tool, toolInput, payload: {}, sessionId: "" };
  const verdict = options.file
    ? await testPolicyFile({ file: resolve(options.cwd, options.file), call, timeoutMs: policyTimeoutMs() })
    : await evaluateToolPolicies({ toolName: options.tool, toolInput, cwd: options.cwd, home: homeOf(options), dryRun: true });
  const decision: string = verdict?.decision ?? "allow";
  const policy: string = verdict?.policy ?? "";
  out(`decision: ${decision}${policy ? ` (policy ${policy})` : ""}`);
  if (verdict?.reason) out(verdict.reason);
  if (!options.file && process.env.OMC_TOOL_POLICIES === "0") {
    out("note: OMC_TOOL_POLICIES=0 turns the switch off, so no policy ran for this call");
  }
  // A policy file that errors or times out is not a decision: exit 2, so it never passes as an expected allow.
  if (decision === "error" || decision === "timeout") return 2;
  return decision === options.expect ? 0 : 1;
}

export interface ToolPolicyBacktestOptions extends ToolPolicyContext {
  days?: number;
  session?: string;
}

interface CatalogPolicy {
  name: string;
  tools: string[];
  decide: (call: { toolName: string; toolInput: Record<string, unknown>; cwd: string; params: Record<string, unknown>; bash: unknown }) => {
    decision: string;
    reason: string;
  };
}

/** The Bash calls in the transcript lines that a search matched: the session, the command and the working directory of each. */
function bashCallsOf(matches: Array<{ sourcePath: string; line: number; sessionId: string }>): Array<{ sessionId: string; timestamp: string; command: string; cwd: string }> {
  const byFile = new Map<string, Map<number, string>>();
  for (const match of matches) {
    if (!match.sourcePath.endsWith(".jsonl")) continue;
    const lines = byFile.get(match.sourcePath) ?? new Map<number, string>();
    lines.set(match.line, match.sessionId);
    byFile.set(match.sourcePath, lines);
  }
  const calls: Array<{ sessionId: string; timestamp: string; command: string; cwd: string }> = [];
  for (const [path, lines] of byFile) {
    const text = readFileSync(path, "utf8").split("\n");
    for (const [lineNumber, matchSession] of lines) {
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(text[lineNumber - 1] ?? "") as Record<string, unknown>;
      } catch {
        continue;
      }
      const content = (entry.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as Array<Record<string, unknown>>) {
        const command = (block.input as { command?: unknown } | undefined)?.command;
        if (block.type !== "tool_use" || block.name !== "Bash" || typeof command !== "string") continue;
        calls.push({
          sessionId: typeof entry.sessionId === "string" ? entry.sessionId : matchSession,
          timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "-",
          command,
          cwd: typeof entry.cwd === "string" ? entry.cwd : "",
        });
      }
    }
  }
  return calls;
}

/**
 * Replays one policy on the Bash calls of the local transcripts from the last --days days (or one session), and prints each call
 * the policy refuses or asks about. The policy is a catalog name, or a policy file (a path ending in .mjs, run without trust). The
 * transcripts are found by the session history search.
 */
export async function toolPolicyBacktest(name: string, options: ToolPolicyBacktestOptions): Promise<number> {
  const out = printerOf(options);
  const isFile = name.endsWith(".mjs");
  const policy = isFile ? undefined : (POLICIES as CatalogPolicy[]).find((item) => item.name === name);
  if (!isFile && !policy) {
    out(`omc tool-policy: unknown policy ${name}`);
    return 1;
  }
  if (isFile && !existsSync(resolve(options.cwd, name))) {
    out(`omc tool-policy: no such file ${name}`);
    return 2;
  }
  const config = loadToolPolicyConfig(options.cwd, homeOf(options));
  if (policy && !policy.tools.includes("Bash")) {
    out(`omc tool-policy: backtest replays Bash calls; ${name} covers ${policy.tools.join(", ")}`);
    return 1;
  }
  const report = await searchSessionHistory({
    query: "Bash",
    limit: 100000,
    since: `${options.days ?? 7}d`,
    sessionId: options.session,
  });
  const calls = bashCallsOf(report.results);
  let hits = 0;
  for (const call of calls) {
    const result = policy
      ? decideCatalogPolicy(policy, {
          toolName: "Bash",
          toolInput: { command: call.command },
          cwd: call.cwd || options.cwd,
          params: config.paramsOf(policy.name),
          bash: bashPipelines(call.command),
        })
      : await testPolicyFile({
          file: resolve(options.cwd, name),
          call: { eventType: "PreToolUse", toolName: "Bash", toolInput: { command: call.command }, payload: {}, sessionId: call.sessionId },
          timeoutMs: policyTimeoutMs(),
        });
    // A file that errors or times out stops the replay: its reason is the first error, and no later call is read as a clean run.
    if (result.decision === "error" || result.decision === "timeout") {
      out(`omc tool-policy: ${name} failed on a Bash call (${result.decision}): ${result.reason}`);
      return 2;
    }
    // A policy file whose module lists other events or tools than PreToolUse on Bash runs for no call: say so and stop.
    if (result.skipped === true) {
      out(`omc tool-policy: ${name} does not cover Bash calls on PreToolUse (its module lists other events or tools); nothing was replayed`);
      return 1;
    }
    if (result.decision === "allow") continue;
    hits += 1;
    // Both secret masks run before the command is printed: the Jev mask (a bearer token, the password in a URL, the -u password) and the
    // catalog's argv mask (a flag or assignment named password, token or secret, with a value after a space).
    out(`${call.timestamp} ${call.sessionId} ${result.decision}: ${maskArgv(maskSecrets(call.command)).slice(0, 200)}`);
  }
  out(`${hits} hit(s) in ${calls.length} Bash call(s)`);
  return 0;
}

/** Prints the switch: its files, the mode, the enabled policies, and the number of logged hits. */
export async function toolPolicyStatus(ctx: ToolPolicyContext): Promise<number> {
  const out = printerOf(ctx);
  const home = homeOf(ctx);
  const config = loadToolPolicyConfig(ctx.cwd, home);
  out(`switch: ${process.env.OMC_TOOL_POLICIES === "0" ? "off (OMC_TOOL_POLICIES=0)" : "on"}`);
  for (const scope of SCOPES as string[]) {
    const path = scopePath(scope, ctx.cwd, home) as string;
    out(`${scope}: ${path}${existsSync(path) ? "" : " (missing)"}`);
  }
  out(`mode: ${config.mode}`);
  out(`enabled: ${[...config.enabled].join(", ") || "none"}`);
  out(`OMC_TOOL_POLICY_TIMEOUT_MS: ${process.env.OMC_TOOL_POLICY_TIMEOUT_MS ?? "unset (3000 ms)"}`);
  out(`OMC_TOOL_POLICY_NO_DOWNLOAD: ${process.env.OMC_TOOL_POLICY_NO_DOWNLOAD ?? "unset"}`);
  const summary = summarizeToolPolicyLog(await stateDirOf(ctx.cwd));
  out(`logged hits: ${summary.rows}`);
  return 0;
}

/** Summarises the hit log: the count of each decision per policy. */
export async function toolPolicyReview(ctx: ToolPolicyContext): Promise<number> {
  const out = printerOf(ctx);
  const stateDir = await stateDirOf(ctx.cwd);
  const summary = summarizeToolPolicyLog(stateDir);
  out(`log: ${join(stateDir, LOG_FILE)}`);
  out(`${summary.rows} logged hits`);
  for (const [policy, counts] of Object.entries(summary.policies as Record<string, Record<string, number>>)) {
    const decisions = Object.entries(counts).map(([decision, count]) => `${decision} ${count}`);
    out(`${policy}: ${decisions.join(", ")}`);
  }
  return 0;
}
