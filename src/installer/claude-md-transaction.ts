import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as nativePath from 'node:path';
import { basename, dirname, resolve } from 'node:path';
import { OMC_CONFIG_FILE_REL } from '../lib/paths.js';
import { analyzeLegacyClaudeMd, decodeClaudeMdUtf8 as decodeClaudeMdUtf8PreservingBom, OMC_END_MARKER, OMC_START_MARKER, omcBlockDigestState, omcBlockLineDiff, parseClaudeMdMarkers, removeClaudeMdRanges } from './claude-md-analysis.js';

export const CLAUDE_MD_IMPORT_START = '<!-- OMC:IMPORT:START -->';
export const CLAUDE_MD_IMPORT_END = '<!-- OMC:IMPORT:END -->';
export const CLAUDE_MD_IMPORT_BLOCK = `${CLAUDE_MD_IMPORT_START}\n@CLAUDE-omc.md\n${CLAUDE_MD_IMPORT_END}\n`;

export type ClaudeMdTransactionMode = 'local' | 'global-overwrite' | 'global-preserve';
export type ClaudeMdTransactionExitCode = 0 | 3 | 4 | 5 | 6;

/** Metadata returned to callers. Content bytes and temporary paths are deliberately private. */
export interface ClaudeMdOperation { path: string; type: 'write' | 'delete'; existedBefore: boolean; }
export interface ClaudeMdTransactionResult {
  ok: boolean; exitCode: ClaudeMdTransactionExitCode; mode: ClaudeMdTransactionMode;
  operations: ClaudeMdOperation[]; completedOperations: ClaudeMdOperation[]; backups: string[];
  createdPaths: string[]; deletedPaths: string[]; mutatedPaths: string[];
  removedRanges: Array<{ start: number; end: number }>; removedVariants: string[]; warnings: string[];
  error?: string; failedPhase?: 'validation' | 'backup' | 'mutation' | 'rollback'; failedPath?: string;
  rollback: Array<{ path: string; ok: boolean; error?: string }>;
  tempCleanup: Array<{ path: string; ok: boolean; error?: string }>;
}

export interface ClaudeMdTransactionFs {
  existsSync: typeof nodeFs.existsSync; lstatSync: typeof nodeFs.lstatSync; realpathSync: typeof nodeFs.realpathSync; mkdirSync: typeof nodeFs.mkdirSync;
  openSync: typeof nodeFs.openSync; closeSync: typeof nodeFs.closeSync; readFileSync: typeof nodeFs.readFileSync;
  renameSync: typeof nodeFs.renameSync; rmSync: typeof nodeFs.rmSync; unlinkSync: typeof nodeFs.unlinkSync;
  writeFileSync: typeof nodeFs.writeFileSync;
}
const defaultFs: ClaudeMdTransactionFs = nodeFs;

export interface ClaudeMdTransactionRequest {
  mode: ClaudeMdTransactionMode; root: string; source: string; sourceRoot?: string; version?: string;
  /** A coordinator-verified canonical buffer. This prevents a second source read/swap. */
  sourceBytes?: Buffer;
  /** Test-only synchronous filesystem seam. */
  fs?: ClaudeMdTransactionFs;
}
interface PreState { path: string; existedBefore: boolean; bytes?: Buffer; backupPath?: string; }
interface PlannedOperation extends ClaudeMdOperation { bytes?: Buffer; tempPath?: string; }

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function publicOperation(operation: PlannedOperation): ClaudeMdOperation { return { path: operation.path, type: operation.type, existedBefore: operation.existedBefore }; }
function failure(request: ClaudeMdTransactionRequest, code: ClaudeMdTransactionExitCode, error: string, phase: ClaudeMdTransactionResult['failedPhase'], path?: string): ClaudeMdTransactionResult {
  return { ok: false, exitCode: code, mode: request.mode, operations: [], completedOperations: [], backups: [], createdPaths: [], deletedPaths: [], mutatedPaths: [], removedRanges: [], removedVariants: [], warnings: [], error, failedPhase: phase, failedPath: path, rollback: [], tempCleanup: [] };
}

