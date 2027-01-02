import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { PROVIDER_AUTH_ENV } from '../../notifications/headless-runner.js';
import { REGISTRY, loadableVariables } from '../feature-panel/registry.js';
import type { ServiceName } from './units.js';

/** What a service's unit or task carries, and what install left out. Values are read from the shell and never from settings.json. */
export interface RecordedEnv {
  /** Every variable the service gets, by name, in a stable order. */
  values: Record<string, string>;
  /** The OMC_* names in `values` that were copied from the shell. */
  fromShell: string[];
  /** Names set in the shell that were not copied. Their values are never written; install lists only the names. */
  notSaved: string[];
  /** Names set in both the shell and settings.json with different values. settings.json wins. */
  overridden: string[];
}

/** Paths and numbers the services copy from the shell. A value with a credential in its URL is not copied. */
export const TEXT_ENV: readonly string[] = [
  'OMC_HOME',
  'OMC_STATE_DIR',
  'OMC_NOTIFY_PROFILE',
  'OMC_TEAM_MULTIPLEXER',
  'OMC_PANEL_QUOTA_WAIT_CODES',
  'OMC_PANEL_QUOTA_END_CODES',
  'OMC_PANEL_QUOTA_WAIT_MAX',
  'OMC_PANEL_QUOTA_WAIT_MARGIN_S',
  'OMC_PANEL_QUOTA_STATE',
  'OMC_PANEL_QUOTA_JOURNAL',
  'OMC_PANEL_QUOTA_KEY_FILE',
  'OMC_PANEL_QUOTA_READ_URL',
  'OMC_PANEL_QUOTA_PASS_LIMIT_S',
  'OMC_PANEL_QUOTA_WEEK_UNIT',
  'OMC_PANEL_SESSION_PREFIX',
  'OMC_PANEL_WRAPPER_OWNS_RE',
];

/** Certificate-authority variables. recover never reads them from settings.json, so its unit always carries the shell value. */
const CA_ENV: readonly string[] = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

/** System variables the services copy from the shell. Most of them settings.json may also set, and then it wins. */
export const SYSTEM_ENV: readonly string[] = [
  ...CA_ENV,
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_DATA_HOME',
  'HERDR_BIN_PATH',
  'TMUX_TMPDIR',
  'PATH',
  'GH_HOST',
  'GH_CONFIG_DIR',
];

/** Proxy variables, lower-case forms included. A value with `@` carries a password and is not copied. */
const PROXY_ENV: readonly string[] = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
];

/** Written by install itself; a shell value of these names is never copied. */
const MARKER_ENV: readonly string[] = ['OMC_SERVICE', 'OMC_SERVICE_NAME', 'OMC_SERVICE_LAUNCHER'];

/** Switches install never writes: the service reads them from settings.json, so a shell value stays out of the unit. */
const NEVER_COPIED: readonly string[] = ['OMC_RECOVER', 'OMC_EVENT_WATCH'];

/** The GitHub host and config dir. event-watch reads them from settings.json; the other services do not look there. */
const GITHUB_ENV: readonly string[] = ['GH_HOST', 'GH_CONFIG_DIR'];

/** Login variables a service reads from settings.json only. install names them when the shell has them, and never copies them. */
const LOGIN_ENV: Partial<Record<ServiceName, readonly string[]>> = {
  'reply-listener': PROVIDER_AUTH_ENV,
  'event-watch': ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN'],
};

const LINE_BREAK = /[\r\n]/;
const URL_CREDENTIAL = /:\/\/.*[@?]/;

/** Accepts a switch value the registry knows, using the same test as the loader (loadableVariables). Every feature counts here. */
const ACCEPTS = loadableVariables(
  REGISTRY.features.map((feature) => ({ ...feature, surface: 'both' as const })),
  REGISTRY.settings,
);

