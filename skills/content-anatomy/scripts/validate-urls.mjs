#!/usr/bin/env node
// URL rules for the content-anatomy skill. The rule set is ported in outline from claude-octopus
// .claude/skills/skill-security-framing/SKILL.md (MIT, lines 78-116): HTTPS only, the private and
// metadata host list, the 2000-character limit, and the X/Twitter rewrite to the FxTwitter API.
// This file reimplements those rules and tightens them: userinfo, non-canonical IPv4 spellings,
// IPv6 ranges and DNS answers are checked here, not left to the fetch tool.
import { lookup } from 'node:dns/promises';
import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';

hardenWindowsExeSearch();

export const MAX_URL_LENGTH = 2000;
export const MAX_URLS = 5;

const X_HOSTS = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com']);
const X_STATUS_PATH = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,20})$/;
const FX_ORIGIN = 'https://api.fxtwitter.com';
const BLOCKED_NAMES = new Set(['metadata.google.internal']);

function ipv4ToInt(text) {
  return text.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

// RFC 6890 special-purpose blocks, plus loopback, link-local and the private ranges.
const BLOCKED_IPV4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].map(([network, bits]) => [ipv4ToInt(network), 2 ** (32 - bits)]);

function isBlockedIPv4(text) {
  const value = ipv4ToInt(text);
  return BLOCKED_IPV4.some(([network, size]) => Math.floor(value / size) === Math.floor(network / size));
}

// Expands an IPv6 text (with optional "::" and an optional dotted IPv4 tail) into eight 16-bit groups.
function parseIPv6(text) {
  let s = text;
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const o = tail.split('.').map(Number);
    s = `${s.slice(0, lastColon + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split('::');
  let groups;
  if (halves.length === 2) {
    const head = halves[0] ? halves[0].split(':') : [];
    const rest = halves[1] ? halves[1].split(':') : [];
    groups = [...head, ...new Array(8 - head.length - rest.length).fill('0'), ...rest];
  } else {
    groups = s.split(':');
  }
  return groups.map((group) => Number.parseInt(group, 16));
}

function isBlockedIPv6(text) {
  const g = parseIPv6(text);
  const zeroTo = (n) => g.slice(0, n).every((group) => group === 0);
  if (zeroTo(6)) return true; // unspecified, loopback ::1, deprecated IPv4-compatible ::/96
  if (zeroTo(5) && g[5] === 0xffff) return true; // IPv4-mapped ::ffff:0:0/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((group) => group === 0)) return true; // NAT64 64:ff9b::/96
  if (g[0] === 0x2002) return true; // 6to4 embeds an IPv4 address
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function isBlockedAddress(address) {
  const family = isIP(address);
  if (family === 4) return isBlockedIPv4(address);
  if (family === 6) return isBlockedIPv6(address);
  return true; // anything else is not a plain address; fail closed
}

// The authority as written, before the WHATWG parser canonicalizes it.
function writtenHost(url) {
  const authority = url.replace(/^[^:]*:\/*/, '').split(/[/?#]/)[0];
  return authority.replace(/:\d*$/, '');
}

async function resolveWithDns(hostname) {
  const records = await lookup(hostname, { all: true });
  return records.map((record) => record.address);
}

export async function validateUrl(url, { resolveHost = resolveWithDns } = {}) {
  const result = (ok, reason, fetchUrl) => ({ url, ok, reason, fetch_url: fetchUrl });
  if (typeof url !== 'string') return result(false, 'invalid-url', null);
  if (url.length > MAX_URL_LENGTH) return result(false, 'too-long', null);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return result(false, 'invalid-url', null);
  }
  if (parsed.protocol !== 'https:') return result(false, 'https-only', null);
  if (parsed.username !== '' || parsed.password !== '') return result(false, 'credentials', null);

  // X and Twitter status URLs are fetched from the fixed FxTwitter origin, so only the captured parts are used.
  if (X_HOSTS.has(parsed.hostname)) {
    const match = X_STATUS_PATH.exec(parsed.pathname);
    if (match) return result(true, null, `${FX_ORIGIN}/${match[1]}/status/${match[2]}`);
  }

  const hostname = parsed.hostname;
  if (hostname.startsWith('[')) {
    return isBlockedIPv6(hostname.slice(1, -1)) ? result(false, 'private-address', null) : result(true, null, parsed.href);
  }
  if (isIP(hostname) === 4) {
    if (writtenHost(url) !== hostname) return result(false, 'ip-literal-form', null);
    return isBlockedIPv4(hostname) ? result(false, 'private-address', null) : result(true, null, parsed.href);
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return result(false, 'localhost', null);
  if (BLOCKED_NAMES.has(hostname)) return result(false, 'metadata-host', null);
  if (!hostname.includes('.')) return result(false, 'single-label-host', null);

  let answers;
  try {
    answers = await resolveHost(hostname);
  } catch {
    return result(false, 'dns-failed', null);
  }
  if (!Array.isArray(answers) || answers.length === 0) return result(false, 'dns-failed', null);
  if (answers.some(isBlockedAddress)) return result(false, 'dns-private', null);
  return result(true, null, parsed.href);
}

export async function validateUrls(urls, options) {
  const results = [];
  for (const url of urls) results.push(await validateUrl(url, options));
  return results;
}

// URLs are read from stdin, one per line. They are never shell arguments, so text taken from a fetched
// page cannot reach a shell, whatever the caller's quoting.
async function readUrlLines() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks)
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

async function main() {
  const urls = await readUrlLines();
  if (urls.length === 0 || urls.length > MAX_URLS) {
    process.stderr.write(`validate-urls: give 1 to ${MAX_URLS} URLs on stdin, one per line\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify(await validateUrls(urls), null, 2)}\n`);
  return 0;
}

// realpath: argv keeps the path the script was started by (a symlink may be on it), while import.meta.url is the real file.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
