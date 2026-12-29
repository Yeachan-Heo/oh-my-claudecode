import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { documentReadNote } from '../../scripts/lib/document-read-hint.mjs';
import { DOCUMENT_EXTENSIONS, documentKindOf } from '../tools/document/extract.js';

const ROOT = process.cwd();
const FAILURE = join(ROOT, 'scripts', 'post-tool-use-failure.mjs');
const HOME = mkdtempSync(join(tmpdir(), 'omc-document-read-hint-'));
const OFF_ENV = { OMC_ENABLE_TOOLS: '', OMC_DISABLE_TOOLS: '', OMC_ENABLE_LEGACY_OFFICE: '' };

afterAll(() => {
  rmSync(HOME, { recursive: true, force: true });
});

function runFailure(filePath: string, env: Record<string, string>) {
  const raw = execFileSync(process.execPath, [FAILURE], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Read',
      tool_input: { file_path: filePath },
      tool_use_id: 'toolu_doc_hint',
      error: 'File content is not valid UTF-8',
      is_interrupt: false,
      cwd: HOME,
    }),
    encoding: 'utf-8',
    env: { ...process.env, HOME, CLAUDE_PLUGIN_ROOT: ROOT, NODE_ENV: 'test', ...env },
    timeout: 15000,
  }).trim();
  return JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } };
}

describe('documentReadNote', () => {
  it('points every extension document_read reads to document_read, and no other file', () => {
    for (const extension of DOCUMENT_EXTENSIONS.split(', ')) {
      expect(documentKindOf(`a${extension}`)).toBeDefined();
      expect(documentReadNote('Read', { file_path: `/work/a${extension}` }, OFF_ENV)).not.toBe('');
    }
    for (const filePath of ['/work/notes.md', '/work/data.json', '/work/a.DOCX.bak']) {
      expect(documentReadNote('Read', { file_path: filePath }, OFF_ENV)).toBe('');
    }
  });

  it('names the switch for a legacy format while OMC_ENABLE_LEGACY_OFFICE is off, and not after it is on', () => {
    for (const extension of ['.doc', '.xls', '.ppt']) {
      expect(documentReadNote('Read', { file_path: `/work/a${extension}` }, OFF_ENV)).toContain(
        'OMC_ENABLE_LEGACY_OFFICE=1',
      );
      expect(
        documentReadNote('Read', { file_path: `/work/a${extension}` }, { ...OFF_ENV, OMC_ENABLE_LEGACY_OFFICE: '1' }),
      ).not.toContain('OMC_ENABLE_LEGACY_OFFICE=1');
    }
  });

  it('adds nothing for other tools, a missing path, or when the document group is disabled', () => {
    expect(documentReadNote('Bash', { file_path: '/work/a.docx' }, OFF_ENV)).toBe('');
    expect(documentReadNote('Read', {}, OFF_ENV)).toBe('');
    expect(documentReadNote('Read', { file_path: 42 }, OFF_ENV)).toBe('');
    expect(
      documentReadNote('Read', { file_path: '/work/a.docx' }, { ...OFF_ENV, OMC_DISABLE_TOOLS: 'document' }),
    ).toBe('');
  });
});

describe('post-tool-use-failure.mjs document_read hint', () => {
  it('adds the hint to the guidance of a failed Read of an Office file', () => {
    const result = runFailure('/work/report.docx', OFF_ENV);
    expect(result.hookSpecificOutput?.additionalContext).toContain('use the document_read tool to read its text.');
  });

  it('adds nothing for a failed Read of a plain text file', () => {
    const result = runFailure('/work/notes.txt', OFF_ENV);
    expect(result.hookSpecificOutput?.additionalContext).not.toContain('document_read');
  });

  it('adds nothing when the document group is disabled', () => {
    const result = runFailure('/work/report.docx', { ...OFF_ENV, OMC_DISABLE_TOOLS: 'document' });
    expect(result.hookSpecificOutput?.additionalContext).not.toContain('document_read');
  });
});
