// Behaviour tests of the memory guard (tools/memory-guard/memory-guard.py). Everything runs on fake process tables and
// fake meminfo inside temporary directories; the only real processes signaled are children the tests started themselves
// (sleep, short python); no real /proc of another session is touched.
// MEMORY_GUARD_TOOLS_DIR=<dir> runs the tests against another copy of the script (mutation checks).
import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TOOLS = process.env.MEMORY_GUARD_TOOLS_DIR || join(REPO, 'tools', 'memory-guard');
const GUARD = join(TOOLS, 'memory-guard.py');
const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'memory-guard-golden');

// The guard supports Linux with pidfd and cgroup v2 only: the probe exits 4 on another platform, a Python without os.pidfd_open or a cgroup v1 host.
const probe = spawnSync('python3', ['-c', 'import os, sys; print(sys.executable); v2 = any(l.startswith("0::") for l in open("/proc/self/cgroup")) if os.path.exists("/proc/self/cgroup") else False; sys.exit(0 if sys.platform.startswith("linux") and hasattr(os, "pidfd_open") and v2 else 4)'], { encoding: 'utf8' });
const HAS_PYTHON3 = probe.status === 0 || probe.status === 4;
const HAS_PLATFORM = process.platform === 'linux' && probe.status === 0;
if (!HAS_PLATFORM) console.warn(`memory guard tests are skipped: ${HAS_PYTHON3 ? 'the guard needs Linux with pidfd and cgroup v2' : 'python3 is not available'}`);
const PYBIN = HAS_PYTHON3 ? probe.stdout.trim() : 'python3';
// every suite below the python3 one runs the guard: without python3, or off Linux with pidfd, they are skipped, not failed
const pyDescribe = describe.skipIf(!HAS_PLATFORM);

const TMP = mkdtempSync(join(tmpdir(), 'memory-guard-'));
const ENV: NodeJS.ProcessEnv = { ...process.env };
// the tests are run with the session variables of the host detached (OMC_*, TYPESAFE_*, ANTHROPIC_*, CLAUDE*); this is
// a second line of defence so none of them changes a guard decision or leaks into a config document
for (const key of Object.keys(ENV)) {
  if (/^(OMC_|TYPESAFE_|ANTHROPIC_|CLAUDE)/.test(key)) delete ENV[key];
}

afterAll(() => rmSync(TMP, { recursive: true, force: true }));

// ---------- python harness: the module plus a fake System the snippets share

const LOADER = [
  "import importlib.machinery, importlib.util, json, os, sys",
  "loader = importlib.machinery.SourceFileLoader('memory_guard', sys.argv[1])",
  "spec = importlib.util.spec_from_loader('memory_guard', loader)",
  "mg = importlib.util.module_from_spec(spec)",
  "loader.exec_module(mg)",
  "ARGS = sys.argv[2:]",
].join('\n');

const PRELUDE = [
  'SESSION = "/claude.slice/run-p100-i200.scope"',
  'HC = "/user.slice/user-0.slice/user@0.service/app.slice/hc-hold.service"',
  'TESTSCOPE = "/system.slice/run-p300-i400.scope"',
  'OLD = 10000',
  'YOUNG = 99500',
  'KIB = 1024',
  'GIB = 1024 * 1024',
  'counter = [1000]',
  '',
  'def proc(name="python", mem_gib=1.0, adj=100, cgroup=SESSION, exe="/usr/bin/python3.13", pid=None, ppid=500, start=OLD, script=""):',
  '    if pid is None:',
  '        counter[0] += 1',
  '        pid = counter[0]',
  '    return mg.Proc(pid, ppid, name, exe, adj, int(mem_gib * GIB), cgroup, start, script)',
  '',
  'def live(pid, **change):',
  '    # the process as the scan reads it, so the check before a signal finds its role unchanged',
  '    return [q for q in mg.collect_procs({}, 0.0, cli(), fresh=True)[0] if q.pid == pid][0]._replace(**change)',
  '',
  'def cli(*options):',
  '    a = mg.parse_args(list(options))',
  '    c, w = mg.build_config(a)',
  '    return c',
  '',
  'def meminfo(pct, swap_free=5.0, total_mib=30000):',
  '    avail = int(total_mib * pct / 100) * KIB',
  '    return avail, total_mib * KIB - avail, 4 * GIB, int(4 * GIB * swap_free / 100)',
  '',
  'class Fake(mg.System):',
  '    def __init__(self, procs, mem, uptime=1000.0, t=100.0):',
  '        mg.System.__init__(self)',
  '        self.procs, self.mem, self.up, self.t = list(procs), mem, uptime, t',
  '        self.ticks = 100',
  '        self.killed, self.lines, self.errors, self.slept, self.collect_calls = [], [], [], [], 0',
  '        self.result = None',
  '        self.locked = False',
  '        self.described = {}',
  '    def now(self): return self.t',
  '    def sleep(self, s): self.slept.append(s); self.t += s',
  '    def read_memory(self): return self.mem',
  '    def uptime(self): return self.up + (self.t - 100.0)',
  '    def collect(self, cfg, fresh=False): self.collect_calls += 1; return list(self.procs), 0',
  '    def rollup(self, pid): return None',
  '    def kill(self, victims, wait_s, guards=(), ready=None):',
  '        self.killed.append([p.pid for p in victims])',
  '        self.guards = [p.pid for p in guards]',
  '        if ready is not None and not ready():',
  '            return mg.KillResult(0, False, 0.0, (), 0, False, 0.0, True)',
  '        return self.result or mg.KillResult(len(victims), True, 12.0, tuple(victims))',
  '    def describe(self, pid): return self.described.get(pid, ("/home/ops/project-alpha", "test_x.py"))',
  '    def write(self, text): self.lines.append(text)',
  '    def write_error(self, text): self.errors.append(text)',
  '    def lock_memory(self): self.locked = True',
].join('\n');

// a snippet run: load the module, run the python body, parse the single JSON document it prints
function runJson<T>(code: string, args: string[] = []): T {
  const r = spawnSync(PYBIN, ['-I', '-c', LOADER + '\n' + PRELUDE + '\n' + code, GUARD, ...args], {
    encoding: 'utf8', env: ENV, timeout: 120000,
  });
  if (r.status !== 0) throw new Error(`snippet exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout) as T;
}

// The guard counts a process that started in the cgroup of the victims under a victim, a guard or pid 1 while a kill ran as one
// started by them, and the kill is then not confirmed. On a machine that runs other test files at the same time, their orphans
// (re-parented to pid 1 in the same cgroup) start inside that window, so a kill of real children would be unconfirmed at random.
// A snippet run with this view is a session of its own and reads /proc through the processes of that session only: every child of
// the snippet stays in it, a zombie and a child re-parented to pid 1 included, and no process of another test is listed.
const OWN_VIEW = [
  'os.setsid()',
  'SESSION_ID = os.getsid(0)',
  'real_listdir = os.listdir',
  'def own_view(path="."):',
  '    names = real_listdir(path)',
  '    if path != "/proc":',
  '        return names',
  '    mine = []',
  '    for name in names:',
  '        if not name.isdigit():',
  '            mine.append(name)',
  '            continue',
  '        try:',
  '            with open(f"/proc/{name}/stat", "rb") as f:',
  '                text = f.read().decode("utf-8", "replace")',
  '            if int(text[text.rindex(")") + 2:].split()[3]) == SESSION_ID:',
  '                mine.append(name)',
  '        except (OSError, ValueError, IndexError):',
  '            pass  # gone meanwhile or not readable: no process of this run',
  '    return mine',
  'os.listdir = own_view',
].join('\n');

function runIsolated<T>(code: string, args: string[] = []): T {
  return runJson<T>(OWN_VIEW + '\n' + code, args);
}

const readGolden = (name: string): string => readFileSync(join(GOLDEN, name), 'utf8');

describe('python3', () => {
  it.skipIf(!process.env.CI || process.platform !== 'linux')('is available with pidfd and cgroup v2 when the tests run in Linux CI, so that none of them is skipped', () => {
    expect(probe.status).toBe(0);
  });
});

pyDescribe('membership', () => {
  it('a python work process in /claude.slice with adj 0 is a member (the ssh session case)', () => {
    expect(runJson<boolean>(`print(json.dumps(bool(mg.is_member(proc(adj=0), cli()))))`)).toBe(true);
  });

  it('the session main and a version-number executable are not members', () => {
    expect(runJson<boolean>(`print(json.dumps(bool(mg.is_member(proc("claude", 1.0, adj=0), cli()))))`)).toBe(false);
    expect(runJson<boolean>(`print(json.dumps(bool(mg.is_member(proc("x", 1.0, adj=0, exe="/home/ops/.local/share/claude/versions/2.1.332"), cli()))))`)).toBe(false);
  });

  it('user.slice and a run scope need oom_score_adj at least session_adj_min and a session main ancestor', () => {
    expect(runJson<string>(`
cfg = cli()
main = proc("claude", 0.5, pid=900, ppid=1, cgroup=HC)
table = {900: main}
out = {}
for cg in (HC, TESTSCOPE):
    out[cg] = [bool(mg.is_member(proc(adj=a, cgroup=cg, pid=901, ppid=900), cfg, procs=table)) for a in (100, 300, 0, 99)]
print(json.dumps(out))`)).toEqual({
      '/user.slice/user-0.slice/user@0.service/app.slice/hc-hold.service': [true, true, false, false],
      '/system.slice/run-p300-i400.scope': [true, true, false, false],
    });
  });

  it('adj 100 in user.slice or a run scope without a session main ancestor is never a member', () => {
    expect(runJson<string>(`
cfg = cli()
out = [bool(mg.is_member(proc(adj=100, cgroup=cg, pid=902), cfg, procs={})) for cg in (HC, TESTSCOPE)]
print(json.dumps(out))`)).toEqual([false, false]);
  });

  it('only a session main ancestor counts; tmux, ssh and systemd ancestors do not, and a read gap decides no', () => {
    expect(runJson<string>(`
cfg = cli()
tmux = proc("tmux: server", 0.1, pid=803, ppid=1, cgroup=HC)
sshd = proc("sshd", 0.1, pid=804, ppid=803, cgroup=HC)
systemd = proc("systemd", 0.1, pid=805, ppid=804, cgroup=HC)
under = proc("python", 1.0, pid=806, ppid=805, adj=100, cgroup=HC)
main_ver = proc("2.7.1", 0.5, pid=807, ppid=805, cgroup=HC)
under_main = proc("python", 1.0, pid=808, ppid=807, adj=100, cgroup=HC)
table = {803: tmux, 804: sshd, 805: systemd, 806: under, 807: main_ver, 808: under_main}
out = [
    bool(mg.is_member(under, cfg, procs=table)),
    bool(mg.is_member(under_main, cfg, procs=table)),
]
print(json.dumps(out))`)).toEqual([false, true]);
  });

  it('services, containers, a session scope of ssh and adj-0 user scopes are never members', () => {
    expect(runJson<string>(`
cfg = cli()
cases = [
    (500, "/system.slice/worker-a.service"), (300, "/system.slice/web-b.service"), (100, "/system.slice/bot-c.service"),
    (0, "/system.slice/docker-c371961029c2.scope"), (100, "/system.slice/docker-c371961029c2.scope"),
    (0, "/user.slice/user-0.slice/session-1.scope"), (100, "/system.slice/run-lock.mount"), (100, "/"), (100, ""),
]
print(json.dumps([bool(mg.is_member(proc("python", 17.0, adj=a, cgroup=cg), cfg)) for a, cg in cases]))`)).toEqual(Array(9).fill(false));
  });

  it('protected names inside a session cgroup are never members', () => {
    expect(runJson<string>(`
cfg = cli()
names = ["claude", "codex", "opencode", "gemini", "2.1.332", "rclone", "dockerd", "docker", "containerd-shim", "tmux: server", "ssh", "sshd-session", "ssh-agent", "systemd", "dbus-daemon", "earlyoom", "memory-guard", "(sd-pam)"]
out = [bool(mg.is_member(proc(n, 20.0, cgroup=HC), cfg)) or bool(mg.is_member(proc(n, 20.0, adj=0, cgroup=SESSION), cfg)) for n in names]
print(json.dumps(out))`)).toEqual(Array(18).fill(false));
  });

  it('the claude executable is protected under another name and with a deleted file', () => {
    expect(runJson<string>(`
cfg = cli()
exes = ["/home/ops/.local/share/claude/versions/2.1.332", "/home/ops/.local/bin/claude", "/home/ops/.local/bin/claude (deleted)"]
print(json.dumps([bool(mg.is_member(proc("other-name", 20.0, exe=e, cgroup=HC), cfg)) for e in exes]))`)).toEqual(Array(3).fill(false));
  });

  it('session_main_ancestor_required false brings the wider adj-only membership back', () => {
    expect(runJson<string>(`
import tempfile
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"session_main_ancestor_required": false}')
    name = f.name
cfg = cli('--config', name)
table = {}
out = [
    bool(mg.is_member(proc("python", 17.0, adj=100, cgroup=HC, pid=910), cfg, procs=table)),
    bool(mg.is_member(proc("python", 17.0, adj=100, cgroup=TESTSCOPE, pid=911), cfg, procs=table)),
    bool(mg.is_member(proc("python", 17.0, adj=0, cgroup=HC, pid=912), cfg, procs=table)),
    bool(mg.is_member(proc("claude", 0.5, adj=0, cgroup=HC, pid=913), cfg, procs=table)),
]
import os as _os
_os.unlink(name)
print(json.dumps(out))`)).toEqual([true, true, false, false]);
  });

  it('pid 1, pid 2, a kernel thread child and the own pid are never members', () => {
    expect(runJson<string>(`
cfg = cli()
own = proc("python3", 5.0, pid=4242)
out = [bool(mg.is_member(proc("python", pid=1), cfg)), bool(mg.is_member(proc("python", pid=2), cfg)),
       bool(mg.is_member(proc("kworker", ppid=2), cfg)), bool(mg.is_member(own, cfg, own_pid=4242)),
       bool(mg.is_member(own, cfg))]
print(json.dumps(out))`)).toEqual([false, false, false, false, true]);
  });
});

pyDescribe('trees', () => {
  it('a single process is a tree of one, keyed by pid and start time', () => {
    expect(runJson<string>(`
p = proc("python", 17.0)
(d,) = mg.build_trees([p], cli())
print(json.dumps([d.root is p, list(d.members) == [p], d.mem_kib == p.mem_kib, list(d.key) == [p.pid, p.start]]))`)).toEqual([true, true, true, true]);
  });

  it('the tree memory is the sum of three processes under one protected parent', () => {
    expect(runJson<string>(`
cfg = cli()
parent = proc("rclone", 0.1, pid=10, ppid=1, cgroup=HC)
root = proc("python", 0.1, pid=11, ppid=10)
children = [proc("python", 0.9, pid=12 + i, ppid=11) for i in range(3)]
(d,) = mg.build_trees([parent, root, *children], cfg)
print(json.dumps([d.root.pid == 11, sorted(p.pid for p in d.members) == [11, 12, 13, 14], d.mem_kib == root.mem_kib + sum(x.mem_kib for x in children), d.mem_kib >= 2 * GIB]))`)).toEqual([true, true, true, true]);
  });
  it('a candidate tree is measured by the proportional anonymous memory of its members, a small tree is not read again', () => {
    expect(runJson<unknown>(`
class R(Fake):
    def __init__(self, procs, mem):
        Fake.__init__(self, procs, mem)
        self.reads = []
    def rollup(self, pid):
        self.reads.append(pid)
        return {81: 512 * KIB, 84: None}.get(pid)  # 84: the rollup cannot be read
cfg = cli()
parent = proc("python", 2.5, start=YOUNG, pid=81, ppid=1)
forked = proc("python", 1.0, start=YOUNG, pid=82, ppid=81)
small = mg.build_trees([proc("python", 1.0, start=YOUNG, pid=83, ppid=1), forked], cfg)
big = mg.build_trees([parent], cfg)[0]
unreadable = mg.build_trees([proc("python", 3.0, start=YOUNG, pid=84, ppid=1)], cfg)[0]
env = R([], meminfo(50.0))
out = mg.proportional([big] + small + [unreadable], env, cfg)
print(json.dumps([out[0].mem_kib, out[0].members[0].mem_kib, out[1] == small[0], out[2] == small[1], out[3] == unreadable, env.reads]))`)).toEqual([512 * 1024, 512 * 1024, true, true, true, [81, 84]]);
  });
  it('the proportional pass rebinds the tree root to its replaced record, so a small interactive root shell is still spared', () => {
    expect(runJson<unknown>(`
class R(Fake):
    def rollup(self, pid): return {90: 8 * KIB, 91: 3 * GIB}.get(pid)  # the shell holds almost no anonymous memory of its own
cfg = cli()
shell = proc("bash", 0.008, pid=90, ppid=1, exe="/usr/bin/bash")
worker = proc("python", 3.0, start=YOUNG, pid=91, ppid=90)
tree = mg.build_trees([shell, worker], cfg)[0]
env = R([], meminfo(50.0))
rebuilt = mg.proportional([tree], env, cfg)[0]
kept = mg.kill_list(rebuilt, cfg)
out = [rebuilt.root is rebuilt.members[0], [p.pid for p in kept] == [91], rebuilt.mem_kib == 3 * GIB + 8 * KIB]
print(json.dumps(out))`)).toEqual([true, true, true]);
  });

  it('the proportional memory decides the order of the victims', () => {
    expect(runJson<unknown>(`
parent = proc("python", 2.0, start=YOUNG, pid=95, ppid=1)
child = proc("python", 1.9, start=YOUNG, pid=96, ppid=95)
class R(Fake):
    def rollup(self, pid): return {95: 100 * KIB, 96: 2560 * KIB}.get(pid)
env = R([parent, child], meminfo(10.0))
mg.step(cli(), env, mg.State(), 999999)
print(json.dumps(env.killed))`)).toEqual([[96, 95]]);
  });

  it('children of a protected parent form separate trees', () => {
    expect(runJson<string>(`
cfg = cli()
claude_main = proc("claude", 0.5, pid=10, ppid=1, cgroup=HC)
a = proc("python", 1.5, pid=11, ppid=10)
b = proc("python", 1.5, pid=12, ppid=10)
trees = mg.build_trees([claude_main, a, b], cfg)
print(json.dumps([sorted(t.root.pid for t in trees) == [11, 12], all(t.mem_kib == int(1.5 * GIB) for t in trees)]))`)).toEqual([true, true]);
  });

  it('a descendant of a protected process inside a tree is its own root', () => {
    expect(runJson<string>(`
cfg = cli()
root = proc("python", 1.0, pid=11, ppid=1)
protected = proc("tmux: server", 0.1, pid=12, ppid=11)
below = proc("python", 3.0, pid=13, ppid=12)
trees = {t.root.pid: t for t in mg.build_trees([root, protected, below], cfg)}
print(json.dumps([sorted(trees) == [11, 13], [p.pid for p in trees[11].members] == [11]]))`)).toEqual([true, true]);
  });

  it('each process appears at most once and protected or off-session processes are absent', () => {
    expect(runJson<string>(`
cfg = cli()
procs = [proc("claude", pid=10, ppid=1), proc("python", pid=11, ppid=10), proc("node", pid=12, ppid=11), proc("bash", pid=13, ppid=12),
         proc("python", pid=14, ppid=13), proc("python", pid=15, ppid=1, adj=0, cgroup="/system.slice/x.service"), proc("rclone", pid=16, ppid=11)]
pids = [p.pid for t in mg.build_trees(procs, cfg) for p in t.members]
print(json.dumps(sorted(pids)))`)).toEqual([11, 12, 13, 14]);
  });

  it('an orphan is a root', () => {
    expect(runJson<string>(`
(d,) = mg.build_trees([proc("python", 3.0, pid=11, ppid=1)], cli())
print(json.dumps(d.root.pid))`)).toBe(11);
  });

  it('the kill list is from the largest and spares a small shell', () => {
    expect(runJson<string>(`
cfg = cli()
shell = proc("bash", 0.02, pid=11, ppid=1)
big = proc("python", 2.0, pid=12, ppid=11)
small = proc("python", 0.5, pid=13, ppid=11)
(d,) = mg.build_trees([shell, big, small], cfg)
print(json.dumps([p.pid for p in mg.kill_list(d, cfg)]))`)).toEqual([12, 13]);
  });

  it('a big shell is signaled and a protected process never appears in the list', () => {
    expect(runJson<string>(`
cfg = cli()
shell = proc("bash", 0.3, pid=11, ppid=1)
(d,) = mg.build_trees([shell, proc("rclone", 5.0, pid=12, ppid=11)], cfg)
print(json.dumps([p.pid for p in mg.kill_list(d, cfg)]))`)).toEqual([11]);
  });
});

pyDescribe('decisions', () => {
  // a tree of one process of mem_gib GiB, a young or old root, with samples in the history
  const treeOf = (start: string): string => `
d = mg.build_trees([proc("python", 2.5, start=${start})], cli())[0]
h = mg.History()`;

  it('a growth of 1 GiB in the window kills at the growth threshold', () => {
    expect(runJson<string>(`${treeOf('OLD')}
h.data[d.key] = [(90.0, 1 * GIB), (95.0, 2 * GIB), (100.0, d.mem_kib)]
r = mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cli())
print(json.dumps([r.tree is d, r.reason, r.growth_kib == d.mem_kib - 1 * GIB]))`)).toEqual([true, 'growth', true]);
  });

  it('a growth below 1 GiB does not kill', () => {
    expect(runJson<string>(`${treeOf('OLD')}
h.data[d.key] = [(90.0, int(1.6 * GIB)), (100.0, d.mem_kib)]
print(json.dumps(mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cli()) is None))`)).toBe(true);
  });

  it('the largest candidate without growth survives at the growth threshold', () => {
    expect(runJson<string>(`${treeOf('OLD')}
h.data[d.key] = [(90.0, d.mem_kib), (95.0, d.mem_kib), (100.0, d.mem_kib)]
print(json.dumps(mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cli()) is None))`)).toBe(true);
  });

  it('a measure equal to the threshold is not below it', () => {
    expect(runJson<string>(`${treeOf('YOUNG')}
cfg = cli()
print(json.dumps([mg.pick_decision([d], 20.0, 5.0, h, 100.0, 1000.0, 100, cfg) is None,
                  (mg.pick_decision([d], 19.99, 5.0, h, 100.0, 1000.0, 100, cfg) or mg.Decision(None, "", 0)).reason]))`)).toEqual([true, 'growth']);
  });

  it('a young root counts its whole memory as growth', () => {
    expect(runJson<string>(`${treeOf('YOUNG')}
r = mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cli())
print(json.dumps([r.reason, r.growth_kib == d.mem_kib]))`)).toEqual(['growth', true]);
  });

  it('the root age boundary is the growth window itself', () => {
    expect(runJson<string>(`
young = mg.build_trees([proc("python", 2.5, start=99000 + 1)], cli())[0]
old = mg.build_trees([proc("python", 2.5, start=99000)], cli())[0]
cfg = cli()
print(json.dumps([mg.pick_decision([young], 15.0, 5.0, mg.History(), 100.0, 1000.0, 100, cfg).reason,
                  mg.pick_decision([old], 15.0, 5.0, mg.History(), 100.0, 1000.0, 100, cfg) is None]))`)).toEqual(['growth', true]);
  });

  it('a short history and an old root: only the hard threshold protects the candidate', () => {
    expect(runJson<string>(`${treeOf('OLD')}
h.data[d.key] = [(99.0, 1 * GIB), (100.0, d.mem_kib)]
cfg = cli()
print(json.dumps([mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cfg) is None,
                  (mg.pick_decision([d], 11.0, 5.0, h, 100.0, 1000.0, 100, cfg) or mg.Decision(None, "", 0)).reason]))`)).toEqual([true, 'hard']);
  });

  it('exactly 2 s of history judges growth, 1 s does not', () => {
    expect(runJson<string>(`${treeOf('OLD')}
h.data[d.key] = [(98.0, 1 * GIB), (100.0, d.mem_kib)]
print(json.dumps((mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cli()) or mg.Decision(None, "", 0)).reason))`)).toBe('growth');
  });

  it('the hard threshold kills the largest candidate without growth', () => {
    expect(runJson<string>(`
small = mg.build_trees([proc("python", 2.2, pid=21)], cli())[0]
big = mg.build_trees([proc("python", 6.0, pid=22)], cli())[0]
cfg = cli()
r = mg.pick_decision([small, big], 11.0, 5.0, mg.History(), 100.0, 1000.0, 100, cfg)
print(json.dumps([r.tree is big, r.reason]))`)).toEqual([true, 'hard']);
  });

  it('the hard threshold acts only with free swap below swap_free_max_percent', () => {
    expect(runJson<string>(`${treeOf('OLD')}
cfg = cli()
print(json.dumps([mg.pick_decision([d], 11.0, 60.0, h, 100.0, 1000.0, 100, cfg) is None,
                  mg.pick_decision([d], 11.0, 50.0, h, 100.0, 1000.0, 100, cfg) is None,
                  (mg.pick_decision([d], 11.0, 49.9, h, 100.0, 1000.0, 100, cfg) or mg.Decision(None, "", 0)).reason,
                  mg.pick_decision([d], 12.0, 0.0, h, 100.0, 1000.0, 100, cfg) is None]))`)).toEqual([true, true, 'hard', true]);
  });

  it('between the hard and the growth threshold a candidate without growth dies not', () => {
    expect(runJson<string>(`${treeOf('OLD')}
h.data[d.key] = [(90.0, d.mem_kib), (100.0, d.mem_kib)]
print(json.dumps(mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cli()) is None))`)).toBe(true);
  });

  it('of several growers the largest growth dies', () => {
    expect(runJson<string>(`
a = mg.build_trees([proc("python", 5.0, pid=31)], cli())[0]
b = mg.build_trees([proc("python", 3.0, pid=32)], cli())[0]
h = mg.History()
h.data[a.key] = [(90.0, 4 * GIB), (100.0, a.mem_kib)]
h.data[b.key] = [(90.0, 1 * GIB), (100.0, b.mem_kib)]
cfg = cli()
r = mg.pick_decision([a, b], 15.0, 5.0, h, 100.0, 1000.0, 100, cfg)
print(json.dumps(r.tree is b))`)).toBe(true);
  });

  it('a tree below min_candidate_mib is never a candidate', () => {
    expect(runJson<string>(`
small = mg.build_trees([proc("python", 1.99, start=YOUNG)], cli())[0]
ok = mg.build_trees([proc("python", 2.0, start=YOUNG)], cli())[0]
cfg = cli()
print(json.dumps([mg.pick_decision([small], 5.0, 5.0, mg.History(), 100.0, 1000.0, 100, cfg) is None,
                  mg.pick_decision([ok], 5.0, 5.0, mg.History(), 100.0, 1000.0, 100, cfg) is not None]))`)).toEqual([true, true]);
  });

  it('options change the thresholds', () => {
    expect(runJson<string>(`${treeOf('YOUNG')}