/** Decodes only valid UTF-8 without stripping a leading byte-order mark. */
export function decodeClaudeMdUtf8(bytes: Buffer, path: string): string {
  return decodeClaudeMdUtf8PreservingBom(bytes, path);
}

/**
 * Returns whether candidate is a strict lexical child of root using the supplied host path implementation.
 * The injectable path implementation exists solely for platform-independent lexical tests.
 */
export function isStrictChildPath(root: string, candidate: string, path: Pick<typeof nativePath, 'isAbsolute' | 'relative' | 'resolve'> = nativePath): boolean {
  if (/^(?:\\\\|\/\/)[?.](?:\\|\/)/.test(root) || /^(?:\\\\|\/\/)[?.](?:\\|\/)/.test(candidate)) return false;
  const normalizedRoot = path.resolve(root);
  const normalizedCandidate = path.resolve(candidate);
  const rel = path.relative(normalizedRoot, normalizedCandidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${nativePath.sep}`) && !rel.startsWith('../') && !rel.startsWith('..\\') && !path.isAbsolute(rel);
}

export function validateRootedRegularFile(root: string, path: string, allowAbsent = true, fs: ClaudeMdTransactionFs = defaultFs): string {
  const normalizedRoot = nativePath.resolve(root);
  const normalizedPath = nativePath.resolve(path);
  if (!isStrictChildPath(root, path)) {
    if (normalizedRoot === normalizedPath) throw new Error(`Not a regular file: ${normalizedPath}`);
    throw new Error(`Path escapes root: ${path}`);
  }
  let stat: nodeFs.Stats;
  try { stat = fs.lstatSync(normalizedPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && allowAbsent) return normalizedPath;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Missing path: ${normalizedPath}`);
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error(`Refusing symlink: ${normalizedPath}`);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${normalizedPath}`);
  return normalizedPath;
}

interface CapturedRoot { alias: string; canonical: string; dev?: number; ino?: number; }
function captureTransactionRoot(root: string, fs: ClaudeMdTransactionFs): CapturedRoot {
  const alias = resolve(root);
  const canonical = resolve(fs.realpathSync(alias));
  const stat = fs.lstatSync(canonical);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Invalid transaction root: ${alias}`);
  return { alias, canonical, dev: typeof stat.dev === 'number' ? stat.dev : undefined, ino: typeof stat.ino === 'number' ? stat.ino : undefined };
}
function verifyCapturedRoot(root: CapturedRoot, fs: ClaudeMdTransactionFs, verifyAlias: boolean): void {
  if (verifyAlias && resolve(fs.realpathSync(root.alias)) !== root.canonical) throw new Error(`Transaction root changed: ${root.alias}`);
  if (resolve(fs.realpathSync(root.canonical)) !== root.canonical) throw new Error(`Transaction root changed: ${root.canonical}`);
  const stat = fs.lstatSync(root.canonical);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (root.dev !== undefined && stat.dev !== root.dev) || (root.ino !== undefined && stat.ino !== root.ino)) throw new Error(`Invalid transaction root: ${root.canonical}`);
}
function validateTransactionTarget(root: CapturedRoot, path: string, allowAbsent: boolean, fs: ClaudeMdTransactionFs, verifyAlias: boolean): string {
  verifyCapturedRoot(root, fs, verifyAlias);
  return validateRootedRegularFile(root.canonical, path, allowAbsent, fs);
}

