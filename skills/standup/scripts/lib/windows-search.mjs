/**
 * Windows executable search hardening (ESM hook/script runtime).
 * Standalone skill copy of scripts/lib/windows-search.mjs; keep in sync.
 */

const VARIABLE = 'NoDefaultCurrentDirectoryInExePath';

function isVariable(key) {
  return key.toUpperCase() === VARIABLE.toUpperCase();
}

export function hardenWindowsExeSearch() {
  if (process.platform !== 'win32') return;
  for (const key of Object.keys(process.env)) {
    if (isVariable(key)) delete process.env[key];
  }
  process.env[VARIABLE] = '1';
}

export function childEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (process.platform !== 'win32' || !isVariable(key)) out[key] = value;
  }
  if (process.platform === 'win32') out[VARIABLE] = '1';
  return out;
}