cfg = cli('--growth-threshold-percent', '10', '--min-candidate-mib', '9000')
print(json.dumps([mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cfg) is None,
                  mg.pick_decision([d], 9.0, 5.0, h, 100.0, 1000.0, 100, cfg) is None]))`)).toEqual([true, true]);
  });

  it('exactly 1 GiB of growth is enough, one KiB less is not', () => {
    expect(runJson<string>(`${treeOf('OLD')}
h.data[d.key] = [(90.0, d.mem_kib - GIB), (100.0, d.mem_kib)]
cfg = cli()
print(json.dumps([(mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cfg) or mg.Decision(None, "", 0)).reason]))`)).toEqual(['growth']);
  });

  it('growth is counted from the smallest sample of the window, not from the oldest one', () => {
    expect(runJson<string>(`${treeOf('OLD')}
h.data[d.key] = [(90.0, 3 * GIB), (95.0, 1 * GIB), (100.0, d.mem_kib)]
r = mg.pick_decision([d], 15.0, 5.0, h, 100.0, 1000.0, 100, cli())
print(json.dumps(r.growth_kib == d.mem_kib - 1 * GIB))`)).toBe(true);
  });

  it('the history records, judges growth and cleans up', () => {
    expect(runJson<string>(`
d = mg.build_trees([proc("python", 2.0)], cli())[0]
h = mg.History()
h.record([d], 0.0, 10.0, 128 * KIB)
print(json.dumps([h.growth_kib(d.key, 0.0, d.mem_kib, 2.0) is None,
                  (h.record([d._replace(mem_kib=d.mem_kib + GIB)], 3.0, 10.0, 128 * KIB) or h.growth_kib(d.key, 3.0, d.mem_kib + GIB, 2.0)) == GIB]))`)).toEqual([true, true]);
  });

  it('the history ignores small trees and drops keys of trees that are gone', () => {
    expect(runJson<string>(`
d = mg.build_trees([proc("python", 0.05)], cli())[0]
h = mg.History()
h.record([d], 0.0, 10.0, 128 * KIB)
h.record([], 13.0, 10.0, 128 * KIB)
print(json.dumps([h.data == {}, h.growth_kib(d.key, 5.0, d.mem_kib, 2.0) is None]))`)).toEqual([true, true]);
  });
});
pyDescribe('step: zones', () => {
  it('above the sampling zone the guard does not scan', () => {
    expect(runJson<string>(`
env = Fake([proc("python", 17.0, start=YOUNG)], meminfo(50.0))
st = mg.State()
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, env.collect_calls, env.killed, env.lines]))`)).toEqual(['outside_zone', 0, [], []]);
  });

  it('leaving the zone clears the history', () => {
    expect(runJson<string>(`
env = Fake([proc("python", 1.0)], meminfo(30.0))
st = mg.State()
mg.step(cli(), env, st, 999999)
had = bool(st.history.data)
env.mem = meminfo(50.0)
mg.step(cli(), env, st, 999999)
print(json.dumps([had, st.history.data == {}]))`)).toEqual([true, true]);
  });
});
pyDescribe('step: sampling', () => {
  it('in the zone above the thresholds only samples are taken', () => {
    expect(runJson<string>(`
env = Fake([proc("python", 17.0, start=YOUNG)], meminfo(30.0))
st = mg.State()
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, env.collect_calls, env.killed, bool(st.history.data)]))`)).toEqual(['zone', 1, [], true]);
  });

  it('a measure equal to the zone is outside the zone', () => {
    expect(runJson<string>(`
env = Fake([], meminfo(35.0))
st = mg.State()
r1 = mg.step(cli(), env, st, 999999)
c1 = env.collect_calls
env.mem = meminfo(34.9)
r2 = mg.step(cli(), env, st, 999999)
print(json.dumps([r1, c1, r2, env.collect_calls]))`)).toEqual(['outside_zone', 0, 'zone', 1]);
  });
});
pyDescribe('step: killing', () => {
  it('the kill line confirms without a command line', () => {
    expect(runJson<string>(`
env = Fake([proc("python", 17.0, start=YOUNG, pid=71, ppid=1)], meminfo(10.0))
env.described = {71: ("/home/ops/project-alpha", "test_x.py")}
st = mg.State()
r = mg.step(cli(), env, st, 999999)
line = env.lines[0]
frags = ["KILLED-CONFIRMED", "pid=71", "ppid=1", 'name="python"', 'cwd="/home/ops/project-alpha"', 'cgroup="/claude.slice', "mem_mib=17408", "growth_mib=17408", "threshold=hard", "processes=1", "avail_mib=3000", 'script="test_x.py"', "after_ms=12"]
print(json.dumps([r, env.killed, [f in line for f in frags], "--token" in line and "command" in line]))`)).toEqual(['killed', [[71]], Array(13).fill(true), false]);
  });

  it('memory read again right before the signal: a host that recovered during the scan sends no signal, one still low does', () => {
    expect(runJson<string>(`
class R(Fake):
    def __init__(self, procs, readings):
        Fake.__init__(self, procs, readings[0])
        self.readings = list(readings)
    def read_memory(self): return self.readings.pop(0) if len(self.readings) > 1 else self.readings[0]
recovered = R([proc("python", 17.0, start=YOUNG, pid=71, ppid=1)], [meminfo(10.0), meminfo(10.0), meminfo(40.0)])
r1 = mg.step(cli(), recovered, mg.State(), 999999)
low = R([proc("python", 17.0, start=YOUNG, pid=72, ppid=1)], [meminfo(10.0), meminfo(10.0), meminfo(10.5)])
r2 = mg.step(cli(), low, mg.State(), 999999)
print(json.dumps([r1, recovered.killed, recovered.lines[-1].startswith("RECHECK-NO-KILL"), r2, low.killed]))`)).toEqual(['recovered', [], true, 'killed', [[72]]]);
  });

  it('the memory is read again after the first scan, so a drop during a stalled scan is acted on in the same step', () => {
    expect(runJson<unknown>(`
class R2(Fake):
    def __init__(self, procs, mems):
        Fake.__init__(self, procs, mems[0])
        self.mems = list(mems)
    def read_memory(self): return self.mems.pop(0) if len(self.mems) > 1 else self.mems[0]
env = R2([proc("python", 17.0, start=YOUNG, pid=86, ppid=1)], [meminfo(30.0), meminfo(10.0), meminfo(10.0)])
print(json.dumps([mg.step(cli(), env, mg.State(), 999999), env.killed]))`)).toEqual(['killed', [[86]]]);
  });
  it('a fork that shares its parent copy-on-write pages is counted once: three plain GiB, one real', () => {
    expect(runJson<unknown>(`
parent = proc("python", 1.0, start=YOUNG, pid=90, ppid=1)
kids = [proc("python", 1.0, start=YOUNG, pid=91 + i, ppid=90) for i in range(2)]
class R(Fake):
    def rollup(self, pid): return {90: GIB, 91: 8 * KIB, 92: 8 * KIB}.get(pid)  # the children touched nothing
env = R([parent, *kids], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, env.killed]))`)).toEqual(['no_candidate', []]);
  });

  it('the processes are collected again before the signal: a tree that shrank below the candidate limit meanwhile gets no signal', () => {
    expect(runJson<string>(`
class S(Fake):
    def collect(self, cfg, fresh=False):
        self.collect_calls += 1
        return [proc("python", 17.0 if self.collect_calls == 1 else 1.0, start=YOUNG, pid=73, ppid=1)], 0
env = S([], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, env.killed, env.collect_calls]))`)).toEqual(['recovered', [], 2]);
  });

  it('the kill line carries the second reading, and the throttles count from the signal, not from the start of a stalled step', () => {
    expect(runJson<string>(`
class D(Fake):
    def __init__(self, procs, readings):
        Fake.__init__(self, procs, readings[0])
        self.readings = list(readings)
    def read_memory(self): return self.readings.pop(0) if len(self.readings) > 1 else self.readings[0]
    def describe(self, pid):
        if not hasattr(self, "stalled"):
            self.stalled = True
            self.t += 30.0  # a stalled description before the second scan (the look after the pinning describes again)
        return ("/home/ops/project-alpha", "test_x.py")
env = D([proc("python", 17.0, start=YOUNG, pid=74, ppid=1)], [meminfo(10.0), meminfo(11.0)])
st = mg.State()
r = mg.step(cli(), env, st, 999999)
line = env.lines[-1]
print(json.dumps([r, "avail_percent=11.0" in line, "avail_mib=3300" in line, st.last_kill == env.t, st.kills == [env.t]]))`)).toEqual(['killed', true, true, true, true]);
  });

  it('the memory used for the signal is read after the second scan of the processes', () => {
    expect(runJson<string>(`
class O(Fake):
    def __init__(self, procs, mem):
        Fake.__init__(self, procs, mem)
        self.order = []
    def collect(self, cfg, fresh=False): self.order.append("collect"); return list(self.procs), 0
    def read_memory(self): self.order.append("memory"); return self.mem
env = O([proc("python", 17.0, start=YOUNG, pid=75, ppid=1)], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
# the last look is the one after the victims were pinned: the processes again, then the memory
print(json.dumps([r, env.order[-4:]]))`)).toEqual(['killed', ['collect', 'memory', 'collect', 'memory']]);
  });

  it('an expired backoff of an unconfirmed victim is dropped from the table', () => {
    expect(runJson<string>(`
env = Fake([proc("python", 1.0, start=OLD, pid=76, ppid=1)], meminfo(50.0))
st = mg.State()
st.skipped_until[(900, 1)] = env.t - 1.0
st.skipped_until[(901, 1)] = env.t + 60.0
mg.step(cli(), env, st, 999999)
print(json.dumps(sorted(k[0] for k in st.skipped_until)))`)).toEqual([901]);
  });

  it('a stop that arrives during the scans of a step sends no signal', () => {
    expect(runJson<unknown>(`
st = mg.State()
class S(Fake):
    def collect(self, cfg, fresh=False):
        if fresh: st.stopping = True
        return list(self.procs), 0
env = S([proc("python", 17.0, start=YOUNG, pid=78, ppid=1)], meminfo(10.0))
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, env.killed, any(l.startswith("STOP-NO-KILL") for l in env.lines)]))`)).toEqual(['stopped', [], true]);
  });

  it('the throttles count from the signal, not from the end of the wait for its confirmation', () => {
    expect(runJson<unknown>(`
class W(Fake):
    def kill(self, victims, wait_s, guards=(), ready=None):
        self.t += wait_s
        return mg.KillResult(len(victims), False, wait_s * 1000, tuple(victims))
env = W([proc("python", 17.0, start=YOUNG, pid=79, ppid=1)], meminfo(10.0))
st = mg.State()
before = env.t
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, st.last_kill - before, st.skipped_until[(79, YOUNG)] - before]))`)).toEqual(['killed', 0, 20]);
  });

  it('a dry run makes the same fresh second look as the live mode before it reports', () => {
    expect(runJson<unknown>(`
class F(Fake):
    def __init__(self, procs, mem):
        Fake.__init__(self, procs, mem)
        self.fresh = []
    def collect(self, cfg, fresh=False): self.fresh.append(fresh); return list(self.procs), 0
env = F([proc("python", 17.0, start=YOUNG, pid=80, ppid=1)], meminfo(10.0))
r = mg.step(cli('--dry-run'), env, mg.State(), 999999)
print(json.dumps([r, env.fresh, env.killed]))`)).toEqual(['dry_run', [false, true], []]);
  });

  it('the quiet table drops keys past their quiet time', () => {
    expect(runJson<unknown>(`
st = mg.State()
for k in range(50): st.may_write(("tree", k), 100.0, 30.0)
st.may_write(("tree", 999), 131.0, 30.0)
print(json.dumps(sorted(k[1] for k in st.quiet)))`)).toEqual([999]);
  });

  it('the description is taken before the second scan, and names no process when the largest member changed between the scans', () => {
    expect(runJson<unknown>(`
class D(Fake):
    def collect(self, cfg, fresh=False):
        child = 83 if fresh else 82
        return [proc("python", 1.0, start=YOUNG, pid=81, ppid=1), proc("python", 16.0, start=YOUNG, pid=child, ppid=81)], 0
    def describe(self, pid):
        self.order.append("describe")
        return Fake.describe(self, pid)
env = D([], meminfo(10.0))
env.order = []
_collect = env.collect
def collect(cfg, fresh=False):
    env.order.append("collect")
    return _collect(cfg, fresh)
env.collect = collect
env.described = {82: ("/home/ops/a", "gone_x82.py"), 83: ("/home/ops/a", "now_x83.py")}
r = mg.step(cli(), env, mg.State(), 999999)
line = [l for l in env.lines if l.startswith("KILLED")][0]
print(json.dumps([r, env.order, "now_x83.py" in line, "gone_x82.py" in line]))`)).toEqual(['killed', ['collect', 'describe', 'collect', 'collect', 'describe'], true, false]);
  });

  it('a small process is counted by its resident pages less the shared ones, without the status body', () => {
    expect(runJson<unknown>(`
from unittest import mock
bodies = {"oom_score_adj": "100\\n", "cgroup": "0::/claude.slice/x.scope\\n", "cmdline": "", "statm": "5000 1000 900 0 0 0 0\\n"}
with mock.patch.object(os, "listdir", return_value=["4242"]), \\
     mock.patch.object(mg, "_stat_fields", return_value=("python", "S", 1, 5, 1000 * os.sysconf("SC_PAGE_SIZE") + (1 << 20), 1000)), \\
     mock.patch.object(mg, "_read", side_effect=lambda path: bodies[path.rsplit("/", 1)[1]]), \\
     mock.patch.object(os, "readlink", return_value="/usr/bin/python3.13"):
    (p, _inc) = mg.collect_procs({}, 0.0, cli())
    p = p[0]
print(json.dumps(p.mem_kib == 100 * (os.sysconf("SC_PAGE_SIZE") // 1024)))`)).toEqual(true);
  });

  it('a cgroup path that holds :: is read whole, from the unified record', () => {
    expect(runJson<unknown>(`
from unittest import mock
bodies = {"oom_score_adj": "100\\n", "cgroup": "0::/claude.slice/foo::bar.scope\\n", "cmdline": "", "statm": "0 100 0 0 0 0 0\\n"}
with mock.patch.object(os, "listdir", return_value=["4243"]), \\
     mock.patch.object(mg, "_stat_fields", return_value=("python", "S", 1, 5, 1 << 20, 100)), \\
     mock.patch.object(mg, "_read", side_effect=lambda path: bodies[path.rsplit("/", 1)[1]]), \\
     mock.patch.object(os, "readlink", return_value="/usr/bin/python3.13"):
    (p, _inc) = mg.collect_procs({}, 0.0, cli())
    p = p[0]
print(json.dumps([p.cgroup, mg.cgroup_path("0::/claude.slice/c::d.scope\\n1:name=systemd:/user.slice/a::b\\n"), mg.cgroup_path("2:cpu:/x\\n")]))`)).toEqual(['/claude.slice/foo::bar.scope', '/claude.slice/c::d.scope', '/x']);
  });

  it('a small process whose non-resident part could hold swap is read from its status body', () => {
    expect(runJson<unknown>(`
from unittest import mock
bodies = {"oom_score_adj": "100\\n", "cgroup": "0::/claude.slice/x.scope\\n", "cmdline": "", "statm": "0 100 0 0 0 0 0\\n",
          "status": "RssAnon:\\t400 kB\\nVmSwap:\\t225280 kB\\n"}
with mock.patch.object(os, "listdir", return_value=["4242"]), \\
     mock.patch.object(mg, "_stat_fields", return_value=("python", "S", 1, 5, 230 << 20, 100)), \\
     mock.patch.object(mg, "_read", side_effect=lambda path: bodies[path.rsplit("/", 1)[1]]), \\
     mock.patch.object(os, "readlink", return_value="/usr/bin/python3.13"):
    (p, _inc) = mg.collect_procs({}, 0.0, cli())
    p = p[0]
print(json.dumps(p.mem_kib))`)).toEqual(225680);
  });
  it('the proportional memory of a rollup body is Pss_Anon + SwapPss, none without the kernel fields', () => {
    expect(runJson<unknown>(`
body = "RssAnon:\\t100 kB\\nPss:\\t900 kB\\nPss_Anon:\\t856 kB\\nPss_File:\\t44 kB\\nSwapPss:\\t12 kB\\n"
print(json.dumps([mg.pss_anon_from_rollup(body), mg.pss_anon_from_rollup("RssAnon:\\t100 kB\\nSwap:\\t5 kB\\n"),
                  mg.pss_anon_from_rollup("Pss_Anon:\\tmany kB\\n"), mg.pss_anon_from_rollup("")]))`)).toEqual([868, null, null, null]);
  });

  it('a read error that is no disappearance marks the scan incomplete, an ENOENT does not', () => {
    expect(runJson<unknown>(`
import errno
from unittest import mock
cfg = cli()
def scan(error):
    with mock.patch.object(os, "listdir", return_value=["4242"]), \\
         mock.patch.object(mg, "_stat_fields", side_effect=error), \\
         mock.patch.object(os, "readlink", return_value="/usr/bin/python3.13"):
        return mg.collect_procs({}, 0.0, cfg, fresh=True)
gone = scan(FileNotFoundError(2, "gone"))
hidden = scan(PermissionError(errno.EACCES, "hidden"))
print(json.dumps([gone[1], hidden[1], len(gone[0]), len(hidden[0])]))`)).toEqual([0, 1, 0, 0]);
  });

  it('a process that moved into a session cgroup within the TTL is found by a fresh scan before no candidate is accepted', () => {
    expect(runJson<unknown>(`
class M(Fake):
    def collect(self, cfg, fresh=False):
        return ([proc("python", 17.0, start=YOUNG, pid=87, ppid=1, cgroup=SESSION if fresh else "/system.slice/x.service")], 0)
env = M([], meminfo(10.0))
print(json.dumps([mg.step(cli(), env, mg.State(), 999999), env.killed]))`)).toEqual(['killed', [[87]]]);
  });

  it('memory that falls below the hard threshold during the no-candidate rescan is acted on in the same step', () => {
    expect(runJson<unknown>(`
class S(Fake):
    def collect(self, cfg, fresh=False):
        if fresh:
            self.t += 5.0
            self.mem = meminfo(10.0)
        return [proc("python", 3.0, pid=88, ppid=1)], 0
env = S([], meminfo(19.0))
st = mg.State()
print(json.dumps([mg.step(cli(), env, st, 999999), env.killed]))`)).toEqual(['killed', [[88]]]);
  });

  it('a candidate that left the session by the second look starts no KILL-LIMIT hold', () => {
    expect(runJson<unknown>(`
class L(Fake):
    def collect(self, cfg, fresh=False):
        gone = fresh and not self.real
        if fresh and self.real:
            self.t += 1.0  # the second look ends after the oldest kill left the window
        return [proc("python", 3.0, pid=89, ppid=1, cgroup="/system.slice/x.service" if gone else SESSION)], 0
env = L([], meminfo(10.0))
env.real = False
st = mg.State()
st.kills = [env.t - 59.5, env.t - 30.0, env.t - 20.0]
r1 = mg.step(cli(), env, st, 999999)
env.real = True
r2 = mg.step(cli(), env, st, 999999)
print(json.dumps([r1, r2, sum("KILL-LIMIT" in l for l in env.lines), env.killed]))`)).toEqual(['recovered', 'killed', 0, [[89]]]);
  });

  it('a reread after the scan that leaves the sampling zone clears the growth history', () => {
    expect(runJson<unknown>(`
class Z(Fake):
    def collect(self, cfg, fresh=False):
        if self.leave:
            self.mem = meminfo(50.0)
        return list(self.procs), 0
env = Z([proc("python", 3.0, start=YOUNG, pid=91, ppid=1)], meminfo(30.0))
env.leave = False
st = mg.State()
r1 = mg.step(cli(), env, st, 999999)
had = bool(st.history.data)
env.leave = True
env.mem = meminfo(30.0)
env.t += 1.0
r2 = mg.step(cli(), env, st, 999999)
print(json.dumps([r1, had, r2, bool(st.history.data)]))`)).toEqual(['zone', true, 'outside_zone', false]);
  });

  it('a mixed tree signals its small shells too, a wrapper one included (it would go on with its script), and spares only a root shell', () => {
    expect(runJson<unknown>(`
root = proc("runner", 0.01, start=YOUNG, pid=100, ppid=1)
wrap = proc("bash", 0.01, start=YOUNG, pid=101, ppid=100)
work = proc("python", 0.5, start=YOUNG, pid=102, ppid=101)
leaves = [proc("bash", 0.24, start=YOUNG, pid=110 + k, ppid=100) for k in range(9)]
tree = mg.build_trees([root, wrap, work] + leaves, cli(), 999999)[0]
shell_root = mg.build_trees([root._replace(name="bash"), wrap, work], cli(), 999999)[0]
renamed_root = mg.build_trees([root._replace(name="worker", exe="/usr/bin/bash"), wrap, work], cli(), 999999)[0]
wrapper_root = mg.build_trees([root._replace(name="bash", runs_script=True), wrap, work], cli(), 999999)[0]
print(json.dumps([sorted(p.pid for p in mg.kill_list(tree, cli())), sorted(p.pid for p in mg.kill_list(shell_root, cli())),
                  sorted(p.pid for p in mg.kill_list(wrapper_root, cli())), sorted(p.pid for p in mg.kill_list(renamed_root, cli()))]))`)).toEqual([[100, 101, 102, 110, 111, 112, 113, 114, 115, 116, 117, 118], [101, 102], [100, 101, 102], [101, 102]]);
  });

  it('a lone plus ends the options as a lone dash does, and +s turns standard input mode off in dash and zsh but not in bash', () => {
    expect(runJson<unknown>(`
r = mg.shell_runs_script
print(json.dumps([r(["zsh", "+"], True), r(["zsh", "+"], False), r(["zsh", "+", "job.zsh"], True),
                  r(["dash", "+s", "job.sh"], True), r(["zsh", "+s", "job.sh"], True), r(["bash", "+s", "foo"], True),
                  r(["dash", "-s", "+s", "job.sh"], True), r(["bash", "+"], True)]))`)).toEqual(
      [false, true, true, true, true, false, true, false]);
  });

  it('a shell that runs -c, a script or its standard input is told from an interactive one, by its command line and fd 0', () => {
    expect(runJson<unknown>(`
import pty, subprocess, time
cases = [["bash"], ["-bash"], ["bash", "-i"], ["bash", "--login"], ["bash", "-o", "vi"], ["bash", "--"],
         ["bash", "--rcfile", "/tmp/custom", "-i"], ["bash", "--init-file", "/tmp/custom"], ["bash", "-s"],
         ["bash", "-iO", "extglob"], ["bash", "-Oi", "extglob"], ["bash", "-io", "vi"], ["bash", "-oO", "vi", "extglob"], ["bash", "-"],
         ["fish", "-C", "set x 1"], ["/usr/bin/fish", "--init-command", "set x 1", "-i"], ["fish", "-iC", "set x 1"], ["fish", "-p", "/tmp/profile"],
         ["bash", "-c", "job"], ["sh", "-ec", "job"], ["bash", "-lc", "job"], ["bash", "job.sh"], ["bash", "-o", "vi", "job.sh"], ["bash", "--", "job.sh"],
         ["bash", "--rcfile", "/tmp/custom", "job.sh"], ["bash", "-iO", "extglob", "job.sh"], ["bash", "-", "job.sh"],
         ["bash", "-C", "job.sh"], ["fish", "-C", "set x 1", "job.fish"], ["fish", "-c", "job"], ["fish", "--command=job; exec job"],
         ["fish", "--command", "job"], ["bash", "--command=job"], ["fish", "-C'init'", "job.fish"], ["fish", "-p/tmp/profile", "job.fish"],
         ["fish", "-ip/tmp/profile", "job.fish"], ["fish", "-pi", "job.fish"], ["fish", "-cjob; exec job"], ["fish", "-icjob"], ["fish", "-pc"],
         ["bash", "-s", "foo"], ["sh", "-s", "foo", "bar"], ["bash", "-is", "foo"], ["bash", "-s", "--", "foo"], ["bash", "-sc", "job"], ["bash", "-s", "-c", "job"], ["bash", "+s", "foo"], ["fish", "-D", "4"], ["fish", "--debug-stack-frames", "4"]]
on_tty = [mg.shell_runs_script(a, True) for a in cases]
# with no operand, a shell whose fd 0 is no terminal reads its commands from it (a pipe, a file, bash -s < job.sh)
stdin = [mg.shell_runs_script(["bash"], False), mg.shell_runs_script(["bash", "-s"], False),
         mg.shell_runs_script(["bash", "-i"], False), mg.shell_runs_script(["bash", "--"], False), mg.shell_runs_script(["bash", "-"], False), mg.shell_runs_script(["bash"], True),
         mg.shell_runs_script(["bash", "-s", "foo"], False), mg.shell_runs_script(["bash", "+s", "foo"], False)]
def seen(argv, **kw):
    d = subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True, **kw)
    try:
        deadline = time.monotonic() + 10
        while not mg._read(f"/proc/{d.pid}/cmdline").startswith("bash") and time.monotonic() < deadline:
            time.sleep(0.01)
        return live(d.pid).runs_script
    finally:
        os.killpg(d.pid, 9)  # the shell and its sleep, a group of their own
        d.wait()
fed = seen(["bash"], stdin=subprocess.PIPE)  # printf 'job; exec job' | bash
null = seen(["bash"], stdin=subprocess.DEVNULL)  # a character device that is no terminal
# a terminal that is no pty (a console), where the host lets one be opened; elsewhere the pty above stands for it
console = True
for path in ("/dev/console", "/dev/tty0", "/dev/tty1"):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
    except OSError:
        continue
    try:
        if os.isatty(fd):
            console = not seen(["bash"], stdin=fd)
            break
    finally:
        os.close(fd)
main, term = pty.openpty()
try:
    typed = seen(["bash"], stdin=term)  # a shell a person types into
    # argv[0] can be any word (exec -a fish bash -C job.sh): the options are read by the program that runs, bash, whose -C takes no value
    import tempfile
    with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False) as f:
        f.write("sleep 60\\n")
    d = subprocess.Popen(["fish", "-C", f.name], executable="/bin/bash", stdin=term, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        deadline = time.monotonic() + 10
        while mg._read(f"/proc/{d.pid}/comm").strip() != "bash" and time.monotonic() < deadline:
            time.sleep(0.01)
        renamed = [live(d.pid).runs_script, mg.shell_runs_script(["fish", "-C", "job.sh"], True, "fish")]
    finally:
        os.killpg(d.pid, 9)
        d.wait()
        os.unlink(f.name)
    # the comm can be any word too: bash -C job.sh that wrote fish to its comm is still bash, by its executable
    # and a comm of no shell at all (worker) still leaves a script runner one
    for comm in ("fish", "worker"):
        with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False) as f:
            f.write(f"printf {comm} >| /proc/self/comm\\nsleep 60\\n")
        d = subprocess.Popen(["bash", "-C", f.name], stdin=term, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            deadline = time.monotonic() + 10
            while mg._read(f"/proc/{d.pid}/comm").strip() != comm and time.monotonic() < deadline:
                time.sleep(0.01)
            renamed.append(live(d.pid).runs_script)
        finally:
            os.killpg(d.pid, 9)
            d.wait()
            os.unlink(f.name)
finally:
    os.close(main); os.close(term)
print(json.dumps([on_tty, stdin, seen(["bash", "-c", "sleep 60; exec sleep 61"]), fed, typed, null, console, renamed, mg.shell_runs_script(["fish", "-C", "job.sh"], True, "bash")]))`)).toEqual([
      [false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false,
       true, true, true, true, true, true, true, true, true, true, true, true, true, true, false, true, true, true, true, true, true, false,
       false, false, false, false, true, true, false, false, false],
      [true, true, true, true, true, false, true, true], true, true, false, true, true, [true, false, true, true], true]);
  });

  it('a single-dash -rcfile or -init-file takes the next word as its value, as the double-dash form does', () => {
    expect(runJson<unknown>(`
print(json.dumps([
    mg.shell_runs_script(["bash", "-rcfile", "/tmp/custom", "-i"], True),
    mg.shell_runs_script(["bash", "-init-file", "/tmp/custom"], True),
    mg.shell_runs_script(["bash", "-rcfile", "rc.sh"], True),
    mg.shell_runs_script(["bash", "-rcfile", "rc.sh"], False),
    mg.shell_runs_script(["bash", "-rcfile", "/tmp/custom", "job.sh"], True),
    mg.shell_runs_script(["bash", "-init-file", "/tmp/custom", "job.sh"], True),
]))`)).toEqual([false, false, false, true, true, true]);
  });

  it('a sampling zone below a threshold is refused', () => {
    expect(runJson<unknown>(`
out = []
for opts in (('--growth-threshold-percent', '40'), ('--hard-threshold-percent', '40')):
    try:
        cli(*opts)
        out.append("loaded")
    except mg.ConfigError as e:
        out.append("zone_percent" in str(e))
cli('--zone-percent', '45', '--growth-threshold-percent', '40')
print(json.dumps(out))`)).toEqual([true, true]);
  });

  it('a stop signal ends the pause of the loop at once', () => {
    expect(runJson<unknown>(`
import threading, time as _time, signal as _signal
class Z(Fake):
    sleep = mg.System.sleep
    wake = mg.System.wake
env = Z([], meminfo(50.0))
threading.Timer(0.3, lambda: os.kill(os.getpid(), _signal.SIGTERM)).start()
t0 = _time.monotonic()
cfg = cli()
cfg.interval_s = 30.0
code = mg.loop(cfg, env, mg.State(), 999999)
print(json.dumps([code, _time.monotonic() - t0 < 5]))`)).toEqual([0, true]);
  });

  it('a tree of small shells only keeps its descendants as victims and spares the root', () => {
    expect(runJson<unknown>(`
root = proc("bash", 0.2, start=YOUNG, pid=90, ppid=1)
kids = [proc("bash", 0.24, start=YOUNG, pid=91 + k, ppid=90) for k in range(9)]
tree = mg.build_trees([root] + kids, cli(), 999999)[0]
print(json.dumps(sorted(p.pid for p in mg.kill_list(tree, cli()))))`)).toEqual([91, 92, 93, 94, 95, 96, 97, 98, 99]);
  });

  it('a growth whose low sample left the window while the description stalled sends no signal', () => {
    expect(runJson<unknown>(`
state = {"m": 0.8}
class S(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", state["m"], start=OLD, pid=84, ppid=1)], 0
    def describe(self, pid):
        self.t += 30.0
        return Fake.describe(self, pid)
env = S([], meminfo(15.0))
st = mg.State()
out = []
for m in (0.8, 1.2, 1.6, 2.0, 2.4, 2.8):
    state["m"] = m
    out.append(mg.step(cli(), env, st, 999999))
    env.t += 0.5
print(json.dumps([out[:4], out[4], env.killed]))`)).toEqual([['no_candidate', 'no_candidate', 'no_candidate', 'no_candidate'], 'recovered', []]);
  });

  it('the kill interval counts to the end of a scan that stalled', () => {
    expect(runJson<unknown>(`
class L(Fake):
    def collect(self, cfg, fresh=False):
        if not fresh: self.t += 10.0
        return list(self.procs), 0
env = L([proc("python", 17.0, start=YOUNG, pid=85, ppid=1)], meminfo(10.0))
st = mg.State()
st.last_kill = env.t - 3.0
print(json.dumps([mg.step(cli(), env, st, 999999), env.killed]))`)).toEqual(['killed', [[85]]]);
  });

  it('a growth across steps kills once it passes 2 GiB', () => {
    expect(runJson<string>(`
state = {"m": 0.8}
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", state["m"], start=OLD, pid=81, ppid=1)], 0
env = Fake([], meminfo(15.0))
env.__class__ = G
st = mg.State()
out = []
for m in (0.8, 1.2, 1.6, 2.0, 2.4, 2.8):
    state["m"] = m
    out.append(mg.step(cli(), env, st, 999999))
    env.t += 0.5
print(json.dumps([out[:4], out[4], env.killed, env.lines[-1].find("threshold=growth") >= 0]))`)).toEqual([['no_candidate', 'no_candidate', 'no_candidate', 'no_candidate'], 'killed', [[81]], true]);
  });

  it('the largest candidate without growth survives at 20 but dies at 11', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", 8.0, start=OLD, pid=81, ppid=1)], 0
env = Fake([], meminfo(15.0))
env.__class__ = G
st = mg.State()
for _ in range(8):
    mg.step(cli(), env, st, 999999)
    env.t += 0.5
survived = env.killed == []
env.mem = meminfo(11.0)
r = mg.step(cli(), env, st, 999999)
print(json.dumps([survived, r, env.killed]))`)).toEqual([true, 'killed', [[81]]]);
  });

  it('a desktop user service without a session main ancestor is never a candidate, also below the hard threshold', () => {
    expect(runJson<string>(`
env = Fake([proc("xdg-document-portal", 17.0, adj=100, cgroup="/user.slice/user-1000.slice/user@1000.service/app.slice/xdg-desktop-portal.service", start=YOUNG, pid=191, ppid=999)], meminfo(10.0))
st = mg.State()
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, env.killed, st.history.data == {}]))`)).toEqual(['no_candidate', [], true]);
  });

  it('a work process under a session main in /user.slice is still a member and dies at the hard threshold', () => {
    expect(runJson<string>(`
