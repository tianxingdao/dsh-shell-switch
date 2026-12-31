/**
 * Persistent background sessions for dsh-shell-switch.
 *
 * DSH's own `ctx.subprocess` is a *managed* process group: the service tears a
 * spawned process down when its own fiber disposes, and a tool call waits on
 * the handle rather than outliving it. That is exactly why DSH ships a separate
 * job registry. This manager owns the detached process itself; when the host
 * provides `ctx.jobs`, `background-jobs.js` additionally registers each job
 * there so the official panel and job tools stay in sync. The manager:
 *
 *  - `spawn(..., { detached: true })` + `unref()` so the child survives the tool
 *    call (and the harness) that started it;
 *  - output is redirected to a per-job log file, which is the single source of
 *    truth a later read streams from with an offset;
 *  - a JSON index in `$DSH_HOME/shell-switch-jobs/index.json` records each job's
 *    owner session, argv, pid and liveness so the sidebar panel can group them
 *    per conversation, and so a restart can reconcile orphans.
 *
 * The manager is intentionally sandbox-agnostic: a detached long-running server
 * has no meaning inside a read-only confinement. Callers start a job only after
 * resolving the shell (via the executor's own `argvFor`), so bash / WSL /
 * PowerShell all work; the panel and tools surface this explicitly.
 *
 * @module dsh-shell-switch/background
 */

import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Default per-job log cap; older output is dropped from the head on rotation. */
const DEFAULT_MAX_LOG_BYTES = 8 * 1024 * 1024;
/** Default cap on retained (non-running) jobs, oldest pruned first. */
const DEFAULT_MAX_JOBS = 50;
/** Auto-cleanup keeps this many newest STOPPED jobs; older ones are deleted. */
const DEFAULT_AUTO_CLEANUP_KEEP = 50;
/**
 * A job that exited successfully within this window is a one-shot command that
 * should have been a foreground `bash` call; the panel hides those by default so
 * the list stays a view of real long-running services. Failures are never
 * hidden: a server that dies after two seconds is exactly what the user needs
 * to see.
 */
const QUICK_SUCCESS_MS = 15_000;
/** Largest accepted quick-success window (one hour), in milliseconds. */
const MAX_QUICK_SUCCESS_MS = 3_600_000;
/** How often the liveness sweep re-checks a running job's pid. */
const SWEEP_MS = 4000;
/**
 * How many settled-and-silent jobs to remember in memory only, so a tool that
 * still holds their id can get a clean "already finished" answer instead of
 * "no such job". They are never listed, never persisted and never counted.
 */
const RETIRED_LIMIT = 200;
/**
 * Final-output snapshot kept for a conversation card after its job leaves the
 * sidebar list (quick/silent jobs or an explicit cleanup). Bounded in memory;
 * the browser keeps a copy too, so sidebar cleanup cannot erase the card.
 */
const CARD_SNAPSHOT_BYTES = 64 * 1024;
const CARD_ARCHIVE_LIMIT = 128;
const CARD_ARCHIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Age before an unreferenced artifact in the jobs directory is treated as
 * junk. A whole hour protects a live job from another host sharing the same
 * DSH_HOME while its record is briefly missing from index.json.
 */
const ORPHAN_ARTIFACT_MIN_AGE_MS = 60 * 60 * 1000;
/** How often an idle manager revisits the jobs directory for old junk. */
const ORPHAN_SCAN_INTERVAL_MS = 30 * 60 * 1000;
const JOB_ARTIFACT_RE = /\.(?:log|sh|ps1|cmd|pid)$/i;
/** Cross-process guard for the shared jobs index (saves read-merge-write). */
const INDEX_LOCK_STALE_MS = 5_000;
const INDEX_LOCK_WAIT_MS = 10_000;
/**
 * How often an adopted (promoted) job copies its process's output ring into the
 * job log. A foreground call's output is served from memory by the subprocess
 * service, and the panel and `bg_output` read the log file, so the two are
 * bridged at this interval.
 */
const MIRROR_MS = 500;

/** The jobs directory under the per-user DSH home. */
function jobsDir() {
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  return path.join(home, 'shell-switch-jobs');
}

/** The files owned by one job: its log and shell launcher companions. */
function jobArtifactPaths(logPath) {
  if (typeof logPath !== 'string' || logPath.length === 0) return [];
  const base = logPath.replace(/\.log$/i, '');
  return [logPath, `${base}.sh`, `${base}.ps1`, `${base}.cmd`, `${base}.pid`];
}

/** Delete one job's log and launcher companions; missing files are ignored. */
function removeJobArtifacts(logPath) {
  for (const artifact of jobArtifactPaths(logPath)) {
    try { fs.unlinkSync(artifact); } catch { /* already gone */ }
  }
}

/** Remove only the shell launcher scripts/pid, keeping the log itself. */
function removeJobSidecars(logPath) {
  if (typeof logPath !== 'string' || logPath.length === 0) return;
  const base = logPath.replace(/\.log$/i, '');
  for (const ext of ['.sh', '.ps1', '.cmd', '.pid']) {
    try { fs.unlinkSync(`${base}${ext}`); } catch { /* already gone */ }
  }
}

/** The index file backing the manager. */
function indexFile() {
  return path.join(jobsDir(), 'index.json');
}

/** Short, human-scannable id (`bg-<8 hex>`). */
function mintId() {
  return `bg-${crypto.randomBytes(4).toString('hex')}`;
}

/**
 * Is `pid` alive right now? `kill(pid, 0)` only probes; on Windows an
 * `EPERM` still means the process exists (just not ours to signal), so both
 * `null` and `EPERM` count as alive.
 * @param {number} pid - the process id to probe.
 * @returns {boolean} true when the process is still running.
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Another DSH host (a second profile/agent runtime) shares the same jobs
 * directory. A cross-process lock keeps its read-merge-write of index.json
 * from racing ours; the critical section is one synchronous file read/write.
 * @template T
 * @param {() => T} fn - the critical section.
 * @returns {T} its result.
 */
function withIndexLock(fn) {
  const lock = `${indexFile()}.lock`;
  const startedAt = Date.now();
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx');
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > INDEX_LOCK_STALE_MS) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch { /* owner released it between the two calls */ }
      if (Date.now() - startedAt > INDEX_LOCK_WAIT_MS) throw new Error('jobs index lock wait timed out');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lock); } catch { /* already released */ }
  }
}

/** Parse index.json into its valid list, tolerating a missing/corrupt file. */
function readIndexList() {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
    return Array.isArray(parsed?.jobs) ? parsed.jobs : [];
  } catch {
    return [];
  }
}

/**
 * Translate a Windows path to its WSL mount form (`C:\a` → `/mnt/c/a`). A
 * non-drive path is returned unchanged.
 * @param {string} value - a Windows path.
 * @returns {string} the WSL path.
 */
function toWslPath(value) {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(String(value));
  if (match === null) return String(value);
  return `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}`;
}

/** Cached default WSL distribution name (resolved via `wsl -l -v`). */
let cachedWslDistro;
/**
 * Resolve a usable WSL distribution name for launching a background job.
 *
 * A background WSL command MUST run as `<wsl.exe> -d <distro> bash <file>`;
 * without `-d`, `wsl bash file` falls into a `/bin/sh` with no `bash` (exit
 * 127). We list distributions and pick the first non-utility one (skipping the
 * `docker-desktop` VM), preferring a `Default`/running one when known.
 * @param {string} [launcher] - the wsl.exe path.
 * @returns {string | undefined} a distro name, or undefined if none found.
 */
function defaultWslDistro(launcher) {
  if (cachedWslDistro !== undefined) return cachedWslDistro;
  const exe = typeof launcher === 'string' && launcher.length > 0 ? launcher : 'wsl.exe';
  try {
    const raw = execFileSync(exe, ['-l', '-q'], {
      encoding: 'buffer', windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024,
    });
    const text = raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8');
    const names = text.split(/\r?\n/).map((s) => s.replace(/\u0000/g, '').trim()).filter(Boolean)
      .filter((n) => !/^docker-desktop/i.test(n));
    cachedWslDistro = names[0];
  } catch {
    cachedWslDistro = undefined;
    return undefined;
  }
  return cachedWslDistro;
}

/**
 * Build an argv whose command source redirects its own stdout/stderr to the
 * log file, for shells that do not write to an inherited, detached file handle
 * (WSL, PowerShell, some Git Bash builds). The command source is always the
 * last argv element; we rewrite only that.
 * @param {string[]} argv - the original argv from the shell resolver.
 * @param {string} logPath - absolute log-file path (Windows form).
 * @param {string} [dialect] - 'bash' | 'wsl' | 'powershell' | undefined.
 * @returns {string[]} a new argv with self-redirection appended.
 */
export function buildSelfRedirectArgv(argv, logPath, dialect) {
  const out = [...argv];
  const cmd = out[out.length - 1] ?? '';
  if (dialect === 'powershell') {
    // PowerShell: redirect all streams to the file, ASCII/UTF8 append.
    // `*>` sends every stream; wrap the whole original source in a scriptblock
    // so the redirect applies to the script's output.
    out[out.length - 1] = `& { ${cmd} } *> ${psQuote(logPath)}`;
  } else if (dialect === 'wsl') {
    // Path lives on the Windows side; the distro sees it under /mnt/<drive>.
    const wslLog = toWslPath(logPath);
    out[out.length - 1] = `{ ${cmd} ; } > ${bashQuote(wslLog)} 2>&1`;
  } else {
    // bash-family on Windows (Git Bash, MSYS2, Niu): write to the Windows path.
    // Git Bash understands Windows paths when quoted; use the posix form to be safe.
    const posix = String(logPath).replace(/\\/g, '/');
    out[out.length - 1] = `{ ${cmd} ; } > ${bashQuote(posix)} 2>&1`;
  }
  return out;
}

/** Single-quote a path for a POSIX shell. */
function bashQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Single-quote a path for PowerShell (escape internal single quotes). */
function psQuote(value) {
  return `'${String(value).replace(/'/g, `''`)}'`;
}

