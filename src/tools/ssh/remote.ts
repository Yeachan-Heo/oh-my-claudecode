/**
 * The remote side of the ssh file tools: one python3 program, sent base64-encoded as an argument of `python3 -c`, so
 * nothing is installed on the host. It reads one JSON request from stdin and prints one JSON line.
 *
 * Every path is resolved on the host. A path that leaves the root, through ".." or through a link, is refused with
 * outside_root. Writes go to a temporary file in the same directory followed by a rename, and keep the owner, group and
 * mode of the file they replace. A write into a .git directory, or into the metadata directory that a .git link or gitdir file in the
 * root points to, is refused. Search reads git's file list only from the repository whose .git is the nearest one at or above the
 * root, and only when that .git is a real directory owned by the account that runs the program. A root whose contents the repository
 * ignores is walked as plain files. Needs a POSIX shell and python3 on the host.
 */

const PROGRAM = String.raw`
import fnmatch
import hashlib
import json
import os
import re
import signal
import stat
import subprocess
import sys
import tempfile

LIMIT_BYTES = 16 * 1024 * 1024
WINDOW_BYTES = 40 * 1024
SEARCH_BYTES = 40 * 1024
SEARCH_MATCHES = 500
SEARCH_SECONDS = 50
BOM = b'\xef\xbb\xbf'
# A name inside the root that no file has. git check-ignore is asked about it, so a rule that ignores everything in the root decides.
IGNORE_PROBE = 'ssh-search-probe'


class SearchTimeout(Exception):
    pass


def on_alarm(signum, frame):
    raise SearchTimeout()


class Refusal(Exception):
    def __init__(self, code, message):
        Exception.__init__(self, message)
        self.code = code
        self.message = message


def refuse(code, message):
    raise Refusal(code, message)


def inside(path, root):
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def lexists(path):
    # os.path.lexists answers False for every error, so a path the account may not look at would read as missing. Only a missing
    # entry, or a parent that is not a directory, is missing here. Any other error is raised.
    try:
        os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return False
    return True


def resolve_path(root, rel, must_exist):
    if not isinstance(rel, str) or rel == '' or '\x00' in rel or os.path.isabs(rel):
        refuse('bad_path', 'the path must be relative to the root and not empty')
    # '..' is resolved lexically before anything is looked up, so the target holds no '..' and every link on its way is seen by
    # the checks below. A target that is the root itself, or that climbs out of it, is refused.
    target = os.path.normpath(os.path.join(root, rel))
    if target == root or not inside(target, root):
        refuse('outside_root', 'the path leaves the root or names the root itself: ' + rel)
    probe = target
    while not lexists(probe):
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    if not inside(os.path.realpath(probe), root):
        refuse('outside_root', 'the path leaves the root: ' + rel)
    if lexists(target):
        real = os.path.realpath(target)
        if not inside(real, root):
            refuse('outside_root', 'the path leaves the root through a link: ' + rel)
        if os.path.isdir(real):
            refuse('not_file', 'the path is a directory: ' + rel)
        return real
    if must_exist:
        refuse('not_found', 'no such file: ' + rel)
    # The missing tail has no '..' and no existing link in it, so it is joined to the real path of the deepest existing ancestor.
    return os.path.join(os.path.realpath(probe), os.path.relpath(target, probe))


def in_git_dir(path, root):
    # Git metadata: any segment of the path below the root that is named .git, in any letter case.
    return any(part.lower() == '.git' for part in os.path.relpath(path, root).split(os.sep))


def git_metadata_dirs(root):
    # The metadata directory that a .git link or a gitdir file in the root points to, when there is one.
    entry = os.path.join(root, '.git')
    if os.path.islink(entry):
        return [os.path.realpath(entry)]
    if os.path.isfile(entry):
        try:
            with open(entry, 'rb') as handle:
                first = handle.read(4096).decode('utf-8', 'replace').split('\n')[0].strip()
        except OSError:
            return []
        if first.startswith('gitdir:'):
            return [os.path.realpath(os.path.join(root, first[len('gitdir:'):].strip()))]
    return []


def same_directory_ancestor(path, meta, root):
    # On a case-insensitive file system two names that differ only in case are one directory, and the text of the path does not
    # show it. So each existing ancestor of the path, up to the root, is compared with the metadata directory by identity.
    probe = path
    while inside(probe, root):
        try:
            if os.path.samefile(probe, meta):
                return True
        except OSError:
            pass
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    return False


def writable_path(root, rel, must_exist):
    path = resolve_path(root, rel, must_exist)
    # The path as written is checked too: through a link to a .git directory, the resolved path has no .git segment.
    if in_git_dir(os.path.normpath(os.path.join(root, rel)), root) or in_git_dir(path, root):
        refuse('git_metadata', 'the path is inside a .git directory, which is never written: ' + rel)
    if any(inside(path, meta) or same_directory_ancestor(path, meta, root) for meta in git_metadata_dirs(root)):
        refuse('git_metadata', 'the path is inside the metadata directory of the .git link of the root, which is never written: ' + rel)
    return path


def read_limited(path):
    if os.stat(path).st_size > LIMIT_BYTES:
        refuse('too_large', 'the file is larger than 16 MiB')
    with open(path, 'rb') as handle:
        return handle.read()


def decode_text(data):
    if b'\x00' in data[:8192]:
        refuse('not_text', 'the file looks binary')
    try:
        return data.decode('utf-8')
    except UnicodeDecodeError:
        refuse('not_text', 'the file is not UTF-8 text')


def default_mode():
    mask = os.umask(0o022)
    os.umask(mask)
    return 0o666 & ~mask


def existing_stat(path):
    return os.stat(path) if os.path.isfile(path) else None


def write_atomic(path, data, existing):
    # existing is the os.stat result of the file being replaced, or None for a new file.
    handle, temp = tempfile.mkstemp(dir=os.path.dirname(path), prefix='.omc-ssh-', suffix='.tmp')
    try:
        with os.fdopen(handle, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        if existing is None:
            os.chmod(temp, default_mode())
        else:
            # The owner and group are set before the mode, because chown can clear the set-id bits.
            try:
                os.chown(temp, existing.st_uid, existing.st_gid)
            except PermissionError:
                refuse('permission', 'the file belongs to another user, so its owner and group cannot be kept: only its owner or root can change it, and it was not changed')
            os.chmod(temp, stat.S_IMODE(existing.st_mode))
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise


def check_expected(path, expected):
    if expected is None:
        return
    current = sha256(read_limited(path)) if os.path.isfile(path) else None
    if current != expected:
        refuse('stale', 'the file changed since it was read; read it again before changing it')


def op_read(req, root):
    path = resolve_path(root, req.get('path'), True)
    if not os.path.isfile(path):
        refuse('not_found', 'no such file: ' + str(req.get('path')))
    data = read_limited(path)
    body = data[3:] if data.startswith(BOM) else data
    lines = decode_text(body).split('\n')
    if lines and lines[-1] == '':
        lines.pop()
    total = len(lines)
    start = req.get('start') or 1
    if not isinstance(start, int) or start < 1:
        refuse('bad_request', 'start must be a line number from 1')
    limit = req.get('lines')
    window = []
    used = 0
    index = start - 1
    while index < total and (limit is None or len(window) < limit):
        text = lines[index].rstrip('\r')
        encoded = text.encode('utf-8')
        if not window and len(encoded) > WINDOW_BYTES:
            text = encoded[:WINDOW_BYTES].decode('utf-8', 'ignore') + ' [line cut]'
            encoded = text.encode('utf-8')
        cost = len(encoded) + 16
        if window and used + cost > WINDOW_BYTES:
            break
        window.append((index + 1, text))
        used += cost
        index += 1
    return {
        'sha256': sha256(data),
        'total': total,
        'from': start,
        'to': window[-1][0] if window else start - 1,
        'next': index + 1 if index < total else None,
        'text': '\n'.join('%d: %s' % item for item in window),
    }


def op_write(req, root):
    content = req.get('content')
    if not isinstance(content, str):
        refuse('bad_request', 'content must be text')
    data = content.encode('utf-8')
    if len(data) > LIMIT_BYTES:
        refuse('too_large', 'the content is larger than 16 MiB')
    path = writable_path(root, req.get('path'), False)
    check_expected(path, req.get('expected_sha256'))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    write_atomic(path, data, existing_stat(path))
    return {'bytes': len(data), 'sha256': sha256(data)}


def line_ending_at(text, position):
    end = text.find('\n', position)
    if end >= 0:
        return '\r\n' if end > 0 and text[end - 1] == '\r' else '\n'
    start = text.rfind('\n', 0, position)
    if start >= 0:
        return '\r\n' if start > 0 and text[start - 1] == '\r' else '\n'
    return '\n'


def op_edit(req, root):
    old = req.get('old')
    new = req.get('new')
    if not isinstance(old, str) or old == '' or not isinstance(new, str):
        refuse('bad_request', 'old must be text that is not empty, and new must be text')
    path = writable_path(root, req.get('path'), True)
    if not os.path.isfile(path):
        refuse('not_found', 'no such file: ' + str(req.get('path')))
    check_expected(path, req.get('expected_sha256'))
    data = read_limited(path)
    bom = data.startswith(BOM)
    text = decode_text(data[3:] if bom else data)
    # The old text matches with either line ending at each of its line breaks. Only the matched text is replaced, and the
    # new text takes the line ending of the place it goes, so every other byte of the file stays as it was.
    needle = old.replace('\r\n', '\n')
    replacement = new.replace('\r\n', '\n')
    pattern = re.compile(r'\r?\n'.join(re.escape(piece) for piece in needle.split('\n')))
    matches = list(pattern.finditer(text))
    if len(matches) == 0:
        refuse('not_found', 'the old text is not in the file')
    replace_all = req.get('replace_all') is True
    if len(matches) > 1 and not replace_all:
        refuse('ambiguous', 'the old text occurs %d times; give more context or set replace_all' % len(matches))
    chosen = matches if replace_all else matches[:1]
    parts = []
    last = 0
    for match in chosen:
        parts.append(text[last:match.start()])
        eol = '\r\n' if '\r\n' in match.group(0) else line_ending_at(text, match.start())
        parts.append(replacement.replace('\n', eol))
        last = match.end()
    parts.append(text[last:])
    out = (BOM if bom else b'') + ''.join(parts).encode('utf-8')
    if len(out) > LIMIT_BYTES:
        refuse('too_large', 'the edited file would be larger than 16 MiB')
    write_atomic(path, out, existing_stat(path))
    return {'replacements': len(chosen), 'bytes': len(out), 'sha256': sha256(out)}


def git_repository(root):
    # The nearest .git at or above root decides, and nothing above it is looked at. A real directory makes a repository whose
    # work tree is the directory that holds it. git runs only when the account running this program owns that .git, the rule git
    # itself applies to a repository it finds. Any other entry (a file or a link, as in a submodule or a worktree) makes no
    # repository, and the tree is walked as plain files. With no .git above root the tree is walked too, so a layout the ssh tools
    # wrote into root (HEAD, config, objects, refs) is never read by git.
    candidate = root
    while True:
        entry = os.path.join(candidate, '.git')
        try:
            found = lexists(entry)
        except OSError:
            # A .git the account cannot look at decides no repository, so the tree is walked.
            return None
        if found:
            if not os.path.isdir(entry) or os.path.islink(entry):
                return None
            if os.lstat(entry).st_uid != os.geteuid():
                return None
            return candidate
        parent = os.path.dirname(candidate)
        if parent == candidate:
            return None
        candidate = parent


def run_git(repository, cwd, args):
    # Git runs in cwd, with the git directory and the work tree of the repository named explicitly. The repository's config cannot
    # run a command here: core.fsmonitor and the hooks are overridden for this call only, and missing objects are not fetched lazily.
    env = dict(os.environ, GIT_NO_LAZY_FETCH='1')
    try:
        return subprocess.run(
            ['git', '-C', cwd, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--git-dir=' + os.path.join(repository, '.git'), '--work-tree=' + repository] + args,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
        )
    except OSError:
        return None


def check_ignored(repository, name):
    # check-ignore is asked about a name in the repository. It exits 0 when a rule ignores the name (a leading directory counts), 1
    # when none does. Returns True, False, or None when git could not answer.
    done = run_git(repository, repository, ['check-ignore', '-q', '--no-index', '--', name])
    if done is None or done.returncode not in (0, 1):
        return None
    return done.returncode == 0


def git_files(root):
    # Inside a repository, ls-files lists the files under root and honours every .gitignore from the repository's top level down
    # to root. Outside a repository it is not run and the caller walks the tree. Any git error walks the tree as well. Returns the
    # names, and whether git left something out, or None when the tree is to be walked.
    repository = git_repository(root)
    if repository is None:
        return None
    contents_ignored = False
    if root != repository:
        relative = os.path.relpath(root, repository)
        # A root that a rule ignores as a whole is walked: the caller asked for that root, so a rule above it does not decide what is
        # searched, and the tracked files of an ignored root do not stand for the rest of it.
        root_ignored = check_ignored(repository, relative)
        if root_ignored is None or root_ignored:
            return None
        # A rule such as /log/* ignores the contents of root without ignoring root, so the contents are asked about through a name
        # inside root that no file has.
        contents_ignored = check_ignored(repository, os.path.join(relative, IGNORE_PROBE))
        if contents_ignored is None:
            return None
    done = run_git(repository, root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
    if done is None or done.returncode != 0:
        return None
    names = [name for name in done.stdout.decode('utf-8', 'surrogateescape').split('\0') if name]
    # When the contents are ignored and git keeps nothing in root but dot files, as with /log/* and !/log/.keep, the root is walked.
    # When git keeps other names, as with * and !*.ts, those names are the allowed part of root and the rest stays out.
    if contents_ignored and all(os.path.basename(name).startswith('.') for name in names):
        return None
    # git warns on stderr and still exits 0 when it cannot open a directory under root, so the files in it are not listed.
    return names, done.stderr != b''


def list_files(root):
    listed = git_files(root)
    if listed is not None:
        return listed
    errors = []
    names = []
    for dirpath, dirnames, filenames in os.walk(root, onerror=errors.append):
        dirnames[:] = [name for name in dirnames if name != '.git']
        for name in filenames:
            names.append(os.path.relpath(os.path.join(dirpath, name), root))
    return names, len(errors) > 0


def op_search(req, root):
    pattern_text = req.get('pattern')
    if not isinstance(pattern_text, str) or pattern_text == '':
        refuse('bad_request', 'pattern must be a regular expression that is not empty')
    glob = req.get('glob')
    if glob is not None and not isinstance(glob, str):
        refuse('bad_request', 'glob must be text')
    try:
        pattern = re.compile(pattern_text, re.IGNORECASE if req.get('ignore_case') is True else 0)
    except re.error as error:
        refuse('bad_pattern', 'invalid regular expression: %s' % error)
    seconds = req.get('search_seconds', SEARCH_SECONDS)
    if not isinstance(seconds, int) or isinstance(seconds, bool) or not 1 <= seconds <= SEARCH_SECONDS:
        refuse('bad_request', 'search_seconds must be a whole number of seconds from 1 to %d' % SEARCH_SECONDS)
    names, incomplete = list_files(root)
    lines = []
    used = 0
    truncated = False
    # The time budget is a SIGALRM: a regular expression with catastrophic backtracking is interrupted by it, and the
    # search returns what it has found, marked truncated. Without the budget the remote process would keep running after the
    # local ssh was stopped.
    previous = signal.signal(signal.SIGALRM, on_alarm)
    signal.alarm(seconds)
    try:
        for rel in sorted(set(names)):
            if glob and not fnmatch.fnmatch(rel, glob):
                continue
            try:
                path = resolve_path(root, rel, True)
            except Refusal as refusal:
                # Skipping loses nothing for a link to a directory, nor for a path that git lists and the disk does not hold (a tracked
                # file removed without git rm, or outside a sparse checkout). Any other entry that is skipped, a directory such as a
                # submodule or a nested repository (ls-files lists it by its path only), or a path that leaves the root, makes the result
                # incomplete.
                if refusal.code == 'not_found' or (refusal.code == 'not_file' and os.path.islink(os.path.join(root, rel))):
                    continue
                incomplete = True
                continue
            except OSError:
                # The account cannot look at the entry: a directory without search permission, or a loop of links.
                incomplete = True
                continue
            try:
                info = os.stat(path)
            except (FileNotFoundError, NotADirectoryError):
                # A dangling link inside the root: the link holds no text, and its target is not there.
                continue
            except OSError:
                # The link's target exists but the account cannot look at it, or the links form a loop.
                incomplete = True
                continue
            if not stat.S_ISREG(info.st_mode):
                incomplete = True
                continue
            if info.st_size > LIMIT_BYTES:
                continue
            try:
                with open(path, 'rb') as handle:
                    data = handle.read()
            except OSError:
                incomplete = True
                continue
            if b'\x00' in data[:8192]:
                continue
            try:
                text = data.decode('utf-8')
            except UnicodeDecodeError:
                continue
            for number, line in enumerate(text.split('\n'), 1):
                line = line.rstrip('\r')
                if not pattern.search(line):
                    continue
                entry = ('%s:%d: %s' % (rel, number, line[:1000])).encode('utf-8', 'replace').decode('utf-8')
                cost = len(entry.encode('utf-8')) + 1
                if used + cost > SEARCH_BYTES or len(lines) >= SEARCH_MATCHES:
                    truncated = True
                    break
                lines.append(entry)
                used += cost
            if truncated:
                break
    except SearchTimeout:
        truncated = True
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
    return {'matches': '\n'.join(lines), 'count': len(lines), 'incomplete': incomplete, 'truncated': truncated}


OPERATIONS = {'read': op_read, 'write': op_write, 'edit': op_edit, 'search': op_search}


def main():
    try:
        request = json.loads(sys.stdin.buffer.read().decode('utf-8'))
        if not isinstance(request, dict):
            refuse('bad_request', 'the request is not an object')
        name = request.get('op')
        operation = OPERATIONS.get(name) if isinstance(name, str) else None
        if operation is None:
            refuse('bad_request', 'unknown operation')
        root_value = request.get('root')
        if not isinstance(root_value, str) or not root_value.startswith('/'):
            refuse('bad_request', 'the root must be an absolute path')
        root = os.path.realpath(root_value)
        if not os.path.isdir(root):
            refuse('root_missing', 'the root is not a directory on this host')
        reply = operation(request, root)
        reply['ok'] = True
    except Refusal as refusal:
        reply = {'ok': False, 'code': refusal.code, 'message': refusal.message}
    except (OSError, ValueError) as error:
        reply = {'ok': False, 'code': 'io_error', 'message': str(error)}
    sys.stdout.write(json.dumps(reply) + '\n')
    sys.stdout.flush()


main()
`;

const PROGRAM_BASE64 = Buffer.from(PROGRAM, 'utf8').toString('base64');

/** The remote shell command: it runs the program from its base64 text and reads the request from stdin. */
export const REMOTE_COMMAND = `python3 -I -c "import base64;exec(base64.b64decode('${PROGRAM_BASE64}').decode('utf-8'))"`;
