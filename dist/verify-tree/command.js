import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { evaluateTree, exitCodeFor } from './check.js';
import { parseVerifyTree } from './schema.js';
function formatTreeResult(result) {
    const lines = [];
    for (const node of result.nodes) {
        lines.push(`${node.verdict.padEnd(20)} ${node.id}  ${node.from} -> ${node.to}  (${node.owner})`);
        for (const leaf of node.leaves) {
            if (leaf.verdict !== 'passed')
                lines.push(`    ${leaf.verdict}: ${leaf.label}`);
        }
    }
    lines.push(`root: ${result.verdict}  ${result.root}`);
    return lines;
}
export function verifyTreeCommand() {
    const command = new Command('verify-tree');
    command.description('Check a Verify Tree file against a test report');
    command
        .command('check <treeFile>')
        .description('Print the verdict of each transition. Exit 1 when a test failed; 3 with --strict when evidence is unavailable')
        .option('--report <path>', 'vitest JSON report (vitest run --reporter=json --outputFile=<path>)')
        .option('--strict', 'exit 3 when a test named by the tree is missing from the report')
        .action((treeFile, options) => {
        try {
            const tree = parseVerifyTree(JSON.parse(readFileSync(treeFile, 'utf-8')));
            const report = options.report
                ? JSON.parse(readFileSync(options.report, 'utf-8'))
                : undefined;
            const result = evaluateTree(tree, report);
            for (const line of formatTreeResult(result))
                console.log(line);
            if (options.strict !== true && result.verdict === 'evidence_unavailable') {
                console.error('[verify-tree] warning: some transitions have no test evidence in the report; CI should pass --report and --strict');
            }
            process.exitCode = exitCodeFor(result, options.strict === true);
        }
        catch (error) {
            console.error(`[verify-tree] ${error instanceof Error ? error.message : String(error)}`);
            process.exitCode = 2;
        }
    });
    return command;
}