/**
 * Build the argv for a file-based WSL background job.
 *
 * Passing a long command as a `-lc "<cmd>"` argument to `wsl.exe` mangles shell
 * metacharacters (`$i`, `$(...)`, `$((...))` get eaten by wsl.exe's own arg
 * handling), which silently breaks loops/vars. So instead we write the command
 * to a `.sh` file (with the `cd` prelude baked in) and run `wsl -d <distro>
 * bash <file>`, which preserves everything verbatim. The script redirects its
 * own output to the log.
 * @param {object} opts - options.
 * @param {string} opts.launcher - wsl.exe path.
 * @param {string} [opts.distro] - distribution name (optional).
 * @param {string} opts.command - the raw bash command.
 * @param {string} opts.cwd - the Windows working directory.
 * @param {string} opts.logPath - the Windows log path.
 * @param {string} opts.scriptPath - where to write the .sh (Windows path).
 * @returns {string[]} argv for wsl.exe.
 */
function wslFileArgv(opts) {
  // `wsl.exe` REQUIRES `-d <distro>` here: without it, `wsl bash script.sh`
  // runs under a `/bin/sh` that has no `bash` (exit 127 "/bin/sh: bash: not
  // found"), and `-e bash` also fails on a default distro whose bash path
  // differs. So resolve a distro if the caller did not supply one.
  let distro = opts.distro;
  if (!(typeof distro === 'string' && distro.length > 0)) {
    distro = defaultWslDistro(opts.launcher);
  }
  // Translate the script body ...
  const translated = String(opts.command).replace(
    /(^|[^\w:])([A-Za-z]):[\\/]([^\s'"`;|&<>()]*)/g,
    (_m, prefix, drive, rest) => `${prefix}/mnt/${drive.toLowerCase()}/${rest.replace(/\\/g, '/')}`,
  );
  const cd = `cd ${bashQuote(toWslPath(opts.cwd))} 2>/dev/null || cd ~`;
  const logWsl = toWslPath(opts.logPath);
  const body = `#!/usr/bin/env bash\n${cd}\n{\n${translated}\n} > ${bashQuote(logWsl)} 2>&1\n`;
  fs.writeFileSync(opts.scriptPath, body, 'utf8');
  const scriptWsl = toWslPath(opts.scriptPath);
  const target = typeof distro === 'string' && distro.length > 0 ? ['-d', distro] : [];
  return [opts.launcher, ...target, 'bash', scriptWsl];
}

/**
 * Split a PowerShell argv into its executable and the static flags before
 * `-Command`. The `-Command <bootstrap>` pair is dropped because the detached
 * launcher runs the raw command from a `.ps1` file instead.
 * @param {string[]} argv - `[exe, ...flags, '-Command', bootstrap]`.
 * @returns {{ psExe: string, psFlags: string[] }} the executable and flags.
 */
function splitPowerShellArgv(argv) {
  const psExe = argv[0];
  const cmdIndex = argv.indexOf('-Command');
  const psFlags = cmdIndex === -1 ? argv.slice(1) : argv.slice(1, cmdIndex);
  return { psExe, psFlags };
}

/**
 * Launch a PowerShell command as a genuinely detached process that actually
 * runs and writes its output to `logPath`.
 *
 * On Windows `spawn(pwsh, ..., {detached:true})` exits immediately without
 * running the command (no console host), including the Store alias `pwsh.exe`.
 * `cmd /c start "" /b <launcher.cmd>` detaches into an independent process that
 * keeps a console context. We write the raw command to a `.ps1`, and a `.cmd`
 * launcher that runs it with `> log 2>&1`, then start that launcher detached.
 * @param {object} opts - launch options.
 * @param {string} opts.exe - the PowerShell executable.
 * @param {string[]} opts.flags - static flags (`-NoLogo`, `-NoProfile`, …).
 * @param {string} opts.command - the raw PowerShell command source.
 * @param {string} opts.logPath - log file path.
 * @param {string} opts.cwd - working directory.
 * @param {object} opts.env - environment.
 * @returns {import('node:child_process').ChildProcess} the launcher process.
 */
function launchPowerShellDetached(opts) {
  const id = path.basename(opts.logPath).replace(/\.log$/, '');
  const dir = path.dirname(opts.logPath);
  const ps1 = path.join(dir, `${id}.ps1`);
  const bat = path.join(dir, `${id}.cmd`);
  const pidFile = path.join(dir, `${id}.pid`);
  // Force UTF-8 output so CJK / unicode lines round-trip into the log cleanly,
  // and record the real PowerShell PID (the launcher cmd's PID dies instantly,
  // so the job must track this one instead).
  const prelude = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8;';
  const pidLine = `$PID | Out-File -FilePath ${psQuote(pidFile)} -Encoding ascii -Force`;
  fs.writeFileSync(ps1, `${prelude}\n${pidLine}\n${opts.command}\n`, 'utf8');
  const flags = (opts.flags ?? []).join(' ');
  // Batch: run pwsh -File <ps1>, redirecting both streams to the log. `chcp 65001`
  // so the console code page matches UTF-8.
  const lines = [
    '@echo off',
    'chcp 65001 >nul 2>&1',
    `"${opts.exe}" ${flags} -ExecutionPolicy Bypass -File "${ps1}" > "${opts.logPath}" 2>&1`,
  ];
  fs.writeFileSync(bat, lines.join('\r\n') + '\r\n', 'utf8');
  // `start "" /b <bat>` detaches the batch into its own independent process.
  const launcher = spawn('cmd.exe', ['/c', 'start', '', '/b', bat], {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  // The real PowerShell process is a grandchild; resolve its PID from the pid
  // file shortly after launch and hand it back via a callback.
  return { launcher, pidFile, resolvePid: opts.resolvePid };
}

// --- log decoding ---------------------------------------------------------
// Node/npm/Vite emit UTF-8, but Windows cmd.exe prints its localized errors in
// the OEM code page (GBK/936 on Chinese Windows). Decode each completed line as
// strict UTF-8 first, then GB18030 when that fails. Byte offsets stay byte
// offsets. A fragment without a trailing LF, and the first partial line of a
// read that starts mid-line, stay on the old lossy-UTF-8 path so a multibyte
// character split by a 64 KiB read boundary is never mistaken for GBK.
const utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let gb18030LogDecoder;
function gb18030Decoder() {
  if (gb18030LogDecoder === undefined) {
    try {
      gb18030LogDecoder = new TextDecoder('gb18030', { fatal: false, ignoreBOM: true });
    } catch {
      gb18030LogDecoder = null;
    }
  }
  return gb18030LogDecoder;
}

/** Decode one LF-terminated log line, trying UTF-8 then GB18030. */
function decodeLogLine(line) {
  try {
    return utf8StrictDecoder.decode(line);
  } catch {
    // Not valid UTF-8; Windows cmd.exe messages are the usual suspect.
  }
  const decoder = gb18030Decoder();
  if (decoder !== null) {
    try {
      const text = decoder.decode(line);
      // Reject a half-binary GB18030 guess; keep the old UTF-8 replacement text.
      if (!text.includes('\uFFFD')) return text;
    } catch {
      // Unsupported byte sequence; fall through.
    }
  }
  return line.toString('utf8');
}

/**
 * Decode a raw log chunk without changing its byte-offset contract.
 * @param {Buffer} buf - bytes read from the log file.
 * @param {boolean} [startsAtLineStart=true] - whether buf starts at byte 0 or right after LF.
 * @returns {string} decoded text.
 */
export function decodeLogBuffer(buf, startsAtLineStart = true) {
  let text = '';
  let start = 0;
  let lineStart = startsAtLineStart;
  for (;;) {
    const nl = buf.indexOf(0x0A, start);
    if (nl === -1) break;
    const line = buf.subarray(start, nl + 1);
    text += lineStart ? decodeLogLine(line) : line.toString('utf8');
    start = nl + 1;
    lineStart = true;
  }
  if (start < buf.length) {
    // The final line has no LF yet. cmd.exe's localized errors end in CRLF, so
    // they are handled above; keeping this fragment lossy-UTF-8 avoids guessing
    // GBK when a read limit cut a real UTF-8 character in half.
    text += buf.subarray(start).toString('utf8');
  }
  return text;
}

/**
 * Length of the prefix of `buf` that ends on a complete UTF-8 character.
 * Used only when a read stops before EOF, so the next read can resume at the
 * dropped lead byte instead of decoding half a character as U+FFFD twice.
 * @param {Buffer} buf - bytes read from a log.
 * @returns {number} a safe prefix length (always > 0 when buf is non-empty).
 */
function utf8SafePrefixLength(buf) {
  let cut = buf.length;
  let continuations = 0;
  while (cut > 0 && continuations < 3 && (buf[cut - 1] & 0xC0) === 0x80) {
    cut -= 1;
    continuations += 1;
  }
  if (cut === 0) return buf.length;
  const lead = buf[cut - 1];
  let needed = 0;
  if ((lead & 0xE0) === 0xC0) needed = 2;
  else if ((lead & 0xF0) === 0xE0) needed = 3;
  else if ((lead & 0xF8) === 0xF0) needed = 4;
  if (needed > 0 && continuations + 1 < needed) return cut - 1;
  return buf.length;
}

/** Read one log file's tail from `offset`, capped at `limit` bytes. */
function readLogAt(file, offset, limit) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { text: '', offset: 0, size: 0, eof: true };
  }
  const size = stat.size;
  const start = Math.max(0, Math.min(Number.isFinite(offset) ? offset : 0, size));
  const want = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 64 * 1024, 256 * 1024));
  const end = Math.min(size, start + want);
  if (end <= start) return { text: '', offset: start, size, eof: start >= size };
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let used = buf.length;
    if (end < size && used > 0) {
      used = utf8SafePrefixLength(buf);
      if (used <= 0) used = buf.length;
    }
    let startsAtLineStart = start === 0;
    if (!startsAtLineStart) {
      const prev = Buffer.alloc(1);
      fs.readSync(fd, prev, 0, 1, start - 1);
      startsAtLineStart = prev[0] === 0x0A;
    }
    const next = start + used;
    return {
      text: decodeLogBuffer(buf.subarray(0, used), startsAtLineStart),
      offset: next,
      size,
      eof: next >= size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/** Read the newest tail of one log, capped at `limit` bytes. */
function readLogTailAt(file, limit) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { text: '', offset: 0, size: 0, eof: true, truncated: false };
  }
  const want = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 64 * 1024, 256 * 1024));
  const start = Math.max(0, stat.size - want);
  const read = readLogAt(file, start, want);
  let text = read.text;
  if (start > 0) {
    const newline = text.indexOf('\n');
    if (newline >= 0) text = text.slice(newline + 1);
    else text = text.replace(/^\uFFFD+/, '');
  }
  return { ...read, text, truncated: start > 0 };
}

