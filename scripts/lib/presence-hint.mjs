/**
 * Presence hint for the hooks: the line `user_presence=<state>`, or '' when the
 * switch is off. The presence module is read from dist/ (built with the
 * plugin); when dist/ is missing the hint is simply not added.
 */

import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const PRESENCE_MODULE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'lib', 'presence.js');

/**
 * @param {string} stateDir  directory of the state root (`<omcRoot>/state`)
 * @param {string} sessionId
 * @param {boolean} [force]  emit the line even when the state did not change
 * @returns {Promise<string>}
 */
export async function presenceHintLine(stateDir, sessionId, force = false) {
  // Checked here too so that hooks with the switch off never load dist/.
  if (process.env.OMC_PRESENCE_HINT !== '1') return '';
  try {
    const { presenceHint } = await import(pathToFileURL(PRESENCE_MODULE).href);
    return await presenceHint({ stateDir, sessionId, force });
  } catch {
    return '';
  }
}
