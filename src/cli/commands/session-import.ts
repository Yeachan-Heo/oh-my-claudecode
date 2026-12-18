import { resolve } from 'path';
import { resolveOmcPath } from '../../lib/worktree-paths.js';
import { importSessionFile, SessionImportError, type SessionImportResult } from '../../features/session-import/service.js';
import type { ImportProviderOption } from '../../features/session-import/types.js';

export interface SessionImportCommandOptions {
  cwd: string;
  provider?: ImportProviderOption;
  conversationId?: string;
  json?: boolean;
}

const USAGE = 'Usage: omc session import <file> [--provider codex|claude|claude-ai] [--conversation <id>] [--json]';

const USAGE_CODES = new Set(['unsupported_format', 'format_mismatch', 'conversation_required', 'invalid_request']);

function printResult(result: SessionImportResult, json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  console.log(
    `Imported ${result.provider} session (${result.format}): ${result.messages} messages, ${result.redactions} redactions, ${result.quarantined} quarantined.`,
  );
  console.log(`Document: ${result.documentPath}`);
  console.log(`Provenance: ${result.provenancePath}`);
  if (result.quarantinePath) console.log(`Quarantine: ${result.quarantinePath}`);
}

/** `omc session import <file>`: returns the process exit code. */
export async function sessionImportCommand(
  file: string | undefined,
  options: SessionImportCommandOptions,
): Promise<number> {
  if (!file) {
    console.error(USAGE);
    return 2;
  }
  try {
    const result = importSessionFile(resolve(options.cwd, file), {
      importsDir: resolveOmcPath('imports', options.cwd),
      provider: options.provider,
      conversationId: options.conversationId,
    });
    printResult(result, options.json);
    return 0;
  } catch (error) {
    if (error instanceof SessionImportError) {
      console.error(error.message);
      return USAGE_CODES.has(error.code) ? 2 : 1;
    }
    throw error;
  }
}
