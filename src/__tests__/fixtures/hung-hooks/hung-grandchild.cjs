'use strict';

const { renameSync, writeFileSync } = require('node:fs');

const pidfile = process.env.OMC_TEST_PIDFILE || process.argv[2];
if (!pidfile) throw new Error('OMC_TEST_PIDFILE or argv[2] is required');
const tempPath = `${pidfile}.tmp-${process.pid}`;
writeFileSync(tempPath, String(process.pid));
renameSync(tempPath, pidfile);
setInterval(() => {}, 1e9);
