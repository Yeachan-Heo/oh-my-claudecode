// The one-sentence note after a failed Read of an Office file: document_read reads its text instead.
// Dependency-free, so the PostToolUseFailure hook reads it without the TypeScript build.

import { extname } from 'node:path';
import { isToolGroupEnabled } from './tool-groups.mjs';

// The extensions document_read reads: the same set as DOCUMENT_EXTENSIONS in src/tools/document/extract.ts.
const MODERN_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.epub', '.rtf']);
// The binary formats: document_read reads them only with OMC_ENABLE_LEGACY_OFFICE=1 (LibreOffice runs).
const LEGACY_EXTENSIONS = new Set(['.doc', '.xls', '.ppt']);

/**
 * The note after a failed Read of an Office file, or '' for any other call. The note is given only while the
 * document group is on, because then document_read is registered.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function documentReadNote(toolName, toolInput, env = process.env) {
  if (toolName !== 'Read') return '';
  const filePath = toolInput && typeof toolInput === 'object' ? toolInput.file_path : undefined;
  if (typeof filePath !== 'string') return '';
  if (!isToolGroupEnabled('document', env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)) return '';
  const extension = extname(filePath).toLowerCase();
  if (MODERN_EXTENSIONS.has(extension)) {
    return 'This is an Office file: use the document_read tool to read its text.';
  }
  if (LEGACY_EXTENSIONS.has(extension)) {
    return env.OMC_ENABLE_LEGACY_OFFICE === '1'
      ? 'This is a legacy Office file: use the document_read tool to read its text.'
      : 'This is a legacy Office file: document_read reads it only with OMC_ENABLE_LEGACY_OFFICE=1.';
  }
  return '';
}
