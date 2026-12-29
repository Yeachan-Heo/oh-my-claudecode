/**
 * `omc references` - project and user reference aliases (`@alias`): a folder, or a Git repository cloned into the
 * reference cache. These commands edit the config and run the clone sync. The session hooks read the same config only
 * with OMC_REFERENCES=1.
 */
import { Command } from 'commander';
export declare function referencesCommand(): Command;
