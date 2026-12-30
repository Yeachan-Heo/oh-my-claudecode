#!/usr/bin/env python3
# PreToolUse hook for the five-hour limit guard (five-hour-guard.py). While the guard's pause file says "paused", every tool
# call of every session on the account that the pause document names (`account`) WAITS here (no signal is sent to the session; it stays alive and keeps its id
# and its connections). When the guard removes the pause file the hook returns at once and the tool call proceeds. The hook
# never denies a call and never prints anything, so the model gets no reason to retry and makes no extra API request while
# it waits.
#
# Fail-open on purpose: unreadable or invalid pause file, no heartbeat from the guard (`valid_until` in the pause file is
# rewritten by the guard every tick and has passed), a deadline passed by DEADLINE_GRACE_S, or a deadline further ahead than
# the guard ever writes it (`valid_until` more than MAX_VALID_AHEAD_S, `resume_at` more than MAX_RESUME_AHEAD_S from now) all
# mean "not paused". A dead guard, or a pause file written with absurd times, can therefore never wedge sessions. So do a document without `account`, a session whose account is not known (see session_accounts), and a session of another account: the hook holds a call only when it knows the session is on the account of the pause, and it asks again at every poll, so a change of account releases the wait.
#
#   five-hour-guard-hook.py --pause-file <file> [--log <file>] [--poll <seconds>]
# Both paths come from the hook command that five-hour-guard-settings.py writes into settings.json; the hook reads no
# configuration file (it runs on every tool call). Without --pause-file there is nothing to wait for: exit 0. --poll is the
# time between two readings of the pause file while a call waits (2 s unless given); it is kept between MIN_POLL_S and MAX_POLL_S,
# so that a hand-written value can neither spin a processor nor keep a call long after the pause has ended.
import hashlib, json, math, os, re, stat, sys, time
from urllib.parse import urlparse

DEADLINE_GRACE_S = 900       # never hold longer than this past the stored resume time
MAX_VALID_AHEAD_S = 3600     # the guard renews valid_until every tick and sets it at most 1800 s ahead
MAX_RESUME_AHEAD_S = 21600   # a window is 5 hours; the guard believes no reset time further than 5 h 15 min, plus a margin of at most 30 min
MAX_PAUSE_BYTES = 1048576   # the pause document is about 200 bytes plus the exclude list, which the guard keeps under 64 KiB: a larger file is no pause, and is not read in full
MIN_POLL_S = 0.1             # --poll 0 would spin a processor for the whole pause
MAX_POLL_S = 5               # a call is released at most one poll after the pause file is removed or its valid_until has lapsed: --poll 3600 must not keep it for an hour
TAIL_BYTES = 65536           # how much of a transcript tail the hook reads first to find the model of the last assistant entry
MAX_TAIL_BYTES = 4194304     # the most it reads of a transcript: the first piece grows while it starts inside a line that can be that entry
CAP_MARGIN_S = 30            # the hook stops waiting this long before the hold cap (the hook entry timeout), so Claude Code does not cancel it first


def arg(name, default=None):
    a = sys.argv
    return a[a.index(name) + 1] if name in a and a.index(name) + 1 < len(a) else default


PAUSE_FILE = arg('--pause-file')
LOG = arg('--log')
try:
    POLL_S = float(arg('--poll', '2'))
except ValueError:
    POLL_S = 2.0
if not math.isfinite(POLL_S):
    POLL_S = 2.0
POLL_S = min(max(POLL_S, MIN_POLL_S), MAX_POLL_S)


