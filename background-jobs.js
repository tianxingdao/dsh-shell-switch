/**
 * Bridge between the detached background-session manager and DSH's official
 * job registry (`ctx.jobs`).
 *
 * The manager owns the real OS process and its on-disk log. This bridge only
 * registers the same work with `ctx.jobs` so the conversation panel, the
 * official `job_output` / `job_kill` tools, completion notices, and the stop
 * button all see it. The registry owns the output ring and lifecycle record;
 * the manager stays the source of truth for the process.
 *
 * Two details make the two views agree:
 *
 *  - a new `bg_start` job uses the registry-issued id as its own id, so both
 *    tool families and both panels speak about one id;
 *  - a job that survived a host restart is re-registered under its original
 *    owner when that conversation opens again. Its original `bg-*` id stays
 *    valid through an alias to the new registry id.
 *
 * Registry teardown (`owner disposed`, `jobs service disposed`) is not a job
 * cancel: the detached process deliberately outlives its owner. The bridge
 * settles only the registry record and leaves the process running; the job is
 * picked up again by {@link BackgroundJobBridge#adoptOwner} when the
 * conversation is reopened.
 *
 * @module dsh-shell-switch/background-jobs
 */

import path from 'node:path';

/** The reasons the local registry passes when the owner or service goes away. */
const TEARDOWN_REASONS = new Set(['owner disposed', 'jobs service disposed']);
/** How often a registration checks whether the detached process has settled. */
const SETTLE_POLL_MS = 150;
/** At most this many bytes are read from the log per registry pump pass. */
const SOURCE_READ_BYTES = 128 * 1024;
/** Default number of finished jobs kept per conversation in the official panel. */
export const DEFAULT_OFFICIAL_RETAIN = 20;
/** Upper bound accepted from settings, so a typo cannot become an unbounded rule. */
const MAX_OFFICIAL_RETAIN = 999;
/** Wait for the registry to settle a job before pruning its finished record. */
const CLEANUP_DELAY_MS = 200;
/** Retry a cleanup that raced the registry's own settlement. */
const CLEANUP_RETRY_MS = 300;

/**
 * Clamp a settings value to the usable retention range.
 * @param {unknown} value - the configured value.
 * @returns {number} an integer between 0 and 999 (default when not numeric).
 */
export function normalizeOfficialRetain(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_OFFICIAL_RETAIN;
  return Math.max(0, Math.min(MAX_OFFICIAL_RETAIN, Math.floor(n)));
}

/** Whether a status is final in both the manager and the registry. */
function isTerminal(status) {
  // Manager statuses are exited/killed/failed; official JobView statuses are
  // completed/killed/failed. Including `completed` lets the same guard be
  // used for both views.
  return status === 'exited' || status === 'completed' || status === 'killed' || status === 'failed';
}

/**
 * Map a selected shell dialect to the official kind whose UI label is right.
 * The registry itself only treats the kind as an opaque id namespace; the
 * client uses `bash` and `pwsh` as the two well-known labels.
 * @param {string} [dialect] - `bash`, `wsl`, `powershell`, or undefined.
 * @returns {'bash' | 'pwsh'} the job kind to register.
 */
export function registryJobKind(dialect) {
  return dialect === 'powershell' ? 'pwsh' : 'bash';
}

/**
 * Guess the kind of an existing job from its recorded shell label. Older
 * records have no dialect field, so this is only used when re-registering an
 * orphan after a restart.
 * @param {{ shellLabel?: string }} job - a public background job.
 * @returns {'bash' | 'pwsh'} the job kind to register.
 */
export function registryJobKindForJob(job) {
  return /powershell|\bpwsh\b/i.test(String(job?.shellLabel ?? '')) ? 'pwsh' : 'bash';
}

/**
 * Whether an admission error is the local registry's per-owner limit. The
 * registry exposes the code through `JobError`; the message check also keeps
 * the bridge working against a provider that only has the documented text.
 * @param {unknown} error - an error thrown by `jobs.start`.
 * @returns {boolean} true for JOB_LIMIT_REACHED.
 */
