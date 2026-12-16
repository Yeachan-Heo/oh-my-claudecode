/*
SPDX-License-Identifier: MIT
Copyright (c) 2026 Lauren Tan
Adapted for native OMC from pstack at c6a1d764ee9eb0308ee099e17c04e566c76128b9.
Source: skills/statechart/scripts/lean/run.ts
The MIT license is reproduced in ir.ts.
*/
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect, parseArgs } from "node:util";
import { parseFacts } from "./frontends/facts.ts";
import { checkLeanView } from "./frontends/view.ts";
import { type CompileOutput, type Facts, shortName, SUPPORTED_LEAN } from "./ir.ts";
import { checkFactsIdentity } from "./passes/check.ts";
import { compileLean } from "./pipeline.ts";
import { approvedToolchain, assertSupportedLean, lakeSetupArgs, parseLeanToolchain } from "./toolchain.ts";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const liveChildren = new Set<ChildProcess>();
const stopping = new WeakMap<ChildProcess, Promise<void>>();
const messageOf = (error: unknown) => error instanceof Error ? error.message : inspect(error);
const aborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new Error("Lean check canceled; no output was published.");
};

// Windows paths are case-insensitive: the official Lean binary can print the
// approved directory with a different drive-letter case than the operator's
// LEAN_SYSROOT spelling. path.relative applies the platform's own comparison
// rules (case-insensitive on win32), so an empty result means the same
// directory. Both sides must be absolute: a relative spelling such as "."
// resolves against the process cwd and would otherwise match it. A foreign,
// relative or missing prefix stays rejected.
export function sameDirectory(left: string, right: string): boolean {
  if (!path.isAbsolute(left) || !path.isAbsolute(right)) return false;
  try {
    return path.relative(fs.realpathSync(left), fs.realpathSync(right)) === "";
  } catch {
    return false;
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  const pending = stopping.get(child);
  if (pending) return pending;
  if (!liveChildren.has(child)) return;
  const stop = new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    child.once("close", () => { clearTimeout(timer); resolve(); });
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        const taskkill = path.join(process.env.SystemRoot ?? "C:/Windows", "System32/taskkill.exe");
        const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])], {
          stdio: "ignore", windowsHide: true,
        });
        killer.on("error", () => child.kill(signal));
      } else {
        child.kill(signal);
      }
    };
    kill("SIGTERM");
    timer = setTimeout(() => kill("SIGKILL"), 1_000);
    timer.unref();
  });
  stopping.set(child, stop);
  return stop;
}

export async function terminateLeanChildren(): Promise<void> {
  await Promise.all([...liveChildren].map(stopChild));
}

