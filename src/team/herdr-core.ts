import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { HerdrExecOptions } from "./herdr-session.js";
import { isCorePane, isCoreWorkspace } from "./pane-id.js";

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

export interface CoreWorkerTerminal {
  paneId: string;
  name?: string;
}

/** Live labelled team worker terminals on the local core for the rate-limit detector. */
export async function listCoreWorkerPanes(options: HerdrExecOptions): Promise<CoreWorkerTerminal[]> {
  const { terminals } = JSON.parse(await hc(["ls", "--json"], options));
  if (!Array.isArray(terminals)) throw new Error("Invalid hc ls response");
  const panes: CoreWorkerTerminal[] = [];
  for (const terminal of terminals) {
    if (!terminal || typeof terminal !== "object") continue;
    const { address, labels, name, state } = terminal as {
      address?: unknown;
      labels?: Record<string, unknown>;
      name?: unknown;
      state?: unknown;
    };
    if (state !== "live" || typeof address !== "string" || !labels || typeof labels !== "object") continue;
    const team = labels["omc.team"];
    const worker = labels["omc.worker"];
    if (typeof team !== "string" || !isCoreWorkspace(team) || typeof worker !== "string" || worker.length === 0) continue;
    const paneId = `${team}:${address}`;
    if (!isCorePane(paneId)) continue;
    panes.push(typeof name === "string" && name.length > 0 ? { paneId, name } : { paneId });
  }
  return panes;
}

async function coreIdentity(options: HerdrExecOptions): Promise<string> {
  const status = JSON.parse(await hc(["server", "status", "--json"], options));
  const id = status?.core?.id;
  if (typeof id !== "string" || id.length === 0 || id.includes("/")) {
    throw new Error("Invalid hc server status response");
  }
  return id;
}

export async function coreCommand(pane: string, command: "send" | "keys" | "read" | "kill", args: string[], options: HerdrExecOptions): Promise<string> {
  if (!isCorePane(pane)) throw new Error("Missing or foreign hc terminal");
  const [id, address] = pane.split(":");
  // Bind to the core identity observed before the inventory lookup: hc accepts
  // `coreId/address` only on that core, so a restart or server switch between
  // the label check and the command cannot act on another team's local tN.
  const coreId = await coreIdentity(options);
  if (!(await corePanes(id, options, command === "read")).includes(pane)) {
    if (command === "kill") return "";
    throw new Error("Missing or foreign hc terminal");
  }
  return hc([command, `${coreId}/${address}`, ...args], options);
}
