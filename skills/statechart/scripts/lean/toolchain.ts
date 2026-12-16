/*
SPDX-License-Identifier: MIT
Copyright (c) 2026 Lauren Tan
Adapted for native OMC from pstack at c6a1d764ee9eb0308ee099e17c04e566c76128b9.
Source: skills/statechart/scripts/lean/toolchain.ts
The MIT license is reproduced in ir.ts.
*/
import fs from "node:fs";
import path from "node:path";
import { SUPPORTED_LEAN } from "./ir.ts";

export function parseLeanToolchain(raw: string): string {
  const entries = raw.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (entries.length !== 1) throw new Error("lean-toolchain must contain one version pin.");
  const match = entries[0].match(/^(?:leanprover\/lean4:)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/);
  if (!match) throw new Error(`Cannot read Lean version from lean-toolchain entry ${entries[0]}.`);
  return `v${match[1]}`;
}

export function assertSupportedLean(version: string): string {
  if (version !== SUPPORTED_LEAN)
    throw new Error(`Unsupported Lean toolchain ${version}. statechart supports only ${SUPPORTED_LEAN}.`);
  return version;
}

export const lakeSetupArgs = (file: string): string[] =>
  ["--offline", "--no-build", "--no-cache", "setup-file", file];

export type LeanToolchain = {
  sysroot: string;
  lean: string;
  lake: string;
  env: NodeJS.ProcessEnv;
};

// Only an operator-approved installation is executable. PATH can contain
// installing shims, so discovery never runs PATH commands.
export function approvedToolchain(env: NodeJS.ProcessEnv = process.env): LeanToolchain {
  if (!env.LEAN_SYSROOT || !path.isAbsolute(env.LEAN_SYSROOT))
    throw new Error(`Cannot find approved Lean ${SUPPORTED_LEAN}. Set LEAN_SYSROOT to an absolute, existing sysroot containing bin/lean and bin/lake. Automatic installation is disabled.`);
  let sysroot: string;
  try {
    sysroot = fs.realpathSync(env.LEAN_SYSROOT);
  } catch {
    throw new Error(`LEAN_SYSROOT=${env.LEAN_SYSROOT} does not exist.`);
  }
  const bin = path.join(sysroot, "bin");
  const executable = (name: string) => {
    const file = path.join(bin, process.platform === "win32" ? `${name}.exe` : name);
    let real: string;
    try {
      real = fs.realpathSync(file);
      if (!fs.statSync(real).isFile()) throw new Error("not a file");
    } catch {
      throw new Error(`LEAN_SYSROOT=${sysroot} is missing bin/${name}.`);
    }
    const relative = path.relative(sysroot, real);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      throw new Error(`${name} resolves outside the approved LEAN_SYSROOT.`);
    return real;
  };
  const clean = { ...env };
  for (const key of Object.keys(clean))
    if (/^(?:LEAN_PATH|LEAN_SRC_PATH|LEAN_SYSROOT|ELAN_TOOLCHAIN|NODE_OPTIONS)$/i.test(key)) delete clean[key];
  clean.LEAN_SYSROOT = sysroot;
  return { sysroot, lean: executable("lean"), lake: executable("lake"), env: clean };
}
