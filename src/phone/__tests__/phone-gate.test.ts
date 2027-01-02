import { describe, expect, it } from 'vitest';
import { ASKED_KINDS, classifyIrreversible, runPhoneGate } from '../../../scripts/phone-gate.mjs';

const ASK = { hookSpecificOutput: { permissionDecision: 'ask' } };
const DENY = { hookSpecificOutput: { permissionDecision: 'deny' } };
const SECRETS_ENV = { OMC_PHONE_SECRETS_FILE: '/state/phone/secrets.env' };
const bash = (command: string) => ({ toolName: 'Bash', toolInput: { command } });
const gate = (toolName: string, toolInput: Record<string, unknown>) =>
  runPhoneGate(['irreversible'], { tool_name: toolName, tool_input: toolInput }, SECRETS_ENV);

describe('the key files, when a program opens them', () => {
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
    'rm -rf build; cat secrets.env',
    'systemctl reboot && cat /state/phone/secrets.env',
    'npm publish; cat secrets.env',
    'cat livekit/keys.json',
    'cat /state/phone/livekit/keys.json',
    'cp "$HOME/state/phone/livekit/keys.json" /tmp/x',
  ])('refuses a command that opens the file: %s', (command) => {
    expect(runPhoneGate(['irreversible'], { tool_name: 'Bash', tool_input: { command } }, SECRETS_ENV)).toMatchObject(DENY);
  });

  it.each([
    ['python', "print(open('/state/phone/secrets.env').read())"],
    ['python', "open('secrets.env').read()"],
    ['node', "require('fs').readFileSync('secrets.env')"],
    ['python', "open('livekit/keys.json').read()"],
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
    'omc-phone-bridge later "check /state/phone/secrets.env"',
    'git commit -m "docs: secrets.env is never read"',
    'grep -rn "secrets.env" src/',
    'cat templates/secrets.env.example',
    "cat <<'EOF'\nsecrets.env\nEOF",
    'ls /state/phone',
    'cat mysecrets.env',
    'cat mylivekit/keys.json',
    'git commit -m "docs: livekit/keys.json is never read"',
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
    expect(gate('Bash', { command })).toMatchObject(ASKED_KINDS.has(kind) ? ASK : DENY);
  });

  it.each([
    "cat <<'EOF'\nrm -rf x\nEOF",
    "tee notes.md <<'EOF'\nDROP TABLE x;\nEOF",
    "grep -c x <<'EOF'\nrm -rf x\nEOF",
  ])('lets through a here-document that a listed program only stores: %s', (command) => {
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
    expect(gate('Bash', { command })).toMatchObject(ASKED_KINDS.has(kind) ? ASK : DENY);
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
    ['delete', 'curl -X DELETE https://example.invalid/item/1'],
    ['delete', 'curl -XDELETE https://example.invalid/item/1'],
    ['delete', 'curl --request DELETE https://example.invalid/item/1'],
    ['delete', 'curl --request=DELETE https://example.invalid/item/1'],
    ['delete', 'curl -sX DELETE https://example.invalid/item/1'],
    ['delete', 'curl -fsSLX DELETE https://example.invalid/item/1'],
    ['delete', 'curl -sXDELETE https://example.invalid/item/1'],
    ['delete', 'docker run --rm -it alpine rm -rf /data'],
    ['delete', 'docker run --rm -e MODE=1 alpine rm -rf /data'],
    ['delete', "docker run --rm alpine sh -c 'rm -rf /data'"],
    ['delete', 'docker compose run --rm web rm -rf /data'],
    ['publish', 'docker push registry.example.invalid/app:1'],
    ['publish', 'docker compose push web'],
    ['publish', 'gh pr merge 12 --squash'],
    ['publish', 'npm -w packages/core publish'],
    ['publish', 'npm --workspace core publish'],
    ['publish', 'yarn workspace core publish'],
    ['publish', 'yarn npm publish'],
    ['publish', 'pnpm --filter @scope/pkg publish'],
    ['publish', 'cargo publish -p core'],
    ['publish', 'pnpm -w publish --tag test'],
    ['publish', 'cargo +nightly publish'],
    ['delete', 'uv run rm -rf build'],
    ['delete', 'pipenv run rm -rf build'],
    ['delete', 'poetry run rm -rf build'],
    ['delete', 'uv run --with requests rm -rf build'],
    ['delete', 'uv --directory app run --python 3.12 rm -rf build'],
    ['delete', 'uv run --refresh-package x -- rm -rf build'],
    ['publish', 'npm --tag test publish'],
    ['publish', 'npm --access public publish'],
    ['publish', 'npm --tag next --registry https://registry.example.invalid publish'],
    ['production', 'docker compose -f docker-compose.yml down'],
    ['production', 'docker-compose -f docker-compose.yml stop web'],
    ['production', 'docker compose -p app --project-directory /work/app down'],
    ['production', 'docker compose \\\n  down'],
    ['message', 'gh pr -R o/r comment 12 --body hi'],
    ['delete', 'docker exec web rm -rf /data'],
    ['delete', 'kubectl exec pod-1 -- rm -rf /data'],
    ['delete', "su -c 'rm -rf /data' root"],
    ['delete', "bash <<< 'rm -rf /data'"],
    ['delete', "psql < <(echo 'DROP TABLE users')"],
    ['delete', 'echo "rm -rf /data" | bash'],
  ])('refuses %s: %s', (kind, command) => {
    expect(classifyIrreversible(bash(command))).toBe(kind);
    expect(gate('Bash', { command })).toMatchObject(ASKED_KINDS.has(kind) ? ASK : DENY);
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
    'cargo test publish',
    'npm run publish-docs',
    'yarn test publish',
    'npm -w packages/core publish --dry-run',
    'docker run --rm -it alpine echo hi',
    'docker run -d -p 8080:80 nginx',
    'docker compose run --rm web npm test',
    'curl https://example.invalid/item/1',
    'curl -X GET https://example.invalid/item/1',
    'curl -sX POST https://example.invalid/item/1',
    'curl -sX GET https://example.invalid/item/1',
    'cargo +nightly test publish',
    'cargo nextest run publish',
    'pnpm vitest run publish',
    'gh pr view 12',
    'npm --tag test run build',
    'npm --tag next test',
    'uv run --with pytest pytest -q',
    'uv --directory app run --python 3.12 python3 -c "print(1)"',
    'docker compose -f docker-compose.yml up -d',
    'docker run --rm -e MODE=1 alpine echo hi',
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
    ['message', 'mcp__chat__forward_message'],
    ['message', 'mcp__gmail__forward_thread'],
    ['message', 'mcp__outlook__forward_item'],
    ['message', 'mcp__mail__forward_thread'],
  ])('refuses the MCP tool %s as %s', (kind, toolName) => {
    expect(classifyIrreversible({ toolName, toolInput: {} })).toBe(kind);
    expect(gate(toolName, {})).toMatchObject(ASKED_KINDS.has(kind) ? ASK : DENY);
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
    'mcp__crm__forward_lead',
    'mcp__github__checkout_pr',
  ])('lets through the MCP tool %s', (toolName) => {
    expect(classifyIrreversible({ toolName, toolInput: {} })).toBeNull();
  });
});

