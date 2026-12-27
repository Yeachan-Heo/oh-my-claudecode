/**
 * scripts/lib/jev-state-mask.mjs: the options of a command line that carry a credential (CREDENTIAL_OPTIONS), in every way they can
 * be written, as text, as an array of arguments and as an array of arguments with a window. One grid, built from the table: a row
 * that is added to the table is tested in all its forms, and the expected result of each cell is written out.
 */
import process from 'node:process';
import { describe, expect, it } from 'vitest';

import { CREDENTIAL_OPTIONS, PROGRAMS, WINDOW_MARGIN, maskJevState } from '../../scripts/lib/jev-state-mask.mjs';

const SECRET = 'hunter2zzQ';
const MAX = 200;
const asText = (value, options) => maskJevState({ t: value }, options).t;
const asArgv = (value, options) => maskJevState({ argv: value }, options).argv;

// One row for every name and every letter of the table: [the option as written, its row]
const rows = CREDENTIAL_OPTIONS.flatMap((option) => (option.names ?? [option.letter]).map((name) => ({
  opt: option.names ? `--${name}` : `-${name}`,
  long: Boolean(option.names),
  kind: option.value,
  flags: option.flags ?? '',
  letter: option.letter,
  program: option.program,
  // the commands the option counts after: every program of its kind, or a command that is no program at all
  commands: option.program ? PROGRAMS[option.program] : ['tool'],
})));

// what a value becomes: `name:password` keeps its name, any other value goes whole
const valueOf = (row, spaced) => (row.kind === 'user' ? `u:${spaced ? 'a ' : ''}${SECRET}` : `${spaced ? 'a ' : ''}${SECRET}`);
const maskedOf = (row) => (row.kind === 'user' ? 'u:***' : '***');

/**
 * The forms of one option: [name, text, text after the mask, array of arguments, array after the mask]. The words of the text and
 * the elements of the array say the same thing, as a shell would split it, and the text ends with a word that no rule touches.
 */
function formsOf(row) {
  const { opt, kind, flags, letter } = row;
  const plain = valueOf(row, false);
  const spaced = valueOf(row, true);
  const masked = maskedOf(row);
  const forms = [];
  const add = (name, text, textMasked, args, argsMasked) => forms.push({ name, text, textMasked, args, argsMasked });
  // a quoted value keeps its quotes when its password is only part of it (a name stays), and goes whole when it is all of it
  const quoted = (quote) => (kind === 'user' ? `${quote}${masked}${quote}` : '***');
  if (row.long) {
    add('apart', `${opt} ${plain}`, `${opt} ${masked}`, [opt, plain], [opt, masked]);
    add('with =', `${opt}=${plain}`, `${opt}=${masked}`, [`${opt}=${plain}`], [`${opt}=${masked}`]);
    add('in capitals, apart', `${opt.toUpperCase()} ${plain}`, `${opt.toUpperCase()} ${masked}`, [opt.toUpperCase(), plain], [opt.toUpperCase(), masked]);
    add('in capitals, with =', `${opt.toUpperCase()}=${plain}`, `${opt.toUpperCase()}=${masked}`, [`${opt.toUpperCase()}=${plain}`], [`${opt.toUpperCase()}=${masked}`]);
    add('value in single quotes', `${opt} '${spaced}'`, `${opt} ${quoted("'")}`, [opt, spaced], [opt, masked]);
    add('value in double quotes after =', `${opt}="${spaced}"`, `${opt}=${quoted('"')}`, [`${opt}=${spaced}`], [`${opt}=${masked}`]);
    add('the whole option in quotes', `"${opt}=${spaced}"`, `"${opt}=${masked}"`, [`${opt}=${spaced}`], [`${opt}=${masked}`]);
    add('every word in quotes', `'${opt}' '${plain}'`, `'${opt}' ${quoted("'")}`, [opt, plain], [opt, masked]);
    add('after --', `-- ${opt} ${plain}`, `-- ${opt} ${masked}`, ['--', opt, plain], ['--', opt, masked]);
    add('a backslash before a space', `${opt} ${spaced.replace(' ', '\\ ')}`, `${opt} ${masked}`, [opt, spaced], [opt, masked]);
  } else {
    // a short option that is stuck to its value or has an = in front of it has the credential from the letter on
    const stuck = kind === 'user' ? (value) => `${opt}${value}` : () => `${opt}***`;
    add('apart', `${opt} ${plain}`, `${opt} ${masked}`, [opt, plain], [opt, masked]);
    add('stuck', `${opt}${plain}`, `${opt}${masked}`, [`${opt}${plain}`], [`${opt}${masked}`]);
    add('with =', `${opt}=${plain}`, stuck(`=${masked}`), [`${opt}=${plain}`], [stuck(`=${masked}`)]);
    if (flags) {
      const cluster = `-${flags.slice(0, 3)}${letter}`;
      add('last in a cluster of flags, apart', `${cluster} ${plain}`, `${cluster} ${masked}`, [cluster, plain], [cluster, masked]);
      add('last in a cluster of flags, stuck', `${cluster}${plain}`, `${cluster}${masked}`, [`${cluster}${plain}`], [`${cluster}${masked}`]);
    }
    add('value in single quotes, apart', `${opt} '${spaced}'`, `${opt} ${quoted("'")}`, [opt, spaced], [opt, masked]);
    add('value in single quotes, stuck', `${opt}'${spaced}'`, kind === 'user' ? `${opt}${quoted("'")}` : `${opt}***`, [`${opt}${spaced}`], [`${opt}${masked}`]);
    add('value in double quotes, stuck', `${opt}"${spaced}"`, kind === 'user' ? `${opt}${quoted('"')}` : `${opt}***`, [`${opt}${spaced}`], [`${opt}${masked}`]);
    add('the whole option in quotes', `"${opt}${spaced}"`, `"${opt}${masked}"`, [`${opt}${spaced}`], [`${opt}${masked}`]);
    add('every word in quotes', `'${opt}' '${plain}'`, `'${opt}' ${quoted("'")}`, [opt, plain], [opt, masked]);
    add('after --', `-- ${opt} ${plain}`, `-- ${opt} ${masked}`, ['--', opt, plain], ['--', opt, masked]);
    add('a backslash before a space', `${opt} ${spaced.replace(' ', '\\ ')}`, `${opt} ${masked}`, [opt, spaced], [opt, masked]);
  }
  return forms;
}

// the text and the array of one command with the option: `prefix` words, the form, a last word
const textOf = (command, form) => `${command} ${form.text} tail`;
const textMaskedOf = (command, form) => `${command} ${form.textMasked} tail`;
const argvOf = (command, form, args) => [command, ...args, 'tail'];

describe('maskJevState: the options of a command line that carry a credential, by the table', () => {
  it('has the rows it says it has', () => {
    expect(rows.map((row) => row.opt)).toEqual([
      '--password', '--passwd', '--pass', '--token', '--secret', '--api-key', '--apikey', '--access-token', '--auth-token', '--client-secret', '--http-password', '--ftp-password', '--proxy-password', '--oauth2-bearer', '--cookie',
      '--user', '--proxy-user', '-u', '-U', '-b', '-p', '-a',
    ]);
    expect(Object.keys(PROGRAMS)).toEqual(['password', 'curl', 'redis-cli']);
    expect(PROGRAMS.password).toEqual(['mysql', 'mysqldump', 'mysqladmin', 'mariadb', 'sshpass']);
  });

  describe.each(rows.map((row) => [row.opt, row]))('%s', (_opt, row) => {
    const forms = formsOf(row);

    it('is masked in every form, as text, as an array and as an array with a window, with the result written out', () => {
      let cells = 0;
      for (const command of row.commands) {
        for (const form of forms) {
          const label = `${command} ${form.name}: ${textOf(command, form)}`;
          expect(asText(textOf(command, form)), `${label} (text)`).toBe(textMaskedOf(command, form));
          expect(asText(textOf(command, form), { maxChars: MAX }), `${label} (text, window)`).toBe(textMaskedOf(command, form));
          expect(asArgv(argvOf(command, form, form.args)), `${label} (array)`).toEqual(argvOf(command, form, form.argsMasked));
          expect(asArgv(argvOf(command, form, form.args), { maxChars: MAX }), `${label} (array, window)`).toEqual(argvOf(command, form, form.argsMasked));
          // a second pass changes nothing
          expect(asText(textMaskedOf(command, form)), `${label} (second pass, text)`).toBe(textMaskedOf(command, form));
          expect(asArgv(argvOf(command, form, form.argsMasked)), `${label} (second pass, array)`).toEqual(argvOf(command, form, form.argsMasked));
          cells++;
        }
      }
      expect(cells).toBe(row.commands.length * forms.length);
    });

    it('shows no more with a window than without one: the option at every distance from the edge of the window, and after a long argument', () => {
      const command = row.commands[0];
      for (const form of forms) {
        const reference = asText(textOf(command, form));
        expect(reference, `${form.name}: the reference hides it`).not.toContain(SECRET);
        for (let offset = MAX - 60; offset <= MAX + WINDOW_MARGIN + 60; offset += 12) {
          const input = `${'w '.repeat(Math.ceil(offset / 2)).slice(0, offset)}; ${textOf(command, form)} ${'w '.repeat(300)}`;
          // a command ends at the `;`, so the program is named again in this one
          const inCommand = `${'w '.repeat(Math.ceil(offset / 2)).slice(0, offset)}\n${textOf(command, form)} ${'w '.repeat(300)}`;
          for (const text of [input, inCommand]) {
            const sent = asText(text, { maxChars: MAX }).slice(0, MAX);
            expect(sent, `${form.name} at ${offset}`).not.toContain('hunte');
          }
        }
        // the elements of the array before it are longer than the window; what is sent of each is its first MAX characters
        for (const length of [MAX - 1, MAX + 1, MAX + WINDOW_MARGIN + 1, 100_000]) {
          const array = [command, 'z'.repeat(length), ...form.args, 'tail'];
          const sent = asArgv(array, { maxChars: MAX }).map((item) => item.slice(0, MAX));
          expect(JSON.stringify(sent), `${form.name} after an argument of ${length}`).not.toContain('hunte');
          const withoutWindow = JSON.stringify(asArgv(array));
          expect(withoutWindow, `${form.name} the reference`).not.toContain(SECRET);
        }
      }
    });

    it('leaves alone what is not the option: another case of a short letter, a longer name, a value that has no password', () => {
      const command = row.commands[0];
      const plain = valueOf(row, false);
      const stays = [];
      if (row.long) {
        stays.push([`${row.opt}-file`, plain], [`${row.opt}x`, plain]);
      } else {
        const swapped = row.letter === row.letter.toLowerCase() ? row.letter.toUpperCase() : row.letter.toLowerCase();
        // the other case is no option, unless it is one of the table (-u and -U)
        if (!CREDENTIAL_OPTIONS.some((option) => option.letter === swapped)) stays.push([`-${swapped}`, plain]);
      }
      if (row.kind === 'user') stays.push([row.opt, 'root'], [row.opt, 'u:']);
      for (const [word, value] of stays) {
        const sameText = `${command} ${word} ${value} tail`;
        expect(asText(sameText), `text: ${sameText}`).toBe(sameText);
        expect(asArgv([command, word, value, 'tail']), `array: ${sameText}`).toEqual([command, word, value, 'tail']);
      }
      if (row.kind === 'user') {
        const stuck = row.long ? `${row.opt}=root` : `${row.opt}root`;
        expect(asText(`${command} ${stuck} tail`)).toBe(`${command} ${stuck} tail`);
        expect(asArgv([command, stuck, 'tail'])).toEqual([command, stuck, 'tail']);
      }
    });

    if (row.program) {
      it(`counts only after a program of its kind (${row.commands.join(', ')}): not without one, not before it, not in an earlier command`, () => {
        const plain = valueOf(row, false);
        const program = row.commands[0];
        const word = `${row.opt} ${plain}`;
        const same = (text) => expect(asText(text), text).toBe(text);
        same(`tool ${word} tail`);
        same(`${word} ${program} tail`);
        for (const end of [';', '&&', '|', '\n', ' | tee x;', '&']) same(`${program} -x${end} tool ${word} tail`);
        expect(asArgv(['tool', row.opt, plain, 'tail'])).toEqual(['tool', row.opt, plain, 'tail']);
        expect(asArgv([row.opt, plain, program, 'tail'])).toEqual([row.opt, plain, program, 'tail']);
        // a separator inside quotes does not end the command, and a program inside quotes counts
        expect(asText(`${program} -e "a; b" ${word} tail`)).toBe(`${program} -e "a; b" ${row.opt} ${maskedOf(row)} tail`);
        expect(asText(`sh -c "${program} ${word}"`)).toBe(`sh -c "${program} ${row.opt} ${maskedOf(row)}"`);
      });
    }
  });
});