export function isJobLimitError(error) {
  return error?.code === 'JOB_LIMIT_REACHED'
    || /background job limit reached|\bJOB_LIMIT_REACHED\b/i.test(String(error?.message ?? error));
}

/**
 * Turn the registry's limit rejection into an actionable, model-readable
 * message, preserving the limit when the provider names it.
 * @param {unknown} error - the rejection from `jobs.start`.
 * @returns {string} a one-line explanation.
 */
export function formatJobLimitError(error) {
  const match = /limit:\s*(\d+)/i.exec(String(error?.message ?? ''));
  const limit = match === null ? '' : ` (${match[1]} active jobs)`;
  return `background job limit reached for this conversation${limit}; `
    + 'stop an unneeded job with job_kill or bg_kill, wait for it to finish, then retry. '
    + 'The process was not started.';
}

/**
 * The registry-side outcome of one manager job.
 * @param {object | undefined} job - the manager's public snapshot.
 * @returns {object} a JobOutcome.
 */
function outcomeOf(job) {
  if (job === undefined) return { status: 'failed', detail: 'background job record disappeared' };
  if (job.status === 'killed') {
    return {
      status: 'killed',
      ...Number.isInteger(job.exitCode) ? { exitCode: job.exitCode } : {},
    };
  }
  if (job.status === 'failed') {
    return { status: 'failed', detail: job.error ?? 'background job failed' };
  }
  return {
    status: 'completed',
    ...Number.isInteger(job.exitCode) ? { exitCode: job.exitCode } : {},
  };
}

/**
 * Human-readable heading for the official job panel. DSH 0.4 separates the
 * model-facing title (`label`, the raw command) from `description`, which the
 * panel shows when present; older registries simply ignore the extra field.
 * Only a short label that adds information over the command is forwarded, so
 * the panel keeps its own fallback when the model gave no label.
 * @param {unknown} label - short label stored on the manager job.
 * @param {unknown} command - raw command source.
 * @returns {string | undefined} trimmed one-line description, or undefined to omit it.
 */
export function jobDescription(label, command) {
  const text = String(label ?? '').replace(/\s+/g, ' ').trim();
  if (text.length === 0) return undefined;
  const source = String(command ?? '').replace(/\s+/g, ' ').trim();
  if (text === source) return undefined;
  return text;
}

/**
 * Registers detached jobs with `ctx.jobs`, watches their settlement, and
 * maps registry ids back to the manager's records.
 */
export class BackgroundJobBridge {
  /**
   * @param {object} options - bridge collaborators.
   * @param {import('./background.js').BackgroundSessions} options.sessions - the detached job manager.
   * @param {object} options.jobs - the DSH job registry service.
   * @param {(line: string) => void} [options.debug] - optional logger.
   * @param {number} [options.retain] - finished records kept per owner in the official panel.
   */
  constructor({ sessions, jobs, debug = () => {}, retain = DEFAULT_OFFICIAL_RETAIN }) {
    this.sessions = sessions;
    this.jobs = jobs;
    this.debug = debug;
    this.disposed = false;
    this.retain = normalizeOfficialRetain(retain);
    /** @type {Map<string, object>} manager job id → live registration */
    this.registered = new Map();
    /**
     * Registry ids this bridge created, grouped by owner. The official panel
     * also lists jobs from other producers, so retention must never count or
     * remove a job this bridge does not own.
     * @type {Map<string, Set<string>>}
     */
    this.managed = new Map();
    /** @type {Set<string>} owners whose finished records need a retention pass */
    this.cleanupOwners = new Set();
    this.cleanupTimer = undefined;
    this.detachController = undefined;
    this.detachEvents = undefined;
    if (typeof this.jobs?.attachController === 'function') {
      try {
        this.detachController = this.jobs.attachController('dsh-shell-switch');
      } catch (error) {
        this.debug(`jobs attachController failed: ${String(error?.message ?? error)}`);
      }
    }
    // Every id a manager job has ever been registered under belongs to this
    // bridge, even when it was issued to an earlier plugin lifetime. Seed them
    // so retention and clear can also handle rows left over from before a
    // reload instead of letting them pile up in the official panel.
    try {
      const known = [...this.sessions.list()];
      // Records written by another plugin lifetime may exist only on disk.
      if (typeof this.sessions?.storedJobs === 'function') {
        try {
          known.push(...this.sessions.storedJobs());
        } catch (error) {
          this.debug(`seed stored registry ids failed: ${String(error?.message ?? error)}`);
        }
      }
      for (const job of known) {
        const owner = String(job?.sessionId ?? '');
        if (owner === '') continue;
        this.remember(owner, job.id);
        for (const id of Array.isArray(job.registryIds) ? job.registryIds : []) {
          if (typeof id === 'string' && id.length > 0) this.remember(owner, id);
        }
      }
    } catch (error) {
      this.debug(`seed known registry ids failed: ${String(error?.message ?? error)}`);
    }
    // The official panel or DSH itself may remove a finished record (its own
    // Clear action or an explicit registry prune). Mirror such removals into
    // the manager's index.json so it never keeps tasks the panel has dropped.
    if (typeof this.jobs?.events?.subscribe === 'function') {
      try {
        this.detachEvents = this.jobs.events.subscribe({ owners: 'all' }, (event) => {
          if (event?.type !== 'removed' || event.job === undefined) return;
          this.handleRegistryRemoved(event.job);
        });
      } catch (error) {
        this.debug(`jobs events subscribe failed: ${String(error?.message ?? error)}`);
      }
    }
  }