main = proc("claude", 0.5, pid=920, ppid=1, cgroup=HC, adj=0)
work = proc("python", 17.0, pid=921, ppid=920, adj=100, cgroup=HC, start=YOUNG)
env = Fake([main, work], meminfo(10.0))
st = mg.State()
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, env.killed]))`)).toEqual(['killed', [[921]]]);
  });
});
pyDescribe('step: limits and rates', () => {
  it('at least 5 s between kills', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", 3.0, start=YOUNG, pid=91, ppid=1), proc("python", 2.5, start=YOUNG, pid=92, ppid=1)], 0
env = Fake([], meminfo(10.0))
env.__class__ = G
st = mg.State()
r1 = mg.step(cli(), env, st, 999999)
env.t += 4.9
r2 = mg.step(cli(), env, st, 999999)
env.t += 0.2
r3 = mg.step(cli(), env, st, 999999)
print(json.dumps([r1, r2, r3, len(env.killed)]))`)).toEqual(['killed', 'interval', 'killed', 2]);
  });

  it('three kills per 60 s end in a KILL-LIMIT line and a hold', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", 3.0, start=YOUNG, pid=100 + i, ppid=1) for i in range(6)], 0
env = Fake([], meminfo(10.0))
env.__class__ = G
st = mg.State()
out = []
for _ in range(5):
    out.append(mg.step(cli(), env, st, 999999))
    env.t += 6.0
n = sum("KILL-LIMIT" in l for l in env.lines)
after_loop = len(env.killed)
env.t += 70.0
r = mg.step(cli(), env, st, 999999)
print(json.dumps([out, after_loop, n, r, len(env.killed)]))`)).toEqual([['killed', 'killed', 'killed', 'limit', 'hold'], 3, 1, 'killed', 4]);
  });

  it('an unconfirmed victim is not signaled again for 20 s and does not block others', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", 3.0, start=YOUNG, pid=111, ppid=1), proc("python", 2.5, start=YOUNG, pid=112, ppid=1)], 0
    def kill(self, victims, wait_s, guards=(), ready=None):
        self.killed.append([p.pid for p in victims])
        return mg.KillResult(len(victims), False, 5000.0, tuple(victims))
env = Fake([], meminfo(10.0))
env.__class__ = G
st = mg.State()
mg.step(cli(), env, st, 999999)
first_line = env.lines[0]
env.t += 6.0
mg.step(cli(), env, st, 999999)
second = [z[0] for z in env.killed]
env.t += 6.0
env.mem = meminfo(10.0)
mg.step(cli('--max-kills', '9'), env, st, 999999)
after = len(env.killed)
env.t += 31.0
mg.step(cli('--max-kills', '9'), env, st, 999999)
print(json.dumps([first_line.find("KILLED-NOT-CONFIRMED") >= 0, second, after, len(env.killed)]))`)).toEqual([true, [111, 112], 2, 3]);
  });
});
pyDescribe('step: no kill and dry run', () => {
  it('a vanished victim prints NO-KILL-PROCESS-GONE and counts toward no budget', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", 3.0, start=YOUNG, pid=121, ppid=1)], 0
env = Fake([], meminfo(10.0))
env.__class__ = G
env.result = mg.KillResult(0, False, 1.0)
st = mg.State()
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, env.lines[0].find("NO-KILL-PROCESS-GONE") >= 0, st.kills == [], st.last_kill == float("-inf")]))`)).toEqual(['no_kill', true, true, true]);
  });

  it('dry run prints one would-kill line per tree per 30 s and never signals', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", 3.0, start=YOUNG, pid=131, ppid=1)], 0
env = Fake([], meminfo(10.0))
env.__class__ = G
st = mg.State()
out = []
for _ in range(5):
    out.append(mg.step(cli('--dry-run'), env, st, 999999))
    env.t += 1.0
n = len(env.lines)
env.t += 30.0
mg.step(cli('--dry-run'), env, st, 999999)
print(json.dumps([sorted(set(out)), env.killed, n, len(env.lines), env.lines[0].find("DRY-RUN-WOULD-KILL") >= 0]))`)).toEqual([['dry_run'], [], 1, 2, true]);
  });

  it('no candidate is one line per 30 s', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", 0.5, start=YOUNG, pid=141, ppid=1)], 0
env = Fake([], meminfo(10.0))
env.__class__ = G
st = mg.State()
states = []
for _ in range(4):
    states.append(mg.step(cli(), env, st, 999999))
    env.t += 1.0
print(json.dumps([states, len(env.lines), env.killed]))`)).toEqual([['no_candidate', 'no_candidate', 'no_candidate', 'no_candidate'], 1, []]);
  });

  it('the own pid is never a candidate', () => {
    expect(runJson<string>(`
env = Fake([proc("python3", 9.0, start=YOUNG, pid=999999, ppid=1)], meminfo(10.0))
st = mg.State()
print(json.dumps(mg.step(cli(), env, st, 999999)))`)).toBe('no_candidate');
  });

  it('the victims exclude a protected process and a small shell', () => {
    expect(runJson<string>(`
env = Fake([proc("rclone", 0.1, pid=150, ppid=1, cgroup=HC), proc("bash", 0.02, pid=151, ppid=150), proc("python", 3.0, start=YOUNG, pid=152, ppid=151)], meminfo(10.0))
st = mg.State()
mg.step(cli(), env, st, 999999)
print(json.dumps(env.killed))`)).toEqual([[152]]);
  });
});
pyDescribe('memory reading', () => {
  it('the earlyoom measure matches the incident numbers', () => {
    expect(runJson<string>(`
print(json.dumps([round(mg.available_percent(2341 * 1024, (30320 - 2341) * 1024), 2),
                  round(mg.available_percent(1491 * 1024, (30414 - 1491) * 1024), 2),
                  mg.available_percent(0, 0)]))`)).toEqual([7.72, 4.9, 100.0]);
  });

  it('swap free and a host without swap', () => {
    expect(runJson<string>(`
print(json.dumps([mg.swap_free_percent(4 * GIB, 1 * GIB), mg.swap_free_percent(0, 0)]))`)).toEqual([25.0, 0.0]);
  });

  it('meminfo parsing from a file', () => {
    expect(runJson<string>(`
import tempfile
f = tempfile.NamedTemporaryFile("w", suffix=".meminfo", delete=False)
f.write("MemTotal: 32869548 kB\\nMemAvailable: 16100700 kB\\nAnonPages: 12109048 kB\\nSwapTotal: 4194300 kB\\nSwapFree: 265076 kB\\nShmem: 69720 kB\\n")
f.close()
vals = mg.read_memory(f.name)
import os as _os
_os.unlink(f.name)
print(json.dumps(list(vals)))`)).toEqual([16100700, 12109048, 4194300, 265076]);
  });

  it('process memory is RssAnon plus VmSwap, without file pages', () => {
    expect(runJson<string>(`
t = "Name:\\tx\\nVmRSS:\\t900000 kB\\nRssAnon:\\t100000 kB\\nRssFile:\\t800000 kB\\nVmSwap:\\t3000000 kB\\n"
print(json.dumps([mg.memory_from_status(t), mg.memory_from_status("RssAnon:\\t5 kB\\n"), mg.memory_from_status("Name:\\tx\\nState:\\tZ (zombie)\\n") is None]))`)).toEqual([3100000, 5, true]);
  });

  it('collect sees the own process of the test with anon memory, ppid, start time and a cgroup', () => {
    expect(runJson<string>(`
b = bytearray(80 * 1024 * 1024)
for i in range(0, len(b), 4096):
    b[i] = 1
cfg = cli()
me = {p.pid: p for p in mg.collect_procs({}, mg.System().now(), cfg)[0]}[os.getpid()]
print(json.dumps([me.mem_kib >= 80 * KIB, me.mem_kib < 400 * KIB, me.ppid == os.getppid(), me.start == mg.start_time(os.getpid()), me.cgroup.startswith("/")]))`)).toEqual(Array(5).fill(true));
  });

  it('a process swapped out with a small RSS is not filtered out of the scan', () => {
    expect(runJson<string>(`
from unittest import mock
bodies = {"oom_score_adj": "100\\n", "cgroup": "0::/claude.slice/x.scope\\n", "status": "RssAnon:\\t1000 kB\\nVmSwap:\\t3000000 kB\\n", "cmdline": "", "statm": "0 100 0 0 0 0 0\\n"}
def fake_read(path): return bodies[path.rsplit("/", 1)[1]]
with mock.patch.object(os, "listdir", return_value=["4242"]), \\
     mock.patch.object(mg, "_stat_fields", return_value=("python", "S", 1, 5, 3 << 30, 100)), \\
     mock.patch.object(mg, "_read", side_effect=fake_read), \\
     mock.patch.object(os, "readlink", return_value="/usr/bin/python3.13"):
    (p, _inc) = mg.collect_procs({}, 0.0, cli())
    p = p[0]
small = None
with mock.patch.object(os, "listdir", return_value=["4242"]), \\
     mock.patch.object(mg, "_stat_fields", return_value=("python", "S", 1, 5, 1 << 20, 100)), \\
     mock.patch.object(mg, "_read", side_effect=fake_read), \\
     mock.patch.object(os, "readlink", return_value="/usr/bin/python3.13"):
    (small, _inc) = mg.collect_procs({}, 0.0, cli())
    small = small[0]
page = os.sysconf("SC_PAGE_SIZE") // 1024
print(json.dumps([p.mem_kib == 3001000, small.mem_kib == 100 * page]))`)).toEqual([true, true]);
  });
});
pyDescribe('killing real children of the test', () => {
  it('kills through pidfd and never through os.kill', () => {
    expect(runIsolated<string>(`
import signal as _signal
from unittest import mock
import subprocess, time as _time
d = subprocess.Popen(["sleep", "60"])
try:
    p = live(d.pid)
    sent = []
    real = _signal.pidfd_send_signal
    def record(fd, sig, *args):
        sent.append(sig)
        return real(fd, sig, *args)
    with mock.patch.object(_signal, "pidfd_send_signal", record), mock.patch.object(os, "kill", side_effect=AssertionError("os.kill")):
        w = mg.kill_procs([p], 5.0)
    code = d.wait(timeout=5)
finally:
    if d.poll() is None:
        d.kill(); d.wait()
print(json.dumps([sent == [_signal.SIGSTOP, _signal.SIGKILL], w.sent == 1 and w.confirmed, code == -9]))`)).toEqual([true, true, true]);
  });

  it('a forked child holds the inherited pages copy-on-write: its plain memory counts them again, the proportional one does not', () => {
    expect(runIsolated<unknown>(`
import subprocess, sys, time
code = (
    "import os, time\\n"
    "b = bytearray(192 * 1024 * 1024)\\n"
    "for i in range(0, len(b), 4096):\\n"
    "    b[i] = 1\\n"
    "kids = []\\n"
    "for _ in range(2):\\n"
    "    pid = os.fork()\\n"
    "    if pid == 0:\\n"
    "        time.sleep(30)\\n"
    "        os._exit(0)\\n"
    "    kids.append(pid)\\n"
    "print('up', ' '.join(str(k) for k in kids), flush=True)\\n"
    "time.sleep(30)\\n"
)
d = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
kids = []
try:
    kids = [int(x) for x in d.stdout.readline().split()[1:]]
    time.sleep(0.3)
    sysdata = mg.System()
    plain = [mg.memory_from_status(mg._read(f"/proc/{p}/status")) for p in [d.pid] + kids]
    pss = [sysdata.rollup(p) for p in [d.pid] + kids]
    out = [all(p is not None for p in pss), sum(pss) > 192 * 1024 // 2, sum(pss) < sum(plain) // 2]
finally:
    d.kill()
    d.wait()
    for k in kids:
        try:
            os.kill(k, 9)
        except ProcessLookupError:
            pass
print(json.dumps(out))`)).toEqual([true, true, true]);
  });

  it('no signal when the pid has another start time (a reused pid)', () => {
    expect(runIsolated<string>(`
import subprocess, time
d = subprocess.Popen(["sleep", "60"])
try:
    p = live(d.pid, start=mg.start_time(d.pid) + 1)
    w = mg.kill_procs([p], 1.0)
    time.sleep(0.1)
    alive = d.poll() is None
finally:
    if d.poll() is None:
        d.kill(); d.wait()
print(json.dumps([w.sent == 0, w.confirmed is False, alive]))`)).toEqual([true, true, true]);
  });

  it('a pid that no longer exists sends nothing', () => {
    expect(runIsolated<string>(`
import subprocess
d = subprocess.Popen(["sleep", "60"])
try:
    p = live(d.pid)
    d.kill(); d.wait()
    w = mg.kill_procs([p], 1.0)
finally:
    if d.poll() is None:
        d.kill(); d.wait()
print(json.dumps(w.sent == 0))`)).toBe(true);
  });

  it('a tree of three children dies in full, one signal each', () => {
    expect(runIsolated<string>(`
import subprocess
kids = [subprocess.Popen(["sleep", "60"]) for _ in range(3)]
try:
    victims = [live(k.pid) for k in kids]
    w = mg.kill_procs(victims, 5.0)
    codes = [k.wait(timeout=5) for k in kids]
finally:
    for k in kids:
        if k.poll() is None:
            k.kill(); k.wait()
print(json.dumps([w.sent == 3, w.confirmed, codes == [-9, -9, -9]]))`)).toEqual([true, true, true]);
  });

  it('a pidfd that cannot be opened for lack of descriptors is an error, not a vanished victim', () => {
    expect(runIsolated<unknown>(`
import errno, subprocess
from unittest import mock
d = subprocess.Popen(["sleep", "60"])
real = os.pidfd_open
def opener(pid, *a):
    if pid == 4242:
        raise OSError(errno.EMFILE, "Too many open files")
    return real(pid, *a)
try:
    p = live(d.pid)
    q = proc("sleep", pid=4242)
    with mock.patch.object(os, "pidfd_open", side_effect=opener):
        w = mg.kill_procs([p, q], 5.0)
        none = mg.kill_procs([q], 1.0)
    d.wait(timeout=5)
finally:
    if d.poll() is None:
        d.kill(); d.wait()
print(json.dumps([w.sent, w.confirmed, w.errors, none.sent, none.errors]))`)).toEqual([1, false, 1, 0, 1]);
  });

  it('a signal that failed for every victim is logged as such, not as a vanished process', () => {
    expect(runIsolated<unknown>(`
env = Fake([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
env.result = mg.KillResult(0, False, 1.0, (), 1)
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, [l.split()[0] for l in env.lines]]))`)).toEqual(['no_kill', ['NO-KILL-SIGNAL-FAILED']]);
  });

  it('a signal the kernel refuses is an error, not a vanished victim', () => {
    expect(runIsolated<unknown>(`
import errno, subprocess
from unittest import mock
d = subprocess.Popen(["sleep", "60"])
try:
    p = live(d.pid)
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=PermissionError(errno.EPERM, "Operation not permitted")):
        w = mg.kill_procs([p], 1.0)
finally:
    d.kill(); d.wait()
print(json.dumps([w.sent, w.confirmed, w.errors]))`)).toEqual([0, false, 1]);
  });

  it('a stop request ends the wait for a kill confirmation at once', () => {
    expect(runIsolated<unknown>(`
import subprocess, threading, time
from unittest import mock
d = subprocess.Popen(["sleep", "60"])
env = mg.System()
try:
    p = live(d.pid)
    threading.Timer(0.3, env.wake).start()
    t0 = time.monotonic()
    real = mg.signal.pidfd_send_signal
    keep = lambda fd, sig, *a: None if sig == mg.signal.SIGKILL else real(fd, sig, *a)
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=keep):  # the victim stays, as one in uninterruptible sleep would
        w = env.kill([p], 30.0)
    took = time.monotonic() - t0
finally:
    d.kill(); d.wait()
print(json.dumps([w.sent, w.confirmed, took < 5.0]))`)).toEqual([1, false, true]);
  });

  it('an identity read that runs out of descriptors is an error, not a gone victim', () => {
    expect(runIsolated<unknown>(`
import subprocess, resource
d = subprocess.Popen(["sleep", "60"])
soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
held = []
try:
    p = live(d.pid)
    resource.setrlimit(resource.RLIMIT_NOFILE, (256, hard))
    try:
        while True:
            held.append(os.open("/dev/null", os.O_RDONLY))
    except OSError:
        pass
    os.close(held.pop())  # one free descriptor: the pidfd takes it, the stat read finds none
    w = mg.kill_procs([p], 1.0)
finally:
    for fd in held:
        os.close(fd)
    resource.setrlimit(resource.RLIMIT_NOFILE, (soft, hard))
    alive = d.poll() is None
    d.kill(); d.wait()
