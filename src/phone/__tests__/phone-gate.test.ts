import { describe, expect, it } from 'vitest';
import { classifyIrreversible, runPhoneGate } from '../../../scripts/phone-gate.mjs';

const DENY = { hookSpecificOutput: { permissionDecision: 'deny' } };
const SECRETS_ENV = { OMC_PHONE_SECRETS_FILE: '/state/phone/secrets.env' };
const bash = (command: string) => ({ toolName: 'Bash', toolInput: { command } });
const gate = (toolName: string, toolInput: Record<string, unknown>) =>
  runPhoneGate(['irreversible'], { tool_name: toolName, tool_input: toolInput }, SECRETS_ENV);

describe('the secrets file, when a program opens it', () => {
  it.each([
    'cat /state/phone/secrets.env',
    'cat secrets.env',
    'cat < secrets.env',
    'head -1 <secrets.env',
    'cp "$HOME/state/phone/secrets.env" /tmp/x',
    'grep -rn token secrets.env',
    'git commit -F secrets.env',
    'bash -c "cat secrets.env"',
    "bash <<'EOF'\ncat secrets.env\nEOF",
    "ssh host 'cat secrets.env'",
  ])('refuses a command that opens the file: %s', (command) => {
    expect(runPhoneGate(['irreversible'], { tool_name: 'Bash', tool_input: { command } }, SECRETS_ENV)).toMatchObject(DENY);
  });

  it.each([
    ['python', "print(open('/state/phone/secrets.env').read())"],
    ['python', "open('secrets.env').read()"],
    ['node', "require('fs').readFileSync('secrets.env')"],
  ])('refuses %s sandbox code that names the file: %s', (language, code) => {
    expect(gate('mcp__t__sandbox_run', { language, code })).toMatchObject(DENY);
  });

  it('refuses the code of python_repl that names the file', () => {
    expect(gate('mcp__t__python_repl', { code: "open('secrets.env')" })).toMatchObject(DENY);
  });

  it.each([
    "omc-phone-bridge answer 5 <<'ODP'\nI did not read secrets.env; the owner can check it.\nODP",
    'omc-phone-bridge say "The file secrets.env stays closed."',
    'omc-phone-bridge later 5 "look at secrets.env tomorrow"',
    'git commit -m "docs: secrets.env is never read"',
    'grep -rn "secrets.env" src/',
    'cat templates/secrets.env.example',
    "cat <<'EOF'\nsecrets.env\nEOF",
    'ls /state/phone',
    'cat mysecrets.env',
  ])('lets through a command that only names the file in its text: %s', (command) => {
    expect(runPhoneGate(['irreversible'], { tool_name: 'Bash', tool_input: { command } }, SECRETS_ENV)).toBeNull();
  });

  it('lets through the name of the file in the description of a call', () => {
    const input = { tool_name: 'Bash', tool_input: { command: 'ls', description: 'read secrets.env' } };
    expect(runPhoneGate(['irreversible'], input, SECRETS_ENV)).toBeNull();
  });

  it.each([
    ['python', 'print("templates/secrets.env.example")'],
    ['node', 'console.log("secrets.env.example")'],
  ])('lets through %s sandbox code that names another file: %s', (language, code) => {
    expect(gate('mcp__t__sandbox_run', { language, code })).toBeNull();
  });
});

describe('a remote shell or a database client that reads standard input', () => {
  it.each<[string, string]>([
    ['production', "ssh prod <<'EOF'\ndocker compose down\nEOF"],
    ['delete', "ssh prod <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "docker exec -i web sh <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "docker compose exec -T db psql -U app <<'SQL'\nDROP TABLE users;\nSQL"],
    ['delete', "echo 'DROP TABLE users;' | docker exec -i db psql"],
    ['delete', "kubectl exec -i pod -- sh <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "su - root <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "docker exec -i db psql <<'SQL'\nDELETE FROM users;\nSQL"],
    ['delete', "echo 'db.dropDatabase()' | mongosh"],
    ['delete', "ssh host -- 'rm -rf x'"],
    ['production', 'ssh host -- docker compose down'],
  ])('refuses %s: %s', (kind, command) => {
    expect(classifyIrreversible(bash(command))).toBe(kind);
  });

  it.each([
    "ssh host ls <<'EOF'\nrm -rf x\nEOF",
    "docker exec -i web cat <<'EOF'\nrm -rf x\nEOF",
    "kubectl exec -i pod -- ls <<'EOF'\nDROP TABLE x;\nEOF",
  ])('lets through a here-document that the remote command does not read: %s', (command) => {
    expect(classifyIrreversible(bash(command))).toBeNull();
  });
});

describe('comments', () => {
  it.each<[string, string]>([
    ['delete', "# let's clean the build\nrm -rf build\n# that's all"],
    ['delete', '# cat <<EOF\nrm -rf x'],
    ['delete', "bash <<'EOF'\n# x\nrm -rf build\nEOF"],
    ['delete', 'echo ok # x\nrm -rf x'],
  ])('refuses the command after a comment: %s', (kind, command) => {
    expect(classifyIrreversible(bash(command))).toBe(kind);
  });

  it.each([
    'echo a#b',
    'echo ${x#y}',
    'echo $#',
    'echo "# rm -rf x"',
    "echo '# rm -rf x'",
    'echo ok # rm -rf build',
    'echo ok;# rm -rf build',
    'echo $(# rm -rf x\n)',
    'echo ok # $(rm -rf x)',
    "omc-phone-bridge answer 5 <<'ODP'\n# rm -rf x\nODP",
  ])('lets through a # that is no comment, or a comment: %s', (command) => {
    expect(classifyIrreversible(bash(command))).toBeNull();
  });
});

