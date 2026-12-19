/**
 * Loads an npm package for the controlled browser launcher. Plugin installs ship scripts/ without node_modules,
 * and the bridge/ bundles cover only the src/ entry points, so a missing package must fail here with its name
 * instead of a bare resolver error.
 */

/** The package a module specifier belongs to: `ws` -> `ws`, `@scope/name/client/index.js` -> `@scope/name`. */
function packageName(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** The names in `names` that cannot be imported. `enable` uses it to warn before a `run` needs them. */
export async function missingPackages(names) {
  const missing = [];
  for (const name of names) {
    try {
      await import(name);
    } catch {
      missing.push(name);
    }
  }
  return missing;
}

export async function loadBrowserPackage(spec) {
  try {
    return await import(spec);
  } catch (error) {
    const name = packageName(spec);
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes(`'${name}'`)) {
      throw new Error(`omc-browser: missing npm package "${name}"; scripts/ ships without node_modules in plugin installs`, { cause: error });
    }
    throw error;
  }
}