print(json.dumps([w.sent, w.errors, w.confirmed, alive]))`)).toEqual([0, 1, false, true]);
  });

  it('no signal to a process that changed its role after the scan: an exec, a move to another cgroup', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
code = "import os, sys, time; time.sleep(0.6); os.execv(sys.executable, [sys.executable, '-c', 'import time; time.sleep(60)'])"
d = subprocess.Popen([sys.executable, "-c", code])
e = subprocess.Popen(["sleep", "60"])
try:
    time.sleep(0.2)
    p = live(d.pid)  # the same name and executable after the exec, another command line
    deadline = time.monotonic() + 10
    while "execv" in mg._read(f"/proc/{d.pid}/cmdline") and time.monotonic() < deadline:
        time.sleep(0.05)
    w = mg.kill_procs([p], 1.0)
    q = live(e.pid)
    real = mg.cgroup_path
    with mock.patch.object(mg, "cgroup_path", side_effect=lambda text: real(text) + "/moved"):
        m = mg.kill_procs([q], 1.0)
    alive = [d.poll() is None, e.poll() is None]
finally:
    for k in (d, e):
        k.kill(); k.wait()
print(json.dumps([w.sent, w.errors, m.sent, m.errors, alive]))`)).toEqual([0, 0, 0, 0, [true, true]]);
  });

  it('no signal to a child whose parent exited after the scan', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
code = "import subprocess, sys, time; c = subprocess.Popen(['sleep', '60']); print(c.pid, flush=True); time.sleep(0.6)"
d = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
pid = int(d.stdout.readline())
try:
    p = live(pid)
    d.wait(timeout=10)  # the parent is gone, the child is reparented
    w = mg.kill_procs([p], 1.0)
    alive = os.path.exists(f"/proc/{pid}") and mg._stat_fields(pid)[1] != "Z"
finally:
    try:
        os.kill(pid, 9)
    except ProcessLookupError:
        pass
print(json.dumps([p.ppid == d.pid, w.sent, w.errors, alive]))`)).toEqual([true, 0, 0, true]);
  });

  it('an ancestor or spared root that changed during the wait leaves the kill unconfirmed', () => {
    expect(runIsolated<unknown>(`
import subprocess
from unittest import mock
kid = subprocess.Popen(["sleep", "60"])
calls = []
def holds_then_changes(guards):
    calls.append(1)
    return len(calls) < 4  # it holds at the signal (before and after the role read and after the last victim read), then execs from a trap once its child died
try:
    with mock.patch.object(mg, "_guards_hold", side_effect=holds_then_changes):
        w = mg.kill_procs([live(kid.pid)], 5.0, guards=(live(os.getpid()),), ready=lambda: True)
    kid.wait(timeout=5)
finally:
    if kid.poll() is None:
        kid.kill(); kid.wait()
print(json.dumps([w.sent, w.confirmed, w.changed, len(calls)]))`)).toEqual([1, false, true, 4]);
  });

  it('an ancestor or spared root that changes while the role of a victim is read before the signal sends it none', () => {
    expect(runIsolated<unknown>(`
import subprocess
from unittest import mock
kid = subprocess.Popen(["sleep", "60"])
real = mg._role_now
changed = []
def reading(pid):
    if mg._all_stopped(pid):
        changed.append(1)  # the guard execs while the stopped victim is read
    return real(pid)
try:
    with mock.patch.object(mg, "_role_now", side_effect=reading), mock.patch.object(mg, "_guards_hold", side_effect=lambda g: not changed):
        w = mg.kill_procs([live(kid.pid)], 5.0, guards=(live(os.getpid()),), ready=lambda: True)
    alive = kid.poll() is None
finally:
    kid.kill(); kid.wait()
print(json.dumps([w.sent, w.confirmed, w.changed, alive]))`)).toEqual([0, false, true, true]);
  });

  it('an ancestor or spared root that changes while a victim is read last before the signal sends it none', () => {
    expect(runIsolated<unknown>(`
import subprocess
from unittest import mock
kid = subprocess.Popen(["sleep", "60"])
real = mg._switches
reads, changed = [], []
def reading(pid):
    if len(reads) == 2:  # the guards were read after the role read: the session main exits while the victim is read last
        changed.append(1)
    return real(pid)
def holds(guards):
    reads.append(1)
    return not changed
try:
    with mock.patch.object(mg, "_switches", side_effect=reading), mock.patch.object(mg, "_guards_hold", side_effect=holds):
        w = mg.kill_procs([live(kid.pid)], 5.0, guards=(live(os.getpid()),), ready=lambda: True)
    alive = kid.poll() is None
finally:
    kid.kill(); kid.wait()
print(json.dumps([w.sent, w.confirmed, w.changed, alive]))`)).toEqual([0, false, true, true]);
  });

  it('a victim run again while the guards are read after its last read gets none', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
from unittest import mock
kid = subprocess.Popen(["sleep", "60"])
real = mg._guards_hold
calls = []
def resumed_meanwhile(guards):
    calls.append(1)
    if len(calls) == 3:  # the read after the victim's last read: a supervisor continues it, it runs and stops again
        os.kill(kid.pid, signal.SIGCONT)
        time.sleep(0.05)
        os.kill(kid.pid, signal.SIGSTOP)
        while not mg._all_stopped(kid.pid):
            time.sleep(0.005)
    return real(guards)
try:
    with mock.patch.object(mg, "_guards_hold", side_effect=resumed_meanwhile):
        w = mg.kill_procs([live(kid.pid)], 5.0, guards=(live(os.getpid()),), ready=lambda: True)
    alive = kid.poll() is None
finally:
    kid.kill(); kid.wait()
print(json.dumps([w.sent, w.confirmed, w.resumed, alive]))`)).toEqual([0, false, true, true]);
  });

  it('a victim run again while the guards are read right before its signal gets none', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
from unittest import mock
kid = subprocess.Popen(["sleep", "60"])
real = mg._guards_hold
calls = []
def resumed_meanwhile(guards):
    calls.append(1)
    if len(calls) == 2:  # the read after the role read: a supervisor continues the victim, it runs and stops again
        os.kill(kid.pid, signal.SIGCONT)
        time.sleep(0.05)
        os.kill(kid.pid, signal.SIGSTOP)
        while not mg._all_stopped(kid.pid):
            time.sleep(0.005)
    return real(guards)
try:
    with mock.patch.object(mg, "_guards_hold", side_effect=resumed_meanwhile):
        w = mg.kill_procs([live(kid.pid)], 5.0, guards=(live(os.getpid()),), ready=lambda: True)
    alive = kid.poll() is None
finally:
    kid.kill(); kid.wait()
print(json.dumps([w.sent, w.confirmed, w.resumed, alive]))`)).toEqual([0, false, true, true]);
  });

  it('a wait after the signals that fails leaves the kill sent and unconfirmed', () => {
    expect(runIsolated<unknown>(`
import errno, subprocess
from unittest import mock
out = []
for fail in ("enomem", "long"):
    kid = subprocess.Popen(["sleep", "60"])
    try:
        if fail == "enomem":
            real = mg.select.poll
            made = []
            def poll_after_stop():
                made.append(1)
                if len(made) > 1:  # the first one reads stop requests; the second waits for the victims
                    raise OSError(errno.ENOMEM, "Cannot allocate memory")
                return real()
            with mock.patch.object(mg.select, "poll", side_effect=poll_after_stop):
                w = mg.kill_procs([live(kid.pid)], 5.0, ready=lambda: True)
        else:
            w = mg.kill_procs([live(kid.pid)], 1e100, ready=lambda: True)  # a wait poll cannot take
        kid.wait(timeout=5)
    finally:
        if kid.poll() is None:
            kid.kill(); kid.wait()
    out.append([w.sent, w.confirmed])
print(json.dumps(out))`)).toEqual([[1, false], [1, false]]);
  });

  it('a stop poll that fails after the first signal ends the signalling and leaves the kill sent and unconfirmed', () => {
    expect(runIsolated<unknown>(`
import errno, signal, subprocess
from unittest import mock
a = subprocess.Popen(["sleep", "60"])
b = subprocess.Popen(["sleep", "60"])
real = mg.signal.pidfd_send_signal
killed = []
class Poll:
    def __init__(self):
        self.p = real_poll()
    def register(self, *x):
        self.p.register(*x)
    def unregister(self, *x):
        self.p.unregister(*x)
    def poll(self, *x):
        if killed:  # the stop requests cannot be read once the first victim got its signal
            raise OSError(errno.ENOMEM, "Cannot allocate memory")
        return self.p.poll(*x)
real_poll = mg.select.poll
def note(fd, sig, *x):
    real(fd, sig, *x)
    if sig == signal.SIGKILL:
        killed.append(fd)
r, wfd = os.pipe()
try:
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=note), mock.patch.object(mg.select, "poll", side_effect=Poll):
        w = mg.kill_procs([live(a.pid), live(b.pid)], 2.0, r, ready=lambda: True)
    a.wait(timeout=5)  # the signalled one: the failing poll cut the guard's own wait short, so its end is awaited here
    out = [w.sent, w.confirmed, len(w.victims), [a.poll() is None, b.poll() is None].count(True)]
finally:
    for x in (a, b):
        x.kill(); x.wait()
print(json.dumps(out))`)).toEqual([1, false, 1, 1]);
  });

  it('a stop request that ends the wait after the signals leaves the kill unconfirmed without a walk of /proc', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess
from unittest import mock
a = subprocess.Popen(["sleep", "60"])
r, wfd = os.pipe()
real = mg.signal.pidfd_send_signal
def send(fd, sig, *x):
    real(fd, sig, *x)
    if sig == signal.SIGKILL:
        os.write(wfd, b"x")  # the stop arrives once the signal is sent, during the wait
walks = []
try:
    with mock.patch.object(mg, "_spawned_since", side_effect=lambda *x: walks.append(1) or False), \
         mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=send):
        w = mg.kill_procs([live(a.pid)], 5.0, r, ready=lambda: True)
finally:
    a.kill(); a.wait()
print(json.dumps([w.sent, w.confirmed, walks]))`)).toEqual([1, false, []]);
  });

  it('a victim run again while its role is read before the signal gets none', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
from unittest import mock
kid = subprocess.Popen(["sleep", "60"])
real = mg._role_now
reads = []
def resumed_meanwhile(pid):
    if mg._all_stopped(pid) and not reads:  # the read right before the signal: a supervisor continues it, it runs and stops again
        reads.append(pid)
        os.kill(pid, signal.SIGCONT)
        time.sleep(0.05)
        os.kill(pid, signal.SIGSTOP)
        while not mg._all_stopped(pid):
            time.sleep(0.005)
    return real(pid)
try:
    with mock.patch.object(mg, "_role_now", side_effect=resumed_meanwhile):
        w = mg.kill_procs([live(kid.pid)], 5.0, ready=lambda: True)
    alive = kid.poll() is None
finally:
    kid.kill(); kid.wait()
print(json.dumps([w.sent, w.confirmed, w.resumed, len(reads), alive]))`)).toEqual([0, false, true, 1, true]);
  });

  it('a stop request while the checks of a victim run sends it no signal', () => {
    expect(runIsolated<unknown>(`
import subprocess
from unittest import mock
kid = subprocess.Popen(["sleep", "60"])
env = mg.System()
def holds_then_stop(guards):
    env.wake()  # the stop request arrives after the poll at the top of the iteration
    return True
try:
    with mock.patch.object(mg, "_guards_hold", side_effect=holds_then_stop):
        w = env.kill([live(kid.pid)], 5.0, ready=lambda: True)
    alive = kid.poll() is None
finally:
    kid.kill(); kid.wait()
print(json.dumps([w.sent, w.confirmed, alive]))`)).toEqual([0, false, true]);
  });

  it('a stop request while the stopped victims settle ends the kill at once, with no signal', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
kids = [subprocess.Popen(["sleep", "60"]) for _ in range(3)]
env = mg.System()
reads = [0]
def never_settling(pid):
    reads[0] += 1
    env.wake()
    return (reads[0],)  # a count that never repeats: without the stop the pass would run to its deadline for each victim
try:
    victims = [live(k.pid) for k in kids]
    with mock.patch.object(mg, "_switches", side_effect=never_settling):
        t = time.monotonic()
        w = env.kill(victims, 5.0, ready=lambda: True)
        took = time.monotonic() - t
    alive = [k.poll() is None for k in kids]
finally:
    for k in kids:
        k.kill(); k.wait()
print(json.dumps([w.sent, took < mg.STOP_WAIT_S / 2, alive]))`)).toEqual([0, true, [true, true, true]]);
  });

  it('a stop request that arrives while the victims are signalled leaves the rest unsignalled', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
kids = [subprocess.Popen(["sleep", "60"]) for _ in range(3)]
env = mg.System()
real = mg.signal.pidfd_send_signal
def first_then_stop(fd, sig, *a):
    real(fd, sig, *a)
    if sig == mg.signal.SIGKILL:
        # the victim signalled has ended before the stop request is read: the end of every signalled one is no confirmation
        while mg._stat_fields(kids[0].pid)[1] != "Z":
            time.sleep(0.005)
        env.wake()
try:
    victims = [live(k.pid) for k in kids]
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=first_then_stop):
        w = env.kill(victims, 5.0)
    kids[0].wait(timeout=5)
    alive = [k.poll() is None for k in kids]
finally:
    for k in kids:
        if k.poll() is None:
            k.kill(); k.wait()
print(json.dumps([w.sent, w.confirmed, alive]))`)).toEqual([1, false, [false, true, true]]);
  });

  it('a parent signalled before its child leaves the child the one chosen, so the whole tree gets the signal', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
code = "import subprocess, sys, time; c = subprocess.Popen(['sleep', '60']); print(c.pid, flush=True); time.sleep(60)"
d = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
child = int(d.stdout.readline())
real = mg.signal.pidfd_send_signal
def slow(fd, sig, *a):
    real(fd, sig, *a)
    time.sleep(0.3)  # the parent dies and its child is reparented before the next signal
try:
    victims = [live(d.pid), live(child)]
    from unittest import mock
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=slow):
        w = mg.kill_procs(victims, 5.0)
    gone = not os.path.exists(f"/proc/{child}") or mg._stat_fields(child)[1] == "Z"
finally:
    d.kill(); d.wait()
    try:
        os.kill(child, 9)
    except ProcessLookupError:
        pass
print(json.dumps([w.sent, w.confirmed, gone]))`)).toEqual([2, true, true]);
  });

  it('no signal at all when an ancestor the tree was chosen under changed its role or exited', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
code = "import os, sys, time; time.sleep(0.6); os.execv(sys.executable, [sys.executable, '-c', 'import time; time.sleep(60)'])"
a = subprocess.Popen([sys.executable, "-c", code])
k = subprocess.Popen(["sleep", "60"])
g = subprocess.Popen(["sleep", "60"])
try:
    time.sleep(0.2)
    main = live(a.pid)
    deadline = time.monotonic() + 10
    while "execv" in mg._read(f"/proc/{a.pid}/cmdline") and time.monotonic() < deadline:
        time.sleep(0.05)
    w = mg.kill_procs([live(k.pid)], 1.0, guards=(main,))
    gone = live(g.pid)
    g.kill(); g.wait()
    v = mg.kill_procs([live(k.pid)], 1.0, guards=(gone,))
    kept = mg.kill_procs([live(k.pid)], 1.0, guards=(live(os.getpid()),))
finally:
    for x in (a, k):
        if x.poll() is None:
            x.kill(); x.wait()
print(json.dumps([w.sent, w.changed, v.sent, v.changed, kept.sent, kept.changed]))`)).toEqual([0, true, 0, true, 1, false]);
  });

  it('a step hands the ancestors of the tree to the kill, and an ancestor that cannot be read stops it', () => {
    expect(runIsolated<unknown>(`
import errno, subprocess
from unittest import mock
shell = proc("bash", 0.01, pid=70, ppid=1, start=OLD)
mid = proc("claude", 0.4, adj=0, pid=80, ppid=70, start=OLD)
env = Fake([shell, mid, proc("python", 17.0, start=YOUNG, pid=90, ppid=80)], meminfo(10.0))
mg.step(cli(), env, mg.State(), 999999)
k = subprocess.Popen(["sleep", "60"])
try:
    g = live(os.getpid())
    real = mg._role_now
    def failing(pid):
        if pid == g.pid:
            raise OSError(errno.EMFILE, "Too many open files")
        return real(pid)
    with mock.patch.object(mg, "_role_now", side_effect=failing):
        w = mg.kill_procs([live(k.pid)], 1.0, guards=(g,))
    alive = k.poll() is None
finally:
    k.kill(); k.wait()
print(json.dumps([env.killed, env.guards, w.sent, w.changed, alive]))`)).toEqual([[[90]], [80, 70], 0, true, true]);
  });

  it('a victim that exec\'d while later ones were pinned gets no signal, nor do the others: the kill is withdrawn', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
code = "import os, sys, time; time.sleep(0.4); os.execv('/bin/sleep', ['sleep', '60'])"
a = subprocess.Popen([sys.executable, "-c", code])
b = subprocess.Popen(["sleep", "60"])
try:
    time.sleep(0.1)
    victims = [live(a.pid), live(b.pid)]
    real = mg.pin_victim
    def slow(p):
        fd = real(p)
        if p.pid == b.pid:
            deadline = time.monotonic() + 10
            while "execv" in mg._read(f"/proc/{a.pid}/cmdline") and time.monotonic() < deadline:
                time.sleep(0.05)  # the first victim execs while the second is pinned
            time.sleep(0.3)
        return fd
    with mock.patch.object(mg, "pin_victim", side_effect=slow):
        w = mg.kill_procs(victims, 2.0)
    time.sleep(0.1)
    out = [w.sent, w.withdrawn, a.poll() is None, b.poll() is None, mg._stat_fields(b.pid)[1]]
finally:
    for x in (a, b):
        if x.poll() is None:
            x.kill()
        x.wait()
print(json.dumps(out))`)).toEqual([0, true, true, true, 'S']);
  });

  it('an ancestor that exits while the victims are signalled stops the rest of them', () => {
    expect(runIsolated<unknown>(`
import subprocess
from unittest import mock
g = subprocess.Popen(["sleep", "60"])
a = subprocess.Popen(["sleep", "60"])
b = subprocess.Popen(["sleep", "60"])
try:
    guard = live(g.pid)
    victims = [live(a.pid), live(b.pid)]
    real = mg.signal.pidfd_send_signal
    def first(fd, sig, *x):
        real(fd, sig, *x)
        if sig == mg.signal.SIGKILL and g.poll() is None:
            g.kill(); g.wait()  # the session main exits after the first signal
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=first):
        w = mg.kill_procs(victims, 2.0, guards=(guard,))
    out = [w.sent, w.changed, w.confirmed, b.poll() is None]
finally:
    for x in (g, a, b):
        if x.poll() is None:
            x.kill()
        x.wait()
env = Fake([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
env.result = mg.KillResult(1, False, 1.0, (env.procs[0],), 0, True)
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps(out + [r, env.lines[-1].split()[0], env.lines[-1].endswith("role_changed=1")]))`)).toEqual([1, true, false, true, 'killed', 'KILLED-NOT-CONFIRMED', true]);
  });

  it('an ancestor whose relative entry moved with a chdir since the scan stops the kill', () => {
    expect(runIsolated<unknown>(`
import subprocess, tempfile
with tempfile.TemporaryDirectory() as d:
    pkg = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code")
    work = os.path.join(d, "project")
    os.makedirs(pkg)
    os.makedirs(work)
    with open(os.path.join(pkg, "cli.py"), "w") as h:
        h.write("import os, sys, time\\nsys.stdin.readline()\\nos.chdir(" + repr(work) + ")\\nprint('moved', flush=True)\\ntime.sleep(60)\\n")
    m = subprocess.Popen([sys.executable, "cli.py"], cwd=pkg, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    k = subprocess.Popen(["sleep", "60"])
    try:
        main = live(m.pid)
        kept = mg.kill_procs([live(k.pid)], 1.0, guards=(main,))
        k2 = subprocess.Popen(["sleep", "60"])
        m.stdin.write("go\\n"); m.stdin.flush(); m.stdout.readline()
        w = mg.kill_procs([live(k2.pid)], 1.0, guards=(main,))
        out = [kept.sent, kept.changed, w.sent, w.changed, k2.poll() is None]
    finally:
        for x in (m, k, k2):
            if x.poll() is None:
                x.kill()
            x.wait()
print(json.dumps(out))`)).toEqual([1, false, 0, true, true]);
  });

  it('a kill throttle counts from the first signal, after the checks before it', () => {
    expect(runIsolated<unknown>(`
env = Fake([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
env.result = mg.KillResult(1, True, 9000.0, (env.procs[0],), 0, False, 7000.0)
st = mg.State()
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, st.last_kill - env.t, [k - env.t for k in st.kills]]))`)).toEqual(['killed', 7, [7]]);
  });

  it('the lead of a kill ends at its first signal, not at a later one', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
a = subprocess.Popen(["sleep", "60"])
b = subprocess.Popen(["sleep", "60"])
try:
    victims = [live(a.pid), live(b.pid)]
    real = mg.signal.pidfd_send_signal
    def slow(fd, sig, *x):
        real(fd, sig, *x)
        if sig == mg.signal.SIGKILL:
            time.sleep(0.4)
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=slow):
        w = mg.kill_procs(victims, 2.0)
    out = [w.sent, w.lead_ms < 300.0, w.ms >= 800.0]
finally:
    for x in (a, b):
        if x.poll() is None:
            x.kill()
        x.wait()
print(json.dumps(out))`)).toEqual([2, true, true]);
  });

  it('a pressure that recovered while the victims were pinned sends no signal', () => {
    expect(runIsolated<unknown>(`
class Slow(Fake):
    def kill(self, victims, wait_s, guards=(), ready=None):
        self.mem = meminfo(80.0)  # another workload ended during the pinning
        return Fake.kill(self, victims, wait_s, guards, ready)
env = Slow([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
st = mg.State()
r = mg.step(cli(), env, st, 999999)
import subprocess
k = subprocess.Popen(["sleep", "60"])
try:
    w = mg.kill_procs([live(k.pid)], 1.0, ready=lambda: False)
    alive = k.poll() is None
finally:
    k.kill(); k.wait()
# out of the zone the growth history goes, as at the second look
print(json.dumps([r, [l.split()[0] for l in env.lines], st.history.data, w.sent, w.withdrawn, alive]))`)).toEqual(['recovered', ['RECHECK-NO-KILL'], {}, 0, true, true]);
  });

  it('a growth whose low sample left the window while the look after the pinning described the tree sends no signal', () => {
    expect(runIsolated<unknown>(`
state = {"m": 0.8, "slow": 0.0, "in_kill": False}
class P(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", state["m"], start=OLD, pid=86, ppid=1)], 0
    def describe(self, pid):
        if state["in_kill"]:
            self.t += state["slow"]  # the description of the last look stalls
        return Fake.describe(self, pid)
    def kill(self, victims, wait_s, guards=(), ready=None):
        state["in_kill"] = True
        try:
            return Fake.kill(self, victims, wait_s, guards, ready)
        finally:
            state["in_kill"] = False
out = []
for slow in (0.0, cli().growth_window_s):
    env = P([], meminfo(15.0))
    st = mg.State()
    state["slow"] = slow
    r = []
    for m in (0.8, 1.2, 1.6, 2.0, 2.4):
        state["m"] = m
        r.append(mg.step(cli(), env, st, 999999))
        env.t += 0.5
    out.append([r[-1], len(env.killed), env.lines[-1].split()[0]])
print(json.dumps(out))`)).toEqual([['killed', 1, 'KILLED-CONFIRMED'], ['recovered', 1, 'RECHECK-NO-KILL']]);
  });

  it('a growth whose low sample left the window while the victims were pinned sends no signal', () => {
    expect(runIsolated<unknown>(`
state = {"m": 0.8, "slow": 0.0}
class P(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", state["m"], start=OLD, pid=86, ppid=1)], 0
    def kill(self, victims, wait_s, guards=(), ready=None):
        self.t += state["slow"]  # the pinning of the victims
        return Fake.kill(self, victims, wait_s, guards, ready)
out = []
for slow in (0.0, cli().growth_window_s):
    env = P([], meminfo(15.0))
    st = mg.State()
    state["slow"] = slow
    r = []
    for m in (0.8, 1.2, 1.6, 2.0, 2.4):
        state["m"] = m
        r.append(mg.step(cli(), env, st, 999999))
        env.t += 0.5
    out.append([r[-1], len(env.killed), env.lines[-1].split()[0]])
print(json.dumps(out))`)).toEqual([['killed', 1, 'KILLED-CONFIRMED'], ['recovered', 1, 'RECHECK-NO-KILL']]);
  });

  it('a tree that shrank while the victims were pinned sends no signal', () => {
    expect(runIsolated<unknown>(`
state = {"m": 17.0}
class P(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", state["m"], start=YOUNG, pid=87, ppid=1)], 0
    def kill(self, victims, wait_s, guards=(), ready=None):
        state["m"] = 0.5  # the tree gave its memory back during the pinning, the pressure stays
        return Fake.kill(self, victims, wait_s, guards, ready)
env = P([], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, env.lines[-1].split()[0]]))`)).toEqual(['recovered', 'RECHECK-NO-KILL']);
  });

  it('a tree that forked a member while the victims were pinned sends no signal', () => {
    expect(runIsolated<unknown>(`
root = proc("python", 17.0, start=YOUNG, pid=88, ppid=1)
class P(Fake):
    def kill(self, victims, wait_s, guards=(), ready=None):
        self.procs = [root, proc("python", 2.0, start=YOUNG, pid=89, ppid=88)]  # a child forked during the pinning
        return Fake.kill(self, victims, wait_s, guards, ready)
env = P([root], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, env.lines[-1].split()[0]]))`)).toEqual(['recovered', 'RECHECK-NO-KILL']);
  });

  it('a stop during the last pin sends no signal and takes no third look', () => {
    expect(runIsolated<unknown>(`
import subprocess
from unittest import mock
a = subprocess.Popen(["sleep", "60"])
r, wfd = os.pipe()
looks = []
try:
    real = mg.pin_victim
    def then_stop(p):
        fd = real(p)
        os.write(wfd, b"x")
        return fd
    with mock.patch.object(mg, "pin_victim", side_effect=then_stop):
        w = mg.kill_procs([live(a.pid)], 1.0, r, ready=lambda: looks.append(1) or True)
    alive = a.poll() is None
finally:
    a.kill(); a.wait()
print(json.dumps([w.sent, looks, alive]))`)).toEqual([0, [], true]);
  });

  it('a directory given with --cwd is a base of the entry, so a Bun main that changed its directory keeps its launcher marker', () => {
    expect(runIsolated<unknown>(`
pkg = "/opt/node_modules/@anthropic-ai/claude-code"
c = cli()
out = []
for argv in (["bun", "--cwd=" + pkg, "cli.js"], ["bun", "--cwd", pkg, "cli.js"]):
    files = mg.file_args(argv, "/home/ops/project", tuple(c.protected_exe_markers))
    out.append(pkg + "/cli.js" in files)
out.append(pkg + "/cli.js" not in mg.file_args(["bun", "--", "--cwd=" + pkg, "cli.js"], "/home/ops/project", tuple(c.protected_exe_markers)))  # after -- it is data
print(json.dumps(out))`)).toEqual([true, true, true]);
  });

  it('a path attached to an interpreter option (--require=FILE) is read, so a main that preloads the SDK keeps its protection', () => {
    expect(runIsolated<unknown>(`
sdk = "/opt/n/node_modules/@anthropic-ai/claude-agent-sdk/register.js"
c = cli()
out = []
for opt in ("--require=", "--import=", "-r=", "-r"):  # -rFILE: Bun's short option with its value attached
    files = mg.file_args(["node", opt + sdk, "-e", "1"], "/home/ops/project", tuple(c.protected_exe_markers))
    out.append(sdk in files)
main = proc("node", 2.0, adj=0, exe="/usr/bin/node")._replace(files=mg.file_args(["node", "--require=" + sdk, "-e", "1"], "/home/ops", tuple(c.protected_exe_markers)))
out.append(bool(mg.is_member(main, c)))
print(json.dumps(out))`)).toEqual([true, true, true, true, false]);
  });

  it('the executable decides Node or Bun over a custom argv[0], and a file: URL entry may start with a dash', () => {
    expect(runIsolated<unknown>(`
cli_js = "/opt/n/node_modules/@anthropic-ai/claude-code/cli.js"
out = [mg.script_arg(["bun", "-prof", cli_js], "/", "/usr/bin/node", "node"),
       mg.script_arg(["node", "-e", cli_js], "/", "/usr/bin/bun", "bun"),
       mg.script_arg(["node", "--entry-url", "--", "file:-cli.js"], "/pkg", "/usr/bin/node", "node"),
       "/pkg/-cli.js" in mg.file_args(["node", "--entry-url", "--", "file:-cli.js"], "/pkg")]
print(json.dumps(out))`)).toEqual(['/opt/n/node_modules/@anthropic-ai/claude-code/cli.js', '', '/pkg/-cli.js', true]);
  });

  it('a path byte that is no UTF-8 is escaped in a log field', () => {
    expect(runIsolated<unknown>(`
q = mg._q(os.fsdecode(b"/home/ops/a\\x9bb"))
print(json.dumps([q, q.encode("utf-8").decode("ascii")]))`)).toEqual(['"/home/ops/a\\udc9bb"', '"/home/ops/a\\udc9bb"']);
  });

  it('the victims are stopped while the look before the kill reads them, so a fork during the signalling escapes none', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
code = "import subprocess, time\\nwhile True:\\n    c = subprocess.Popen(['sleep', '60'], stdout=subprocess.DEVNULL)\\n    print(c.pid, flush=True)\\n    time.sleep(0.05)\\n"
a = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
b = subprocess.Popen(["sleep", "60"])
def children(pid):
    out = set()
    for e in os.listdir("/proc"):
        if e.isdigit():
            try:
                if mg._stat_fields(int(e))[2] == pid:
                    out.add(int(e))
            except (OSError, ValueError, IndexError):
                pass
    return out
looks, made = [], set()
def look():
    looks.append([mg._stat_fields(a.pid)[1], mg._stat_fields(b.pid)[1], children(a.pid)])
    return True
real = mg.signal.pidfd_send_signal
def slow(fd, sig, *x):
    real(fd, sig, *x)
    if sig == mg.signal.SIGKILL:
        time.sleep(0.5)  # the forking victim waits for its signal meanwhile
try:
    a.stdout.readline()
    victims = [live(b.pid), live(a.pid)]
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=slow):
        w = mg.kill_procs(victims, 2.0, ready=look)
    a.wait(timeout=5)
    made = {int(x) for x in a.stdout.read().split()}
    out = [w.sent, w.confirmed, looks[0][:2], sorted(made - looks[0][2])]
finally:
    for x in (a, b):
        if x.poll() is None:
            x.kill()
        x.wait()
    for pid in made | (looks[0][2] if looks else set()):
        try:
            os.kill(pid, 9)
        except ProcessLookupError:
            pass
print(json.dumps(out))`)).toEqual([2, true, ['T', 'T'], []]);
  });
  it('a child that already existed while the victims were held stopped is not one started since, so the kill is not unconfirmed', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
code = ("import subprocess, time\\n"
        "print(subprocess.Popen(['sleep', '60'], stdout=subprocess.DEVNULL).pid, flush=True)\\n"
        "while True:\\n    time.sleep(1)\\n")
a = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
b = subprocess.Popen(["sleep", "60"])
real = mg.signal.pidfd_send_signal
def swallow(fd, sig, *x):
    if sig != mg.signal.SIGKILL:
        real(fd, sig, *x)  # the victims live stopped: no child of theirs can start after the stop held
try:
    child = int(a.stdout.readline())
    victims = [live(b.pid), live(a.pid)]
    now = mg._boot_ticks()
    # the child was forked in front of kill_procs: the window the check counts from is pushed 1 s (100 ticks) back, so
    # the child's start tick stays inside it whatever the time the reads in between took
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=swallow), \\
         mock.patch.object(mg, "_boot_ticks", return_value=now - 100):
        w = mg.kill_procs(victims, 2.0)
    out = [w.sent, w.resumed]
