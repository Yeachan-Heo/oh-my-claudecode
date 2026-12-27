// Test double for a stdio MCP server, started by the skill MCP tests (src/mcp/__tests__/skill-mcp.test.ts).
// Options after the script name:
//   --starts <file>     appends this process's pid to <file> at every start
//   --fail-first <n>    exits at start while the counter file records fewer than n failed starts
//   --counter <file>    the counter file for --fail-first
//   --paged             list the tools in two pages
//   --repeat-cursor     always answer with the same nextCursor
// Tools: echo {text} returns the text; pid returns the pid; env {name} returns the variable or "absent";
// fail {message} throws the message; fail-result {message} returns it as an error result.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const startsFile = option('--starts');
if (startsFile) appendFileSync(startsFile, `${process.pid}\n`);

const failFirst = Number(option('--fail-first') ?? 0);
const counterFile = option('--counter');
if (failFirst > 0 && counterFile) {
  const failed = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0;
  if (failed < failFirst) {
    writeFileSync(counterFile, String(failed + 1));
    process.exit(1);
  }
}

const TOOLS = [
  {
    name: 'echo',
    description: 'Returns the text it is given.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  { name: 'pid', description: 'Returns the pid of the server.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'env',
    description: 'Returns the value of an environment variable, or absent.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
  {
    name: 'fail',
    description: 'Throws the message it is given.',
    inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  },
  {
    name: 'fail-result',
    description: 'Returns the message it is given as an error result.',
    inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  },
];

const text = (value) => ({ content: [{ type: 'text', text: value }] });

const server = new Server({ name: 'echo', version: '1.0.0' }, { capabilities: { tools: {} } });

const paged = args.includes('--paged');
const repeatCursor = args.includes('--repeat-cursor');

server.setRequestHandler(ListToolsRequestSchema, async (request) => {
  if (repeatCursor) return { tools: TOOLS.slice(0, 1), nextCursor: 'repeat' };
  if (!paged) return { tools: TOOLS };
  const cursor = request.params?.cursor;
  if (cursor === undefined) return { tools: TOOLS.slice(0, 1), nextCursor: '1' };
  if (cursor === '1') return { tools: TOOLS.slice(1) };
  throw new Error(`unknown cursor ${cursor}`);
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const input = request.params.arguments ?? {};
  switch (request.params.name) {
    case 'echo':
      return text(String(input.text ?? ''));
    case 'pid':
      return text(String(process.pid));
    case 'env':
      return text(process.env[String(input.name)] ?? 'absent');
    case 'fail':
      throw new Error(String(input.message));
    case 'fail-result':
      return { content: [{ type: 'text', text: String(input.message) }], isError: true };
    default:
      throw new Error(`unknown tool ${request.params.name}`);
  }
});

await server.connect(new StdioServerTransport());