  /**
   * Start a detached job and register it. The job id comes from the registry,
   * so the manager record and the registry record share one id.
   *
   * Any registry admission error is thrown before a process exists. If a
   * producer error somehow happens after the manager created its record, the
   * manager view is returned instead so callers never start a duplicate.
   * @param {object} request - start request.
   * @param {'bash' | 'pwsh'} request.kind - producer kind for the UI.
   * @param {string} request.owner - owning session id.
   * @param {object} request.input - the BackgroundSessions.start input.
   * @returns {object} the manager snapshot with the registry id as its id.
   */
  start({ kind, owner, input }) {
    if (this.disposed) throw new Error('background job bridge is disposed');
    let bgId;
    let bgCreated = false;
    let registryId;
    let registerError;
    try {
      const description = jobDescription(input.label, input.command);
      registryId = this.jobs.start({
        kind,
        label: String(input.command ?? input.label ?? 'background job'),
        ...(description === undefined ? {} : { description }),
        owner,
        output: [{
          read: (fromByte) => this.readSource(bgId, fromByte),
        }],
        run: (handle) => {
          this.remember(owner, handle.id);
          bgId = handle.id;
          const job = this.sessions.start({ ...input, id: handle.id });
          // Always key the registration by the manager's own record id. A
          // public id may already be an alias after a re-registration; using
          // that alias as a key would register the same job again.
          bgId = this.sessions.resolveId(job.id);
          bgCreated = true;
          if (job.id !== handle.id) this.sessions.bindAlias(handle.id, job.id);
          const registration = this.track(bgId, handle.id, owner, kind);
          return this.hooks(bgId, registration);
        },
      });
    } catch (error) {
      registerError = error;
    }
    if (registerError !== undefined) {
      if (bgCreated) {
        // The process exists even though the registry did not keep a record
        // for it. Return the manager view so the caller never starts a second
        // copy; the sidebar and bg_* tools still own this job.
        const job = this.sessions.get(bgId);
        if (job !== undefined) {
          this.debug(`registry start failed after manager start: ${String(registerError?.message ?? registerError)}`);
          return job;
        }
      }
      throw registerError;
    }
    const job = this.sessions.get(bgId);
    if (job === undefined) {
      // The job settled and was retired in the same tick it started; the
      // registry still owns its terminal record, so hand back a minimal view.
      return { id: registryId, kind, label: String(input.command ?? input.label ?? ''), status: 'running' };
    }
    // New jobs normally have the same id on both sides. Return the registry id
    // even in the collision case, where the manager had to mint another id.
    return { ...job, id: registryId };
  }

