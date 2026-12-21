/**
 * Ralph PRD (Product Requirements Document) Support
 *
 * Implements structured task tracking using prd.json format from the original Ralph.
 * Each user story has:
 * - id: Unique identifier (e.g., "US-001")
 * - title: Short description
 * - description: User story format
 * - acceptanceCriteria: List of criteria to pass
 * - priority: Execution order (1 = highest)
 * - passes: Boolean indicating completion
 * - notes: Optional notes from implementation
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { stripLeadingUtf8Bom } from '../../../scripts/lib/utf8-bom.mjs';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot, getProjectOmcDir, getSessionStateDir, getWorktreeRoot, isSensitiveStateLocation, resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import { withStateFileMutationLock } from '../../lib/mode-state-io.js';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import type { ObservableCheck, PrdReconciliationConfig } from './stale-prd.js';

// ============================================================================
// Types
// ============================================================================

export type CriterionAmendmentKind = 'replaced' | 'superseded';

/**
 * Evidence-preserving record of an acceptance criterion that no longer
 * governs a story. The original criterion text is retained verbatim forever;
 * it is never rewritten or deleted. Amending a criterion is the only
 * sanctioned way for an empirically refuted criterion to stop governing the
 * story's completion check.
 */
export interface CriterionAmendment {
  /** Kind of amendment: 'replaced' (a corrected criterion now governs) or 'superseded' (no replacement governs). */
  kind: CriterionAmendmentKind;
  /** The verbatim original criterion text that was refuted. Retained forever. */
  original: string;
  /** Corrected criterion that now governs; required when kind === 'replaced'. */
  replacement?: string;
  /** Why the original criterion no longer governs (mandatory, non-empty). */
  reason: string;
  /** The bounded measurement/proof that refuted the original (mandatory, non-empty, >= MIN_CRITERION_EVIDENCE_LENGTH chars). */
  evidence: string;
  /** Authority that performed the amendment (mandatory, non-empty). */
  authority: string;
  /** ISO 8601 timestamp when the amendment was recorded. */
  timestamp: string;
}

export interface UserStory {
  /** Unique identifier (e.g., "US-001") */
  id: string;
  /** Short title for the story */
  title: string;
  /** Full user story description */
  description: string;
  /** Acceptance criteria that currently govern this story. Amended/superseded originals are retained in criterionAmendments. */
  acceptanceCriteria: string[];
  /** Evidence-preserving amendment ledger: originals retained with proof, reason, authority, and timestamp. */
  criterionAmendments?: CriterionAmendment[];
  /** Execution priority (1 = highest) */
  priority: number;
  /** Whether this story passes (complete and verified) */
  passes: boolean;
  /** Whether architect verification has approved this story for progression */
  architectVerified?: boolean;
  /** Canonical digest of this story's active criteria and amendment ledger. */
  governingCriteriaRevision?: string;
  /** Revision whose criteria were marked complete. */
  completionCriteriaRevision?: string;
  /** Revision whose completed criteria received architect approval. */
  architectVerificationCriteriaRevision?: string;
  /** Optional notes from implementation */
  notes?: string;
}

export interface PRD {
  /** Project name */
  project: string;
  /** Git branch name for this work */
  branchName: string;
  /** Overall description of the feature/task */
  description: string;
  /** List of user stories */
  userStories: UserStory[];
  /**
   * Optional stale-state reconciliation configuration (#3669). Carried inside
   * the PRD so it travels with the stories and stays session-scoped. Legacy
   * PRDs without this field read back as undefined and are fully supported.
   */
  reconciliation?: PrdReconciliationConfig;
  /**
   * Optional repo quality class — the bar the ralph skill writes acceptance
   * criteria against (prototype / production / library). Preserved by
   * normalizePrd so a code-mediated write (markStoryComplete and friends go
   * read → normalize → write) cannot silently erase the executor's
   * declaration. Invalid values are dropped, not fatal.
   */
  repoQualityClass?: RepoQualityClass;
  /**
   * Optional feedback command list (build / lint / test style) the run's
   * feedback baseline and gates execute. Same preservation guarantee as
   * repoQualityClass; invalid entries are dropped and the list is capped.
   */
  feedbackCommands?: string[];
}

export const REPO_QUALITY_CLASSES = ['prototype', 'production', 'library'] as const;
export type RepoQualityClass = (typeof REPO_QUALITY_CLASSES)[number];
export const MAX_FEEDBACK_COMMANDS = 20;

export interface PRDStatus {
  /** Total number of stories */
  total: number;
  /** Number of completed (passes: true) stories */
  completed: number;
  /** Number of pending (passes: false) stories */
  pending: number;
  /** Whether all stories are complete */
  allComplete: boolean;
  /** The highest priority incomplete story, if any */
  nextStory: UserStory | null;
  /** List of incomplete story IDs */
  incompleteIds: string[];
}

// ============================================================================
// Constants
// ============================================================================

export const PRD_FILENAME = 'prd.json';
export const PRD_EXAMPLE_FILENAME = 'prd.example.json';
export const MIN_CRITERION_EVIDENCE_LENGTH = 10;

export interface EnsurePrdForStartupResult {
  ok: boolean;
  created: boolean;
  path: string | null;
  prd?: PRD;
  error?: string;
}

/**
 * Input for an evidence-preserving criterion amendment. `timestamp` defaults
 * to the current time when omitted; all other fields are required so that no
 * amendment can be recorded without bounded proof, a reason, and an authority.
 */
