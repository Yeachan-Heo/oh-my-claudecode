#!/usr/bin/env node
'use strict';
// Operator commands of the managed local model service of a provider profile (localService). The profile is selected as for
// the launchers (OMC_PROVIDER_PROFILE, OMC_PROVIDER_PROFILES_FILE, defaultProfile). The launchers start the supervisor (`run`)
// on demand; the other commands show or end the service.
// Usage: provider-local-service.cjs status | stop | logs
// Exit codes: 0 done, 2 bad configuration or usage.
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');
const { ProfileError, loadProfile } = require('./lib/profile.cjs');
const service = require('./lib/local-service.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');

hardenWindowsExeSearch();
// The switches of the user's settings.json go into the environment before the first read of process.env.
loadUserSwitches(process.env);

const fail = (code, text) => { console.error(`provider-local-service: ${text}`); process.exit(code); };
const command = process.argv[2];
if (!['run', 'status', 'stop', 'logs'].includes(command)) fail(2, 'usage: provider-local-service.cjs status|stop|logs (run is started by the launchers)');
let profile;
try {
  profile = loadProfile(process.env).profile;
} catch (e) {
  if (e instanceof ProfileError) fail(e.exit, e.message);
  throw e;
}
if (!profile.localService) fail(2, 'the profile has no localService section');
if (command === 'run') service.supervise(profile, process.env);
else if (command === 'logs') process.stdout.write(service.logText(profile, process.env));
else if (command === 'stop') console.log(JSON.stringify(service.stop(profile, process.env)));
else service.status(profile, process.env).then((result) => console.log(JSON.stringify(result)));
