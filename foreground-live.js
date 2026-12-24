/**
 * Live mirror of running foreground shell commands for the chat card.
 *
 * A foreground command's output normally reaches the conversation only when the
 * tool call settles, so the card could not show what a long command has already
 * printed. This registry keeps a bounded snapshot of the running process's
 * captured output, keyed by the tool call id the card knows. The card polls it
 * while the command runs; the entry disappears as soon as the execution settles
 * (or is promoted to a background job, whose own log takes over).
 *
 * The mirror never owns the process and never consumes either output ring: it
 * only observes the non-consuming `readFrom(0)` snapshots the executor already
 * exposes, so it cannot change what the tool returns.
 * @module dsh-shell-switch/foreground-live
 */

/** How often the captured output rings are sampled while a command runs. */
export const DEFAULT_LIVE_POLL_MS = 250;
/** A dispatched call that never reaches the executor is forgotten after this. */
const DEFAULT_PENDING_TTL_MS = 10 * 60_000;
/** Bound on remembered pending calls for one owner + command. */
const DEFAULT_MAX_PENDING = 64;

/** Read one non-consuming snapshot from an output ring. */
function readSnapshot(reader) {
  if (reader === undefined || reader === null || typeof reader.readFrom !== 'function') return undefined;
  try {
    return reader.readFrom(0);
  } catch {
    return undefined;
  }
}

/** Are these the shell tool names whose running output the card mirrors? */
export function isShellToolName(name) {
  return name === 'bash' || name === 'pwsh';
}

/** Combine the two captured streams the way the final result is presented. */
export function joinLiveOutput(stdout, stderr) {
  const out = String(stdout ?? '');
  const err = String(stderr ?? '');
  if (out.length === 0) return err;
  if (err.length === 0) return out;
  return `${out}${out.endsWith('\n') ? '' : '\n'}${err}`;
}

/**
 * Owns the live snapshots and the pending-call queue used to match a tool call
 * with the shell execution it triggers.
 */
export class ForegroundLive {
  /**
   * @param {object} [options] - mirror tuning.
   * @param {number} [options.pollMs] - sampling interval for running commands.
   * @param {() => number} [options.now] - clock, injected by tests.
   */
  constructor({ pollMs = DEFAULT_LIVE_POLL_MS, now = () => Date.now() } = {}) {
    this.pollMs = Math.max(50, Math.floor(Number(pollMs) || DEFAULT_LIVE_POLL_MS));
    this.now = now;
    /** @type {Map<string, object>} running tool call id → live entry */
    this.running = new Map();
    /** @type {Map<string, {callId: string, at: number}[]>} owner + command → pending calls */
    this.pending = new Map();
  }

  /** One queue key from an owner (session id) and the exact command source. */
  keyOf(owner, command) {
    return `${String(owner ?? '')}\u0000${String(command ?? '')}`;
  }

  /**
   * Remember a dispatched shell tool call so its execution can be matched.
   * @param {string} owner - owning session id.
   * @param {string} callId - the tool call id shown on the chat row.
   * @param {string} command - the command text the executor will run.
   */
  noteCall(owner, callId, command) {
    const id = typeof callId === 'string' ? callId : '';
    const text = typeof command === 'string' ? command : '';
    if (id.length === 0 || text.length === 0) return;
    const key = this.keyOf(owner, text);
    const list = this.pending.get(key) ?? [];
    list.push({ callId: id, at: this.now() });
    if (list.length > DEFAULT_MAX_PENDING) list.splice(0, list.length - DEFAULT_MAX_PENDING);
    this.pending.set(key, list);
  }

  /**
   * Forget pending calls for one tool call id (it failed, was denied, or ended).
   * @param {string} callId - the tool call id.
   */
  dropCall(callId) {
    const id = typeof callId === 'string' ? callId : '';
    if (id.length === 0) return;
    for (const [key, list] of [...this.pending]) {
      const next = list.filter((entry) => entry.callId !== id);
      if (next.length === 0) this.pending.delete(key);
      else this.pending.set(key, next);
    }
  }

  /**
   * Take the oldest pending call matching this owner and command.
   * @param {string} owner - owning session id.
   * @param {string} command - the command the executor is starting.
   * @returns {string | undefined} the matched tool call id.
   */
  takeCall(owner, command) {
    const key = this.keyOf(owner, command);
    const list = this.pending.get(key);
    if (list === undefined || list.length === 0) return undefined;
    const now = this.now();
    while (list.length > 0 && now - list[0].at > DEFAULT_PENDING_TTL_MS) list.shift();
    if (list.length === 0) {
      this.pending.delete(key);
      return undefined;
    }
    const [entry] = list.splice(0, 1);
    if (list.length === 0) this.pending.delete(key);
    return entry.callId;
  }

  /**
   * Start mirroring one execution's observed output for its tool call.
   * @param {object} options - execution identity.
   * @param {string} options.owner - owning session id.
   * @param {string} options.command - executed command source.
   * @param {string} [options.cwd] - working directory the command runs in.
   * @param {string} [options.shellLabel] - shell display label.
   * @param {object} options.handle - the executor's execution handle.
   * @returns {{callId: string, finish: () => void} | undefined} the mirror
   * entry when a pending call matched; undefined otherwise.
   */
  attach({ owner, command, cwd = '', shellLabel = '', handle }) {
    const callId = this.takeCall(owner, command);
    if (callId === undefined) return undefined;
    const entry = {
      callId,
      command: String(command ?? ''),
      cwd: String(cwd ?? ''),
      shellLabel: String(shellLabel ?? ''),
      startedAt: this.now(),
      updatedAt: this.now(),
      stdout: '',
      stderr: '',
      truncated: false,
    };
    this.running.set(callId, entry);
    const sample = () => {
      if (this.running.get(callId) !== entry) return;
      const out = readSnapshot(handle?.observed?.stdout);
      const err = readSnapshot(handle?.observed?.stderr);
      if (out !== undefined) {
        entry.stdout = String(out.text ?? '');
        if (out.lossy === true) entry.truncated = true;
      }
      if (err !== undefined) {
        entry.stderr = String(err.text ?? '');
        if (err.lossy === true) entry.truncated = true;
      }
      entry.updatedAt = this.now();
    };
    sample();
    const timer = setInterval(sample, this.pollMs);
    timer.unref?.();
    let stopped = false;
    const finish = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      try {
        sample();
      } catch {
        // The output rings are best-effort once the process is gone.
      }
      if (this.running.get(callId) === entry) this.running.delete(callId);
    };
    const baseResult = handle?.result;
    if (typeof baseResult === 'function') {
      handle.result = function mirroredResult() {
        let pending;
        try {
          pending = baseResult.call(handle);
        } catch (error) {
          finish();
          throw error;
        }
        return Promise.resolve(pending).then(
          (value) => { finish(); return value; },
          (error) => { finish(); throw error; },
        );
      };
    }
    return { callId, finish };
  }

  /**
   * Read the live snapshot for one tool call id.
   * @param {string} callId - the tool call id shown on the chat row.
   * @returns {object | undefined} a JSON-clean snapshot, or undefined when the
   * call is not running (or the mirror has ended).
   */
  snapshot(callId) {
    const entry = this.running.get(String(callId ?? ''));
    if (entry === undefined) return undefined;
    return {
      callId: entry.callId,
      command: entry.command,
      cwd: entry.cwd,
      shellLabel: entry.shellLabel,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      stdout: entry.stdout,
      stderr: entry.stderr,
      output: joinLiveOutput(entry.stdout, entry.stderr),
      truncated: entry.truncated === true,
    };
  }
}