/** Names the omc commands read as text from settings.json. Their values are never copied from the shell. */
const TEXT_NAMES = new Set<string>([
  ...REGISTRY.settings.flatMap((setting) => (setting.kind === 'value' && setting.readByOmc === true ? [setting.name] : [])),
  ...REGISTRY.features.flatMap((feature) =>
    feature.switch.kind === 'manual' && feature.switch.readByOmc === true && feature.switch.env !== undefined ? [feature.switch.env] : [],
  ),
]);

const INTERNAL = new Set(REGISTRY.internal.map((entry) => entry.name));

function switchAccepts(name: string, value: string): boolean {
  return !TEXT_NAMES.has(name) && ACCEPTS.get(name)?.(value) === true;
}

/**
 * Whether settings.json decides `key` for `service`: a value it sets is then not recorded from the shell. recover takes no proxy
 * or CA value from settings.json (scripts/service-launch.mjs, takes), so for recover those keep the shell value in the unit.
 */
function settingsDecides(service: ServiceName, key: string): boolean {
  if (key === 'PATH' || (GITHUB_ENV.includes(key) && service !== 'event-watch')) return false;
  return service !== 'recover' || (!PROXY_ENV.includes(key) && !CA_ENV.includes(key));
}

/** The name under which settings.json sets `key`, if it does. A proxy counts in any letter case, as the proxy libraries read it. */
function settingsNameOf(key: string, settings: Record<string, unknown>): string | undefined {
  if (Object.prototype.hasOwnProperty.call(settings, key)) return key;
  if (!PROXY_ENV.includes(key)) return undefined;
  return Object.keys(settings).find((name) => name.toUpperCase() === key.toUpperCase());
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * What install records for one service from the shell, given the env block of settings.json. A name that settings.json sets
 * is not recorded when the service takes that name from settings.json; the shell value then only shows up in `overridden`.
 * Pure: reads only its arguments.
 */
export function recordedEnv(
  name: ServiceName,
  launcher: string,
  shell: NodeJS.ProcessEnv,
  settings: Record<string, unknown>,
): RecordedEnv {
  const values: Record<string, string> = { OMC_SERVICE: '1', OMC_SERVICE_NAME: name, OMC_SERVICE_LAUNCHER: launcher };
  const fromShell: string[] = [];
  const notSaved: string[] = [];
  const overridden: string[] = [];
  const login = LOGIN_ENV[name] ?? [];

  const configDir = shell.CLAUDE_CONFIG_DIR?.trim() || shell.OMC_CLAUDE_CONFIG_DIR?.trim();
  if (configDir) values.CLAUDE_CONFIG_DIR = resolve(expandHome(configDir));

  const keep = (key: string, value: string, unsafe: boolean): void => {
    if (unsafe || LINE_BREAK.test(value)) {
      notSaved.push(key);
      return;
    }
    values[key] = value;
    if (key.startsWith('OMC_')) fromShell.push(key);
  };

  const candidates = new Set([
    ...Object.keys(shell).filter((key) => key.startsWith('OMC_')),
    ...TEXT_ENV,
    ...SYSTEM_ENV,
    ...PROXY_ENV,
    ...login,
  ]);
  for (const key of candidates) {
    const value = shell[key];
    if (value === undefined || value.trim() === '' || MARKER_ENV.includes(key)) continue;
    const decided = settingsNameOf(key, settings);
    if (settingsDecides(name, key) && decided !== undefined) {
      if (settings[decided] !== value) overridden.push(key);
      continue;
    }
    if (login.includes(key) || NEVER_COPIED.includes(key)) {
      notSaved.push(key);
    } else if (PROXY_ENV.includes(key)) {
      keep(key, value, value.includes('@'));
    } else if (SYSTEM_ENV.includes(key) || TEXT_ENV.includes(key)) {
      keep(key, value, URL_CREDENTIAL.test(value));
    } else if (switchAccepts(key, value)) {
      keep(key, value, false);
    } else if (key.startsWith('OMC_') && !INTERNAL.has(key)) {
      notSaved.push(key);
    }
  }

  return { values, fromShell, notSaved, overridden };
}
