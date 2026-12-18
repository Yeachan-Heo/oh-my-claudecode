/**
 * `omc memory export|lint|import` - the portable memory bundle (features/memory-bundle). Each command returns its exit code.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Command } from 'commander';
import {
  buildMemoryBundle,
  bundleFromJson,
  bundleToJson,
  importMemoryBundle,
  isConceptPath,
  lintBundle,
  readBundleDir,
  writeBundleDir,
} from '../../features/memory-bundle/index.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function projectRootOf(project: string | undefined): string {
  return resolve(project ?? process.cwd());
}

/** Reads a bundle given as a directory or as the one-file JSON form. Throws when there is nothing there. */
function readBundleTarget(target: string): Map<string, string> {
  const path = resolve(target);
  const stat = statSync(path);
  return stat.isFile() ? bundleFromJson(readFileSync(path, 'utf8')) : readBundleDir(path);
}

export interface MemoryExportOptions {
  project?: string;
  out?: string;
  jsonFile?: string;
}

/** `omc memory export --out <dir>` or `--json-file <file>`: writes the memory set as a bundle with a new bundle id. */
export async function memoryExportCommand(options: MemoryExportOptions): Promise<number> {
  try {
    if (options.out === undefined && options.jsonFile === undefined) throw new Error('give --out <dir> or --json-file <file>');
    const bundleId = randomUUID();
    const files = await buildMemoryBundle({ projectRoot: projectRootOf(options.project), bundleId });
    if (options.jsonFile !== undefined) {
      writeFileSync(resolve(options.jsonFile), bundleToJson(files), { mode: 0o600 });
    } else {
      writeBundleDir(resolve(options.out as string), files);
    }
    const concepts = [...files.keys()].filter(isConceptPath).length;
    console.log(`exported ${concepts} concepts (bundle ${bundleId})`);
    return 0;
  } catch (error) {
    console.error(`memory export failed: ${errorMessage(error)}`);
    return 1;
  }
}

export interface MemoryLintOptions {
  strict?: boolean;
  json?: boolean;
}

/** `omc memory lint <dir|file>`: exit 0 clean, 1 warnings, 2 critical issues (or any issue with --strict). */
export async function memoryLintCommand(target: string, options: MemoryLintOptions = {}): Promise<number> {
  try {
    const result = lintBundle(readBundleTarget(target), { strict: options.strict === true });
    if (options.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const issue of result.issues) console.log(`${issue.severity} ${issue.code} ${issue.path}: ${issue.message}`);
      console.log(result.code === 0 ? 'lint clean' : `lint exit ${result.code}: ${result.issues.length} issue(s)`);
    }
    return result.code;
  } catch (error) {
    console.error(`memory lint failed: ${errorMessage(error)}`);
    return 2;
  }
}

export interface MemoryImportOptions {
  project?: string;
  dryRun?: boolean;
  prune?: boolean;
}

/** `omc memory import <dir|file>`: lints first, then writes the elements that differ; --dry-run only plans, --prune removes stale ones. */
export async function memoryImportCommand(target: string, options: MemoryImportOptions = {}): Promise<number> {
  try {
    const report = await importMemoryBundle({
      projectRoot: projectRootOf(options.project),
      files: readBundleTarget(target),
      dryRun: options.dryRun === true,
      prune: options.prune === true,
    });
    if (report.refused !== undefined) {
      console.error(`memory import refused: ${report.refused}`);
      return report.code;
    }
    for (const issue of report.lint.issues) console.log(`warning ${issue.code} ${issue.path}: ${issue.message}`);
    if (options.dryRun === true) {
      console.log(`would write ${report.wouldWrite}, unchanged ${report.unchanged}`);
    } else {
      console.log(`written ${report.written}, unchanged ${report.unchanged}`);
    }
    if (report.removed !== null) console.log(`removed ${report.removed}`);
    if (report.pruneRefused !== undefined) console.error(`prune refused: ${report.pruneRefused}`);
    return report.code;
  } catch (error) {
    console.error(`memory import failed: ${errorMessage(error)}`);
    return 1;
  }
}

/** Registers `omc memory export|lint|import` under the memory command. */
export function registerMemoryBundleCommands(memoryCmd: Command): void {
  memoryCmd
    .command('export')
    .description('Write the memory set as a portable bundle (a directory, or one JSON file with --json-file)')
    .option('--out <dir>', 'Bundle directory to write')
    .option('--json-file <file>', 'Write the bundle as one JSON file instead')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action(async (options: MemoryExportOptions) => {
      process.exitCode = await memoryExportCommand(options);
    });

  memoryCmd
    .command('lint <target>')
    .description('Check a bundle offline: 0 clean, 1 warnings, 2 critical issues')
    .option('--strict', 'Count warnings as critical')
    .option('--json', 'Print the result as JSON')
    .action(async (target: string, options: MemoryLintOptions) => {
      process.exitCode = await memoryLintCommand(target, options);
    });

  memoryCmd
    .command('import <target>')
    .description('Import a bundle (a directory or a JSON file) into this project')
    .option('--dry-run', 'Only report what would be written')
    .option('--prune', 'Remove elements an earlier import of this bundle wrote and the bundle no longer has')
    .option('--project <dir>', 'Project directory (default: the current one)')
    .action(async (target: string, options: MemoryImportOptions) => {
      process.exitCode = await memoryImportCommand(target, options);
    });
}