  /**
   * Re-register an already-running manager job (one that survived a host
   * restart, or a foreground call promoted to background). The registry gets a
   * fresh id; the manager's original id stays valid through an alias.
   * @param {string} bgId - the manager job id.
   * @param {{ owner: string, kind?: 'bash' | 'pwsh' }} options - registration identity.
   * @returns {string | undefined} the new registry id, or undefined when the job is not live.
   */
  registerExisting(bgId, { owner, kind }) {
    if (this.disposed || owner === '') return undefined;
    // The caller may hand over a public id that is already an alias for the
    // manager record. Normalize first so two adoption passes cannot both
    // register the same underlying job under different registry ids.
    const managerId = this.sessions.resolveId(bgId);
    const job = this.sessions.get(managerId);
    if (job === undefined || !['running', 'stopping'].includes(job.status)) return undefined;
    const current = this.registered.get(managerId);
    if (current !== undefined && current.finished === false && current.ownerGone !== true) {
      return current.registryId;
    }
    if (current !== undefined) this.finish(current, {
      status: 'killed',
      detail: 'owner changed; background process continues',
    });
    let registryId;
    try {
      const description = jobDescription(job.label, job.command);
      registryId = this.jobs.start({
        kind: kind ?? registryJobKindForJob(job),
        label: String(job.command ?? job.label ?? 'background job'),
        ...(description === undefined ? {} : { description }),
        owner,
        output: [{
          read: (fromByte) => this.readSource(managerId, fromByte),
        }],
        run: (handle) => {
          this.remember(owner, handle.id);
          this.sessions.bindAlias(handle.id, managerId);
          const registration = this.track(managerId, handle.id, owner, kind ?? registryJobKindForJob(job));
          return this.hooks(managerId, registration);
        },
      });
    } catch (error) {
      this.debug(`re-register ${managerId} failed: ${String(error?.message ?? error)}`);
      return undefined;
    }
    this.debug(`re-registered ${managerId} as ${String(registryId)} for ${owner}`);
    return registryId;
  }

  /**
   * Register every live manager job owned by one conversation. Called when
   * that conversation gets its Agent back after a restart (or after a plugin
   * reload), and when the bridge is first attached.
   * @param {object} agent - the DSH Agent.
   * @returns {number} how many jobs were registered.
   */
  adoptOwner(agent) {
    const owner = String(agent?.id ?? '');
    if (this.disposed || owner === '') return 0;
    for (const registration of [...this.registered.values()]) {
      if (registration.owner === owner && registration.ownerGone === true) this.finish(registration, {
        status: 'killed',
        detail: 'owner changed; background process continues',
      });
    }
    let added = 0;
    for (const job of this.sessions.list(owner)) {
      if (job.status !== 'running' && job.status !== 'stopping') continue;
      const managerId = this.sessions.resolveId(job.id);
      if (this.registered.get(managerId)?.finished === false) continue;
      if (this.registerExisting(job.id, { owner, kind: registryJobKindForJob(job) }) !== undefined) added += 1;
    }
    if (added > 0) this.debug(`adopted ${added} running job(s) for ${owner}`);
    // A previous bridge instance may have left finished records behind; apply
    // the current retention policy as soon as the owner is visible again.
    this.scheduleCleanup(owner);
    return added;
  }

  /**
   * Note that an Agent is going away. The registry will ask the hooks to
   * cancel with a teardown reason; marking the registration here makes the
   * next registration for that owner safe even if the order is reversed.
   * @param {string} owner - the disposed session id.
   */
  ownerDetached(owner) {
    for (const registration of this.registered.values()) {
      if (registration.owner === owner) registration.ownerGone = true;
    }
  }

  /**
   * Change how many finished jobs this bridge keeps per owner. Lowering the
   * number applies immediately to records already in the official panel.
   * @param {number} value - the new limit.
   * @returns {number} the clamped limit.
   */
  setRetain(value) {
    this.retain = normalizeOfficialRetain(value);
    if (!this.disposed) {
      for (const owner of this.managed.keys()) this.scheduleCleanup(owner);
    }
    return this.retain;
  }

