#!/usr/bin/env node
/* global console */
/**
 * Owner probe for user presence: prints the state this shell reads on the machine it runs on.
 * Needs a built dist/ (npm run build). Nothing is sent and nothing is written.
 *
 *   node scripts/presence-probe.mjs
 *   OMC_PRESENCE_CMD='ssh laptop /usr/local/bin/idle-seconds' node scripts/presence-probe.mjs
 *
 * The command in OMC_PRESENCE_CMD is run without a shell and must print the idle time in seconds.
 * Inside tmux the probe reads tmux client activity; on macOS, X11 (xprintidle) and Windows it reads the local input idle time.
 * Output: one JSON line {state, idleSeconds?, source}.
 */

import { readPresence } from '../dist/lib/presence.js';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

console.log(JSON.stringify(await readPresence()));
