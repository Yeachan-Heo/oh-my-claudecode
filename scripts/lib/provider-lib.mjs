import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// Statically imported so a standalone esbuild bundle (bridge/*.cjs run outside the package layout) still carries the
// provider modules it calls through providerLib.
import batchContext from '../provider/lib/batch-context.cjs';
import batchEngine from '../provider/lib/batch-engine.cjs';
import claudeChild from '../provider/lib/claude-child.cjs';
import instructions from '../provider/lib/instructions.cjs';
import pathform from '../provider/lib/pathform.cjs';
import redact from '../provider/lib/redact.cjs';
import settings from '../provider/lib/settings.cjs';

const BUNDLED_PROVIDER_LIBS = {
  'batch-context.cjs': batchContext,
  'batch-engine.cjs': batchEngine,
  'claude-child.cjs': claudeChild,
  'instructions.cjs': instructions,
  'pathform.cjs': pathform,
  'redact.cjs': redact,
  'settings.cjs': settings,
};

// The package root is the first directory at or above startDir that holds scripts/provider/lib/redact.cjs. A relative require
// from a module's own file is wrong in an esbuild bundle: its import.meta.url names bridge/*.cjs, one level below the package root,
// and scripts/provider/lib sits beside scripts/lib, not beside bridge/.
export function packageRootOf(startDir) {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, 'scripts', 'provider', 'lib', 'redact.cjs'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`scripts/provider/lib not found at or above ${startDir}`);
    dir = parent;
  }
}

let providerRequire;

/** Loads a CommonJS module of scripts/provider/lib by file name, for example 'redact.cjs'. */
export function providerLib(name) {
  try {
    providerRequire ??= createRequire(join(packageRootOf(dirname(fileURLToPath(import.meta.url))), 'package.json'));
    return providerRequire(`./scripts/provider/lib/${name}`);
  } catch (error) {
    if (Object.prototype.hasOwnProperty.call(BUNDLED_PROVIDER_LIBS, name)) {
      return BUNDLED_PROVIDER_LIBS[name];
    }
    throw error;
  }
}

