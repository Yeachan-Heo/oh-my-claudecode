/**
 * Shared fake gh CLI and environment bookkeeping for the github_view tests.
 */
export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface GithubTool {
  name: string;
  annotations?: { openWorldHint?: boolean };
  handler: (args: unknown) => Promise<ToolResult>;
}

export const IS_WINDOWS = process.platform === 'win32';
export const T0 = Date.parse('2026-12-18T12:00:00Z');
export const DAY_MS = 24 * 60 * 60 * 1000;

export const TOUCHED_ENV = [
  'PATH',
  'CLAUDE_PLUGIN_DATA',
  'GH_CONFIG_DIR',
  'HOME',
  'XDG_CONFIG_HOME',
  'GH_HOST',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'OMC_GITHUB_CACHE_SOFT_TTL_SEC',
  'OMC_GITHUB_CACHE_HARD_TTL_SEC',
  'OMC_HOME',
  'AppData',
  'APPDATA',
  'FAKE_GH_LOG',
  'FAKE_GH_FAIL',
  'FAKE_GH_STDERR_BYTES',
  'FAKE_GH_BODY_BYTES',
  'FAKE_GH_TOKEN',
  'FAKE_GH_GHE_TOKEN',
  'FAKE_GH_AUTH_FAIL',
  'FAKE_GH_ISSUE_BODY',
  'FAKE_GH_ISSUE_DELAY_MS',
  'FAKE_GH_REPO_HOST',
  'FAKE_GH_COMMENT_BODY',
  'FAKE_GH_HANG',
  'FAKE_GH_PID_FILE',
  'FAKE_GH_HANG_CHILD_PID_FILE',
  'FAKE_GH_TOKEN_FILE',
  'FAKE_GH_REPORT_TOKEN',
  'FAKE_GH_REPO_BROKEN',
  'FAKE_GH_API_BROKEN',
  'CLICOLOR_FORCE',
  'GH_FORCE_TTY',
  'NO_COLOR',
  'CLICOLOR',
] as const;
export const savedEnv = new Map<string, string | undefined>(TOUCHED_ENV.map((name) => [name, process.env[name]]));