export interface CriterionAmendmentInput {
  /** The verbatim original criterion text (must currently be active). */
  original: string;
  /** Corrected criterion for kind 'replaced'; must be absent for 'superseded'. */
  replacement?: string;
  /** Why the original criterion no longer governs. */
  reason: string;
  /** The bounded measurement/proof that refuted the original. */
  evidence: string;
  /** Authority that performed the amendment (e.g. the ralph session id). */
  authority: string;
  /** Optional explicit ISO 8601 timestamp; defaults to now. */
  timestamp?: string;
}

export interface CriterionAmendmentResult {
  ok: boolean;
  /** Machine-readable closed error code on failure. */
  error?: string;
  /** The recorded amendment on success. */
  amendment?: CriterionAmendment;
}

function normalizeCriterionAmendment(candidate: unknown): CriterionAmendment | null {
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }

  const amendment = candidate as Record<string, unknown>;
  const kind = amendment.kind;
  const original = amendment.original;
  const reason = amendment.reason;
  const evidence = amendment.evidence;
  const authority = amendment.authority;
  const timestamp = amendment.timestamp;
  const replacement = amendment.replacement;

  if (
    (kind !== 'replaced' && kind !== 'superseded') ||
    typeof original !== 'string' ||
    original.trim() === '' ||
    typeof reason !== 'string' ||
    reason.trim() === '' ||
    typeof evidence !== 'string' ||
    evidence.trim() === '' ||
    typeof authority !== 'string' ||
    authority.trim() === '' ||
    typeof timestamp !== 'string' ||
    timestamp.trim() === '' ||
    (kind === 'replaced' && (typeof replacement !== 'string' || replacement.trim() === '')) ||
    (kind === 'superseded' && replacement !== undefined)
  ) {
    return null;
  }

  return {
    kind,
    original,
    replacement: kind === 'replaced' ? (replacement as string) : undefined,
    reason,
    evidence,
    authority,
    timestamp
  };
}

/**
 * Normalize a story's optional amendment ledger and enforce its invariants:
 * - an amended/superseded original must not still be active, and
 * - an original may be amended at most once.
 * Any violation makes the story (and therefore the PRD) invalid so that a
 * silently deviated PRD fails closed instead of being misread as authoritative.
 */
function normalizeCriterionAmendments(
  candidate: unknown,
  acceptanceCriteria: readonly string[]
): CriterionAmendment[] | null | undefined {
  if (candidate === undefined) {
    return undefined;
  }
  if (!Array.isArray(candidate)) {
    return null;
  }
  if (candidate.length === 0) {
    return undefined;
  }

  const amendments = candidate.map(normalizeCriterionAmendment);
  if (amendments.some(amendment => amendment === null)) {
    return null;
  }

  const originals = new Set<string>();
  const active = new Set(acceptanceCriteria);
  for (const amendment of amendments as CriterionAmendment[]) {
    if (originals.has(amendment.original) || active.has(amendment.original)) {
      return null;
    }
    originals.add(amendment.original);
  }

  return amendments as CriterionAmendment[];
}

function normalizeStory(candidate: unknown): UserStory | null {
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }

  const story = candidate as Record<string, unknown>;
  if (
    typeof story.id !== 'string' ||
    typeof story.title !== 'string' ||
    typeof story.description !== 'string' ||
    !Array.isArray(story.acceptanceCriteria) ||
    !story.acceptanceCriteria.every(criterion => typeof criterion === 'string') ||
    typeof story.priority !== 'number' ||
    !Number.isFinite(story.priority) ||
    typeof story.passes !== 'boolean'
  ) {
    return null;
  }

  const acceptanceCriteria = [...story.acceptanceCriteria];
  const criterionAmendments = normalizeCriterionAmendments(
    story.criterionAmendments,
    acceptanceCriteria
  );
  if (criterionAmendments === null) {
    return null;
  }

  const governingCriteriaRevision = getGoverningCriteriaRevision(acceptanceCriteria, criterionAmendments);
  const completionCriteriaRevision = typeof story.completionCriteriaRevision === 'string'
    ? story.completionCriteriaRevision
    : undefined;
  const passes = story.passes === true && completionCriteriaRevision === governingCriteriaRevision;
  const architectVerificationCriteriaRevision = typeof story.architectVerificationCriteriaRevision === 'string'
    ? story.architectVerificationCriteriaRevision
    : undefined;
  const architectVerified = passes && story.architectVerified === true
    && architectVerificationCriteriaRevision === governingCriteriaRevision;

  return {
    id: story.id,
    title: story.title,
    description: story.description,
    acceptanceCriteria,
    criterionAmendments,
    priority: story.priority,
    governingCriteriaRevision,
    completionCriteriaRevision: passes ? completionCriteriaRevision : undefined,
    architectVerificationCriteriaRevision: architectVerified ? architectVerificationCriteriaRevision : undefined,
    passes,
    architectVerified,
    notes: typeof story.notes === 'string' ? story.notes : undefined
  };
}

function getGoverningCriteriaRevision(
  acceptanceCriteria: readonly string[],
  criterionAmendments: readonly CriterionAmendment[] | undefined,
): string {
  return `sha256:${createHash('sha256').update(JSON.stringify({ acceptanceCriteria, criterionAmendments: criterionAmendments ?? [] })).digest('hex')}`;
}

export function getStoryGoverningCriteriaRevision(story: Pick<UserStory, 'acceptanceCriteria' | 'criterionAmendments'>): string {
  return getGoverningCriteriaRevision(story.acceptanceCriteria, story.criterionAmendments);
}

export function getPrdGoverningCriteriaRevision(prd: PRD): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(prd.userStories.map(story => ({
    id: story.id,
    governingCriteriaRevision: getGoverningCriteriaRevision(story.acceptanceCriteria, story.criterionAmendments),
  })))).digest('hex')}`;
}

export function getPrdRevision(prd: PRD): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(prd)).digest('hex')}`;
}

