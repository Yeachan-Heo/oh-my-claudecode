/* global process, setTimeout, clearTimeout, URL */
// Tests of the offload worker (scripts/provider/provider-offload.cjs): a task of the profile's offload.tasks table runs on a
// tier of the profile against a fake provider on 127.0.0.1. A refused request never reaches the provider.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeKeyFile, fakeProvider, makeTmp } from './_helpers.mjs';
import advisorInput from '../../../scripts/provider/lib/advisor-input.cjs';

const { maskFileSecrets } = advisorInput;

const SCRIPT = fileURLToPath(new URL('../../../scripts/provider/provider-offload.cjs', import.meta.url));
const KEY = 'FAKE-KEY-OFFLOAD-0123456789';
const SLOW = 60000;
const MODELS = {
  opus: { id: 'big-model' },
  sonnet: { id: 'mid-model' },
  haiku: { id: 'small-model' },
};
const TASKS = {
  sum: { kind: 'summarize', model: 'haiku', maxFileBytes: 4096, maxResultChars: 4000 },
  dig: { kind: 'digest', model: 'haiku' },
  gen: { kind: 'generate', model: 'sonnet' },
};

const message = (text, input = 11, output = 2, stop = 'end_turn') => JSON.stringify({
  id: 'msg_offload',
  type: 'message',
  role: 'assistant',
  model: 'fixture',
  content: [{ type: 'text', text }],
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: input, output_tokens: output },
});

