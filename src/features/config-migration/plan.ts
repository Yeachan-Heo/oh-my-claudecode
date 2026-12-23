import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import { getCodexConfigPath, type UnifiedMcpRegistryEntry } from '../../installer/mcp-registry.js';
import { planFileItems } from './plan-files.js';
import { planInstructionItems } from './plan-instructions.js';
import { planMcpItems } from './plan-mcp.js';
import type { MigrationItem, MigrationPlan, MigrationPlanOptions } from './types.js';

export type {
  MigrationAction,
  MigrationFileWrite,
  MigrationItem,
  MigrationKind,
  MigrationPlan,
  MigrationPlanOptions,
  MigrationScope,
  MigrationSource,
} from './types.js';

const MASKED_VALUE = '***';

function maskValues(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(values).map(key => [key, MASKED_VALUE]));
}

// An option or key whose name says it carries a secret: its value is masked in a preview. A long word counts inside a name
// (`PGPASSWORD`, `NGROK_AUTHTOKEN`, `--authorization`); a short one must stand alone (`--key`, `--pat`, `--pass`), so
// `--path` and `--keyboard` are not secrets.
const SECRET_OPTION = /(token|secret|passwd|password|passphrase|api[-_]?key|access[-_]?key|auth|credential|bearer)|(^|[-_.])(key|pat|pass|pwd)s?($|[-_.])/i;

// A header passed to a server (mcp-remote style) usually carries a credential: its value is masked.
const HEADER_FLAG = /^(--header|-H)$/i;

// A url in any scheme (https, postgresql, redis, mongodb+srv, ...). Its userinfo is where a password is put.
const URL_ARG = /^[a-z][a-z0-9+.-]*:\/\//i;

/** The value of one flag or key=value argument, masked when the flag or the key names a secret. */
function maskValue(flag: string, value: string): string {
  if (URL_ARG.test(value)) return maskUrl(value);
  if (HEADER_FLAG.test(flag) || SECRET_OPTION.test(flag)) return MASKED_VALUE;
  const pair = /^([^=]+)=([\s\S]*)$/.exec(value);
  if (pair && SECRET_OPTION.test(pair[1])) return `${pair[1]}=${MASKED_VALUE}`;
  // A url under any key (`DATABASE_URL=postgresql://user:pass@host`) loses its userinfo, as a bare url does.
  if (pair && URL_ARG.test(pair[2])) return `${pair[1]}=${maskUrl(pair[2])}`;
  return value;
}

// The value of a secret option, both as `--flag value` and as `--flag=value`, is masked. A `KEY=value` argument is masked
// when its key names a secret, and a url argument loses its userinfo and query. Other arguments are kept.
// The password in the userinfo of a url anywhere in an argument (`jdbc:mysql://user:pw@h`, `exec srv postgres://user:pw@h`) is masked.
const EMBEDDED_PASSWORD = /(:\/\/[^\s/@:]*):[^\s/@]+@/g;

function maskEmbeddedPasswords(arg: string): string {
  return arg.replace(EMBEDDED_PASSWORD, `$1:${MASKED_VALUE}@`);
}

function maskArgs(args: string[]): string[] {
  const masked: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = maskEmbeddedPasswords(args[index]);
    const flagValue = /^(--?[^=]+)=([\s\S]*)$/.exec(arg);
    if (flagValue) {
      masked.push(`${flagValue[1]}=${maskValue(flagValue[1], flagValue[2])}`);
      continue;
    }
    if (URL_ARG.test(arg)) {
      masked.push(maskUrl(arg));
      continue;
    }
    const pair = /^([^=]+)=([\s\S]*)$/.exec(arg);
    if (pair && SECRET_OPTION.test(pair[1])) {
      masked.push(`${pair[1]}=${MASKED_VALUE}`);
      continue;
    }
    if (pair && URL_ARG.test(pair[2])) {
      masked.push(`${pair[1]}=${maskUrl(pair[2])}`);
      continue;
    }
    masked.push(arg);
    const takesSecret = HEADER_FLAG.test(arg) || (arg.startsWith('-') && SECRET_OPTION.test(arg));
    if (takesSecret && index + 1 < args.length) {
      masked.push(MASKED_VALUE);
      index++;
    }
  }
  return masked;
}

// Userinfo and the query string of a url are dropped: they are where a token is usually put. A url that does not parse is masked whole.
function maskUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return MASKED_VALUE;
  }
}