function cleanCanonical(source: string): string {
  const markers = parseClaudeMdMarkers(source);
  if (markers.state === 'corrupt') throw new Error(`Canonical source has corrupt OMC markers: ${markers.diagnostics.join(', ')}`);
  if (markers.state !== 'complete' || markers.managedRanges.length !== 1) throw new Error('Canonical source missing required OMC markers or does not contain exactly one complete managed block');
  const range = markers.managedRanges[0];
  return source.slice(range.contentStart, range.contentEnd).replace(/\r?\n$/, '');
}
function renderManaged(canonical: string, version?: string): string {
  const body = cleanCanonical(canonical).replace(/<!-- OMC:(?:VERSION|DIGEST):[^\s]*? -->\r?\n?/g, '');
  const inner = `${version ? `<!-- OMC:VERSION:${version} -->\n` : ''}${body}\n`;
  return `${OMC_START_MARKER}\n<!-- OMC:DIGEST:${omcBlockDigestState(inner).actual} -->\n${inner}${OMC_END_MARKER}\n`;
}
function importRanges(content: string): Array<{ start: number; end: number }> {
  const lines = parseClaudeMdMarkers(content).lines;
  const ranges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index + 2 < lines.length; index += 1) {
    if (lines[index].text === CLAUDE_MD_IMPORT_START && lines[index + 1].text === '@CLAUDE-omc.md' && lines[index + 2].text === CLAUDE_MD_IMPORT_END) {
      ranges.push({ start: lines[index].start, end: lines[index + 2].eolEnd });
      index += 2;
    }
  }
  return ranges;
}
function generatedHeaderRanges(markers: ReturnType<typeof parseClaudeMdMarkers>): Array<{ start: number; end: number }> {
  const generatedHeaders = new Set(['<!-- User customizations -->', '<!-- User customizations (recovered from corrupted markers) -->']);
  const ranges: Array<{ start: number; end: number }> = [];
  for (let index = 1; index < markers.lines.length; index += 1) {
    const header = markers.lines[index];
    const separator = markers.lines[index - 1];
    if (!generatedHeaders.has(header.text) || separator.text !== '') continue;
    if (markers.managedRanges.some(range => range.end === separator.start)) {
      ranges.push({ start: separator.start, end: header.eolEnd });
    }
  }
  return ranges;
}

function cleanedExisting(content: string): { content: string; ranges: Array<{ start: number; end: number }>; variants: string[] } {
  const analysis = analyzeLegacyClaudeMd(content);
  if (analysis.markers.state === 'corrupt') throw new Error(`Existing CLAUDE.md has corrupt OMC markers: ${analysis.markers.diagnostics.join(', ')}`);
  const imports = importRanges(content).filter(range => analysis.markers.outsideRanges.some(outside => range.start >= outside.start && range.end <= outside.end));
  const ranges = [...analysis.markers.managedRanges, ...analysis.exactMatches, ...imports, ...generatedHeaderRanges(analysis.markers)];
  return { content: removeClaudeMdRanges(content, ranges), ranges, variants: analysis.exactMatches.map(match => match.variantId) };
}
function mergeForOverwrite(existing: string | null, canonical: string, version?: string): { content: string; ranges: Array<{ start: number; end: number }>; variants: string[] } {
  const managed = renderManaged(canonical, version);
  if (existing === null) return { content: managed, ranges: [], variants: [] };
  const cleaned = cleanedExisting(existing);
  return { content: cleaned.content.length === 0 ? managed : `${managed}\n<!-- User customizations -->\n${cleaned.content}`, ranges: cleaned.ranges, variants: cleaned.variants };
}

