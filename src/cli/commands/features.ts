/**
 * `omc features list [--json]`, `omc features enable <id> [--force]`, `omc features disable <id> [--force]`: shows the OMC
 * features of the registry and switches them in the user's settings.json. Nothing here changes a hook or a gate on its own:
 * it only writes the switch that the code already reads.
 */

import { Command } from 'commander';
import { listFeatures, setFeature, type FeatureCommandResult } from '../../features/feature-panel/panel.js';

function print(result: FeatureCommandResult): void {
  (result.exitCode === 0 ? console.log : console.error)(result.output);
  process.exitCode = result.exitCode;
}

export function featuresCommand(): Command {
  const cmd = new Command('features').description('List OMC features and turn them on or off in settings.json');

  cmd
    .command('list', { isDefault: true })
    .description('List the features with their state')
    .option('--json', 'Output as JSON')
    .action((options: { json?: boolean }) => {
      print(listFeatures({ json: options.json === true }));
    });

  cmd
    .command('enable <id>')
    .description('Turn a feature on (writes its switch to settings.json)')
    .option('--force', 'Replace a value that the registry does not know')
    .action((id: string, options: { force?: boolean }) => {
      print(setFeature(id, true, { force: options.force === true }));
    });

  cmd
    .command('disable <id>')
    .description('Turn a feature off (writes its switch to settings.json)')
    .option('--force', 'Replace a value that the registry does not know')
    .action((id: string, options: { force?: boolean }) => {
      print(setFeature(id, false, { force: options.force === true }));
    });

  return cmd;
}
