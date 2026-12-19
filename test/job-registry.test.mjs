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
const { BackgroundJobBridge, formatJobLimitError, isJobLimitError, registryJobKind } = await import('../background-jobs.js');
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
 * The subset of `ctx.jobs` the bridge uses, with the same important semantics:
 * ids are issued by the registry, `done` settles one record, cancel receives a
 * verbatim reason, and the owner's teardown asks producers to cancel.
 */
class FakeJobs {
  constructor({ rejectStart = false, limit = 10 } = {}) {
    this.rejectStart = rejectStart;
    this.limit = limit;
    this.records = new Map();
    this.sequence = 0;
    this.attached = 0;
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
    const id = `${spec.kind}-${++this.sequence}`;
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
        output: { total: record.outputTotal ?? 0, earliest: 0 },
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
    await Promise.all(owned.map((record) => record.done));
    for (const record of owned) {
      record.removed = true;
      this.records.delete(record.id);
    }
  }

  /** Wait until a record settles, then return it. */
  async settled(id) {
    const record = this.records.get(id);
    if (record === undefined) throw new Error(`no such job: ${id}`);
    await record.done;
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