function bindCompletionClaims(prd: PRD): PRD {
  return {
    ...prd,
    userStories: prd.userStories.map(story => {
      const governingCriteriaRevision = getGoverningCriteriaRevision(story.acceptanceCriteria, story.criterionAmendments);
      const passes = story.passes === true
        && story.completionCriteriaRevision === governingCriteriaRevision;
      const architectVerified = passes && story.architectVerified === true
        && story.architectVerificationCriteriaRevision === governingCriteriaRevision;
      return {
        ...story,
        governingCriteriaRevision,
        completionCriteriaRevision: passes ? governingCriteriaRevision : undefined,
        architectVerificationCriteriaRevision: architectVerified ? governingCriteriaRevision : undefined,
        passes,
        architectVerified,
      };
    }),
  };
}

function normalizePrd(candidate: unknown): PRD | null {
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }

  const prd = candidate as Record<string, unknown>;
  if (
    typeof prd.project !== 'string' ||
    typeof prd.branchName !== 'string' ||
    typeof prd.description !== 'string' ||
    !Array.isArray(prd.userStories)
  ) {
    return null;
  }

  const userStories = prd.userStories
    .map(normalizeStory);

  if (userStories.some(story => story === null)) {
    return null;
  }

  const reconciliation = normalizeReconciliation(prd.reconciliation);
  const repoQualityClass = normalizeRepoQualityClass(prd.repoQualityClass);
  const feedbackCommands = normalizeFeedbackCommands(prd.feedbackCommands);

  return {
    project: prd.project,
    branchName: prd.branchName,
    description: prd.description,
    userStories: userStories as UserStory[],
    ...(reconciliation ? { reconciliation } : {}),
    ...(repoQualityClass ? { repoQualityClass } : {}),
    ...(feedbackCommands ? { feedbackCommands } : {})
  };
}

/**
 * Fail-soft validators for the executor-declared run fields: an invalid value
 * is dropped (the run falls back to defaults) rather than invalidating an
 * otherwise valid PRD.
 */
function normalizeRepoQualityClass(candidate: unknown): RepoQualityClass | undefined {
  return typeof candidate === 'string' && (REPO_QUALITY_CLASSES as readonly string[]).includes(candidate)
    ? candidate as RepoQualityClass
    : undefined;
}

function normalizeFeedbackCommands(candidate: unknown): string[] | undefined {
  if (!Array.isArray(candidate)) {
    return undefined;
  }
  const commands = candidate
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .slice(0, MAX_FEEDBACK_COMMANDS);
  return commands.length > 0 ? commands : undefined;
}

/**
 * Validate and preserve the optional reconciliation config. Returns undefined
 * for legacy PRDs (no field) or malformed values — a malformed config must not
 * invalidate an otherwise valid PRD, it just disables auto-reconciliation.
 */
function normalizeReconciliation(candidate: unknown): PrdReconciliationConfig | undefined {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return undefined;
  }

  const raw = candidate as Record<string, unknown>;
  const config: PrdReconciliationConfig = {};

  if (typeof raw.staleAfterMs === 'number' && Number.isFinite(raw.staleAfterMs) && raw.staleAfterMs > 0) {
    config.staleAfterMs = raw.staleAfterMs;
  }

  if (typeof raw.autoReconcile === 'boolean') {
    config.autoReconcile = raw.autoReconcile;
  }

  if (raw.observableChecks && typeof raw.observableChecks === 'object' && !Array.isArray(raw.observableChecks)) {
    const checksByStory = raw.observableChecks as Record<string, unknown>;
    const observableChecks: Record<string, unknown> = {};
    for (const [storyId, checks] of Object.entries(checksByStory)) {
      if (!Array.isArray(checks)) {
        continue;
      }
      const normalizedChecks = checks
        .map(c => normalizeObservableCheck(c))
        .filter((c): c is ObservableCheck => c !== null);
      if (normalizedChecks.length > 0) {
        observableChecks[storyId] = normalizedChecks;
      }
    }
    if (Object.keys(observableChecks).length > 0) {
      config.observableChecks = observableChecks as PrdReconciliationConfig['observableChecks'];
    }
  }

  return Object.keys(config).length > 0 ? config : undefined;
}

/**
 * Validate a single observable check. Unknown check types or missing required
 * fields are dropped rather than failing the whole PRD.
 */
function normalizeObservableCheck(candidate: unknown): ObservableCheck | null {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }

  const raw = candidate as Record<string, unknown>;
  const type = raw.type;
  if (type !== 'fileExists' && type !== 'fileContains' && type !== 'gitGrep') {
    return null;
  }

  const check: ObservableCheck = { type };
  if (typeof raw.path === 'string' && raw.path.length > 0) {
    check.path = raw.path;
  }
  if (typeof raw.ref === 'string' && raw.ref.length > 0) {
    check.ref = raw.ref;
  }
  if (typeof raw.pattern === 'string' && raw.pattern.length > 0) {
    check.pattern = raw.pattern;
  }
  if (typeof raw.description === 'string' && raw.description.length > 0) {
    check.description = raw.description;
  }

  return check;
}

