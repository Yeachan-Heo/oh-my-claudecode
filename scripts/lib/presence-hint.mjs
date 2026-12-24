/**
 * Presence hint for the hooks: the line `user_presence=<state>`, or '' when the
 * switch is off. The presence module is read from dist/ (built with the
 * plugin); when dist/ is missing the hint is simply not added.
 */

import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const PRESENCE_MODULE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'lib', 'presence.js');

const NO_HINT = { line: '', commit() {} };

/**
 * @param {string} stateDir  directory of the state root (`<omcRoot>/state`)
 * @param {string} sessionId
 * @param {boolean} [force]  emit the line even when the state did not change
 * @returns {Promise<{line: string, commit: () => void}>} `commit` records the reading; call it only
 *   after the output that carries `line` is written, so a line that was dropped is due again.
 */
export async function presenceHintCheck(stateDir, sessionId, force = false) {
  // Checked here too so that hooks with the switch off never load dist/.
  if (process.env.OMC_PRESENCE_HINT !== '1') return NO_HINT;
  try {
    const presence = await import(pathToFileURL(PRESENCE_MODULE).href);
    return await presence.presenceHintCheck({ stateDir, sessionId, force });
  } catch {
    return NO_HINT;
  }
}

/**
 * @param {string} stateDir
 * @param {string} sessionId
 * @param {boolean} [force]
 * @returns {Promise<string>} the line, recorded at once
 */
export async function presenceHintLine(stateDir, sessionId, force = false) {
  const { line, commit } = await presenceHintCheck(stateDir, sessionId, force);
  commit();
  return line;
}
