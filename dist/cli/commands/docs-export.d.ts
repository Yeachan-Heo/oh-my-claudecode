/**
 * `omc docs export` - converts a Markdown file to PPTX, DOCX, PDF or Markdown with a local pandoc.
 *
 * The manual, user-invoked export follows claude-octopus (MIT) `.cursor-plugin/commands/octo-docs.md`: the model writes
 * Markdown, the user confirms it, then this command renders it. pandoc runs with an argument list and no shell.
 *
 * Exit codes: 0 written; 1 usage or output error (bad format, existing output without --force, output that would overwrite
 * the input or leave the allowed directories); 2 a required tool is missing (pandoc, or a PDF engine).
 */
export declare const DOC_FORMATS: readonly ["pptx", "docx", "pdf", "md"];
export type DocFormat = (typeof DOC_FORMATS)[number];
export interface DocsExportOptions {
    to: string;
    out?: string;
    referenceDoc?: string;
    force?: boolean;
}
/**
 * `omc docs export <file> --to <format>`: writes `<file>` converted to the format, next to the input unless `--out` names
 * the path. The output extension must match `--to`, so pandoc infers the same format the user asked for. The output path
 * is locked across the existence check and the pandoc run, so concurrent exports cannot both pass the check.
 */
export declare function docsExportCommand(input: string, options: DocsExportOptions): number;
