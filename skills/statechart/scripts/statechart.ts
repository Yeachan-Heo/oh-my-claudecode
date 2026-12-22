#!/usr/bin/env node
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
// import.meta.dirname needs Node 21.2/20.11; derive the directory portably.
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
import { killGroup } from "./kill.ts";
import { messageOf } from "./run.ts";
import { shortName } from "./lean/ir.ts";
import { type LeanInput, parseLeanArgs } from "./lean/run.ts";

type Input =
  | { kind: "tla"; file: string; config: string; view?: string; out?: string }
  | (LeanInput & { kind: "lean" });

const USAGE = `Usage: statechart SPEC.tla [--config FILE] [--view FILE] [--out DIR]
       statechart FILE.lean THEOREM [--tactics] [--view FILE] [--out DIR]

Lean mode requires an existing, approved Lean v4.34.1 installation in LEAN_SYSROOT.
It never installs Lean or downloads dependencies. It writes report.md, lemmas.mmd,
proof.mmd when tactics are available, and facts.json. --tactics shows tactic text.
Lean --view exports title, lemma(), group(), branch(), or caseLabel(). Default output:
THEOREM-proof beside FILE.lean, using the theorem's final name component. Exit 0 means
clean; exit 1 means a complete report with trust findings. Exit 2 and cancellation
publish nothing.

Checks SPEC.tla with TLC and draws its state graph as Mermaid. Above 500 states, the chart
draws only the paths to the rules that break, and with no rule broken there is no chart.mmd.
  --config FILE  TLC config. Default: SPEC.cfg beside the spec.
  --view FILE    TLA only. A module that exports state(vars) and, if you want, step(action, from, to),
                 group(vars), colors, and title. state() returns a string for a flat chart, an
                 array for parent states, or an object for regions. Default: each state's values.
                 colors (TLA) gives each group blue, orange, purple, yellow, teal, tan, or pink.
  --out DIR      Where to write report.md, chart.mmd, tlc.out, and tlc-RULE.out for each
                 property that breaks and each rule that breaks off the chart. The folder must
                 be new or empty. Default: SPEC-chart.
Exit code: TLC's own on the config as written: 0 when every rule holds, 1 when a rule breaks,
and 2 when TLC stops with an error, a signal kills the check, or the command cannot run. 130 or
143 when SIGINT or SIGTERM stops the check. Only exits 0 and 1 write output.`;

let stop: NodeJS.Signals | undefined;
const stopped = new Promise<void>((resolve) => {
  for (const name of ["SIGINT", "SIGTERM"] as const)
    process.on(name, () => {
      stop ??= name;
      resolve();
    });
});

let input: Input;
try {
  const argv = process.argv.slice(2);
  const args = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" }, view: { type: "string" }, out: { type: "string" },
      tactics: { type: "boolean" },
    },
  });
  const [file] = args.positionals;
  if (file?.endsWith(".lean")) input = { kind: "lean", ...parseLeanArgs(argv) };
  else {
    if (args.positionals.length !== 1 || !file?.endsWith(".tla"))
      throw new Error("Give one SPEC.tla. For Lean, give FILE.lean and THEOREM.");
    if (args.values.tactics !== undefined) throw new Error("--tactics is only for FILE.lean.");
    if (Object.values(args.values).some((value) => value === ""))
      throw new Error("--config, --view, and --out need non-empty paths.");
    input = { kind: "tla", file, config: args.values.config ?? file.replace(/\.tla$/, ".cfg"),
      view: args.values.view, out: args.values.out };
  }
} catch (error) {
  console.error(`${messageOf(error)}\n\n${USAGE}`);
  process.exit(2);
}

const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error ? error.code : undefined;