finally:
    for x in (a, b):
        if x.poll() is None:
            x.kill()
        x.wait()
    try:
        os.kill(child, 9)
    except ProcessLookupError:
        pass
print(json.dumps(out))`)).toEqual([2, false]);
  });

  it('a process of another test that starts in the cgroup of the victims during the kill is none of theirs, so the kill is still confirmed', () => {
    expect(runIsolated<unknown>(`
import subprocess
from unittest import mock
d = subprocess.Popen(["sleep", "60"])
strangers = []
real = mg.signal.pidfd_send_signal
def send(fd, sig, *x):
    real(fd, sig, *x)
    if sig == mg.signal.SIGKILL:
        # a child of the guard, in the cgroup of the victim, in another session: what another test file leaves behind
        strangers.append(subprocess.Popen(["sleep", "60"], start_new_session=True))
try:
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=send):
        w = mg.kill_procs([live(d.pid)], 2.0, guards=(live(os.getpid()),), ready=lambda: True)
    listed = {int(e) for e in os.listdir("/proc") if e.isdigit()}
    out = [w.sent, w.confirmed, w.resumed, len(strangers), strangers[0].pid in listed, os.path.exists(f"/proc/{strangers[0].pid}")]
finally:
    for x in [d] + strangers:
        x.kill(); x.wait()
print(json.dumps(out))`)).toEqual([1, true, false, 1, false, true]);
  });

  it('a victim run again (SIGCONT) while the look before the kill reads it withdraws the kill, so its fork escapes no confirmation', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
code = ("import signal, subprocess, time\\n"
        "def cont(*_):\\n    print(subprocess.Popen(['sleep', '60'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).pid, flush=True)\\n"
        "signal.signal(signal.SIGCONT, cont)\\nprint('up', flush=True)\\nwhile True:\\n    time.sleep(1)\\n")
a = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
made = []
def look():
    os.kill(a.pid, signal.SIGCONT)  # a supervisor continues it during the look
    made.append(int(a.stdout.readline()))
    return True
try:
    a.stdout.readline()
    w = mg.kill_procs([live(a.pid)], 2.0, ready=look)
    out = [w.sent, w.confirmed, w.withdrawn, w.unstopped, a.poll() is None]
finally:
    a.kill(); a.wait()
    made += [int(x) for x in a.stdout.read().split()]  # a child made by a later SIGCONT (the continue after the withdrawal)
    for pid in made:
        try:
            os.kill(pid, 9)
        except ProcessLookupError:
            pass
print(json.dumps(out))`)).toEqual([0, false, true, true, true]);
  });

  it('a victim run again that changes its directory and stops itself again is told by its context switches: no signal', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
from unittest import mock
code = ("import os, signal, time\\n"
        "def cont(*_):\\n    os.chdir('/')\\n    print('moved', flush=True)\\n    os.kill(os.getpid(), signal.SIGSTOP)\\n"
        "signal.signal(signal.SIGCONT, cont)\\nprint('up', flush=True)\\nwhile True:\\n    time.sleep(1)\\n")
def restop(x):
    os.kill(x.pid, signal.SIGCONT)  # a supervisor continues it; it moves and stops itself again
    x.stdout.readline()
    while mg._stat_fields(x.pid)[1] != "T":
        time.sleep(0.01)
a = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
b = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
c = subprocess.Popen(["sleep", "60"])
real = mg.signal.pidfd_send_signal
def first(fd, sig, *x):
    real(fd, sig, *x)
    if sig == signal.SIGKILL and fd == pins[c.pid]:
        restop(b)
pins = {}
def pin(p):
    pins[p.pid] = real_pin(p)
    return pins[p.pid]
real_pin = mg.pin_victim
try:
    a.stdout.readline(); b.stdout.readline()
    w = mg.kill_procs([live(a.pid)], 2.0, ready=lambda: restop(a) or True)
    with mock.patch.object(mg, "pin_victim", side_effect=pin), mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=first):
        v = mg.kill_procs([live(c.pid), live(b.pid)], 2.0, ready=lambda: True)
    out = [w.sent, w.withdrawn, w.unstopped, a.poll() is None, v.sent, v.confirmed, v.resumed, b.poll() is None]
finally:
    for x in (a, b, c):
        x.kill(); x.wait()
print(json.dumps(out))`)).toEqual([0, true, true, true, 1, false, true, true]);
  });

  it('a victim gone before its signal ends no signalling, and a switch still counted as the stop settles is no run', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess
from unittest import mock
a, b, c = (subprocess.Popen(["sleep", "60"]) for _ in range(3))
real = mg.signal.pidfd_send_signal
def first(fd, sig, *x):
    real(fd, sig, *x)
    if sig == signal.SIGKILL and b.poll() is None:  # another one ends the second victim meanwhile
        b.kill(); b.wait()
real_switches = mg._switches
reads = {}
def settling(pid):
    reads[pid] = reads.get(pid, 0) + 1
    now = real_switches(pid)
    return now if now is None or reads[pid] > 1 else ()  # the first read is taken before the switch into the stop is counted
try:
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=first):
        w = mg.kill_procs([live(a.pid), live(b.pid), live(c.pid)], 2.0, ready=lambda: True)
    d = subprocess.Popen(["sleep", "60"])
    with mock.patch.object(mg, "_switches", side_effect=settling):
        v = mg.kill_procs([live(d.pid)], 2.0, ready=lambda: True)
    d.wait()
    out = [w.sent, w.confirmed, w.resumed, sorted(p.pid for p in w.victims) == sorted([a.pid, c.pid]), v.sent, v.confirmed, v.withdrawn]
finally:
    for x in (a, b, c):
        x.kill(); x.wait()
print(json.dumps(out))`)).toEqual([2, true, false, true, 1, true, false]);
  });

  it('a victim still running that was not pinned withdraws the kill, one gone meanwhile does not; a role changed at the signal is unconfirmed', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
from unittest import mock
a, b, c, d, e = (subprocess.Popen(["sleep", "60"]) for _ in range(5))
real_pin = mg.pin_victim
try:
    vc = live(c.pid)
    c.kill(); c.wait()  # gone before the kill
    # b changed its role during the pin and back since: its pin fails, the look finds it as chosen
    with mock.patch.object(mg, "pin_victim", side_effect=lambda p: None if p.pid == b.pid else real_pin(p)):
        w = mg.kill_procs([live(a.pid), live(b.pid)], 2.0, ready=lambda: True)
    time.sleep(0.05)
    states = [mg._stat_fields(a.pid)[1], b.poll() is None]
    g = mg.kill_procs([live(a.pid), vc], 2.0, ready=lambda: True)
    real_same = mg._same_program
    calls = {}
    def same(p, now, signalled):
        calls[p.pid] = calls.get(p.pid, 0) + 1
        return False if p.pid == e.pid and calls[p.pid] > 1 else real_same(p, now, signalled)  # e changes right before its signal
    with mock.patch.object(mg, "_same_program", side_effect=same):
        v = mg.kill_procs([live(d.pid), live(e.pid)], 2.0, ready=lambda: True)
    time.sleep(0.05)
    out = [w.sent, w.withdrawn, w.unstopped] + states + [g.sent, g.confirmed, v.sent, v.confirmed, v.changed, mg._stat_fields(e.pid)[1]]
finally:
    for x in (a, b, d, e):
        x.kill(); x.wait()
print(json.dumps(out))`)).toEqual([0, true, true, 'S', true, 1, true, 1, false, true, 'S']);
  });

  it('a victim not pinned is no reason to withdraw once it is a zombie or its pid is another process now', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
a, z, r = (subprocess.Popen(["sleep", "60"]) for _ in range(3))
real_pin = mg.pin_victim
out = []
try:
    vz = live(z.pid)
    z.kill()
    while mg._stat_fields(z.pid)[1] != "Z":  # not reaped: a zombie
        time.sleep(0.01)
    reused = live(r.pid)._replace(start=live(r.pid).start - 1)  # the pid of a process that ended, now another one's
    for other in (vz, reused):
        x = subprocess.Popen(["sleep", "60"])
        with mock.patch.object(mg, "pin_victim", side_effect=lambda p: None if p.pid == other.pid else real_pin(p)):
            w = mg.kill_procs([live(x.pid), other], 2.0, ready=lambda: True)
        x.wait()
        out.append([w.sent, w.withdrawn])
finally:
    for x in (a, z, r):
        x.kill(); x.wait()
print(json.dumps(out))`)).toEqual([[1, false], [1, false]]);
  });

  it('a failure to look for processes started during the kill leaves it sent but unconfirmed, and the step records it', () => {
    expect(runIsolated<unknown>(`
import errno, subprocess
from unittest import mock
a = subprocess.Popen(["sleep", "60"])
def full(*_):
    raise OSError(errno.EMFILE, "Too many open files")
try:
    with mock.patch.object(mg, "_spawned_since", side_effect=full):
        w = mg.kill_procs([live(a.pid)], 2.0, ready=lambda: True)
    a.wait()
    out = [w.sent, w.confirmed, w.resumed]
finally:
    if a.poll() is None:
        a.kill(); a.wait()
env = Fake([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
env.result = mg.KillResult(1, False, 10.0, (proc("python", 17.0, start=YOUNG, pid=90, ppid=1),), 0, False, 0.0, False, False, True)
st = mg.State()
r = mg.step(cli(), env, st, 999999)
print(json.dumps(out + [r, len(st.kills), "resumed=1" in env.lines[-1]]))`)).toEqual([1, false, true, 'killed', 1, true]);
  });
  it('an unreadable process during the look for ones started during the kill leaves it unconfirmed', () => {
    expect(runIsolated<unknown>(`
import errno, subprocess
from unittest import mock
kid = subprocess.Popen(["sleep", "60"])
try:
    real_stat = mg._stat_fields
    real_list = os.listdir
    def fields(pid):
        if int(pid) == 999999:
            raise PermissionError(errno.EACCES, "hidden")
        return real_stat(pid)
    def listing(path):
        return real_list(path) + ["999999"] if path == "/proc" else real_list(path)
    with mock.patch.object(os, "listdir", side_effect=listing), \\
         mock.patch.object(mg, "_stat_fields", side_effect=fields):
        w = mg.kill_procs([live(kid.pid)], 2.0, ready=lambda: True)
    kid.wait()
    out = [w.sent, w.confirmed, w.resumed]
finally:
    if kid.poll() is None:
        kid.kill(); kid.wait()
print(json.dumps(out))`)).toEqual([1, false, true]);
  });

  it('a process that took the pid of a victim after the first stop counts as started from the victims', () => {
    expect(runIsolated<unknown>(`
import subprocess
x = subprocess.Popen(["sleep", "60"])
try:
    now = live(x.pid)
    guards = (live(os.getpid()),)
    reused = mg._spawned_since(now.start, [now._replace(start=now.start - 5)], guards)  # the victim of that pid had ended
    itself = mg._spawned_since(now.start, [now], guards)
finally:
    x.kill(); x.wait()
print(json.dumps([reused, itself]))`)).toEqual([true, false]);
  });

  it('a child started by the parent of a victim in its own cgroup counts as started from the victims', () => {
    expect(runIsolated<unknown>(`
import subprocess
x = subprocess.Popen(["sleep", "60"])
try:
    now = live(x.pid)
    me = live(os.getpid())
    victim = now._replace(pid=999999999, ppid=me.pid, cgroup="/job.scope")  # a child of this process, in another cgroup
    other = now._replace(pid=999999999, ppid=1, cgroup="/job.scope")
    out = [mg._spawned_since(now.start, [victim], (me._replace(cgroup=now.cgroup),)),
           mg._spawned_since(now.start, [other], (me._replace(cgroup=now.cgroup),))]
finally:
    x.kill(); x.wait()
print(json.dumps(out))`)).toEqual([true, false]);
  });

  it('a victim run again after an earlier one was killed gets no signal, and the kill stays unconfirmed', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
from unittest import mock
a = subprocess.Popen(["sleep", "60"])
b = subprocess.Popen(["sleep", "60"])
real = mg.signal.pidfd_send_signal
def first(fd, sig, *x):
    real(fd, sig, *x)
    if sig == signal.SIGKILL:  # a supervisor continues the second victim right after the first one's signal
        os.kill(b.pid, signal.SIGCONT)
        while mg._stat_fields(b.pid)[1] == "T":
            time.sleep(0.01)
try:
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=first):
        w = mg.kill_procs([live(a.pid), live(b.pid)], 2.0, ready=lambda: True)
    out = [w.sent, w.confirmed, w.resumed, [p.pid == a.pid for p in w.victims], b.poll() is None]
finally:
    for x in (a, b):
        x.kill(); x.wait()
print(json.dumps(out))`)).toEqual([1, false, true, [true], true]);
  });

  it('a child forked between the last read of a stopped victim and its kill leaves the kill unconfirmed', () => {
    expect(runIsolated<unknown>(`
import ctypes, signal, subprocess, time
from unittest import mock
ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER: the orphan of the killed victim comes back here
code = ("import signal, subprocess, time\\n"
        "def cont(*_):\\n    print(subprocess.Popen(['sleep', '60'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).pid, flush=True)\\n"
        "signal.signal(signal.SIGCONT, cont)\\nprint('up', flush=True)\\nwhile True:\\n    time.sleep(1)\\n")
a = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True)
b = subprocess.Popen(["sleep", "60"])
made = []
real = mg.signal.pidfd_send_signal
def late(fd, sig, *x):
    if sig == signal.SIGKILL and not made:  # the victim runs again after its last read, right before the signal
        os.kill(a.pid, signal.SIGCONT)
        made.append(int(a.stdout.readline()))
    real(fd, sig, *x)
try:
    a.stdout.readline()
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=late):
        w = mg.kill_procs([live(a.pid)], 2.0, guards=(live(os.getpid()),), ready=lambda: True)
    other = []
    def unrelated(fd, sig, *x):
        if sig == signal.SIGKILL and not other:  # a process started meanwhile by one that is no victim nor guard
            other.append(subprocess.Popen(["sleep", "60"]))
        real(fd, sig, *x)
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=unrelated):
        plain = mg.kill_procs([live(b.pid)], 2.0, ready=lambda: True)
    for x in other:
        x.kill(); x.wait()
    out = [w.sent, w.confirmed, w.resumed, plain.sent, plain.confirmed, plain.resumed]
finally:
    for x in (a, b):
        x.kill(); x.wait()
    made += [int(x) for x in a.stdout.read().split()]  # a child made by a later SIGCONT
    for pid in made:
        try:
            os.kill(pid, 9)
        except ProcessLookupError:
            pass
