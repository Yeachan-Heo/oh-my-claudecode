/**
 * The lint report as Markdown. `wiki_lint {writeReports: true}` and `omc memory report` write it to
 * .omc/wiki/reports/lint.md. The reports directory is not a page: listPages reads only top-level .md files.
 */

import { mkdirSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getWikiDir } from './storage.js';
import type { WikiLintReport } from './types.js';

const REPORTS_DIR = 'reports';
const LINT_REPORT = 'lint.md';

/** The report as Markdown: a header line with the counts, then one line per issue. */
export function renderLintReport(report: WikiLintReport, generatedAt: string): string {
  const lines = [
    '# Wiki Lint Report',
    '',
    `> ${report.stats.totalPages} pages, ${report.issues.length} issues | Generated: ${generatedAt}`,
    '',
  ];
  if (report.issues.length === 0) lines.push('No issues found.');
  for (const issue of report.issues) {
    lines.push(`- [${issue.severity.toUpperCase()}] ${issue.type} (${issue.page}): ${issue.message}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Write the lint report of a wiki root and return the absolute path of the file. */
export function writeLintReport(root: string, report: WikiLintReport): string {
  const dir = join(getWikiDir(root), REPORTS_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, LINT_REPORT);
  atomicWriteFileSync(path, renderLintReport(report, new Date().toISOString()));
  return path;
}