  /** Stop watching and release registry records without killing any process. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.cleanupTimer !== undefined) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    this.cleanupOwners.clear();
    for (const registration of [...this.registered.values()]) {
      this.finish(registration, {
        status: 'killed',
        detail: 'shell-switch job registry bridge disposed; background process continues',
      });
    }
    try {
      this.detachEvents?.();
    } catch {
      // The jobs service may already be gone.
    }
    this.detachEvents = undefined;
    try {
      this.detachController?.();
    } catch {
      // The effect that owns the controller may already be gone.
    }
    this.detachController = undefined;
  }

  /** Record that this bridge created one registry id under an owner. */
  remember(owner, registryId) {
    const key = String(owner ?? '');
    if (typeof registryId !== 'string' || registryId.length === 0) return;
    let ids = this.managed.get(key);
    if (ids === undefined) {
      ids = new Set();
      this.managed.set(key, ids);
    }
    ids.add(registryId);
  }

  /**
   * Refresh the ownership set for one owner from the manager's records, so
   * rows registered under an id from an earlier plugin lifetime (saved in
   * `registryIds`) are counted and removable by retention/clear too.
   * @param {string} owner - the owning conversation id.
   * @returns {Set<string> | undefined} the combined id set.
   */
  knownIds(owner) {
    const key = String(owner ?? '');
    if (key === '') return this.managed.get(key);
    let jobs = [];
    try {
      jobs = typeof this.sessions?.list === 'function' ? this.sessions.list(key) : [];
    } catch (error) {
      this.debug(`known ids list ${key} failed: ${String(error?.message ?? error)}`);
    }
    if (typeof this.sessions?.storedJobs === 'function') {
      try {
        for (const job of this.sessions.storedJobs(key)) {
          if (String(job?.sessionId ?? '') !== key) continue;
          if (typeof job.id === 'string' && job.id.length > 0) this.remember(key, job.id);
          for (const id of Array.isArray(job.registryIds) ? job.registryIds : []) {
            if (typeof id === 'string' && id.length > 0) this.remember(key, id);
          }
        }
      } catch (error) {
        this.debug(`known ids stored ${key} failed: ${String(error?.message ?? error)}`);
      }
    }
    for (const job of jobs) {
      if (String(job?.sessionId ?? '') !== key) continue;
      if (typeof job.id === 'string' && job.id.length > 0) this.remember(key, job.id);
      for (const id of Array.isArray(job.registryIds) ? job.registryIds : []) {
        if (typeof id === 'string' && id.length > 0) this.remember(key, id);
      }
    }
    return this.managed.get(key);
  }

  /**
   * Drop the manager record (and its log file) behind a registry row that is
   * being removed, so index.json does not retain tasks that were cleared from
   * the official panel or fell past its retention limit. Live processes are
   * never touched.
   * @param {string} registryId - the registry id of the removed record.
   * @returns {boolean} true when a finished manager record was removed.
   */
  discardManagerRecord(registryId) {
    if (this.disposed || typeof this.sessions?.get !== 'function') return false;
    const id = String(registryId ?? '');
    if (id === '') return false;
    let managerId = id;
    try {
      if (typeof this.sessions.resolveId === 'function') managerId = this.sessions.resolveId(id);
    } catch {
      // keep the original id
    }
    let view;
    try {
      view = this.sessions.get(managerId);
    } catch {
      view = undefined;
    }
    // An old registry id (an alias from an earlier plugin lifetime) can
    // resolve to the same manager record as its current registry id. Removing
    // that obsolete official row must not delete the still-current record or
    // its log; only the row under the record's current public id owns it.
    if (view !== undefined) {
      const currentId = typeof view.id === 'string' ? view.id : managerId;
      if (currentId !== id) return false;
    }
    if (view !== undefined && (view.status === 'running' || view.status === 'stopping' || view.status === 'orphan')) {
      return false;
    }
    let removed = false;
    if (view !== undefined && typeof this.sessions?.remove === 'function') {
      try {
        const result = this.sessions.remove(managerId);
        if (result?.ok === true) {
          this.debug(`removed manager record ${managerId} with registry row ${registryId}`);
          removed = true;
        }
      } catch (error) {
        this.debug(`discard manager record ${managerId} failed: ${String(error?.message ?? error)}`);
      }
    }
    // The record may live only in index.json (written by another plugin
    // lifetime or another host sharing the profile); drop it there as well.
    if (typeof this.sessions?.forgetStored === 'function') {
      try {
        if (this.sessions.forgetStored([id, managerId]) > 0) removed = true;
      } catch (error) {
        this.debug(`forget stored record ${managerId} failed: ${String(error?.message ?? error)}`);
      }
    }
    return removed;
  }

