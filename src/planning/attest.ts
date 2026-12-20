import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { withFileLockSync } from '../lib/file-lock.js';
import { findWorkspaceRoot, getGitTopLevel, getWorktreeRoot, isSensitiveStateLocation, resolveOmcPath } from '../lib/worktree-paths.js';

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

function resolveAttestRoot(root: string): string {
  const workspaceRoot = findWorkspaceRoot(root);
  if (workspaceRoot && (process.env.OMC_STATE_DIR || !isSensitiveStateLocation(workspaceRoot))) return workspaceRoot;
  const resolveRoot = process.env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
  return resolveRoot(root) ?? root;
}

function registryFile(root: string): string {
  return resolveOmcPath(REGISTRY_PATH, resolveAttestRoot(root));
}

function legacyRegistryFile(root: string): string | null {
  const rawRoot = resolve(root);
  const normalizedRoot = resolveAttestRoot(root);
  if (rawRoot === normalizedRoot) return null;
  return resolveOmcPath(REGISTRY_PATH, rawRoot);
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
  const legacyFile = legacyRegistryFile(root);
  const sha = sha256Hex(content);
  const normalizedSha = sha256Hex(normalizePlanCheckboxes(content));
  mkdirSync(dirname(file), { recursive: true });
  return withFileLockSync(
    resolveOmcPath(REGISTRY_LOCK_PATH, resolveAttestRoot(root)),
    () => {
      const registry = readRegistry(file);
      if (legacyFile && legacyFile !== file && existsSync(legacyFile)) {
        const legacy = readRegistry(legacyFile);
        registry.plans = { ...legacy.plans, ...registry.plans };
      }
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
