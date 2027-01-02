/**
 * The background session of a phone call: its settings file (writeSettings input), its instruction (CLAUDE.md of the
 * session directory) and the hooks that refuse what must not happen. The instruction is the general version of the
 * owner's working instruction; the owner's name, form of address, directories, journal and language come from the
 * phone settings, and the way to call the bridge comes from the bridge access.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateHook, GATE_HOOK_TIMEOUT_SECONDS } from '../coordinator/gates.js';
import { livekitDir } from './livekit.js';
import { phoneSessionKey } from './permissions.js';
import { phonePaths } from './paths.js';
import { SECRET_NAMES } from './secrets.js';
import type { DriverContext } from './session-driver.js';

/** How the session reaches the bridge: its permission rules, environment, how to call the commands, and files it needs. */
export interface BridgeAccess {
  /** Permission rules that let the session call the bridge without a question. */
  allow: string[];
  /** Tools the session is refused outright, such as Edit and Write for a session that may not change files. Optional. */
  deny?: string[];
  /** Environment variables the bridge access needs in the session. */
  env: Record<string, string>;
  /** How the session calls `wait`, `say`, `answer` and `later`; placed in the instruction. */
  howTo: string;
  /** Files the bridge access needs, keyed by path relative to the session directory (such as .mcp.json). */
  files: Record<string, string>;
}

/** Permission mode of the session, passed to its start. */
export const SESSION_PERMISSION_MODE = 'auto';

/** Keys of the session environment that stay empty: every key of the phone's secrets file, and the fish key name the setup reads. */
export const WITHHELD_ENV_KEYS = ['OMC_FISH_API_KEY', ...SECRET_NAMES] as const;

const LANGUAGE_NAMES: Record<string, string> = { pl: 'Polish', en: 'English' };

/** How the session ends a call, by language: the farewell it speaks when the user says goodbye. */
const FAREWELLS: Record<string, string> = { pl: 'Na razie, cześć.', en: 'Bye, talk to you soon.' };

export interface PhoneHook {
  type: 'command';
  command: string;
  args: string[];
  timeout: number;
}

/** The argument of writeSettings (scripts/lib/bg-session.mjs) for the session. */
export interface SessionSettings {
  name: string;
  extraEnv: Record<string, string>;
  model: string;
  hooks: Record<string, Array<{ matcher: string; hooks: PhoneHook[] }>>;
  /** Always false: a user setting of true would switch the gate off, and this file is above the user settings. */
  disableAllHooks: false;
  permissions: { allow: string[]; deny: string[]; additionalDirectories: string[]; denyInsteadOfPrompting: true };
  autoMode: { environment: string[] };
}

/** Absolute path of a file of this package: searched upward from this module, as src/coordinator/gates.ts does. */
function packageFile(...parts: string[]): string {
  let dir = resolve(dirname(fileURLToPath(import.meta.url)));
  for (let depth = 0; depth < 5; depth++) {
    const candidate = join(dir, ...parts);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`${parts.join('/')} was not found next to the phone session`);
}

function phoneHook(gate: string, args: string[]): PhoneHook {
  return { type: 'command', command: process.execPath, args: [gate, ...args], timeout: 30 };
}

/** The settings of the session: environment, model, hooks, permissions and the classifier environment. */
export function buildSessionSettings(ctx: DriverContext, access: BridgeAccess): SessionSettings {
  const gate = packageFile('scripts', 'phone-gate.mjs');
  const { config } = ctx;
  // Absolute: the gate and the `//` deny rule compare the file by its full path, whatever the state folder is.
  const secretsFile = resolve(phonePaths().secretsFile);
  // The own LiveKit key pair, in the LiveKit folder of the phone folder: the session may not read it either.
  const keysFile = resolve(livekitDir(), 'keys.json');
  return {
    name: ctx.sessionName,
    extraEnv: {
      BASH_DEFAULT_TIMEOUT_MS: '300000',
      BASH_MAX_OUTPUT_LENGTH: '60000',
      DISABLE_OMC: '1',
      OMC_PHONE_BRIDGE_DIR: ctx.bridgeDir,
      ...access.env,
      // The gate refuses a command that names this file, or the LiveKit key file beside it; set after the bridge access, which cannot move it.
      OMC_PHONE_SECRETS_FILE: secretsFile,
      // The coordinator key of this session's purpose: its permission requests are recorded under it, and its desk reads them.
      OMC_COORDINATOR_SESSION_KEY: phoneSessionKey(ctx.purpose),
      // Last, so no bridge access can hand a secret to the session.
      ...Object.fromEntries(WITHHELD_ENV_KEYS.map((key) => [key, ''])),
    },
    model: config.session.model,
    hooks: {
      PreToolUse: [{ matcher: '*', hooks: [phoneHook(gate, ['irreversible'])] }],
      PostToolUse: [{ matcher: '*', hooks: [phoneHook(gate, ['incoming'])] }],
      PermissionRequest: [{ matcher: '*', hooks: [gateHook('permission', GATE_HOOK_TIMEOUT_SECONDS)] }],
    },
    disableAllHooks: false,
    permissions: {
      allow: access.allow,
      // A `//` rule names an absolute path; the key files' paths start with `/`.
      deny: [...(access.deny ?? []), `Read(/${secretsFile})`, `Read(/${keysFile})`],
      additionalDirectories: config.directories,
      denyInsteadOfPrompting: true,
    },
    autoMode: { environment: ['$defaults', ...config.directories.map((dir) => `Trusted repo: ${dir}`)] },
  };
}

function languageName(tag: string): string {
  const base = tag.split('-')[0];
  return LANGUAGE_NAMES[base] ?? tag;
}

/** The instruction of the session (CLAUDE.md of its directory), from scripts/phone/session/CLAUDE.md.tpl. */
export function renderInstructions(ctx: DriverContext, access: BridgeAccess): string {
  const { config } = ctx;
  const languageBase = config.language.split('-')[0];
  const values: Record<string, string> = {
    ownerName: config.ownerName || 'the user',
    addressForm: config.addressForm || 'informally',
    language: languageName(config.language),
    farewell: Object.hasOwn(FAREWELLS, languageBase) ? FAREWELLS[languageBase] : FAREWELLS.en,
    directories: config.directories.length > 0 ? config.directories.join(', ') : 'none set',
    journal: config.journal || 'none set',
    howTo: access.howTo,
  };
  const template = readFileSync(packageFile('scripts', 'phone', 'session', 'CLAUDE.md.tpl'), 'utf8');
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`the session instruction has no value for ${match}`);
    return values[key];
  });
}
