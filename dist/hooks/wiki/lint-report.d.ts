/**
 * The lint report as Markdown. `wiki_lint {writeReports: true}` and `omc memory report` write it to
 * .omc/wiki/reports/lint.md. The reports directory is not a page: listPages reads only top-level .md files.
 */
import type { WikiLintReport } from './types.js';
/** The report as Markdown: a header line with the counts, then one line per issue. */
export declare function renderLintReport(report: WikiLintReport, generatedAt: string): string;
/** Write the lint report of a wiki root and return the absolute path of the file. */
export declare function writeLintReport(root: string, report: WikiLintReport): string;
