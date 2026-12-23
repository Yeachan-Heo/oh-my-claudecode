/* global console, process, URL */
// Owner probe for the ssh file tools against a real registered host. It is not run by CI: it needs the host key and
// python3 on the host. Build first (npm run build), then run:
//   node scripts/probe-ssh-files.mjs <registry-host-name>
// The probe writes one file under a new directory in the host root, edits it, searches it and reads it back. It does
// not delete anything: the directory is printed at the end, and it can be removed by hand.

import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const name = process.argv[2];
if (!name) {
  console.error('usage: node scripts/probe-ssh-files.mjs <registry-host-name>');
  process.exit(2);
}

const { sshFileTools } = await import(new URL('../dist/tools/ssh-file-tools.js', import.meta.url).href);
const tool = (toolName) => {
  const found = sshFileTools.find((candidate) => candidate.name === toolName);
  if (!found) throw new Error(`no tool named ${toolName} in the build`);
  return found;
};

const directory = `omc-probe-${Date.now()}`;
const path = `${directory}/probe.txt`;
const steps = [
  ['ssh_write', { host: name, path, content: 'probe line 1\r\nprobe line 2\r\n' }],
  ['ssh_read', { host: name, path }],
  ['ssh_edit', { host: name, path, old_text: 'line 1', new_text: 'changed line 1' }],
  ['ssh_search', { host: name, pattern: 'changed line' }],
  ['ssh_read', { host: name, path }],
];

let failed = false;
for (const [toolName, args] of steps) {
  const result = await tool(toolName).handler(args);
  failed ||= result.isError === true;
  console.log(`--- ${toolName}${result.isError === true ? ' (isError)' : ''}`);
  console.log(result.content.map((part) => part.text).join('\n'));
}
console.log(`--- left behind on ${name}: ${directory}/probe.txt (remove it by hand)`);
process.exit(failed ? 1 : 0);