  /** Mirror one registry removal (any producer) onto the manager's index. */
  handleRegistryRemoved(job) {
    if (this.disposed) return;
    const id = typeof job?.id === 'string' ? job.id : '';
    if (id === '') return;
    const owner = String(job?.owner ?? '');
    const ids = this.managed.get(owner);
    if (owner !== '') {
      if (ids !== undefined) {
        ids.delete(id);
        if (ids.size === 0) this.managed.delete(owner);
      }
    }
    this.discardManagerRecord(id);
  }

  /** Queue one owner's finished records for pruning. */
  scheduleCleanup(owner) {
    if (this.disposed) return;
    this.cleanupOwners.add(String(owner ?? ''));
    this.armCleanup(CLEANUP_DELAY_MS);
  }

  /**
   * Remove every FINISHED record this bridge created from the official
   * registry, optionally only for one owner. This is the explicit "clear"
   * action: unlike {@link cleanupOwner}, retention and the noise rules do not
   * matter. Running records and records from other producers are left alone.
   * @param {string} [owner] - restrict to one conversation; omit for all.
   * @returns {number} how many registry records were removed.
   */
  clearFinished(owner) {
    if (
      this.disposed
      || typeof this.jobs?.list !== 'function'
      || typeof this.jobs?.remove !== 'function'
    ) return 0;
    const owners = owner === undefined ? [...this.managed.keys()] : [String(owner ?? '')];
    let removed = 0;
    for (const key of owners) {
      const ids = this.knownIds(key);
      if (ids === undefined) continue;
      let views;
      try {
        views = this.jobs.list(key);
      } catch (error) {
        this.debug(`clear list ${key} failed: ${String(error?.message ?? error)}`);
        continue;
      }
      const byId = new Map(views.map((view) => [view.id, view]));
      for (const id of [...ids]) {
        const view = byId.get(id);
        if (view === undefined) {
          ids.delete(id);
          continue;
        }
        if (!isTerminal(view.status)) continue;
        try {
          this.jobs.remove(id, key);
          ids.delete(id);
          this.discardManagerRecord(id);
          removed += 1;
        } catch (error) {
          const message = String(error?.message ?? error);
          if (/no such job/i.test(message)) {
            ids.delete(id);
            this.discardManagerRecord(id);
          }
          else this.debug(`clear remove ${id} failed: ${message}`);
        }
      }
      if (ids.size === 0) this.managed.delete(key);
    }
    return removed;
  }