print(json.dumps(out))`)).toEqual([1, false, true, 1, true, false]);
  });

  it('a victim that does not stop withdraws the kill; a withdrawn kill continues the victims, but not one stopped before', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
from unittest import mock
a = subprocess.Popen(["sleep", "60"])
c = subprocess.Popen(["sleep", "60"])
try:
    os.kill(c.pid, signal.SIGSTOP)  # a job stopped in its shell
    while mg._stat_fields(c.pid)[1] != "T":
        time.sleep(0.01)
    real = mg.signal.pidfd_send_signal
    drop = lambda fd, sig, *x: None if sig == signal.SIGSTOP else real(fd, sig, *x)
    with mock.patch.object(mg.signal, "pidfd_send_signal", side_effect=drop):  # as one in uninterruptible sleep would
        u = mg.kill_procs([live(a.pid)], 1.0, ready=lambda: True)
    w = mg.kill_procs([live(a.pid), live(c.pid)], 1.0, ready=lambda: False)
    time.sleep(0.1)
    out = [u.sent, u.withdrawn, u.unstopped, w.sent, w.withdrawn, mg._stat_fields(a.pid)[1], mg._stat_fields(c.pid)[1]]
finally:
    for x in (a, c):
        x.kill(); x.wait()
env = Fake([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
env.result = mg.KillResult(0, False, 1000.0, (), 0, False, 0.0, True, True)
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps(out + [r, env.lines[-1].split()[0], "did not stop" in env.lines[-1]]))`)).toEqual([0, true, true, 0, true, 'S', 'T', 'recovered', 'RECHECK-NO-KILL', true]);
  });
  it('a pre-stopped victim that ran between the pre-signal stop-state read and our SIGSTOP is continued by a withdrawn kill', () => {
    expect(runIsolated<unknown>(`
import signal, subprocess, time
from unittest import mock
c = subprocess.Popen(["sleep", "60"])
try:
    os.kill(c.pid, signal.SIGSTOP)  # a job stopped in its shell
    while mg._stat_fields(c.pid)[1] != "T":
        time.sleep(0.01)
    real = mg._switches
    # a supervisor continued it between the read before our SIGSTOP and the SIGSTOP: it ran, and the stop the
    # withdrawal has to decide about is ours; the run shows in the context switches the fix reads
    before = real(c.pid)  # the switches before our SIGSTOP, the stop still the job control's
    after = before + ("ran",)  # one switch more: the victim ran after that read
    calls = {"c": 0}
    def switches(pid):
        if pid == c.pid:
            calls["c"] += 1
            return before if calls["c"] == 1 else after  # the read before our SIGSTOP, then it has run
        return real(pid)
    with mock.patch.object(mg, "_switches", side_effect=switches):
        w = mg.kill_procs([live(c.pid)], 1.0, ready=lambda: False)
    time.sleep(0.1)
    state = "T"
    end = time.monotonic() + 2.0
    while state == "T" and time.monotonic() < end:
        state = mg._stat_fields(c.pid)[1]
        time.sleep(0.01)
    out = [w.sent, w.withdrawn, state != "T"]
finally:
    c.kill(); c.wait()
print(json.dumps(out))`)).toEqual([0, true, true]);
  });

  it('a victim whose entry resolves elsewhere in the look after the pinning sends no signal', () => {
    expect(runIsolated<unknown>(`
root = proc("python", 17.0, start=YOUNG, pid=88, ppid=1, script="/home/ops/work/job.py")
class P(Fake):
    def kill(self, victims, wait_s, guards=(), ready=None):
        self.procs = [root._replace(script="/home/ops/other/job.py")]  # a chdir moved its relative entry
        return Fake.kill(self, victims, wait_s, guards, ready)
env = P([root], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, env.lines[-1].split()[0]]))`)).toEqual(['recovered', 'RECHECK-NO-KILL']);
  });

  it('the kill line records the look that approved the signal, not the one before the pinning', () => {
    expect(runIsolated<unknown>(`
state = {"m": 3.0}
class P(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", state["m"], start=YOUNG, pid=87, ppid=1)], 0
    def kill(self, victims, wait_s, guards=(), ready=None):
        state["m"] = 17.0  # the tree grew during the pinning
        self.mem = meminfo(6.0)
        return Fake.kill(self, victims, wait_s, guards, ready)
env = P([], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
f = dict(x.split("=", 1) for x in env.lines[-1].split()[1:] if "=" in x)
print(json.dumps([r, env.lines[-1].split()[0], f["mem_mib"], f["avail_percent"]]))`)).toEqual(['killed', 'KILLED-CONFIRMED', '17408', '6.0']);
  });

  it('a victim whose role changed before it was stopped withdraws the kill, so its sibling is not killed under a confirmation', () => {
    expect(runIsolated<unknown>(`
root = proc("python", 17.0, start=YOUNG, pid=88, ppid=1)
child = proc("python", 4.0, start=YOUNG, pid=89, ppid=88)
class P(Fake):
    def kill(self, victims, wait_s, guards=(), ready=None):
        self.procs = [root, child._replace(argv_hash=7)]  # an exec of the child: it is neither pinned nor stopped
        return Fake.kill(self, victims, wait_s, guards, ready)
env = P([root, child], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, env.lines[-1].split()[0]]))`)).toEqual(['recovered', 'RECHECK-NO-KILL']);
  });

  it('the kill line describes the largest member of the look that approved the signal', () => {
    expect(runIsolated<unknown>(`
state = {"big": 82}
class P(Fake):
    def collect(self, cfg, fresh=False):
        return ([proc("python", 1.0, start=YOUNG, pid=81, ppid=1)] + [proc("python", 16.0 if pid == state["big"] else 1.0, start=YOUNG, pid=pid, ppid=81) for pid in (82, 83)], 0)
    def kill(self, victims, wait_s, guards=(), ready=None):
        state["big"] = 83  # the memory moved to the other member during the pinning
        return Fake.kill(self, victims, wait_s, guards, ready)
env = P([], meminfo(10.0))
env.described = {82: ("/home/ops/a", "was_x82.py"), 83: ("/home/ops/a", "now_x83.py")}
r = mg.step(cli(), env, mg.State(), 999999)
line = env.lines[-1]
print(json.dumps([r, line.split()[0], "now_x83.py" in line, "was_x82.py" in line]))`)).toEqual(['killed', 'KILLED-CONFIRMED', true, false]);
  });

  it('a stop while the victims are pinned ends the kill with no signal', () => {
    expect(runIsolated<unknown>(`
import subprocess
from unittest import mock
a = subprocess.Popen(["sleep", "60"])
b = subprocess.Popen(["sleep", "60"])
r, wfd = os.pipe()
try:
    victims = [live(a.pid), live(b.pid)]
    real = mg.pin_victim
    pinned = []
    def then_stop(p):
        pinned.append(p.pid)
        fd = real(p)
        os.write(wfd, b"x")  # the stop arrives during the first pin
        return fd
    with mock.patch.object(mg, "pin_victim", side_effect=then_stop):
        w = mg.kill_procs(victims, 1.0, r)
    alive = [a.poll() is None, b.poll() is None]
finally:
    for x in (a, b):
        x.kill(); x.wait()
class S(Fake):
    def kill(self, victims, wait_s, guards=(), ready=None):
        st.stopping = True
        return mg.KillResult(0, False, 1.0, ())
env = S([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
st = mg.State()
res = mg.step(cli(), env, st, 999999)
print(json.dumps([w.sent, len(pinned), alive, res, env.lines[-1].split()[0]]))`)).toEqual([0, 1, [true, true], 'stopped', 'STOP-NO-KILL']);
  });

  it('a root shell spared is read like an ancestor during the kill, a root among the victims is not', () => {
    expect(runIsolated<unknown>(`
seen = []
class P(Fake):
    def kill(self, victims, wait_s, guards=(), ready=None):
        seen.append(([p.pid for p in victims], [g.pid for g in guards]))
        return Fake.kill(self, victims, wait_s, guards, ready)
root = proc("bash", 0.01, start=YOUNG, pid=95, ppid=1)
work = proc("python", 17.0, start=YOUNG, pid=96, ppid=95)
mg.step(cli(), P([root, work], meminfo(10.0)), mg.State(), 999999)
mg.step(cli(), P([root._replace(runs_script=True), work], meminfo(10.0)), mg.State(), 999999)
print(json.dumps(seen))`)).toEqual([[[96], [95]], [[96, 95], []]]);
  });

  it('a kill that spared a root shell is not confirmed: its trap may start a replacement any time after', () => {
    expect(runIsolated<unknown>(`
out = []
for root in (proc("bash", 0.01, start=YOUNG, pid=95, ppid=1), proc("bash", 0.01, start=YOUNG, pid=95, ppid=1)._replace(runs_script=True)):
    env = Fake([root, proc("python", 17.0, start=YOUNG, pid=96, ppid=95)], meminfo(10.0))
    st = mg.State()
    mg.step(cli(), env, st, 999999)
    out.append([env.lines[-1].split()[0], "spared_root=1" in env.lines[-1], (96, YOUNG) in st.skipped_until])
print(json.dumps(out))`)).toEqual([['KILLED-NOT-CONFIRMED', true, true], ['KILLED-CONFIRMED', false, false]]);
  });

  it('a kill under ancestors that end at a process the scan did not read is not confirmed: an orphan may go to it', () => {
    expect(runIsolated<unknown>(`
out = []
for ppid in (1, 77):  # 77: a subreaper whose read failed, so the scan has no entry for it
    env = Fake([proc("bash", 0.01, start=YOUNG, pid=95, ppid=ppid, cgroup=SESSION)._replace(runs_script=True), proc("python", 17.0, start=YOUNG, pid=96, ppid=95)], meminfo(10.0))
    st = mg.State()
    mg.step(cli(), env, st, 999999)
    out.append([env.lines[-1].split()[0], "ancestry_gap=1" in env.lines[-1], (96, YOUNG) in st.skipped_until])
print(json.dumps(out))`)).toEqual([['KILLED-CONFIRMED', false, false], ['KILLED-NOT-CONFIRMED', true, true]]);
  });
  it('a scan that hid a process from a look that decided or approved the kill leaves it unconfirmed', () => {
    expect(runIsolated<unknown>(`
root = proc("python", 17.0, start=YOUNG, pid=90, ppid=1)
class H(Fake):
    def __init__(self, procs, mem, marks):
        Fake.__init__(self, procs, mem)
        self.marks = list(marks)  # hidden processes per scan: first look, second look, the look after the pinning
    def collect(self, cfg, fresh=False):
        self.collect_calls += 1
        return list(self.procs), self.marks.pop(0) if self.marks else 0
out = []
for marks in ([0, 0, 0], [0, 1, 0], [0, 0, 2]):
    env = H([root], meminfo(10.0), marks)
    r = mg.step(cli(), env, mg.State(), 999999)
    out.append([r, env.lines[-1].split()[0], "incomplete_scan=1" in env.lines[-1], "incomplete_scan=2" in env.lines[-1]])
print(json.dumps(out))`)).toEqual([
      ['killed', 'KILLED-CONFIRMED', false, false],
      ['killed', 'KILLED-NOT-CONFIRMED', true, false],
      ['killed', 'KILLED-NOT-CONFIRMED', false, true],
    ]);
  });

  it('a pressure still high after the pinning lets the kill go on', () => {
    expect(runIsolated<unknown>(`
env = Fake([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, env.lines[-1].split()[0]]))`)).toEqual(['killed', 'KILLED-CONFIRMED']);
  });

  it('a victim whose parent exited by itself after the pinning gets no signal, one whose parent the batch signalled does', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
code = "import subprocess, sys, time; c = subprocess.Popen(['sleep', '60']); print(c.pid, flush=True); sys.stdin.readline()"
d = subprocess.Popen([sys.executable, "-c", code], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
child = int(d.stdout.readline())
try:
    victims = [live(child)]
    real = mg.pin_victim
    def then_exit(p):
        fd = real(p)
        d.stdin.write("x\\n"); d.stdin.flush(); d.wait()  # the parent ends by itself, its child goes to pid 1
        deadline = time.monotonic() + 10
        while mg._stat_fields(child)[2] == d.pid and time.monotonic() < deadline:
            time.sleep(0.05)
        return fd
    with mock.patch.object(mg, "pin_victim", side_effect=then_exit):
        w = mg.kill_procs(victims, 1.0)
    alive = mg._stat_fields(child)[1] != "Z"
finally:
    if d.poll() is None:
        d.kill(); d.wait()
    try:
        os.kill(child, 9)
    except ProcessLookupError:
        pass
print(json.dumps([w.sent, alive]))`)).toEqual([0, true]);
  });

  it('the confirmation wait starts after the last signal', () => {
    expect(runIsolated<unknown>(`
import subprocess, time
from unittest import mock
k = subprocess.Popen(["sleep", "60"])
try:
    real = mg.pin_victim
    def slow(p):
        fd = real(p)
        time.sleep(0.6)  # the pinning takes longer than the whole wait
        return fd
    with mock.patch.object(mg, "pin_victim", side_effect=slow):
        w = mg.kill_procs([live(k.pid)], 0.5)
finally:
    if k.poll() is None:
        k.kill()
    k.wait()
print(json.dumps([w.sent, w.confirmed]))`)).toEqual([1, true]);
  });

  it('Bun takes the rest of a -c word as its configuration file, so eval letters in it are no eval', () => {
    expect(runIsolated<unknown>(`
out = [mg.script_arg(["bun", "-cep", "/opt/x/cli.js"], "/", "/usr/bin/bun", "bun"),
       mg.script_arg(["bun", "-csettings", "/opt/x/cli.js"], "/", "/usr/bin/bun", "bun"),
       mg.script_arg(["bun", "-e", "/opt/x/cli.js"], "/", "/usr/bin/bun", "bun")]
print(json.dumps(out))`)).toEqual(['/opt/x/cli.js', '/opt/x/cli.js', '']);
  });

  it('a relative file: URL entry is resolved against the launch directory as well', () => {
    expect(runIsolated<unknown>(`
import subprocess, tempfile
cfg = cli()
with tempfile.TemporaryDirectory() as d:
    pkg = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code")
    os.makedirs(pkg)
    s = subprocess.Popen(["sleep", "60"], cwd=d, env=dict(os.environ, PWD=pkg))
    try:
        import time
        deadline = time.monotonic() + 10
        # until exec the child has its parent's environment, which has no PWD of pkg; PWD=pkg means the new one is read
        while f"PWD={pkg}" not in mg._read(f"/proc/{s.pid}/environ").split("\\0") and time.monotonic() < deadline:
            time.sleep(0.01)
        argv = ["node", "--entry-url", "--", "file:cli.js"]
        lc = mg.launch_cwd(s.pid, argv)
        files = mg.file_args(argv, d, tuple(cfg.protected_exe_markers), lc)
        out = [lc == pkg, os.path.join(pkg, "cli.js") in files, mg.launch_cwd(s.pid, ["node", "--entry-url", "file:///opt/x/cli.js"])]
    finally:
        s.kill(); s.wait()
print(json.dumps(out))`)).toEqual([true, true, '']);
  });

  it('a step whose ancestor changed before the signal logs that and kills nothing', () => {
    expect(runIsolated<unknown>(`
env = Fake([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
env.result = mg.KillResult(0, False, 1.0, (), 0, True)
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, [l.split()[0] for l in env.lines]]))`)).toEqual(['no_kill', ['NO-KILL-ROLE-CHANGED']]);
  });

  it('a zero wait confirms nothing though the signal went out', () => {
    expect(runIsolated<string>(`
import subprocess
d = subprocess.Popen(["sleep", "60"])
try:
    p = live(d.pid)
    w = mg.kill_procs([p], 0.0)
    code = d.wait(timeout=5)
finally:
    if d.poll() is None:
        d.kill(); d.wait()
print(json.dumps([w.sent == 1, w.confirmed is False, code == -9]))`)).toEqual([true, true, true]);
  });
});
pyDescribe('zombie leader', () => {
  it('a zombie leader with live threads keeps its memory visible through a thread status', () => {
    expect(runJson<string>(`
import subprocess, time, ctypes
code = "import ctypes, threading, time\\n"
code += "b = bytearray(120*1024*1024)\\n"
code += "for i in range(0, len(b), 4096): b[i] = 1\\n"
code += "threading.Thread(target=lambda: time.sleep(30)).start()\\n"
code += "ctypes.CDLL(None).pthread_exit(None)\\n"
d = subprocess.Popen([sys.executable, "-I", "-c", code])
try:
    state = None
    for _ in range(100):
        time.sleep(0.05)
        if mg._stat_fields(d.pid)[1] == "Z":
            state = mg._stat_fields(d.pid)[1]
            break
    z_rss = mg._stat_fields(d.pid)[5]
    cfg = cli()
    mem = {p.pid: p for p in mg.collect_procs({}, mg.System().now(), cfg)[0]}[d.pid].mem_kib
finally:
    if d.poll() is None:
        d.kill(); d.wait()
print(json.dumps([state == "Z", z_rss == 0, mem >= 100 * KIB]))`)).toEqual([true, true, true]);
  });

  it('a zombie leader with live threads is still there: a victim of it skipped at its signal leaves the kill unconfirmed', () => {
    expect(runJson<unknown>(`
import subprocess, time
from unittest import mock
code = "import ctypes, threading, time\\n"
code += "threading.Thread(target=lambda: time.sleep(30)).start()\\n"
code += "ctypes.CDLL(None).pthread_exit(None)\\n"
d = subprocess.Popen([sys.executable, "-I", "-c", code])
s = subprocess.Popen(["sleep", "60"])
try:
    while mg._stat_fields(d.pid)[1] != "Z":
        time.sleep(0.01)
    vd = live(d.pid)
    there = mg._still_there(vd)
    real_same = mg._same_program
    calls = []
    def same(p, now, signalled):
        if p.pid == d.pid:
            calls.append(1)
            if len(calls) > 1:
                return False  # its role read right before its signal: another one than chosen (its parent exited)
        return real_same(p, now, signalled)
    with mock.patch.object(mg, "_same_program", side_effect=same):
        w = mg.kill_procs([live(s.pid), vd], 2.0, ready=lambda: True)
finally:
    for x in (d, s):
        x.kill(); x.wait()
print(json.dumps([there, w.sent, w.confirmed, w.changed]))`)).toEqual([true, 1, false, true]);
  });
});

pyDescribe('process description', () => {
  it('the script name only when an argument is an existing file, without secrets from the command line', () => {
    expect(runJson<string>(`
import subprocess, time, tempfile
with tempfile.TemporaryDirectory() as d:
    with open(os.path.join(d, "some_test.py"), "w") as f:
        f.write("import time\\ntime.sleep(30)\\n")
    p1 = subprocess.Popen([sys.executable, "-I", os.path.join(d, "some_test.py"), "--token=abc", "https://u:p@host/x", "KEY=zzz", "missing_file.py"], cwd=d)
    try:
        time.sleep(0.3)
        cwd, script = mg.describe_proc(p1.pid)
        check = [cwd == os.path.realpath(d), script == "some_test.py"]
    finally:
        p1.kill(); p1.wait()
    p2 = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(30)"], cwd=d)
    try:
        time.sleep(0.3)
        script2 = mg.describe_proc(p2.pid)[1]
    finally:
        p2.kill(); p2.wait()
print(json.dumps(check + [script2 == ""]))`)).toEqual([true, true, true]);
  });

  it('a native program with a positional word that is no file is described without it', () => {
    expect(runJson<string>(`
import subprocess, time, tempfile
with tempfile.TemporaryDirectory() as d:
    p = subprocess.Popen(["sleep", "60"], cwd=d)
    try:
        time.sleep(0.3)
        script = mg.describe_proc(p.pid)[1]
    finally:
        p.kill(); p.wait()
print(json.dumps(script))`)).toBe('');
  });

  it('an existing file with = in its name is the script name', () => {
    expect(runJson<string>(`
import subprocess, time, tempfile
with tempfile.TemporaryDirectory() as d:
    with open(os.path.join(d, "a=b.py"), "w") as f:
        f.write("setTimeout(() => {}, 30000)\\n")
    with open(os.path.join(d, "-flag.py"), "w") as f:
        f.write("x")
    os.mkdir(os.path.join(d, "https:"))
    with open(os.path.join(d, "https:", "x"), "w") as f:
        f.write("x")
    p = subprocess.Popen([${JSON.stringify(process.execPath)}, "a=b.py", "-flag.py", "https://x", "KEY=zzz"], cwd=d)
    try:
        time.sleep(0.3)
        script = mg.describe_proc(p.pid)[1]
    finally:
        p.kill(); p.wait()
print(json.dumps(script))`)).toBe('a=b.py');
  });

  it('the kill line of a step holds no command line, only the script name', () => {
    expect(runJson<string>(`
env = Fake([proc("python", 3.0, start=YOUNG, pid=181, ppid=1)], meminfo(10.0))
env.described = {181: ("/home/ops/other", "script.py")}
st = mg.State()
mg.step(cli(), env, st, 999999)
line = env.lines[0]
print(json.dumps(["--token" in line, 'script="script.py"' in line]))`)).toEqual([false, true]);
  });
});
pyDescribe('script arguments', () => {
  it('interpreter option values are skipped: the launcher wins over the loaded file', () => {
    expect(runJson<string>(`
import tempfile
with tempfile.TemporaryDirectory() as d:
    shim = os.path.join(d, "claude")
    with open(shim, "w") as f: f.write("#!/usr/bin/env node\\n")
    preload = os.path.join(d, "preload.js")
    with open(preload, "w") as f: f.write("// preload\\n")
    envfile = os.path.join(d, ".env")
    with open(envfile, "w") as f: f.write("X=1\\n")
    node = os.path.join(d, "node")
    out = []
    for argv in (
        [node, "--require", preload, shim],
        [node, "-r", preload, shim],
        [node, "--import", preload, shim],
        [node, "--env-file", envfile, shim],
        [node, "--env-file-if-exists", envfile, shim],
        [node, "--openssl-config", envfile, shim],
        [node, "--redirect-warnings", envfile, shim],
        [node, "--experimental-config-file", envfile, shim],
        [node, "--loader", preload, shim],
        [node, "--experimental-loader", preload, shim],
        [node, "--preload", preload, shim],
        [node, "--require=" + preload, shim],
        [node, shim],
    ):
        out.append(os.path.basename(mg.script_arg(argv, d)))
print(json.dumps(out))`)).toEqual(Array(13).fill("claude"));
  });

  it('a launcher given as a file URL, plain or percent-encoded, is a session main', () => {
    expect(runJson<unknown>(`
import tempfile, urllib.parse
d = tempfile.mkdtemp()
pkg = os.path.join(d, "node modules", "@anthropic-ai", "claude-code")
os.makedirs(pkg)
launcher = os.path.join(pkg, "cli.js")
open(launcher, "w").close()
cfg = cli()
out = []
for url in ("file://" + launcher, "file://" + urllib.parse.quote(launcher), "file://localhost" + launcher, "file:" + launcher, "FILE://" + launcher, "File://LOCALHOST" + launcher, "file://otherhost" + launcher):
    argv = ["/usr/bin/node", "--entry-url", url]
    p = proc("node", 3.0, exe="/usr/bin/node", script=mg.script_arg(argv, d))._replace(files=mg.file_args(argv, d))
    out.append(mg.session_main_script(p, cfg))
print(json.dumps(out))`)).toEqual([true, true, true, true, true, true, false]);
  });

  it('a launcher that was unlinked while its main runs still protects it', () => {
    expect(runJson<unknown>(`
import tempfile
d = tempfile.mkdtemp()
gone = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code", "cli.js")
argv = ["/usr/bin/node", gone]
p = proc("node", 3.0, exe="/usr/bin/node", script=mg.script_arg(argv, d))._replace(files=mg.file_args(argv, d))
word = proc("python", 3.0, script="")._replace(files=mg.file_args(["/usr/bin/python3", "claude"], d))
print(json.dumps([os.path.exists(gone), mg.session_main_script(p, cli()), word.files]))`)).toEqual([false, true, []]);
  });

  it('a launcher under a directory with = in its name, and a bare relative launcher that was unlinked, still protect their main', () => {
    expect(runJson<unknown>(`
import tempfile
d = tempfile.mkdtemp()
eq = os.path.join(d, "a=b", "node_modules", "@anthropic-ai", "claude-code")
os.makedirs(eq)
launcher = os.path.join(eq, "cli.js")
open(launcher, "w").close()
cfg = cli()
markers = tuple(cfg.protected_exe_markers)
def main(argv, cwd):
    return proc("node", 3.0, exe="/usr/bin/node", script=mg.script_arg(argv, cwd))._replace(files=mg.file_args(argv, cwd, markers))
gone_dir = os.path.join(d, "x", "node_modules", "@anthropic-ai", "claude-code")
plain = os.path.join(d, "work")
os.makedirs(plain)
print(json.dumps([
    mg.session_main_script(main(["/usr/bin/node", launcher], d), cfg),
    mg.session_main_script(main(["/usr/bin/node", "cli.js"], gone_dir), cfg),
    mg.session_main_script(main(["/usr/bin/node", "cli.js"], plain), cfg),
]))`)).toEqual([true, true, false]);
  });

  it('a malformed file URL is no path and does not drop the process from the scan', () => {
    expect(runJson<unknown>(`
from unittest import mock
bodies = {"oom_score_adj": "100\\n", "cgroup": "0::/claude.slice/x.scope\\n", "cmdline": "python\\0file://[\\0", "statm": "0 10 0 0 0 0 0\\n"}
with mock.patch.object(os, "listdir", return_value=["4242"]), \\
     mock.patch.object(mg, "_stat_fields", return_value=("python", "S", 1, 5, 1 << 20, 10)), \\
     mock.patch.object(mg, "_read", side_effect=lambda path: bodies[path.rsplit("/", 1)[1]]), \\
     mock.patch.object(os, "readlink", return_value="/usr/bin/python3.13"):
    procs, _inc = mg.collect_procs({}, 0.0, cli())
print(json.dumps([len(procs), mg.file_args(["python", "file://["], "/")]))`)).toEqual([1, []]);
  });

  it('a launcher path longer than 255 characters is read, the limit is one of each component', () => {
    expect(runJson<unknown>(`
import tempfile
d = tempfile.mkdtemp()
deep = os.path.join(d, *(["n" * 60] * 5), "node_modules", "@anthropic-ai", "claude-code")
os.makedirs(deep)
launcher = os.path.join(deep, "cli.js")
open(launcher, "w").close()
argv = ["/usr/bin/node", launcher]
p = proc("node", 3.0, exe="/usr/bin/node", script=mg.script_arg(argv, d))._replace(files=mg.file_args(argv, d))
print(json.dumps([len(launcher) > 255, mg.session_main_script(p, cli())]))`)).toEqual([true, true]);
  });

  it('a launcher behind an option the list does not know is still a session main: every file argument is looked at', () => {
    expect(runJson<unknown>(`
import tempfile
d = tempfile.mkdtemp()
pkg = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code")
os.makedirs(pkg)
launcher = os.path.join(pkg, "cli.js")
conf = os.path.join(d, "conf.json")
for f in (launcher, conf): open(f, "w").close()
argv = ["/usr/bin/node", "--a-future-option", conf, launcher]
files = mg.file_args(argv, d)
cfg = cli()
p = proc("node", 3.0, exe="/usr/bin/node", script=mg.script_arg(argv, d))._replace(files=files)
plain = proc("node", 3.0, exe="/usr/bin/node", script=conf)._replace(files=(conf,))
print(json.dumps([os.path.basename(p.script), mg.session_main_script(p, cfg), mg.session_main_script(plain, cfg)]))`)).toEqual(['conf.json', true, false]);
  });

  it('a main started with --require keeps its recognition (a real child of the test)', () => {
    expect(runJson<string>(`
import subprocess, time, tempfile
with tempfile.TemporaryDirectory() as d:
    shim = os.path.join(d, "claude")
    with open(shim, "w") as f: f.write("setTimeout(() => {}, 30000)\\n")
    preload = os.path.join(d, "preload.js")
    with open(preload, "w") as f: f.write("//\\n")
    p = subprocess.Popen([${JSON.stringify(process.execPath)}, "--require", preload, shim], cwd=d)
    try:
        time.sleep(0.3)
        script = mg.describe_proc(p.pid)[1]
    finally:
        p.kill(); p.wait()
print(json.dumps(script == "claude"))`)).toBe(true);
  });

  it('a relative script argument with an unreadable working directory resolves to nothing', () => {
    expect(runJson<string>(`
import tempfile
with tempfile.TemporaryDirectory() as w:
    with open(os.path.join(w, "claude"), "w") as f: f.write("x")
    with open(os.path.join(w, "entry.js"), "w") as f: f.write("x")
    r = [
        mg.script_arg(["/usr/bin/node", "./claude"], ""),
        mg.script_arg(["/usr/bin/node", os.path.join(w, "entry.js"), "./claude"], ""),
        mg.script_arg(["/usr/bin/node", "./claude"], w),
    ]
    initial = os.getcwd()
    os.chdir(w)
    fourth = mg.script_arg(["/usr/bin/node", "./claude"], "")
    os.chdir(initial)
    print(json.dumps([r[0] == "", r[1] == os.path.join(w, "entry.js"), r[2] == os.path.join(w, "claude"), fourth == ""]))`)).toEqual([true, true, true, true]);
  });
});
pyDescribe('platform and configuration', () => {
  it('a platform that is not Linux gets one readable message and exit 2', () => {
    expect(runJson<string>(`
import sys as _sys
old = _sys.platform
_sys.platform = "darwin"
try:
    p = mg.platform_problem()
finally:
    _sys.platform = old
print(json.dumps([p is not None, "cgroup v2" in p, "nothing is watched" in p]))`)).toEqual([true, true, true]);
  });

  it('a host without the unified hierarchy gets the message and exit 2 via main', () => {
    expect(runJson<string>(`
from unittest import mock
import io, contextlib
def no_v2(path, *a, **kw):
    class F:
        def __enter__(self): return io.BytesIO(b"10:cpu:/docker\\n")
        def __exit__(self, *a): return None
    return F()
class Dead(mg.System):
    def now(self): raise OSError("no meminfo here")
with mock.patch("builtins.open", side_effect=no_v2), \\
     contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err:
    p = mg.platform_problem()
    code = mg.main(["--once"], system=Dead())
print(json.dumps([p is not None, code == 2, "cgroup v2" in err.getvalue()]))`)).toEqual([true, true, true]);
  });

  it('a stop signal during a one-shot kill continues the victims it stopped instead of ending the guard at once', () => {
    expect(runJson<unknown>(`
import io, contextlib, signal, subprocess
kid = subprocess.Popen(["sleep", "60"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
class Once(Fake):
    def kill(self, victims, wait_s, guards=(), ready=None):
        # the stop arrives while the victims are held stopped and the pressure is read again
        return mg.kill_procs([live(kid.pid)], 1.0, self.wake_r, ready=lambda: os.kill(os.getpid(), signal.SIGTERM) or True)
env = Once([proc("python", 17.0, start=YOUNG, pid=90, ppid=1)], meminfo(10.0))
try:
    with contextlib.redirect_stderr(io.StringIO()):
        code = mg.main(["--once"], system=env)
    out = [code, env.lines[-1], kid.poll() is None, mg._stat_fields(kid.pid)[1] != "T", signal.getsignal(signal.SIGTERM) == signal.SIG_DFL]
finally:
    kid.kill(); kid.wait()
print(json.dumps(out))`)).toEqual([0, 'result=stopped', true, true, true]);
  });
  it('a stop requested while the third look reads a blocking filesystem ends the look and sends nothing', () => {
    expect(runJson<unknown>(`
import threading, time
root = proc("python", 17.0, start=YOUNG, pid=93, ppid=1)
st = mg.State()
class B(Fake):
    def collect(self, cfg, fresh=False):
        # the fresh collection of the look after the pinning (the third one) blocks on an unavailable filesystem;
        # the service asks to stop while it is blocked
        if self.collect_calls == 2:  # Fake.collect counts it: this call is the third look
            threading.Timer(0.1, lambda: setattr(st, "stopping", True)).start()
            time.sleep(0.3)
        return Fake.collect(self, cfg, fresh)
env = B([root], meminfo(10.0))
r = mg.step(cli(), env, st, 999999)
out = [r, env.lines[-1].split()[0], any("stop requested during the look after the pinning" in l for l in env.lines)]
print(json.dumps(out))`)).toEqual(['stopped', 'STOP-NO-KILL', true]);
  });
  it('a stop requested while the rollup pass of the look after the pinning reads the tree ends it before the description', () => {
    expect(runJson<unknown>(`
root = proc("python", 17.0, start=YOUNG, pid=93, ppid=1)
st = mg.State()
class D(Fake):
    def __init__(self, procs, mem):
        Fake.__init__(self, procs, mem)
        self.order = []
        self.in_third = False
        self.rollups_third = 0
    def describe(self, pid):
        self.order.append("describe")
        return Fake.describe(self, pid)
    def collect(self, cfg, fresh=False):
        third = self.collect_calls == 2  # two collects ran: this one is the fresh collection of the look after the pinning
        out = Fake.collect(self, cfg, fresh)
        if third:
            self.in_third = True
        return out
    def rollup(self, pid):
        if self.in_third:
            self.rollups_third += 1
            st.stopping = True  # the service asks to stop while the rollup pass walks the pinned tree
        return None
env = D([root], meminfo(10.0))
r = mg.step(cli(), env, st, 999999)
out = [r, env.rollups_third > 0, env.order.count("describe"), any(l.startswith("STOP-NO-KILL") for l in env.lines)]
print(json.dumps(out))`)).toEqual(['stopped', true, 1, true]);
  });

  it('a config document of the wrong kind ends with status 2 naming the key', () => {
    expect(runJson<string>(`
import tempfile, io, contextlib
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"min_candidate_mib": "big"}')
    name = f.name
a = mg.parse_args(["--config", name, "--once"])
out = io.StringIO(); err = io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    code = mg.main(["--config", name, "--once"])
import os as _os; _os.unlink(name)
print(json.dumps([code == 2, "min_candidate_mib" in err.getvalue()]))`)).toEqual([true, true]);
  });

  it('an unknown key is a warning and its default stays in force', () => {
    expect(runJson<string>(`
import tempfile, io, contextlib
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"min_candidat_mib": 9000}')
    name = f.name
out = io.StringIO(); err = io.StringIO()
with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
    code = mg.main(["--once", "--config", name])
import os as _os; _os.unlink(name)
print(json.dumps([code == 0, "WARNING" in err.getvalue(), "unknown configuration key min_candidat_mib" in err.getvalue()]))`)).toEqual([true, true, true]);
  });

  it('the config file overrides defaults and the command line overrides the file', () => {
    expect(runJson<string>(`
import tempfile
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"min_candidate_mib": 512, "growth_threshold_percent": 15}')
    name = f.name
cfg = cli('--config', name, '--growth-threshold-percent', '25')
import os as _os; _os.unlink(name)
print(json.dumps([cfg.min_candidate_mib == 512, cfg.growth_threshold_percent == 25, cfg.zone_percent == 35.0]))`)).toEqual([true, true, true]);
  });
});

pyDescribe('golden: the earlyoom incident of the field logs', () => {
  const MEM = /mem avail:\s+(\d+) of (\d+) MiB \(\s*([\d.]+)%\), swap free:\s+(\d+) of\s+(\d+) MiB/;
  const KILL = /sending SIGTERM to process (\d+) uid \d+ "([^"]+)": oom_score -?\d+, VmRSS (\d+) MiB, cmdline "(.*)"/;
  const incident = (): { mems: string[][]; session: string[]; test: string[] } => {
    const text = readGolden('earlyoom-20261128.txt');
    const mems = [...text.matchAll(new RegExp(MEM.source, 'g'))].map((m) => m.slice(1));
    const kills = [...text.matchAll(new RegExp(KILL.source, 'g'))].map((m) => m.slice(1));
    expect(mems).toHaveLength(3);
    expect(kills).toHaveLength(3);
    const session = kills.find((k) => /^\d+(\.\d+)+$/.test(k[1]))!;
    const test = kills.find((k) => k[3].includes('unittest'))!;
    return { mems, session, test };
  };
  // the parsed log goes into the snippet as a JSON payload (ARGS[0]); the snippet rebuilds the processes and meminfo
  const payload = ({ mems, session, test, memIndex = 0, victimMem, victimPpid = -1 }: {
    memIndex?: number; victimMem?: string; victimPpid?: number;
  } & { mems: string[][]; session: string[]; test: string[] }) =>
    JSON.stringify({ mems, session, test, memIndex, victimMem, victimPpid });
  const state = `