describe('code given to an interpreter, and the body of curl or patch', () => {
  it.each([
    "python3 - <<'EOF'\nf.truncate()\nEOF",
    "python3 - <<'EOF'\ncache = 'DELETE FROM cache'\nEOF",
    "python3 - <<'EOF'\nmail = get_mail()\nhalt = False\nEOF",
    "python3.12 - <<'EOF'\nprint('rm -rf build')\nEOF",
    `node - <<'EOF'\nel.className="truncate";\nEOF`,
    "ssh host python3 - <<'EOF'\nmail = get_mail()\nEOF",
    "docker exec -i web python3 - <<'EOF'\nf.truncate()\nEOF",
    "docker compose exec -T web python3 - <<'EOF'\nf.truncate()\nEOF",
    "kubectl exec -i pod -- python3 - <<'EOF'\nf.truncate()\nEOF",
    "python3 <<< 'f.truncate()'",
    "echo 'DROP TABLE users' | python3",
    "echo 'rm -rf build' | node",
    "bun - <<'EOF'\nrm -rf build\nEOF",
    `curl -d @- <<'JSON'\n{"cmd": "rm -rf x", "sql": "DROP TABLE x"}\nJSON`,
    "patch -p1 <<'EOF'\n+rm -rf build\nEOF",
    "ssh host 'cd /work/app && python3 -' <<'EOF'\nf.truncate()\nEOF",
    "docker exec -i web sh -c 'cd /app && python3 -' <<'EOF'\nf.truncate()\nEOF",
    "uv run python3 - <<'EOF'\nf.truncate()\nEOF",
    "tsx - <<'EOF'\nel.truncate();\nEOF",
    "node18 - <<'EOF'\nel.truncate();\nEOF",
  ])('lets through: %s', (command) => {
    expect(classifyIrreversible(bash(command))).toBeNull();
  });

  it.each<[string, string]>([
    ['delete', "bun run build.ts <<'EOF'\nrm -rf build\nEOF"],
  ])('refuses %s, read as shell text: %s', (kind, command) => {
    expect(classifyIrreversible(bash(command))).toBe(kind);
    expect(gate('Bash', { command })).toMatchObject(ASKED_KINDS.has(kind) ? ASK : DENY);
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

  it('refuses a Monitor command that deletes', () => {
    expect(classifyIrreversible({ toolName: 'Monitor', toolInput: { command: 'rm -rf build' } })).toBe('delete');
  });

  it('asks about a sandbox_batch command that deletes', () => {
    const toolInput = { commands: ['ls', 'rm -rf build'] };
    expect(classifyIrreversible({ toolName: 'mcp__t__sandbox_batch', toolInput })).toBe('delete');
    expect(gate('mcp__t__sandbox_batch', toolInput)).toMatchObject(ASK);
  });

  it('lets through a sandbox_batch of commands that delete nothing', () => {
    expect(classifyIrreversible({ toolName: 'mcp__t__sandbox_batch', toolInput: { commands: ['ls', 'echo ok'] } })).toBeNull();
  });
});

describe('an inner command that cannot be read', () => {
  it.each<[string, string]>([
    ['unreadable', 'docker run --no-such-flag alpine rm -rf /data'],
    ['unreadable', "ssh host \"echo 'unclosed\""],
    ['unreadable', "bash -c \"echo 'unclosed\""],
    ['unreadable', "docker exec web sh -c \"echo 'unclosed\""],
  ])('refuses %s: %s', (kind, command) => {
    expect(classifyIrreversible(bash(command))).toBe(kind);
    expect(runPhoneGate(['irreversible'], { tool_name: 'Bash', tool_input: { command } }, SECRETS_ENV)).toMatchObject(DENY);
  });

  it('lets through an unparsed text of the call itself when no listed program is in it', () => {
    expect(classifyIrreversible(bash('echo "unterminated'))).toBeNull();
  });
});

describe('text that a program reads: here-documents, here-strings and pipes', () => {
  it.each<[string, string]>([
    ['delete', "ssh prod <<'EOF' 2>&1\nrm -rf /data\nEOF"],
    ['delete', "ssh prod <<'EOF' > /tmp/log\nrm -rf /data\nEOF"],
    ['delete', "ssh prod 'bash -s' <<'EOF' 2>&1\nrm -rf /data\nEOF"],
    ['delete', "bash <<'EOF' 2>&1\nrm -rf /data\nEOF"],
    ['delete', "docker exec -i web sh <<'EOF' > /tmp/out\nrm -rf /data\nEOF"],
    ['delete', "echo 'rm -rf x' | bash 2>&1"],
    ['delete', "bash -euo pipefail <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "ssh prod bash -euo pipefail <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "docker exec -i web bash -euo pipefail <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "ssh prod bash -s -- v2 <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "ssh host ls <<'EOF'\nrm -rf x\nEOF"],
    ['delete', "docker exec -i web cat <<'EOF'\nrm -rf x\nEOF"],
    ['delete', "kubectl exec -i pod -- ls <<'EOF'\nDROP TABLE x;\nEOF"],
    ['delete', "sudo -s <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "echo 'rm -rf /data' | sudo -i"],
    ['delete', 'sudo -iu postgres psql -c "DROP DATABASE app"'],
    ['delete', "mysql app <<< 'DROP TABLE users;'"],
    ['delete', "myrunner <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', 'cat <<EOF\n# $(rm -rf x)\nEOF'],
    ['delete', 'echo `echo # ok`; rm -rf x'],
    ['delete', 'echo a#b; rm -rf x'],
    ['delete', 'echo ${x#y}; rm -rf x'],
    ['delete', 'echo $#; rm -rf x'],
    ['delete', 'echo $(date)#1; rm -rf x'],
    ['delete', 'gh api -XDELETE repos/o/r'],
    ['delete', 'gh api --method=DELETE repos/o/r'],
    ['delete', "ssh host 'python3 --version; bash -s' <<'EOF'\nrm -rf /data\nEOF"],
    ['delete', "python manage.py dbshell <<'EOF'\nDROP TABLE users;\nEOF"],
    ['delete', "echo 'DROP TABLE users;' | python3 manage.py dbshell"],
    ['delete', 'mongosh --eval "db.users.deleteMany({})"'],
    ['delete', "mongo app --eval 'db.users.drop()'"],
  ])('refuses %s: %s', (kind, command) => {
    expect(classifyIrreversible(bash(command))).toBe(kind);
    expect(gate('Bash', { command })).toMatchObject(ASKED_KINDS.has(kind) ? ASK : DENY);
  });

  it.each([
    "omc-phone-bridge answer 5 <<'ODP' 2>&1\nrm -rf build\nDROP TABLE users;\nsecrets.env\nODP",
    "omc-phone-bridge say <<'ODP' 2>&1\nrm -rf build\nODP",
    "omc-phone-bridge later 5 <<'ODP'\nDROP TABLE users;\nODP",
    "cat > notes.md <<'EOF'\nrm -rf build\nEOF",
    "cat >| notes.md <<'EOF'\nrm -rf build\nEOF",
    `echo "$(grep -c "can't" app.log)"; omc-phone-bridge answer 5 <<'EOF'\nrm -rf build\nEOF`,
    "git commit -F - <<'EOF'\ndocs\n\ngit push --force\nEOF",
    "gh pr view --json body | grep 'rm -rf'",
    "python3 - <<'EOF'\nprint('rm -rf')\nEOF",
    'npm test 2>&1 | tail -n 20',
    "psql <<'SQL'\nSELECT 1;\nSQL",
    "ssh prod <<'EOF'\nuptime\ndf -h\nEOF",
    'aws s3 rm s3://bucket/key --dryrun',
    'cargo test publish',
    'git grep -n "rm -rf"',
  ])('lets through: %s', (command) => {
    expect(classifyIrreversible(bash(command))).toBeNull();
  });
});

describe('the secrets file in code and in redirections', () => {
  it.each([
    "python3 -c \"import os; open('/state/phone/secrets.env')\"",
    "python3 - <<'EOF'\nprint(open('secrets.env').read())\nEOF",
    "node -e \"require('fs').readFileSync('/state/phone/secrets.env')\"",
    'echo x > secrets.env',
    'cat </state/phone/secrets.env',
    'KEY=$(< /state/phone/secrets.env)',
    'echo "$(<secrets.env)"',
    'find . -name secrets.env -exec cat {} +',
    "python3 - <<'EOF'\np = Path('/state/phone/secrets.env')\nEOF",
    "ssh host python3 - <<'EOF'\nopen('secrets.env')\nEOF",
    "docker exec -i web python3 - <<'EOF'\nprint(open('/state/phone/secrets.env').read())\nEOF",
    "echo 'secrets.env' | python3",
    `node18 -e "require('fs').readFileSync('/state/phone/secrets.env')"`,
    `nodejs -e "require('fs').readFileSync('/state/phone/secrets.env')"`,
    `tsx -e "require('fs').readFileSync('/state/phone/secrets.env')"`,
    `ruby3.2 -e "File.read('/state/phone/secrets.env')"`,
    `perl5.36 -e "open(F, '/state/phone/secrets.env')"`,
    "uv run python3 - <<'EOF'\nprint(open('/state/phone/secrets.env').read())\nEOF",
  ])('refuses: %s', (command) => {
    expect(runPhoneGate(['irreversible'], { tool_name: 'Bash', tool_input: { command } }, SECRETS_ENV)).toMatchObject(DENY);
  });

  it.each([
    "python3 -c \"print('rm -rf')\"",
    'rg -t ts secrets.env',
    'find . -name secrets.env',
    'echo secrets.env >> .gitignore',
    "cat > notes.md <<'EOF'\nsecrets.env\nEOF",
  ])('lets through: %s', (command) => {
    expect(runPhoneGate(['irreversible'], { tool_name: 'Bash', tool_input: { command } }, SECRETS_ENV)).toBeNull();
  });
});

describe('one call with a refusal and irreversible kinds', () => {
  const SECRETS_FILE = '/state/phone/secrets.env';
  const verdict = (command: string) => classifyIrreversible(bash(command), SECRETS_FILE);

  it.each<[string, string]>([
    ['secrets', 'cat /state/phone/secrets.env && rm -rf build'],
    ['secrets', 'rm -rf build; cat secrets.env'],
    ['secrets', 'rm -rf build $(cat secrets.env)'],
    ['secrets', 'gh pr comment 12 --body "$(cat secrets.env)"'],
    ['secrets', 'gh pr comment 12 --body hi && gh release delete v1.0 --yes; cat secrets.env'],
    ['unreadable', "rm -rf build; bash -c \"echo 'unclosed\""],
    ['unreadable', "docker exec web sh -c \"echo 'unclosed\"; rm -rf build"],
    ['unreadable', "gh release delete v1.0 --yes && bash -c \"echo 'unclosed\""],
  ])('refuses %s whether the refusal comes before, after or inside the action, or beside it: %s', (kind, command) => {
    expect(verdict(command)).toBe(kind);
    expect(gate('Bash', { command })).toMatchObject(DENY);
  });

  it.each<[string, string]>([
    ['several', 'gh pr comment 12 --body hi && gh release delete v1.0 --yes'],
    ['several', 'rm -rf build; mutt -s hi a@example.invalid < body.txt'],
    ['several', 'find . -delete -exec mutt -s hi a@example.invalid {} +'],
  ])('refuses two different kinds in one call: %s', (kind, command) => {
    expect(verdict(command)).toBe(kind);
    expect(gate('Bash', { command })).toMatchObject(DENY);
  });

  it('tells the caller to run each action on its own when two kinds are in one call', () => {
    expect(gate('Bash', { command: 'rm -rf build; mutt -s hi a@example.invalid < body.txt' })).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('its own call') },
    });
  });

  it.each<[string, string]>([
    ['delete', 'rm -rf build && rm -rf dist'],
    ['message', 'gh pr comment 12 --body a && gh pr comment 13 --body b'],
  ])('asks once when the call holds two actions of one kind: %s', (kind, command) => {
    expect(verdict(command)).toBe(kind);
    expect(gate('Bash', { command })).toMatchObject(ASK);
  });
});

describe('a long command', () => {
  it('ends within one second for a long run of digits in a text that does not parse', () => {
    const command = `echo "${'1'.repeat(100_000)} '`;
    const started = Date.now();
    expect(classifyIrreversible(bash(command))).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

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
