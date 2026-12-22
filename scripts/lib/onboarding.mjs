// Onboarding checklist for the first SessionStart (opt-in: OMC_ONBOARDING=1).
//
// The rules come from letta-code src/agent/prompts/onboarding.mdx (Apache-2.0) and ship in templates/onboarding.md. The agent
// marks the items in that file with Edit. When no item is open, the file is removed and onboarding.done is written, so the
// checklist is shown once.
import { Buffer } from 'node:buffer';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import process from 'node:process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync, ensureDirSync } from './atomic-write.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = join(MODULE_DIR, '..', '..', 'templates', 'onboarding.md');
const BLOCK_BYTE_LIMIT = 1200;
const HEADER = [
  '[OMC ONBOARDING]',
  'Read the file below for the rules. Mark each item with Edit when you finish it or the user declines it.',
  'The host may ask permission to change files in the config directory; say so if it does.',
];

/**
 * The checklist block for the SessionStart context, or null when there is nothing to show. `configDir` is the OMC config
 * directory (getOmcConfigDir()). Returns null without the switch, after onboarding.done exists, and once no item is open.
 */
export function loadOnboardingBlock(configDir, env = process.env) {
  if (env.OMC_ONBOARDING !== '1') return null;
  const donePath = join(configDir, 'onboarding.done');
  if (existsSync(donePath)) return null;

  const file = join(configDir, 'onboarding.md');
  ensureDirSync(configDir);
  if (!existsSync(file)) atomicWriteFileSync(file, readFileSync(TEMPLATE_PATH, 'utf8'));

  const openItems = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.startsWith('- [ ]'));
  if (openItems.length === 0) {
    atomicWriteFileSync(donePath, `${new Date().toISOString()}\n`);
    rmSync(file, { force: true });
    return null;
  }

  // Whole lines only: an item is never cut in the middle. Items that do not fit appear once the shown ones are marked.
  let block = '';
  for (const line of [...HEADER, `File: ${file}`, ...openItems]) {
    const next = block ? `${block}\n${line}` : line;
    if (Buffer.byteLength(next, 'utf8') > BLOCK_BYTE_LIMIT) break;
    block = next;
  }
  return block;
}
