/**
 * Tests for the bridge between the detached background manager and DSH's
 * official job registry.
 *
 * A small in-memory registry fake exercises only the contract the bridge uses:
 * `start`, `kill`'s cancel hook, the producer `done` promise, and owner
 * teardown. The child processes are real (short Node scripts), so settlement
 * and the outliving-detached-process rule are tested against something that
 * actually runs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-switch-registry-'));
process.env.DSH_HOME = tempHome;

const { BackgroundSessions } = await import('../background.js');
const { BackgroundJobBridge, formatJobLimitError, isJobLimitError, jobDescription, registryJobKind } = await import('../background-jobs.js');
const { buildBackgroundTools } = await import('../background-tools.js');

/** True while the OS process exists (Windows EPERM still means alive). */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** Poll a predicate until it is truthy. */
async function waitFor(check, { timeout = 8000, interval = 50, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

/**
 * Wait for a detached child's settlement without letting Node 20/22's test
 * runner decide the event loop is empty first: the child is `unref()`ed on
 * purpose (so a real host can exit), but a test must keep its own loop alive
 * while it awaits that child's exit. Keeping a ref'd timeout in the race both
 * holds the loop open and turns a genuine hang into a readable failure.
 */
async function withTestTimeout(promise, timeout, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${message}`)), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The subset of `ctx.jobs` the bridge uses, with the same important semantics:
 * ids are issued by the registry, `done` settles one record, cancel receives a
 * verbatim reason, and the owner's teardown asks producers to cancel.
 */
let fakeJobsSerial = 0;

class FakeJobs {
  constructor({ rejectStart = false, limit = 10 } = {}) {
    this.rejectStart = rejectStart;
    this.limit = limit;
    this.records = new Map();
    this.sequence = 0;
    // Real registry ids are unique across registry lifetimes. The tests share
    // one temp profile, so a per-instance prefix keeps an id issued in one
    // test from colliding with a persisted job id from an earlier test.
    this.serial = ++fakeJobsSerial;
    this.attached = 0;
    this.listeners = new Set();
  }

  get events() {
    return {
      subscribe: (_filter, listener) => {
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
    };
  }

  attachController(name) {
    this.attached += 1;
    this.controllerName = name;
    return () => {
      this.attached -= 1;
    };
  }

  start(spec) {
    if (this.rejectStart) {
      const error = new Error(`background job limit reached for this owner (limit: ${this.limit}); stop a job and retry`);
      error.code = 'JOB_LIMIT_REACHED';
      throw error;
    }
    const live = [...this.records.values()].filter(
      (record) => record.owner === spec.owner && (record.status === 'running' || record.status === 'stopping'),
    );
    if (live.length >= this.limit) {
      const error = new Error(`background job limit reached for this owner (limit: ${this.limit})`);
      error.code = 'JOB_LIMIT_REACHED';
      throw error;
    }
    const id = `${spec.kind}-${this.serial}-${++this.sequence}`;
    const record = {
      id,
      spec,
      owner: spec.owner,
      status: 'running',
      settled: false,
      outcome: undefined,
      removed: false,
      startedAt: Date.now(),
      finishedAt: undefined,
    };
    const handle = { id, append() {}, updateProgress() {} };
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    record.done = done;
    record.resolveDone = resolveDone;
    record.hooks = spec.run(handle);
    Promise.resolve(record.hooks.done).then(
      (outcome) => {
        if (record.settled) return;
        record.settled = true;
        record.status = outcome.status;
        record.outcome = outcome;
        record.finishedAt = Date.now();
        resolveDone(outcome);
      },
      (error) => {
        record.settled = true;
        record.status = 'failed';
        record.outcome = { status: 'failed', detail: String(error?.message ?? error) };
        record.finishedAt = Date.now();
        resolveDone(record.outcome);
      },
    );
    this.records.set(id, record);
    return id;
  }

  /** The part of JobView the bridge's retention pass consumes. */
  list(caller) {
    return [...this.records.values()]
      .filter((record) => record.owner === caller && record.removed !== true)
      .map((record) => ({
        id: record.id,
        kind: record.spec.kind,
        label: record.spec.label,
        owner: record.owner,
        status: record.status,
        startedAt: record.startedAt,
        ...record.finishedAt === undefined ? {} : { finishedAt: record.finishedAt },
        output: {
          total: record.outputTotal ?? 0,
          earliest: 0,
          ...Array.isArray(record.spillPaths) && record.spillPaths.length > 0 ? { spillPaths: record.spillPaths } : {},
        },
      }));
  }

  /** Remove one settled record. A tombstone stays so tests can inspect it. */
  remove(id, _caller) {
    const record = this.records.get(id);
    if (record === undefined || record.removed === true) throw new Error(`no such job: ${id}`);
    if (record.status === 'running' || record.status === 'stopping') {
      throw new Error(`job ${id} is still ${record.status}; kill it and wait for settlement before removing it`);
    }
    record.removed = true;
    for (const listener of [...this.listeners]) {
      listener({ type: 'removed', job: { id: record.id, owner: record.owner } });
    }
  }

  kill(id, _caller, reason) {
    const record = this.records.get(id);
    if (record === undefined) throw new Error(`no such job: ${id}`);
    if (record.settled) return 'already-finished';
    record.hooks.cancel(reason);
    record.status = 'stopping';
    return 'requested';
  }

  /** The owner/session was disposed: cancel with the registry's teardown reason and drop. */
  async teardownOwner(owner) {
    const owned = [...this.records.values()].filter((record) => record.owner === owner);
    for (const record of owned) {
      if (!record.settled) record.hooks.cancel('owner disposed');
    }
    await withTestTimeout(Promise.all(owned.map((record) => record.done)), 8000, `owner ${owner} teardown`);
    for (const record of owned) {
      record.removed = true;
      this.records.delete(record.id);
    }
  }

  /** Wait until a record settles, then return it. */
  async settled(id) {
    const record = this.records.get(id);
    if (record === undefined) throw new Error(`no such job: ${id}`);
    await withTestTimeout(record.done, 8000, `registry job ${id} to settle`);
    return record;
  }
}

/** A real detached Node process that writes a line and stays alive until killed. */
function longRunningNode(line = 'running') {
  return {
    argv: [
      process.execPath,
      '-e',
      `console.log(${JSON.stringify(line)}); setInterval(() => {}, 1000);`,
    ],
    command: 'node long-running.js',
    cwd: tempHome,
    label: '测试后台任务',
    shellLabel: 'Node',
    sessionId: 'session-a',
    sessionCwd: tempHome,
  };
}

/** Make a manager job look older than the quick-success window without waiting. */
function backdate(sessions, id) {
  const record = sessions.jobs.get(sessions.resolveId(id));
  assert.ok(record !== undefined, 'manager record exists');
  record.startedAt = Date.now() - 60_000;
}

/** Build the four tools with a bridge getter, as the Host mount does. */
function backgroundTools({ sessions, bridge }) {
  const defs = buildBackgroundTools({
    sessions,
    resolve: async () => ({
      argv: longRunningNode('from tool').argv,
      cwd: tempHome,
      shellLabel: 'Node',
      dialect: 'bash',
    }),
    defineTool: (definition) => definition,
    ToolArgsError: class ToolArgsError extends Error {},
    jobRegistry: () => bridge,
  });
  return Object.fromEntries(defs.map((definition) => [definition.name, definition]));
}

test('registryJobKind maps only PowerShell to pwsh', () => {
  assert.equal(registryJobKind('powershell'), 'pwsh');
  assert.equal(registryJobKind('wsl'), 'bash');
  assert.equal(registryJobKind('bash'), 'bash');
  assert.equal(registryJobKind(undefined), 'bash');
});

test('the limit rejection is detected and rendered as an actionable message', () => {
  const error = Object.assign(new Error('background job limit reached for this owner (limit: 10); retry later'), {
    code: 'JOB_LIMIT_REACHED',
  });
  assert.equal(isJobLimitError(error), true);
  assert.match(formatJobLimitError(error), /background job limit reached/);
  assert.match(formatJobLimitError(error), /10 active jobs/);
  assert.match(formatJobLimitError(error), /process was not started/);
});

test('bridge.start registers with the registry id and streams the manager log', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {} });
  let id;
  try {
    assert.equal(jobs.attached, 1, 'the bridge attaches its own controller as a fallback');
    const script = {
      ...longRunningNode('hello from bg'),
      argv: [process.execPath, '-e', "console.log('hello from bg'); setTimeout(() => process.exit(0), 500);"],
      label: '问候任务',
    };
    const job = bridge.start({ kind: 'bash', owner: 'session-a', input: script });
    id = job.id;
    assert.match(id, /^bash-/);
    assert.equal(job.id, id);
    assert.equal(sessions.get(id)?.id, id);
    const record = jobs.records.get(id);
    assert.equal(record.spec.kind, 'bash');
    assert.equal(record.spec.owner, 'session-a');
    assert.equal(record.spec.label, 'node long-running.js');
    assert.equal(record.spec.description, '问候任务', 'the model label becomes the panel description');
    assert.equal(record.spec.output.length, 1);
    await waitFor(() => bridge.readSource(id, 0).text.includes('hello from bg'), { message: 'job output in log' });
    const source = bridge.readSource(id, 0);
    assert.equal(source.lossy, false);
    assert.ok(source.nextOffset > 0);
    assert.match(source.spillPath, /\.log$/);
    const settled = await jobs.settled(id);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.outcome.exitCode, 0);
    assert.equal(sessions.get(id)?.status, 'exited');
  } finally {
    if (id !== undefined && sessions.get(id)?.status === 'running') sessions.kill(id, 'cleanup', 'call');
    bridge.dispose();
    sessions.dispose();
  }
});

test('a registry kill stops the detached process and settles the job', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {} });
  let id;
  try {
    id = bridge.start({ kind: 'bash', owner: 'session-a', input: longRunningNode() }).id;
    const job = await waitFor(() => {
      const current = sessions.get(id);
      return current?.pid !== undefined && current.status === 'running' ? current : undefined;
    }, { message: 'running job with pid' });
    jobs.kill(id, 'session-a', 'test stop');
    const record = await jobs.settled(id);
    assert.equal(record.outcome.status, 'killed');
    assert.equal(record.status, 'killed');
    await waitFor(() => !pidAlive(job.pid), { message: 'process exit' });
    assert.equal(sessions.get(id)?.status, 'killed');
  } finally {
    if (id !== undefined && pidAlive(sessions.get(id)?.pid)) sessions.kill(id, 'cleanup', 'call');
    bridge.dispose();
    sessions.dispose();
  }
});

test('owner teardown settles only the registry record and the job is adopted on reopen', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {} });
  let currentId;
  try {
    const first = bridge.start({ kind: 'bash', owner: 'session-a', input: longRunningNode() });
    currentId = first.id;
    assert.equal(jobs.records.get(first.id)?.spec.description, '测试后台任务');
    const running = await waitFor(() => {
      const current = sessions.get(currentId);
      return current?.pid !== undefined ? current : undefined;
    }, { message: 'running job' });
    bridge.ownerDetached('session-a');
    await jobs.teardownOwner('session-a');

    assert.equal(jobs.records.has(currentId), false, 'the owner’s registry record is dropped');
    assert.equal(sessions.get(currentId)?.status, 'running', 'the detached process keeps running');
    assert.equal(pidAlive(running.pid), true);

    assert.equal(bridge.adoptOwner({ id: 'session-a' }), 1);
    assert.equal(bridge.adoptOwner({ id: 'session-a' }), 0, 'a second adoption pass must not duplicate the record');
    const reopened = [...jobs.records.values()].filter((record) => record.owner === 'session-a');
    assert.equal(reopened.length, 1);
    currentId = reopened[0].id;
    assert.notEqual(currentId, first.id);
    assert.equal(reopened[0].spec.label, 'node long-running.js');
    assert.equal(reopened[0].spec.description, '测试后台任务', 're-registration keeps the description');
    assert.equal(sessions.get(currentId)?.id, currentId, 'the reopened registry id is used for display');
    assert.equal(sessions.get(first.id)?.id, currentId, 'the old manager id still resolves to the same job');
    assert.equal(sessions.read(first.id, 0, 4096).ok, true);

    jobs.kill(currentId, 'session-a', 'stop reopened job');
    const settled = await jobs.settled(currentId);
    assert.equal(settled.outcome.status, 'killed');
    await waitFor(() => !pidAlive(running.pid), { message: 'adopted process exit' });
    currentId = undefined;
  } finally {
    if (currentId !== undefined && pidAlive(sessions.get(currentId)?.pid)) sessions.kill(currentId, 'cleanup', 'call');
    bridge.dispose();
    sessions.dispose();
  }
});

test('bg_start returns the registry id and bg_kill accepts the same id', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {} });
  const tools = backgroundTools({ sessions, bridge });
  let id;
  try {
    const started = await tools.bg_start.execute(
      { command: 'node long-running.js', label: '统一 id', workdir: tempHome },
      { agent: { id: 'session-a' } },
    );
    assert.equal(started.ok, true);
    id = started.jobId;
    assert.equal(jobs.records.has(id), true, 'the id is the registry-issued one');
    assert.equal(jobs.records.get(id)?.spec.description, '统一 id', 'bg_start label becomes the panel description');
    assert.equal(sessions.get(id)?.id, id);
    assert.equal(Number.isInteger(started.pid), true);

    const stopped = await tools.bg_kill.execute({ job_id: id, reason: 'test cleanup' });
    assert.equal(stopped.ok, true);
    const record = await jobs.settled(id);
    assert.equal(record.outcome.status, 'killed');
    await waitFor(() => !pidAlive(started.pid), { message: 'tool-started process exit' });
    id = undefined;
  } finally {
    if (id !== undefined) sessions.kill(id, 'cleanup', 'call');
    bridge.dispose();
    sessions.dispose();
  }
});

test('bg_start turns JOB_LIMIT_REACHED into a readable error without starting a process', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs({ rejectStart: true });
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {} });
  const tools = backgroundTools({ sessions, bridge });
  try {
    const jobsBefore = sessions.list().length;
    const started = await tools.bg_start.execute(
      { command: 'node long-running.js', label: '不应该启动', workdir: tempHome },
      { agent: { id: 'session-a' } },
    );
    assert.equal(started.ok, false);
    assert.match(started.error, /background job limit reached/);
    assert.match(started.error, /process was not started/);
    assert.equal(sessions.list().length, jobsBefore);
    assert.equal(jobs.records.size, 0);
  } finally {
    bridge.dispose();
    sessions.dispose();
  }
});

test('the official panel drops quick/silent jobs and keeps only the newest finished ones', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  // A native (unmanaged) job in the same conversation must not be counted or
  // removed by this bridge's retention pass.
  jobs.records.set('native-1', {
    id: 'native-1',
    spec: { kind: 'bash', label: 'native background job' },
    owner: 'session-a',
    status: 'completed',
    settled: true,
    removed: false,
    startedAt: Date.now() - 10_000,
    finishedAt: Date.now() - 9_000,
    outputTotal: 12,
  });
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {}, retain: 2 });
  const started = new Set();
  try {
    const silent = bridge.start({
      kind: 'bash',
      owner: 'session-a',
      input: {
        ...longRunningNode(),
        argv: [process.execPath, '-e', 'process.exit(0)'],
        command: 'node silent.js',
        label: 'silent',
      },
    });
    started.add(silent.id);
    await jobs.settled(silent.id);
    await waitFor(() => jobs.records.get(silent.id)?.removed === true, {
      message: 'silent job removed from the official panel',
    });

    const quick = bridge.start({
      kind: 'bash',
      owner: 'session-a',
      input: {
        ...longRunningNode(),
        argv: [process.execPath, '-e', "console.log('quick'); setTimeout(() => process.exit(0), 150)"],
        command: 'node quick.js',
        label: 'quick',
      },
    });
    started.add(quick.id);
    await jobs.settled(quick.id);
    await waitFor(() => jobs.records.get(quick.id)?.removed === true, {
      message: 'quick success removed from the official panel',
    });

    const kept = [];
    for (const n of [1, 2, 3]) {
      const job = bridge.start({
        kind: 'bash',
        owner: 'session-a',
        input: {
          ...longRunningNode(),
          argv: [
            process.execPath,
            '-e',
            `console.log('kept ${n}'); setTimeout(() => process.exit(0), 250)`,
          ],
          command: `node kept-${n}.js`,
          label: `kept-${n}`,
        },
      });
      started.add(job.id);
      // Mark it as a long-running job before it exits, so it is not mistaken
      // for a quick one-shot and dropped by the noise filter.
      backdate(sessions, job.id);
      const running = await waitFor(() => {
        const current = sessions.get(job.id);
        return current?.bytes > 0 ? current : undefined;
      }, { message: `kept-${n} output` });
      assert.equal(running.quickSuccess, false);
      const settled = await jobs.settled(job.id);
      assert.equal(settled.status, 'completed');
      assert.equal(settled.outcome.exitCode, 0);
      kept.push(job.id);
    }

    await waitFor(() => jobs.records.get(kept[0])?.removed === true, {
      message: 'oldest finished record removed past the retention limit',
    });
    await waitFor(() => jobs.records.get(kept[2])?.removed === false, {
      message: 'newest finished record retained',
    });
    assert.equal(jobs.records.get(kept[1])?.removed, false, 'second newest retained');
    assert.equal(jobs.records.get(kept[2])?.removed, false, 'newest retained');
    assert.equal(jobs.records.get('native-1')?.removed, false, 'unmanaged records are left alone');
  } finally {
    for (const id of started) {
      if (sessions.get(id)?.status === 'running') sessions.kill(id, 'cleanup', 'call');
    }
    bridge.dispose();
    sessions.dispose();
  }
});

test('a nonzero exit carries its exit code so the panel marks it failed, not done', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {} });
  let id;
  try {
    const job = bridge.start({
      kind: 'bash',
      owner: 'session-a',
      input: {
        ...longRunningNode(),
        argv: [
          process.execPath,
          '-e',
          "console.log('failed task'); setTimeout(() => process.exit(3), 200)",
        ],
        command: 'node failed.js',
        label: '失败任务',
      },
    });
    id = job.id;
    const settled = await jobs.settled(id);
    // The official panel maps `completed` + a nonzero exitCode to its failed
    // state (see dsh-client-ui-jobs' activityStatusOf); a zero exit is `done`.
    assert.equal(settled.status, 'completed');
    assert.equal(settled.outcome.status, 'completed');
    assert.equal(settled.outcome.exitCode, 3);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(jobs.records.get(id)?.removed, false, 'a failed job is retained');
  } finally {
    if (id !== undefined && sessions.get(id)?.status === 'running') sessions.kill(id, 'cleanup', 'call');
    bridge.dispose();
    sessions.dispose();
  }
});

test('lowering the retention limit trims records already in the official panel', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {}, retain: 5 });
  const started = new Set();
  try {
    const ids = [];
    for (const n of [1, 2, 3]) {
      const job = bridge.start({
        kind: 'bash',
        owner: 'session-a',
        input: {
          ...longRunningNode(),
          argv: [
            process.execPath,
            '-e',
            `console.log('trim ${n}'); setTimeout(() => process.exit(0), 200)`,
          ],
          command: `node trim-${n}.js`,
          label: `trim-${n}`,
        },
      });
      started.add(job.id);
      backdate(sessions, job.id);
      await jobs.settled(job.id);
      ids.push(job.id);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(ids.every((id) => jobs.records.get(id)?.removed === false), true, 'all three fit the old limit');

    bridge.setRetain(1);
    await waitFor(() => jobs.records.get(ids[0])?.removed === true, {
      message: 'oldest record trimmed after lowering the limit',
    });
    await waitFor(() => jobs.records.get(ids[1])?.removed === true, {
      message: 'second-oldest record trimmed after lowering the limit',
    });
    assert.equal(jobs.records.get(ids[2])?.removed, false, 'newest retained after lowering the limit');
  } finally {
    for (const id of started) {
      if (sessions.get(id)?.status === 'running') sessions.kill(id, 'cleanup', 'call');
    }
    bridge.dispose();
    sessions.dispose();
  }
});

test('clearFinished removes only this bridge\'s settled records for the requested owner', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {}, retain: 10 });
  try {
    const failedJob = (owner, label) => bridge.start({
      kind: 'bash',
      owner,
      input: {
        ...longRunningNode(),
        argv: [process.execPath, '-e', `console.log(${JSON.stringify(label)}); process.exit(1)`],
        command: `node ${label}.js`,
        label,
      },
    });
    const a = failedJob('session-a', 'clear-a');
    const b = failedJob('session-b', 'clear-b');
    await jobs.settled(a.id);
    await jobs.settled(b.id);
    // A record from another producer must never be touched by this bridge.
    jobs.records.set('native-1', {
      id: 'native-1',
      spec: { kind: 'bash', label: 'native' },
      owner: 'session-a',
      status: 'completed',
      startedAt: Date.now(),
      finishedAt: Date.now(),
      removed: false,
    });

    assert.equal(bridge.clearFinished('session-a'), 1);
    assert.equal(jobs.records.get(a.id)?.removed, true, 'the finished plugin record is removed');
    assert.equal(jobs.records.get(b.id)?.removed, false, 'another conversation keeps its record');
    assert.equal(jobs.records.get('native-1')?.removed, false, 'another producer keeps its record');

    assert.equal(bridge.clearFinished(), 1);
    assert.equal(jobs.records.get(b.id)?.removed, true, 'omitting the owner clears every conversation');
  } finally {
    bridge.dispose();
    sessions.dispose();
  }
});

test('a registry id from an earlier plugin lifetime is still recognized after reload', async () => {
  const jobs = new FakeJobs();
  const owner = 'session-reload';
  let originalId;
  let pid;
  const sessions1 = new BackgroundSessions({ debug: () => {} });
  const bridge1 = new BackgroundJobBridge({ sessions: sessions1, jobs, debug: () => {} });
  let sessions2;
  let bridge2;
  let sessions3;
  let bridge3;
  try {
    const first = bridge1.start({ kind: 'bash', owner, input: { ...longRunningNode('reload'), sessionId: owner } });
    originalId = first.id;
    await waitFor(() => {
      const current = sessions1.jobs.get(originalId);
      return current?.status === 'running' && Number.isInteger(current.pid) ? current : undefined;
    }, { message: 'running job' });
    pid = sessions1.jobs.get(originalId).pid;

    // First plugin reload: the old registry row stays behind as a terminal
    // record while the detached process keeps running.
    bridge1.dispose();
    sessions1.dispose();
    await waitFor(() => jobs.records.get(originalId)?.status === 'killed', { message: 'old registry row settled' });
    assert.equal(jobs.records.get(originalId)?.removed, false, 'the old official row is left behind');

    sessions2 = new BackgroundSessions({ debug: () => {} });
    bridge2 = new BackgroundJobBridge({ sessions: sessions2, jobs, debug: () => {} });
    assert.equal(bridge2.adoptOwner({ id: owner }), 1, 'the surviving process is re-registered');
    const adopted = [...jobs.records.values()].find(
      (record) => record.owner === owner && record.removed === false && record.status === 'running',
    );
    assert.ok(adopted, 'a fresh registry record exists');
    const adoptedId = adopted.id;
    assert.notEqual(adoptedId, originalId);
    let view = sessions2.get(originalId);
    assert.equal(view?.id, adoptedId);
    assert.deepEqual(view?.registryIds, [originalId, adoptedId], 'both the old and the new row id are known');
    assert.equal(sessions2.read(originalId, 0, 4096).ok, true, 'the old id still reads the same log');

    // Second plugin reload: the alias written by the previous adoption was
    // persisted, so /jobs already reports the official row id before any
    // re-adoption happens.
    bridge2.dispose();
    sessions2.dispose();
    await waitFor(() => jobs.records.get(adoptedId)?.status === 'killed', { message: 'adopted registry row settled' });
    sessions3 = new BackgroundSessions({ debug: () => {} });
    bridge3 = new BackgroundJobBridge({ sessions: sessions3, jobs, debug: () => {} });
    view = sessions3.get(adoptedId);
    assert.equal(view?.id, adoptedId, 'the persisted id is used for display right after reload');
    assert.deepEqual(view?.registryIds, [originalId, adoptedId]);
    assert.equal(sessions3.resolveId(adoptedId), originalId);
    assert.equal(bridge3.adoptOwner({ id: owner }), 1);
    const readopted = [...jobs.records.values()].find(
      (record) => record.owner === owner && record.removed === false && record.status === 'running',
    );
    assert.ok(readopted !== undefined && readopted.id !== adoptedId);
    view = sessions3.get(adoptedId);
    assert.equal(view?.id, readopted.id);
    assert.deepEqual(view?.registryIds, [originalId, adoptedId, readopted.id]);
    assert.equal(sessions3.read(originalId, 0, 4096).ok, true, 'every earlier id still resolves');
    jobs.kill(readopted.id, owner, 'stop');
    await jobs.settled(readopted.id);
    await waitFor(() => !pidAlive(pid), { message: 'process exit' });
    pid = undefined;
  } finally {
    if (pid !== undefined && pidAlive(pid)) {
      try {
        (sessions3 ?? sessions2 ?? sessions1).kill(originalId, 'cleanup', 'call');
      } catch {
        // The manager was already disposed; the temp profile is discarded.
      }
    }
    bridge3?.dispose();
    bridge2?.dispose();
    bridge1.dispose();
    sessions3?.dispose();
    sessions2?.dispose();
    sessions1.dispose();
  }
});

test('re-adopting a running job removes its stale terminal registry rows', async () => {
  const jobs = new FakeJobs();
  const owner = 'session-duplicate-rows';
  let pid;
  let jobId;
  const sessions1 = new BackgroundSessions({ debug: () => {} });
  const bridge1 = new BackgroundJobBridge({ sessions: sessions1, jobs, debug: () => {} });
  let sessions2;
  let bridge2;
  try {
    const first = bridge1.start({ kind: 'bash', owner, input: { ...longRunningNode('duplicate'), sessionId: owner } });
    jobId = first.id;
    await waitFor(() => {
      const current = sessions1.jobs.get(first.id);
      return current?.status === 'running' && Number.isInteger(current.pid) ? current : undefined;
    }, { message: 'running job' });
    pid = sessions1.jobs.get(first.id).pid;

    bridge1.dispose();
    sessions1.dispose();
    await waitFor(() => jobs.records.get(first.id)?.status === 'killed', { message: 'old registry row settled' });
    assert.equal(jobs.records.get(first.id)?.removed, false, 'the stale row is initially left behind');

    sessions2 = new BackgroundSessions({ debug: () => {} });
    bridge2 = new BackgroundJobBridge({ sessions: sessions2, jobs, debug: () => {} });
    assert.equal(bridge2.adoptOwner({ id: owner }), 1, 'the surviving one is registered under a fresh id');
    await waitFor(() => jobs.records.get(first.id)?.removed === true, {
      message: 'the stale terminal row is dropped after re-adoption',
    });
    const live = [...jobs.records.values()].filter(
      (record) => record.owner === owner && record.removed === false,
    );
    assert.equal(live.length, 1, 'the official panel keeps only the fresh row');
    assert.notEqual(live[0].id, first.id);
    jobs.kill(live[0].id, owner, 'stop');
    await jobs.settled(live[0].id);
    await waitFor(() => !pidAlive(pid), { message: 'process exit' });
    pid = undefined;
  } finally {
    if (pid !== undefined && pidAlive(pid)) {
      try {
        (sessions2 ?? sessions1).kill(jobId, 'cleanup', 'call');
      } catch {
        // The manager was already disposed; the temp profile is discarded.
      }
    }
    bridge2?.dispose();
    bridge1.dispose();
    sessions2?.dispose();
    sessions1.dispose();
  }
});

test('removing a stale official row keeps the settled manager record and its log', async () => {
  const jobs = new FakeJobs();
  const owner = 'session-stale-terminal';
  let pid;
  let jobId;
  const sessions1 = new BackgroundSessions({ debug: () => {} });
  const bridge1 = new BackgroundJobBridge({ sessions: sessions1, jobs, debug: () => {} });
  let sessions2;
  let bridge2;
  try {
    const first = bridge1.start({ kind: 'bash', owner, input: { ...longRunningNode('stale-terminal'), sessionId: owner } });
    jobId = first.id;
    await waitFor(() => {
      const current = sessions1.jobs.get(first.id);
      return current?.status === 'running' && Number.isInteger(current.pid) ? current : undefined;
    }, { message: 'running job' });
    pid = sessions1.jobs.get(first.id).pid;

    bridge1.dispose();
    sessions1.dispose();
    await waitFor(() => jobs.records.get(first.id)?.status === 'killed', { message: 'old registry row settled' });

    sessions2 = new BackgroundSessions({ debug: () => {} });
    bridge2 = new BackgroundJobBridge({ sessions: sessions2, jobs, debug: () => {} });
    assert.equal(bridge2.adoptOwner({ id: owner }), 1, 'the surviving job is registered under a fresh id');
    // Stop the automatic pass so the stale row is still present when the job
    // becomes terminal, which is the order that used to delete the live record.
    if (bridge2.cleanupTimer !== undefined) {
      clearTimeout(bridge2.cleanupTimer);
      bridge2.cleanupTimer = undefined;
    }
    bridge2.cleanupOwners.clear();

    sessions2.kill(jobId, 'stop', 'call');
    await waitFor(() => {
      const status = sessions2.jobs.get(jobId)?.status;
      return status !== undefined && status !== 'running' && status !== 'stopping' && status !== 'orphan';
    }, { message: 'job terminal before stale row cleanup' });
    await waitFor(() => !pidAlive(pid), { message: 'process exit' });
    pid = undefined;

    if (bridge2.cleanupTimer !== undefined) {
      clearTimeout(bridge2.cleanupTimer);
      bridge2.cleanupTimer = undefined;
    }
    bridge2.cleanupOwners.clear();
    bridge2.cleanupOwner(owner);
    await waitFor(() => jobs.records.get(first.id)?.removed === true, {
      message: 'the stale terminal row is removed',
    });

    const current = [...jobs.records.values()].find((record) => record.owner === owner && record.removed === false);
    assert.ok(current !== undefined, 'the current official row is still there');
    assert.notEqual(current.id, first.id);
    const record = sessions2.jobs.get(jobId);
    assert.ok(record !== undefined, 'the manager record survives stale-row cleanup');
    assert.equal(fs.existsSync(record.logPath), true, 'the full log survives stale-row cleanup');
    assert.ok(sessions2.list(owner).some((job) => sessions2.resolveId(job.id) === jobId), 'the sidebar still sees the job');
  } finally {
    if (pid !== undefined && pidAlive(pid)) {
      try {
        (sessions2 ?? sessions1).kill(jobId, 'cleanup', 'call');
      } catch {
        // The manager was already disposed; the temp profile is discarded.
      }
    }
    bridge2?.dispose();
    bridge1.dispose();
    sessions2?.dispose();
    sessions1.dispose();
  }
});

test('cleanup drops a stale official row by spill path when the id history is gone', async () => {
  const jobs = new FakeJobs();
  const owner = 'session-lost-alias';
  const sessions = new BackgroundSessions({ debug: () => {} });
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {} });
  let pid;
  let jobId;
  try {
    const job = sessions.start({
      argv: [process.execPath, '-e', 'setInterval(()=>{},1000)'],
      command: 'spill probe',
      cwd: process.cwd(),
      sessionId: owner,
    });
    jobId = job.id;
    await waitFor(() => {
      const record = sessions.jobs.get(jobId);
      return record?.status === 'running' && Number.isInteger(record.pid) ? record : undefined;
    }, { message: 'running job' });
    pid = sessions.jobs.get(jobId).pid;
    const logPath = sessions.jobs.get(jobId).logPath;
    sessions.bindAlias('R-current', jobId);

    const base = {
      owner,
      spec: { kind: 'bash', label: 'spill probe', owner },
      startedAt: Date.now(),
      finishedAt: Date.now(),
      outputTotal: 10,
      spillPaths: [logPath],
      settled: true,
      removed: false,
      hooks: { done: Promise.resolve({ status: 'killed' }) },
    };
    jobs.records.set('R-current', { ...base, id: 'R-current', status: 'running', finishedAt: undefined });
    jobs.records.set('old-stale-row', { ...base, id: 'old-stale-row', status: 'killed' });

    const result = bridge.cleanupOwner(owner);
    assert.equal(result.removed, 1, 'the stale row is removed');
    assert.equal(jobs.records.get('old-stale-row')?.removed, true);
    assert.equal(jobs.records.get('R-current')?.removed, false, 'the current official row stays');
    assert.ok(sessions.jobs.has(jobId), 'the manager record is untouched');
    assert.equal(fs.existsSync(logPath), true, 'the manager log is untouched');
  } finally {
    if (pid !== undefined && pidAlive(pid)) {
      try {
        sessions.kill(jobId, 'cleanup', 'call');
      } catch {
        // already gone
      }
    }
    bridge.dispose();
    sessions.dispose();
  }
});

test('clearing or trimming official rows also drops the matching manager records from index.json', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const owner = 'session-index-sync';
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {}, retain: 1 });
  const indexFile = path.join(tempHome, 'shell-switch-jobs', 'index.json');
  const indexedIds = () => {
    const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    return parsed.jobs.filter((job) => job.sessionId === owner).map((job) => job.id);
  };
  try {
    const ids = [];
    for (const n of [1, 2]) {
      const job = bridge.start({
        kind: 'bash',
        owner,
        input: {
          ...longRunningNode('index-sync'),
          sessionId: owner,
          argv: [process.execPath, '-e', `console.log('sync ${n}'); setTimeout(() => process.exit(0), 250)`],
          command: `node sync-${n}.js`,
          label: `sync-${n}`,
        },
      });
      ids.push(job.id);
      backdate(sessions, job.id);
      await jobs.settled(job.id);
    }
    await waitFor(() => jobs.records.get(ids[0])?.removed === true, {
      message: 'oldest trimmed past the retention limit',
    });
    assert.equal(jobs.records.get(ids[1])?.removed, false, 'newest kept');
    assert.equal(sessions.get(ids[0]), undefined, 'trimmed task is gone from the manager');
    assert.deepEqual(indexedIds(), [ids[1]], 'index.json no longer lists the trimmed task');

    assert.equal(bridge.clearFinished(owner), 1);
    assert.equal(jobs.records.get(ids[1])?.removed, true, 'cleared from the official panel');
    assert.equal(sessions.get(ids[1]), undefined, 'cleared task is gone from the manager');
    assert.deepEqual(indexedIds(), [], 'index.json no longer lists the cleared task');
  } finally {
    for (const id of [...jobs.records.keys()]) {
      if (sessions.get(id)?.status === 'running') sessions.kill(id, 'cleanup', 'call');
    }
    bridge.dispose();
    sessions.dispose();
  }
});

test('a removal made directly in the official registry also drops the manager record', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const owner = 'session-external-clear';
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {}, retain: 10 });
  try {
    const job = bridge.start({
      kind: 'bash',
      owner,
      input: {
        ...longRunningNode('external-clear'),
        sessionId: owner,
        argv: [process.execPath, '-e', 'console.log("external"); process.exit(1)'],
        command: 'node external-clear.js',
        label: 'external-clear',
      },
    });
    await jobs.settled(job.id);
    assert.ok(sessions.get(job.id), 'manager record exists before the external clear');

    jobs.remove(job.id, owner);
    assert.equal(sessions.get(job.id), undefined, 'the manager record follows the registry removal');
  } finally {
    bridge.dispose();
    sessions.dispose();
  }
});

test('clearFinished also handles plugin rows that only remain in an on-disk index.json', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const owner = 'session-stale-disk-index';
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {}, retain: 10 });
  const indexFile = path.join(tempHome, 'shell-switch-jobs', 'index.json');
  const indexDir = path.dirname(indexFile);
  try {
    // Another plugin lifetime registered this official row and wrote the
    // manager record to index.json; this manager never saw it in memory.
    const staleId = jobs.start({
      kind: 'bash',
      label: 'stale-disk-job',
      owner,
      output: [],
      run: () => ({ done: Promise.resolve({ status: 'completed' }), cancel() {} }),
    });
    await jobs.settled(staleId);
    assert.equal(sessions.get(staleId), undefined, 'not present in this manager memory');
    fs.mkdirSync(indexDir, { recursive: true });
    fs.writeFileSync(indexFile, JSON.stringify({
      version: 1,
      jobs: [{
        id: staleId,
        kind: 'bash',
        label: 'stale-disk-job',
        command: 'node stale.js',
        shellLabel: 'Node',
        cwd: tempHome,
        sessionId: owner,
        sessionCwd: tempHome,
        argv: [process.execPath],
        pid: 0,
        logPath: path.join(indexDir, `${staleId}.log`),
        startedAt: Date.now() - 5000,
        endedAt: Date.now() - 1000,
        exitCode: 0,
        status: 'exited',
        bytes: 10,
      }],
    }, null, 2), 'utf8');

    assert.equal(bridge.clearFinished(owner), 1, 'the stale official row is cleared');
    assert.equal(jobs.records.get(staleId)?.removed, true, 'removed from the official registry');
    const remaining = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.deepEqual(remaining.jobs.filter((job) => job.sessionId === owner), [],
      'index.json no longer lists the cleared task');
  } finally {
    bridge.dispose();
    sessions.dispose();
  }
});

test('jobDescription forwards only a short label that adds information over the command', () => {
  assert.equal(jobDescription('预览服务器 8097', 'node server.js --port 8097'), '预览服务器 8097');
  assert.equal(jobDescription('  two   spaces\nnewline ', 'npm run dev'), 'two spaces newline');
  assert.equal(jobDescription('node long-running.js', 'node long-running.js'), undefined, 'identical label adds nothing');
  assert.equal(jobDescription('  node   long-running.js ', 'node long-running.js'), undefined, 'whitespace-only differences still match');
  assert.equal(jobDescription(undefined, 'npm run dev'), undefined);
  assert.equal(jobDescription('   ', 'npm run dev'), undefined);
  assert.equal(jobDescription(null, undefined), undefined);
});

test('jobs without a distinct label omit the description field entirely', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const jobs = new FakeJobs();
  const bridge = new BackgroundJobBridge({ sessions, jobs, debug: () => {} });
  let id;
  try {
    const input = longRunningNode('no label');
    delete input.label;
    const job = bridge.start({ kind: 'bash', owner: 'session-a', input });
    id = job.id;
    const record = jobs.records.get(id);
    assert.equal(record.spec.label, 'node long-running.js');
    assert.equal(Object.hasOwn(record.spec, 'description'), false, 'no description key when the label is absent');
    jobs.kill(id, 'test', 'cleanup');
    await jobs.settled(id);
    id = undefined;
  } finally {
    if (id !== undefined) sessions.kill(id, 'cleanup', 'call');
    bridge.dispose();
    sessions.dispose();
  }
});
