/**
 * `omc mcp` - find MCP servers in the Smithery registry.
 *
 * Thin CLI adapter: the registry client lives in src/lib/smithery-registry.ts.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { searchSmitheryRegistry, type SmitherySearchResult } from '../../lib/smithery-registry.js';
import { integerOption } from '../utils/integer-option.js';

export interface McpSearchOptions {
  json?: boolean;
  limit?: number;
}

function readSmitheryApiKey(): string | undefined {
  return process.env.OMC_SMITHERY_API_KEY?.trim() || undefined;
}

function formatResult(result: SmitherySearchResult): string[] {
  const lines = [
    `${chalk.bold(result.name)}  uses=${result.useCount}  connection=${result.display.connectionType}${result.display.verified ? '  verified' : ''}`,
    `  ${result.display.description}`,
  ];
  for (const input of result.requiredInputs) {
    const flags = [input.required ? 'required' : 'optional', input.sensitive ? 'sensitive' : null].filter(Boolean);
    lines.push(`  input: ${input.key} (${flags.join(', ')})`);
  }
  for (const warning of result.warnings) {
    lines.push(chalk.yellow(`  warning: ${warning}`));
  }
  return lines;
}

/** Prints search results; returns the process exit code. */
export async function runMcpSearch(keyword: string, options: McpSearchOptions): Promise<number> {
  let results: SmitherySearchResult[];
  try {
    results = await searchSmitheryRegistry(keyword, {
      limit: options.limit,
      apiKey: readSmitheryApiKey(),
      onDetailError: (identity, message) => {
        console.error(chalk.yellow(`Skipped ${identity}: ${message}`));
      },
    });
  } catch (error) {
    console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
    return 1;
  }

  if (options.json) {
    console.log(JSON.stringify(results, null, 2));
    return 0;
  }
  if (results.length === 0) {
    console.log(`No Smithery servers match "${keyword}".`);
    return 0;
  }
  for (const result of results) {
    for (const line of formatResult(result)) console.log(line);
  }
  return 0;
}

export function mcpCommand(): Command {
  const mcp = new Command('mcp').description('Find MCP servers in the Smithery registry');

  mcp
    .command('search <keyword>')
    .description('Search the Smithery MCP registry by server name')
    .option('--json', 'Print results as JSON')
    .option('--limit <n>', 'Maximum number of results, 1-100', integerOption(1, 100))
    .addHelpText('after', `
Environment:
  OMC_SMITHERY_API_KEY   Optional Smithery API key, sent as a Bearer token`)
    .action(async (keyword: string, options: McpSearchOptions) => {
      process.exitCode = await runMcpSearch(keyword, options);
    });

  return mcp;
}