// The gh stand-in: it logs its arguments as one JSON line, then answers the calls that the tool makes.
export const FAKE_GH = `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
const paint = (text) => {
  const forced = (process.env.CLICOLOR_FORCE && process.env.CLICOLOR_FORCE !== '0') || process.env.GH_FORCE_TTY;
  return forced && !process.env.NO_COLOR
    ? String.fromCharCode(27) + '[36m' + text + String.fromCharCode(27) + '[0m'
    : text;
};
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + '\\n');
const fail = (text) => {
  const extra = Number(process.env.FAKE_GH_STDERR_BYTES || 0);
  process.stderr.write(text + '\\n');
  if (extra <= 0) process.exit(1);
  let remaining = extra;
  const pump = () => {
    while (remaining > 0) {
      const piece = 'e'.repeat(Math.min(65536, remaining));
      remaining -= piece.length;
      if (!process.stderr.write(piece)) {
        process.stderr.once('drain', pump);
        return;
      }
    }
    process.exit(1);
  };
  pump();
};
if (process.env.FAKE_GH_FAIL === '1' && args[0] !== 'repo') fail('gh: simulated failure');
const mode = args[0] + (args[1] ? ' ' + args[1] : '');
if (process.env.FAKE_GH_HANG === mode) {
  fs.writeFileSync(process.env.FAKE_GH_PID_FILE, String(process.pid));
  if (process.env.FAKE_GH_HANG_CHILD_PID_FILE) {
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.FAKE_GH_HANG_CHILD_PID_FILE, String(child.pid));
  }
  setInterval(() => {}, 1000);
} else if (args[0] === 'auth' && args[1] === 'token') {
  if (args.includes('--no-refresh')) fail('gh: unknown flag: --no-refresh');
  if (args.length !== 4 || args[2] !== '--hostname') fail('gh: unexpected auth token arguments');
  if (process.env.FAKE_GH_AUTH_FAIL === '1') fail('gh: no active token');
  const fileToken = process.env.FAKE_GH_TOKEN_FILE && fs.existsSync(process.env.FAKE_GH_TOKEN_FILE)
    ? fs.readFileSync(process.env.FAKE_GH_TOKEN_FILE, 'utf8').trim()
    : '';
  const token = fileToken || (args[3] === 'github.com'
    ? (process.env.FAKE_GH_TOKEN || 'keyring-token-one')
    : (process.env.FAKE_GH_GHE_TOKEN || 'ghe-keyring-one'));
  process.stdout.write(token + '\\n');
} else if (args[0] === 'repo' && args[1] === 'view') {
  if (!fs.existsSync('repo.txt')) fail('gh: no default repository for this directory');
  if (process.env.FAKE_GH_REPO_BROKEN === 'malformed') {
    process.stdout.write('not json\\n');
  } else if (process.env.FAKE_GH_REPO_BROKEN === 'object') {
    process.stdout.write('{"nameWithOwner":"bad name","url":"https://github.com/a/b"}\\n');
  } else {
    const nameWithOwner = fs.readFileSync('repo.txt', 'utf8').trim();
    const host = process.env.FAKE_GH_REPO_HOST || 'github.com';
    process.stdout.write(paint(JSON.stringify({ nameWithOwner, url: 'https://' + host + '/' + nameWithOwner }) + '\\n'));
  }
} else if (args[0] === 'issue' && args[1] === 'view') {
  const size = Number(process.env.FAKE_GH_BODY_BYTES || 0);
  const body = process.env.FAKE_GH_ISSUE_BODY || (size > 0 ? 'x'.repeat(size) : 'issue body');
  const render = () => {
    if (args.includes('--comments')) return 'issue comment\\n';
    let content = body;
    if (process.env.FAKE_GH_REPORT_TOKEN === '1') {
      const repoArg = args[args.indexOf('--repo') + 1] || '';
      const parts = repoArg.split('/');
      const host = parts.length === 3 ? parts[0] : (process.env.GH_HOST || 'github.com');
      const isPublicHost = host === 'github.com' || host.endsWith('.github.com') || host === 'github.localhost' || host.endsWith('.github.localhost') || host.endsWith('.ghe.com');
      const envToken = isPublicHost
        ? (process.env.GH_TOKEN || process.env.GITHUB_TOKEN)
        : (process.env.GH_ENTERPRISE_TOKEN || process.env.GITHUB_ENTERPRISE_TOKEN);
      const fileToken = process.env.FAKE_GH_TOKEN_FILE && fs.existsSync(process.env.FAKE_GH_TOKEN_FILE)
        ? fs.readFileSync(process.env.FAKE_GH_TOKEN_FILE, 'utf8').trim()
        : '';
      content =
        'token=' + (envToken || fileToken || 'none') +
        ';host=' + (process.env.GH_HOST || '') +
        ';ghForceTty=' + (process.env.GH_FORCE_TTY || '');
    }
    return 'Issue ' + args[2] + '\\n' + content + '\\n';
  };
  const delay = Number(process.env.FAKE_GH_ISSUE_DELAY_MS || 0);
  if (delay > 0) setTimeout(() => process.stdout.write(render()), delay);
  else process.stdout.write(render());
} else if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(args.includes('--comments') ? 'pr comment\\n' : ('PR ' + args[2] + '\\npr body\\n'));
} else if (args[0] === 'pr' && args[1] === 'diff') {
  process.stdout.write('diff --git a/f b/f\\n+added\\n');
} else if (args[0] === 'api') {
  if (process.env.FAKE_GH_API_BROKEN === 'truncated') {
    process.stdout.write('[{"path":"f.ts","line":3');
  } else {
    // Two pages, each a JSON array, written one after the other as gh --paginate does.
    const firstBody = process.env.FAKE_GH_COMMENT_BODY || 'a][b';
    process.stdout.write(paint('[{"path":"f.ts","line":3,"user":{"login":"x"},"body":' + JSON.stringify(firstBody) + '}]'));
    process.stdout.write(paint('[{"path":"g.ts","original_line":5,"user":{"login":"y"},"body":"c\\\\nd"}]'));
  }
} else {
  fail('gh: unexpected call');
}
`;
