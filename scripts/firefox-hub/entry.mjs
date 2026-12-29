/* global process */
// Entry of the Firefox hub bundle, `node bridge/firefox-hub.cjs --profile <name>`. The hub serves one profile and exits on its own.
import { browserDataDir } from '../lib/browser-profiles.mjs';
import { hubPaths } from '../lib/firefox-hub-protocol.mjs';
import { hardenWindowsExeSearch } from '../lib/windows-search.mjs';
import { startHub } from './hub.mjs';

function fail(message) {
  console.error(message);
  process.exit(1);
}

hardenWindowsExeSearch();
// The launcher that started the hub may exit or lose its terminal; the hub keeps serving until its own idle exit.
process.on('SIGHUP', () => {});

const flag = process.argv.indexOf('--profile');
const profile = flag >= 0 ? process.argv[flag + 1] : undefined;
if (!profile) fail('omc-browser: the Firefox hub needs --profile <name>');

const idleText = process.env.OMC_FIREFOX_HUB_IDLE_MS;
const idleMs = idleText === undefined ? undefined : Number(idleText);
if (idleMs !== undefined && !(idleMs > 0)) fail('omc-browser: OMC_FIREFOX_HUB_IDLE_MS must be a positive number of milliseconds');

startHub({
  dataDir: browserDataDir(profile),
  statePath: hubPaths(profile).state,
  idleMs,
  onExit: (code) => process.exit(code),
}).catch((error) => fail(error.message));