def pause_state():
    """Return the pause dict when a pause is in force, else None (fail-open). Version 2 is the five-hour document; version
    3 carries a pauses list (five_hour, weekly and model_weekly entries) and the hold cap of the hook entry. An entry of
    the pauses list without a readable kind and resume time, a hold cap that is not a positive finite number, or any
    outer field of the wrong shape means "not a pause of this guard"."""
    try:
        if not stat.S_ISREG(os.lstat(PAUSE_FILE).st_mode):
            return None   # a link is not the file the guard writes (it can lead to the pause of another guard); the guard never owns one
        # opened without following a link, and the opened descriptor is checked: a regular file swapped for a link after the look above
        # is refused by the open (a FIFO is not waited for either: O_NONBLOCK), so the content read is that of a regular file
        fd = os.open(PAUSE_FILE, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
        with os.fdopen(fd, 'rb') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return None
            raw = f.read(MAX_PAUSE_BYTES + 1)   # a regular file of any size (a mistaken path, a sparse file) is never read to its end
            if len(raw) > MAX_PAUSE_BYTES:
                return None
            p = json.loads(raw)
    except Exception:
        return None
    now = time.time()
    try:
        if type(p.get('v')) is not int or p['v'] not in (2, 3):
            return None   # not the document the guard publishes (version 2 or 3)
        if p.get('paused') is not True:
            return None   # "false", 1 or "true" are not a pause: only the JSON value true is
        valid_until = p['valid_until']
        if type(p.get('pid')) is not int or type(p.get('since')) not in (int, float) or not math.isfinite(p['since']):
            return None   # not the whole document the guard writes (the guard itself would not own such a file)
        if not (type(valid_until) in (int, float) and math.isfinite(valid_until)):
            return None
        for key in ('exclude', 'only'):
            if not isinstance(p.get(key, []), list) or not all(isinstance(x, str) for x in p.get(key, [])):
                return None   # a string would be read as a list of one-letter prefixes
        if now > valid_until:
            return None
        if valid_until > now + MAX_VALID_AHEAD_S:
            return None
        if p['v'] == 2:
            resume_at = p['resume_at']
            if not (type(resume_at) in (int, float) and math.isfinite(resume_at)):
                return None
            if now > resume_at + DEADLINE_GRACE_S:
                return None
            if resume_at > now + MAX_RESUME_AHEAD_S:
                return None
        else:
            pauses = p.get('pauses')
            if not isinstance(pauses, list) or not pauses:
                return None
            for entry in pauses:
                if not isinstance(entry, dict) or not isinstance(entry.get('kind'), str) or not entry['kind']:
                    return None
                resume = entry.get('resume_at')
                if not (type(resume) in (int, float) and math.isfinite(resume)):
                    return None
            cap = p.get('hold_cap')
            if cap is not None and not (type(cap) in (int, float) and math.isfinite(cap) and cap > 0):
                return None
            top_resume = p.get('resume_at')
            if top_resume is not None and not (type(top_resume) in (int, float) and math.isfinite(top_resume)):
                return None
    except Exception:
        return None
    return p


def log(msg):
    if not LOG:
        return
    try:
        # no link at the final component and nothing but a regular file: a link put in a shared directory must not redirect the write
        if not hasattr(os, 'O_NOFOLLOW'):   # Windows: there is no flag for it, so a link or a reparse point at the path is refused before the open
            try:
                st = os.lstat(LOG)
            except FileNotFoundError:
                st = None
            if st is not None and (stat.S_ISLNK(st.st_mode) or getattr(st, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
                return
        fd = os.open(LOG, os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0), 0o644)
        try:
            if stat.S_ISREG(os.fstat(fd).st_mode):
                os.write(fd, (time.strftime('%Y-%m-%d %H:%M:%S ') + msg + '\n').encode('utf-8', 'replace'))
        finally:
            os.close(fd)
    except Exception:
        pass


# The provider rule of src/config/models.ts (isBedrock, isVertexAI, getProviderDetectionModelEnvValues), kept here because this script
# imports nothing: the flags accept 1 and true; a model id of Bedrock or Vertex is a provider signal where the flag was not passed on
# to the process; the model is the direct CLAUDE_MODEL / ANTHROPIC_MODEL (the first that is not blank) and, only when neither is set,
# the tier models of OMC and Claude Code (medium, high, low; the first that is set of each). The settings tool removes the same
# variables from the environment of its probe (PROVIDER_ENV_KEYS in five_hour_guard_entry.py).
DIRECT_MODEL_KEYS = ('CLAUDE_MODEL', 'ANTHROPIC_MODEL')
TIER_MODEL_KEYS = (('OMC_MODEL_MEDIUM', 'CLAUDE_CODE_BEDROCK_SONNET_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL'),
                   ('OMC_MODEL_HIGH', 'CLAUDE_CODE_BEDROCK_OPUS_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL'),
                   ('OMC_MODEL_LOW', 'CLAUDE_CODE_BEDROCK_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'))
BEDROCK_MODEL_ID = re.compile(r'^((us|eu|ap|apac|global)\.anthropic\.|anthropic\.claude)', re.I)
BEDROCK_ARN = re.compile(r'^arn:aws(-[^:]+)?:bedrock:', re.I)
BEDROCK_PROFILE = re.compile(r':(inference-profile|application-inference-profile)/', re.I)


def provider_flag(value):
    return str(value or '').strip().lower() in ('1', 'true')


def provider_model_ids():
    """The model values the provider is read from (getProviderDetectionModelEnvValues): the direct model when one is set, else the tier models."""
    env = os.environ
    for key in DIRECT_MODEL_KEYS:
        if env.get(key, '').strip():
            return [env[key].strip()]
    found = []
    for keys in TIER_MODEL_KEYS:
        for key in keys:
            if env.get(key, '').strip():
                found.append(env[key].strip())
                break
    return found


def provider_model_id(model_id):
    """A Bedrock model id (prefixed, or an inference-profile ARN of a Claude model) or a Vertex id (vertex_ai/...)."""
    if BEDROCK_MODEL_ID.match(model_id):
        return True
    if BEDROCK_ARN.match(model_id) and BEDROCK_PROFILE.search(model_id) and 'claude' in model_id.lower():
        return True
    return model_id.lower().startswith('vertex_ai/')


def foreign_provider():
    """Sessions that do not draw on the Anthropic subscription window are never held: they authenticate with an API key or
    an auth token, route through Bedrock, Vertex or Foundry (flag set, or a model id of Bedrock or Vertex in the model variables),
    or use a base URL whose host is not anthropic.com (the host is compared, not the text: `proxy-anthropic.com` is foreign,
    `API.ANTHROPIC.COM` is not)."""
    env = os.environ
    if any(env.get(k, '').strip() for k in ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN')):
        return True
    if any(provider_flag(env.get(k)) for k in ('CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY')):
        return True
    if any(provider_model_id(m) for m in provider_model_ids()):
        return True
    base = env.get('ANTHROPIC_BASE_URL', '').strip()
    if not base:
        return False
    try:
        host = (urlparse(base if '://' in base else '//' + base).hostname or '').rstrip('.').lower()
    except ValueError:
        return True   # not a URL we can read: not Anthropic's, and the hook is fail-open
    return not (host == 'anthropic.com' or host.endswith('.anthropic.com'))


ACCOUNT_ENV = 'CLAUDE_CODE_ACCOUNT_UUID'   # the account UUID of the session, when Claude Code is given it
TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN'   # the OAuth token of the session: OMC keys its usage cache by the token itself, so the token names the account
UNKNOWN_ACCOUNT_ENV = ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR')   # with one of these and neither an account UUID nor a token, the account is not known
CLAUDE_JSON_MAX_BYTES = 33554432   # a .claude.json larger than this is not read in full: the account is unknown
CLAUDE_JSON_RETRY_S = 0.1   # a reading of .claude.json that fails is tried once more after this pause (a write may be in progress)


def js_json(value):
    """JSON.stringify of JavaScript for a list of strings and null: no blanks, and non-ASCII text is written as it is."""
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False)


def sha256_hex(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def wrap_identity(base_url, credential):
    """The identity OMC writes into the usage cache (hashCredentialIdentity of the Anthropic identity in src/hud/usage-api.ts): the SHA-256 of
    the JSON of the provider, the base URL (null when there is none) and the credential. The text is hashed as UTF-8."""
    return sha256_hex(js_json(['anthropic', base_url, credential]))


def credential_identity(uuid, base_url):
    """The identity of an OAuth account by its UUID (getOAuthAccountProfileIdentity in src/hud/usage-api.ts): the credential is the SHA-256 of
    the JSON of 'oauth-account-uuid' and the UUID in lower case."""
    return wrap_identity(base_url, sha256_hex(js_json(['oauth-account-uuid', uuid.lower()])))


def token_identity(token, base_url):
    """The identity of a session that runs on CLAUDE_CODE_OAUTH_TOKEN (getCredentials and getUsageCredentialIdentity in src/hud/usage-api.ts):
    the credential is the SHA-256 of the token itself. No account UUID is read for such a session."""
    return wrap_identity(base_url, sha256_hex(token))


def config_file():
    """The one .claude.json this hook reads, the one Claude Code reads for the session: <CLAUDE_CONFIG_DIR>/.claude.json when that is set,
    else ~/.claude.json. No other file is looked at."""
    directory = os.environ.get('CLAUDE_CONFIG_DIR', '').strip()
    return os.path.join(os.path.expanduser(directory or '~'), '.claude.json')


def read_config_account(path):
    """The account UUID in the oauthAccount of the file at `path`. '' when the file is absent or names no account (the account is unknown);
    None when the file cannot be read as it should be: not a regular file, larger than CLAUDE_JSON_MAX_BYTES, not JSON, not an object (also unknown).
    A link is followed. The open does not wait for a FIFO (O_NONBLOCK), and the file type is checked on the open descriptor."""
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NONBLOCK', 0))
    except FileNotFoundError:
        return ''
    except OSError:
        return None
    try:
        with os.fdopen(fd, 'rb') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return None
            raw = f.read(CLAUDE_JSON_MAX_BYTES + 1)
    except OSError:
        return None
    if len(raw) > CLAUDE_JSON_MAX_BYTES:
        return None
    try:
        doc = json.loads(raw)
    except Exception:
        return None
    if not isinstance(doc, dict):
        return None
    account = doc.get('oauthAccount')
    if not account:
        return ''
    if not isinstance(account, dict):
        return None
    for key in ('accountUuid', 'accountUUID', 'uuid'):
        value = account.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ''


CONFIG_READ = {'key': 'unread', 'uuid': None}   # the (mtime_ns, size) of the file at its last reading, and what that reading gave


def config_account_uuid():
    """The account UUID that read_config_account finds in config_file(), None when the account is unknown. The file is parsed again only when its
    mtime_ns or size changed since the last reading: a call that waits asks at every poll, with a stat. A reading that fails is tried once more
    after CLAUDE_JSON_RETRY_S before it counts as unknown."""
    path = config_file()
    try:
        st = os.stat(path)
        key = (st.st_mtime_ns, st.st_size)
    except FileNotFoundError:
        key = 'absent'
    except OSError:
        return None
    if key == CONFIG_READ['key']:
        return CONFIG_READ['uuid']
    uuid = read_config_account(path)
    if uuid is None:
        time.sleep(CLAUDE_JSON_RETRY_S)
        uuid = read_config_account(path)
    CONFIG_READ['key'], CONFIG_READ['uuid'] = key, uuid
    return uuid


def session_accounts():
    """The identities under which the usage cache would name this session's account: for each base URL the session may run with (null, and
    ANTHROPIC_BASE_URL as it is set). CLAUDE_CODE_OAUTH_TOKEN, when it is set, is the account alone, as in OMC's getCredentials (the token is
    taken before any account UUID): CLAUDE_CODE_ACCOUNT_UUID is not read then. Without a token, CLAUDE_CODE_ACCOUNT_UUID names the account when
    it is set. Without either of them, the account is the one in config_file(), unless the session has an API key, an auth token or a token file
    of its own: then it is not known. Empty when the account is not known (no guess is made)."""
    env = os.environ
    bases = [None] + ([env['ANTHROPIC_BASE_URL']] if 'ANTHROPIC_BASE_URL' in env else [])
    token = env.get(TOKEN_ENV, '').strip()
    if token:
        return {token_identity(token, base) for base in bases}
    uuid = env.get(ACCOUNT_ENV, '').strip()
    if not uuid:
        if any(env.get(k, '').strip() for k in UNKNOWN_ACCOUNT_ENV):
            return set()
        uuid = config_account_uuid() or ''
    return {credential_identity(uuid, base) for base in bases} if uuid else set()


def account_holds(p):
    """True when the pause document names the account of this session. A document without `account` (the usage cache had no identity when
    the pause began) names no account and holds nobody; neither does a session whose account is not known. The identity itself is never printed."""
    account = p.get('account')
    return isinstance(account, str) and bool(account) and account in session_accounts()


def spared(p, sid):
    """True when this pause document does not hold the session: an excluded prefix, or `only` naming other sessions."""
    if any(sid.startswith(x) for x in p.get('exclude', []) if x):
        return True
    only = [x for x in p.get('only', []) if x]
    return bool(only) and not any(sid.startswith(x) for x in only)   # a test pause aimed at chosen sessions holds nobody else


NO_ENTRY = object()   # what the search of the transcript tail returns when no whole line of it is an assistant entry


def last_assistant_model(text):
    """The model of the last assistant entry among the whole lines of `text`; NO_ENTRY when no line is an assistant entry.
    The last assistant entry decides: one without a model, or with `<synthetic>` (not a model that a bucket holds, and
    what the API leaves after a denial), gives None, whatever came before it."""
    for line in reversed(text.splitlines()):
        if '"assistant"' not in line:
            continue
        try:
            entry = json.loads(line)
        except Exception:
            m = re.search(r'"model"\s*:\s*"([^"]*)"', line)
            if m:
                model = m.group(1)
                return None if (not model or model == '<synthetic>') else model   # a torn last line still names the model
            continue
        if isinstance(entry, dict) and entry.get('type') == 'assistant':
            message = entry.get('message')
            model = message.get('model') if isinstance(message, dict) else None
            return model if isinstance(model, str) and model and model != '<synthetic>' else None
    return NO_ENTRY


def session_model(transcript_path):
    """The model of the last assistant entry of the session transcript (read from the tail of the file only). None when
    it cannot be determined: no transcript, a link or a non-regular file, an unreadable tail, no assistant entry, one
    without a model, or `<synthetic>`, which is not a model that a bucket holds.

    The tail is read in growing pieces: TAIL_BYTES first, then four times as much at a time up to MAX_TAIL_BYTES. A piece
    that starts inside a line has its first line cut, and the model field of an entry is at its start: while no whole line
    of the piece is an assistant entry, the cut line can be the last assistant entry (a long one: a big tool call), so
    more is read. An assistant entry longer than MAX_TAIL_BYTES is not found."""
    if not isinstance(transcript_path, str) or not transcript_path:
        return None
    try:
        if not stat.S_ISREG(os.lstat(transcript_path).st_mode):
            return None   # a link or anything but a regular file is not a transcript the hook reads
        fd = os.open(transcript_path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
        with os.fdopen(fd, 'rb') as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return None
            size = os.fstat(fd).st_size
            piece = TAIL_BYTES
            while True:
                start = max(0, size - piece)
                f.seek(start)
                text = f.read(size - start).decode('utf-8', 'replace')
                if start:   # the first line of a piece that starts inside a line is cut, and is not looked at
                    text = text[text.find('\n') + 1:] if '\n' in text else ''
                model = last_assistant_model(text)
                if model is not NO_ENTRY or not start or piece >= MAX_TAIL_BYTES:
                    return None if model is NO_ENTRY else model
                piece = min(piece * 4, MAX_TAIL_BYTES)
    except Exception:
        return None


def holds(p, sid, model):
    """True when this pause document holds the session: it names the session's account (account_holds), and then any version 2 document
    (the five-hour pause holds every session of that account), or, in version 3, a five_hour or weekly entry (which hold every session), or a
    model_weekly entry of a bucket the session's current model belongs to: the bucket id or family contained in the model id. A model that is
    not determined (no transcript, none readable, `<synthetic>`) is held by nothing: the hook errs open."""
    if spared(p, sid):
        return False
    if not account_holds(p):
        return False
    if p.get('v') != 3:
        return True
    pauses = p.get('pauses') or []
    if any(e.get('kind') in ('five_hour', 'weekly') for e in pauses):
        return True
    for e in pauses:
        if e.get('kind') != 'model_weekly':
            continue
        m = (model or '').lower()
        # the bucket id and the bucket family as text, contained in the model id: an empty one is contained in every model and holds nobody
        if m and any(x and x in m for x in (str(e.get('id') or '').lower(), str(e.get('family') or '').lower())):
            return True
    return False


def main():
    if not PAUSE_FILE:
        return 0
    p = pause_state()
    if p is None:
        return 0
    try:
        raw = sys.stdin.read()
        ev = json.loads(raw) if raw.strip() else {}
    except Exception:
        ev = {}
    if not isinstance(ev, dict):
        ev = {}   # a list or a text on stdin is no event: the call is judged like any other
    sid = str(ev.get('session_id') or '')
    # the model is needed only where nothing but model buckets is in force: it is read again at every poll, so a session
    # that switches models mid-hold is judged by its current one
    model = session_model(ev.get('transcript_path')) if p.get('v') == 3 and not any(
        e.get('kind') in ('five_hour', 'weekly') for e in (p.get('pauses') or [])) else None
    if not holds(p, sid, model):
        return 0
    if foreign_provider():
        return 0
    t0 = time.time()
    who = f"{sid[:8]} {ev.get('tool_name', '?')}" + (f" agent={ev.get('agent_id')}" if ev.get('agent_id') else '')
    version = p.get('v')
    cap = p.get('hold_cap') if version == 3 else None
    limit = t0 + cap - CAP_MARGIN_S if isinstance(cap, (int, float)) and math.isfinite(cap) and cap > 0 else None
    log(f'hold-start {who}')
    while True:
        current = pause_state()
        if current is None:   # a replacement (a restart with another exclude) is judged like the first document
            break
        m = session_model(ev.get('transcript_path')) if current.get('v') == 3 and not any(
            e.get('kind') in ('five_hour', 'weekly') for e in (current.get('pauses') or [])) else None
        if not holds(current, sid, m):
            break
        if limit is not None and time.time() >= limit:
            log(f'hold-capped {who} waited={int(time.time() - t0)}s (the pause outlasts the timeout of the hook entry: '
                f'this call goes on and the next one waits again)')
            return 0
        time.sleep(POLL_S)
    log(f'hold-end {who} waited={int(time.time() - t0)}s')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit(0)