load = json.loads(ARGS[0])
m = load["mems"][load["memIndex"]]
avail, total, swtot, swfree = int(m[0]) * KIB, int(m[1]) * KIB, int(m[3]) * KIB, int(m[4]) * KIB
s = load["session"]
main = mg.Proc(int(s[0]), 1, s[1], "/home/ops/.local/share/claude/versions/" + s[1], 0, int(s[2]) * KIB, SESSION, OLD)
v = load["test"]
vpid = int(v[0])
ppid = load.get("victimPpid", -1)
ppid = main.pid if ppid < 0 else ppid
vmem = int(load.get("victimMem") or v[2]) * KIB
victim = mg.Proc(vpid, ppid, v[1], v[3].split()[0], 100, vmem, SESSION, OLD)
env = Fake([], (avail, total - avail, swtot, swfree))
env.procs = [main, victim] if load["victimPpid"] != -2 else [main]
st = mg.State()
`;
  it('the source data: the session main is 2.1.332 at 568 MiB, the test is python at 17272 MiB', () => {
    const { session, test } = incident();
    expect([session[1], session[2]]).toEqual(['2.1.332', '568']);
    expect([test[1], test[2]]).toEqual(['python', '17272']);
  });

  it('the measure of the first snapshot is 7.72 percent with swap full', () => {
    const { mems } = incident();
    expect(mems[0][2]).toBe('7.72');
    expect([mems[0][3], mems[0][4]]).toEqual(['0', '4095']);
  });

  it('at the 07:59:18 state the dry run names the test tree, not the session', () => {
    const inc = incident();
    expect(runJson<string>(`${state}
cfg = cli('--dry-run', '--once')
r = mg.step(cfg, env, st, 1)
line = env.lines[0]
frags = ["DRY-RUN-WOULD-KILL", "pid=" + str(vpid), "ppid=" + str(main.pid), 'name="python"',
         'cwd="/home/ops/project-alpha"', 'cgroup="/claude.slice', "mem_mib=17272", "threshold=hard",
         "processes=1", "avail_mib=2341", "avail_percent=7.7"]
# no journal line names the session main as an end target: an end-action line carries the target pid right after the
# action word (tree_line), so " pid=<main pid> " with spaces on both sides can only mark the session main
print(json.dumps([r, env.killed, [f in line for f in frags],
                  not any(l.startswith(("DRY-RUN-WOULD-KILL", "DRY-RUN-OTHER-CANDIDATE", "KILLED-CONFIRMED",
                                        "KILLED-NOT-CONFIRMED", "NO-KILL-PROCESS-GONE"))
                          and " pid=" + str(main.pid) + " " in l for l in env.lines)]))`,
      [payload(inc)])).toEqual(['dry_run', [], Array(11).fill(true), true]);
  });

  it('without dry run the test tree dies with one signal and the session is not touched', () => {
    const inc = incident();
    expect(runJson<string>(`${state}
cfg = cli()
r = mg.step(cfg, env, st, 1)
line = env.lines[0]
print(json.dumps([r, env.killed, line.startswith("KILLED-CONFIRMED pid=" + str(vpid) + " ppid=" + str(main.pid) + ' name="python" '),
                  "mem_mib=17272 " in line, " threshold=hard " in line, "signals=1 after_ms=12" in line,
                  any("unittest" in l for l in env.lines)]))`,
      [payload(inc)])).toEqual(['killed', [[4117448]], true, true, true, true, false]);
  });

  it('the next journal events of 07:59:19 and 08:01:49 name the test tree with its ppid 1', () => {
    for (const [pid, memMib, availMib, totalMib, swapFreeMib, pct] of [
      [4117448, '17272', '1491', '30414', '0', '4.9'], [4130148, '17638', '2368', '29827', '21', '7.9']] as const) {
      expect(runJson<string>(`
victim = mg.Proc(${pid}, 1, "python", "/home/ops/project-alpha/worktrees/work-a/.venv/bin/python", 100, ${memMib} * KIB, SESSION, OLD)
env = Fake([], (${availMib} * KIB, ${totalMib} * KIB - ${availMib} * KIB, 4095 * KIB, ${swapFreeMib} * KIB))
env.procs = [victim]
st = mg.State()
cfg = cli('--dry-run', '--once')
r = mg.step(cfg, env, st, 1)
line = env.lines[0]
print(json.dumps([r, env.killed, line.startswith('DRY-RUN-WOULD-KILL pid=${pid} ppid=1 name="python" '),
                  "mem_mib=${memMib} " in line, "threshold=hard" in line,
                  "avail_mib=${availMib} " in line, "avail_percent=${pct}" in line]))`)).toEqual(['dry_run', [], true, true, true, true, true]);
    }
  });

  it('the session alone, however large, is never a candidate', () => {
    const inc = incident();
    expect(runJson<string>(`${state}
cfg = cli('--dry-run', '--once')
r = mg.step(cfg, env, st, 1)
print(json.dumps([r, env.killed, "no candidate" in env.lines[0]]))`,
      [payload({ ...inc, victimPpid: -2 })])).toEqual(['no_candidate', [], true]);
  });
});
pyDescribe('golden: the guard journal of the field logs', () => {
  const START = /start pid=(\d+) growth=(\d+) hard=(\d+) zone=(\d+) min_candidate_mib=(\d+) interval_s=([\d.]+) mode=(\w+)/;
  const NO_CANDIDATE = /memory below threshold \(available ([\d.]+) %\), no candidate/;
  const text = readGolden('memory-guard-20261128.txt');
  const startLine = START.exec(text)!.slice(1);
  const noCandidates = [...text.matchAll(new RegExp(NO_CANDIDATE.source, 'g'))].map((m) => m[1]);
  const percents = [18.6, 17.7, 19.8];

  it('the start line of the journal carries the defaults of the module', () => {
    expect(runJson<string>(`
cfg = cli()
print(json.dumps([cfg.growth_threshold_percent == ${startLine[1]}, cfg.hard_threshold_percent == ${startLine[2]},
                  cfg.zone_percent == ${startLine[3]}, cfg.min_candidate_mib == ${startLine[4]},
                  cfg.interval_s == ${startLine[5]}]))`)).toEqual(Array(5).fill(true));
  });

  it('the journal mode is the loop', () => {
    expect(startLine[6]).toBe('loop');
  });

  it('each no-candidate state of the journal produces the same line and nothing else', () => {
    expect(noCandidates).toEqual(['18.6', '17.7', '19.8']);
    for (const p of percents) {
      expect(runJson<string>(`
env = Fake([], meminfo(${p}))
st = mg.State()
r = mg.step(cli(), env, st, 1)
print(json.dumps([r, env.killed, env.lines == ["memory below threshold (available ${p} %), no candidate (earlyoom policy stays in force)"]]))`,
      )).toEqual(['no_candidate', [], true]);
    }
  });

  it('two lines of the journal are 30 s apart, the quiet window of the guard', () => {
    const hours = [...text.matchAll(/Nov 28 (\d\d:\d\d:\d\d)/g)].map((m) => m[1]);
    expect(hours).toContain('10:31:42');
    expect(hours).toContain('10:32:12');
    expect(runJson<string>(`
env = Fake([], meminfo(18.6))
st = mg.State()
mg.step(cli(), env, st, 1)
env.sleep(15)
mg.step(cli(), env, st, 1)
first = len(env.lines)
env.sleep(15)
mg.step(cli(), env, st, 1)
print(json.dumps([first, len(env.lines)]))`)).toEqual([1, 2]);
  });
});
pyDescribe('main modes', () => {
  it('once with a quiet host prints result=outside_zone and exits 0', () => {
    expect(runJson<string>(`
import io, contextlib
class Q(mg.System):
    def __init__(self):
        mg.System.__init__(self)
        self.t = 100.0; self.ticks = 100
        self.mem = meminfo(50.0)
        self.lines = []; self.errors = []; self.locked = False
    def now(self): return self.t
    def read_memory(self): return self.mem
    def uptime(self): return 1000.0
    def collect(self, cfg, fresh=False): return [], 0
    def write(self, x): self.lines.append(x)
    def write_error(self, x): self.errors.append(x)
    def lock_memory(self): self.locked = True
env = Q()
out = io.StringIO()
with contextlib.redirect_stdout(out):
    code = mg.main(['--once'], system=env)
print(json.dumps([code, any("result=outside_zone" in l for l in env.lines), env.locked is False]))`)).toEqual([0, true, true]);
  });

  it('once with a read error exits 1 and names the error', () => {
    expect(runJson<string>(`
import io, contextlib
class Dead(mg.System):
    def now(self): raise OSError("meminfo")
    def write(self, x): pass
    def write_error(self, x): self.errors.append(x)
    def __init__(self):
        mg.System.__init__(self)
        self.errors = []
env = Dead()
err = io.StringIO()
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
    code = mg.main(['--once'], system=env)
print(json.dumps([code, any("OSError" in e for e in env.errors)]))`)).toEqual([1, true]);
  });

  it('the loop runs after a kill with a 2 s pause, otherwise 0.5 s', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return [proc("python", 3.0, start=YOUNG, pid=161, ppid=1)], 0
env = Fake([], meminfo(10.0))
env.__class__ = G
st = mg.State()
code = mg.loop(cli(), env, st, 999999, max_steps=2)
print(json.dumps([code, env.slept[0] == 2.0, env.slept[1] == 0.5, env.killed == [[161]]]))`)).toEqual([0, true, true, true]);
  });

  it('a read error in the loop is survived and rate limited, 20 in a row give exit 3', () => {
    expect(runJson<string>(`
class Dead(mg.System):
    def __init__(self):
        mg.System.__init__(self)
        self.t = 100.0; self.ticks = 100
        self.errors = []; self.slept = []
    def now(self): return self.t
    def sleep(self, s): self.slept.append(s); self.t += s
    def read_memory(self): raise OSError("meminfo")
    def uptime(self): return 1000.0
    def write(self, x): pass
    def write_error(self, x): self.errors.append(x)
    def lock_memory(self): pass
env = Dead()
st = mg.State()
c1 = mg.loop(cli(), env, st, 1, max_steps=19)
rate = len(env.errors)
env2 = Dead()
st2 = mg.State()
c2 = mg.loop(cli(), env2, st2, 1, max_steps=100)
print(json.dumps([c1, rate, c2, len(env2.slept)]))`)).toEqual([0, 1, 3, 19]);
  });

  it('the loop locks memory while once does not, and dry run never signals', () => {
    expect(runJson<string>(`
import io, contextlib
locked = []
class L(mg.System):
    def __init__(self, mem):
        mg.System.__init__(self)
        self.mem = mem; self.t = 100.0; self.ticks = 100
        self.lines = []; self.errors = []; self.locked = False
    def now(self): return self.t
    def read_memory(self): return self.mem
    def uptime(self): return 1000.0
    def collect(self, cfg, fresh=False): return [], 0
    def write(self, x): self.lines.append(x)
    def write_error(self, x): self.errors.append(x)
    def lock_memory(self): self.locked = True
once_env = L(meminfo(50.0))
mg.main(['--once'], system=once_env)
from unittest import mock
loop_env = L(meminfo(50.0))
with mock.patch.object(mg, "loop", return_value=0) as loops:
    mg.main([], system=loop_env)
looped = bool(loops.called)
import itertools
class Kill(mg.System):
    def __init__(self):
        mg.System.__init__(self)
        self.t = 100.0; self.ticks = 100
        self.lines = []; self.errors = []; self.locked = False; self.killed = []
        self.mem = meminfo(5.0)
    def now(self): return self.t
    def read_memory(self): return self.mem
    def uptime(self): return 1000.0
    def collect(self, cfg, fresh=False): return [proc("python", 17.0, start=YOUNG, pid=171, ppid=1)], 0
    def kill(self, victims, w, guards=()):
        self.killed.append([p.pid for p in victims])
        return mg.KillResult(len(victims), True, 12.0)
    def describe(self, pid): return ("/home/ops/x", "")
    def write(self, x): self.lines.append(x)
    def write_error(self, x): self.errors.append(x)
    def lock_memory(self): self.locked = True
dry_env = Kill()
code = mg.main(['--once', '--dry-run'], system=dry_env)
print(json.dumps([once_env.locked is False, loop_env.locked, looped, dry_env.killed == [],
                  any("DRY-RUN-WOULD-KILL" in l for l in dry_env.lines)]))`)).toEqual([true, true, true, true, true]);
  });
});
pyDescribe('interpreter-run session main', () => {
  it('recognizes an interpreter-run session main by name, executable or script argument', () => {
    expect(runJson<string>(`
r = []
for n, e, s in [
    ("node", "/usr/bin/node", "/usr/local/bin/claude"),
    ("node", "/usr/bin/node", "/home/ops/.npm-global/lib/node_modules/@anthropic-ai/claude-code/cli.js"),
    ("bun", "/home/ops/.bun/bin/bun", "/home/ops/.bun/bin/claude"),
    ("node", "/usr/bin/node", "/home/ops/.npm-global/lib/node_modules/@anthropic-ai/claude-agent-sdk/vendor/claude-cli.js"),
    ("node", "/usr/bin/node", "/home/ops/.npm-global/lib/node_modules/@google/gemini-cli/bundle/gemini.js"),
    ("node", "/usr/bin/node", "/home/ops/.npm-global/bin/gemini"),
    ("node", "/usr/bin/node", "/home/ops/.npm-global/bin/codex"),
    ("codex-x86_64-u", "/home/ops/.npm-global/lib/node_modules/@openai/codex/bin/codex-x86_64-unknown-linux-musl", ""),
    ("opencode-linux-x64", "/home/ops/.npm-global/lib/node_modules/opencode-ai/bin/opencode-linux-x64", ""),
    ("claude", "/home/ops/.local/bin/claude", ""),
    ("node", "/usr/bin/node", "/home/ops/.npm-global/lib/node_modules/npm/bin/npx-cli.js"),
    ("python", "/usr/bin/python3.13", "test_x.py"),
]:
    r.append(bool(mg.session_main(proc(n, 0.4, adj=0, exe=e, script=s), cli())))
print(json.dumps(r))`)).toEqual(
      [true, true, true, true, true, true, true, true, true, true, false, false]);
  });

  it('an interpreter-run main in /claude.slice is not a member; the work stays a separate tree', () => {
    expect(runJson<string>(`
main = proc("node", 0.4, adj=0, exe="/usr/bin/node", script="/usr/local/bin/claude", pid=800, ppid=1)
mcp = proc("node", 0.5, adj=0, exe="/usr/bin/node", script="/home/ops/.npm-global/lib/node_modules/@modelcontextprotocol/server-a/dist/index.js", pid=801, ppid=800)
work = proc("python", 17.0, adj=0, start=YOUNG, pid=803, ppid=800)
cfg = cli()
trees = mg.build_trees([main, mcp, work], cfg)
print(json.dumps([bool(mg.is_member(main, cfg)), sorted(t.root.pid for t in trees) == [801, 803],
                  [p.pid for p in [t for t in trees if t.root.pid == 803][0].members] == [803],
                  mg.session_main(main, cfg)]))`)).toEqual([false, true, true, true]);
  });

  it('a work process under an interpreter-run main in /user.slice counts it as the session-main ancestor', () => {
    expect(runJson<string>(`
main = proc("node", 0.4, adj=0, exe="/usr/bin/node", script="/usr/local/bin/claude", pid=810, ppid=1, cgroup=HC)
work = proc("python", 17.0, adj=100, start=YOUNG, pid=811, ppid=810, cgroup=HC)
cfg = cli()
table = {810: main, 811: work}
trees = mg.build_trees([main, work], cfg)
print(json.dumps([bool(mg.is_member(work, cfg, procs=table)), sorted(t.root.pid for t in trees) == [811]]))`)).toEqual([true, true]);
  });

  it('an interpreter-run main whose relative entry resolves to the launcher from its start or --cwd directory is the ancestor after a chdir', () => {
    expect(runJson<string>(`
cfg = cli()
launcher = "/opt/pkg/node_modules/@anthropic-ai/claude-code"
started = mg.entry_scripts(["node", "cli.js"], "/home/ops", "/usr/bin/node", "node", launcher)
bun = mg.entry_scripts(["bun", "--cwd=" + launcher, "cli.js"], "/home/ops", "/usr/bin/bun", "bun", "")
same = mg.entry_scripts(["node", "cli.js"], launcher, "/usr/bin/node", "node", launcher)
main = proc("node", 0.4, adj=0, exe="/usr/bin/node", script="/home/ops/cli.js", pid=830, ppid=1, cgroup=HC)
work = proc("python", 17.0, adj=100, start=YOUNG, pid=831, ppid=830, cgroup=HC)
out = []
for entries in ((), started):
    m = main._replace(entries=entries)
    out.append(bool(mg.is_member(work, cfg, procs={830: m, 831: work})))
print(json.dumps([started, bun, same] + out))`)).toEqual([
      ['/opt/pkg/node_modules/@anthropic-ai/claude-code/cli.js'], ['/opt/pkg/node_modules/@anthropic-ai/claude-code/cli.js'], [], false, true]);
  });

  it('the scan reads the entry of a process resolved from the directory it started in as well', () => {
    expect(runJson<string>(`
import subprocess, tempfile, time
with tempfile.TemporaryDirectory() as d:
    with open(os.path.join(d, "job.py"), "w") as f:
        f.write("import os, time\\nos.chdir('/')\\nprint('moved', flush=True)\\ntime.sleep(30)\\n")
    x = subprocess.Popen([sys.executable, "job.py"], cwd=d, env={**os.environ, "PWD": d}, stdout=subprocess.PIPE, text=True)
    try:
        x.stdout.readline()
        p = {q.pid: q for q in mg.collect_procs({}, mg.System().now(), cli())[0]}[x.pid]
        out = [p.script, list(p.entries) == [os.path.join(d, "job.py")]]
    finally:
        x.kill(); x.wait()
print(json.dumps(out))`)).toEqual(['/job.py', true]);
  });

  it('a duration longer than a wait can take is refused', () => {
    expect(runJson<unknown>(`
out = []
for args in (("--pause-after-kill-s", "1e100"), ("--interval-s", "1e100"), ("--pause-after-kill-s", "3600")):
    try:
        cli(*args)
        out.append("ok")
    except (mg.ConfigError, SystemExit) as e:
        out.append("refused")
print(json.dumps(out))`)).toEqual(['refused', 'refused', 'ok']);
  });

  it('with session_main_ancestor_required false the interpreter-run main is still never a member', () => {
    expect(runJson<string>(`
import tempfile
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"session_main_ancestor_required": false}')
    name = f.name
cfg = cli('--config', name)
import os as _os
_os.unlink(name)
main = proc("node", 0.4, adj=100, exe="/usr/bin/node", script="/usr/local/bin/claude", pid=820, ppid=1, cgroup=HC)
work = proc("python", 17.0, adj=100, start=YOUNG, pid=821, ppid=820, cgroup=HC)
out = [
    bool(mg.is_member(main, cfg)),
    [p.pid for p in mg.build_trees([main, work], cfg)[0].members] == [821],
]
print(json.dumps(out))`)).toEqual([false, true]);
  });

  it('recognition lists are configuration: a marker or basename from the file protects the main', () => {
    expect(runJson<string>(`
import tempfile
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"protected_exe_markers": ["/my-runtime/"], "protected_exe_basenames": ["my-agent"]}')
    name = f.name
cfg = cli('--config', name)
import os as _os
_os.unlink(name)
out = [
    bool(mg.session_main(proc("node", 0.4, adj=0, exe="/opt/my-runtime/bin/node", script="/opt/my-runtime/start.js"), cfg)),
    bool(mg.session_main(proc("my-agent", 0.4, adj=0, exe="/opt/other/bin/my-agent"), cfg)),
]
print(json.dumps(out))`)).toEqual([true, true]);
  });

  it('the kill never includes the interpreter-run main process', () => {
    expect(runJson<string>(`
main = proc("node", 0.4, adj=0, exe="/usr/bin/node", script="/usr/local/bin/claude", pid=800, ppid=1)
mcp = proc("node", 0.5, adj=0, exe="/usr/bin/node", script="/home/ops/.npm-global/lib/node_modules/@modelcontextprotocol/server-a/dist/index.js", pid=801, ppid=800)
work = proc("python", 17.0, adj=0, start=YOUNG, pid=803, ppid=800)
env = Fake([main, mcp, work], meminfo(10.0))
st = mg.State()
r = mg.step(cli(), env, st, 999999)
line = env.lines[0]
print(json.dumps([r, env.killed == [[803]], " pid=800 " not in line]))`)).toEqual(['killed', true, true]);
  });
});
pyDescribe('session-main ancestor recognition', () => {
  it('a process that merely looks like the session main passes no membership to its children', () => {
    expect(runJson<string>(`
cfg = cli()
USER_SERVICE = "/user.slice/user-1000.slice/user@1000.service/app.slice/editor.service"
lookalikes = [
    ("python3", "/usr/bin/python3", "/home/ops/notes/claude"),
    ("python3", "/usr/bin/python3", "/home/ops/versions/2.1.0"),
    ("esbuild", "/usr/bin/esbuild", "/proj/node_modules/@openai/codex/README.md"),
]
out = []
for name, exe, file in lookalikes:
    lookalike = proc(name, 0.1, adj=100, pid=20, ppid=1, exe=exe, cgroup=USER_SERVICE, script=file)
    child = proc("node", 17.0, adj=100, pid=21, ppid=20, cgroup=USER_SERVICE, start=YOUNG, script="/proj/server.js")
    table = {20: lookalike, 21: child}
    out.append(bool(mg.is_member(child, cfg, procs=table)))
print(json.dumps(out))`)).toEqual([false, false, false]);
  });

  it('the children of a lookalike main are never a candidate, also below the hard threshold', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False): return ([
        proc("python3", 0.1, adj=100, pid=20, ppid=1, exe="/usr/bin/python3", cgroup=HC, script="/home/ops/notes/claude"),
        proc("node", 17.0, adj=100, pid=21, ppid=20, cgroup=HC, start=YOUNG, script="/proj/server.js"),
    ], 0)
env = Fake([], meminfo(10.0))
env.__class__ = G
st = mg.State()
r = mg.step(cli(), env, st, 999999)
print(json.dumps([r, env.killed]))`)).toEqual(['no_candidate', []]);
  });

  it('a real interpreter-run main still counts as the ancestor for its work', () => {
    expect(runJson<string>(`
cfg = cli()
out = []
for i, script in enumerate(("/usr/local/bin/claude", "/proj/node_modules/@openai/codex/vendor/entry.js", "/home/ops/versions/2.1.0")):
    main = proc("node", 0.4, adj=100, pid=30 + 2*i, ppid=1, exe="/usr/bin/node", cgroup=HC, script=script)
    work = proc("python", 17.0, adj=100, pid=31 + 2*i, ppid=30 + 2*i, cgroup=HC, start=YOUNG)
    table = {30 + 2*i: main, 31 + 2*i: work}
    out.append(bool(mg.is_member(work, cfg, procs=table)))
print(json.dumps(out))`)).toEqual([true, true, true]);
  });

  it('a node service with a later marker path argument shields itself but passes no membership to its children', () => {
    expect(runJson<unknown>(`
cfg = cli()
svc = proc("node", 0.4, adj=100, pid=50, ppid=1, exe="/usr/bin/node", cgroup=HC, script="/srv/app/server.js")._replace(
    files=("/srv/app/server.js", "/tmp/@anthropic-ai/claude-code/input"))
work = proc("python", 17.0, adj=100, pid=51, ppid=50, cgroup=HC, start=YOUNG)
table = {50: svc, 51: work}
print(json.dumps([mg.session_main(svc, cfg), bool(mg.is_member(work, cfg, procs=table))]))`)).toEqual([true, false]);
  });

  it('a node main whose entry path holds = still passes membership to its work', () => {
    expect(runJson<unknown>(`
import tempfile
cfg = cli()
with tempfile.TemporaryDirectory() as d:
    entry = os.path.join(d, "a=b", "node_modules", "@anthropic-ai", "claude-code", "cli.js")
    os.makedirs(os.path.dirname(entry))
    with open(entry, "w") as f: f.write("x")
    argv = ["/usr/bin/node", entry]
    main = proc("node", 0.4, adj=100, pid=60, ppid=1, exe="/usr/bin/node", cgroup=HC, script=mg.script_arg(argv, d))._replace(files=mg.file_args(argv, d))
    work = proc("python", 17.0, adj=100, pid=61, ppid=60, cgroup=HC, start=YOUNG)
    print(json.dumps(bool(mg.is_member(work, cfg, procs={60: main, 61: work}))))`)).toBe(true);
  });

  it('eval mode names no entry script, so a later marker path passes no membership', () => {
    expect(runJson<unknown>(`
import tempfile
cfg = cli()
with tempfile.TemporaryDirectory() as d:
    data = os.path.join(d, "@anthropic-ai", "claude-code", "input")
    os.makedirs(os.path.dirname(data))
    with open(data, "w") as f: f.write("x")
    out = []
    for opts in (["-e", "setInterval(() => 0, 1000)"], ["--eval=setInterval(() => 0, 1000)"], ["-pe", "1"], ["-c"], ["--print", "1"]):
        argv = ["/usr/bin/node", *opts, data]
        svc = proc("node", 0.4, adj=100, pid=62, ppid=1, exe="/usr/bin/node", cgroup=HC, script=mg.script_arg(argv, d))._replace(files=mg.file_args(argv, d))
        work = proc("python", 17.0, adj=100, pid=63, ppid=62, cgroup=HC, start=YOUNG)
        out.append([svc.script, bool(mg.is_member(work, cfg, procs={62: svc, 63: work}))])
    print(json.dumps(out))`)).toEqual([['', false], ['', false], ['', false], ['', false], ['', false]]);
  });

  it('the entry script is parsed per interpreter: stdin, the end of options, Bun -c and Node value options', () => {
    expect(runJson<unknown>(`
import tempfile
with tempfile.TemporaryDirectory() as d:
    main = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code", "cli.js")
    os.makedirs(os.path.dirname(main))
    data = os.path.join(d, "data", "@anthropic-ai", "claude-code", "input")
    os.makedirs(os.path.dirname(data))
    store = os.path.join(d, "store.db")
    conf = os.path.join(d, "bunfig.toml")
    for f in (main, data, store, conf):
        with open(f, "w") as h: h.write("x")
    cases = [
        ["/usr/bin/node", "-", data],
        ["/usr/bin/node", "--", "-", data],
        ["/usr/bin/node", "--", main],
        ["/usr/bin/node", "--localstorage-file", store, main],
        ["/usr/bin/node", "--test-global-setup", store, main],
        ["/usr/local/bin/bun", "-c=" + conf, main],
        ["/usr/local/bin/bun", "--config", main],
        ["/usr/local/bin/bun", "-e", "1", data],
        ["/usr/local/bin/bun", "--tsconfig-override", store, main],
        ["/usr/bin/node", "-c", data],
        ["/usr/bin/node", "--", "missing.js", data],
        ["/usr/bin/node", "missing.js", data],
        ["/usr/bin/node", "--", "file:cli.js", data],
        ["/usr/local/bin/bun", "run", main],
    ]
    print(json.dumps([os.path.relpath(mg.script_arg(a, d), d) if mg.script_arg(a, d) else "" for a in cases]))`)).toEqual([
      '', '', 'node_modules/@anthropic-ai/claude-code/cli.js',
      'node_modules/@anthropic-ai/claude-code/cli.js', 'node_modules/@anthropic-ai/claude-code/cli.js',
      'node_modules/@anthropic-ai/claude-code/cli.js', 'node_modules/@anthropic-ai/claude-code/cli.js', '',
      'node_modules/@anthropic-ai/claude-code/cli.js', '', 'missing.js', 'missing.js', 'cli.js',
      'node_modules/@anthropic-ai/claude-code/cli.js',
    ]);
  });

  it('a main whose launcher an upgrade unlinked keeps the ancestor role', () => {
    expect(runJson<unknown>(`
import tempfile
cfg = cli()
with tempfile.TemporaryDirectory() as d:
    gone = os.path.join(d, "lib", "node_modules", "@anthropic-ai", "claude-code", "cli.js")
    argv = ["/usr/bin/node", "--max-old-space-size=8192", gone, "--resume"]
    main = proc("node", 0.4, adj=100, pid=70, ppid=1, exe="/usr/bin/node", cgroup=HC, script=mg.script_arg(argv, d))._replace(files=mg.file_args(argv, d))
    work = proc("python", 17.0, adj=100, pid=71, ppid=70, cgroup=HC, start=YOUNG)
    print(json.dumps([main.script == gone, bool(mg.is_member(work, cfg, procs={70: main, 71: work}))]))`)).toEqual([true, true]);
  });

  it('Bun is told by its executable, so a symlinked runtime keeps its -c configuration and its entry', () => {
    expect(runJson<unknown>(`
import tempfile
cfg = cli()
with tempfile.TemporaryDirectory() as d:
    entry = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code", "cli.js")
    os.makedirs(os.path.dirname(entry))
    conf = os.path.join(d, "bunfig.toml")
    for f in (entry, conf):
        with open(f, "w") as h: h.write("x")
    argv = ["runtime", "-c=" + conf, entry]
    script = mg.script_arg(argv, d, "/home/ops/.bun/bin/bun", "runtime")
    main = proc("runtime", 0.4, adj=100, pid=72, ppid=1, exe="/home/ops/.bun/bin/bun", cgroup=HC, script=script)._replace(files=mg.file_args(argv, d))
    work = proc("python", 17.0, adj=100, pid=73, ppid=72, cgroup=HC, start=YOUNG)
    print(json.dumps([script == entry, mg.script_arg(argv, d) == entry, bool(mg.is_member(work, cfg, procs={72: main, 73: work}))]))`)).toEqual([true, false, true]);
  });

  it('Bun runs an attached -eCODE and -pCODE, and its bare inspector flags leave the next word the entry', () => {
    expect(runJson<unknown>(`
import tempfile
with tempfile.TemporaryDirectory() as d:
    main = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code", "cli.js")
    os.makedirs(os.path.dirname(main))
    with open(main, "w") as h: h.write("x")
    bun = "/usr/local/bin/bun"
    out = [os.path.relpath(s, d) if s else "" for s in (mg.script_arg(argv, d) for argv in (
        [bun, "-esetInterval(() => 0, 1000)", main],
        [bun, "-pprocess.argv", main],
        [bun, "--inspect-wait", main],
        [bun, "--inspect-brk", main],
        [bun, "--inspect-wait=9229", main],
        [bun, "-rexpress", main],
        ["/usr/bin/python3", "-cimport time", main],
        ["/usr/bin/node", "-rexpress", main],
    ))]
print(json.dumps(out))`)).toEqual([
      '', '', 'node_modules/@anthropic-ai/claude-code/cli.js', 'node_modules/@anthropic-ai/claude-code/cli.js',
      'node_modules/@anthropic-ai/claude-code/cli.js', 'node_modules/@anthropic-ai/claude-code/cli.js', '',
      'node_modules/@anthropic-ai/claude-code/cli.js',
    ]);
  });

  it('a single-dash V8 flag of Node is no eval cluster, its -e, -p, -c and -pe are', () => {
    expect(runJson<unknown>(`
import tempfile
with tempfile.TemporaryDirectory() as d:
    main = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code", "cli.js")
    os.makedirs(os.path.dirname(main))
    with open(main, "w") as h: h.write("x")
    out = [os.path.relpath(s, d) if s else "" for s in (mg.script_arg(argv, d, exe) for argv, exe in (
        (["/usr/bin/node", "-prof", main], ""),
        (["/usr/bin/node", "-expose-gc", main], ""),
        (["claude", "-prof", main], "/usr/bin/node"),
        (["/usr/bin/node", "-pe", "1", main], ""),
        (["/usr/bin/node", "-p", "1", main], ""),
        (["/usr/bin/node", "-e=1", main], ""),
        (["/usr/bin/node", "-c", main], ""),
    ))]
print(json.dumps(out))`)).toEqual([
      'node_modules/@anthropic-ai/claude-code/cli.js', 'node_modules/@anthropic-ai/claude-code/cli.js',
      'node_modules/@anthropic-ai/claude-code/cli.js', '', '', '', '',
    ]);
  });

  it('an unlinked bare entry ends the scan: a later marker path is data, an unlinked file: URL after -- is the entry', () => {
    expect(runJson<unknown>(`
import tempfile
cfg = cli()
with tempfile.TemporaryDirectory() as d:
    data = os.path.join(d, "data", "@anthropic-ai", "claude-code", "input")
    os.makedirs(os.path.dirname(data))
    with open(data, "w") as h: h.write("x")
    pkg = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code")
    os.makedirs(pkg)
    out = []
    for argv, cwd in ((["/usr/bin/node", "server.js", data], d), (["/usr/bin/node", "--entry-url", "--", "file:cli.js"], pkg)):
        svc = proc("node", 0.4, adj=100, pid=74, ppid=1, exe="/usr/bin/node", cgroup=HC, script=mg.script_arg(argv, cwd))._replace(files=mg.file_args(argv, cwd))
        work = proc("python", 17.0, adj=100, pid=75, ppid=74, cgroup=HC, start=YOUNG)
        out.append([os.path.basename(svc.script), bool(mg.is_member(work, cfg, procs={74: svc, 75: work}))])
    print(json.dumps(out))`)).toEqual([['server.js', false], ['cli.js', true]]);
  });

  it('a main started by a relative launcher keeps its protection after it changed its directory', () => {
    expect(runJson<unknown>(`
import subprocess, tempfile, time
cfg = cli()
with tempfile.TemporaryDirectory() as d:
    pkg = os.path.join(d, "node_modules", "@anthropic-ai", "claude-code")
    work = os.path.join(d, "project")
    os.makedirs(pkg)
    os.makedirs(work)
    with open(os.path.join(pkg, "cli.py"), "w") as h:
        h.write("import os, time\\nos.chdir(" + repr(work) + ")\\nprint('moved', flush=True)\\ntime.sleep(60)\\n")
    m = subprocess.Popen([sys.executable, "cli.py", "--resume"], cwd=pkg, env=dict(os.environ, PWD=pkg), stdout=subprocess.PIPE, text=True)
    try:
        m.stdout.readline()
        p = live(m.pid)
        out = [os.readlink("/proc/%d/cwd" % m.pid) == os.path.realpath(work), bool(mg.session_main_script(p, cfg))]
    finally:
        m.kill(); m.wait()
print(json.dumps(out))`)).toEqual([true, true]);
  });

  it('a main run by nodejs counts as the ancestor', () => {
    expect(runJson<unknown>(`
cfg = cli()
out = []
for name, exe in (("nodejs", "/usr/bin/nodejs"), ("MainThread", "/usr/bin/nodejs")):
    main = proc(name, 0.4, adj=100, pid=40, ppid=1, exe=exe, cgroup=HC, script="/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js")
    work = proc("python", 17.0, adj=100, pid=41, ppid=40, cgroup=HC, start=YOUNG)
    out.append(bool(mg.is_member(work, cfg, procs={40: main, 41: work})))
print(json.dumps(out))`)).toEqual([true, true]);
  });

  it('a main recognized by its executable under another comm counts as the ancestor', () => {
    expect(runJson<string>(`
cfg = cli()
main = proc("agent-x", 0.4, adj=100, pid=40, ppid=1, exe="/home/ops/.local/share/claude/versions/2.1.332", cgroup=HC)
work = proc("python", 17.0, adj=100, pid=41, ppid=40, cgroup=HC, start=YOUNG)
table = {40: main, 41: work}
print(json.dumps(bool(mg.is_member(work, cfg, procs=table))))`)).toBe(true);
  });
});
pyDescribe('ancestor walk', () => {
  it('the ancestor walk passes a protected-named ancestor (sudo) and finds the main behind it', () => {
    expect(runJson<string>(`
cfg = cli()
def row(pid, ppid, name="python", mem=17.0, adj=100):
    return proc(name, mem, adj=adj, cgroup=HC, pid=pid, ppid=ppid)
main = row(830, 1, "claude", 0.5, 0)
sudo = row(831, 830, "sudo", 0.1, 0)
under = row(832, 831)
table = {830: main, 831: sudo, 832: under}
print(json.dumps([bool(mg.is_member(under, cfg, procs=table))]))`)).toEqual([true]);
  });

  it('the ancestor walk goes deeper than the direct parent', () => {
    expect(runJson<string>(`
cfg = cli()
def row(pid, ppid, name="python", mem=17.0, adj=100):
    return proc(name, mem, adj=adj, cgroup=HC, pid=pid, ppid=ppid)
main = row(840, 1, "claude", 0.5, 0)
mid = row(841, 840, "watch", 0.1, 0)
under = row(842, 841)
table = {840: main, 841: mid, 842: under}
print(json.dumps([bool(mg.is_member(under, cfg, procs=table))]))`)).toEqual([true]);
  });
});
pyDescribe('unconfirmed backoff follows the victim', () => {
  it('the backoff follows the victim when the root dies and a child survives re-parented to pid 1', () => {
    expect(runJson<string>(`
class G(Fake):
    def collect(self, cfg, fresh=False):
        if self.t < 101.0:
            a = proc("python", 0.1, pid=700, ppid=1, adj=0, cgroup=SESSION)
            b = proc("python", 3.0, pid=701, ppid=700, adj=0, cgroup=SESSION)
            return [a, b], 0
        c = proc("python", 3.0, pid=701, ppid=1, adj=0, cgroup=SESSION)
        d = proc("python", 2.5, pid=702, ppid=1, adj=0, cgroup=SESSION)
        return [c, d], 0
    def kill(self, victims, wait_s, guards=(), ready=None):
        self.killed.append([p.pid for p in victims])
        return mg.KillResult(len(victims), False, 5.0, tuple(victims))
    def describe(self, pid): return ("/home/ops/x", "")
env = Fake([], meminfo(10.0))
env.__class__ = G
st = mg.State()
r1 = mg.step(cli('--max-kills', '9'), env, st, 999999)
env.t += 6.0
r2 = mg.step(cli('--max-kills', '9'), env, st, 999999)
env.t += 15.0
r3 = mg.step(cli('--max-kills', '9'), env, st, 999999)
print(json.dumps([r1, r2, r3, env.killed]))`)).toEqual(['killed', 'killed', 'killed', [[701, 700], [702], [701]]]);
  });
});
pyDescribe('configuration validation', () => {
  it('an unreadable config file ends with status 2, not a traceback', () => {
    expect(runJson<string>(`
import io, contextlib
out = io.StringIO()
err = io.StringIO()
with contextlib.redirect_stdout(out):
    with contextlib.redirect_stderr(err):
        code = mg.main(['--config', '/nonexistent/guard.json', '--once'])
print(json.dumps([code == 2, "cannot be read" in err.getvalue()]))`)).toEqual([true, true]);
  });

  it('a config file that is not valid UTF-8 ends with status 2 and one message', () => {
    expect(runJson<string>(`
import io, contextlib, tempfile
with tempfile.NamedTemporaryFile("wb", suffix=".json", delete=False) as f:
    f.write(b'{"min_candidate_mib": 9000, "note": "\\xff"}')
    name = f.name
err = io.StringIO()
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
    code = mg.main(['--config', name, '--once'])
import os as _os; _os.unlink(name)
print(json.dumps([code == 2, "not valid UTF-8" in err.getvalue(), err.getvalue().count(chr(10)) == 1]))`)).toEqual([true, true, true]);
  });

  it('a value of the wrong kind for a regex key ends with status 2', () => {
    expect(runJson<string>(`
import tempfile
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"protected_names": 5}')
    name = f.name
raised = ""
try:
    cli('--config', name)
except mg.ConfigError as e:
    raised = str(e)
print(json.dumps([raised != "", "protected_names" in raised]))`)).toEqual([true, true]);
  });

  it('an empty cgroup prefix cannot widen the member set', () => {
    expect(runJson<string>(`
import tempfile
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"session_cgroups": [""]}')
    name = f.name