/**
 * The detached-process manager.
 *
 * One instance is created per plugin row `apply` and shared across every Agent,
 * so all conversations see the same job list (which is what the panel's
 * "global" view needs). It is deliberately NOT scoped to an Agent.
 */
export class BackgroundSessions {
  /**
   * @param {object} options - manager budgets.
   * @param {number} [options.maxLogBytes] - per-job log cap.
   * @param {number} [options.maxJobs] - retained-job cap.
   * @param {(line: string) => void} [options.debug] - optional logger.
   */
  constructor(options = {}) {
    this.maxLogBytes = Number.isFinite(options.maxLogBytes) ? options.maxLogBytes : DEFAULT_MAX_LOG_BYTES;
    this.maxJobs = Number.isFinite(options.maxJobs) ? options.maxJobs : DEFAULT_MAX_JOBS;
    // Auto-cleanup of STOPPED jobs is GLOBAL: across every session combined,
    // keep only the newest `autoCleanupKeep` settled jobs and delete the rest
    // (log file included). Default: enabled, keep 50.
    this.autoCleanup = options.autoCleanup !== false;
    this.autoCleanupKeep = Number.isFinite(options.autoCleanupKeep) ? options.autoCleanupKeep : DEFAULT_AUTO_CLEANUP_KEEP;
    // A successful finish within this window is a "quick" command (hidden by
    // default in the sidebar). 0 disables the classification entirely.
    const quickMs = Number.isFinite(options.quickSuccessMs) ? options.quickSuccessMs : QUICK_SUCCESS_MS;
    this.quickSuccessMs = Math.max(0, Math.min(MAX_QUICK_SUCCESS_MS, quickMs));
    this.debug = options.debug ?? (() => {});
    /** @type {Map<string, object>} jobId → record */
    this.jobs = new Map();
    /**
     * The index as this manager last saw it (id → serialized record). A save
     * compares against this snapshot so only our own changes are written:
     * rows added by another DSH host are preserved, and rows it removed are
     * not resurrected by our stale copy.
     */
    this.lastSaved = new Map();
    /** @type {Map<string, ReturnType<typeof setInterval>>} adopted jobId → log mirror timer */
    this.mirrors = new Map();
    /**
     * Registry id → manager id for jobs whose two ids differ. New jobs use the
     * registry-issued id as their own; only a re-registered job (an orphan
     * after a restart, or a promoted job) needs an alias.
     * @type {Map<string, string>}
     */
    this.aliases = new Map();
    /**
     * Manager id → registry id, so every public view (panel, bg_list, API)
     * shows the same id as the official job registry.
     * @type {Map<string, string>}
     */
    this.externalIds = new Map();
    /** @type {Map<string, object>} adopted jobId → the live execution handle */
    this.handles = new Map();
    /** @type {Map<string, () => void>} adopted jobId → mirror pass, for a read that cannot wait for the interval */
    this.flushes = new Map();
    /**
     * @type {Map<string, object>} jobId → public snapshot of a job that stopped
     * without producing a single log byte. These are deliberately NOT records:
     * no index entry, no list row, no cleanup budget consumed. The snapshot
     * exists only so an id still held by a model or a UI can be answered.
     */
    this.retired = new Map();
    /**
     * Conversation-card snapshots of jobs that left the job list. Bounded in
     * memory, keyed by manager job id, with aliases for every public id.
     * @type {Map<string, {job: object, text: string, truncated: boolean, epoch: number, at: number}>}
     */
    this.cardArchive = new Map();
    /** @type {Map<string, string>} public id → manager id in cardArchive */
    this.cardAliases = new Map();
    this.sweep = undefined;
    this.orphanTimer = undefined;
    /** Set by dispose(): async callbacks from a torn-down host must not save. */
    this.disposed = false;
    this.load();
  }

  /** Ensure the jobs directory exists. */
  ensureDir() {
    try {
      fs.mkdirSync(jobsDir(), { recursive: true });
    } catch (error) {
      this.debug(`jobs dir failed: ${String(error)}`);
    }
  }

