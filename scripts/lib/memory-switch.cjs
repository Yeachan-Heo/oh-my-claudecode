'use strict';
/* global module, process */
/**
 * Memory switches: the one place that reads the OMC_MEMORY family of environment variables. It is CommonJS with no
 * imports, so the hooks load it with require() without a build; the MCP server and the CLI use the same function.
 *
 * OMC_MEMORY=1 turns on the index, recall, recall search, wiki history and the off-record commands together. A single
 * variable that holds a value decides its own switch and wins over OMC_MEMORY, so OMC_WIKI_HISTORY=0 keeps history off
 * even with OMC_MEMORY=1. A value that is not the switch's on value is an explicit off. An empty or blank value is unset.
 * OMC_MEMORY_CAPTURE is not part of OMC_MEMORY: it is on only with OMC_MEMORY_CAPTURE=1.
 */

const MEMORY_VARIABLE = 'OMC_MEMORY';

// Each switch reads its variable as it did before this module existed. `trim` says whether surrounding spaces are ignored.
// `recall` marks the three-value switch (off, shadow, on), read trimmed and in lower case. `umbrella` says whether
// OMC_MEMORY turns the switch on. `memory` is OMC_MEMORY itself, read as a plain boolean.
const SWITCHES = {
  memory: { variable: 'OMC_MEMORY', trim: true, umbrella: false },
  index: { variable: 'OMC_MEMORY_INDEX', trim: false, umbrella: true },
  recall: { variable: 'OMC_MEMORY_RECALL', trim: true, umbrella: true, recall: true },
  recallSearch: { variable: 'OMC_RECALL_SEARCH', trim: false, umbrella: true },
  history: { variable: 'OMC_WIKI_HISTORY', trim: false, umbrella: true },
  offRecord: { variable: 'OMC_OFF_RECORD', trim: true, umbrella: true },
  capture: { variable: 'OMC_MEMORY_CAPTURE', trim: false, umbrella: false },
};

function text(value) {
  return value === undefined || value === null ? '' : String(value);
}

function isOn(value) {
  return text(value).trim() === '1';
}

// undefined when the variable is unset or blank; otherwise the switch's explicit value.
function explicitValue(spec, env) {
  const raw = text(env[spec.variable]);
  if (raw.trim() === '') return undefined;
  if (spec.recall) {
    const mode = raw.trim().toLowerCase();
    return mode === 'on' || mode === 'shadow' ? mode : 'off';
  }
  return (spec.trim ? raw.trim() : raw) === '1';
}

/**
 * The value of one memory switch: a boolean, or for the recall switch 'off', 'shadow' or 'on'. A set variable wins; an
 * unset one follows OMC_MEMORY when the switch is under it. Unknown names throw.
 */
function memorySwitch(name, env = process.env) {
  if (!Object.prototype.hasOwnProperty.call(SWITCHES, name)) throw new TypeError(`unknown memory switch: ${name}`);
  const spec = SWITCHES[name];
  const explicit = explicitValue(spec, env);
  if (explicit !== undefined) return explicit;
  const on = spec.umbrella && isOn(env[MEMORY_VARIABLE]);
  if (spec.recall) return on ? 'on' : 'off';
  return on;
}

// The variable of every switch. The inventory test reads it: these variables are read here through memorySwitch, not as
// literals in src/, so the scan of src/ does not see them.
const SWITCH_VARIABLES = Object.values(SWITCHES).map((spec) => spec.variable);

// The names of the switches that OMC_MEMORY turns on. The feature panel lists them, so this is the one list of them.
const UMBRELLA_SWITCHES = Object.keys(SWITCHES).filter((name) => SWITCHES[name].umbrella);

module.exports = { memorySwitch, SWITCH_VARIABLES, UMBRELLA_SWITCHES };
