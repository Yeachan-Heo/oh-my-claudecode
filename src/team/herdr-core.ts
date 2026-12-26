import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { HerdrExecOptions } from "./herdr-session.js";
import { isCorePane } from "./pane-id.js";

const exec = promisify(execFile);

async function hc(args: string[], options: HerdrExecOptions): Promise<string> {
  const { stdout } = await (options.execFn ?? exec)("hc", args, {
    env: options.env,
    timeout: options.timeoutMs ?? 20_000,
    encoding: "utf8",
  });
  return stdout;
}

// Core has no workspaces. A per-launch label scopes local addresses (t1,
// t2, ...) even across server changes or concurrent runs of the same team.
export async function createCoreWorkspace(): Promise<string> {
  const id = `hc${randomUUID().replaceAll("-", "")}`;
  await corePanes(id, {});
  return id;
}

export async function corePanes(id: string, options: HerdrExecOptions, includeFinished = false): Promise<string[]> {
  const args = ["ls", "--label", `omc.team=${id}`, "--json"];
  if (includeFinished) args.push("--all");
  const { terminals } = JSON.parse(await hc(args, options));
  if (!Array.isArray(terminals)) throw new Error("Invalid hc ls response");
  return terminals.map(({ address, state }) => {
    const pane = `${id}:${address}`;
    if ((state !== "live" && !(includeFinished && state === "finished")) || !isCorePane(pane)) {
      throw new Error("Invalid hc terminal");
    }
    return pane;
  });
}

export async function createCoreWorker(id: string, cwd: string, label: string, options: HerdrExecOptions) {
  const name = `${label}-${randomUUID().slice(0, 8)}`;
  const { address } = JSON.parse(await hc([
    "run", "--bg", "--no-parent", "--name", name, "--cwd", cwd, "--label", `omc.team=${id}`,
    "--label", `omc.worker=${label}`, "--json", "--", "bash", "--noprofile", "--norc", "-i",
  ], options));
  const paneId = `${id}:${address}`;
  if (!isCorePane(paneId)) throw new Error("Invalid hc run address");
  return { paneId, tabId: address as string };
}

export async function coreCommand(pane: string, command: "send" | "keys" | "read" | "kill", args: string[], options: HerdrExecOptions): Promise<string> {
  const [id, address] = pane.split(":");
  if (!(await corePanes(id, options, command === "read")).includes(pane)) {
    if (command === "kill") return "";
    throw new Error("Missing or foreign hc terminal");
  }
  return hc([command, address, ...args], options);
}