export function readPrdFromPath(prdPath: string): { prd?: PRD; error?: string } {
  try {
    // A prd.json edited in an editor that saves "UTF-8 with BOM" keeps U+FEFF as the
    // first character, which JSON.parse rejects.
    const content = stripLeadingUtf8Bom(readFileSync(prdPath, 'utf-8'));
    const parsed = JSON.parse(content) as unknown;
    const normalized = normalizePrd(parsed);

    if (!normalized) {
      return { error: `Invalid PRD structure in ${prdPath}.` };
    }

    return { prd: normalized };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Failed to read ${prdPath}: ${message}` };
  }
}

function isStoryComplete(story: UserStory): boolean {
  return story.passes && story.architectVerified === true;
}

// ============================================================================
// File Operations
// ============================================================================

function resolvePrdDirectory(directory: string): string {
  const workspaceRoot = findWorkspaceRoot(directory);
  if (workspaceRoot && (process.env.OMC_STATE_DIR || !isSensitiveStateLocation(workspaceRoot))) return workspaceRoot;
  const resolveRoot = process.env.OMC_STATE_DIR ? getGitTopLevel : getWorktreeRoot;
  return resolveRoot(directory) ?? directory;
}

/**
 * Get the path to the prd.json file in a directory
 */
export function getPrdPath(directory: string): string {
  return join(directory, PRD_FILENAME);
}

/**
 * Get the path to the prd.json in .omc subdirectory
 */
export function getOmcPrdPath(directory: string): string {
  return join(getOmcRoot(resolvePrdDirectory(directory)), PRD_FILENAME);
}

/**
 * Get the session-scoped transient PRD path.
 */
export function getSessionPrdPath(directory: string, sessionId: string): string {
  return join(getSessionStateDir(sessionId, resolvePrdDirectory(directory)), PRD_FILENAME);
}

/**
 * Get the legacy state-manager PRD path used by older builds.
 */
export function getLegacyStatePrdPath(directory: string): string {
  return join(getOmcRoot(resolvePrdDirectory(directory)), 'state', PRD_FILENAME);
}

/**
 * Find prd.json in a directory.
 *
 * With a session ID, active PRD state is read from the session-scoped path
 * first, then legacy project-level paths are treated as migration inputs.
 */
function legacyRawPrdPaths(directory: string): string[] {
  if (!getGitTopLevel(directory)) return [];
  const workspaceRoot = findWorkspaceRoot(directory);
  if (workspaceRoot && !isSensitiveStateLocation(workspaceRoot)) return [];
  const rawDirectory = resolve(directory);
  const normalizedDirectory = resolve(resolvePrdDirectory(directory));
  if (rawDirectory === normalizedDirectory) return [];
  const legacyOmcDir = process.env.OMC_STATE_DIR
    ? getOmcRoot(rawDirectory)
    : getProjectOmcDir(rawDirectory);
  const normalizedOmcDir = getOmcRoot(normalizedDirectory);
  if (resolve(legacyOmcDir) === resolve(normalizedOmcDir)) return [];
  return [join(legacyOmcDir, PRD_FILENAME), join(legacyOmcDir, 'state', PRD_FILENAME)];
}

export function findPrdPath(directory: string, sessionId?: string): string | null {
  const legacyRoot = directory;
  if (sessionId) {
    const sessionPath = getSessionPrdPath(directory, sessionId);
    if (existsSync(sessionPath)) {
      return sessionPath;
    }
    let legacySessionPath: string | null = null;
    try {
      legacySessionPath = resolveSessionStatePaths('ralph', sessionId, directory, { fileName: PRD_FILENAME }).sessionScoped || null;
    } catch {
      legacySessionPath = null;
    }
    if (legacySessionPath && legacySessionPath !== sessionPath && existsSync(legacySessionPath)) {
      return legacySessionPath;
    }
  }

  const rootPath = getPrdPath(directory);
  if (existsSync(rootPath)) {
    return rootPath;
  }

  const omcPath = getOmcPrdPath(directory);
  if (existsSync(omcPath)) {
    return omcPath;
  }

  const legacyStatePath = getLegacyStatePrdPath(directory);
  if (existsSync(legacyStatePath)) {
    return legacyStatePath;
  }

  for (const legacyPath of legacyRawPrdPaths(legacyRoot)) {
    if (existsSync(legacyPath)) return legacyPath;
  }

  return null;
}

/**
 * Read PRD from disk
 */
export function readPrd(directory: string, sessionId?: string): PRD | null {
  const prdPath = findPrdPath(directory, sessionId);
  if (!prdPath) {
    return null;
  }

  return readPrdFromPath(prdPath).prd ?? null;
}

/**
 * Write PRD to disk.
 *
 * Omitting `expectedRevision` is the public non-CAS rewrite path and may
 * replace an existing file. Passing `expectedRevision` keeps generation-safe
 * CAS and refuses the write when the on-disk document has moved.
 */
export function writePrd(directory: string, prd: PRD, sessionId?: string, expectedRevision?: string): boolean {
  let prdPath: string;

  if (sessionId) {
    try {
      // Resolve and validate the target without creating the session
      // scaffold. The exclusive lock below owns directory creation so a
      // no-flock failure cannot leave Ralph state directories behind.
      prdPath = getSessionPrdPath(directory, sessionId);
    } catch {
      return false;
    }
  } else {
    // Backward compatibility for direct callers without a session ID:
    // prefer writing to an existing legacy location, or .omc by default.
    prdPath = findPrdPath(directory) ?? getOmcPrdPath(directory);
  }

  try {
    const result = withStateFileMutationLock(prdPath, () => {
      return writePrdAtRevision(prdPath, prd, expectedRevision);
    }, true);
    return result.acquired && result.value === true;
  } catch {
    return false;
  }
}

/** Publish a derived PRD only if its governing-criteria generation is still current. */
export function writePrdIfRevision(
  directory: string,
  prd: PRD,
  expectedRevision: string,
  sessionId?: string,
): boolean {
  const prdPath = findPrdPath(directory, sessionId);
  if (!prdPath) return false;
  const result = withStateFileMutationLock(prdPath, () => {
    try {
      return writePrdAtRevision(prdPath, prd, expectedRevision);
    } catch {
      return false;
    }
  }, true);
  return result.acquired && result.value === true;
}

/**
 * Publish a PRD. Callers that already hold the mutation lock use this helper
 * so the final compare sits immediately next to the atomic write.
 *
 * When `expectedRevision` is omitted, an existing readable PRD may be
 * rewritten. When it is provided, the on-disk generation must still match.
 */
function writePrdAtRevision(prdPath: string, prd: PRD, expectedRevision?: string): boolean {
  const current = readPrdFromPath(prdPath).prd;
  if ((existsSync(prdPath) && !current)
    || (current && expectedRevision !== undefined && getPrdRevision(current) !== expectedRevision)) {
    return false;
  }
  atomicWriteJsonSync(prdPath, bindCompletionClaims(prd));
  return true;
}

function mutatePrd<T>(directory: string, sessionId: string | undefined, mutate: (prd: PRD) => T | undefined): T | undefined {
  const prdPath = sessionId ? getSessionPrdPath(directory, sessionId) : findPrdPath(directory);
  if (!prdPath) return undefined;
  const result = withStateFileMutationLock(prdPath, () => {
    const sourcePath = existsSync(prdPath) ? prdPath : findPrdPath(directory, sessionId);
    const prd = sourcePath ? readPrdFromPath(sourcePath).prd : undefined;
    if (!prd) return undefined;
    const value = mutate(prd);
    if (value === undefined) return undefined;
    atomicWriteJsonSync(prdPath, bindCompletionClaims(prd));
    return value;
  }, true);
  return result.acquired ? result.value : undefined;
}

/**
 * Consume an architect approval only when the story still has the exact
 * governing-criteria revision that was submitted for review. The PRD lock is
 * shared with amendments so a stale approval cannot overwrite an amendment's
 * reset ledger with a full-file write.
 */
export function consumeStoryArchitectApproval(
  directory: string,
  storyId: string,
  expectedCriteriaRevision: string,
  sessionId?: string,
  beforeCommit?: () => void,
  notes?: string,
  consume?: () => boolean,
  afterRevalidation?: () => void,
): boolean {
  const prdPath = findPrdPath(directory, sessionId);
  if (!prdPath) return false;

  const result = withStateFileMutationLock(prdPath, () => {
    beforeCommit?.();
    const initial = readPrdFromPath(prdPath).prd;
    const story = initial?.userStories.find(candidate => candidate.id === storyId);
    if (!initial || !story || !story.passes || story.governingCriteriaRevision !== expectedCriteriaRevision
      || (story.completionCriteriaRevision !== expectedCriteriaRevision
        && !(story.completionCriteriaRevision === undefined && story.criterionAmendments === undefined))) {
      return false;
    }
    try {
      // Revalidate before consuming the request so a direct raw amendment in
      // the deterministic post-revalidation hook remains retryable. The
      // request callback is deliberately deferred until this CAS boundary.
      const validatedRevision = getPrdRevision(initial);
      afterRevalidation?.();
      const validated = readPrdFromPath(prdPath).prd;
      const validatedStory = validated?.userStories.find(candidate => candidate.id === storyId);
      if (!validated || getPrdRevision(validated) !== validatedRevision
        || !validatedStory || validatedStory.governingCriteriaRevision !== expectedCriteriaRevision
        || validatedStory.completionCriteriaRevision !== expectedCriteriaRevision) return false;

      if (!(consume?.() ?? true)) return false;

      // The request callback may perform an unrelated direct update (for
      // example, another story's notes). Re-read after it and publish from
      // that generation rather than the earlier approval snapshot.
      const current = readPrdFromPath(prdPath).prd;
      const currentStory = current?.userStories.find(candidate => candidate.id === storyId);
      if (!current || !currentStory || currentStory.governingCriteriaRevision !== expectedCriteriaRevision
        || currentStory.completionCriteriaRevision !== expectedCriteriaRevision) return false;
      const currentRevision = getPrdRevision(current);
      currentStory.completionCriteriaRevision = expectedCriteriaRevision;
      currentStory.architectVerified = true;
      currentStory.architectVerificationCriteriaRevision = expectedCriteriaRevision;
      if (notes) currentStory.notes = notes;
      return writePrdAtRevision(prdPath, current, currentRevision);
    } catch {
      return false;
    }
  }, true);
  return result.acquired && result.value === true;
}

/** Atomically rechecks the complete PRD revision before final approval is consumed. */
export function consumeCompletionArchitectApproval(
  directory: string,
  expectedCriteriaRevision: string,
  sessionId?: string,
  consume?: () => boolean,
  beforeCommit?: () => void,
  afterConsume?: () => boolean,
  afterRevalidation?: () => void,
): boolean {
  const prdPath = findPrdPath(directory, sessionId);
  if (!prdPath) return false;
  const result = withStateFileMutationLock(prdPath, () => {
    const prd = readPrdFromPath(prdPath).prd;
    const current = prd !== undefined
      && getPrdGoverningCriteriaRevision(prd) === expectedCriteriaRevision
      && getPrdStatus(prd).allComplete;
    if (!current) return false;

    beforeCommit?.();
    const revalidated = readPrdFromPath(prdPath).prd;
    const valid = revalidated !== undefined
      && getPrdGoverningCriteriaRevision(revalidated) === expectedCriteriaRevision
      && getPrdStatus(revalidated).allComplete;
    if (!valid) return false;

    const revalidatedRevision = getPrdRevision(revalidated);
    afterRevalidation?.();
    const beforeConsume = readPrdFromPath(prdPath).prd;
    const ready = beforeConsume !== undefined
      && getPrdRevision(beforeConsume) === revalidatedRevision
      && getPrdGoverningCriteriaRevision(beforeConsume) === expectedCriteriaRevision
      && getPrdStatus(beforeConsume).allComplete;
    if (!ready) return false;

    // Consume only after the final pre-request CAS so a direct raw amendment
    // cannot strand the verification request or trigger terminal cleanup.
    if (!(consume?.() ?? true)) return false;

    const afterRequest = readPrdFromPath(prdPath).prd;
    const stillValid = afterRequest !== undefined
      && getPrdRevision(afterRequest) === revalidatedRevision
      && getPrdGoverningCriteriaRevision(afterRequest) === expectedCriteriaRevision
      && getPrdStatus(afterRequest).allComplete;
    return stillValid && (afterConsume?.() ?? true);
  }, true);
  return result.acquired && result.value === true;
}

// ============================================================================
// PRD Status & Operations
// ============================================================================

/**
 * Get the status of a PRD
 */
export function getPrdStatus(prd: PRD): PRDStatus {
  const stories = prd.userStories;
  const pending = stories.filter(s => !isStoryComplete(s));
  const fullyCompleted = stories.filter(isStoryComplete);

  // Sort pending by priority to find next story
  const sortedPending = [...pending].sort((a, b) => a.priority - b.priority);

  return {
    total: stories.length,
    completed: fullyCompleted.length,
    pending: pending.length,
    allComplete: pending.length === 0,
    nextStory: sortedPending[0] || null,
    incompleteIds: pending.map(s => s.id)
  };
}

/**
 * Mark a story as complete (passes: true)
 */
export function markStoryComplete(
  directory: string,
  storyId: string,
  notes?: string,
  sessionId?: string
): boolean {
  return mutatePrd(directory, sessionId, prd => {
    const story = prd.userStories.find(s => s.id === storyId);
    if (!story) return undefined;
    story.passes = true;
    story.architectVerified = false;
    story.completionCriteriaRevision = getGoverningCriteriaRevision(story.acceptanceCriteria, story.criterionAmendments);
    story.architectVerificationCriteriaRevision = undefined;
    if (notes) story.notes = notes;
    return true;
  }) === true;
}

/**
 * Mark a story as incomplete (passes: false)
 */
export function markStoryIncomplete(
  directory: string,
  storyId: string,
  notes?: string,
  sessionId?: string
): boolean {
  return mutatePrd(directory, sessionId, prd => {
    const story = prd.userStories.find(s => s.id === storyId);
    if (!story) return undefined;
    story.passes = false;
    story.architectVerified = false;
    story.completionCriteriaRevision = undefined;
    story.architectVerificationCriteriaRevision = undefined;
    if (notes) story.notes = notes;
    return true;
  }) === true;
}

/**
 * Mark a story as architect-verified after reviewer approval
 */
export function markStoryArchitectVerified(
  directory: string,
  storyId: string,
  notes?: string,
  sessionId?: string
): boolean {
  const prd = readPrd(directory, sessionId);
  if (!prd) {
    return false;
  }

  const story = prd.userStories.find(s => s.id === storyId);
  if (!story) {
    return false;
  }

  const governingCriteriaRevision = getGoverningCriteriaRevision(story.acceptanceCriteria, story.criterionAmendments);
  if (!story.passes || story.completionCriteriaRevision !== governingCriteriaRevision) return false;
  return consumeStoryArchitectApproval(directory, storyId, governingCriteriaRevision, sessionId, undefined, notes);
}

/**
 * Get a specific story by ID
 */
export function getStory(directory: string, storyId: string, sessionId?: string): UserStory | null {
  const prd = readPrd(directory, sessionId);
  if (!prd) {
    return null;
  }

  return prd.userStories.find(s => s.id === storyId) || null;
}

/**
 * Get the next incomplete story (highest priority)
 */
export function getNextStory(directory: string, sessionId?: string): UserStory | null {
  const prd = readPrd(directory, sessionId);
  if (!prd) {
    return null;
  }

  const status = getPrdStatus(prd);
  return status.nextStory;
}
/**
 * Apply an evidence-preserving criterion amendment to a story.
 *
 * The original criterion must currently be active. On success the original is
 * removed from `acceptanceCriteria` (a corrected criterion is inserted at the
 * original's position for kind 'replaced'), and the amendment is appended to
 * the story's `criterionAmendments` ledger with bounded proof, reason,
 * authority, and timestamp. The changed contract invalidates prior completion
 * and architecture approval. There is no silent deletion path: an original can
 * only leave the active list through this ledger or a direct hand edit that
 * fails closed on the next read.
 */
function applyCriterionAmendment(
  directory: string,
  storyId: string,
  kind: CriterionAmendmentKind,
  input: CriterionAmendmentInput,
  sessionId?: string
): CriterionAmendmentResult {
  if (!findPrdPath(directory, sessionId)) return { ok: false, error: 'prd-not-found' };
  const original = input.original;
  if (typeof original !== 'string' || original.trim() === '') return { ok: false, error: 'original-not-active' };

  const reason = input.reason?.trim() ?? '';
  const evidence = input.evidence?.trim() ?? '';
  const authority = input.authority?.trim() ?? '';

  if (reason === '') {
    return { ok: false, error: 'reason-required' };
  }
  if (evidence === '') {
    return { ok: false, error: 'evidence-required' };
  }
  if (evidence.length < MIN_CRITERION_EVIDENCE_LENGTH) {
    return { ok: false, error: 'evidence-too-short' };
  }
  if (authority === '') {
    return { ok: false, error: 'authority-required' };
  }

  const replacement = input.replacement?.trim();
  if (kind === 'replaced' && (replacement === undefined || replacement === '')) {
    return { ok: false, error: 'replacement-required' };
  }
  if (kind === 'superseded' && input.replacement !== undefined) {
    return { ok: false, error: 'replacement-not-allowed' };
  }

  const amendment: CriterionAmendment = {
    kind,
    original,
    replacement: kind === 'replaced' ? replacement : undefined,
    reason,
    evidence,
    authority,
    timestamp: input.timestamp ?? new Date().toISOString()
  };

  const result = mutatePrd(directory, sessionId, prd => {
    const story = prd.userStories.find(candidate => candidate.id === storyId);
    if (!story) return { ok: false, error: 'story-not-found' } as CriterionAmendmentResult;
    const originalIndex = story.acceptanceCriteria.indexOf(original);
    if (originalIndex < 0) return { ok: false, error: 'original-not-active' } as CriterionAmendmentResult;
    const nextCriteria = [...story.acceptanceCriteria];
    nextCriteria.splice(originalIndex, 1);
    if (kind === 'replaced' && replacement !== undefined) nextCriteria.splice(originalIndex, 0, replacement);
    story.acceptanceCriteria = nextCriteria;
    story.criterionAmendments = [...(story.criterionAmendments ?? []), amendment];
    story.passes = false;
    story.architectVerified = false;
    story.completionCriteriaRevision = undefined;
    story.architectVerificationCriteriaRevision = undefined;
    return { ok: true, amendment };
  });
  return result ?? { ok: false, error: 'write-failed' };
}

/**
 * Amend (replace) an active acceptance criterion with a corrected one.
 * The original is retained verbatim in the amendment ledger.
 */
export function amendCriterion(
  directory: string,
  storyId: string,
  input: CriterionAmendmentInput,
  sessionId?: string
): CriterionAmendmentResult {
  return applyCriterionAmendment(directory, storyId, 'replaced', input, sessionId);
}

/**
 * Supersede an active acceptance criterion with no replacement. The original
 * no longer governs completion, but is retained verbatim with proof, reason,
 * authority, and timestamp in the amendment ledger.
 */
export function supersedeCriterion(
  directory: string,
  storyId: string,
  input: CriterionAmendmentInput,
  sessionId?: string
): CriterionAmendmentResult {
  return applyCriterionAmendment(directory, storyId, 'superseded', input, sessionId);
}

// ============================================================================
// PRD Creation
// ============================================================================

/**
 * Input type for creating user stories (priority is optional)
 */
export type UserStoryInput = Omit<UserStory, 'passes' | 'priority'> & {
  priority?: number;
};

/**
 * Create a new PRD with user stories from a task description
 */
export function createPrd(
  project: string,
  branchName: string,
  description: string,
  stories: UserStoryInput[]
): PRD {
  return {
    project,
    branchName,
    description,
    userStories: stories.map((s, index) => ({
      ...s,
      priority: s.priority ?? index + 1,
      passes: false,
      architectVerified: false
    }))
  };
}

/**
 * Create a simple PRD from a task description (single story)
 */
export function createSimplePrd(
  project: string,
  branchName: string,
  taskDescription: string
): PRD {
  return createPrd(project, branchName, taskDescription, [
    {
      id: 'US-001',
      title: taskDescription.slice(0, 50) + (taskDescription.length > 50 ? '...' : ''),
      description: taskDescription,
      acceptanceCriteria: [
        'Implementation is complete',
        'Code compiles/runs without errors',
        'Tests pass (if applicable)',
        'Changes are committed'
      ],
      priority: 1
    }
  ]);
}

/**
 * Initialize a PRD in a directory
 */
export function initPrd(
  directory: string,
  project: string,
  branchName: string,
  description: string,
  stories?: UserStoryInput[],
  sessionId?: string
): boolean {
  const prd = stories
    ? createPrd(project, branchName, description, stories)
    : createSimplePrd(project, branchName, description);

  return writePrd(directory, prd, sessionId);
}

/**
 * Ensure Ralph startup has a valid PRD.json to work from.
 * - Missing PRD -> create scaffold
 * - Invalid PRD -> fail clearly
 */
export function ensurePrdForStartup(
  directory: string,
  project: string,
  branchName: string,
  description: string,
  stories?: UserStoryInput[],
  sessionId?: string
): EnsurePrdForStartupResult {
  const existingPath = findPrdPath(directory, sessionId);

  if (!existingPath) {
    const created = initPrd(directory, project, branchName, description, stories, sessionId);
    const createdPath = findPrdPath(directory, sessionId);
    const prd = created ? readPrd(directory, sessionId) : null;

    if (!created || !createdPath || !prd) {
      return {
        ok: false,
        created: false,
        path: createdPath,
        error: `Ralph requires a valid ${PRD_FILENAME} at startup, but scaffold creation failed.`
      };
    }

    if (prd.userStories.length === 0) {
      return {
        ok: false,
        created: true,
        path: createdPath,
        error: `Ralph created ${createdPath}, but it contains no user stories.`
      };
    }

    return { ok: true, created: true, path: createdPath, prd };
  }

  const parsed = readPrdFromPath(existingPath);
  if (!parsed.prd) {
    return {
      ok: false,
      created: false,
      path: existingPath,
      error: parsed.error ?? `Ralph requires a valid ${PRD_FILENAME} at startup.`
    };
  }

  if (parsed.prd.userStories.length === 0) {
    return {
      ok: false,
      created: false,
      path: existingPath,
      error: `${existingPath} must contain at least one user story for Ralph to start.`
    };
  }

  // Existing PRDs must prove that the safety-critical mutation path is
  // available before Ralph publishes any loop state.  Non-exclusive mode
  // state writes intentionally remain portable, but PRD mutations fail closed
  // when the runtime cannot provide an exclusive lock (for example on a
  // platform without `flock`).
  const lockProbe = withStateFileMutationLock(existingPath, () => true, true);
  if (!lockProbe.acquired) {
    return {
      ok: false,
      created: false,
      path: existingPath,
      error: `Ralph requires an exclusive lock for ${PRD_FILENAME}, but the current runtime cannot provide one.`
    };
  }

  if (sessionId) {
    const sessionPath = getSessionPrdPath(directory, sessionId);
    if (existingPath !== sessionPath) {
      if (!writePrd(directory, parsed.prd, sessionId)) {
        return {
          ok: false,
          created: false,
          path: existingPath,
          error: `Ralph found ${existingPath}, but failed to migrate it to session-scoped ${sessionPath}.`
        };
      }

      return {
        ok: true,
        created: false,
        path: sessionPath,
        prd: parsed.prd
      };
    }
  }

  return {
    ok: true,
    created: false,
    path: existingPath,
    prd: parsed.prd
  };
}

// ============================================================================
// PRD Formatting
// ============================================================================

/**
 * Format PRD status as a string for display
 */
export function formatPrdStatus(status: PRDStatus): string {
  const lines: string[] = [];

  lines.push(`[PRD Status: ${status.completed}/${status.total} stories complete]`);

  if (status.allComplete) {
    lines.push('All stories are COMPLETE!');
  } else {
    lines.push(`Remaining: ${status.incompleteIds.join(', ')}`);
    if (status.nextStory) {
      lines.push(`Next story: ${status.nextStory.id} - ${status.nextStory.title}`);
    }
  }

  return lines.join('\n');
}

/**
 * Format a story's amendment ledger (struck-through originals with proof).
 * Returns an empty string when the story has no amendments.
 */
export function formatCriterionAmendments(story: UserStory): string {
  const amendments = story.criterionAmendments;
  if (!amendments || amendments.length === 0) {
    return '';
  }

  const lines: string[] = ['**Amended/Superseded Criteria (evidence ledger):**'];
  for (const amendment of amendments) {
    const action = amendment.kind === 'replaced' ? 'replaced by' : 'superseded';
    const target = amendment.kind === 'replaced' ? `: ${amendment.replacement}` : '';
    lines.push(
      `- ~~${amendment.original}~~ — ${action}${target} (reason: ${amendment.reason}; evidence: ${amendment.evidence}; authority: ${amendment.authority}; at: ${amendment.timestamp})`
    );
  }
  return lines.join('\n');
}

/**
 * Format a story for display
 */
export function formatStory(story: UserStory): string {
  const lines: string[] = [];

  lines.push(`## ${story.id}: ${story.title}`);
  const statusLabel = isStoryComplete(story)
    ? 'COMPLETE'
    : story.passes
      ? 'AWAITING ARCHITECT REVIEW'
      : 'PENDING';
  lines.push(`Status: ${statusLabel}`);
  lines.push(`Priority: ${story.priority}`);
  lines.push('');
  lines.push(story.description);
  lines.push('');
  lines.push('**Acceptance Criteria:**');
  story.acceptanceCriteria.forEach((c, i) => {
    lines.push(`${i + 1}. ${c}`);
  });

  const amendments = formatCriterionAmendments(story);
  if (amendments) {
    lines.push('');
    lines.push(amendments);
  }

  if (story.notes) {
    lines.push('');
    lines.push(`**Notes:** ${story.notes}`);
  }

  return lines.join('\n');
}

/**
 * Format entire PRD for display
 */
export function formatPrd(prd: PRD): string {
  const lines: string[] = [];
  const status = getPrdStatus(prd);

  lines.push(`# ${prd.project}`);
  lines.push(`Branch: ${prd.branchName}`);
  lines.push('');
  lines.push(prd.description);
  lines.push('');
  lines.push(formatPrdStatus(status));
  lines.push('');
  lines.push('---');
  lines.push('');

  // Sort by priority for display
  const sortedStories = [...prd.userStories].sort((a, b) => a.priority - b.priority);

  for (const story of sortedStories) {
    lines.push(formatStory(story));
    lines.push('');
    lines.push('---');
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Format next story prompt for injection into ralph
 */
export function formatNextStoryPrompt(story: UserStory, prdPath?: string): string {
  const amendments = formatCriterionAmendments(story);
  const amendmentSection = amendments ? `\n${amendments}\n` : '';
  const governingCriteriaRevision = story.governingCriteriaRevision
    ?? getGoverningCriteriaRevision(story.acceptanceCriteria, story.criterionAmendments);

  return `<current-story>

## Current Story: ${story.id} - ${story.title}

${story.description}

**Acceptance Criteria:**
${story.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}
${amendmentSection}
${prdPath ? `**Active PRD file:** ${prdPath}\n\n` : ''}**Instructions:**
1. Implement this story completely
2. Verify ALL acceptance criteria are met
3. Run quality checks (tests, typecheck, lint)
4. When complete, create a revision-bound completion claim in the active PRD file: set \`passes\` to true and set \`completionCriteriaRevision\` to \`${governingCriteriaRevision}\` (the current \`governingCriteriaRevision\`). Do not mark \`architectVerified\`; reviewer approval does that only after verification.
5. If implementation proves an acceptance criterion false, amend or supersede it with evidence instead of silently deleting it or claiming it passes (see the amendment ledger above and the ralph skill)
6. If ALL stories are done, run \`/oh-my-claudecode:cancel\` to cleanly exit ralph mode and clean up all state files

</current-story>

---

`;
}
