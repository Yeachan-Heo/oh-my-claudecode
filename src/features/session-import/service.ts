import { createHash } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import { basename, join, parse } from 'path';
import { parseClaudeCodeTranscript, parseClaudeExport } from './claude.js';
import { parseCodexRollout } from './codex.js';
import { detectSessionFormat } from './detect.js';
import { renderImportDocument } from './render.js';
import { makeImportsDir, writeImportFile } from './write.js';
import {
  MAX_MESSAGES,
  SOURCE_MAX_BYTES,
  SessionImportError,
  type ImportedConversation,
  type ImportProviderOption,
  type ParsedImport,
} from './types.js';

export interface SessionImportOptions {
  /** Directory the document, provenance and quarantine files are written to (the OMC `imports/` directory). */
  importsDir: string;
  provider?: ImportProviderOption;
  conversationId?: string;
}

export interface SessionImportResult {
  provider: ImportedConversation['provider'];
  format: ImportedConversation['format'];
  documentPath: string;
  provenancePath: string;
  quarantinePath?: string;
  messages: number;
  redactions: number;
  quarantined: number;
  /** True when the document was cut: a message count, a message length, or the body bounds. */
  truncated: boolean;
  sourceSha256: string;
}

export { SessionImportError } from './types.js';

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/**
 * Eight hex digits that name one import: the source digest and the conversation id. A claude.ts export holds many
 * conversations in one file, so the source digest alone would give two same-titled conversations the same file.
 */
const importDigest = (sourceSha256: string, sourceSessionId: string | undefined): string =>
  sha256(`${sourceSha256}\n${sourceSessionId ?? ''}`).slice(0, 8);

function slugFor(conversation: ImportedConversation, sourcePath: string): string {
  const seed = conversation.title || conversation.sourceSessionId || parse(basename(sourcePath)).name;
  const slug = seed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || 'session';
}

function parseSource(text: string, options: SessionImportOptions): ParsedImport {
  const detected = detectSessionFormat(text, options.provider);
  if (options.conversationId !== undefined && detected.format !== 'claude-export-json') {
    throw new SessionImportError('invalid_request', '--conversation applies only to a claude.ai export (conversations.json).');
  }
  switch (detected.format) {
    case 'codex-rollout-jsonl':
      return parseCodexRollout(text);
    case 'claude-code-jsonl':
      return parseClaudeCodeTranscript(text);
    case 'claude-export-json':
      return parseClaudeExport(text, options.conversationId);
  }
}

/**
 * Import one explicit user-selected transcript into `importsDir`. The source is only read. Writes
 * `<slug>-<digest>.md` (the document), `<slug>-<digest>.provenance.json` and, when records were quarantined,
 * `<slug>-<digest>.quarantine.jsonl` (redacted records only). `<digest>` is `importDigest`: one per conversation.
 */
export function importSessionFile(sourcePath: string, options: SessionImportOptions): SessionImportResult {
  if (!existsSync(sourcePath)) throw new SessionImportError('source_not_found', `No such file: ${basename(sourcePath)}`);
  const stat = statSync(sourcePath);
  if (!stat.isFile()) throw new SessionImportError('unreadable_source', `Not a file: ${basename(sourcePath)}`);
  const size = stat.size;
  if (size > SOURCE_MAX_BYTES) {
    throw new SessionImportError(
      'content_too_large',
      `The source is ${size} bytes; the import limit is ${SOURCE_MAX_BYTES / (1024 * 1024)} MiB. Export a shorter session or trim the file.`,
    );
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(sourcePath);
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? 'read error';
    throw new SessionImportError('unreadable_source', `Cannot read ${basename(sourcePath)}: ${reason}`);
  }
  const sourceSha256 = sha256(bytes);
  const parsed = parseSource(bytes.toString('utf8'), options);
  const { conversation } = parsed;
  if (conversation.messages.length === 0) {
    throw new SessionImportError('no_messages', `${basename(sourcePath)} holds no conversation message to import (${parsed.quarantined} record(s) quarantined). Nothing was written.`);
  }
  const rendered = renderImportDocument(conversation);
  const messages = Math.min(conversation.messages.length, MAX_MESSAGES);

  const base = `${slugFor(conversation, sourcePath)}-${importDigest(sourceSha256, conversation.sourceSessionId)}`;
  makeImportsDir(options.importsDir);
  const documentPath = join(options.importsDir, `${base}.md`);
  const provenancePath = join(options.importsDir, `${base}.provenance.json`);
  writeImportFile(documentPath, rendered.text);

  const provenance = {
    schemaVersion: 1,
    customType: 'session-import',
    provider: conversation.provider,
    format: conversation.format,
    sourceFileName: basename(sourcePath),
    ...(conversation.sourceSessionId ? { sourceSessionId: conversation.sourceSessionId } : {}),
    ...(conversation.title ? { sourceTitle: conversation.title } : {}),
    sourceSha256,
    sourceBytes: bytes.length,
    importedAt: new Date().toISOString(),
    messages,
    redactions: parsed.redactions,
    quarantined: parsed.quarantined,
    truncated: rendered.truncated,
    documentFile: basename(documentPath),
  };
  writeImportFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);

  let quarantinePath: string | undefined;
  if (parsed.quarantined > 0) {
    quarantinePath = join(options.importsDir, `${base}.quarantine.jsonl`);
    const lines = parsed.quarantine.map((record) => JSON.stringify(record));
    writeImportFile(quarantinePath, `${lines.join('\n')}\n`);
  }

  return {
    provider: conversation.provider,
    format: conversation.format,
    documentPath,
    provenancePath,
    ...(quarantinePath ? { quarantinePath } : {}),
    messages,
    redactions: parsed.redactions,
    quarantined: parsed.quarantined,
    truncated: rendered.truncated,
    sourceSha256,
  };
}
