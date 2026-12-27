/**
 * `omc presence`: show the user presence this machine reads (active, away or unknown) and its source.
 */

import { readPresence } from "../../lib/presence.js";

export interface PresenceCommandOptions {
  json: boolean;
}

export async function presenceCommand(options: PresenceCommandOptions): Promise<number> {
  const reading = await readPresence();
  if (options.json) {
    console.log(JSON.stringify(reading));
    return 0;
  }
  const idle = reading.idleSeconds === undefined ? "" : ` (idle ${reading.idleSeconds}s)`;
  console.log(`state: ${reading.state}${idle}`);
  console.log(`source: ${reading.source}`);
  return 0;
}
