/**
 * Reads a process's scheduler state: /proc/<pid>/stat, wchan and status when a proc root is given (Linux),
 * or `ps` otherwise (macOS). Read-only; a process that does not exist gives null.
 */
import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
/** `procRoot` is the proc filesystem to read (Linux); pass null to ask `ps` instead. */
export function sampleProcess(pid, procRoot = "/proc", now = Date.now()) {
    return procRoot === null ? samplePs(pid, now) : sampleProc(pid, procRoot, now);
}
function sampleProc(pid, procRoot, now) {
    const directory = join(procRoot, String(pid));
    let stat;
    try {
        stat = readFileSync(join(directory, "stat"), "utf-8");
    }
    catch {
        return null;
    }
    // The command name sits in parentheses and may contain spaces; the fields after the last ')' start at state.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    if (!Number.isFinite(utime) || !Number.isFinite(stime))
        return null;
    return {
        pid,
        state: fields[0] || null,
        wchan: readText(join(directory, "wchan")) || null,
        cpuTicks: utime + stime,
        rssKb: readRssKb(join(directory, "status")),
        sampledAt: now,
    };
}
function readText(path) {
    try {
        return readFileSync(path, "utf-8").trim();
    }
    catch {
        return null;
    }
}
function readRssKb(statusPath) {
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(readText(statusPath) ?? "");
    return match ? Number(match[1]) : null;
}
function samplePs(pid, now) {
    let output;
    try {
        output = execFileSync("ps", ["-o", "cputime=,state=,rss=", "-p", String(pid)], {
            encoding: "utf-8",
            timeout: 2000,
        }).trim();
    }
    catch {
        return null;
    }
    const match = /^(\S+)\s+(\S+)\s+(\d+)$/.exec(output);
    if (!match)
        return null;
    return {
        pid,
        state: match[2],
        wchan: null,
        cpuTicks: Math.round(parseCpuTime(match[1]) * 100),
        rssKb: Number(match[3]),
        sampledAt: now,
    };
}
/** Parses ps cputime: [[dd-]hh:]mm:ss[.ff]. */
function parseCpuTime(text) {
    const dash = text.indexOf("-");
    const days = dash === -1 ? 0 : Number(text.slice(0, dash));
    const clock = dash === -1 ? text : text.slice(dash + 1);
    const seconds = clock.split(":").reduce((total, part) => total * 60 + Number(part), 0);
    return days * 86400 + seconds;
}