raised = ""
try:
    cli('--config', name)
except mg.ConfigError as e:
    raised = str(e)
print(json.dumps([raised != "", "session_cgroups" in raised]))`)).toEqual([true, true]);
  });

  it('list elements of the wrong kind end with status 2', () => {
    expect(runJson<string>(`
import tempfile
import os as _os
d1 = '{"session_cgroups": [5]}'
d2 = '{"protected_exe_markers": [null]}'
d3 = '{"session_cgroups_require_adj": [7]}'
docs = [d1, d2, d3]
raised = []
for body in docs:
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        f.write(body)
        name = f.name
    got = ""
    try:
        cli('--config', name)
    except mg.ConfigError as e:
        got = str(e)
    raised.append(got != "")
    _os.unlink(name)
print(json.dumps(raised))`)).toEqual([true, true, true]);
  });

  it('a require-adj entry must be a string or a prefix/suffix object, valid forms load', () => {
    expect(runJson<string>(`
import tempfile
import os as _os
b1 = '{"session_cgroups_require_adj": [{"prefix": ""}]}'
b2 = '{"session_cgroups_require_adj": [{"prefix": 5}]}'
b3 = '{"session_cgroups_require_adj": [{"prefix": "/x/", "suffix": 7}]}'
ok = '{"session_cgroups_require_adj": ["/a/", {"prefix": "/b/", "suffix": ".scope"}]}'
raised = []
for body in [b1, b2, b3]:
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        f.write(body)
        name = f.name
    got = ""
    try:
        cli('--config', name)
    except mg.ConfigError as e:
        got = str(e)
    raised.append(got != "")
    _os.unlink(name)
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write(ok)
    name = f.name
cfg = cli('--config', name)
_os.unlink(name)
good = [e["prefix"] + "|" + e["suffix"] for e in cfg.session_cgroups_require_adj]
print(json.dumps(raised + [good]))`)).toEqual([true, true, true, ["/a/|", "/b/|.scope"]]);
  });

  it('session_cgroups_require_adj from the file narrows the require-adj cgroups', () => {
    expect(runJson<string>(`
import tempfile
import os as _os
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"session_cgroups_require_adj": ["/system.slice/run-p300-i400.scope"]}')
    name = f.name
cfg = cli('--config', name)
_os.unlink(name)
main = proc("claude", 0.5, pid=860, ppid=1, cgroup=HC, adj=0)
w1 = proc("python", 17.0, adj=100, pid=861, ppid=860, cgroup=HC)
w2 = proc("python", 17.0, adj=100, pid=862, ppid=860, cgroup=TESTSCOPE)
table = {860: main, 861: w1, 862: w2}
print(json.dumps([bool(mg.is_member(w1, cfg, procs=table)),
                  bool(mg.is_member(w2, cfg, procs=table))]))`)).toEqual([false, true]);
  });
});
pyDescribe('platform: pidfd and clean stop', () => {
  it('a kernel or Python without pidfd is a platform problem and --once ends with status 2', () => {
    expect(runJson<string>(`
from unittest import mock
import io, contextlib
def broken(pid):
    raise OSError(38, "pidfd_open not supported")
class Dead(mg.System):
    def __init__(self):
        mg.System.__init__(self)
        self.errors = []
    def now(self): raise OSError("no meminfo here")
    def write(self, x): pass
    def write_error(self, x): self.errors.append(x)
env = Dead()
err = io.StringIO()
with mock.patch.object(mg.os, "pidfd_open", side_effect=broken), contextlib.redirect_stdout(io.StringIO()):
    with contextlib.redirect_stderr(err):
        p = mg.platform_problem()
        code = mg.main(['--once'], system=env)
print(json.dumps([p is not None, "pidfd" in p, code == 2]))`)).toEqual([true, true, true]);
  });

  it('SIGTERM stops the loop with exit 0 (a clean stop)', () => {
    expect(runJson<string>(`
import threading
env = mg.System()
env.read_memory = lambda: (25000 * KIB, 5000 * KIB, 4 * GIB, 2 * GIB)
st = mg.State()
def stopper():
    os.kill(os.getpid(), mg.signal.SIGTERM)
t = threading.Timer(0.4, stopper)
t.start()
code = mg.loop(cli(), env, st, 999999)
t.join()
print(json.dumps([code == 0]))`)).toEqual([true]);
  });
});
pyDescribe('log line quoting and help', () => {
  it('Unicode line separators and format controls in a log field are escaped', () => {
    expect(runJson<unknown>(`
print(json.dumps(mg._q("a\\u0085b\\u2028c\\u2029d\\u202ee\\U000e0001f")))`)).toEqual('"a\\u0085b\\u2028c\\u2029d\\u202ee\\U000e0001f"');
  });

  it('a percentage setting above 100 is refused in the file and on the command line', () => {
    expect(runJson<unknown>(`
import tempfile
out = []
for key in ("zone_percent", "hard_threshold_percent", "growth_threshold_percent", "swap_free_max_percent"):
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        f.write(json.dumps({key: 101}))
        name = f.name
    try:
        cli('--config', name)
        out.append("loaded")
    except mg.ConfigError as e:
        out.append("at most 100" in str(e))
    os.unlink(name)
try:
    cli('--zone-percent', '101')
    out.append("loaded")
except (mg.ConfigError, SystemExit) as e:
    out.append(True)
print(json.dumps(out))`)).toEqual([true, true, true, true, true]);
  });

  it('the log fields name, cwd, cgroup and script are quoted and escaped', () => {
    expect(runJson<string>(`
root = proc("python cwd=/fa", 17.0, start=YOUNG, pid=201, ppid=1)
tree = mg.build_trees([root], cli())[0]
q = chr(34)
b = chr(92)
desc = ("/home/ops/di" + q + "r", "my notes 2026.txt")
line = mg.tree_line("KILLED-CONFIRMED", tree, "hard", 0, 3000, 10.0, desc, "signals=1 after_ms=12")
print(json.dumps([
    'name=' + q + "python cwd=/fa" + q in line,
    'cwd=' + q + "/home/ops/di" + b + q + 'r"' in line,
    'cgroup=' + q + SESSION + q in line,
    'script=' + q + "my notes 2026.txt" + q in line,
]))`)).toEqual([true, true, true, true]);
  });

  it('control characters cannot break the log line', () => {
    expect(runJson<string>(`
nl = chr(10)
cr = chr(13)
tab = chr(9)
esc = chr(27)
bs = chr(92)
root = proc("py" + nl + "KILL pid=999", 17.0, start=YOUNG, pid=201, ppid=1)
tree = mg.build_trees([root], cli())[0]
line = mg.tree_line("KILLED-CONFIRMED", tree, "hard", 0, 3000, 10.0, ("/home/ops/new" + nl + "line", "tab" + tab + "sep"))
line_cr = mg.tree_line("KILLED-CONFIRMED", tree, "hard", 0, 3000, 10.0, ("a" + cr + "b", "c"))
line_esc = mg.tree_line("KILLED-CONFIRMED", tree, "hard", 0, 3000, 10.0, ("x" + esc + "y", "s"))
print(json.dumps([
    line.count(nl) == 0,
    bs + "n" in line,
    bs + "t" in line,
    bs + "r" in line_cr,
    bs + "u001b" in line_esc,
    'name="py' + bs + 'nKILL pid=999"' in line,
]))`)).toEqual([true, true, true, true, true, true]);
  });

  it('the help lists every numeric flag', () => {
    expect(runJson<string>(`
import io, contextlib
out = io.StringIO()
code = 1
try:
    with contextlib.redirect_stdout(out):
        mg.parse_args(['--help'])
except SystemExit as e:
    code = e.code
flags = [f for f, _, _ in mg.NUMERIC_FLAGS]
print(json.dumps([code == 0, all(f in out.getvalue() for f in flags), len(flags) == 23]))`)).toEqual([true, true, true]);
  });

  it('min_status_read_mib is the key and the flag; the MiB boundary holds in collect', () => {
    expect(runJson<string>(`
from unittest import mock
import tempfile
import os as _os
bodies = {"oom_score_adj": "100\\n", "cgroup": "0::/claude.slice/x.scope\\n",
          "status": "RssAnon:\\t1000 kB\\nVmSwap:\\t3000000 kB\\n", "cmdline": "", "statm": "0 1792 0 0 0 0 0\\n"}
def fake_read(path): return bodies[path.rsplit("/", 1)[1]]
def snap(rss_pages):
    with mock.patch.object(os, "listdir", return_value=["4242"]), \\
         mock.patch.object(mg, "_stat_fields", return_value=("python", "S", 1, 5, rss_pages * os.sysconf("SC_PAGE_SIZE") + (1 << 20), rss_pages)), \\
         mock.patch.object(mg, "_read", side_effect=fake_read), \\
         mock.patch.object(os, "readlink", return_value="/usr/bin/python3.13"):
        (p, _inc) = mg.collect_procs({}, 0.0, cli('--min-status-read-mib', '9'))
        p = p[0]
    return p
big = snap(9 * 256)
small = snap(7 * 256)
page = os.sysconf("SC_PAGE_SIZE") // 1024
with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
    f.write('{"min_status_read_mib": 9}')
    name = f.name
cfg2 = cli('--config', name)
_os.unlink(name)
print(json.dumps([cfg2.min_status_read_mib == 9, big.mem_kib == 3001000, small.mem_kib == 7 * 256 * page]))`)).toEqual([true, true, true]);
  });

  it('a process that execs another program within the cache TTL is read again: pid and start time stay, the name changes', () => {
    expect(runJson<string>(`
from unittest import mock
def scan(cache, name, exe, cmdline, t):
    bodies = {"oom_score_adj": "100\\n", "cgroup": "0::/claude.slice/x.scope\\n", "status": "", "cmdline": cmdline, "statm": "0 10 0 0 0 0 0\\n", "environ": ""}
    with mock.patch.object(os, "listdir", return_value=["4242"]), \\
         mock.patch.object(mg, "_stat_fields", return_value=(name, "S", 1, 5, 1 << 20, 10)), \\
         mock.patch.object(mg, "_read", side_effect=lambda path: bodies[path.rsplit("/", 1)[1]]), \\
         mock.patch.object(os, "readlink", side_effect=lambda path: exe if path.endswith("/exe") else "/home/ops/project-alpha"):
        (p, _inc) = mg.collect_procs(cache, t, cli())
        p = p[0]
    return p
import shutil, tempfile
d = tempfile.mkdtemp()
script = os.path.join(d, "cli.js")
open(script, "w").close()
cache = {}
before = scan(cache, "bash", "/usr/bin/bash", "bash\\0-c\\0node cli.js\\0", 0.0)
after = scan(cache, "node", "/usr/bin/node", "node\\0" + script + "\\0", 1.0)
same = scan(cache, "node", "/usr/bin/bash", "bash\\0", 2.0)
shutil.rmtree(d)
print(json.dumps([before.exe, before.script, after.exe, after.script == script, same.exe]))`)).toEqual(['/usr/bin/bash', '', '/usr/bin/node', true, '/usr/bin/node']);
  });

  it('a fresh scan reads the identity again within the TTL: an exec that keeps the name and a move to another cgroup', () => {
    expect(runJson<unknown>(`
from unittest import mock
def scan(cache, exe, cmdline, cgroup, t, fresh):
    bodies = {"oom_score_adj": "100\\n", "cgroup": cgroup, "status": "", "cmdline": cmdline, "statm": "0 10 0 0 0 0 0\\n", "environ": ""}
    with mock.patch.object(os, "listdir", return_value=["4242"]), \\
         mock.patch.object(mg, "_stat_fields", return_value=("MainThread", "S", 1, 5, 1 << 20, 10)), \\
         mock.patch.object(mg, "_read", side_effect=lambda path: bodies[path.rsplit("/", 1)[1]]), \\
         mock.patch.object(os, "readlink", side_effect=lambda path: exe if path.endswith("/exe") else "/home/ops/project-alpha"):
        (p, _inc) = mg.collect_procs(cache, t, cli(), fresh)
        p = p[0]
    return p
import shutil, tempfile
d = tempfile.mkdtemp()
script = os.path.join(d, "cli.js")
open(script, "w").close()
cache = {}
scan(cache, "/usr/bin/node", "node\\0", "0::/claude.slice/x.scope\\n", 0.0, False)
cached = scan(cache, "/usr/bin/node", "node\\0" + script + "\\0", "0::/system.slice/db.service\\n", 1.0, False)
again = scan(cache, "/usr/bin/node", "node\\0" + script + "\\0", "0::/system.slice/db.service\\n", 2.0, True)
shutil.rmtree(d)
print(json.dumps([cached.script, cached.cgroup, again.script == script, again.cgroup]))`)).toEqual(['', '/claude.slice/x.scope', true, '/system.slice/db.service']);
  });

  it('the scan right before the signal is fresh', () => {
    expect(runJson<unknown>(`
class F(Fake):
    def __init__(self, procs, mem):
        Fake.__init__(self, procs, mem)
        self.fresh = []
    def collect(self, cfg, fresh=False): self.fresh.append(fresh); return list(self.procs), 0
env = F([proc("python", 17.0, start=YOUNG, pid=77, ppid=1)], meminfo(10.0))
r = mg.step(cli(), env, mg.State(), 999999)
print(json.dumps([r, env.fresh]))`)).toEqual(['killed', [false, true, true]]);
  });
});
