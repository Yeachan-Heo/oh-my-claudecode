/* global console */
// Probe for the opencode, blackbox and openhands CLIs that `omc ask` and `omc team` can drive.
// It runs only `--version` and `--help` on each binary found on PATH. It never sends a prompt:
// a prompt needs a logged-in provider account and a model call. Run it with HOME set to a temp
// directory, so no real ~/.openhands or ~/.config state is read or written.
import { spawnSync } from 'child_process';
import { homedir } from 'os';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const PROVIDERS = {
  opencode: ['run'],
  blackbox: ['--yolo', '--prompt'],
  openhands: ['--headless', '--json', '--exit-without-confirmation', '--override-with-envs', '--task'],
};

function run(binary, args) {
  return spawnSync(binary, args, { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
}

console.log(`HOME: ${homedir()}`);
for (const [binary, flags] of Object.entries(PROVIDERS)) {
  const version = run(binary, ['--version']);
  if (version.error?.code === 'ENOENT') {
    console.log(`${binary}: not on PATH`);
    continue;
  }
  console.log(`${binary}: --version exit ${version.status}, ${(version.stdout || version.stderr).trim().split('\n')[0] ?? ''}`);
  const help = run(binary, ['--help']);
  const helpText = `${help.stdout || ''}${help.stderr || ''}`;
  for (const flag of flags) {
    console.log(`  ${flag}: ${helpText.includes(flag) ? 'listed in --help' : 'NOT listed in --help'}`);
  }
}
console.log('owner probe (needs a logged-in account, not run here):');
console.log('  - a prompt that starts with --- is accepted as an argument by opencode run and by blackbox --prompt');
console.log('  - blackbox --prompt without a TTY: hangs or finishes (blackbox.md:155 says it hangs)');
console.log('  - openhands exit code and FinishAction output with LLM_MODEL set');
