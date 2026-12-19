import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { withFileLockSync } from '../lib/file-lock.js';
import { getOmcRoot, resolveOmcPath } from '../lib/worktree-paths.js';
import { ULTRAGOAL_BRIEF, ULTRAGOAL_PLANS_SUBDIR } from '../ultragoal/artifacts.js';
import { readPlanningArtifacts } from './artifacts.js';

/**
 * Plan attestation: the registry records the SHA-256 of the plan version a user approved.
 * A hash is a local record, not a signature or a human consent.
 * Idea from planning-with-files docs/attestation-locking.md (MIT); implementation is our own.
 *
 * `full` attests the exact text. `checkbox-only` attests a text whose only change since the
 * previous attested version is checkbox state ("- [ ]" to "- [x]"); the normalized hash keeps
 * the text without checkbox state, so any tick state of the same plan matches.
 */

export type PlanAttestationMode = 'full' | 'checkbox-only';

export interface PlanAttestationEntry {
  mode: PlanAttestationMode;
  sha256: string;
  normalizedSha256: string;
  attestedAt: string;
}

interface PlanAttestationRegistry {
  version: 1;
  plans: Record<string, PlanAttestationEntry>;
}

export interface AttestPlanOptions {
  checkboxOnly?: boolean;
  root?: string;
}

const REGISTRY_PATH = 'state/plan-attest.json';
const REGISTRY_LOCK_PATH = 'state/plan-attest.lock';
const REGISTRY_LOCK_TIMEOUT_MS = 10000;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function normalizePlanCheckboxes(content: string): string {
  return content.replace(/^([ \t]*[-*][ \t]*)\[[xX]\]/gm, '$1[ ]');
}

function registryFile(root: string): string {
  return resolveOmcPath(REGISTRY_PATH, root);
}

function readRegistry(file: string): PlanAttestationRegistry {
  if (!existsSync(file)) return { version: 1, plans: {} };
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PlanAttestationRegistry>;
  if (parsed === null || typeof parsed !== 'object' || parsed.plans === null || typeof parsed.plans !== 'object') {
    throw new Error(`plan attestation registry has no plans object: ${file}`);
  }
  return { version: 1, plans: parsed.plans };
}

/**
 * Record the current text of a plan file as its attested version.
 * With `checkboxOnly`, the file must already have an attested version and differ from it only in checkbox state.
 */
export function attestPlan(planFile: string, options: AttestPlanOptions = {}): PlanAttestationEntry {
  const path = resolve(planFile);
  const content = readFileSync(path, 'utf8');
  const root = options.root ?? process.cwd();
  const file = registryFile(root);
  const sha = sha256Hex(content);
  const normalizedSha = sha256Hex(normalizePlanCheckboxes(content));
  mkdirSync(dirname(file), { recursive: true });
  return withFileLockSync(
    resolveOmcPath(REGISTRY_LOCK_PATH, root),
    () => {
      const registry = readRegistry(file);
      const previous = registry.plans[path];
      if (options.checkboxOnly) {
        if (previous === undefined) {
          throw new Error(`no attested version of ${path}; attest the full plan first`);
        }
        if (normalizedSha !== previous.normalizedSha256) {
          throw new Error(`${path} changed beyond checkboxes since its attested version; attest the full plan`);
        }
      }
      const entry: PlanAttestationEntry = {
        mode: options.checkboxOnly ? 'checkbox-only' : 'full',
        sha256: sha,
        normalizedSha256: normalizedSha,
        attestedAt: new Date().toISOString(),
      };
      registry.plans[path] = entry;
      atomicWriteFileSync(file, `${JSON.stringify(registry, null, 2)}\n`);
      return entry;
    },
    { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS },
  );
}

export type PlanAttestationStatus = 'none' | 'match' | 'changed';

export function showAttestation(planFile: string, root: string = process.cwd()): PlanAttestationEntry | undefined {
  const file = registryFile(root);
  return existsSync(file) ? readRegistry(file).plans[resolve(planFile)] : undefined;
}

/**
 * Remove the attested version of a plan file from the registry. Returns false when the plan had none.
 */
export function clearAttestation(planFile: string, root: string = process.cwd()): boolean {
  const path = resolve(planFile);
  const file = registryFile(root);
  if (!existsSync(file)) return false;
  return withFileLockSync(
    resolveOmcPath(REGISTRY_LOCK_PATH, root),
    () => {
      const registry = readRegistry(file);
      if (registry.plans[path] === undefined) return false;
      delete registry.plans[path];
      atomicWriteFileSync(file, `${JSON.stringify(registry, null, 2)}\n`);
      return true;
    },
    { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS },
  );
}

export class PlanAttestTargetError extends Error {}

const PLAN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function realPathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Keep the first path of each file: a PRD symlinked into a second plans directory is one plan. */
function uniqueByRealPath(paths: string[]): string[] {
  const seen = new Set<string>();
  return paths.filter((path) => {
    const real = realPathOrSelf(path);
    if (seen.has(real)) return false;
    seen.add(real);
    return true;
  });
}

/**
 * Pick the plan file an attest operation acts on. `target` is `root` (the legacy single-plan brief), a plan id
 * (`.omc/ultragoal/plans/<id>/brief.md`), or undefined: the only PRD under the plans directory. With several PRDs
 * the error lists them. A target that does not resolve throws and never falls back to another plan.
 */
export function resolveAttestTarget(target: string | undefined, root: string = process.cwd()): string {
  if (target === undefined) {
    const prds = uniqueByRealPath(readPlanningArtifacts(root).prdPaths);
    if (prds.length === 1) return resolve(prds[0]);
    if (prds.length === 0) {
      throw new PlanAttestTargetError('no PRD found in the plans directories: pass a file or --target');
    }
    throw new PlanAttestTargetError(`several PRDs found, pass a file or --target:\n${prds.join('\n')}`);
  }
  const omcRoot = getOmcRoot(root);
  let brief: string;
  if (target === 'root') {
    brief = join(omcRoot, 'ultragoal', ULTRAGOAL_BRIEF);
  } else if (PLAN_ID_PATTERN.test(target)) {
    brief = join(omcRoot, 'ultragoal', ULTRAGOAL_PLANS_SUBDIR, target, ULTRAGOAL_BRIEF);
  } else {
    throw new PlanAttestTargetError(`invalid plan id: ${target}`);
  }
  if (!existsSync(brief)) throw new PlanAttestTargetError(`selector not found: ${target}`);
  return brief;
}

/**
 * Compare the current text of a plan file with its attested version.
 * `none`: the plan has no entry. `match`: the attested text, or for a checkbox-only entry any tick state of it.
 * `changed`: anything else, including a file that can no longer be read.
 */
export function checkPlanAttestation(planFile: string, root: string = process.cwd()): PlanAttestationStatus {
  const path = resolve(planFile);
  const file = registryFile(root);
  const entry = existsSync(file) ? readRegistry(file).plans[path] : undefined;
  if (entry === undefined) return 'none';
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    return 'changed';
  }
  if (entry.mode === 'checkbox-only') {
    return sha256Hex(normalizePlanCheckboxes(content)) === entry.normalizedSha256 ? 'match' : 'changed';
  }
  return sha256Hex(content) === entry.sha256 ? 'match' : 'changed';
}
