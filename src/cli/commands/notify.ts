import { Command } from 'commander';
import { approvePairing } from '../../notifications/platforms/pairing.js';

export function notifyCommand(): Command {
  const pair = new Command('pair').description('Pair a chat sender that is not allowed yet');
  pair
    .command('approve')
    .description('Allow the sender that holds this pairing code on a platform')
    .argument('<platform>', 'Chat platform id, for example ntfy')
    .argument('<code>', 'Pairing code sent to the owner')
    .action((platform: string, code: string) => {
      const result = approvePairing(platform, code);
      if (!result.ok) {
        console.error(result.error);
        process.exitCode = 1;
        return;
      }
      console.log(`Paired ${platform} sender ${result.senderId}`);
    });

  return new Command('notify').description('Chat notification platforms').addCommand(pair);
}
