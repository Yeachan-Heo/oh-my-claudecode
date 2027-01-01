// Thin delegator → scripts/lib/state-root.mjs. DO NOT reimplement here.

/**
 * State Root Resolver (CJS)
 *
 * Single authoritative entry point for resolving the .omc root directory in
 * CJS hook scripts, respecting the OMC_STATE_DIR environment variable.
 *
 * The implementation lives in state-root.mjs beside this file, which every
 * install that ships this file also ships (plugin checkout, npm package).
 * Both exports are async, as they were before, so callers already await them.
 */

'use strict';

const { join } = require('path');
const { pathToFileURL } = require('url');

function loadStateRoot() {
  return import(pathToFileURL(join(__dirname, 'state-root.mjs')).href);
}

/**
 * Resolve the .omc root directory, respecting OMC_STATE_DIR.
 *
 * @param {string} directory - Worktree root directory
 * @returns {Promise<string>} Absolute path to the .omc root
 */
async function resolveOmcStateRoot(directory) {
  return (await loadStateRoot()).resolveOmcStateRoot(directory);
}

/**
 * Resolve session-scoped state paths for a given directory, state name, and session ID.
 *
 * @param {string} directory - Worktree root directory
 * @param {string} stateName - State name (e.g., "ralph", "ultrawork")
 * @param {string} [sessionId] - Optional session identifier
 * @param {{fileName?: string}} [options] - Optional exact JSON filename.
 * @returns {Promise<{readPath: string, writePath: string, sessionScopedPath: string|null, legacyPath: string}>} Unbranded paths
 */
async function resolveSessionStatePathsForHook(directory, stateName, sessionId, options = {}) {
  return (await loadStateRoot()).resolveSessionStatePathsForHook(directory, stateName, sessionId, options);
}

module.exports = { resolveOmcStateRoot, resolveSessionStatePathsForHook };
