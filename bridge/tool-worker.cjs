"use strict";

// src/tools/worker/entry.ts
var import_worker_threads = require("worker_threads");

// src/utils/windows-search.ts
var VARIABLE = "NoDefaultCurrentDirectoryInExePath";
function isVariable(key) {
  return key.toUpperCase() === VARIABLE.toUpperCase();
}
function hardenWindowsExeSearch() {
  if (process.platform !== "win32") return;
  for (const key of Object.keys(process.env)) {
    if (isVariable(key)) delete process.env[key];
  }
  process.env[VARIABLE] = "1";
}

// src/tools/worker/entry.ts
hardenWindowsExeSearch();
var TASKS = {
  echo: (payload2) => payload2,
  // Spins for payload.ms milliseconds: lets the time limit of runInWorker be checked.
  busy: (payload2) => {
    const end = Date.now() + Number(payload2.ms);
    while (Date.now() < end) {
    }
    return null;
  }
};
var { task, payload } = import_worker_threads.workerData;
try {
  if (!Object.prototype.hasOwnProperty.call(TASKS, task)) {
    throw new Error(`Unknown tool task: ${task}`);
  }
  import_worker_threads.parentPort?.postMessage({ ok: true, value: TASKS[task](payload) });
} catch (error) {
  import_worker_threads.parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
