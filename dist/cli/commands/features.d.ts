/**
 * `omc features`: the OMC features of the registry, their state, effects and needs, and the switches that `omc` writes to
 * settings.json. A change prints its effects and what is missing before it is saved. Output is plain text: control characters
 * are removed, and no value read from a settings file is printed.
 */
import { Command } from 'commander';
export declare function featuresCommand(): Command;
