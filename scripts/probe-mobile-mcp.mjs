#!/usr/bin/env node
/* global process, console, setTimeout, clearTimeout */
/**
 * Owner probe for the mobile MCP server that `omc mobile enable` registers. It starts the pinned
 * package over stdio the way Claude Code does, and checks the protocol and the tool list:
 *
 *   node scripts/probe-mobile-mcp.mjs [--timeout <seconds>] [--json]
 *
 * Steps: start `npx -y @qwen-code/mobile-mcp@0.1.5`, send initialize and notifications/initialized,
 * send tools/list and count the mobile_* tools, then call mobile_list_available_devices (read only).
 * The first run downloads the package, so it needs network. adb or Xcode is needed only to see a device.
 * Exit 0 when the server answers initialize, tools/list and the device call; exit 1 otherwise.
 * It installs nothing, uninstalls nothing and never writes the Claude Code config.
 */

import { spawn } from 'node:child_process';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const PACKAGE = '@qwen-code/mobile-mcp@0.1.5';
const PROTOCOL_VERSION = '2025-06-18';

const args = process.argv.slice(2);
const json = args.includes('--json');
const timeoutIndex = args.indexOf('--timeout');
const timeoutSec = timeoutIndex >= 0 ? Number(args[timeoutIndex + 1]) : 120;
if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
  console.error('--timeout expects a number of seconds above 0');
  process.exit(2);
}

const child = spawn('npx', ['-y', PACKAGE], {
  stdio: ['pipe', 'pipe', 'inherit'],
  shell: process.platform === 'win32',
});

const pending = new Map();
let nextId = 1;
let buffer = '';

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    const waiter = message.id === undefined ? undefined : pending.get(message.id);
    if (waiter) {
      pending.delete(message.id);
      waiter.resolve(message);
    }
  }
});

child.on('exit', (code) => {
  for (const waiter of pending.values()) {
    waiter.reject(new Error(`server exited with code ${code}`));
  }
  pending.clear();
});

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

function notify(method) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
}

function textOf(result) {
  return (result?.content ?? [])
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('\n');
}

async function probe() {
  const init = await request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'omc-mobile-probe', version: '1' },
  });
  if (init.error) throw new Error(`initialize failed: ${init.error.message}`);
  notify('notifications/initialized');

  const listed = await request('tools/list', {});
  if (listed.error) throw new Error(`tools/list failed: ${listed.error.message}`);
  const toolNames = (listed.result?.tools ?? []).map((tool) => tool.name);
  const mobileTools = toolNames.filter((name) => name.startsWith('mobile_'));
  if (mobileTools.length === 0) throw new Error('the server lists no mobile_* tools');

  const devices = await request('tools/call', { name: 'mobile_list_available_devices', arguments: {} });
  if (devices.error || devices.result?.isError) {
    throw new Error(`mobile_list_available_devices failed: ${devices.error?.message ?? textOf(devices.result)}`);
  }
  const deviceText = textOf(devices.result);

  return {
    server: PACKAGE,
    protocolVersion: init.result?.protocolVersion ?? null,
    toolCount: toolNames.length,
    mobileToolCount: mobileTools.length,
    devices: deviceText,
  };
}

let exitCode = 1;
const deadline = setTimeout(() => {
  console.error(`probe timed out after ${timeoutSec} s`);
  child.kill();
  process.exit(1);
}, timeoutSec * 1000);

try {
  const report = await probe();
  exitCode = 0;
  if (json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(`server: ${report.server} (protocol ${report.protocolVersion ?? 'unknown'})`);
    console.log(`tools: ${report.mobileToolCount} mobile_* of ${report.toolCount} listed`);
    console.log('devices:');
    console.log(report.devices);
  }
} catch (error) {
  console.error(`probe failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  clearTimeout(deadline);
  child.kill();
}

process.exitCode = exitCode;
