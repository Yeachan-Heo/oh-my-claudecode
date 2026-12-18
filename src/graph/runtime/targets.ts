/**
 * Graph execution targets (OMC_GRAPH_TARGETS=1).
 *
 * A named target runs `command` nodes in a Docker or Podman container, or in a Kubernetes pod.
 * Targets are registered in `.omc/graph-targets.json` and selected per run with `--target NAME`.
 * Without a target a run stays local, as before. Everything here sits behind the switch.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteFileSync } from "../../lib/atomic-write.js";
import { isContainerImageReference } from "../../team/container-launch.js";

export const GRAPH_TARGETS_SWITCH = "OMC_GRAPH_TARGETS";

/** A registered target. The local run is the absence of a target, so it is not a kind here. */
export type GraphTarget =
  | { readonly kind: "docker"; readonly image: string }
  | { readonly kind: "podman"; readonly image: string }
  | {
      readonly kind: "kubernetes";
      readonly image: string;
      readonly namespace: string;
      readonly context: string;
    };

/** Refusal of a target operation: switch off, unknown or invalid target, dirty tree, resume mismatch. */
export class GraphTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphTargetError";
  }
}

const TARGET_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const KUBE_NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const KUBE_CONTEXT = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/;

export function graphTargetsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[GRAPH_TARGETS_SWITCH] === "1";
}

export function assertGraphTargetsEnabled(env: NodeJS.ProcessEnv): void {
  if (!graphTargetsEnabled(env)) {
    throw new GraphTargetError(`graph targets are disabled: set ${GRAPH_TARGETS_SWITCH}=1`);
  }
}

/** Registry location for the project in `cwd`. */
export function graphTargetRegistryPath(cwd: string): string {
  return join(cwd, ".omc", "graph-targets.json");
}

/** Validates one registry entry and returns it in its canonical shape. */
export function parseGraphTarget(value: unknown): GraphTarget {
  if (typeof value !== "object" || value === null) {
    throw new GraphTargetError("graph target must be an object");
  }
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  const image = record.image;
  if (typeof image !== "string" || !isContainerImageReference(image)) {
    throw new GraphTargetError(`invalid image reference ${JSON.stringify(image)}`);
  }
  if (kind === "docker" || kind === "podman") {
    return { kind, image };
  }
  if (kind === "kubernetes") {
    const { namespace, context } = record;
    if (typeof namespace !== "string" || !KUBE_NAMESPACE.test(namespace)) {
      throw new GraphTargetError(`invalid kubernetes namespace ${JSON.stringify(namespace)}`);
    }
    if (typeof context !== "string" || !KUBE_CONTEXT.test(context)) {
      throw new GraphTargetError(`invalid kubectl context ${JSON.stringify(context)}`);
    }
    return { kind: "kubernetes", image, namespace, context };
  }
  throw new GraphTargetError(`unknown target kind ${JSON.stringify(kind)}`);
}

/** Named targets in the registry file; a missing file is an empty registry. */
export function listGraphTargets(registryPath: string): Record<string, GraphTarget> {
  if (!existsSync(registryPath)) return {};
  const parsed: unknown = JSON.parse(readFileSync(registryPath, "utf8"));
  const targets = (parsed as { targets?: unknown } | null)?.targets;
  if (typeof targets !== "object" || targets === null || Array.isArray(targets)) {
    throw new GraphTargetError(`graph target registry is malformed: ${registryPath}`);
  }
  const entries: Record<string, GraphTarget> = {};
  for (const [name, value] of Object.entries(targets)) {
    entries[name] = parseGraphTarget(value);
  }
  return entries;
}

function writeRegistry(registryPath: string, targets: Record<string, GraphTarget>): void {
  const content = `${JSON.stringify({ targets }, null, 2)}\n`;
  atomicWriteFileSync(registryPath, content);
}

function assertTargetName(name: string): void {
  if (!TARGET_NAME.test(name)) {
    throw new GraphTargetError(`invalid graph target name ${JSON.stringify(name)}`);
  }
}

/** Adds or replaces a named target. `value` is validated before anything is written. */
export function addGraphTarget(registryPath: string, name: string, value: unknown): void {
  assertTargetName(name);
  const target = parseGraphTarget(value);
  const targets = listGraphTargets(registryPath);
  targets[name] = target;
  writeRegistry(registryPath, targets);
}

/** Removes a named target; runs already started on it keep the target they recorded. */
export function removeGraphTarget(registryPath: string, name: string): void {
  const targets = listGraphTargets(registryPath);
  if (!Object.prototype.hasOwnProperty.call(targets, name)) {
    throw new GraphTargetError(`unknown graph target ${JSON.stringify(name)}`);
  }
  delete targets[name];
  writeRegistry(registryPath, targets);
}