/** Env and header values, secret-looking arguments and url credentials never leave the process in a preview; keys stay visible. */
export function maskEntry(entry: UnifiedMcpRegistryEntry): UnifiedMcpRegistryEntry {
  return {
    ...entry,
    ...(entry.env ? { env: maskValues(entry.env) } : {}),
    ...(entry.headers ? { headers: maskValues(entry.headers) } : {}),
    ...(entry.args ? { args: maskArgs(entry.args) } : {}),
    ...(entry.url ? { url: maskUrl(entry.url) } : {}),
  };
}

/**
 * Whether the entry holds a value that is written to its file unmasked: an env or header value, or an argument or url that
 * masking changes. A bare url counts too, because masking re-serializes it.
 */
const carriesValues = (entry: UnifiedMcpRegistryEntry): boolean => {
  if (Object.keys(entry.env ?? {}).length + Object.keys(entry.headers ?? {}).length > 0) return true;
  const masked = maskEntry(entry);
  return JSON.stringify(masked.args) !== JSON.stringify(entry.args) || masked.url !== entry.url;
};

/**
 * Codex hook sections are listed, never imported: their format is not confirmed
 * on the Codex side, so applying the plan leaves them alone.
 */
function planHookItems(options: MigrationPlanOptions): MigrationItem[] {
  if (options.from !== 'codex') return [];
  const path = getCodexConfigPath();
  if (!existsSync(path)) return [];
  const hasHooks = readFileSync(path, 'utf-8').split(/\r?\n/).some(line => /^\s*\[\[?\s*hooks\s*[.\]]/.test(line));
  if (!hasHooks) return [];
  return [{
    kind: 'hook',
    action: 'unsupported',
    origin: 'codex',
    scope: options.scope,
    source: path,
    reason: 'Codex hooks are not imported; their format is not confirmed',
  }];
}

export function buildMigrationPlan(options: MigrationPlanOptions): MigrationPlan {
  const items = [
    ...planMcpItems(options),
    ...planFileItems(options),
    ...planInstructionItems(options),
    ...planHookItems(options),
  ];

  const sideEffects: string[] = [];
  if (options.scope === 'project') {
    // Project servers are written to .mcp.json, which is usually committed: their values go there as they are, masking aside.
    // An add is written by every apply; a conflict that carries an entry is written only with --overwrite.
    const withValues = items.filter(item => item.kind === 'mcp' && item.entry !== undefined && carriesValues(item.entry));
    const plaintextAdds = withValues.filter(item => item.action === 'add').map(item => item.name);
    const plaintextOverwrites = withValues.filter(item => item.action === 'conflict').map(item => item.name);
    const mcpFile = join(options.projectRoot, '.mcp.json');
    if (plaintextAdds.length > 0) {
      sideEffects.push(`plaintext env, header, argument or url values of ${plaintextAdds.join(', ')} will be written to ${mcpFile} (usually committed)`);
    }
    if (plaintextOverwrites.length > 0) {
      sideEffects.push(`with --overwrite, plaintext env, header, argument or url values of ${plaintextOverwrites.join(', ')} will also be written to ${mcpFile} (usually committed)`);
    }
  }
  if (options.scope === 'user') {
    // Applying to the user registry runs the sync, which rewrites the OMC-managed
    // block in config.toml from the registry, so imported Cursor servers land there too.
    const cursorAdds = items
      .filter(item => item.kind === 'mcp' && item.origin === 'cursor' && item.action === 'add')
      .map(item => item.name);
    if (cursorAdds.length > 0) {
      sideEffects.push(`Codex config.toml managed block will also list: ${cursorAdds.join(', ')}`);
    }
  }

  return {
    from: options.from,
    scope: options.scope,
    projectRoot: options.projectRoot,
    items,
    sideEffects,
  };
}

/** The plan as printed or serialized: no file contents, masked MCP values. */
export function publicMigrationPlan(plan: MigrationPlan): Omit<MigrationPlan, 'items'> & {
  items: Array<Omit<MigrationItem, 'writes'>>;
} {
  return {
    from: plan.from,
    scope: plan.scope,
    projectRoot: plan.projectRoot,
    sideEffects: plan.sideEffects,
    items: plan.items.map(({ writes: _writes, ...item }) => (
      item.entry ? { ...item, entry: maskEntry(item.entry) } : item
    )),
  };
}