  /** Arrange the next cleanup pass. */
  armCleanup(delay) {
    if (this.disposed || this.cleanupTimer !== undefined) return;
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = undefined;
      if (this.disposed) return;
      let retry = false;
      for (const owner of [...this.cleanupOwners]) {
        this.cleanupOwners.delete(owner);
        const result = this.cleanupOwner(owner);
        if (result.pending) {
          this.cleanupOwners.add(owner);
          retry = true;
        }
      }
      if (retry) this.armCleanup(CLEANUP_RETRY_MS);
    }, delay);
    this.cleanupTimer.unref?.();
  }

  /**
   * Prune one owner's finished records in the official registry.
   *
   * The sidebar's two noise rules are mirrored here: a job with no log and a
   * quick successful one-shot are not kept at all. Of the remaining finished
   * records only the newest `retain` stay. Running records are never touched,
   * and records from other producers (native `run_in_background` jobs) are
   * left alone because this bridge only counts the ids it created.
   * @param {string} owner - the owning conversation id.
   * @returns {{removed: number, pending: boolean}} how many records were
   * removed, and whether the registry needs another pass to settle a job.
   */
  cleanupOwner(owner) {
    const key = String(owner ?? '');
    if (
      this.disposed
      || typeof this.jobs?.list !== 'function'
      || typeof this.jobs?.remove !== 'function'
    ) {
      return { removed: 0, pending: false };
    }
    const ids = this.knownIds(key);
    if (ids === undefined) return { removed: 0, pending: false };
    let views;
    try {
      views = this.jobs.list(key);
    } catch (error) {
      this.debug(`retention list ${key} failed: ${String(error?.message ?? error)}`);
      return { removed: 0, pending: false };
    }
    const present = new Set(views.map((view) => view.id));
    for (const id of [...ids]) {
      if (!present.has(id)) ids.delete(id);
    }
    if (ids.size === 0) {
      this.managed.delete(key);
      return { removed: 0, pending: false };
    }

    // An older plugin lifetime may have lost the registry-id history for a
    // job. The official row still points at the same manager log through its
    // output spill path, which identifies it without touching native jobs.
    let ownerJobs = [];
    try {
      if (typeof this.sessions?.list === 'function') ownerJobs = this.sessions.list(key);
    } catch {
      ownerJobs = [];
    }
    const bySpill = new Map();
    for (const job of ownerJobs) {
      if (typeof job?.logPath !== 'string' || job.logPath.length === 0) continue;
      try {
        bySpill.set(path.resolve(job.logPath), job);
      } catch {
        bySpill.set(job.logPath, job);
      }
    }
    const spillOwner = (view) => {
      const paths = Array.isArray(view?.output?.spillPaths) ? view.output.spillPaths : [];
      for (const raw of paths) {
        if (typeof raw !== 'string' || raw.length === 0) continue;
        let resolved = raw;
        try {
          resolved = path.resolve(raw);
        } catch {
          // fall through with the raw string
        }
        const job = bySpill.get(resolved) ?? bySpill.get(raw);
        if (job !== undefined && typeof job.id === 'string' && job.id !== view.id) return job;
      }
      return undefined;
    };
    for (const view of views) {
      if (view.owner !== key || ids.has(view.id)) continue;
      if (spillOwner(view) !== undefined) {
        this.remember(key, view.id);
        ids.add(view.id);
      }
    }

    const finished = [];
    let pending = false;
    for (const view of views) {
      if (view.owner !== key || !ids.has(view.id)) continue;
      if (!isTerminal(view.status)) {
        // Our producer hook has already resolved but the registry may still
        // be draining the output pump before it marks the record terminal.
        const snapshot = this.sessions.get(view.id);
        if (snapshot !== undefined && isTerminal(snapshot.status)) pending = true;
        continue;
      }
      finished.push(view);
    }
    finished.sort((left, right) =>
      (right.finishedAt ?? right.startedAt ?? 0) - (left.finishedAt ?? left.startedAt ?? 0));

    let kept = 0;
    let removed = 0;
    for (const view of finished) {
      let snapshot = this.sessions.get(view.id);
      const viaSpill = snapshot === undefined ? spillOwner(view) : undefined;
      if (viaSpill !== undefined) snapshot = viaSpill;
      // A job may be registered again with a fresh registry id after a
      // plugin reload or owner rebuild. Its previous official record is
      // still terminal, but keeping it would duplicate the row and consume
      // the retention budget, pushing real history out of the panel. Drop
      // such stale ids without touching the current manager record.
      if (viaSpill !== undefined
        || (snapshot !== undefined && typeof snapshot.id === 'string' && snapshot.id !== view.id)) {
        try {
          this.jobs.remove(view.id, key);
          ids.delete(view.id);
          removed += 1;
        } catch (error) {
          const message = String(error?.message ?? error);
          if (/no such job/i.test(message)) ids.delete(view.id);
          else this.debug(`retention remove stale ${view.id} failed: ${message}`);
        }
        continue;
      }
      const silent = snapshot === undefined
        ? (view.output?.total ?? 0) === 0
        : (snapshot.bytes ?? 0) === 0;
      const quick = snapshot?.quickSuccess === true;
      if (!silent && !quick) {
        if (kept < this.retain) {
          kept += 1;
          continue;
        }
      }
      try {
        this.jobs.remove(view.id, key);
        ids.delete(view.id);
        this.discardManagerRecord(view.id);
        removed += 1;
      } catch (error) {
        const message = String(error?.message ?? error);
        if (/still (?:running|stopping)\b/i.test(message)) {
          pending = true;
        } else if (/no such job/i.test(message)) {
          this.discardManagerRecord(view.id);
        } else {
          this.debug(`retention remove ${view.id} failed: ${message}`);
        }
      }
    }
    if (ids.size === 0) this.managed.delete(key);
    if (removed > 0 || pending) {
      this.debug(`retention ${key}: removed ${removed}${pending ? ', retry pending' : ''}`);
    }
    return { removed, pending };
  }

  /** @returns {object} the output source read for one manager job. */
  readSource(bgId, fromByte) {
    const start = Number.isFinite(fromByte) && fromByte > 0 ? fromByte : 0;
    const read = this.sessions.read(bgId, start, SOURCE_READ_BYTES);
    if (read.ok !== true) return { text: '', nextOffset: start, lossy: false };
    const job = this.sessions.get(bgId);
    return {
      text: read.text ?? '',
      nextOffset: Number.isFinite(read.offset) ? read.offset : start,
      lossy: false,
      ...job?.logPath ? { spillPath: job.logPath } : {},
    };
  }

  /** Build the JobHooks for one registration. */
  hooks(bgId, registration) {
    return {
      cancel: (reason) => {
        if (registration.finished) return;
        if (TEARDOWN_REASONS.has(reason)) {
          this.finish(registration, {
            status: 'killed',
            detail: 'background process left running after owner teardown',
          });
          return;
        }
        const result = this.sessions.kill(bgId, reason, 'manual');
        if (result.ok !== true) {
          this.finish(registration, {
            status: 'failed',
            detail: result.error ?? 'unable to stop background job',
          });
        }
      },
      done: registration.done,
    };
  }

  /** Create the registration and poll the manager for its terminal state. */
  track(bgId, registryId, owner, kind) {
    if (this.registered.has(bgId)) {
      const old = this.registered.get(bgId);
      if (old !== undefined) this.finish(old, { status: 'killed', detail: 'replaced by a new registration' });
    }
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const registration = {
      bgId,
      registryId,
      owner,
      kind,
      done,
      resolveDone,
      finished: false,
      ownerGone: false,
      timer: undefined,
    };
    this.registered.set(bgId, registration);
    registration.timer = setInterval(() => {
      if (registration.finished || registration.ownerGone === true) return;
      this.poll(registration);
    }, SETTLE_POLL_MS);
    registration.timer.unref?.();
    this.poll(registration);
    return registration;
  }

  /** Resolve one registration once the manager reports a terminal job. */
  poll(registration) {
    if (registration.finished) return;
    const job = this.sessions.get(registration.bgId);
    if (job === undefined) {
      this.finish(registration, { status: 'failed', detail: 'background job record disappeared' });
      return;
    }
    if (!isTerminal(job.status)) return;
    this.finish(registration, outcomeOf(job));
  }

  /** Settle one registry record exactly once. */
  finish(registration, outcome) {
    if (registration.finished) return;
    registration.finished = true;
    if (registration.timer !== undefined) {
      clearInterval(registration.timer);
      registration.timer = undefined;
    }
    if (this.registered.get(registration.bgId) === registration) this.registered.delete(registration.bgId);
    registration.resolveDone(outcome);
    // Let the registry settle the record first; cleanup retries if the output
    // pump has not finished draining by then.
    this.scheduleCleanup(registration.owner);
  }
}