describe('maskJevState: the decisions of the table, one by one', () => {
  it.each([
    // the exact input of the finding
    [`curl -uuser:${SECRET}`, 'curl -uuser:***'],
    // a program path with escaped whitespace keeps its program event
    [`/opt/my\\ tools/curl -U user:${SECRET}`, '/opt/my\\ tools/curl -U user:***'],
    [`/opt/my\\ tools/mysql -p ${SECRET} db`, '/opt/my\\ tools/mysql -p *** db'],
    [`/opt/my\\ tools/redis-cli -a ${SECRET} ping`, '/opt/my\\ tools/redis-cli -a *** ping'],
    // a masked -p value ends at an unquoted command boundary, so the next program keeps its credential masked
    [`docker login -p firstpw;redis-cli -a ${SECRET}`, 'docker login -p ***;redis-cli -a ***'],
    [`docker login -p firstpw&&redis-cli -a ${SECRET}`, 'docker login -p ***&&redis-cli -a ***'],
    [`docker login -p firstpw|redis-cli -a ${SECRET}`, 'docker login -p ***|redis-cli -a ***'],
    [`mysql -p firstpw;redis-cli -a ${SECRET}`, 'mysql -p ***;redis-cli -a ***'],
    // a program inside a quoted script is recorded at its own position, not at the start of the script
    [`bash -c 'time -p redis-cli -a ${SECRET}; mysql --version'`, `bash -c 'time -p redis-cli -a ***; mysql --version'`],
    // a command boundary inside a quoted script ends the login scope, and every program occurrence in a quoted word counts
    [`bash -c 'docker login --help; time -p redis-cli -a ${SECRET}'`, `bash -c 'docker login --help; time -p redis-cli -a ***'`],
    // a command substitution inside a quoted script is its own command scope
    [`bash -c 'command $(docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`, `bash -c 'command $(docker login --help >/dev/null) -p redis-cli -a ***'`],
    // a process substitution inside a quoted script is its own command scope
    [`bash -c 'command < <(docker login --help) -p redis-cli -a ${SECRET}'`, `bash -c 'command < <(docker login --help) -p redis-cli -a ***'`],
    // a serialized newline ends the command scope
    [`{"command":"docker login --help\\ntime -p redis-cli -a ${SECRET}"}`, `{"command":"docker login --help\\ntime -p redis-cli -a ***"}`],
    // an escaped substitution opener in a double-quoted wrapper is a substitution of the inner shell
    [`bash -c "command \\$(docker login --help >/dev/null) -p redis-cli -a ${SECRET}"`, `bash -c "command \\$(docker login --help >/dev/null) -p redis-cli -a ***"`],
    // a comment in a substitution does not close it early
    [`bash -c $'command $(# check)\\ndocker login --help >/dev/null) -p redis-cli -a ${SECRET}'`, `bash -c $'command $(# check)\\ndocker login --help >/dev/null) -p redis-cli -a ***'`],
    // an escaped backtick closer ends the substitution scope
    ['bash -c "curl \\`printf https://example.com\\` -U user:' + SECRET + '"', 'bash -c "curl \\`printf https://example.com\\` -U user:***"'],
    // a parameter expansion inside a substitution does not close it early
    [`bash -c 'command $(: \${x:-)}; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`, `bash -c 'command $(: \${x:-)}; docker login --help >/dev/null) -p redis-cli -a ***'`],
    // a heredoc body does not take part in balancing substitution parentheses
    [`bash -c $'curl $(cat <<EOF\\nhttps://example.com/(\\nEOF\\n) -U user:${SECRET}'`, `bash -c $'curl $(cat <<EOF\\nhttps://example.com/(\\nEOF\\n) -U user:***'`],
    // a case pattern delimiter does not close the substitution
    [`bash -c 'command $(case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`, `bash -c 'command $(case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ***'`],
    // nested escaped backticks inside a raw backtick substitution are not its close
    ["bash -c 'command `echo \\`docker login --help >/dev/null\\`` -p redis-cli -a " + SECRET + "'", "bash -c 'command `echo \\`docker login --help >/dev/null\\`` -p redis-cli -a ***'"],
    // a here-string is consumed as one operator, not a heredoc
    [`bash -c 'curl $(cat <<<https://example.com/) -U user:${SECRET}'`, `bash -c 'curl $(cat <<<https://example.com/) -U user:***'`],
    // case/in path fragments are ordinary arguments, not case keywords
    [`bash -c 'curl $(echo https://example.com/case/in) -U user:${SECRET}'`, `bash -c 'curl $(echo https://example.com/case/in) -U user:***'`],
    // a serialized login list does not set the login program for a sibling field
    [`{"argv":["docker","login","--help"],"command":"command -p redis-cli -a ${SECRET}"}`, `{"argv":["docker","login","--help"],"command":"command -p redis-cli -a ***"}`],
    // arithmetic shifts inside arithmetic context are not heredocs
    [`bash -c 'curl $(printf https://example.com/%s $((1 << 2))) -U user:${SECRET}'`, `bash -c 'curl $(printf https://example.com/%s $((1 << 2))) -U user:***'`],
    // a substitution inside double quotes is tracked when balancing the outer substitution
    [`bash -c 'curl $(echo "$(printf "https://example.com/(")") -U user:${SECRET}'`, `bash -c 'curl $(echo "$(printf "https://example.com/(")") -U user:***'`],
    // a serialized login list does not clear an unrelated program's scope
    [`{"program":"curl","args":["docker","login","-U","user:${SECRET}"]}`, `{"program":"curl","args":["docker","login","-U","user:***"]}`],
    // an escaped quote in an ANSI-C string does not close the string early
    [`bash -c "curl \\$(printf $'https://example.com/\\'(') -U user:${SECRET}"`, `bash -c "curl \\$(printf $'https://example.com/\\'(') -U user:***"`],
    // an escaped space keeps `#` inside the assignment word rather than starting a comment
    [`bash -c 'curl $(x=\\ #; printf https://example.com) -U user:${SECRET}'`, `bash -c 'curl $(x=\\ #; printf https://example.com) -U user:***'`],
    // multiple heredoc delimiters are queued and their bodies skipped in order
    [`bash -c $'curl $(cat <<A <<B\\none\\nA\\nhttps://example.com/(\\nB\\n) -U user:${SECRET}'`, `bash -c $'curl $(cat <<A <<B\\none\\nA\\nhttps://example.com/(\\nB\\n) -U user:***'`],
    // leading tabs end a heredoc only for <<-
    [`bash -c 'curl $(cat <<EOF\n\tEOF\n(\nEOF\n) -U user:${SECRET}'`, `bash -c 'curl $(cat <<EOF\n\tEOF\n(\nEOF\n) -U user:***'`],
    [`bash -c 'curl $(cat <<-EOF\n\t(\n\tEOF\n) -U user:${SECRET}'`, `bash -c 'curl $(cat <<-EOF\n\t(\n\tEOF\n) -U user:***'`],
    // a trailing comment does not prevent queued heredoc bodies from being consumed
    [`bash -c $'curl $(cat <<EOF # note\\nhttps://example.com/(\\nEOF\\n) -U user:${SECRET}'`, `bash -c $'curl $(cat <<EOF # note\\nhttps://example.com/(\\nEOF\\n) -U user:***'`],
    // an empty quoted delimiter is still a heredoc delimiter
    [`bash -c $'curl $(cat <<""\\nhttps://example.com/(\\n\\n) -U user:${SECRET}'`, `bash -c $'curl $(cat <<""\\nhttps://example.com/(\\n\\n) -U user:***'`],
    // quoted parentheses in arithmetic do not affect parity
    [`bash -c 'curl $(declare -A x; (( x["("] = 0 )); printf https://example.com/) -U user:${SECRET}'`, `bash -c 'curl $(declare -A x; (( x["("] = 0 )); printf https://example.com/) -U user:***'`],
    [`bash -c 'curl $(echo "$((1 << 2))") -U user:${SECRET}'`, `bash -c 'curl $(echo "$((1 << 2))") -U user:***'`],
    [`{"command":"bash -c 'echo $(curl x);curl -U user:${SECRET}'"}`, `{"command":"bash -c 'echo $(curl x);curl -U user:***"}`],
    // a line continuation between the login tool and its subcommand keeps them adjacent shell words
    [`docker \\\n  login -p ${SECRET}`, `docker \\\n  login -p ***`],
    [`helm \\\n  registry \\\n  login -p ${SECRET}`, `helm \\\n  registry \\\n  login -p ***`],
    [`curl -u user:${SECRET}`, 'curl -u user:***'],
    [`curl -sSu user:${SECRET} https://h/`, 'curl -sSu user:*** https://h/'],
    [`curl -sSuuser:${SECRET} https://h/`, 'curl -sSuuser:*** https://h/'],
    [`curl --proxy-user user:${SECRET} -x http://p`, 'curl --proxy-user user:*** -x http://p'],
    [`curl -U user:${SECRET} -x http://p`, 'curl -U user:*** -x http://p'],
    [`curl --oauth2-bearer ${SECRET} https://h/`, 'curl --oauth2-bearer *** https://h/'],
    // mysql: -p stuck, apart (the database name goes too: fail closed), in a cluster, after a program in capitals
    [`mysql -u root -p${SECRET} db`, 'mysql -u root -p*** db'],
    [`mysql -u root -p ${SECRET} db`, 'mysql -u root -p *** db'],
    ['mysql -u root -p mydb', 'mysql -u root -p ***'],
    [`mysql -sNp${SECRET} -e x`, 'mysql -sNp*** -e x'],
    [`C:\\bin\\MYSQL.EXE -p${SECRET}`, 'C:\\bin\\MYSQL.EXE -p***'],
    [`mariadb-dump -p'a ${SECRET}' db`, 'mariadb-dump -p*** db'],
    // the port and the host of mysql are no flags of a cluster with -p
    ['mysql -hprod-db -P3306 -u root', 'mysql -hprod-db -P3306 -u root'],
    [`mysql -hprod-db -P3306 -p${SECRET}`, 'mysql -hprod-db -P3306 -p***'],
    // sshpass -f names a file, not a password
    ['sshpass -f /etc/pw ssh host', 'sshpass -f /etc/pw ssh host'],
    [`sshpass -p ${SECRET} ssh host`, 'sshpass -p *** ssh host'],
    [`redis-cli -h h -a ${SECRET} ping`, 'redis-cli -h h -a *** ping'],
    [`redis-cli --pass ${SECRET} ping`, 'redis-cli --pass *** ping'],
    // no program, no -p, -a, -U
    ['ssh -p 2222 host', 'ssh -p 2222 host'],
    ['ls -a x', 'ls -a x'],
    ['pip install -U pkg:1', 'pip install -U pkg:1'],
    ['mysql -u root | tee x; ssh -p 22 host', 'mysql -u root | tee x; ssh -p 22 host'],
    // a password on the line after a backslash (LF or CRLF) is masked, for login and for mysql
    [`docker login -p \\\n${SECRET}`, `docker login -p \\\n***`],
    [`docker login -p \\\r\n${SECRET}`, `docker login -p \\\r\n***`],
    [`mysql -u a -p \\\n${SECRET}`, `mysql -u a -p \\\n***`],
    [`mysql -u a -p \\\r\n${SECRET}`, `mysql -u a -p \\\r\n***`],
    // a line continuation (CRLF) between the login tool and its subcommand keeps them adjacent words
    [`docker \\\r\n  login -p ${SECRET}`, `docker \\\r\n  login -p ***`],
    // an option with a value keeps the subcommand whatever the value looks like: a tool name, a substitution
    [`helm --kube-context prod-oc registry login -p ${SECRET}`, 'helm --kube-context prod-oc registry login -p ***'],
    [`helm --kube-context docker-desktop registry login -p ${SECRET}`, 'helm --kube-context docker-desktop registry login -p ***'],
    [`docker --context my-helm login -p ${SECRET}`, 'docker --context my-helm login -p ***'],
    [`docker --context "$(cat ctx)" login -p ${SECRET}`, 'docker --context "$(cat ctx)" login -p ***'],
    [`docker --context $(cat ctx) login -p ${SECRET}`, 'docker --context $(cat ctx) login -p ***'],
    // an option without a value before the subcommand of helm, before or after `registry`
    [`helm --debug registry login -p ${SECRET}`, 'helm --debug registry login -p ***'],
    [`helm registry --debug login -p ${SECRET}`, 'helm registry --debug login -p ***'],
    [`helm --insecure-skip-tls-verify registry login -p ${SECRET}`, 'helm --insecure-skip-tls-verify registry login -p ***'],
    [`helm --kube-context=k3d-docker registry login -p ${SECRET}`, 'helm --kube-context=k3d-docker registry login -p ***'],
    [`helm --registry-config ~/.docker registry login -p ${SECRET}`, 'helm --registry-config ~/.docker registry login -p ***'],
    [`helm --kube-context /helm registry login -p ${SECRET}`, 'helm --kube-context /helm registry login -p ***'],
    [`helm -n ns --debug registry login -p ${SECRET}`, 'helm -n ns --debug registry login -p ***'],
    [`helm --debug -n ns registry login -p ${SECRET}`, 'helm --debug -n ns registry login -p ***'],
    // a value that is a path named like a tool keeps the subcommand readable, with or without `=`
    [`docker --config /tmp/helm login -p ${SECRET}`, 'docker --config /tmp/helm login -p ***'],
    [`docker --config=/opt/helm login -p ${SECRET}`, 'docker --config=/opt/helm login -p ***'],
    [`docker --context /helm login -p ${SECRET}`, 'docker --context /helm login -p ***'],
    [`docker --context=/helm login -p ${SECRET}`, 'docker --context=/helm login -p ***'],
    // a substitution at the start of an option value keeps its word whole: a suffix touching it is the same word (`$(pwd)/cfg`, `$(cat c)-prod`)
    [`docker --config $(pwd)/cfg login -p ${SECRET}`, 'docker --config $(pwd)/cfg login -p ***'],
    [`docker --config \`pwd\`/cfg login -p ${SECRET}`, 'docker --config `pwd`/cfg login -p ***'],
    [`helm --kubeconfig $(pwd)/kc registry login -p ${SECRET}`, 'helm --kubeconfig $(pwd)/kc registry login -p ***'],
    [`helm --kube-context $(cat c)-prod registry login -p ${SECRET}`, 'helm --kube-context $(cat c)-prod registry login -p ***'],
    [`docker --context $(cat env)-prod login -p ${SECRET}`, 'docker --context $(cat env)-prod login -p ***'],
    // an empty value after `--password=` ends at the blank: the option after it is not the value, and a token after it is still masked
    // (the generic password rule of jev-mask.mjs reads the word after `password=` as its value, so that word goes too)
    [`cmd --password= --token ${SECRET}`, 'cmd --password= *** ***'],
    [`curl --pass= --token ${SECRET}`, 'curl --pass= *** ***'],
    [`docker login -u u --password= --password ${SECRET}`, 'docker login -u u --password= *** ***'],
    [`cmd --secret= -u bob:${SECRET}`, 'cmd --secret= *** bob:***'],
    [`cmd --cookie= --api-key ${SECRET}`, 'cmd --cookie= --api-key ***'],
    // a password that holds a separator in quotes
    [`mysql -p'a;b ${SECRET}' -e x`, 'mysql -p*** -e x'],
    // wget and the others
    [`wget --http-password=${SECRET} --ftp-password ${SECRET} --proxy-password="${SECRET} x" u`, 'wget --http-password=*** --ftp-password *** --proxy-password=*** u'],
    // psql takes no password option: its forms are the assignment and the URL
    [`PGPASSWORD=${SECRET} psql -h h`, 'PGPASSWORD=*** psql -h h'],
    [`psql "host=h user=u password=${SECRET}"`, 'psql "host=h user=u password=***"'],
    [`psql postgresql://u:${SECRET}@h/db`, 'psql postgresql://u:***@h/db'],
    // a quoted word of text keeps its quotes in pairs
    [`curl -u 'user:pa ss ${SECRET}' -H 'A: b' h`, "curl -u 'user:***' -H 'A: b' h"],
    [`curl -u "user:${SECRET}" -H 'A: b' h`, `curl -u "user:***" -H 'A: b' h`],
    [`curl "--user=u:pa ${SECRET}" h`, 'curl "--user=u:***" h'],
    [`curl -u 'user':'${SECRET}' h`, "curl -u 'user':*** h"],
    [`curl -u user:${SECRET}\\ x h`, 'curl -u user:*** h'],
    [`curl -u='user:a ${SECRET}' h`, "curl -u='user:***' h"],
    [`sh -c "mysql -p ${SECRET}"`, 'sh -c "mysql -p ***"'],
    [`sh -c "mysql -p${SECRET}" && echo done`, 'sh -c "mysql -p***" && echo done'],
    // an array written out as text: nothing of the password is left, whatever the quotes and commas do
    [`'-u' 'user:${SECRET}' h`, "'-u' 'user:***' h"],
    [`["curl", "-u", "user:${SECRET}", "h"]`, '["curl", "-u", "user:***", "h"]'],
  ])('%s', (input, expected) => {
    expect(asText(input)).toBe(expected);
  });

  it('hides the password of an array written out as text, and of the arguments of a command inside a quoted string', () => {
    for (const input of [`["mysql","-p","${SECRET}","db"]`, `["curl","-u","user:${SECRET}"]`, `["mysql", "-p${SECRET}"]`, `'bash' '-c' 'mysql -u r -p${SECRET}'`, `sh -c 'sh -c "docker login -p ${SECRET}"'`, `["docker","login","-p","${SECRET}","x"]`, `["docker", "login", "-p", "${SECRET}"]`, `["helm","registry","login","-p","${SECRET}"]`, `{"program":"sshpass","args":["-p","${SECRET}","ssh","host","docker","login"]}`]) {
      expect(asText(input), input).not.toContain(SECRET);
    }
  });

  it('honors escaped quotes in a double-quoted wrapper around an escaped substitution', () => {
    const slash = String.fromCharCode(92);
    const input = `bash -c "curl ${slash}$(printf ${slash}"https://example.com/(${slash}") -U user:${SECRET}"`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps literal backslashes in a double-quoted heredoc delimiter', () => {
    const slash = String.fromCharCode(92);
    const input = [
      `bash -c 'curl $(cat <<"E${slash}OF"`,
      'https://example.com/',
      `E${slash}OF`,
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('matches heredoc terminators across backslash-newline continuations', () => {
    const slash = String.fromCharCode(92);
    const input = [
      "bash -c 'curl $(cat <<EOF",
      'https://example.com/',
      `E${slash}`,
      'OF',
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('does not join heredoc lines ending in an even number of backslashes', () => {
    const slash = String.fromCharCode(92);
    const input = [
      "bash -c 'curl $(cat <<EOF",
      `https://example.com/${slash}${slash}`,
      'EOF',
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('decodes escaped wrapper quotes in heredoc delimiters', () => {
    const slash = String.fromCharCode(92);
    const q = slash + '"';
    const input = [
      `bash -c "curl ${slash}$(cat <<${q}EOF${q}`,
      'https://example.com/',
      'EOF',
      `) -U user:${SECRET}"`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('decodes ANSI-C quoted heredoc delimiters', () => {
    const slash = String.fromCharCode(92);
    const input = [
      `bash -c "curl ${slash}$(cat <<$'EOF'`,
      'https://example.com/',
      'EOF',
      `) -U user:${SECRET}"`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('decodes numeric ANSI-C escapes in heredoc delimiters', () => {
    const slash = String.fromCharCode(92);
    const input = [
      `bash -c "curl ${slash}$(cat <<$'${slash}x45OF'`,
      'https://example.com/',
      'EOF',
      `) -U user:${SECRET}"`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('does not treat argument keywords as command-position case keywords', () => {
    const input = `bash -c 'curl $(echo if case x in >&2; printf https://example.com) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('ignores literal opening braces when balancing parameter expansions', () => {
    const input = `bash -c 'curl $(printf https://example.com/\${x:-{}) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('skips parameter expansions before closing double-quoted spans', () => {
    const input = `bash -c 'curl $(printf "%s" "\${x:-"https://example.com/("}") -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps case frames until a grammatical esac terminator', () => {
    const input = `bash -c 'command $(case x in x) echo esac >&2;; y) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('does not recognize a reserved word that is only part of a shell word', () => {
    const input = `bash -c 'curl $(case-helper x in; printf https://example.com) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('isolates pending heredocs between nested command substitutions', () => {
    const input = [
      `bash -c 'curl $(cat <<A $(cat <<B`,
      'B',
      ')',
      'https://example.com/',
      'A',
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps command position after a brace-group opener', () => {
    const input = `bash -c 'command $({ case x in x) :;; esac; }; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes optional opening parentheses in case patterns', () => {
    const input = `bash -c 'command $(case x in (x) echo esac >&2;; y) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('restores the enclosing parser state after nested substitutions', () => {
    const input = `bash -c 'curl $(echo $(printf if) case x in >&2; printf https://example.com) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves command position after the time pipeline prefix', () => {
    const input = `bash -c 'command $(time case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('skips backtick regions while balancing flat parentheses', () => {
    const input = `bash -c 'command $(printf %s \`case x in x) :;; esac\`; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('removes continuations inside double-quoted heredoc delimiters', () => {
    const input = [
      `bash -c 'curl $(cat <<"EO\\`,
      'F"',
      'https://example.com/',
      'EOF',
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes arithmetic expansions at flat-scan entry points', () => {
    const input = [
      `bash -c 'curl https://example.com/$((1 << 2`,
      `)) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes pending heredocs inside ordinary parenthesis groups', () => {
    const input = [
      `bash -c 'curl $(cat <<EOF | (`,
      'https://example.com/(',
      'EOF',
      'cat',
      `)) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes command position for a substitution used as the executable', () => {
    const input = `bash -c 'curl $($(printf echo) case x in >&2; printf https://example.com) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('applies shell-aware substitution bounds outside quoted wrappers', () => {
    const input = `command $(case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('gives process substitutions independent heredoc queues', () => {
    const input = [
      `bash -c 'curl https://example.com $(cat <<A <(cat <<B`,
      'B',
      ')',
      'ignored',
      'A',
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves command position after pipeline negation', () => {
    const input = `bash -c 'command $(! case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('decodes escaped newlines only in serialized script contexts', () => {
    const input = `bash -c 'curl $(printf https://example.com/\\n case x in) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('skips parameter expansions before word-ending separators', () => {
    const input = `curl -U user:\${x:-prefix;${SECRET}}`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps object keys out of serialized login detection', () => {
    const input = JSON.stringify({ program: 'docker', login: false, command: `command -p redis-cli -a ${SECRET}` });
    expect(asText(input)).not.toContain(SECRET);
  });

  it('excludes heredoc bodies and comments from main-lexer case recognition', () => {
    const heredoc = [
      `curl $(sed -n 1p <<EOF`,
      'https://example.com/',
      'case x in',
      'EOF',
      `) -U user:${SECRET}`,
    ].join(String.fromCharCode(10));
    const comment = [
      'curl $(# ; case x in',
      `) -U user:${SECRET}`,
    ].join(String.fromCharCode(10));
    expect(asText(heredoc)).not.toContain(SECRET);
    expect(asText(comment)).not.toContain(SECRET);
  });

  it('recognizes function declarations when restoring parenthesis state', () => {
    const input = `bash -c 'command $(f() { case x in x) :;; esac; }; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves command boundaries after consuming raw heredocs', () => {
    const input = [
      "cat <<'EOF'",
      'docker login',
      'EOF',
      `command -p redis-cli -a ${SECRET}`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('skips arithmetic expansions before recognizing raw heredocs', () => {
    const input = [
      `curl https://example.com/$((1 << 2`,
      `)) -U user:${SECRET}`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('allows whitespace before function-definition parentheses', () => {
    const input = `bash -c 'command $(f () { case x in x) :;; esac; }; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps case-pattern alternatives out of keyword recognition', () => {
    const input = `bash -c 'command $(case x in x|case) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('decodes ANSI-C and locale-quoted raw heredoc delimiters', () => {
    const ansi = [
      `curl $(cat <<$'\\x45OF'`,
      'https://example.com/',
      'EOF',
      `) -U user:${SECRET}`,
    ].join(String.fromCharCode(10));
    const locale = [
      `curl $(cat <<$"EOF"`,
      'https://example.com/',
      'EOF',
      `) -U user:${SECRET}`,
    ].join(String.fromCharCode(10));
    expect(asText(ansi)).not.toContain(SECRET);
    expect(asText(locale)).not.toContain(SECRET);
  });

  it('keeps literal backslash-n in multiline heredoc delimiters and bodies', () => {
    const slash = String.fromCharCode(92);
    const input = [
      `bash -c 'curl $(cat <<"E${slash}nOF"`,
      'https://example.com/',
      `E${slash}nOF`,
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('removes line continuations from heredoc delimiter words', () => {
    const slash = String.fromCharCode(92);
    const input = [
      `bash -c 'curl $(cat <<EO${slash}`,
      'F',
      'https://example.com/',
      'EOF',
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('decodes locale-quoted heredoc delimiter words', () => {
    const input = [
      `bash -c 'curl $(cat <<$"EOF"`,
      'https://example.com/',
      'EOF',
      `) -U user:${SECRET}'`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('scopes serialized login events across mixed-type array elements', () => {
    const input = JSON.stringify({ argv: ['docker', 'login', 0], command: `command -p redis-cli -a ${SECRET}` });
    expect(asText(input)).not.toContain(SECRET);
  });

  it('tracks nested substitutions inside arithmetic quoted spans', () => {
    const input = `bash -c 'curl $(declare -A x; (( x["$(printf "(")"] = 0 )); printf https://example.com/) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes command position when scanning a quoted program name', () => {
    const input = `bash -c 'curl $("echo" case x in >&2; printf https://example.com) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('tracks case-pattern closers at their actual parenthesis depth', () => {
    const input = `bash -c 'command $( (case x in x) :;; esac); docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('scans arithmetic inside raw double-quoted strings without opening a command region', () => {
    const input = `curl "$((1 << 2${String.fromCharCode(10)}))" -U user:${SECRET}`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('skips parameter expansions in the main shell-state lexer', () => {
    const input = `curl $(: \${x:-; case x in }; printf https://example.com/) -U user:${SECRET}`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps program-event scopes separated across raw heredoc body lines', () => {
    const input = [
      "cat >out.sh <<'EOF'",
      'docker login --help',
      `command -p redis-cli -a ${SECRET}`,
      'EOF',
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes bash function-keyword declarations in both lexers', () => {
    for (const input of [
      `bash -c 'command $(function f { case x in x) :;; esac; }; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
      `command $(function f { case x in x) :;; esac; }; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('scopes case-frame updates to their substitution depth', () => {
    const input = `bash -c 'command $(case $(echo in esac) in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('balances nested substitutions inside parameter-valued credentials', () => {
    const input = `curl -U user:\${x:-$(printf }; echo ${SECRET})} https://example.com/`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('treats redirection operands as data before keyword recognition', () => {
    for (const input of [
      `curl $(> case echo x in; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(> case echo x in; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes raw arithmetic commands before opening shell groups', () => {
    const input = [
      `curl $( ((1 << 2`,
      `)); printf https://example.com/) -U user:${SECRET}`,
    ].join(String.fromCharCode(10));
    expect(asText(input)).not.toContain(SECRET);
  });

  it('treats esac in a case-pattern alternative as data', () => {
    for (const input of [
      `command $(case x in x|esac) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(case x in x|esac) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes mixed-quoted and escaped redirection operands as complete shell words', () => {
    for (const input of [
      `curl $(> out" file"; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(> out" file"; printf https://example.com/) -U user:${SECRET}'`,
      `curl $(> out\\ file; printf https://example.com/) -U user:${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps conditional-expression operands out of keyword recognition', () => {
    for (const input of [
      `curl $([[ a == x || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == x || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('joins line continuations before recognizing reserved words', () => {
    const raw = [
      `command $(ca${String.fromCharCode(92)}`,
      `se x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
    ].join(String.fromCharCode(10));
    const quoted = `bash -c 'command $(ca${String.fromCharCode(92)}${String.fromCharCode(10)}se x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(raw)).not.toContain(SECRET);
    expect(asText(quoted)).not.toContain(SECRET);
  });

  it('requires token boundaries before closing conditional expressions', () => {
    for (const input of [
      `curl $([[ a == x]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == x]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes the case subject before recognizing its in delimiter', () => {
    for (const input of [
      `curl $(case in in esac; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(case in in esac; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps multiline case patterns out of command position', () => {
    const raw = [
      `command $(case x in`,
      `case) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
    ].join(String.fromCharCode(10));
    const quoted = `bash -c 'command $(case x in${String.fromCharCode(10)}case) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`;
    expect(asText(raw)).not.toContain(SECRET);
    expect(asText(quoted)).not.toContain(SECRET);
  });

  it('marks here-string values as redirection operands', () => {
    for (const input of [
      `curl $(<<<case : in; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(<<<case : in; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps raw heredoc terminators intact for escaped and unknown ANSI-C delimiters', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    const escaped = [`bash -c 'curl $(cat <<E${slash}nOF`, 'https://example.com/', 'EnOF', `) -U user:${SECRET}'`].join(newline);
    const ansi = [`curl $(cat <<$'E${slash}qOF'`, 'https://example.com/', `E${slash}qOF`, `) -U user:${SECRET}`].join(newline);
    const doubled = [`curl $(cat <<$'E${slash}${slash}qOF'`, 'https://example.com/', `E${slash}qOF`, `) -U user:${SECRET}`].join(newline);
    expect(asText(escaped)).not.toContain(SECRET);
    expect(asText(ansi)).not.toContain(SECRET);
    expect(asText(doubled)).not.toContain(SECRET);
  });

  it('preserves substitution scopes inside redirection operands', () => {
    const input = `command >out$(docker login --help >/dev/null) -p redis-cli -a ${SECRET}`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves command position after quoted redirection operands', () => {
    for (const input of [
      `curl $(> "f" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'curl $(> "f" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
      `curl > "$(docker login -p ${SECRET})"`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('treats compound array assignments as data while preserving nested substitutions', () => {
    for (const input of [
      `curl $(args=(case x in); printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(args=(case x in); printf https://example.com/) -U user:${SECRET}'`,
      `curl $(args=($(docker login -p ${SECRET})); printf https://example.com/) -U user:${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves nested command scopes inside skipped expansions', () => {
    for (const input of [
      `command \${x:-$(docker login --help >/dev/null)} -p redis-cli -a ${SECRET}`,
      `bash -c 'command \${x:-$(docker login --help >/dev/null)} -p redis-cli -a ${SECRET}'`,
      `command $(( $(docker login --help >/dev/null) )) -p redis-cli -a ${SECRET}`,
      `command $([[ $(docker login --help >/dev/null) ]] && echo x) -p redis-cli -a ${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes the three-character case terminator atomically', () => {
    for (const input of [
      `command $(case x in x) :;;& case) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(case x in x) :;;& case) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('balances backtick substitutions inside parameter-valued credentials', () => {
    const input = `curl -U user:\${x:-${String.fromCharCode(96)}printf }; echo ${SECRET}${String.fromCharCode(96)}} https://example.com/`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes compound redirection operators atomically', () => {
    for (const input of [
      `curl $(>|case echo x in; printf https://example.com/) -U user:${SECRET}`,
      `curl $(>&case echo x in; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(>|case echo x in; printf https://example.com/) -U user:${SECRET}'`,
      `bash -c 'curl $(&>case echo x in; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('skips arithmetic array subscripts before recognizing heredocs', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(a[1<<2]=4${newline}printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(a[1<<2]=4${newline}printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves case-pattern state after skipped comments', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(case x in${newline}# note${newline}case) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(case x in${newline}# note${newline}case) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves command position after the coproc prefix', () => {
    for (const input of [
      `command $(coproc case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(coproc case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
      `command $(coproc NAME case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(coproc NAME case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps extended-glob groups in case-pattern data mode', () => {
    for (const input of [
      `command $(case x in @(case|x)) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -O extglob -c 'command $(case x in @(case|x)) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('distinguishes literal brackets and globs from arithmetic subscripts', () => {
    for (const input of [
      `curl $(: file[; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(: file[; printf https://example.com/) -U user:${SECRET}'`,
      `curl $(: file[[]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(: file[[]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('uses shell-aware bounds for skipped raw substitutions', () => {
    for (const input of [
      `command \${x:-$(case x in x) :;; esac; docker login --help >/dev/null)} -p redis-cli -a ${SECRET}`,
      `bash -c 'command \${x:-$(case x in x) :;; esac; docker login --help >/dev/null)} -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('parses extglob groups in ordinary arguments as data', () => {
    for (const input of [
      `curl $(: @(case|x|in); printf https://example.com/) -U user:${SECRET}`,
      `bash -O extglob -c 'curl $(: @(case|x|in); printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('ignores line continuations before advancing case-subject state', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(case ${slash}${newline}in in esac; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(case ${slash}${newline}in in esac; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('skips continuations before starting redirection operands', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(> ${slash}${newline} case : in; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(> ${slash}${newline} case : in; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves nested regions inside skipped command substitutions', () => {
    for (const input of [
      `echo \${x:-$(command $(docker login --help >/dev/null) -p redis-cli -a ${SECRET})}`,
      `bash -c 'echo \${x:-$(command $(docker login --help >/dev/null) -p redis-cli -a ${SECRET})}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves case-item-start state across line continuations', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(case x in ${slash}${newline}esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(case x in ${slash}${newline}esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves substitution scopes inside raw heredoc bodies', () => {
    const newline = String.fromCharCode(10);
    const input = [`cat >out.sh <<'EOF'`, `command $(docker login --help >/dev/null) -p redis-cli -a ${SECRET}`, 'EOF'].join(newline);
    expect(asText(input)).not.toContain(SECRET);
  });

  it('records nested substitutions in skipped double-quoted spans', () => {
    for (const input of [
      `command \${x:+"$(mysql --help >/dev/null)"} -p redis-cli -a ${SECRET}`,
      `bash -c 'command \${x:+"$(mysql --help >/dev/null)"} -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves case-item-start state across raw comments', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(case x in (x) :;; # note${newline}esac; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(case x in (x) :;; # note${newline}esac; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps parameter expansions whole for login-word detection', () => {
    for (const input of [
      `command \${x:+docker login https://registry.invalid} -p redis-cli -a ${SECRET}`,
      `bash -c 'command \${x:+docker login https://registry.invalid} -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('balances nested substitutions and quotes before closing a skipped double-quoted span', () => {
    for (const input of [
      `command \${x:+"$(printf "x"; mysql --help >/dev/null)"} -p redis-cli -a ${SECRET}`,
      `bash -c 'command \${x:+"$(printf "x"; mysql --help >/dev/null)"} -p redis-cli -a ${SECRET}'`,
      `bash -c 'command "$(printf "x"; mysql --help >/dev/null)" -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('treats escaped spaces as part of the conditional word before closing a skipped conditional', () => {
    const slash = String.fromCharCode(92);
    for (const input of [
      `curl $([[ a == x${slash} ]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == x${slash} ]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps time-prefix state across line continuations', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(time ${slash}${newline}-p case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(time ${slash}${newline}-p case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps named-coproc lookahead across line continuations', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(coproc NAME ${slash}${newline}case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(coproc NAME ${slash}${newline}case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('records process-substitution scopes in skipped command bodies', () => {
    for (const input of [
      `echo \${x:-$(command < <(docker login --help >/dev/null) -p redis-cli -a ${SECRET})}`,
      `bash -c 'echo \${x:-$(command < <(docker login --help >/dev/null) -p redis-cli -a ${SECRET})}'`,
      `echo \${x:-$(command > >(docker login --help >/dev/null) -p redis-cli -a ${SECRET})}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('removes continuations before checking conditional boundaries', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $([[ a == a ${slash}${newline}]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == a ${slash}${newline}]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes the time option terminator before its command', () => {
    for (const input of [
      `command $(time -- case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(time -- case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
      `command $(time -p -- case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('truncates decoded ANSI-C heredoc delimiters at NUL', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(cat <<$'EOF${slash}0junk'${newline}https://example.com/${newline}EOF${newline}) -U user:${SECRET}`,
      `bash -c 'curl $(cat <<$'EOF${slash}0junk'${newline}https://example.com/${newline}EOF${newline}) -U user:${SECRET}'`,
      `curl $(cat <<$'EOF${slash}x00junk'${newline}https://example.com/${newline}EOF${newline}) -U user:${SECRET}`,
      `curl $(cat <<$'EOF${slash}c@junk'${newline}https://example.com/${newline}EOF${newline}) -U user:${SECRET}`,
      `curl $(cat <<$'EOF${slash}400junk'${newline}https://example.com/${newline}EOF${newline}) -U user:${SECRET}`,
      `bash -c 'curl $(cat <<$'EOF${slash}400junk'${newline}https://example.com/${newline}EOF${newline}) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continuations around conditional closers', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $([[ a == a ]]${slash}${newline}; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == a ]]${slash}${newline}; printf https://example.com/) -U user:${SECRET}'`,
      `curl $([[ a == a ]${slash}${newline}]; printf https://example.com/) -U user:${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continuations inside timing-option words', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(time -${slash}${newline}p case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(time -${slash}${newline}p case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
      `command $(time -${slash}${newline}- case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('does not decode literal backslash-n in a double-quoted wrapper', () => {
    const slash = String.fromCharCode(92);
    for (const input of [
      `bash -c "curl \\$(printf https://example.com/${slash}n case x in) -U user:${SECRET}"`,
      `bash -c 'curl $(printf https://example.com/${slash}n case x in) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps parameter defaults that supply executable names visible to program detection', () => {
    for (const input of [
      `\${x:-curl} -U user:${SECRET} https://example.com/`,
      `bash -c '\${x:-curl} -U user:${SECRET} https://example.com/'`,
      `\${x:-mysql} -p ${SECRET} db`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('records command boundaries inside skipped command substitutions', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `echo \${x:-$(docker login --help >/dev/null; command -p redis-cli -a ${SECRET})}`,
      `bash -c 'echo \${x:-$(docker login --help >/dev/null; command -p redis-cli -a ${SECRET})}'`,
      `echo \${x:-$(docker login --help >/dev/null${newline}command -p redis-cli -a ${SECRET})}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('tracks regex operands before accepting conditional closers', () => {
    for (const input of [
      `curl $([[ a =~ (]]|x) ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a =~ (]]|x) ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves program detection for alternate parameter arms that can supply the command', () => {
    for (const input of [
      `x=1; \${x:+curl} -U user:${SECRET} https://example.com/`,
      `bash -c 'x=1; \${x:+curl} -U user:${SECRET} https://example.com/'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('records command boundaries inside skipped backticks', () => {
    for (const input of [
      `echo \${x:-\`docker login --help >/dev/null; command -p redis-cli -a ${SECRET}\`}`,
      `bash -c 'echo \${x:-\`docker login --help >/dev/null; command -p redis-cli -a ${SECRET}\`}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('reads expansion-looking heredoc delimiters as one literal word in raw and flat readers', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(cat <<$(printf EOF)${newline}https://example.com/${newline}$(printf EOF)${newline}) -U user:${SECRET}`,
      `bash -c 'curl $(cat <<$(printf EOF)${newline}https://example.com/${newline}$(printf EOF)${newline}) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps extglob operands intact before accepting conditional closers', () => {
    for (const input of [
      `curl $([[ a == @(]]|x) ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == @(]]|x) ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('accepts conditional commands after an optional coprocess name', () => {
    for (const input of [
      `curl $(coproc NAME [[ a == a || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(coproc NAME [[ a == a || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('reads continued function names as complete logical words', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(function NA${slash}${newline}ME case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(function NA${slash}${newline}ME case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('balances nested substitutions in parameter-valued credentials', () => {
    for (const input of [
      `wget --password=\${x:-"$(printf "x} y ${SECRET}")"} https://example.com/`,
      `bash -c 'wget --password=\${x:-"$(printf "x} y ${SECRET}")"} https://example.com/'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes case subjects as complete logical shell words', () => {
    const slash = String.fromCharCode(92);
    for (const input of [
      `curl $(case some${slash} in in esac; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(case some${slash} in in esac; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continuations before recognizing conditional openers', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $([[${slash}${newline} a == a || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[${slash}${newline} a == a || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
      `curl $([${slash}${newline}[ a == a ]]; printf https://example.com/) -U user:${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continuations inside the regex conditional operator', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $([[ a =${slash}${newline}~ (]]|x) ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a =${slash}${newline}~ (]]|x) ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('bounds recursive nesting in skipped parameter quotes and backticks', () => {
    const nestedQuote = `curl \${x:-${'"${x:-'.repeat(5000)}true${'}"'.repeat(5000)}} -U user:${SECRET}`;
    const nestedBacktick = `curl \${x:-${'`echo ${x:-'.repeat(5000)}true${'}`'.repeat(5000)}} -U user:${SECRET}`;
    for (const input of [nestedQuote, nestedBacktick]) expect(asText(input)).not.toContain(SECRET);
  });

  it('skips indentation after a leading heredoc continuation', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(cat >/dev/null << ${slash}${newline}    EOF${newline}case x in${newline}EOF${newline}printf https://example.com/${newline}) -U user:${SECRET}`,
      `bash -c 'curl $(cat >/dev/null << ${slash}${newline}    EOF${newline}case x in${newline}EOF${newline}printf https://example.com/${newline}) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps substitution-adjacent text inside the case subject', () => {
    for (const input of [
      `curl $(case some$(printf x)in in esac; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(case some$(printf x)in in esac; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves UTF-8 byte semantics in ANSI-C heredoc delimiters', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(cat <<$'caf${slash}303${slash}251'${newline}https://example.com/${newline}café${newline}) -U user:${SECRET}`,
      `bash -c 'curl $(cat <<$'caf${slash}303${slash}251'${newline}https://example.com/${newline}café${newline}) -U user:${SECRET}'`,
      `curl $(cat <<$'caf${slash}xc3${slash}xa9'${newline}https://example.com/${newline}café${newline}) -U user:${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes heredoc and redirection operators across continuations', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(cat <${slash}${newline}<EOF${newline}case x in${newline}EOF${newline}printf https://example.com/${newline}) -U user:${SECRET}`,
      `bash -c 'curl $(cat <${slash}${newline}<EOF${newline}case x in${newline}EOF${newline}printf https://example.com/${newline}) -U user:${SECRET}'`,
      `curl $(cat <${slash}${newline}<${slash}${newline}<https://example.com/) -U user:${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('makes skipped-body boundary recording heredoc-aware', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `echo \${x:-$(cat <<EOF${newline}docker login '${newline}EOF${newline}command -p redis-cli -a ${SECRET}${newline})}`,
      `bash -c 'echo \${x:-$(cat <<EOF${newline}docker login '${newline}EOF${newline}command -p redis-cli -a ${SECRET}${newline})}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continuations before detecting extglob openers', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $([[ a == @${slash}${newline}(]]|x) ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == @${slash}${newline}(]]|x) ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('skips shell comments when recording skipped-body boundaries', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `echo \${x:-$(docker login --help >/dev/null # '${newline}command -p redis-cli -a ${SECRET})}`,
      `bash -c 'echo \${x:-$(docker login --help >/dev/null # '${newline}command -p redis-cli -a ${SECRET})}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes continued arithmetic-command and subscript openers', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $( (${slash}${newline}(1 << 2${newline})); printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $( (${slash}${newline}(1 << 2${newline})); printf https://example.com/) -U user:${SECRET}'`,
      `curl $(a${slash}${newline}[1<<2]=4${newline}printf https://example.com/) -U user:${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes brace-group prefixes across continuations', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $({${slash}${newline} case x in x) :;; esac; }; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $({${slash}${newline} case x in x) :;; esac; }; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes escaped spaces in function-name words', () => {
    const slash = String.fromCharCode(92);
    for (const input of [
      `command $(function foo${slash} bar case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(function foo${slash} bar case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('checks word-join markers after removing continuations', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(case some$(printf x)${slash}${newline}in in esac; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(case some$(printf x)${slash}${newline}in in esac; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('marks flat extglob closers as part of their shell word', () => {
    const input = `bash -O extglob -c 'curl $(case @(x)in in esac; printf https://example.com/) -U user:${SECRET}'`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('reads quoted coprocess names as complete shell words', () => {
    for (const input of [
      `command $(coproc "NAME" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(coproc "NAME" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes assignment operators after array subscripts', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(a[1<<2]${slash}${newline}=4${newline}printf https://example.com/) -U user:${SECRET}`,
      `curl $(a[1<<2]+${slash}${newline}=4${newline}printf https://example.com/) -U user:${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes case terminators across line continuations', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(case x in x) :;${slash}${newline}; y) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(case x in x) :;${slash}${newline}; y) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('shares a cumulative depth budget across flat scanner calls', () => {
    const repeated = 'echo ' + '${y:-'.repeat(30) + '$(';
    const closed = ')' + '}'.repeat(30);
    const text = 'echo ${x:-$(' + repeated.repeat(128) + 'true' + closed.repeat(128) + ')}; redis-cli -a ' + SECRET;
    expect(asText(text)).not.toContain(SECRET);
  });

  it('skips shell comments before accepting conditional closers', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $([[ a == a # ]] ; case x in${newline}]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == a # ]] ; case x in${newline}]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('decodes ANSI-C escapes before validating a coprocess name', () => {
    const slash = String.fromCharCode(92);
    expect(asText(`command $(coproc $'${slash}116AME' case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`)).not.toContain(SECRET);
  });

  it('accepts a newline inside an assignment subscript', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(a[1<<2${newline}]=4${newline}printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(a[1<<2${newline}]=4${newline}printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('joins a conditional extglob operand with a following closer', () => {
    for (const input of [
      `curl $([[ a == @(a)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == @(a)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('ends a function definition without joining the next word', () => {
    for (const input of [
      `command $(f()case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(f()case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes a continued expansion opener in a conditional', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $([[ a == $${slash}${newline}(printf a)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == $${slash}${newline}(printf a)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps a subscript lookahead inside one command', () => {
    for (const input of [
      `echo a[; docker login --help >/dev/null; command -p redis-cli -a ${SECRET}; echo ]=b`,
      `bash -c 'echo a[; docker login --help >/dev/null; command -p redis-cli -a ${SECRET}; echo ]=b'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps a multiline subscript lookahead inside its assignment token', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `echo a[${newline}docker login --help >/dev/null${newline}command -p redis-cli -a ${SECRET}${newline}echo ]=b`,
      `bash -c 'echo a[${newline}docker login --help >/dev/null${newline}command -p redis-cli -a ${SECRET}${newline}echo ]=b'`,
      `curl $(x=1 a[1<<2${newline}]=4${newline}printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(x=1 a[1<<2${newline}]=4${newline}printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves comment line endings in flat script scanning', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `bash -c '# docker login ${slash}${newline}command -p redis-cli -a ${SECRET}'`,
      `bash -c 'echo hi; # docker login ${slash}${newline}command -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('scans credentials in commented commands', () => {
    for (const input of [
      `# curl -U user:${SECRET}`,
      `bash -c '# curl -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('preserves continued credential scopes in heredoc bodies', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      [`bash <<EOF`, `curl ${slash}`, `-U user:${SECRET} https://example.com`, 'EOF'].join(newline),
      [`cat <<'EOF'`, `curl ${slash}`, `-U user:${SECRET} https://example.com`, 'EOF'].join(newline),
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('treats extglob groups as data in skipped command bodies', () => {
    for (const input of [
      `echo \${x:-$(curl @(one|two) -U user:${SECRET})}`,
      `bash -c 'echo \${x:-$(curl @(one|two) -U user:${SECRET})}'`,
      `bash -O extglob -c 'echo \${x:-$(curl @(one|two) -U user:${SECRET})}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('bounds nested extglob traversal in flat quoted scripts', () => {
    const nested = '@('.repeat(3000) + 'x' + ')'.repeat(3000);
    expect(asText(`bash -c 'curl ${nested} -U user:${SECRET}'`)).not.toContain(SECRET);
  });

  it('records executable scopes in conditional process substitutions', () => {
    for (const input of [
      `[[ -n <(mysql --help >/dev/null; command -p redis-cli -a ${SECRET}) ]]`,
      `bash -c '[[ -n <(mysql --help >/dev/null; command -p redis-cli -a ${SECRET}) ]]'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('handles indexed entries in compound array assignments', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(a=([1<<2]=4)${newline}printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(a=([1<<2]=4)${newline}printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('uses expansion-aware boundaries for comments in conditionals', () => {
    for (const input of [
      `curl $([[ a == <(printf a)# ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == <(printf a)# ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps clause keywords after compound conditions', () => {
    for (const input of [
      `command $(if [[ a == a ]] then case x in x) :;; esac; fi; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(if [[ a == a ]] then case x in x) :;; esac; fi; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes locale-quoted coprocess names', () => {
    for (const input of [
      `command $(coproc $"NAME" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(coproc $"NAME" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continued arithmetic openers in conditionals', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $([[ a == $(${slash}${newline}(1 << 2${newline})) ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == $(${slash}${newline}(1 << 2${newline})) ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes bracket-style arithmetic before heredocs', () => {
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(a=$[1<<2]${newline}printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $(a=$[1<<2]${newline}printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continued substitutions in skipped command bodies', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `echo \${x:-$(curl $${slash}${newline}(printf https://example.com/; :) -U user:${SECRET})}`,
      `bash -c 'echo \${x:-$(curl $${slash}${newline}(printf https://example.com/; :) -U user:${SECRET})}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('joins continued ANSI-C heredoc openers before reading delimiters', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `curl $(cat <<$${slash}${newline}'EOF'${newline}https://example.com/${newline}EOF${newline}) -U user:${SECRET}`,
      `bash -c 'curl $(cat <<$${slash}${newline}'EOF'${newline}https://example.com/${newline}EOF${newline}) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('restores command position after an arithmetic for header', () => {
    for (const input of [
      `command $(for ((i=0;i<1;i++)) do case x in x) :;; esac; done; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(for ((i=0;i<1;i++)) do case x in x) :;; esac; done; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
      `command $(for ((i=0;i<1;i++))do case x in x) :;; esac; done; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(for ((i=0;i<1;i++))do case x in x) :;; esac; done; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('skips a process substitution operand in a conditional', () => {
    for (const input of [
      `curl $([[ a == <(printf a)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == <(printf a)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
      `curl $([[ a == <(case x in x) printf a;; esac)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == <(case x in x) printf a;; esac)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('resets ANSI-C name truncation for each segment', () => {
    const slash = String.fromCharCode(92);
    expect(asText(`command $(coproc $'${slash}0-'$'NAME' case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`)).not.toContain(SECRET);
  });

  it('keeps a quoted reserved word as a coprocess name', () => {
    for (const input of [
      `command $(coproc "case" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(coproc "case" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
      `command $(coproc 'case' case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('recognizes a conditional grouping before a closer', () => {
    for (const input of [
      `curl $([[ ( a == a )]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ ( a == a )]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('reads a continued compound keyword after a coprocess name', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(coproc NAME ca${slash}${newline}se x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(coproc NAME ca${slash}${newline}se x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('consumes quoted function names as complete shell words', () => {
    for (const input of [
      `command $(function "foo bar" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(function "foo bar" case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('requires a shell-word boundary before a conditional closer', () => {
    for (const input of [
      `curl $([[ a == $(printf a)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}`,
      `bash -c 'curl $([[ a == $(printf a)]] || case == case && in == in ]]; printf https://example.com/) -U user:${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continued substitution openers in parameter values', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `wget --password=\${x:-$${slash}${newline}(printf %s x} ${SECRET})} https://example.com/`,
      `bash -c 'wget --password=\${x:-$${slash}${newline}(printf %s x} ${SECRET})} https://example.com/'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('normalizes continued parentheses of a function declaration', () => {
    const slash = String.fromCharCode(92);
    const newline = String.fromCharCode(10);
    for (const input of [
      `command $(f(${slash}${newline}) case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
      `bash -c 'command $(f(${slash}${newline}) case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}'`,
    ]) expect(asText(input)).not.toContain(SECRET);
  });

  it('keeps process substitution bounds out of quoted heredoc data', () => {
    const newline = String.fromCharCode(10);
    const input = `curl $(cat >/dev/null <<'EOF'${newline}<(case x in)${newline}EOF${newline}printf https://example.com/${newline}) -U user:${SECRET}`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it('truncates ANSI-C coprocess names at a decoded NUL', () => {
    const slash = String.fromCharCode(92);
    for (const name of [`NAME${slash}0-`, `NAME${slash}x00-`, `NAME${slash}u0000-`, `NAME${slash}U00000000-`, `NAME${slash}c@-`]) {
      for (const input of [
        `command $(coproc $'${name}' case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}`,
        `bash -c "command $(coproc $'${name}' case x in x) :;; esac; docker login --help >/dev/null) -p redis-cli -a ${SECRET}"`,
      ]) expect(asText(input)).not.toContain(SECRET);
    }
  });

  it('keeps quoted heredoc data out of substitution scope recording', () => {
    const newline = String.fromCharCode(10);
    const input = `curl $(cat >/dev/null <<'EOF'${newline}$(case x in)${newline}EOF${newline}printf https://example.com/${newline}) -U user:${SECRET}`;
    expect(asText(input)).not.toContain(SECRET);
  });

  it.each([
    [`Authorization: Bearer ${SECRET}`, 'Authorization: Bearer ***'],
    [`authorization:bearer ${SECRET}`, 'authorization:bearer ***'],
    [`AUTHORIZATION: Basic ${SECRET}`, 'AUTHORIZATION: Basic ***'],
    [`Proxy-Authorization: Basic ${SECRET}`, 'Proxy-Authorization: Basic ***'],
    [`Authorization: Bearer "${SECRET}"`, 'Authorization: Bearer ***'],
    [`Authorization: Digest username="u", response="${SECRET}"`, 'Authorization: ***'],
    [`Authorization: ApiKey ${SECRET}`, 'Authorization: ***'],
    [`Authorization: Negotiate ${SECRET}`, 'Authorization: ***'],
    [`curl -H "Authorization: Bearer ${SECRET}" -H "Accept: x" h`, 'curl -H "Authorization: Bearer ***" -H "Accept: x" h'],
    [`curl -H 'Authorization: Digest u="a", r="${SECRET}"' -H "Accept: x" h`, `curl -H 'Authorization: ***' -H "Accept: x" h`],
    [`{"Authorization": "Bearer ${SECRET}", "Accept": "x"}`, '{"Authorization": "Bearer ***", "Accept": "x"}'],
    [`{"headers": {"Authorization": "Digest u=\\"a\\", r=\\"${SECRET}\\""}}`, '{"headers": {"Authorization": "***"}}'],
    [`> Authorization: Bearer ${SECRET}\n> Host: h`, '> Authorization: Bearer ***\n> Host: h'],
    ['Authorization:', 'Authorization:'],
    ['the Authorization: header', 'the Authorization: ***'],
  ])('the Authorization header: %s', (input, expected) => {
    expect(asText(input)).toBe(expected);
    expect(asText(expected), 'a second pass').toBe(expected);
  });

  it('keeps a secret out of an array of arguments whatever the element that holds it, and masks the value after a flag that is no string', () => {
    expect(asArgv(['tool', '--password', 5, 'x'])).toEqual(['tool', '--password', '***', 'x']);
    expect(asArgv(['tool', '--user', 5, 'x'])).toEqual(['tool', '--user', 5, 'x']);
    expect(asArgv(['curl', '-u', `a:${SECRET}`, '-u', `b:${SECRET}`])).toEqual(['curl', '-u', 'a:***', '-u', 'b:***']);
    expect(asArgv(['mysql', 'x', 'curl', 'redis-cli', `-p${SECRET}`, '-U', `u:${SECRET}`, '-a', SECRET, 'tail'])).toEqual(['mysql', 'x', 'curl', 'redis-cli', '-p***', '-U', 'u:***', '-a', '***', 'tail']);
    expect(asArgv(['curl', '-U', `u:${SECRET}`, 'redis-cli', '-a', SECRET])).toEqual(['curl', '-U', 'u:***', 'redis-cli', '-a', '***']);
  });

  it('masks the password after -p of a login, and keeps what the table leaves alone: a long name that only starts like an option', () => {
    expect(asText(`run --password-file=/etc/x y --token-count 5`)).toBe('run --password-file=/etc/x y --token-count 5');
    expect(asText(`docker login -u me -p ${SECRET}`)).toBe('docker login -u me -p ***');
    expect(asText(`podman login -p${SECRET} registry`)).toBe('podman login -p*** registry');
    expect(asText(`helm registry login -p ${SECRET}`)).toBe('helm registry login -p ***');
    expect(asText(`oc login -p ${SECRET}`)).toBe('oc login -p ***');
    expect(asText(`/usr/bin/docker login -p ${SECRET}`)).toBe('/usr/bin/docker login -p ***');
    expect(asText(`docker 'login' -p ${SECRET}`)).toBe(`docker 'login' -p ***`);
    expect(asText(`'docker' login -p ${SECRET}`)).toBe(`'docker' login -p ***`);
    expect(asText(`docker "login" -p ${SECRET}`)).toBe(`docker "login" -p ***`);
    expect(asText(`"docker" login -p ${SECRET}`)).toBe(`"docker" login -p ***`);
    expect(asText(`'docker' 'login' -p ${SECRET}`)).toBe(`'docker' 'login' -p ***`);
    expect(asText(`helm 'registry' login -p ${SECRET}`)).toBe(`helm 'registry' login -p ***`);
    expect(asText(`'helm' 'registry' 'login' -p ${SECRET}`)).toBe(`'helm' 'registry' 'login' -p ***`);
    expect(asText(`sh -c "docker 'login' -p ${SECRET}"`)).toBe(`sh -c "docker 'login' -p ***"`);
    expect(asText(`sh -c "docker \\"login\\" -p ${SECRET}"`)).toBe(`sh -c "docker \\"login\\" -p ***"`);
    expect(asArgv(['docker', 'login', '--password-stdin', '-u', 'me'])).toEqual(['docker', 'login', '--password-stdin', '-u', 'me']);
    expect(asArgv(['docker', 'run', '-p', '8080:80'])).toEqual(['docker', 'run', '-p', '8080:80']);
  });

  it('does not mask the -p of a command that only mentions login (a file, a name, a host)', () => {
    expect(asText(`git log -S login -p src/auth.ts`)).toBe('git log -S login -p src/auth.ts');
    expect(asText(`docker run --name login -p 80:80 img`)).toBe('docker run --name login -p 80:80 img');
    expect(asText(`python login.py -p 5`)).toBe('python login.py -p 5');
    expect(asText(`ssh login.example.com -p 2222`)).toBe('ssh login.example.com -p 2222');
    expect(asArgv(['git', 'log', '-S', 'login', '-p', 'src/auth.ts'])).toEqual(['git', 'log', '-S', 'login', '-p', 'src/auth.ts']);
    expect(asArgv(['ssh', 'login.cluster.edu', '-p', '2222'])).toEqual(['ssh', 'login.cluster.edu', '-p', '2222']);
  });

  it('masks the password of a login that has global options of its tool before it, with or without a value, in text and in arrays', () => {
    // an option with a value, in the two forms (`--context x`, `--context=x`), a cluster of several, and a short letter with its value
    expect(asText(`docker --context x login -p ${SECRET}`)).toBe('docker --context x login -p ***');
    expect(asText(`docker --context=x login -p ${SECRET}`)).toBe('docker --context=x login -p ***');
    expect(asText(`docker -H tcp://h:2376 --log-level debug login -p ${SECRET} reg`)).toBe('docker -H tcp://h:2376 --log-level debug login -p *** reg');
    expect(asText(`podman --remote --root /var/lib/containers login -p${SECRET} registry`)).toBe('podman --remote --root /var/lib/containers login -p*** registry');
    expect(asText(`nerdctl --namespace k8s.io login -p ${SECRET} reg`)).toBe('nerdctl --namespace k8s.io login -p *** reg');
    expect(asText(`helm --kube-context x registry login -p ${SECRET}`)).toBe('helm --kube-context x registry login -p ***');
    expect(asText(`docker --context "work" login -p ${SECRET}`)).not.toContain(SECRET);
    expect(asText(`docker --context 'work' login -p '${SECRET}'`)).not.toContain(SECRET);
    expect(asText(`docker --context x login --password ${SECRET}`)).toBe('docker --context x login --password ***');
    expect(asText(`docker --context x login --password=${SECRET}`)).toBe('docker --context x login --password=***');
    // an option that takes no value is taken for one, so the login after it still counts (fail closed)
    expect(asText(`docker --debug login -p ${SECRET}`)).toBe('docker --debug login -p ***');
    // a word after the options that is no value of one ends the reading: the -p of a run is no login's
    expect(asText(`docker --context x run --name login -p 80:80 img`)).toBe('docker --context x run --name login -p 80:80 img');
    expect(asText(`docker --context x run -p 8080:80 img`)).toBe('docker --context x run -p 8080:80 img');
    expect(asText(`docker --context x login`)).toBe('docker --context x login');
    expect(asText(`docker --context x; login -p 80:80`)).toBe('docker --context x; login -p 80:80');
    expect(asArgv(['docker', '--context', 'x', 'login', '-p', SECRET])).toEqual(['docker', '--context', 'x', 'login', '-p', '***']);
    expect(asArgv(['docker', '--context=x', 'login', '-p', SECRET])).toEqual(['docker', '--context=x', 'login', '-p', '***']);
    expect(asArgv(['nerdctl', '--namespace', 'k8s.io', 'login', '-p', SECRET])).toEqual(['nerdctl', '--namespace', 'k8s.io', 'login', '-p', '***']);
    expect(asArgv(['helm', '--kube-context', 'x', 'registry', 'login', '-p', SECRET])).toEqual(['helm', '--kube-context', 'x', 'registry', 'login', '-p', '***']);
    expect(asArgv(['docker', '--context', 'x', 'login', '-p', SECRET], { maxChars: MAX })).toEqual(['docker', '--context', 'x', 'login', '-p', '***']);
    expect(asArgv(['docker', '--context', 'x', 'run', '--name', 'login', '-p', '80:80'])).toEqual(['docker', '--context', 'x', 'run', '--name', 'login', '-p', '80:80']);
    expect(asArgv(['docker', '--context', 'x', 'login'])).toEqual(['docker', '--context', 'x', 'login']);
    // the same forms as the text rows: a value that looks like a tool, a path, a helm option without a value before or after `registry`
    expect(asArgv(['helm', '--kube-context', 'prod-oc', 'registry', 'login', '-p', SECRET])).toEqual(['helm', '--kube-context', 'prod-oc', 'registry', 'login', '-p', '***']);
    expect(asArgv(['helm', '--kube-context', 'docker-desktop', 'registry', 'login', '-p', SECRET])).toEqual(['helm', '--kube-context', 'docker-desktop', 'registry', 'login', '-p', '***']);
    expect(asArgv(['docker', '--context', 'my-helm', 'login', '-p', SECRET])).toEqual(['docker', '--context', 'my-helm', 'login', '-p', '***']);
    expect(asArgv(['docker', '--context', 'helm-x', 'login', '-p', SECRET])).toEqual(['docker', '--context', 'helm-x', 'login', '-p', '***']);
    expect(asArgv(['docker', '--config', '/tmp/helm', 'login', '-p', SECRET])).toEqual(['docker', '--config', '/tmp/helm', 'login', '-p', '***']);
    expect(asArgv(['helm', '--debug', 'registry', 'login', '-p', SECRET])).toEqual(['helm', '--debug', 'registry', 'login', '-p', '***']);
    expect(asArgv(['helm', 'registry', '--debug', 'login', '-p', SECRET])).toEqual(['helm', 'registry', '--debug', 'login', '-p', '***']);
    expect(asArgv(['helm', '--insecure-skip-tls-verify', 'registry', 'login', '-p', SECRET])).toEqual(['helm', '--insecure-skip-tls-verify', 'registry', 'login', '-p', '***']);
  });
  it('masks the password of a login whose tool is glued to a substitution (`$(pwd)/docker`), in text and in arrays', () => {
    // the word after a substitution is the rest of its shell word, and a tool name in it still starts the login
    expect(asText(`$(brew --prefix)/bin/docker login -p ${SECRET}`)).toBe('$(brew --prefix)/bin/docker login -p ***');
    expect(asText(`$(pwd)/docker login -p ${SECRET}`)).toBe('$(pwd)/docker login -p ***');
    expect(asText(`$(pwd)/docker login -u u -p ${SECRET}`)).toBe('$(pwd)/docker login -u u -p ***');
    expect(asText(`$(go env GOPATH)/bin/helm registry login -p ${SECRET}`)).toBe('$(go env GOPATH)/bin/helm registry login -p ***');
    expect(asText(`\`pwd\`/nerdctl login -p ${SECRET}`)).toBe('`pwd`/nerdctl login -p ***');
    expect(asText(`docker --config $(pwd)/docker login -p ${SECRET}`)).toBe('docker --config $(pwd)/docker login -p ***');
    expect(asArgv(['$(pwd)/docker', 'login', '-p', SECRET])).toEqual(['$(pwd)/docker', 'login', '-p', '***']);
    expect(asArgv(['$(pwd)/helm', 'registry', 'login', '-p', SECRET])).toEqual(['$(pwd)/helm', 'registry', 'login', '-p', '***']);
  });
});

describe('maskJevState: random commands, each with one option, against the table', () => {
  // a small deterministic generator, so a failure names the same input every time
  const seeded = (seed) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const KEY = 'Zq7xK9mW';
  // [a program as written, its kind]
  const programs = [['mysql', 'password'], ['mysqldump', 'password'], ['mariadb', 'password'], ['sshpass', 'password'], ['docker login', 'password'], ['curl', 'curl'], ['redis-cli', 'redis-cli'], ['MYSQL.EXE', 'password'], ['/usr/bin/curl', 'curl'], ['docker exec db mysql', 'password'], ['tool', ''], ['sh -c', '']];
  // [the option written out with a value builder, the kind of program it needs]. A builder gets a value maker: (prefix, plain) => text
  const options = [
    [(v) => `-u ${v('u:')}`, ''], [(v) => `-u${v('u:')}`, ''], [(v) => `-u=${v('u:')}`, ''], [(v) => `--user ${v('u:')}`, ''], [(v) => `--user=${v('u:')}`, ''], [(v) => `--USER=${v('u:')}`, ''],
    [(v) => `-sSu ${v('u:')}`, ''], [(v) => `-sSu${v('u:')}`, ''], [(v) => `-U ${v('u:')}`, 'curl'], [(v) => `--proxy-user ${v('u:')}`, ''],
    [(v) => `-p ${v('')}`, 'password'], [(v) => `-p${v('')}`, 'password'], [(v) => `-sNp${v('')}`, 'password'], [(v) => `-a ${v('')}`, 'redis-cli'], [(v) => `-a${v('')}`, 'redis-cli'],
    [(v) => `--password ${v('')}`, ''], [(v) => `--password=${v('')}`, ''], [(v) => `--token ${v('')}`, ''], [(v) => `--api-key=${v('')}`, ''], [(v) => `--ftp-password ${v('')}`, ''],
    [(v) => `-H "Authorization: Bearer ${v('', true)}"`, ''], [(v) => `-H 'Authorization: Basic ${v('', true)}'`, ''], [(v) => `Authorization: Digest a="b", c="${v('', true)}"`, ''],
    [(v) => `'-u' '${v('u:', true)}'`, ''], [(v) => `"-p" "${v('', true)}"`, 'password'], [(v) => `"--user=${v('u:', true)}"`, ''],
  ];
  const fill = ['-v', '-e "select 1; select 2"', '-h host', '-P 3306', '--port=22', 'db', 'x', '--', "-H 'A: b'"];
  const values = [(p) => `${p}${KEY}`, (p) => `'${p}a b ${KEY}'`, (p) => `"${p}a ${KEY}"`, (p) => `${p}a\\ ${KEY}`, (p) => `${p}'x'${KEY}`];

  it('hides the key of each one, the same again on a second pass, and in the sent part of a window, for 3000 commands of a fixed seed', () => {
    const next = seeded(20260517);
    const pick = (list) => list[Math.floor(next() * list.length)];
    let masked = 0;
    for (let n = 0; n < 3000; n++) {
      const [program, kind] = pick(programs);
      const [build, needs] = pick(options);
      const value = pick(values);
      const parts = [program];
      for (let i = 0, count = Math.floor(next() * 3); i < count; i++) parts.push(pick(fill));
      parts.push(build((prefix, plain) => (plain ? `${prefix}${KEY}` : value(prefix))));
      if (next() < 0.5) parts.push(pick(fill));
      const text = (next() < 0.3 ? 'w '.repeat(Math.floor(next() * 120)) : '') + parts.join(' ');
      const out = asText(text);
      if (needs === '' || needs === kind) {
        expect(out, text).not.toContain(KEY);
        for (const max of [60, MAX]) {
          expect(asText(text, { maxChars: max }).slice(0, max), `${text}: window ${max}`).not.toContain(KEY.slice(0, 4));
        }
        masked++;
      } else {
        expect(out, `${text}: an option of another program stays`).toContain(KEY);
      }
      expect(asText(out), `${text}: a second pass`).toBe(out);
    }
    expect(masked).toBeGreaterThan(2000);
  });
});

describe('maskJevState: the cost of the options is the window, not the input', () => {
  // CPU time of this process in ms. Time spent waiting for a free core, which grows with the load of the machine, does
  // not count. The default pool of the test runner gives each test file its own process.
  const cpuMs = () => {
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  };
  const repeatTo = (unit, n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  // text shapes that a rule that backtracks or reads on from every start would take quadratic time on
  const shapes = {
    'a dash and a run of the letter': (n) => `-${'u'.repeat(n)}`,
    'one cluster': (n) => `-${repeatTo('sS', n)}`,
    'many clusters with no option at their end': (n) => repeatTo('-sS ', n),
    'many clusters that end in an option with no value': (n) => repeatTo('-sSu ', n),
    'quotes': (n) => "'".repeat(n),
    'an option and quotes': (n) => `-u ${"'".repeat(n)}`,
    'many options': (n) => repeatTo('-u ', n),
    'many quoted options': (n) => repeatTo('"-u" ', n),
    'a program and many commands': (n) => `${repeatTo('mysql ;', n)} -p x`,
    'a program and many -p': (n) => `mysql ${repeatTo('-p ', n)}`,
    'long names': (n) => repeatTo('--password ', n),
    'long names with =': (n) => repeatTo('--user=', n),
    'headers': (n) => repeatTo('Authorization:', n),
    'headers and quotes': (n) => repeatTo('Authorization: "', n),
    'backslashes after an option': (n) => `-u ${'\\'.repeat(n)}`,
    'a program with no option at the end of each line': (n) => repeatTo('redis-cli x\n', n),
    'apostrophes and commands': (n) => `${repeatTo("' ;", n)}mysql -p x`,
  };
  it.each(Object.keys(shapes))('reads %s of 8 MiB to its window and no further', (name) => {
    const text = shapes[name](8 * 1024 * 1024);
    const times = [];
    for (let i = 0; i < 3; i++) {
      const started = cpuMs();
      maskJevState({ t: text }, { maxChars: MAX });
      times.push(cpuMs() - started);
    }
    expect(Math.min(...times)).toBeLessThan(300);
  });

  it.each(Object.keys(shapes))('takes time in proportion to the text without a window: %s', (name) => {
    // 1 MiB then 4 MiB: four times the text takes well under sixteen times as long (a quadratic rule would take sixteen)
    const time = (n) => {
      const text = shapes[name](n);
      const best = [];
      for (let i = 0; i < 3; i++) {
        const started = cpuMs();
        maskJevState({ t: text });
        best.push(cpuMs() - started);
      }
      return Math.min(...best);
    };
    const small = time(1024 * 1024);
    const large = time(4 * 1024 * 1024);
    expect(large, `${small.toFixed(0)} ms, then ${large.toFixed(0)} ms`).toBeLessThan(Math.max(small, 25) * 12);
  });

  it('reads repeated serialized login lists in linear time', () => {
    // Two sizes in one process, as in the test above: 2000 and 8000 repeats (about 52 KB and 208 KB), best of three runs
    // each. Linear work gives a ratio near 4 and quadratic work near 16. The limit of 8 is the geometric middle of the two:
    // linear has a 2x margin and quadratic is 2x over. The floor of 25 ms keeps a very fast small run from making the limit
    // too tight. The 8000 size is the one the former absolute check used.
    const login = (n) => `[${'"docker","login","-p","x",'.repeat(n)}"x"]`;
    const time = (n) => {
      const text = login(n);
      const best = [];
      for (let i = 0; i < 3; i++) {
        const started = cpuMs();
        maskJevState({ t: text });
        best.push(cpuMs() - started);
      }
      return Math.min(...best);
    };
    const small = time(2000);
    const large = time(8000);
    expect(large, `${small.toFixed(0)} ms, then ${large.toFixed(0)} ms`).toBeLessThan(Math.max(small, 25) * 8);
    expect(maskJevState({ t: login(8000) }).t).toContain('***');
  });
});