try {
  if (input.kind === "tla" && !fs.existsSync(input.config))
    throw new Error(`Cannot find the TLC config ${input.config}. Pass --config FILE.`);
  const out = input.out ?? (input.kind === "tla"
    ? input.file.replace(/\.tla$/, "-chart")
    : path.join(path.dirname(input.file), `${shortName(input.theorem)}-proof`));
  let entries: string[] = [];
  let dest: string;
  try {
    entries = fs.readdirSync(out);
    dest = fs.realpathSync(out);
  } catch (error) {
    if (codeOf(error) !== "ENOENT")
      throw new Error(
        `${out} cannot be the output folder. ${messageOf(error)}. Pass --out with a new folder.`,
        { cause: error },
      );
    if (fs.lstatSync(out, { throwIfNoEntry: false }))
      throw new Error(
        `${out} cannot be the output folder. It is a broken link. Pass --out with a new folder.`,
        { cause: error },
      );
    dest = path.resolve(out);
  }
  if (entries.length)
    throw new Error(
      `${out} is not empty. It has ${entries.sort()[0]}. The command writes only to a new or empty folder. Pass --out with a new folder.`,
    );

  let base = path.dirname(dest);
  while (!fs.existsSync(base)) base = path.dirname(base);
  const stage = fs.mkdtempSync(path.join(base, `.${path.basename(dest)}.statechart-`));
  const done = path.join(stage, "done");
  let tmp: string | undefined;
  let janitor: ChildProcess | undefined;
  let exitCode: number;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-"));
    const runtime = process.versions.deno
      ? [
          "run",
          "--quiet",
          "--no-prompt",
          "--allow-read",
          "--allow-write",
          "--allow-run",
          "--allow-env",
        ]
      : process.execArgv;
    const worker = spawn(
      process.execPath,
      [
        ...runtime,
        path.join(scriptDir, "worker.ts"),
        stage,
        ...(input.kind === "lean"
          ? [input.file, input.theorem, ...(input.tactics ? ["--tactics"] : []),
              ...(input.view ? ["--view", input.view] : [])]
          : [input.file, input.config, ...(input.view ? [input.view] : [])]),
      ],
      {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", "inherit", "inherit"],
        env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
      },
    );
    janitor = spawn(
      process.execPath,
      [...runtime, path.join(scriptDir, "janitor.ts"), String(worker.pid), stage, tmp],
      { detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] },
    );
    const toJanitor = janitor.stdin;
    toJanitor?.on("error", () => {});
    const exited = new Promise<number>((resolve) =>
      worker.on("exit", (code) => {
        // Tell the janitor the worker exited on its own: on Windows the pid
        // can belong to another process by the time this pipe closes.
        toJanitor?.write("exited\n");
        resolve(code ?? 2);
      }),
    );
    await Promise.race([stopped, exited]);
    // Before escalating to a group SIGKILL, give the worker a graceful
    // window: its handler kills and awaits the JVM it spawned, so a
    // container whose PID 1 does not reap is not left a defunct process per
    // cancellation. The escalation still fires when the worker ignores the
    // TERM or the grace period lapses.
    if (worker.exitCode === null && worker.signalCode === null && typeof worker.pid === "number") {
      try {
        process.kill(-worker.pid, "SIGTERM");
      } catch {
        // The worker may have just exited; the group kill below still runs.
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000).unref?.())]);
    }
    const running = worker.exitCode === null && worker.signalCode === null;
    const groupOutlivesWorker = process.platform !== "win32";
    if (worker.pid !== undefined && (running || groupOutlivesWorker)) await killGroup(worker.pid);
    const verdict = await exited;
    if (stop) {
      console.error(`${stop} stopped the check, so the command wrote nothing.`);
      exitCode = 128 + os.constants.signals[stop];
    } else if (worker.signalCode) {
      console.error(`${worker.signalCode} killed the check, so the command wrote nothing.`);
      exitCode = 2;
    } else if ((verdict === 0 || verdict === 1) && fs.existsSync(done)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try {
        // Windows cannot rename over an empty directory. rmdir refuses a
        // concurrent file, so an output created while checking is preserved.
        if (process.platform === "win32" && fs.existsSync(dest)) fs.rmdirSync(dest);
        fs.renameSync(done, dest);
      } catch (error) {
        if (codeOf(error) !== "ENOTEMPTY" && codeOf(error) !== "EEXIST") throw error;
        throw new Error(
          `${path.join(out, fs.readdirSync(dest).sort()[0])} appeared while the check ran, so the command wrote nothing. Pass --out with a new folder.`,
          { cause: error },
        );
      }
      process.stdout.write(fs.readFileSync(path.join(dest, "report.md")));
      console.log(`\nWrote ${out}`);
      exitCode = verdict;
    } else exitCode = 2;
  } finally {
    // Cleanup failure must not flip the delivered verdict: on Windows a
    // freshly written file can stay handle-held (Defender, TLC's java
    // flushing) long enough to exhaust rmSync's retries. Warn and move on —
    // the janitor removes the same dirs when this process's pipe closes.
    for (const dir of [stage, tmp]) {
      if (!dir) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      } catch (e) {
        console.log(`[statechart] cleanup left ${dir}: ${(e as Error).message}`);
      }
    }
    if (janitor) {
      janitor.kill("SIGKILL");
      // The janitor is detached, so nothing else reaps it: in a container
      // whose PID 1 does not reap, exiting before its exit event leaves a
      // defunct process per run. Wait for it to die first.
      const reaper = janitor;
      if (reaper.exitCode === null && reaper.signalCode === null) {
        await new Promise<void>((resolve) => reaper.once("exit", () => resolve()));
      }
    }
  }
  process.exit(exitCode);
} catch (error) {
  console.error(messageOf(error));
  process.exit(2);
}
