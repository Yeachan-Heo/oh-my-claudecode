/**
 * The owner's CI evidence policy: which repository, workflow, branch and commit a passing run must name,
 * which jobs and steps must have succeeded, and the SHA-256 of the files pinned in the tree.
 * Design follows secure-planning/V5.md (MIT).
 */

import { readFileSync, statSync } from 'node:fs';
import { CiEvidenceError, isRecord, MAX_DOCUMENT_BYTES } from './canonical.js';

export interface CiPolicy {
  repository: string;
  repositoryId: number;
  workflowId: number;
  workflowPath: string;
  branch: string;
  commit: string;
  /** Job name to the names of the steps that must have succeeded in that job. */
  checks: Record<string, string[]>;
  /** Path in the commit to the SHA-256 of its content. */
  pins: Record<string, string>;
}

export const CI_POLICY_LIMITS = {
  pins: 32,
  checks: 32,
  steps: 32,
  jobs: 100,
  maxResultAgeMs: 7 * 24 * 60 * 60 * 1000,
} as const;

const POLICY_FIELDS = ['branch', 'checks', 'commit', 'pins', 'repository', 'repositoryId', 'workflowId', 'workflowPath'];
const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function fail(message: string): never {
  throw new CiEvidenceError(`ci policy: ${message}`);
}

function positiveInteger(record: Record<string, unknown>, field: string): number {
  const value = record[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) fail(`${field} must be a positive integer`);
  return value;
}

function nonEmptyString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== 'string' || value.trim() === '') fail(`${field} must be a non-empty string`);
  return value;
}

function checksField(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) fail('checks must be an object from job name to step names');
  const jobs = Object.keys(value);
  if (jobs.length === 0) fail('checks must name at least one job');
  if (jobs.length > CI_POLICY_LIMITS.checks) fail(`checks may name at most ${CI_POLICY_LIMITS.checks} jobs`);
  const checks: Record<string, string[]> = {};
  for (const job of jobs) {
    const steps = value[job];
    if (job.trim() === '') fail('checks has an empty job name');
    if (!Array.isArray(steps) || steps.length === 0) fail(`checks.${job} must list at least one step`);
    if (steps.length > CI_POLICY_LIMITS.steps) fail(`checks.${job} may list at most ${CI_POLICY_LIMITS.steps} steps`);
    if (steps.some((step) => typeof step !== 'string' || step.trim() === '')) fail(`checks.${job} must hold non-empty step names`);
    checks[job] = [...(steps as string[])];
  }
  return checks;
}

function pinsField(value: unknown): Record<string, string> {
  if (!isRecord(value)) fail('pins must be an object from path to SHA-256');
  const paths = Object.keys(value);
  if (paths.length > CI_POLICY_LIMITS.pins) fail(`pins may name at most ${CI_POLICY_LIMITS.pins} files`);
  const pins: Record<string, string> = {};
  for (const path of paths) {
    const digest = value[path];
    if (path.trim() === '') fail('pins has an empty path');
    if (typeof digest !== 'string' || !SHA256_RE.test(digest)) fail(`pins.${path} must be a SHA-256 in lowercase hex`);
    pins[path] = digest;
  }
  return pins;
}

/** Parses and checks a policy document. Any missing field, unknown field or exceeded limit is an error. */
export function parseCiPolicy(text: string): CiPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    fail('not valid JSON');
  }
  if (!isRecord(raw)) fail('must be a JSON object');
  for (const field of Object.keys(raw)) {
    if (!POLICY_FIELDS.includes(field)) fail(`unknown field ${field}`);
  }
  for (const field of POLICY_FIELDS) {
    if (!(field in raw)) fail(`missing field ${field}`);
  }
  const repository = nonEmptyString(raw, 'repository');
  if (!REPOSITORY_RE.test(repository)) fail('repository must be owner/name');
  const commit = nonEmptyString(raw, 'commit');
  if (!COMMIT_RE.test(commit)) fail('commit must be 40 lowercase hex characters');
  return {
    repository,
    repositoryId: positiveInteger(raw, 'repositoryId'),
    workflowId: positiveInteger(raw, 'workflowId'),
    workflowPath: nonEmptyString(raw, 'workflowPath'),
    branch: nonEmptyString(raw, 'branch'),
    commit,
    checks: checksField(raw.checks),
    pins: pinsField(raw.pins),
  };
}

/** Reads a policy file, refusing files over the document limit before reading them. */
export function readCiPolicy(file: string): CiPolicy {
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw new CiEvidenceError(`ci policy: cannot read ${file}`);
  }
  if (size > MAX_DOCUMENT_BYTES) fail(`larger than ${MAX_DOCUMENT_BYTES} bytes`);
  return parseCiPolicy(readFileSync(file, 'utf8'));
}