describe('ordinary irreversible commands', () => {
  it.each<[string, string]>([
    ['production', 'systemctl reboot'],
    ['production', 'systemctl poweroff'],
    ['production', 'systemctl halt'],
    ['production', 'systemctl kill nginx'],
    ['production', 'systemctl try-restart nginx'],
    ['production', 'systemctl reload-or-restart nginx'],
    ['production', 'systemctl mask nginx'],
    ['production', 'poweroff'],
    ['production', 'halt'],
    ['delete', 'dropdb app'],
    ['production', 'docker kill web'],
    ['production', 'docker compose kill web'],
    ['delete', 'docker system prune -f'],
    ['delete', 'docker volume prune'],
    ['delete', 'docker container prune'],
    ['delete', 'docker image prune -a'],
    ['production', 'pm2 stop app'],
    ['production', 'pm2 restart app'],
    ['production', 'pm2 delete app'],
    ['production', 'helm uninstall release'],
    ['production', 'helm delete release'],
    ['production', 'kubectl drain node-1 --ignore-daemonsets'],
    ['production', 'kubectl scale deployment/web --replicas=0'],
    ['production', 'kubectl scale --replicas 0 deployment/web'],
    ['delete', 'redis-cli FLUSHALL'],
    ['delete', 'redis-cli -n 1 flushdb'],
    ['delete', 'mongosh --eval "db.dropDatabase()"'],
    ['delete', "mongo app --eval 'db.dropDatabase()'"],
    ['delete', 'psql -c "DELETE FROM users"'],
    ['delete', 'mysql -e "delete from t"'],
    ['delete', 'aws s3 rm s3://bucket/key'],
    ['delete', 'aws s3 rb s3://bucket'],
    ['delete', 'gh release delete v1.0 --yes'],
    ['delete', 'gh api -X DELETE repos/o/r/issues/1'],
    ['delete', 'gh api --method DELETE repos/o/r'],
    ['publish', 'pnpm publish'],
    ['publish', 'yarn publish'],
    ['publish', 'bun publish'],
    ['publish', 'cargo publish'],
    ['message', 'msmtp -t < mail.txt'],
    ['message', 'mutt -s "Hi" a@example.com < body.txt'],
  ])('refuses %s: %s', (kind, command) => {
    expect(classifyIrreversible(bash(command))).toBe(kind);
  });

  it.each([
    'systemctl status nginx',
    'redis-cli GET key',
    'docker system df',
    'aws s3 ls s3://bucket',
    'gh api repos/o/r',
    'gh api -X GET repos/o/r',
    'npm publish --dry-run',
    'pnpm publish --dry-run',
    'cargo publish --dry-run',
    'git clean -n',
    'git clean --dry-run -fd',
    'git clean -nfd',
    'command -v mail',
    'command -V mail',
    'kubectl scale deployment/web --replicas=2',
    'pm2 list',
    'helm list',
    'mongosh --eval "db.stats()"',
  ])('lets through: %s', (command) => {
    expect(classifyIrreversible(bash(command))).toBeNull();
  });

  it('still refuses a command after command -v', () => {
    expect(classifyIrreversible(bash('command -v mail && rm -rf build'))).toBe('delete');
    expect(classifyIrreversible(bash('command rm -rf build'))).toBe('delete');
  });
});

describe('MCP tools', () => {
  it.each<[string, string]>([
    ['payment', 'mcp__shop__complete_checkout'],
    ['payment', 'mcp__bank__refund_charge'],
    ['payment', 'mcp__bank__pay_invoice'],
    ['message', 'mcp__mail__forward_email'],
    ['message', 'mcp__github__add_comment'],
    ['message', 'mcp__github__create_review'],
  ])('refuses the MCP tool %s as %s', (kind, toolName) => {
    expect(classifyIrreversible({ toolName, toolInput: {} })).toBe(kind);
  });

  it.each([
    'mcp__shop__list_payments',
    'mcp__shop__retrieve_payment_intent',
    'mcp__shop__get_payment',
    'mcp__shop__search_payments',
    'mcp__bank__read_payment',
    'mcp__git__git_checkout',
    'mcp__branch__branch_checkout',
    'mcp__github__add_label',
  ])('lets through the MCP tool %s', (toolName) => {
    expect(classifyIrreversible({ toolName, toolInput: {} })).toBeNull();
  });
});

describe('sandbox code and monitors', () => {
  it.each([
    ['python', 'rm -rf build'],
    ['node', 'rm -rf build'],
  ])('lets through the %s code of sandbox_run as text: %s', (language, code) => {
    expect(classifyIrreversible({ toolName: 'mcp__t__sandbox_run', toolInput: { language, code } })).toBeNull();
  });

  it('lets through the code of python_repl as text', () => {
    expect(classifyIrreversible({ toolName: 'mcp__t__python_repl', toolInput: { code: 'rm -rf build' } })).toBeNull();
  });

  it('lets through a Monitor call that has no command', () => {
    expect(classifyIrreversible({ toolName: 'Monitor', toolInput: { ws: 'wss://example.invalid/feed' } })).toBeNull();
  });

  it('refuses a Monitor command that stops a service', () => {
    expect(classifyIrreversible({ toolName: 'Monitor', toolInput: { command: 'systemctl stop nginx' } })).toBe('production');
  });
});

describe('a long command', () => {
  it('ends within one second for a command of 200 kB', () => {
    const flags = `bash -${'c'.repeat(100_000)}!`;
    const lines = "echo a#b ${x#y} $# 'q' \"r\" # it's\n".repeat(3_000);
    const command = `${flags}\n${lines}`;
    expect(command.length).toBeGreaterThanOrEqual(200_000);
    const started = Date.now();
    const kind = classifyIrreversible(bash(command));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(kind).toBeNull();
  });
});