describe.skipIf(process.platform === 'win32')('offload worker (provider-offload.cjs)', () => {
  let tmp;
  let counter = 0;
  const providers = [];

  beforeAll(() => {
    tmp = makeTmp('provider-offload-');
  });
  afterEach(async () => {
    while (providers.length) await providers.pop().close();
  });
  afterAll(() => {
    tmp.cleanup();
  });

  // A project directory, a profile file whose provider is the fake, and the scenario the fake answers with.
  async function setup({ answers = [{ status: 200, body: message('fake summary') }], models = MODELS, tasks = TASKS } = {}) {
    counter++;
    const dir = join(tmp.dir, `case-${counter}`);
    const project = join(dir, 'project');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(dir, 'home'), { recursive: true });
    const provider = await fakeProvider(answers);
    providers.push(provider);
    const keyFile = fakeKeyFile(dir, KEY);
    const file = join(dir, 'providers.jsonc');
    const doc = {
      defaultProfile: 'acme',
      profiles: {
        acme: { baseUrl: provider.url, apiKey: { file: keyFile }, stateDir: join(dir, 'state'), models, offload: { tasks } },
      },
    };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), OMC_PROVIDER_PROFILES_FILE: file };
    return { project, env, provider, stateDir: join(dir, 'state') };
  }

  // One call of the worker: the request on stdin, the project as the working directory; the answer is the last stdout line.
  function run(ctx, request, onSpawn = () => {}) {
    return new Promise((done) => {
      const child = spawn(process.execPath, [SCRIPT], { cwd: ctx.project, env: ctx.env, stdio: ['pipe', 'pipe', 'pipe'] });
      onSpawn(child.pid);
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.stdin.on('error', () => {});
      const timer = setTimeout(() => child.kill('SIGKILL'), 90000);
      child.on('close', (code) => {
        clearTimeout(timer);
        const line = out.trim().split('\n').pop() ?? '';
        let answer = null;
        try {
          answer = JSON.parse(line);
        } catch {
          answer = null;
        }
        done({ code, answer, out, err });
      });
      child.stdin.end(JSON.stringify(request));
    });
  }

  it('summarize sends the head of a 10 KB file, cuts the rest, and logs one ledger row without text', async () => {
    const ctx = await setup();
    writeFileSync(join(ctx.project, 'big.txt'), `HEAD-MARK\n${'a'.repeat(10000)}\nTAIL-MARK\n`);
    const { code, answer } = await run(ctx, { task: 'sum', text: 'what is it?', files: ['big.txt'] });
    expect(code).toBe(0);
    expect(answer).toMatchObject({ ok: true, kind: 'summarize', text: 'fake summary', usage: { input: 11, output: 2 } });
    expect(ctx.provider.requests).toHaveLength(1);
    const sent = ctx.provider.requests[0];
    expect(sent.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(sent.body).model).toBe('small-model');
    expect(sent.body).toContain('HEAD-MARK');
    expect(sent.body).not.toContain('TAIL-MARK');
    expect(sent.body).toContain('bytes cut');
    const ledger = readFileSync(join(ctx.stateDir, 'offload', 'ledger.jsonl'), 'utf8').trim().split('\n');
    expect(ledger).toHaveLength(1);
    expect(JSON.parse(ledger[0])).toMatchObject({ task: 'sum', kind: 'summarize', tier: 'haiku', input_tokens: 11, output_tokens: 2 });
    expect(ledger[0]).not.toContain('HEAD-MARK');
  }, SLOW);

  it('masks known secret shapes before the files reach the provider, and generate refuses such a template', SLOW, async () => {
    const context = await setup();
    const token = `ghp_${'a1B2'.repeat(9)}`;
    const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${'b3BlbnNzaC1rZXktdjEA\n'.repeat(400)}`;
    writeFileSync(join(context.project, 'app.yml'), `name: demo\ntoken: ${token}\npassword: "hunter2-hunter2"\n`);
    writeFileSync(join(context.project, 'id_ed25519'), `${pem}-----END OPENSSH PRIVATE KEY-----\n`);
    const result = await run(context, { task: 'sum', text: 'what is here', files: ['app.yml', 'id_ed25519'] });
    expect(result.code).toBe(0);
    const sent = JSON.stringify(context.provider.requests);
    expect(sent).toContain('name: demo');
    expect(sent).not.toContain(token);
    expect(sent).not.toContain('hunter2');
    expect(sent).not.toContain('b3BlbnNzaC1rZXktdjEA');

    const before = context.provider.requests.length;
    const refused = await run(context, { task: 'gen', text: 'same again', files: ['app.yml'], target: 'out.yml' });
    expect(refused.code).toBe(2);
    expect(refused.answer.error).toContain('suspected secret');
    expect(context.provider.requests.length).toBe(before);
    expect(existsSync(join(context.project, 'out.yml'))).toBe(false);
  });

  it('sends an ordinary file unchanged: its code lines and words are not masked, so generate writes it', SLOW, async () => {
    const lines = [
      'const CONTENT_KEY = /^[0-9a-f]{64}$/;',
      "export const FEATURE_FLAG_KEY = 'learner.enabled';",
      'Run the task-size-heavy-mode-suppression check after the bearer authentication step.',
      'password: string;',
    ];
    const plain = `${lines.join('\n')}\n`;
    const context = await setup({ answers: [{ status: 200, body: message('fake summary') }, { status: 200, body: message(plain) }] });
    writeFileSync(join(context.project, 'plain.ts'), plain);
    const summary = await run(context, { task: 'sum', text: 'what is here', files: ['plain.ts'] });
    expect(summary.code).toBe(0);
    const body = context.provider.requests[0].body;
    for (const line of lines) expect(body).toContain(line);
    expect(body).not.toContain('[REDACTED]');

    const written = await run(context, { task: 'gen', text: 'the same file', files: ['plain.ts'], target: 'out.ts' });
    expect(written.code).toBe(0);
    expect(readFileSync(join(context.project, 'out.ts'), 'utf8')).toBe(plain);
  }, SLOW);

  it('masks an unquoted password or npm auth value in YAML and .npmrc, and keeps the value of a non-credential', SLOW, async () => {
    const context = await setup();
    writeFileSync(join(context.project, 'config.yml'), 'db:\n  password: s3cretValue1\n  user: admin\n');
    writeFileSync(join(context.project, '.npmrc'), '//registry.example.com/:_password=abc123xyz\n//registry.example.com/:_auth=dXNlcjpwYXNzMQ==\n');
    const result = await run(context, { task: 'sum', text: 'what is here', files: ['config.yml', '.npmrc'] });
    expect(result.code).toBe(0);
    const body = context.provider.requests[0].body;
    expect(body).not.toContain('s3cretValue1');
    expect(body).not.toContain('abc123xyz');
    expect(body).not.toContain('dXNlcjpwYXNzMQ==');
    expect(body).toContain('password: [REDACTED]');
    expect(body).toContain('_password=[REDACTED]');
    expect(body).toContain('user: admin');
  });

  it('masks a configuration file by its secret key names, whatever the value looks like', () => {
    expect(maskFileSecrets('DB_PASSWORD=p@ssw0rd!2345\nJWT_SECRET=supersecretvalue\nBOT_TOKEN=123456:AAHdqTcvCH1vGW\n_auth=dXNlcjpwYXNzMQ==\nPUBLIC_NAME=demo\n', '.env'))
      .toBe('DB_PASSWORD=[REDACTED]\nJWT_SECRET=[REDACTED]\nBOT_TOKEN=[REDACTED]\n_auth=[REDACTED]\nPUBLIC_NAME=demo\n');
    expect(maskFileSecrets('password: s3cr3t!Pass\nadminPassword: x\nclientSecret: abc\nname: demo\n', 'app.yaml'))
      .toBe('password: [REDACTED]\nadminPassword: [REDACTED]\nclientSecret: [REDACTED]\nname: demo\n');
    expect(maskFileSecrets('token: abc\n', 'Dockerfile')).toBe('token: [REDACTED]\n');
  });

  it('masks a code file only by credential shapes, quoted secrets, a NAME=value credential and the Authorization header', () => {
    const code = 'secret: Uint8Array;\npassword: md5,\nconst CONTENT_KEY = /^[0-9a-f]{64}$/;\nRun the bearer authentication step.\n';
    expect(maskFileSecrets(code, 'plain.ts')).toBe(code);
    expect(maskFileSecrets('const cfg = { password: "hunter2-hunter2" };\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz\n', 'client.ts'))
      .toBe('const cfg = { password: "[REDACTED]" };\nAuthorization: Bearer [REDACTED]\n');
    expect(maskFileSecrets('API_KEY=abcdef1234567890\n', 'run.sh')).toBe('API_KEY=[REDACTED]\n');
  });

  it('masks a configuration key that has KEY as a word of its name, and keeps the names around it', () => {
    expect(maskFileSecrets('PRIVATE_KEY_B64=LS0tLS1CRUdJTiBSU0Eg\nSIGNING_KEY_HEX=9f8a7b6c5d4e3f2a\nR2_ACCESS_KEY_ID=4c1d9e0f7a2b\nsort_keys: asc\nKEYBOARD_LAYOUT=us\n', '.env'))
      .toBe('PRIVATE_KEY_B64=[REDACTED]\nSIGNING_KEY_HEX=[REDACTED]\nR2_ACCESS_KEY_ID=[REDACTED]\nsort_keys: asc\nKEYBOARD_LAYOUT=us\n');
  });

  it('masks the value of a configuration line up to its end, and keeps the trailing spaces', () => {
    expect(maskFileSecrets('DB_TOKEN=abcdef1234   \n', '.env')).toBe('DB_TOKEN=[REDACTED]   \n');
  });

  it('masks an Authorization bearer value with a quote or a bracket around it, in code and in configuration files', () => {
    expect(maskFileSecrets("headers: { Authorization: 'Bearer abcdefgh1234567890abcd' }\n", 'client.ts'))
      .toBe("headers: { Authorization: 'Bearer [REDACTED]' }\n");
    expect(maskFileSecrets("headers['Authorization'] = 'Bearer abcdefgh1234567890abcd';\n", 'client.js'))
      .toBe("headers['Authorization'] = 'Bearer [REDACTED]';\n");
    expect(maskFileSecrets('Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9abcdefgh"\n', 'ci.yml'))
      .toBe('Authorization: "Bearer [REDACTED]"\n');
  });

  it('keeps an Authorization bearer value that is a variable, a placeholder or shorter than 20 characters', () => {
    expect(maskFileSecrets('curl -H "Authorization: Bearer ${GITHUB_ACCESS_TOKEN}"\n', 'run.sh'))
      .toBe('curl -H "Authorization: Bearer ${GITHUB_ACCESS_TOKEN}"\n');
    expect(maskFileSecrets('Authorization: Bearer <your-access-token-here>\n', 'README.md'))
      .toBe('Authorization: Bearer <your-access-token-here>\n');
    expect(maskFileSecrets("headers: { Authorization: 'Bearer abcdefghijklmnopqrs' }\n", 'client.ts'))
      .toBe("headers: { Authorization: 'Bearer abcdefghijklmnopqrs' }\n");
  });

  it('applies the code rules to the new code extensions', () => {
    for (const ext of ['vue', 'svelte', 'bash', 'zsh', 'ps1', 'lua', 'scala']) {
      expect(maskFileSecrets('password: s3cr3t!Pass\n', `app.${ext}`)).toBe('password: s3cr3t!Pass\n');
      expect(maskFileSecrets('const cfg = { password: "hunter2-hunter2" };\n', `app.${ext}`)).toBe('const cfg = { password: "[REDACTED]" };\n');
    }
  });

  it('masks the file a link points to, by the name of that file', async () => {
    const context = await setup();
    writeFileSync(join(context.project, 'settings.yml'), 'db:\n  password: s3cr3tValue9\n');
    symlinkSync(join(context.project, 'settings.yml'), join(context.project, 'notes.md'));
    const result = await run(context, { task: 'sum', text: 'what is here', files: ['notes.md'] });
    expect(result.code).toBe(0);
    const body = context.provider.requests[0].body;
    expect(body).not.toContain('s3cr3tValue9');
    expect(body).toContain('password: [REDACTED]');
  }, SLOW);

  it('digest sends the log file to the model', async () => {
    const ctx = await setup();
    writeFileSync(join(ctx.project, 'build.log'), 'src/a.ts(3,1): error TS2304: Cannot find name "x".\n');
    const { code, answer } = await run(ctx, { task: 'dig', text: 'which errors?', files: ['build.log'] });
    expect(code).toBe(0);
    expect(answer.kind).toBe('digest');
    expect(ctx.provider.requests[0].body).toContain('TS2304');
  }, SLOW);

  it('generate writes the answer atomically and reports the path and the line count', async () => {
    const ctx = await setup({ answers: [{ status: 200, body: message('alpha\nbeta\n', 20, 5) }] });
    writeFileSync(join(ctx.project, 'tpl.txt'), 'TEMPLATE-LINE\n');
    const { code, answer } = await run(ctx, { task: 'gen', text: 'a two-line file', files: ['tpl.txt'], target: 'out.txt' });
    expect(code).toBe(0);
    expect(answer).toMatchObject({ ok: true, kind: 'generate', text: 'wrote out.txt (2 lines)', usage: { input: 20, output: 5 } });
    expect(readFileSync(join(ctx.project, 'out.txt'), 'utf8')).toBe('alpha\nbeta\n');
    expect(readdirSync(ctx.project).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(JSON.parse(ctx.provider.requests[0].body).model).toBe('mid-model');
    expect(ctx.provider.requests[0].body).toContain('TEMPLATE-LINE');
  }, SLOW);

  it('generate without a template is refused before any provider call and writes no file', async () => {
    const ctx = await setup();
    const { code, answer } = await run(ctx, { task: 'gen', text: 'spec', target: 'out.txt' });
    expect(code).toBe(2);
    expect(answer.ok).toBe(false);
    expect(ctx.provider.requests).toHaveLength(0);
    expect(existsSync(join(ctx.project, 'out.txt'))).toBe(false);
  }, SLOW);

  it('refuses a target inside .git or outside the project, with no provider call', async () => {
    const ctx = await setup();
    writeFileSync(join(ctx.project, 'tpl.txt'), 'x\n');
    mkdirSync(join(ctx.project, '.git', 'hooks'), { recursive: true });
    for (const target of ['.git/hooks/x', '../escape.txt']) {
      const { code, answer } = await run(ctx, { task: 'gen', text: 'spec', files: ['tpl.txt'], target });
      expect(code, target).toBe(2);
      expect(answer.ok, target).toBe(false);
    }
    expect(ctx.provider.requests).toHaveLength(0);
    expect(existsSync(join(ctx.project, '..', 'escape.txt'))).toBe(false);
  }, SLOW);

  it('refuses a file outside the project and a key file, with no provider call', async () => {
    const ctx = await setup();
    writeFileSync(join(ctx.project, '..', 'outside.txt'), 'outside\n');
    writeFileSync(join(ctx.project, '.env'), 'SECRET=1\n');
    for (const file of ['../outside.txt', '.env']) {
      const { code, answer } = await run(ctx, { task: 'sum', text: 'q', files: [file] });
      expect(code, file).toBe(2);
      expect(answer.ok, file).toBe(false);
    }
    expect(ctx.provider.requests).toHaveLength(0);
  }, SLOW);

  it('refuses a symlink that leads out of the project, as a read file or as the target directory, with no provider call', async () => {
    const ctx = await setup({ answers: [{ status: 200, body: message('x') }] });
    const outside = join(ctx.project, '..', 'outside-dir');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'S\n');
    symlinkSync(outside, join(ctx.project, 'link'));
    writeFileSync(join(ctx.project, 'tpl.txt'), 'x\n');
    const read = await run(ctx, { task: 'sum', text: 'q', files: ['link/secret.txt'] });
    expect(read.code).toBe(2);
    expect(read.answer.ok).toBe(false);
    const write = await run(ctx, { task: 'gen', text: 'spec', files: ['tpl.txt'], target: 'link/out.txt' });
    expect(write.code).toBe(2);
    expect(write.answer.ok).toBe(false);
    expect(existsSync(join(outside, 'out.txt'))).toBe(false);
    expect(ctx.provider.requests).toHaveLength(0);
  }, SLOW);

  it('refuses the .claude and .omc components and the key file names, with no provider call', async () => {
    const ctx = await setup();
    for (const name of ['.claude/x.txt', '.omc/x.txt', 'id_rsa', 'key.pem']) {
      mkdirSync(dirname(join(ctx.project, name)), { recursive: true });
      writeFileSync(join(ctx.project, name), 'k\n');
      const { code, answer } = await run(ctx, { task: 'sum', text: 'q', files: [name] });
      expect(code, name).toBe(2);
      expect(answer.ok, name).toBe(false);
    }
    expect(ctx.provider.requests).toHaveLength(0);
  }, SLOW);

  it('refuses a file that is not a regular file (a FIFO) instead of waiting on it', async () => {
    const ctx = await setup();
    execFileSync('mkfifo', [join(ctx.project, 'pipe.log')]);
    const { code, answer } = await run(ctx, { task: 'sum', text: 'q', files: ['pipe.log'] });
    expect(code).toBe(2);
    expect(answer.error).toContain('not a regular file');
    expect(ctx.provider.requests).toHaveLength(0);
  }, SLOW);

  it('generate does not write through a symlink planted at the old predictable temporary name', async () => {
    const ctx = await setup({ answers: [{ status: 200, body: message('fresh\n', 3, 1) }] });
    writeFileSync(join(ctx.project, 'tpl.txt'), 'x\n');
    const outside = join(ctx.project, '..', 'kept.txt');
    writeFileSync(outside, 'KEEP\n');
    const { code } = await run(ctx, { task: 'gen', text: 'spec', files: ['tpl.txt'], target: 'out.txt' }, (pid) => {
      symlinkSync(outside, join(ctx.project, `out.txt.${pid}.tmp`));
    });
    expect(code).toBe(0);
    expect(readFileSync(outside, 'utf8')).toBe('KEEP\n');
    expect(readFileSync(join(ctx.project, 'out.txt'), 'utf8')).toBe('fresh\n');
  }, SLOW);

  it('a large file is cut in the answer and its size counts the bytes that were not read', async () => {
    const ctx = await setup();
    writeFileSync(join(ctx.project, 'huge.log'), 'a'.repeat(3 * 1024 * 1024));
    const { code } = await run(ctx, { task: 'sum', text: 'q', files: ['huge.log'] });
    expect(code).toBe(0);
    expect(ctx.provider.requests[0].body).toContain(`[${3 * 1024 * 1024 - 4096} bytes cut]`);
  }, SLOW);

  it('names the field of a tier the profile does not define, without the key', async () => {
    const ctx = await setup({ models: { opus: MODELS.opus, sonnet: MODELS.sonnet } });
    writeFileSync(join(ctx.project, 'notes.txt'), 'n\n');
    const { code, answer } = await run(ctx, { task: 'sum', text: 'q', files: ['notes.txt'] });
    expect(code).toBe(2);
    expect(answer.error).toContain('offload.tasks.sum.model');
    expect(answer.error).not.toContain(KEY);
    expect(ctx.provider.requests).toHaveLength(0);
  }, SLOW);

  it('refuses a task whose tier uses wireApi kiro, with no provider call', async () => {
    // opus and sonnet translate too: a profile translates all of its tiers or none (profile.cjs requireFields), so only then it loads.
    const models = {
      opus: { id: 'big-model', wireApi: 'chat-completions' },
      sonnet: { id: 'mid-model', wireApi: 'chat-completions' },
      haiku: { id: 'small-model', wireApi: 'kiro' },
    };
    const ctx = await setup({ models });
    ctx.env.OMC_KIRO = '1';
    writeFileSync(join(ctx.project, 'notes.txt'), 'n\n');
    const { code, answer } = await run(ctx, { task: 'sum', text: 'q', files: ['notes.txt'] });
    expect(code).toBe(2);
    expect(answer.error).toContain('offload does not run on a Kiro tier');
    expect(answer.error).not.toContain(KEY);
    expect(ctx.provider.requests).toHaveLength(0);
  }, SLOW);

  it('refuses an unknown task name with no provider call', async () => {
    const ctx = await setup();
    const { code, answer } = await run(ctx, { task: 'nope', text: 'q', files: [] });
    expect(code).toBe(2);
    expect(answer.error).toContain('nope');
    expect(ctx.provider.requests).toHaveLength(0);
  }, SLOW);

  it('both built-in tasks work with an empty offload.tasks and with an unrelated user task', SLOW, async () => {
    for (const tasks of [{}, { other: { kind: 'digest', model: 'opus' } }]) {
      const ctx = await setup({
        tasks,
        answers: [{ status: 200, body: message('summary text') }, { status: 200, body: message('digest text') }],
      });
      writeFileSync(join(ctx.project, 'app.log'), 'ERROR TS2304 in src/a.ts\n');
      const summary = await run(ctx, { task: 'summary', text: 'what is it?', files: ['app.log'] });
      expect(summary.code).toBe(0);
      expect(summary.answer).toMatchObject({
        ok: true,
        kind: 'summarize',
        text: 'summary text',
        host: `127.0.0.1:${ctx.provider.port}`,
        model: 'small-model',
      });
      const summaryBody = JSON.parse(ctx.provider.requests[0].body);
      expect(summaryBody.model).toBe('small-model');
      expect(summaryBody).not.toHaveProperty('temperature');
      const digest = await run(ctx, { task: 'log-digest', text: 'which errors?', files: ['app.log'] });
      expect(digest.code).toBe(0);
      expect(digest.answer).toMatchObject({ ok: true, kind: 'digest', text: 'digest text' });
      expect(ctx.provider.requests[1].body).toContain('TS2304');
      expect(JSON.stringify([summary, digest])).not.toContain(KEY);
    }
  }, SLOW);

  it('a user task named summary replaces the built-in whole: its own tier and limits, and the current error when its tier is missing', SLOW, async () => {
    const missing = await setup({
      models: { opus: MODELS.opus, sonnet: MODELS.sonnet },
      tasks: { summary: { kind: 'summarize', model: 'haiku' } },
    });
    writeFileSync(join(missing.project, 'notes.txt'), 'n\n');
    const refused = await run(missing, { task: 'summary', text: 'q', files: ['notes.txt'] });
    expect(refused.code).toBe(2);
    expect(refused.answer.error).toContain('offload.tasks.summary.model');
    expect(refused.answer.error).not.toContain(KEY);
    expect(missing.provider.requests).toHaveLength(0);

    const ctx = await setup({ tasks: { summary: { kind: 'summarize', model: 'sonnet' } } });
    writeFileSync(join(ctx.project, 'big.txt'), 'M'.repeat(100000));
    const { code, answer } = await run(ctx, { task: 'summary', text: 'q', files: ['big.txt'] });
    expect(code).toBe(0);
    expect(answer.host).toBeUndefined();
    const sent = JSON.parse(ctx.provider.requests[0].body);
    expect(sent.model).toBe('mid-model');
    // The user task keeps its own default limit of 65536 bytes per file, not the built-in 400000.
    expect(sent.messages[0].content).toContain(`[${100000 - 65536} bytes cut]`);
  }, SLOW);

  it('a built-in task falls back to sonnet when the profile has no haiku', SLOW, async () => {
    const ctx = await setup({ models: { opus: MODELS.opus, sonnet: MODELS.sonnet }, tasks: {} });
    writeFileSync(join(ctx.project, 'notes.txt'), 'n\n');
    const { code, answer } = await run(ctx, { task: 'summary', text: 'q', files: ['notes.txt'] });
    expect(code).toBe(0);
    expect(answer).toMatchObject({ host: `127.0.0.1:${ctx.provider.port}`, model: 'mid-model' });
    expect(JSON.parse(ctx.provider.requests[0].body).model).toBe('mid-model');
    const ledger = readFileSync(join(ctx.stateDir, 'offload', 'ledger.jsonl'), 'utf8').trim();
    expect(JSON.parse(ledger)).toMatchObject({ task: 'summary', tier: 'sonnet' });
  }, SLOW);

  it('the files of a built-in task share 400000 bytes: a second 300 KB file is cut to the rest, and a file after that is refused before the provider call', SLOW, async () => {
    const ctx = await setup();
    // The marks are not letters of the prompt, so they count the file bytes that were sent.
    writeFileSync(join(ctx.project, 'one.log'), '@'.repeat(300000));
    writeFileSync(join(ctx.project, 'two.log'), '%'.repeat(300000));
    writeFileSync(join(ctx.project, 'three.log'), 'three\n');
    const refused = await run(ctx, { task: 'log-digest', text: 'which errors?', files: ['one.log', 'two.log', 'three.log'] });
    expect(refused.code).toBe(2);
    expect(refused.answer.error).toContain('three.log');
    expect(ctx.provider.requests).toHaveLength(0);

    const { code } = await run(ctx, { task: 'log-digest', text: 'which errors?', files: ['one.log', 'two.log'] });
    expect(code).toBe(0);
    const body = ctx.provider.requests[0].body;
    const sentAt = (body.match(/@/g) ?? []).length;
    const sentPercent = (body.match(/%/g) ?? []).length;
    expect(sentAt).toBe(300000);
    expect(sentPercent).toBe(100000);
    expect(sentAt + sentPercent).toBeLessThanOrEqual(400000);
    expect(body).toContain('[200000 bytes cut]');
  }, SLOW);

  it('OMC_OFFLOAD_PROFILE picks the second profile; an unknown name is exit 2 with no request', SLOW, async () => {
    const ctx = await setup();
    const second = await fakeProvider([{ status: 200, body: message('from beta') }]);
    providers.push(second);
    const file = ctx.env.OMC_PROVIDER_PROFILES_FILE;
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.profiles.beta = { ...doc.profiles.acme, baseUrl: second.url };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(join(ctx.project, 'notes.txt'), 'n\n');
    const request = { task: 'sum', text: 'q', files: ['notes.txt'] };
    const withProfile = (value) => ({ ...ctx, env: { ...ctx.env, OMC_OFFLOAD_PROFILE: value } });

    const picked = await run(withProfile('beta'), request);
    expect(picked.code).toBe(0);
    expect(picked.answer).toMatchObject({ ok: true, text: 'from beta', host: `127.0.0.1:${second.port}`, model: 'small-model' });
    expect(picked.out).not.toContain(KEY);
    expect(second.requests).toHaveLength(1);
    expect(ctx.provider.requests).toHaveLength(0);

    const unknown = await run(withProfile('nope'), request);
    expect(unknown.code).toBe(2);
    expect(unknown.answer.ok).toBe(false);
    expect(unknown.out).not.toContain(KEY);
    expect(second.requests).toHaveLength(1);
    expect(ctx.provider.requests).toHaveLength(0);

    // Empty means today's choice (defaultProfile), and a user task reports no route.
    const empty = await run(withProfile(''), request);
    expect(empty.code).toBe(0);
    expect(empty.answer.host).toBeUndefined();
    expect(ctx.provider.requests).toHaveLength(1);
  }, SLOW);

  it('a provider error is exit 1, names the status and carries no key', async () => {
    const ctx = await setup({
      answers: [{ status: 401, body: '{"error":{"type":"authentication_error","message":"invalid key"}}' }],
    });
    writeFileSync(join(ctx.project, 'notes.txt'), 'n\n');
    const { code, answer } = await run(ctx, { task: 'sum', text: 'q', files: ['notes.txt'] });
    expect(code).toBe(1);
    expect(answer.ok).toBe(false);
    expect(answer.error).toContain('401');
    expect(answer.error).not.toContain(KEY);
  }, SLOW);

  it('generate writes nothing when the answer was cut at the token limit, and logs the cost', async () => {
    const ctx = await setup({ answers: [{ status: 200, body: message('half', 5, 8192, 'max_tokens') }] });
    writeFileSync(join(ctx.project, 'tpl.txt'), 'x\n');
    const { code, answer } = await run(ctx, { task: 'gen', text: 'spec', files: ['tpl.txt'], target: 'out.txt' });
    expect(code).toBe(1);
    expect(answer).toMatchObject({ ok: false, usage: { input: 5, output: 8192 } });
    expect(existsSync(join(ctx.project, 'out.txt'))).toBe(false);
    const ledger = readFileSync(join(ctx.stateDir, 'offload', 'ledger.jsonl'), 'utf8').trim().split('\n');
    expect(JSON.parse(ledger[0])).toMatchObject({ task: 'gen', input_tokens: 5, output_tokens: 8192 });
  }, SLOW);

  it('generate keeps an existing target when the answer is empty or refused, and logs the cost', async () => {
    for (const [label, body] of [['empty', message('  \n', 4, 1)], ['refused', message('partial', 4, 1, 'refusal')]]) {
      const ctx = await setup({ answers: [{ status: 200, body }] });
      writeFileSync(join(ctx.project, 'tpl.txt'), 'x\n');
      writeFileSync(join(ctx.project, 'out.txt'), 'KEEP\n');
      const { code, answer } = await run(ctx, { task: 'gen', text: 'spec', files: ['tpl.txt'], target: 'out.txt' });
      expect(code, label).toBe(1);
      expect(answer.ok, label).toBe(false);
      expect(readFileSync(join(ctx.project, 'out.txt'), 'utf8'), label).toBe('KEEP\n');
      expect(readFileSync(join(ctx.stateDir, 'offload', 'ledger.jsonl'), 'utf8'), label).toContain('"output_tokens":1');
    }
  }, SLOW);

  it('generate keeps the mode of an existing target', async () => {
    const ctx = await setup({ answers: [{ status: 200, body: message('new\n', 3, 1) }] });
    writeFileSync(join(ctx.project, 'tpl.txt'), 'x\n');
    writeFileSync(join(ctx.project, 'run.sh'), 'old\n');
    chmodSync(join(ctx.project, 'run.sh'), 0o755);
    const { code } = await run(ctx, { task: 'gen', text: 'spec', files: ['tpl.txt'], target: 'run.sh' });
    expect(code).toBe(0);
    expect(readFileSync(join(ctx.project, 'run.sh'), 'utf8')).toBe('new\n');
    expect(statSync(join(ctx.project, 'run.sh')).mode & 0o777).toBe(0o755);
  }, SLOW);

  it('generate replaces a link at the target name and leaves the file it pointed to untouched', async () => {
    const ctx = await setup({ answers: [{ status: 200, body: message('fresh\n', 3, 1) }] });
    writeFileSync(join(ctx.project, 'tpl.txt'), 'x\n');
    const outside = join(ctx.project, '..', 'kept.txt');
    writeFileSync(outside, 'KEEP\n');
    symlinkSync(outside, join(ctx.project, 'out.txt'));
    const { code } = await run(ctx, { task: 'gen', text: 'spec', files: ['tpl.txt'], target: 'out.txt' });
    expect(code).toBe(0);
    expect(readFileSync(outside, 'utf8')).toBe('KEEP\n');
    expect(lstatSync(join(ctx.project, 'out.txt')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(ctx.project, 'out.txt'), 'utf8')).toBe('fresh\n');
  }, SLOW);

  it('refuses a target whose directory or name is a forbidden component or key name in any case, or behind a link, with no provider call', async () => {
    const ctx = await setup();
    writeFileSync(join(ctx.project, 'tpl.txt'), 'x\n');
    mkdirSync(join(ctx.project, '.claude'), { recursive: true });
    mkdirSync(join(ctx.project, '.Claude'), { recursive: true });
    mkdirSync(join(ctx.project, '.GIT'), { recursive: true });
    symlinkSync(join(ctx.project, '.claude'), join(ctx.project, 'cfg'));
    for (const target of ['.Claude/settings.local.json', '.GIT/config', '.ENV', 'cfg/settings.json']) {
      const { code, answer } = await run(ctx, { task: 'gen', text: 'spec', files: ['tpl.txt'], target });
      expect(code, target).toBe(2);
      expect(answer.ok, target).toBe(false);
    }
    expect(existsSync(join(ctx.project, '.claude', 'settings.json'))).toBe(false);
    expect(existsSync(join(ctx.project, '.ENV'))).toBe(false);
    expect(ctx.provider.requests).toHaveLength(0);
  }, SLOW);
});