  /**
   * Load the persisted index and reconcile liveness. A pid still alive but
   * recorded as running with no manager watching it (a restart) is marked
   * `orphan`; a dead one flips to its last-known exit.
   */
  load() {
    this.ensureDir();
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
    } catch {
      return;
    }
    const list = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    // Snapshot the disk state before reconciling it; save() merges only the
    // records that changed during this load (or were added/removed locally).
    this.lastSaved = new Map();
    for (const raw of list) {
      if (raw !== null && typeof raw === 'object' && typeof raw.id === 'string') {
        this.lastSaved.set(raw.id, JSON.stringify(raw));
      }
    }
    let changed = false;
    for (const raw of list) {
      if (raw === null || typeof raw !== 'object' || typeof raw.id !== 'string') continue;
      const record = { ...raw };
      if (record.status === 'running' || record.status === 'stopping') {
        // A record owned by another live DSH host is that host's to reconcile.
        // Marking it `orphan` here would overwrite its live status on save.
        const foreignOwnerAlive = Number.isInteger(record.ownerPid)
          && record.ownerPid !== process.pid
          && pidAlive(record.ownerPid);
        if (foreignOwnerAlive) {
          // keep the owner's status as-is; it will update the index itself
        } else if (record.promoted === true) {
          // A promoted job rides on a process owned by DSH's managed subprocess
          // service, and that service terminates everything it owns when the
          // host exits. Nothing is left to watch after a restart, and there is
          // no handle to kill, so the record settles where it stands.
          record.status = 'exited';
          record.exitCode = record.exitCode ?? null;
          record.endedAt = record.endedAt ?? Date.now();
          record.error = record.error ?? 'promoted: the host restarted while this job was running';
          changed = true;
        } else if (pidAlive(record.pid)) {
          // Alive but this manager did not start it in this process: it is an
          // orphan we still own the bookkeeping for, and can kill.
          if (record.status !== 'orphan') {
            record.status = 'orphan';
            changed = true;
          }
        } else {
          record.status = 'exited';
          record.exitCode = record.exitCode ?? null;
          record.endedAt = record.endedAt ?? Date.now();
          changed = true;
        }
      }
      // A stopped job that never wrote a single byte of log is not a record:
      // it was a one-shot command that should have been foreground work, and
      // leaving these rows in the panel is noise. Older indices are cleaned up
      // here so upgrading also drops what previous versions kept.
      const size = this.logSize(record);
      record.bytes = size;
      const live = record.status === 'running' || record.status === 'stopping' || record.status === 'orphan';
      if (!live && size === 0) {
        this.retireSilent(record);
        changed = true;
        continue;
      }
      this.jobs.set(record.id, record);
      if (this.restoreRegistryIds(record)) changed = true;
    }
    this.syncLogSizes();
    if (this.prune() > 0) changed = true;
    for (const record of this.jobs.values()) {
      if (this.trimLogToCap(record)) changed = true;
    }
    this.cleanupOrphanArtifacts();
    if (changed) this.save();
    this.ensureOrphanTimer();
    // A job loaded from the index as `orphan` (or kept as running for a live
    // foreign host) has no child process handler in this manager. Without the
    // sweep nobody notices when that process exits, so the card would stay
    // `running` forever.
    if ([...this.jobs.values()].some((job) => job.status === 'running' || job.status === 'stopping' || job.status === 'orphan')) {
      this.ensureSweep();
    }
  }

  /** Periodically remove old unreferenced job artifacts on an idle manager. */
  ensureOrphanTimer() {
    if (this.orphanTimer !== undefined) return;
    this.orphanTimer = setInterval(() => {
      this.cleanupOrphanArtifacts();
      this.pruneCardArchive();
    }, ORPHAN_SCAN_INTERVAL_MS);
    this.orphanTimer.unref?.();
  }

  /**
   * Rebuild the in-memory alias maps from the registry ids saved on a record.
   * A job stays recognizable by the ids it was registered under in earlier
   * plugin lifetimes (official rows that were left behind as terminal
   * records), so both ids resolve to the same manager record after a reload.
   * @param {object} record - one loaded manager record.
   * @returns {boolean} true when the saved id list had to be normalized.
   */
  restoreRegistryIds(record) {
    if (!Array.isArray(record.registryIds)) return false;
    const history = [];
    for (const id of record.registryIds) {
      if (typeof id === 'string' && id.length > 0 && id !== record.id && !history.includes(id)) history.push(id);
    }
    const normalized = history.length === record.registryIds.length && history.every((id, i) => id === record.registryIds[i]);
    if (history.length === 0) {
      delete record.registryIds;
      return !normalized;
    }
    record.registryIds = history;
    for (const id of history) this.aliases.set(id, record.id);
    this.externalIds.set(record.id, history[history.length - 1]);
    return !normalized;
  }

  /** Refresh each job's logged byte count from disk (best effort). */
  syncLogSizes() {
    for (const record of this.jobs.values()) {
      record.bytes = this.logSize(record);
    }
  }

  /**
   * Pull in rows another DSH host added or changed since our last snapshot,
   * without touching our own unsaved changes. Read APIs call this first so a
   * job started by another host is visible to the panel and its card even
   * before this manager writes the index again.
   */
  refreshFromDisk() {
    const disk = new Map();
    for (const record of readIndexList()) {
      if (record !== null && typeof record === 'object' && typeof record.id === 'string') {
        disk.set(record.id, record);
      }
    }
    for (const [id, record] of [...this.jobs]) {
      const last = this.lastSaved.get(id);
      if (!disk.has(id) && last !== undefined && last === JSON.stringify(record)) {
        // Another host removed this unchanged row (cleanup/retention).
        this.jobs.delete(id);
        this.forgetAliases(id);
      }
    }
    for (const [id, record] of disk) {
      const current = this.jobs.get(id);
      const diskJson = JSON.stringify(record);
      if (current === undefined) {
        const copy = { ...record };
        this.jobs.set(id, copy);
        this.restoreRegistryIds(copy);
        this.lastSaved.set(id, diskJson);
      } else if (this.lastSaved.get(id) === JSON.stringify(current)
        && this.lastSaved.get(id) !== diskJson) {
        const copy = { ...record };
        this.jobs.set(id, copy);
        this.restoreRegistryIds(copy);
        this.lastSaved.set(id, JSON.stringify(copy));
      }
    }
  }

  /** Size of one job's log file on disk; a missing file counts as zero. */
  logSize(record) {
    try {
      return fs.statSync(record.logPath).size;
    } catch {
      return 0;
    }
  }

  /**
   * Forget a stopped job that produced no log at all. Such a job was a
   * one-shot command, not background work: it is removed from the index-like
   * map and its empty log is deleted, so neither the panel nor `bg_list` nor a
   * restart will ever show it. A bounded in-memory snapshot stays behind so an
   * id already handed to a model or the UI can still be answered.
   * @param {object} record - the stopped job record to test.
   * @returns {boolean} true when the record was retired (had no log bytes).
   */
  retireSilent(record) {
    const size = this.logSize(record);
    record.bytes = size;
    if (size > 0) return false;
    this.rememberCard(record);
    removeJobArtifacts(record.logPath);
    const snapshot = this.public(record);
    snapshot.logPath = '';
    this.jobs.delete(record.id);
    this.retired.delete(record.id);
    this.retired.set(record.id, snapshot);
    while (this.retired.size > RETIRED_LIMIT) {
      const oldest = this.retired.keys().next().value;
      if (oldest === undefined) break;
      this.retired.delete(oldest);
    }
    return true;
  }

  /** Persist the index atomically (write temp, then rename). */
  save() {
    if (this.disposed) return;
    this.ensureDir();
    const file = indexFile();
    const tmp = `${file}.tmp`;
    try {
      withIndexLock(() => {
        const disk = new Map();
        for (const record of readIndexList()) {
          if (record !== null && typeof record === 'object' && typeof record.id === 'string') {
            disk.set(record.id, record);
          }
        }
        const merged = new Map(disk);
        const local = this.jobs;
        const last = this.lastSaved;
        // Records this manager deliberately removed (cleanup, prune, forget).
        for (const id of last.keys()) {
          if (!local.has(id)) merged.delete(id);
        }
        // Records this manager created or changed since its last snapshot.
        for (const [id, record] of local) {
          const now = JSON.stringify(record);
          if (!last.has(id) || last.get(id) !== now) {
            merged.set(id, record);
          } else if (!merged.has(id)) {
            // Another host removed this unchanged record; converge instead of
            // resurrecting it from our stale in-memory copy.
            local.delete(id);
            this.forgetAliases(id);
          }
        }
        // Bring in rows another host added or updated (for the panel/tools).
        for (const [id, record] of merged) {
          const current = local.get(id);
          if (current === undefined) {
            local.set(id, record);
            this.restoreRegistryIds(record);
          } else if (JSON.stringify(current) === last.get(id)
            && JSON.stringify(current) !== JSON.stringify(record)) {
            local.set(id, record);
            this.restoreRegistryIds(record);
          }
        }
        // Snapshot precisely what was written.
        const nextLast = new Map();
        for (const [id, record] of merged) nextLast.set(id, JSON.stringify(record));
        const payload = { version: 1, jobs: [...merged.values()] };
        fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
        fs.renameSync(tmp, file);
        this.lastSaved = nextLast;
      });
    } catch (error) {
      this.debug(`save failed: ${String(error)}`);
    }
  }

  /**
   * Drop the oldest settled jobs past `maxJobs`; running jobs are never pruned.
   * @returns {number} how many jobs were removed (the caller must persist it).
   */
  prune() {
    const settled = [...this.jobs.values()]
      .filter((job) => job.status !== 'running' && job.status !== 'stopping' && job.status !== 'orphan')
      .sort((a, b) => (a.endedAt ?? a.startedAt ?? 0) - (b.endedAt ?? b.startedAt ?? 0));
    let removed = 0;
    while (this.jobs.size > this.maxJobs && settled.length > 0) {
      const victim = settled.shift();
      this.rememberCard(victim);
      removeJobArtifacts(victim.logPath);
      this.jobs.delete(victim.id);
      this.forgetAliases(victim.id);
      removed += 1;
    }
    return removed;
  }

  /**
   * Run auto-cleanup: keep only the newest `autoCleanupKeep` STOPPED jobs and
   * delete the rest (log files included). Never touches a live job. No-op when
   * auto-cleanup is off.
   * @returns {number} how many jobs were deleted.
   */
  applyAutoCleanup() {
    this.refreshFromDisk();
    if (!this.autoCleanup) return 0;
    const stopped = [...this.jobs.values()]
      .filter((job) => job.status !== 'running' && job.status !== 'stopping' && job.status !== 'orphan')
      .sort((a, b) => (b.endedAt ?? b.startedAt ?? 0) - (a.endedAt ?? a.startedAt ?? 0));
    let removed = 0;
    for (const victim of stopped.slice(this.autoCleanupKeep)) {
      this.rememberCard(victim);
      removeJobArtifacts(victim.logPath);
      this.jobs.delete(victim.id);
      this.forgetAliases(victim.id);
      removed += 1;
    }
    if (removed > 0) this.save();
    return removed;
  }

  /**
   * Delete every STOPPED job owned by an optional session (or every session
   * when omitted), log files included. Live jobs are left alone.
   * @param {string} [sessionId] - restrict to one owner; omit for all.
   * @returns {number} how many jobs were deleted.
   */
  removeStopped(sessionId) {
    this.refreshFromDisk();
    let removed = 0;
    for (const [id, job] of [...this.jobs.entries()]) {
      if (job.status === 'running' || job.status === 'stopping' || job.status === 'orphan') continue;
      if (sessionId !== undefined && job.sessionId !== sessionId) continue;
      this.rememberCard(job);
      removeJobArtifacts(job.logPath);
      this.jobs.delete(id);
      this.forgetAliases(id);
      removed += 1;
    }
    if (removed > 0) this.save();
    return removed;
  }

  /**
   * Update the auto-cleanup settings at runtime (from a settings POST) and run
   * one pass immediately so the change is visible without waiting for a sweep.
   * @param {{enabled?: boolean, keep?: number}} next - partial settings.
   * @returns {{enabled: boolean, keep: number, removed: number}} the applied state.
   */
  setAutoCleanup(next) {
    if (next && typeof next.enabled === 'boolean') this.autoCleanup = next.enabled;
    if (next && Number.isFinite(next.keep)) this.autoCleanupKeep = Math.max(0, Math.floor(next.keep));
    const removed = this.applyAutoCleanup();
    return { enabled: this.autoCleanup, keep: this.autoCleanupKeep, removed };
  }

  /**
   * Start one detached job.
   * @param {object} input - the start request.
   * @param {string[]} input.argv - program and arguments (never shell-interpreted).
   * @param {string} input.command - the original command text, for display.
   * @param {string} input.cwd - working directory.
   * @param {string} [input.label] - one-line model-facing label.
   * @param {string} [input.shellLabel] - which shell ran it.
   * @param {string} [input.sessionId] - the owning conversation id.
   * @param {string} [input.sessionCwd] - the owning conversation's cwd.
   * @param {Record<string, string>} [input.env] - extra environment variables for the child.
   * @param {string} [input.id] - registry-issued id to use as the job id, when one exists.
   * @param {object} [input.sandbox] - sandbox/approval facts for this background start (`bg-unconfined-approved`, etc.).
   * @returns {object} the public job snapshot.
   */
  start(input) {
    this.ensureDir();
    const requestedId = typeof input.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(input.id)
      ? input.id
      : undefined;
    let id = requestedId;
    if (id === undefined || this.jobs.has(id)) {
      do {
        id = mintId();
      } while (this.jobs.has(id));
    }
    const logPath = path.join(jobsDir(), `${id}.log`);
    // Decide how the child's stdout/stderr reach the log file.
    //
    // Only the bundled Niubash reliably writes to an inherited file handle when
    // spawned detached and windowless. Git Bash (Scoop) loses its coreutils
    // PATH, and WSL/PowerShell simply do not write to a redirected inherited
    // handle without a console — their output never lands in the log. So for
    // those shells we let the SHELL open the log itself via `> log 2>&1`
    // (self-redirection), and hand it a throwaway stdout. `selfRedirect` is set
    // by the caller from the resolved shell dialect.
    const selfRedirect = input.selfRedirect === true;
    let spawnArgv = input.argv;
    // Match the foreground subprocess service's DSH_* boundary: ambient DSH_*
    // values are discarded, then the explicit env map (per-shell advanced
    // settings, the shellRunEnv PATH prefix, and the ctx.shellEnv snapshot
    // collected for this call) is layered on top.
    let spawnEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined || key.toUpperCase().startsWith('DSH_')) continue;
      spawnEnv[key] = value;
    }
    Object.assign(spawnEnv, input.env ?? {});
    // Extra PATH dirs (e.g. Git Bash's usr/bin + mingw64/bin) so a detached
    // Git Bash still finds its own coreutils (`sleep`, `ls`, `date`, …).
    if (Array.isArray(input.extraPath) && input.extraPath.length > 0) {
      const current = spawnEnv.PATH ?? spawnEnv.Path ?? '';
      spawnEnv.PATH = `${input.extraPath.join(path.delimiter)}${current ? path.delimiter + current : ''}`;
      spawnEnv.Path = spawnEnv.PATH;
    }

    // PowerShell does not run its `-Command` when spawned `detached` and
    // windowless from Node on Windows (it exits 0 without producing output, and
    // the App-Execution-Alias `pwsh.exe` is even worse). The reliable detach is
    // `cmd /c start "" /b <launcher>`: `start` creates an independent process
    // that keeps a console context. We drop the raw PowerShell source into a
    // .ps1 and a .cmd launcher that runs it with `> log 2>&1`, then launch via
    // `start /b` and detach THAT.
    const isPowerShellDialect = input.shellDialect === 'powershell' || input.dialect === 'powershell';
    // Detect a WSL launch from the argv itself (self-sufficient, independent of
    // what the resolver passed): argv[0] is wsl.exe / System32\bash.exe. Pull
    // the distro from a `-d <name>` pair if present.
    const wslLauncherArg = String(input.argv?.[0] ?? '');
    const normLower = wslLauncherArg.replace(/\//g, '\\').toLowerCase();
    // Only the WSL launchers count: System32\wsl.exe or System32\bash.exe. A
    // normal Git Bash/ MSYS `...\usr\bin\bash.exe` must NOT be treated as WSL.
    const looksWsl = /\\windows\\system32\\(?:wsl|bash)\.exe$/.test(normLower)
      || input.shellDialect === 'wsl' || input.dialect === 'wsl';
    let wslDistroArg = input.wslDistro;
    if (wslDistroArg === undefined) {
      const di = input.argv.indexOf('-d');
      if (di !== -1 && di + 1 < input.argv.length) wslDistroArg = input.argv[di + 1];
    }
    const isWslDialect = looksWsl && typeof wslLauncherArg === 'string';
    let child;
    let psLaunch;
    const out = isPowerShellDialect || isWslDialect || selfRedirect ? undefined : fs.openSync(logPath, 'a');
    try {
      if (isPowerShellDialect) {
        const { psExe, psFlags } = splitPowerShellArgv(input.argv);
        psLaunch = launchPowerShellDetached({ exe: psExe, flags: psFlags, command: input.command, logPath, cwd: input.cwd, env: spawnEnv });
        child = psLaunch.launcher;
      } else if (isWslDialect) {
        // File-based WSL: wsl.exe mangles `$`/metacharacters in a `-lc` arg, so
        // run a written .sh instead; it redirects its own output to the log.
        const scriptPath = path.join(path.dirname(logPath), `${id}.sh`);
        const wslArgv = wslFileArgv({ launcher: wslLauncherArg, distro: wslDistroArg, command: input.command, cwd: input.cwd, logPath, scriptPath });
        child = spawn(wslArgv[0], wslArgv.slice(1), {
          cwd: input.cwd,
          env: spawnEnv,
          detached: true,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'ignore'],
        });
      } else {
        if (selfRedirect) {
          // Replace the final (command) argument with one that redirects its own
          // output to the log file. argv shapes: bash `[exe,-c,cmd]` — the
          // command source is the last element.
          spawnArgv = buildSelfRedirectArgv(input.argv, logPath, input.shellDialect ?? input.dialect);
        }
        // windowsHide keeps a console from flashing; detached puts the child in
        // its own process group so closing the parent (or the harness) leaves it
        // running; stdio[1]/[2] share the log fd so stdout and stderr interleave
        // in one stream, exactly what a terminal user expects.
        child = spawn(spawnArgv[0], spawnArgv.slice(1), {
          cwd: input.cwd,
          env: spawnEnv,
          detached: true,
          windowsHide: true,
          stdio: selfRedirect ? ['ignore', 'ignore', 'ignore'] : ['ignore', out, out],
        });
      }
    } finally {
      // The child holds its own duplicate of the fd; the parent's copy must be
      // closed or the log stays locked on Windows.
      if (out !== undefined) {
        try {
          fs.closeSync(out);
        } catch {
          // ignore
        }
      }
    }
    const record = {
      id,
      kind: 'bg',
      // Which DSH host owns this live job. A manager in another host reads it
      // for the shared panel but must not overwrite its live status.
      ownerPid: process.pid,
      // A job label is one line: a promoted command can be multi-line, and the
      // panel (and a model reading bg_list) should not get a paragraph.
      label: String(input.label ?? input.command ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || id,
      command: input.command,
      shellLabel: input.shellLabel ?? '',
      cwd: input.cwd,
      sessionId: input.sessionId ?? '',
      sessionCwd: input.sessionCwd ?? input.cwd,
      argv: input.argv,
      pid: child.pid,
      logPath,
      startedAt: Date.now(),
      endedAt: undefined,
      exitCode: undefined,
      signal: undefined,
      status: child.pid === undefined ? 'failed' : 'running',
      bytes: 0,
      error: undefined,
      pidPending: isPowerShellDialect === true,
      ...(input.sandbox && typeof input.sandbox === 'object' ? { sandbox: input.sandbox } : {}),
    };
    this.jobs.set(id, record);
    this.save();
    // PowerShell: the launcher cmd's PID dies immediately; the real pwsh is a
    // grandchild. Poll the pid file it writes and adopt that PID so the
    // liveness sweep and kill target the right process.
    if (isPowerShellDialect && psLaunch) {
      const adopt = (attempt) => {
        if (this.disposed) return;
        let real;
        try { real = Number.parseInt(fs.readFileSync(psLaunch.pidFile, 'utf8').trim(), 10); } catch { real = NaN; }
        if (Number.isInteger(real) && real > 0) {
          const job = this.jobs.get(id);
          if (job !== undefined && job.pid !== real) {
            job.pid = real;
            job.pidPending = false;
            this.save();
          } else if (job !== undefined) {
            job.pidPending = false;
          }
          return;
        }
        if (attempt < 40 /* ~10s */) setTimeout(() => adopt(attempt + 1), 250).unref?.();
        // If the log already has bytes, the job ran even if we couldn't read a PID.
      };
      setTimeout(() => adopt(0), 200).unref?.();
    }
    child.on('error', (error) => {
      if (this.disposed) return;
      const job = this.jobs.get(id);
      if (job === undefined) return;
      job.status = 'failed';
      job.error = String(error?.message ?? error);
      job.endedAt = Date.now();
      this.settleLog(job);
      this.save();
    });
    // For PowerShell the launcher cmd exits almost immediately with 0 — that is
    // NOT the job ending (the real pwsh keeps running). So we never mark a
    // PowerShell job `exited` from the launcher's exit; the liveness sweep
    // (which checks the adopted pid) owns its terminal state.
    if (!isPowerShellDialect) {
      child.on('exit', (code, signal) => {
        if (this.disposed) return;
        const job = this.jobs.get(id);
        if (job === undefined) return;
        // Preserve a kill: whether the status is still `stopping` or was already
        // flipped to `killed` synchronously by kill(), the terminal reason is the
        // same. Only a job that ran to completion becomes `exited`.
        if (job.status === 'stopping' || job.status === 'killed') {
          job.status = 'killed';
        } else {
          job.status = 'exited';
        }
        job.exitCode = code;
        job.signal = signal;
        job.endedAt = job.endedAt ?? Date.now();
        // A command that stopped without producing any output is not kept:
        // it is retired from the index/list right here (the panel must not
        // accumulate silent one-shot commands).
        this.settleLog(job);
        this.save();
      });
    }
    // The child is unreferenced so the harness can exit without waiting for it.
    child.unref();
    this.ensureSweep();
    return this.public(record);
  }

  /**
   * Take over a live foreground process ("timeout promotion").
   *
   * A foreground `bash` call that reaches its deadline normally dies: the
   * executor sends SIGTERM, waits `graceMs`, then SIGKILL, and a build or a
   * test run that needed ten more seconds is gone. This plugin hands the
   * still-running process to the manager instead, so the work survives, gets a
   * job id, and shows up in the sidebar like a `bg_start` job — the difference
   * is only that it was started in the foreground and adopted here.
   *
   * The process belongs to DSH's managed subprocess service, not to this
   * manager, so its stdout cannot be redirected to a file the way `start()`
   * does it. Instead the manager mirrors the service's output ring into the
   * job's log, which is what every reader (the panel, `bg_output`) streams
   * from, and what keeps both kinds of job identical from the outside.
   * @param {object} input - the adoption request.
   * @param {object} input.process - the live execution handle: `observed.stdout/stderr` (`readFrom(offset)`), `done`, `kill()`.
   * @param {string} input.command - the command text, for display.
   * @param {string} [input.label] - one-line model-facing label.
   * @param {string} [input.shellLabel] - which shell runs it.
   * @param {string} [input.cwd] - working directory.
   * @param {string} [input.sessionId] - the owning conversation id.
   * @param {string} [input.sessionCwd] - the owning conversation's cwd.
   * @param {number} [input.startedAt] - when the foreground call started, so duration is honest.
   * @param {{stdout?: number, stderr?: number}} [input.seedOffsets] - output already handed to the model by the foreground result; mirroring continues after it.
   * @returns {object} the public job snapshot.
   */
  adopt(input) {
    this.ensureDir();
    const id = mintId();
    const logPath = path.join(jobsDir(), `${id}.log`);
    try {
      fs.writeFileSync(logPath, '');
    } catch (error) {
      this.debug(`adopt ${id}: log create failed: ${String(error)}`);
    }
    const record = {
      id,
      kind: 'bg',
      ownerPid: process.pid,
      // `promoted` marks a job this manager did not spawn. `adopted` in the
      // public view already means "survived a restart", so the two are kept
      // apart on purpose.
      promoted: true,
      // A job label is one line: a promoted command can be multi-line, and the
      // panel (and a model reading bg_list) should not get a paragraph.
      label: String(input.label ?? input.command ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || id,
      command: input.command,
      shellLabel: input.shellLabel ?? '',
      cwd: input.cwd,
      sessionId: input.sessionId ?? '',
      sessionCwd: input.sessionCwd ?? input.cwd,
      argv: [],
      ...Number.isInteger(input.pid) ? { pid: input.pid } : {},
      logPath,
      startedAt: Number.isFinite(input.startedAt) ? input.startedAt : Date.now(),
      endedAt: undefined,
      exitCode: undefined,
      signal: undefined,
      status: 'running',
      bytes: 0,
      error: undefined,
      // Byte offsets into the execution's output rings, so a mirror pass never
      // repeats itself. Seeded past whatever the foreground result carried.
      offsets: {
        stdout: Math.max(0, Number(input.seedOffsets?.stdout ?? 0)),
        stderr: Math.max(0, Number(input.seedOffsets?.stderr ?? 0)),
      },
    };
    this.jobs.set(id, record);
    this.save();

    /** Append whatever the rings produced since the last pass to the job log. */
    const mirror = () => {
      if (this.disposed) return;
      const job = this.jobs.get(id);
      if (job === undefined) return;
      let text = '';
      for (const stream of ['stdout', 'stderr']) {
        const reader = input.process?.observed?.[stream];
        if (reader === undefined || typeof reader.readFrom !== 'function') continue;
        let read;
        try {
          read = reader.readFrom(job.offsets?.[stream] ?? 0);
        } catch {
          continue;
        }
        if (read === undefined || !Number.isFinite(read.nextOffset)) continue;
        job.offsets[stream] = read.nextOffset;
        if (typeof read.text === 'string' && read.text.length > 0) text += read.text;
      }
      if (text.length === 0) return;
      try {
        fs.appendFileSync(job.logPath, text, 'utf8');
        job.bytes = (job.bytes ?? 0) + Buffer.byteLength(text);
        if (job.bytes > this.maxLogBytes) this.trimLogToCap(job);
      } catch (error) {
        this.debug(`adopt ${id}: log append failed: ${String(error)}`);
      }
    };
    const timer = setInterval(mirror, MIRROR_MS);
    timer.unref?.();
    this.mirrors.set(id, timer);
    // A read may arrive between two mirror passes; it flushes first so the
    // reader never sees a job that looks silent while it is producing output.
    this.flushes.set(id, mirror);
    if (typeof input.process?.kill === 'function') this.handles.set(id, input.process);

    /** Terminal bookkeeping, shared by exit and failure. */
    const finish = (status, exitCode, signal, error) => {
      if (this.disposed) return;
      const job = this.jobs.get(id);
      if (job === undefined) return;
      mirror(); // one last pass: the tail is written before the record settles
      const pending = this.mirrors.get(id);
      if (pending !== undefined) {
        clearInterval(pending);
        this.mirrors.delete(id);
      }
      this.handles.delete(id);
      this.flushes.delete(id);
      job.status = job.status === 'stopping' || job.status === 'killed' ? 'killed' : status;
      job.exitCode = exitCode ?? job.exitCode ?? null;
      job.signal = signal ?? job.signal ?? null;
      if (error !== undefined) job.error = error;
      job.endedAt = job.endedAt ?? Date.now();
      this.settleLog(job);
      this.save();
    };
    Promise.resolve(input.process?.done).then(
      (outcome) => finish('exited', outcome?.exitCode ?? null, outcome?.signal ?? null),
      (error) => finish('failed', undefined, undefined, String(error?.message ?? error)),
    );
    this.ensureSweep();
    return this.public(record);
  }

  /** Lazily start the liveness sweep, which also refreshes log sizes. */
  ensureSweep() {
    if (this.sweep !== undefined) return;
    this.sweep = setInterval(() => {
      let changed = false;
      let live = 0;
      for (const job of this.jobs.values()) {
        if (this.trimLogToCap(job)) changed = true;
        if (job.status === 'running' || job.status === 'stopping') {
          live += 1;
          try {
            job.bytes = fs.statSync(job.logPath).size;
          } catch {
            // ignore
          }
          // A PowerShell job's starting `pid` is the launcher cmd (dead at once)
          // until the real pwsh pid is adopted from the pid file. Don't reap it
          // during that brief window; give adoption ~15s.
          if (job.pidPending === true && Date.now() - job.startedAt < 15000) {
            continue;
          }
          if (job.pidPending === true) {
            // Adoption never succeeded; fall back to "did it produce output?"
            job.pidPending = false;
            if (job.bytes > 0) { continue; }
          }
          // A promoted job has no pid of its own to poll: its settlement comes
          // from the execution handle's `done`, so the sweep only keeps its byte
          // count fresh.
          if (job.promoted === true) continue;
          if (!pidAlive(job.pid)) {
            // A stop requested while this manager was not watching the child
            // (an adopted/orphan record has no child handler) settles here
            // once the process is gone.
            job.status = job.status === 'stopping' ? 'killed' : 'exited';
            job.endedAt = job.endedAt ?? Date.now();
            changed = true;
            this.settleLog(job);
          }
        } else if (job.status === 'orphan') {
          live += 1;
          if (!pidAlive(job.pid)) {
            job.status = 'exited';
            job.endedAt = job.endedAt ?? Date.now();
            changed = true;
            this.settleLog(job);
          }
        }
      }
      if (changed) this.save();
      // Reap stopped jobs per the auto-cleanup policy while we are already here.
      this.applyAutoCleanup();
      if (live === 0) {
        // Nothing to watch; let the interval idle out. It restarts on the next
        // `start`/`kill`.
        clearInterval(this.sweep);
        this.sweep = undefined;
      }
    }, SWEEP_MS);
    this.sweep.unref?.();
  }

  /** The public view of one record (no argv/env, no fs paths beyond the log). */
  public(record) {
    // A job whose process is still alive IS "running" from the user's point of
    // view. The internal `orphan` marker only means "this manager did not spawn
    // it in this process" (it survived a restart); it is not a distinct
    // user-facing state, so surface it as `running` and keep the distinction in
    // `adopted` for anything that cares.
    const adopted = record.status === 'orphan';
    const status = adopted ? 'running' : record.status;
    const durationMs = record.endedAt === undefined
      ? Math.max(0, Date.now() - (record.startedAt ?? Date.now()))
      : Math.max(0, record.endedAt - (record.startedAt ?? record.endedAt));
    const view = {
      id: this.externalIds.get(record.id) ?? record.id,
      // Every registry id this record has been registered under, including its
      // own id. The client uses the set to recognize official rows left from
      // an earlier plugin lifetime and keep them on the full-log interaction.
      ...Array.isArray(record.registryIds) && record.registryIds.length > 0
        ? { registryIds: [...new Set([record.id, ...record.registryIds])] }
        : {},
      kind: record.kind,
      label: record.label,
      command: record.command,
      shellLabel: record.shellLabel,
      cwd: record.cwd,
      sessionId: record.sessionId,
      sessionCwd: record.sessionCwd,
      // A promoted job has no pid of its own (the process belongs to the
      // managed subprocess service). The key is omitted rather than set to
      // `undefined`, because these snapshots travel through tool results that
      // must be lossless JSON.
      ...Number.isInteger(record.pid) ? { pid: record.pid } : {},
      status,
      adopted,
      /** True when this job was a foreground call adopted at its timeout. */
      promoted: record.promoted === true,
      durationMs,
      // A one-shot command that already succeeded: hidden by default in the
      // panel (a quick FAILURE with output stays visible — that is a signal).
      quickSuccess: status === 'exited' && (record.exitCode ?? 0) === 0
        && this.quickSuccessMs > 0 && durationMs <= this.quickSuccessMs,
      // Who ended a killed job: the panel's Stop button ('manual') or a tool
      // call such as bg_kill ('call'). Older records only kept killReason.
      killSource: status === 'killed'
        ? (record.killSource === 'manual' || record.killSource === 'call'
          ? record.killSource
          : (record.killReason === 'stopped from sidebar' ? 'manual' : 'call'))
        : null,
      exitCode: record.exitCode ?? null,
      signal: record.signal ?? null,
      startedAt: record.startedAt,
      endedAt: record.endedAt ?? null,
      bytes: record.bytes ?? 0,
      logPath: record.logPath,
      error: record.error ?? null,
      ...(record.sandbox && typeof record.sandbox === 'object' ? { sandbox: record.sandbox } : {}),
    };
    // A promoted job rides on a process the manager did not spawn, so it may
    // have no pid at all. An `undefined` field cannot survive a JSON tool
    // result (the list tool would be rejected as lossless-JSON breakage), so the
    // key is dropped instead of carried as undefined.
    if (!Number.isFinite(view.pid)) delete view.pid;
    return view;
  }

  /** One job's public snapshot, or undefined. */
  get(id) {
    this.refreshFromDisk();
    const resolved = this.resolveId(id);
    const record = this.jobs.get(resolved);
    if (record !== undefined) return this.public(record);
    // A silent job retired on settlement is still answerable for a short while,
    // so `bg_output` on the id it handed out says "finished", not "no such job".
    return this.retired.get(resolved);
  }

  /**
   * Finalize a job's log: retire it when it produced nothing, otherwise cap
   * the file and refresh its byte count. Launcher scripts are no longer
   * needed once the process settled.
   * @param {object} record - the job record.
   */
  settleLog(record) {
    if (this.retireSilent(record)) return;
    this.trimLogToCap(record);
    removeJobSidecars(record.logPath);
    record.bytes = this.logSize(record);
  }

  /**
   * Keep a settled log under `maxLogBytes` by rewriting it in place with its
   * newest half. The epoch lets readers notice the retained head moved.
   *
   * A live job is deliberately left alone: its shell may still hold a write
   * handle at the old end of the file (WSL/PowerShell/Git Bash redirect the
   * log themselves), so truncating underneath it makes the next write land at
   * the old offset and leaves a hole of NUL bytes. A job's log is trimmed by
   * settleLog once the process has ended.
   * @param {object} record - a job record with a logPath.
   * @returns {boolean} true when the log was trimmed.
   */
  trimLogToCap(record) {
    if (record === null || typeof record !== 'object' || typeof record.logPath !== 'string') return false;
    const status = record.status;
    // Manager-written logs (a promoted foreground job) use appendFileSync per
    // pass, so trimming between passes is safe. A shell that opened the log
    // itself may keep writing at the old offset, so wait for it to settle.
    if ((status === 'running' || status === 'stopping' || status === 'orphan') && record.promoted !== true) return false;
    let size;
    try {
      size = fs.statSync(record.logPath).size;
    } catch {
      return false;
    }
    if (size <= this.maxLogBytes) return false;
    const keep = Math.max(1024, Math.min(Math.floor(this.maxLogBytes / 2), size));
    try {
      const src = fs.openSync(record.logPath, 'r');
      const buf = Buffer.alloc(keep);
      try {
        fs.readSync(src, buf, 0, keep, size - keep);
      } finally {
        fs.closeSync(src);
      }
      let text = decodeLogBuffer(buf, false);
      const newline = text.indexOf('\n');
      if (newline >= 0) text = text.slice(newline + 1);
      const data = Buffer.from(text, 'utf8');
      const dst = fs.openSync(record.logPath, 'r+');
      try {
        fs.writeSync(dst, data, 0, data.length, 0);
        fs.ftruncateSync(dst, data.length);
      } finally {
        fs.closeSync(dst);
      }
      record.logEpoch = (Number.isFinite(record.logEpoch) ? record.logEpoch : 0) + 1;
      record.bytes = data.length;
      return true;
    } catch (error) {
      this.debug(`trim ${record.id ?? ''} failed: ${String(error)}`);
      return false;
    }
  }

  /**
   * Delete job artifacts in the jobs directory that no current record owns:
   * logs left by older versions or removed records, plus launcher sidecars.
   * Recent files are spared so a concurrently starting host is not disturbed.
   * @param {{minAgeMs?: number, now?: number}} [options] - age guard and clock.
   * @returns {number} how many files were removed.
   */
  cleanupOrphanArtifacts(options = {}) {
    const minAgeMs = Number.isFinite(options.minAgeMs) ? Math.max(0, options.minAgeMs) : ORPHAN_ARTIFACT_MIN_AGE_MS;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    this.ensureDir();
    const referenced = new Set();
    const protect = (record) => {
      if (record === null || typeof record !== 'object' || typeof record.logPath !== 'string') return;
      for (const artifact of jobArtifactPaths(record.logPath)) {
        referenced.add(path.resolve(artifact));
      }
    };
    for (const record of this.jobs.values()) protect(record);
    // This manager may not have read the index since another DSH host saved a
    // job, and its own cleanup timer never refreshes. Protect everything the
    // latest on-disk index references before deleting anything.
    for (const record of readIndexList()) {
      protect(record);
    }
    let entries;
    try {
      entries = fs.readdirSync(jobsDir(), { withFileTypes: true });
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !JOB_ARTIFACT_RE.test(entry.name)) continue;
      const file = path.join(jobsDir(), entry.name);
      if (referenced.has(path.resolve(file))) continue;
      try {
        if (minAgeMs > 0 && now - fs.statSync(file).mtimeMs < minAgeMs) continue;
        fs.unlinkSync(file);
        removed += 1;
      } catch {
        // raced with another cleanup or the file vanished; ignore
      }
    }
    return removed;
  }

  /**
   * Remember a settled job's metadata and final output tail for its
   * conversation card, before the job leaves the list or its log is deleted.
   * @param {object} record - any job record with a public view.
   */
  rememberCard(record) {
    if (record === null || typeof record !== 'object') return;
    const jobId = typeof record.id === 'string' ? record.id : '';
    if (jobId === '') return;
    let job;
    try {
      job = this.public(record);
    } catch {
      return;
    }
    const tail = readLogTailAt(record.logPath, CARD_SNAPSHOT_BYTES);
    const snapshot = {
      job,
      text: tail.text,
      truncated: tail.truncated === true,
      epoch: Number.isFinite(record.logEpoch) ? record.logEpoch : 0,
      at: Date.now(),
    };
    this.cardArchive.delete(jobId);
    this.cardArchive.set(jobId, snapshot);
    const ids = new Set([jobId, ...(Array.isArray(record.registryIds) ? record.registryIds : [])]);
    if (typeof job.id === 'string') ids.add(job.id);
    for (const id of ids) {
      if (typeof id === 'string' && id.length > 0 && id !== jobId) this.cardAliases.set(id, jobId);
    }
    this.pruneCardArchive();
  }

  /** Drop expired/excess card snapshots and aliases whose target is gone. */
  pruneCardArchive(now = Date.now()) {
    for (const [key, snapshot] of this.cardArchive) {
      if (now - snapshot.at > CARD_ARCHIVE_TTL_MS) this.cardArchive.delete(key);
    }
    if (this.cardArchive.size > CARD_ARCHIVE_LIMIT) {
      const oldest = [...this.cardArchive.entries()]
        .sort((a, b) => a[1].at - b[1].at)
        .slice(0, this.cardArchive.size - CARD_ARCHIVE_LIMIT);
      for (const [key] of oldest) this.cardArchive.delete(key);
    }
    if (this.cardAliases.size > 0) {
      for (const [alias, primary] of this.cardAliases) {
        if (!this.cardArchive.has(primary)) this.cardAliases.delete(alias);
      }
    }
  }

  /**
   * Read one conversation card's job state and log. Unlike {@link list}, this
   * also answers for silent jobs and for jobs removed from the sidebar (as
   * long as their bounded card snapshot is still remembered).
   * @param {string} id - job id the card was given.
   * @param {{offset?: number, limit?: number, epoch?: number, tail?: boolean, stateOnly?: boolean}} [options] - read options.
   * @returns {object} `{ok, job, text, offset, size, eof, epoch, reset, truncated}` or an error.
   */
  card(id, options = {}) {
    this.pruneCardArchive();
    this.refreshFromDisk();
    const rawId = String(id ?? '');
    if (rawId.length === 0) return { ok: false, error: 'no such job' };
    const resolved = this.resolveId(rawId);
    const record = this.jobs.get(resolved);
    if (record !== undefined) {
      this.trimLogToCap(record);
      const job = this.public(record);
      if (options.stateOnly === true) return { ok: true, job };
      const epoch = Number.isFinite(record.logEpoch) ? record.logEpoch : 0;
      if (options.tail === true) {
        const read = readLogTailAt(record.logPath, Math.min(Number(options.limit) || 64 * 1024, 64 * 1024));
        return { ok: true, job, ...read, epoch, reset: false };
      }
      const size = this.logSize(record);
      let offset = Number.isFinite(options.offset) ? Math.max(0, options.offset) : 0;
      let reset = false;
      if (Number.isFinite(options.epoch) && options.epoch !== epoch) { offset = 0; reset = true; }
      if (offset > size) { offset = 0; reset = true; }
      const read = readLogAt(record.logPath, offset, Math.min(Number(options.limit) || 64 * 1024, 64 * 1024));
      const running = record.status === 'running' || record.status === 'stopping' || record.status === 'orphan';
      return { ok: true, job, ...read, eof: read.eof && !running, epoch, reset, truncated: false };
    }
    const silent = this.retired.get(resolved) ?? this.retired.get(rawId);
    if (silent !== undefined) {
      if (options.stateOnly === true) return { ok: true, job: silent };
      return { ok: true, job: silent, text: '', offset: 0, size: 0, eof: true, epoch: 0, reset: false, truncated: false };
    }
    const archiveKey = [rawId, resolved, this.cardAliases.get(rawId), this.cardAliases.get(resolved)]
      .find((key) => typeof key === 'string' && this.cardArchive.has(key));
    const snapshot = archiveKey === undefined ? undefined : this.cardArchive.get(archiveKey);
    if (snapshot !== undefined) {
      if (options.stateOnly === true) return { ok: true, job: snapshot.job };
      const size = Buffer.byteLength(snapshot.text ?? '', 'utf8');
      const epochChanged = Number.isFinite(options.epoch) && options.epoch !== snapshot.epoch;
      const reset = (Number.isFinite(options.offset) && options.offset > 0) || epochChanged;
      return {
        ok: true,
        job: snapshot.job,
        text: snapshot.text ?? '',
        offset: size,
        size,
        eof: true,
        epoch: snapshot.epoch,
        reset,
        truncated: snapshot.truncated === true,
      };
    }
    return { ok: false, error: `no such job: ${rawId}` };
  }

  /**
   * Remember that a registry id and a manager id name the same job. Used for
   * jobs that cannot take the registry id as their own (a re-registered orphan,
   * or a promoted job), so both tool families keep working with either id.
   * @param {string} registryId - id issued by ctx.jobs.
   * @param {string} jobId - id of the manager record.
   * @returns {string} the manager id the alias resolves to.
   */
  bindAlias(registryId, jobId) {
    const target = this.resolveId(jobId);
    if (typeof registryId !== 'string' || registryId.length === 0) return target;
    if (registryId === target) {
      this.aliases.delete(registryId);
      this.externalIds.delete(target);
    } else {
      this.aliases.set(registryId, target);
      this.externalIds.set(target, registryId);
      const record = this.jobs.get(target);
      if (record !== undefined) {
        const history = Array.isArray(record.registryIds)
          ? record.registryIds.filter((id) => typeof id === 'string' && id !== record.id && id !== registryId)
          : [];
        history.push(registryId);
        record.registryIds = history;
        // Persist the alias so the next plugin lifetime still recognizes the
        // official row registered under this id.
        this.save();
      }
    }
    return target;
  }

  /**
   * Resolve a public job id (manager or registry) to the stored record id.
   * @param {string} id - any id handed to a tool, the panel, or the API.
   * @returns {string} the manager record id.
   */
  resolveId(id) {
    return this.aliases.get(id) ?? id;
  }

  /** Drop every alias pointing at a removed manager record. */
  forgetAliases(jobId) {
    for (const [alias, target] of this.aliases) {
      if (target === jobId) this.aliases.delete(alias);
    }
    this.externalIds.delete(jobId);
  }

  /**
   * Every job, newest first, optionally filtered by owner session.
   * @param {string} [sessionId] - only this owner's jobs.
   * @returns {object[]} public snapshots.
   */
  list(sessionId) {
    this.refreshFromDisk();
    const all = [...this.jobs.values()]
      .filter((job) => sessionId === undefined || job.sessionId === sessionId)
      .map((job) => this.public(job));
    all.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
    return all;
  }

  /**
   * The grouped view the panel renders: `[本会话]` first, then the other
   * conversations, then a bucket for orphans (no owner).
   * @param {string} activeSessionId - the conversation currently open.
   * @returns {{active: object[], groups: Array<{sessionId: string, cwd: string, jobs: object[]}>, total: number}} grouped jobs.
   */
  grouped(activeSessionId) {
    const bySession = new Map();
    for (const job of this.list()) {
      const key = job.sessionId || '';
      if (!bySession.has(key)) bySession.set(key, []);
      bySession.get(key).push(job);
    }
    const active = bySession.get(activeSessionId) ?? [];
    bySession.delete(activeSessionId);
    const groups = [...bySession.entries()]
      .filter(([, jobs]) => jobs.length > 0)
      .map(([sessionId, jobs]) => ({
        sessionId,
        cwd: jobs[0]?.sessionCwd ?? jobs[0]?.cwd ?? '',
        jobs,
      }))
      .sort((a, b) => (b.jobs[0]?.startedAt ?? 0) - (a.jobs[0]?.startedAt ?? 0));
    return { active, groups, total: this.jobs.size };
  }

  /**
   * Read a job's log from an offset.
   * @param {string} id - the job id.
   * @param {number} offset - byte offset to start from.
   * @param {number} [limit] - max bytes this read.
   * @returns {{ok: boolean, error?: string, status?: string, text?: string, offset?: number, size?: number, eof?: boolean}} read result.
   */
  read(id, offset, limit, epoch) {
    this.refreshFromDisk();
    const resolved = this.resolveId(id);
    const record = this.jobs.get(resolved);
    if (record === undefined) {
      const silent = this.retired.get(resolved);
      if (silent === undefined) return { ok: false, error: `no such job: ${id}` };
      // The job stopped without a single log byte. There is nothing left to
      // read, and it is certainly at EOF.
      return { ok: true, status: silent.status, text: '', offset: 0, size: 0, eof: true, epoch: 0, reset: false };
    }
    // Promoted jobs are mirrored on an interval; flush before reading so a read
    // reflects everything the process has produced by now.
    this.flushes.get(resolved)?.();
    this.trimLogToCap(record);
    const currentEpoch = Number.isFinite(record.logEpoch) ? record.logEpoch : 0;
    const size = this.logSize(record);
    let from = Number.isFinite(offset) ? Math.max(0, offset) : 0;
    let reset = false;
    if (Number.isFinite(epoch) && epoch !== currentEpoch) { from = 0; reset = true; }
    if (from > size) { from = 0; reset = true; }
    const read = readLogAt(record.logPath, from, limit);
    const running = record.status === 'running' || record.status === 'stopping' || record.status === 'orphan';
    return {
      ok: true,
      status: record.status,
      ...read,
      epoch: currentEpoch,
      reset,
      // "eof" means no more output is expected: the read caught the file end
      // AND the process is no longer producing.
      eof: read.eof && !running,
    };
  }

  /**
   * Kill a job. Windows needs `taskkill /T /F` to reach the whole tree a
   * detached shell spawned; POSIX signals the process group.
   * @param {string} id - the job id.
   * @param {string} [reason] - recorded reason.
   * @param {string} [source] - 'manual' when the user pressed Stop in the panel,
   *   'call' when a tool call (bg_kill) asked for it.
   * @returns {{ok: boolean, error?: string, job?: object, alreadyFinished?: boolean}} kill result.
   */
  kill(id, reason, source) {
    this.refreshFromDisk();
    const resolved = this.resolveId(id);
    const live = this.jobs.get(resolved);
    if (live === undefined) {
      const silent = this.retired.get(resolved);
      if (silent !== undefined) return { ok: true, alreadyFinished: true, job: silent };
      return { ok: false, error: `no such job: ${id}` };
    }
    const record = live;
    if (!['running', 'stopping', 'orphan'].includes(record.status)) {
      return { ok: true, alreadyFinished: true, job: this.public(record) };
    }
    record.status = 'stopping';
    record.killReason = reason ?? '';
    record.killSource = source === 'call' ? 'call' : 'manual';
    this.save();
    const handle = this.handles.get(resolved);
    if (handle !== undefined) {
      // A promoted job is a live execution handle, not a detached process:
      // the service terminates the whole managed range, which is exactly what
      // `bg_kill` means for it.
      try {
        handle.kill?.();
      } catch (error) {
        this.debug(`kill ${id} (promoted) failed: ${String(error)}`);
      }
    } else try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(record.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        try {
          process.kill(-record.pid, 'SIGTERM');
        } catch {
          process.kill(record.pid, 'SIGTERM');
        }
      }
    } catch (error) {
      // A process that already exited makes taskkill fail; treat that as done.
      this.debug(`kill ${id} failed: ${String(error)}`);
    }
    // An adopted/orphan job has no child exit handler in this manager; the
    // sweep is what turns its `stopping` state into `killed` after the process
    // is really gone (SIGTERM is asynchronous on POSIX).
    this.ensureSweep();
    // The exit handler flips the status; if it already fired, reflect it now.
    const after = this.jobs.get(resolved);
    if (after !== undefined && after.status === 'stopping' && !pidAlive(after.pid)) {
      after.status = 'killed';
      after.endedAt = after.endedAt ?? Date.now();
      this.settleLog(after);
      this.save();
    }
    const current = this.jobs.get(resolved);
    return { ok: true, job: current !== undefined ? this.public(current) : this.retired.get(resolved) };
  }

  /** Remove a settled job entirely (log file too). */
  remove(id) {
    this.refreshFromDisk();
    const resolved = this.resolveId(id);
    const record = this.jobs.get(resolved);
    if (record === undefined) {
      if (this.retired.delete(resolved)) {
        this.forgetAliases(resolved);
        return { ok: true };
      }
      return { ok: false, error: `no such job: ${id}` };
    }
    if (record.status === 'running' || record.status === 'stopping' || record.status === 'orphan') {
      return { ok: false, error: 'job is still live; kill it first' };
    }
    this.rememberCard(record);
    removeJobArtifacts(record.logPath);
    this.jobs.delete(resolved);
    this.forgetAliases(resolved);
    this.save();
    return { ok: true };
  }

  /**
   * Settled jobs straight from the on-disk index, without merging them into
   * the in-memory list. Another DSH plugin lifetime may share this jobs
   * directory; retention and clear use this view so rows registered by an
   * earlier manager (or left behind in index.json by another process) can
   * still be removed from the official registry and the index.
   * @param {string} [sessionId] - restrict to one owner; omit for all.
   * @returns {object[]} public snapshots of the stored records.
   */
  storedJobs(sessionId) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
    } catch {
      return [];
    }
    const list = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
    return list
      .filter((record) => record !== null && typeof record === 'object'
        && typeof record.id === 'string'
        && (sessionId === undefined || record.sessionId === sessionId))
      .map((record) => this.public(record));
  }

  /**
   * Drop stopped records directly from the on-disk index (and their log
   * files). Used after an official registry row is removed when the matching
   * manager record is not in this process's memory (for example, it was
   * written by another plugin lifetime). Live records are left alone.
   * @param {Iterable<string>} ids - manager or registry ids to drop.
   * @returns {number} how many stored records were removed.
   */
  forgetStored(ids) {
    const wanted = new Set();
    for (const id of ids ?? []) {
      const text = String(id ?? '');
      if (text.length > 0) wanted.add(text);
    }
    if (wanted.size === 0) return 0;
    let removed = 0;
    try {
      this.ensureDir();
      withIndexLock(() => {
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(indexFile(), 'utf8'));
        } catch {
          return;
        }
        const list = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
        const kept = [];
        for (const record of list) {
          const recordIds = [record?.id, ...Array.isArray(record?.registryIds) ? record.registryIds : []]
            .map((id) => String(id ?? ''));
          const live = record?.status === 'running' || record?.status === 'stopping' || record?.status === 'orphan';
          if (!live && recordIds.some((id) => id.length > 0 && wanted.has(id))) {
            this.rememberCard(record);
            removeJobArtifacts(record.logPath);
            if (typeof record?.id === 'string') {
              this.jobs.delete(record.id);
              this.forgetAliases(record.id);
            }
            removed += 1;
          } else {
            kept.push(record);
          }
        }
        if (removed === 0) return;
        const file = indexFile();
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ version: 1, jobs: kept }, null, 2), 'utf8');
        fs.renameSync(tmp, file);
      });
    } catch (error) {
      this.debug(`forget stored failed: ${String(error)}`);
    }
    return removed;
  }

  /** Stop the sweep timer (plugin teardown). Jobs themselves keep running. */
  dispose() {
    this.disposed = true;
    if (this.sweep !== undefined) {
      clearInterval(this.sweep);
      this.sweep = undefined;
    }
    for (const timer of this.mirrors.values()) clearInterval(timer);
    this.mirrors.clear();
    if (this.orphanTimer !== undefined) {
      clearInterval(this.orphanTimer);
      this.orphanTimer = undefined;
    }
    this.flushes.clear();
    // The handles themselves are owned by the subprocess service, which
    // terminates its own on host exit; this only drops our references.
    this.handles.clear();
    this.retired.clear();
    this.cardArchive.clear();
    this.cardAliases.clear();
    this.aliases.clear();
    this.externalIds.clear();
  }
}

/** Module default caps, exported for the row config. */
export { DEFAULT_MAX_LOG_BYTES, DEFAULT_MAX_JOBS, DEFAULT_AUTO_CLEANUP_KEEP };