function exclusiveVerifiedBackup(state: PreState, root: CapturedRoot, fs: ClaudeMdTransactionFs): string {
  const directory = dirname(state.path); const stem = `${basename(state.path)}.backup.${new Date().toISOString().replace(/[:.]/g, '-')}`;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const backup = `${directory}/${stem}.${randomBytes(12).toString('hex')}`;
    try {
      validateTransactionTarget(root, backup, true, fs, true);
      const fd = fs.openSync(backup, 'wx', 0o600);
      try { fs.writeFileSync(fd, state.bytes!); } finally { fs.closeSync(fd); }
      validateTransactionTarget(root, backup, false, fs, true);
      if (!fs.readFileSync(backup).equals(state.bytes!)) throw new Error(`Backup readback mismatch: ${backup}`);
      return backup;
    } catch (error) { try { validateTransactionTarget(root, backup, true, fs, false); fs.unlinkSync(backup); } catch { /* partial backup is best effort */ } if (attempt === 15) throw error; }
  }
  throw new Error('Unable to create backup');
}
function atomicWrite(operation: PlannedOperation, root: CapturedRoot, fs: ClaudeMdTransactionFs, verifyAlias: boolean): void {
  const directory = dirname(operation.path);
  operation.tempPath = `${directory}/.${basename(operation.path)}.omc-tmp-${randomBytes(12).toString('hex')}`;
  validateTransactionTarget(root, operation.tempPath, true, fs, verifyAlias);
  fs.writeFileSync(operation.tempPath, operation.bytes!, { flag: 'wx', mode: 0o600 });
  validateTransactionTarget(root, operation.tempPath, false, fs, verifyAlias);
  validateTransactionTarget(root, operation.path, true, fs, verifyAlias);
  fs.renameSync(operation.tempPath, operation.path); operation.tempPath = undefined;
}
function cleanupTemps(operations: readonly PlannedOperation[], result: ClaudeMdTransactionResult, root: CapturedRoot, fs: ClaudeMdTransactionFs): void {
  for (const operation of operations) if (operation.tempPath) {
    const tempPath = operation.tempPath;
    try { validateTransactionTarget(root, tempPath, true, fs, false); fs.rmSync(tempPath, { force: true }); result.tempCleanup.push({ path: tempPath, ok: true }); } catch (error) { result.tempCleanup.push({ path: tempPath, ok: false, error: message(error) }); }
  }
}
function lstatPresent(path: string, fs: ClaudeMdTransactionFs): boolean {
  try { fs.lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}


/**
 * Read claudeMdEnabled from <configRoot>/.omc-config.json. Only an explicit `false`
 * opts out of OMC writing the global CLAUDE.md; a missing or unreadable config means enabled.
 */
export function isClaudeMdEnabledInConfig(configRoot: string, fs: Pick<ClaudeMdTransactionFs, 'existsSync' | 'readFileSync'> = defaultFs): boolean {
  try {
    const configPath = resolve(configRoot, OMC_CONFIG_FILE_REL);
    if (!fs.existsSync(configPath)) return true;
    return JSON.parse(fs.readFileSync(configPath, 'utf-8')).claudeMdEnabled !== false;
  } catch { return true; }
}

const HAND_EDIT_DIFF_LINES = 40;

/**
 * Warns when a managed block that this update replaces was edited by hand: the digest OMC recorded no longer matches
 * the block's text. The warning shows the block as found against the block about to be written, and the backup of the file.
 */
function handEditWarnings(path: string, text: string | null, rendered: string, backupPath: string | undefined): string[] {
  if (text === null || backupPath === undefined) return [];
  const renderedRange = parseClaudeMdMarkers(rendered).managedRanges[0];
  const next = omcBlockDigestState(rendered.slice(renderedRange.contentStart, renderedRange.contentEnd)).body;
  const warnings: string[] = [];
  for (const range of parseClaudeMdMarkers(text).managedRanges) {
    const current = omcBlockDigestState(text.slice(range.contentStart, range.contentEnd));
    if (current.recorded === null || current.recorded === current.actual) continue;
    const changed = omcBlockLineDiff(current.body, next);
    // Removed lines (the user's edit) come first; each side is capped on its own so a long canonical change cannot hide them.
    const removed = changed.filter(line => line.startsWith('- '));
    const added = changed.filter(line => line.startsWith('+ '));
    const note = (count: number, side: string) => count > HAND_EDIT_DIFF_LINES ? [`... ${count - HAND_EDIT_DIFF_LINES} more ${side} lines`] : [];
    warnings.push([`${basename(path)}: the OMC block was edited by hand after OMC last wrote it. The earlier file is kept at ${backupPath}. Block changes (- before, + after):`, ...removed.slice(0, HAND_EDIT_DIFF_LINES), ...note(removed.length, 'removed'), ...added.slice(0, HAND_EDIT_DIFF_LINES), ...note(added.length, 'added')].join('\n'));
  }
  return warnings;
}

export function executeClaudeMdTransaction(request: ClaudeMdTransactionRequest): ClaudeMdTransactionResult {
  const fs = request.fs ?? defaultFs;
  let capturedRoot: CapturedRoot; let sourcePath: string;
  try {
    capturedRoot = captureTransactionRoot(request.root, fs);
    sourcePath = validateRootedRegularFile(request.sourceRoot ?? request.root, request.source, !request.sourceBytes, fs);
  } catch (error) { return failure(request, 3, message(error), 'validation'); }
  const root = capturedRoot.canonical;
  const main = resolve(root, 'CLAUDE.md'); const companion = resolve(root, 'CLAUDE-omc.md');
  try {
    verifyCapturedRoot(capturedRoot, fs, true);
    validateTransactionTarget(capturedRoot, main, true, fs, true); if (request.mode !== 'local') validateTransactionTarget(capturedRoot, companion, true, fs, true);
    const canonical = decodeClaudeMdUtf8(request.sourceBytes ?? fs.readFileSync(sourcePath), sourcePath);
    const mainBytes = fs.existsSync(main) ? fs.readFileSync(main) : undefined;
    const companionBytes = fs.existsSync(companion) ? fs.readFileSync(companion) : undefined;
    const mainText = mainBytes ? decodeClaudeMdUtf8(mainBytes, main) : null; if (companionBytes) decodeClaudeMdUtf8(companionBytes, companion);
    const overwrite = request.mode === 'global-preserve' ? { content: '', ranges: [], variants: [] } : mergeForOverwrite(mainText, canonical, request.version);
    const preserve = mainText === null ? { content: '', ranges: [], variants: [] } : request.mode === 'global-preserve' ? cleanedExisting(mainText) : { content: '', ranges: [], variants: [] };
    if (request.mode !== 'local' && companionBytes && parseClaudeMdMarkers(decodeClaudeMdUtf8(companionBytes, companion)).state === 'corrupt') throw new Error('Existing companion has corrupt OMC markers');
    const operations: PlannedOperation[] = [];
    if (request.mode === 'local') operations.push({ path: main, type: 'write', existedBefore: !!mainBytes, bytes: Buffer.from(overwrite.content, 'utf8') });
    else if (request.mode === 'global-overwrite') { operations.push({ path: main, type: 'write', existedBefore: !!mainBytes, bytes: Buffer.from(overwrite.content, 'utf8') }); if (companionBytes) operations.push({ path: companion, type: 'delete', existedBefore: true }); }
    else {
      const imports = mainText === null ? [] : importRanges(mainText);
      const mainIsAlreadyOwned = imports.length > 0 && preserve.ranges.length === imports.length;
      const mainContent = mainIsAlreadyOwned && mainBytes !== undefined ? mainBytes : Buffer.from(`${preserve.content}${preserve.content.length ? '\n\n' : ''}${CLAUDE_MD_IMPORT_BLOCK}`, 'utf8');
      operations.push({ path: companion, type: 'write', existedBefore: !!companionBytes, bytes: Buffer.from(renderManaged(canonical, request.version), 'utf8') });
      operations.push({ path: main, type: 'write', existedBefore: !!mainBytes, bytes: mainContent });
    }
    const effectiveOperations = operations.filter(operation => {
      if (operation.type === 'delete') return operation.existedBefore;
      const existingBytes = operation.path === main ? mainBytes : companionBytes;
      const plannedBytes = operation.bytes;
      if (plannedBytes === undefined) throw new Error(`Missing write bytes: ${operation.path}`);
      return existingBytes === undefined || !plannedBytes.equals(existingBytes);
    });
    const states = new Map<string, PreState>(effectiveOperations.map(operation => [operation.path, { path: operation.path, existedBefore: operation.existedBefore, bytes: operation.path === main ? mainBytes : companionBytes }]));
    const appliedMainCleanup = effectiveOperations.some(operation => operation.path === main);
    const result: ClaudeMdTransactionResult = { ok: false, exitCode: 0, mode: request.mode, operations: effectiveOperations.map(publicOperation), completedOperations: [], backups: [], createdPaths: [], deletedPaths: [], mutatedPaths: [], removedRanges: appliedMainCleanup ? request.mode === 'global-preserve' ? preserve.ranges : overwrite.ranges : [], removedVariants: appliedMainCleanup ? request.mode === 'global-preserve' ? preserve.variants : overwrite.variants : [], warnings: [], rollback: [], tempCleanup: [] };
    try {
      verifyCapturedRoot(capturedRoot, fs, true);
      for (const state of states.values()) if (state.existedBefore) { state.backupPath = exclusiveVerifiedBackup(state, capturedRoot, fs); result.backups.push(state.backupPath); }
    } catch (error) { result.exitCode = 4; result.error = message(error); result.failedPhase = 'backup'; return result; }
    const rendered = renderManaged(canonical, request.version);
    const companionText = companionBytes ? decodeClaudeMdUtf8(companionBytes, companion) : null;
    result.warnings.push(...handEditWarnings(main, mainText, rendered, states.get(main)?.backupPath));
    if (request.mode !== 'local') result.warnings.push(...handEditWarnings(companion, companionText, rendered, states.get(companion)?.backupPath));
    try {
      for (const operation of effectiveOperations) {
        validateTransactionTarget(capturedRoot, operation.path, true, fs, true);
        if (operation.type === 'write') atomicWrite(operation, capturedRoot, fs, true); else fs.unlinkSync(operation.path);
        result.completedOperations.push(publicOperation(operation)); result.mutatedPaths.push(operation.path);
        if (!operation.existedBefore && operation.type === 'write') result.createdPaths.push(operation.path);
        if (operation.type === 'delete') result.deletedPaths.push(operation.path);
      }
      verifyCapturedRoot(capturedRoot, fs, true);
      result.ok = true; result.exitCode = 0; return result;
    } catch (error) {
      result.error = message(error); result.failedPhase = 'mutation'; result.failedPath = effectiveOperations.find(operation => !result.completedOperations.some(done => done.path === operation.path))?.path;
      const rollbackOperations: PlannedOperation[] = [];
      for (const operation of [...result.completedOperations].reverse()) {
        const state = states.get(operation.path)!;
        try {
          if (state.existedBefore) {
            const rollbackOperation: PlannedOperation = { path: state.path, type: 'write', existedBefore: true, bytes: state.bytes };
            rollbackOperations.push(rollbackOperation);
            atomicWrite(rollbackOperation, capturedRoot, fs, false);
          } else if (lstatPresent(state.path, fs)) {
            validateTransactionTarget(capturedRoot, state.path, true, fs, false);
            fs.unlinkSync(state.path);
          }
          result.rollback.push({ path: state.path, ok: true });
        }
        catch (rollbackError) { result.failedPhase = 'rollback'; result.failedPath = state.path; result.rollback.push({ path: state.path, ok: false, error: message(rollbackError) }); }
      }
      cleanupTemps([...effectiveOperations, ...rollbackOperations], result, capturedRoot, fs); result.exitCode = result.rollback.every(item => item.ok) && result.tempCleanup.every(item => item.ok) ? 5 : 6; return result;
    }
  } catch (error) { return failure(request, 3, message(error), 'validation'); }
}
