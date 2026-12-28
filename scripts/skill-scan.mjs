// Command line of the scan of a foreign skill, plugin or package: node scripts/skill-scan.mjs <path>.
// The logic lives in scripts/lib/skill-scan.mjs. The result is printed as JSON on stdout; what was not read goes to stderr.
// Exit codes: 0 complete and no finding above info, 1 findings, 2 incomplete or the scan could not run.
import { scanSkillPackage } from './lib/skill-scan.mjs';

function exitCode(result) {
  if (!result.complete) return 2;
  return result.findings.some((finding) => finding.severity !== 'info') ? 1 : 0;
}

const target = process.argv[2];
if (!target || process.argv.length > 3 || target.startsWith('-')) {
  console.error('Usage: skill-scan.mjs <path>');
  process.exitCode = 2;
} else {
  try {
    const result = scanSkillPackage(target, { report: (note) => console.error(note) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = exitCode(result);
  } catch (error) {
    // The message is not printed: it may name content of the package.
    console.error(`skill-scan: the scan could not run (${error?.code ?? error?.name ?? 'error'})`);
    process.exitCode = 2;
  }
}
