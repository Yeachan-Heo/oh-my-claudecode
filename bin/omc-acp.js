#!/usr/bin/env node
// Editors start the ACP agent under this name. It runs `omc acp agent` with the same arguments.
process.argv.splice(2, 0, 'acp', 'agent');
import('../bridge/cli.cjs');
