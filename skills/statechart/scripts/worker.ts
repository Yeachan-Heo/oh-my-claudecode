import { Buffer } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";
import { checkView } from "./frontends/view.ts";
import { checkLean, parseLeanArgs, terminateLeanChildren } from "./lean/run.ts";
import { compile } from "./pipeline.ts";
import { check, messageOf, terminateChildren } from "./run.ts";

export function stageOutput(stage: string, files: ReadonlyMap<string, string | Iterable<string | Uint8Array>>) {
  const draft = path.join(stage, "draft");
  fs.mkdirSync(draft);
  for (const [name, parts] of files) {
    const fd = fs.openSync(path.join(draft, name), "wx");
    try {
      if (typeof parts === "string") fs.writeSync(fd, parts);
      else for (const part of parts) fs.writeSync(fd, typeof part === "string" ? Buffer.from(part) : part);
      fs.writeSync(fd, "\n");
    } finally {
      fs.closeSync(fd);
    }
  }
  fs.renameSync(draft, path.join(stage, "done"));
}

async function runWorker() {
  const controller = new AbortController();
  let stopping = false;
  const stop = (exitCode: number) => {
    if (stopping) return;
    stopping = true;
    controller.abort();
    // Reap both backends before the parent escalates to a group kill.
    void Promise.all([terminateChildren(), terminateLeanChildren()]).then(
      () => process.exit(exitCode),
      (error) => { console.error(messageOf(error)); process.exit(2); },
    );
  };
  process.on("SIGTERM", () => stop(2));
  process.on("SIGINT", () => stop(130));

  const [stage, ...args] = process.argv.slice(2);
  try {
    let output: ReturnType<typeof compile> | Awaited<ReturnType<typeof checkLean>>;
    if (args[0]?.endsWith(".lean")) {
      output = await checkLean({ ...parseLeanArgs(args), signal: controller.signal });
    } else {
      const [specFile, configFile, viewFile] = args;
      const view = checkView(
        viewFile ? await import(pathToFileURL(path.resolve(viewFile)).href) : {}, inspect,
      );
      output = compile(await check(specFile, configFile), view);
    }
    if (!stopping) {
      stageOutput(stage, output.files);
      process.exit(output.exit);
    }
  } catch (error) {
    // A signal sent to the process group can close the TLC child before this
    // process runs its queued handler, so give a pending stop a moment to land.
    if (!stopping) await sleep(100, undefined, { signal: controller.signal }).catch(() => {});
    if (!stopping) {
      console.error(messageOf(error));
      process.exit(2);
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url)
  await runWorker();
