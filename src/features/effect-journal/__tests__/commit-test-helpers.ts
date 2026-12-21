import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import type { EffectCommitOptions } from '../commit.js';

const FAKE_PROVIDER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-provider.mjs');
export const RELEASE_INPUT = { effect_kind: 'release', effect_id: 'e1', args: { tag: 'v1' } };

export interface Case {
  root: string;
  stateDir: string;
  providerDir: string;
  providerCommand: string;
  options(overrides?: Partial<EffectCommitOptions>): EffectCommitOptions;
}

let cases: Case[] = [];

export function resetCases(): void {
  cases = [];
}

export function cleanupCases(): void {
  for (const c of cases) rmSync(c.root, { recursive: true, force: true });
  cases = [];
}

export function freshCase(): Case {
  const root = mkdtempSync(join(tmpdir(), 'effect-commit-'));
  const stateDir = join(root, 'state');
  const providerDir = join(root, 'provider');
  mkdirSync(providerDir, { recursive: true });
  const providerCommand = `"${process.execPath}" "${FAKE_PROVIDER}" "${providerDir}"`;
  const current: Case = {
    root,
    stateDir,
    providerDir,
    providerCommand,
    options: (overrides = {}) => ({
      stateDir,
      providerCommand,
      sessionId: 'session-1',
      rules: [],
      timeoutMs: 20_000,
      ...overrides,
    }),
  };
  cases.push(current);
  return current;
}

export function setMode(c: Case, mode: string): void {
  writeFileSync(join(c.providerDir, 'mode'), mode);
}

export function callCounts(c: Case): Record<'describe' | 'accept' | 'query', number> {
  const counts = { describe: 0, accept: 0, query: 0 };
  if (!existsSync(join(c.providerDir, 'calls.log'))) return counts;
  for (const op of readFileSync(join(c.providerDir, 'calls.log'), 'utf8').split('\n')) {
    if (op === 'describe' || op === 'accept' || op === 'query') counts[op] += 1;
  }
  return counts;
}

export function effectFileCount(c: Case, scope: string): number {
  const dir = join(c.stateDir, 'effects', scope);
  return existsSync(dir) ? readdirSync(dir).length : 0;
}