async function runChild(input: {
  file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string; status: number | null }> {
  aborted(input.signal);
  return new Promise((resolve, reject) => {
    const child = spawn(input.file, input.args, {
      cwd: input.cwd, env: input.env, stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    liveChildren.add(child);
    let stdout = "";
    let stderr = "";
    let size = 0;
    let failure: Error | undefined;
    const collect = (chunk: string, which: "stdout" | "stderr") => {
      size += Buffer.byteLength(chunk);
      if (size > 64 * 1024 * 1024) {
        failure ??= new Error("Lean tool output exceeded 64 MiB.");
        void stopChild(child);
      } else if (which === "stdout") stdout += chunk;
      else stderr += chunk;
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => collect(chunk, "stdout"));
    child.stderr.on("data", (chunk: string) => collect(chunk, "stderr"));
    const onAbort = () => {
      failure ??= new Error("Lean check canceled; no output was published.");
      void stopChild(child);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    child.on("error", (error) => { failure = error; });
    child.on("close", (status, signal) => {
      liveChildren.delete(child);
      input.signal?.removeEventListener("abort", onAbort);
      if (failure) reject(failure);
      else if (signal) reject(new Error(`Lean tool terminated by ${signal}.`));
      else resolve({ status, stdout, stderr });
    });
  });
}

export function findPackageRoot(file: string): {
  dir: string; hasLakefile: boolean; toolchainFile: string | undefined;
} {
  const start = path.dirname(path.resolve(file));
  let dir = start;
  let toolchainFile: string | undefined;
  for (;;) {
    const pin = path.join(dir, "lean-toolchain");
    if (!toolchainFile && fs.existsSync(pin)) toolchainFile = pin;
    if (["lakefile.lean", "lakefile.toml"].some((name) => fs.existsSync(path.join(dir, name))))
      return { dir, hasLakefile: true, toolchainFile };
    const parent = path.dirname(dir);
    if (parent === dir) return { dir: start, hasLakefile: false, toolchainFile };
    dir = parent;
  }
}

export type LeanInput = {
  file: string;
  theorem: string;
  tactics?: boolean;
  view?: string;
  out?: string;
  signal?: AbortSignal;
};

export function parseLeanArgs(argv: readonly string[]): LeanInput {
  const { values, positionals } = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: { tactics: { type: "boolean" }, view: { type: "string" }, out: { type: "string" } },
  });
  if (positionals.length !== 2 || !positionals[0].endsWith(".lean") || !positionals[1].trim())
    throw new Error("Give FILE.lean and THEOREM. Usage: statechart FILE.lean THEOREM [--tactics] [--view FILE] [--out DIR]");
  if (values.view === "" || values.out === "") throw new Error("--view and --out need non-empty paths.");
  return { file: positionals[0], theorem: positionals[1], ...values };
}

export async function extractFactsBatch(input: {
  file: string; theorems: readonly string[]; signal?: AbortSignal;
}): Promise<Facts[]> {
  aborted(input.signal);
  if (!input.theorems.length || input.theorems.some((name) => !name.trim()))
    throw new Error("Give at least one non-empty theorem name.");
  const file = path.resolve(input.file);
  if (!file.endsWith(".lean") || !fs.existsSync(file) || !fs.statSync(file).isFile())
    throw new Error(`Cannot find Lean file ${input.file}.`);
  const pkg = findPackageRoot(file);
  if (pkg.toolchainFile) assertSupportedLean(parseLeanToolchain(fs.readFileSync(pkg.toolchainFile, "utf8")));
  const toolchain = approvedToolchain();
  const tool = (binary: string, args: string[]) => runChild({
    file: binary, args, cwd: pkg.dir, env: toolchain.env, signal: input.signal,
  });
  const version = await tool(toolchain.lean, ["--version"]);
  if (version.status !== 0 || !/\bversion 4\.34\.1(?:,|\s|\))/.test(version.stdout))
    throw new Error(`Approved sysroot requires Lean ${SUPPORTED_LEAN}; lean --version returned ${version.stdout.trim() || version.stderr.trim() || version.status}.`);
  const prefix = await tool(toolchain.lean, ["--print-prefix"]);
  if (prefix.status !== 0 || !sameDirectory(prefix.stdout.trim(), toolchain.sysroot))
    throw new Error("Lean --print-prefix does not match the approved LEAN_SYSROOT.");
  const lakeVersion = await tool(toolchain.lake, ["--version"]);
  if (lakeVersion.status !== 0 || !/\bLean version 4\.34\.1(?:,|\s|\))/.test(lakeVersion.stdout))
    throw new Error(`Lake must use Lean ${SUPPORTED_LEAN} from the same approved sysroot.`);

  let setup: string;
  if (pkg.hasLakefile) {
    // setup-file must consume an already prepared package. Never bootstrap a
    // checkout or fetch dependencies/cache artifacts during a proof check.
    if (!fs.existsSync(path.join(pkg.dir, "lake-manifest.json")) || !fs.existsSync(path.join(pkg.dir, ".lake")))
      throw new Error("Lake package is not prepared. A local lake-manifest.json and .lake directory are required; automatic preparation is disabled.");
    const result = await tool(toolchain.lake, lakeSetupArgs(path.relative(pkg.dir, file)));
    if (result.status !== 0)
      throw new Error(`lake setup-file failed without building or downloading:\n${result.stderr.trim() || result.stdout.trim()}`);
    setup = result.stdout.trim();
    JSON.parse(setup);
  } else {
    setup = JSON.stringify({
      name: path.basename(file, ".lean"), isModule: false, importArts: {}, dynlibs: [], plugins: [], options: {},
    });
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omc-statechart-lean-"));
  try {
    const setupPath = path.join(tmp, "setup.json");
    const factsPath = path.join(tmp, "facts.ndjson");
    fs.writeFileSync(setupPath, setup);
    const relative = path.relative(pkg.dir, file);
    const result = await tool(toolchain.lean, ["--run", path.join(scriptDir, "Extract.lean"), setupPath, factsPath, relative, ...input.theorems]);
    if (result.status !== 0)
      throw new Error(`Lean extraction failed (exit ${result.status}):\n${result.stderr.trim() || result.stdout.trim()}`);
    aborted(input.signal);
    if (!fs.existsSync(factsPath)) throw new Error("Lean extraction produced no facts file.");
    const lines = fs.readFileSync(factsPath, "utf8").split(/\r?\n/).filter((line) => line.trim());
    if (lines.length !== input.theorems.length)
      throw new Error(`Lean extraction returned ${lines.length} results for ${input.theorems.length} theorems.`);
    return lines.map((line, index) => {
      const facts = parseFacts(line);
      checkFactsIdentity(facts, { file: relative, theorem: input.theorems[index] });
      return facts;
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

export async function extractFacts(input: Pick<LeanInput, "file" | "theorem" | "signal">): Promise<Facts> {
  const [facts] = await extractFactsBatch({ file: input.file, theorems: [input.theorem], signal: input.signal });
  return facts;
}

export async function checkLean(input: LeanInput): Promise<CompileOutput> {
  aborted(input.signal);
  const view = input.view === undefined ? undefined : checkLeanView(
    await import(pathToFileURL(path.resolve(input.view)).href), inspect,
  );
  const facts = await extractFacts(input);
  aborted(input.signal);
  return compileLean(facts, { view, tactics: input.tactics });
}

export function publishLeanOutput(output: CompileOutput, out: string, signal?: AbortSignal): string {
  aborted(signal);
  const dest = path.resolve(out);
  const checkDestination = () => {
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink()))
      throw new Error(`${out} cannot be the output folder. Use a new or empty directory, not a file or link.`);
    if (stat && fs.readdirSync(dest).length)
      throw new Error(`${out} is not empty. The command writes only to a new or empty folder.`);
    return stat;
  };
  const original = checkDestination();
  let base = path.dirname(dest);
  while (!fs.existsSync(base)) base = path.dirname(base);
  const stage = fs.mkdtempSync(path.join(base, ".statechart-lean-"));
  try {
    const draft = path.join(stage, "draft");
    fs.mkdirSync(draft);
    for (const [name, text] of output.files) {
      if (!["report.md", "lemmas.mmd", "proof.mmd", "facts.json"].includes(name))
        throw new Error(`Unexpected Lean output filename ${name}.`);
      fs.writeFileSync(path.join(draft, name), `${text}\n`, { flag: "wx" });
    }
    aborted(signal);
    const current = checkDestination();
    if (current && (!original || current.ino !== original.ino || current.dev !== original.dev))
      throw new Error(`${out} appeared or changed while the check ran; no output was published.`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // Windows cannot rename over an empty directory. Recheck after removing
    // only that empty directory; rename still refuses a concurrently filled one.
    if (current) fs.rmdirSync(dest);
    try {
      fs.renameSync(draft, dest);
    } catch (error) {
      if (original && !fs.existsSync(dest)) fs.mkdirSync(dest);
      throw error;
    }
    return dest;
  } finally {
    try { fs.rmSync(stage, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
    catch (error) { console.error(`[statechart] cleanup left ${stage}: ${messageOf(error)}`); }
  }
}

export type LeanRunResult = { exit: 0 | 1; out: string; report: string } | { exit: 2; error: string };

export async function runLean(argv: readonly string[], options: { signal?: AbortSignal } = {}): Promise<LeanRunResult> {
  try {
    const input = { ...parseLeanArgs(argv), signal: options.signal };
    const output = await checkLean(input);
    const out = input.out ?? path.join(path.dirname(input.file), `${shortName(input.theorem)}-proof`);
    return { exit: output.exit, out: publishLeanOutput(output, out, input.signal), report: output.report };
  } catch (error) {
    return { exit: 2, error: messageOf(error) };
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const result = await runLean(process.argv.slice(2), { signal: controller.signal });
  if (result.exit === 2) console.error(result.error);
  else process.stdout.write(`${result.report}\n\nWrote ${result.out}\n`);
  await terminateLeanChildren();
  process.exitCode = result.exit;
}
