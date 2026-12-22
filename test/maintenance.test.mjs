/**
 * Runtime housekeeping: bounded debug log, orphan/sidecar cleanup, log cap
 * rotation, final card snapshots surviving cleanup, and old embedded versions.
 *
 * Every path is redirected to a throwaway DSH_HOME so the real profile is not
 * touched.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-switch-maint-'));
process.env.DSH_HOME = tempHome;

const { BackgroundSessions } = await import('../background.js');
const { appendDebugLog } = await import('../debug-log.js');
const { cleanupOldEmbeddedVersions } = await import('../embedded.js');

after(() => {
  try { fs.rmSync(tempHome, { recursive: true, force: true }); } catch { /* ignore */ }
});

/** A settled-free fake execution handle with no output of its own. */
function fakeExecution() {
  let settle;
  let fail;
  const done = new Promise((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const handle = {
    status: 'running',
    exitCode: null,
    signal: null,
    observed: {},
    done,
    kill: () => true,
  };
  return {
    handle,
    exit: (exitCode = 0) => {
      handle.status = 'exited';
      settle({ exitCode, signal: null });
    },
    fail: (error) => fail(error),
  };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `predicate()` is truthy, failing with `message` on timeout. */
async function waitFor(predicate, { timeout = 6000, interval = 50, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await pause(interval);
  }
}

test('the debug log trims itself and keeps only the newest lines', () => {
  const file = path.join(tempHome, 'debug-trim.log');
  for (let i = 0; i < 300; i += 1) {
    appendDebugLog(`line-${i} ${'x'.repeat(60)}\n`, { file, maxBytes: 2048, keepBytes: 512 });
  }
  const stat = fs.statSync(file);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(stat.size <= 2048 + 256, `log stayed bounded (size ${stat.size})`);
  assert.match(text, /debug log trimmed/);
  assert.ok(!text.includes('line-0 '), 'oldest lines were dropped');
  assert.ok(text.includes('line-299 '), 'newest line survived');
});

test('orphan job artifacts are removed while live artifacts stay', () => {
  const manager = new BackgroundSessions({ debug: () => {}, maxLogBytes: 4096 });
  const fake = fakeExecution();
  const job = manager.adopt({ process: fake.handle, command: 'echo live', cwd: tempHome });
  const logPath = manager.jobs.get(job.id).logPath;
  const base = logPath.replace(/\.log$/i, '');
  for (const ext of ['.ps1', '.cmd', '.pid', '.sh']) fs.writeFileSync(`${base}${ext}`, 'sidecar');

  const orphan = path.join(tempHome, 'shell-switch-jobs', 'orphan-job');
  for (const ext of ['.log', '.ps1', '.cmd', '.pid', '.sh']) fs.writeFileSync(`${orphan}${ext}`, 'orphan');
  fs.writeFileSync(path.join(tempHome, 'shell-switch-jobs', 'keep.txt'), 'not a job artifact');
  const removed = manager.cleanupOrphanArtifacts({ minAgeMs: 0 });
  assert.equal(removed, 5);
  for (const ext of ['.log', '.ps1', '.cmd', '.pid', '.sh']) {
    assert.equal(fs.existsSync(`${orphan}${ext}`), false);
  }
  assert.equal(fs.existsSync(path.join(tempHome, 'shell-switch-jobs', 'keep.txt')), true);
  assert.equal(fs.existsSync(logPath), true, 'live log kept');
  for (const ext of ['.ps1', '.cmd', '.pid', '.sh']) assert.equal(fs.existsSync(`${base}${ext}`), true);

  fake.exit(0);
  return pause(20).then(() => {
    const removedJob = manager.remove(job.id);
    assert.equal(removedJob.ok, true);
    assert.equal(fs.existsSync(logPath), false, 'removed job deletes its log');
    for (const ext of ['.ps1', '.cmd', '.pid', '.sh']) {
      assert.equal(fs.existsSync(`${base}${ext}`), false, `removed job deletes ${ext}`);
    }
    manager.dispose();
  });
});

test('manager-written live logs trim, shell-owned live logs wait for settle', async () => {
  const manager = new BackgroundSessions({ debug: () => {}, maxLogBytes: 1024 });
  const fake = fakeExecution();
  const job = manager.adopt({ process: fake.handle, command: 'echo noisy', cwd: tempHome });
  const record = manager.jobs.get(job.id);
  fs.writeFileSync(record.logPath, `${'old-line\n'.repeat(400)}last-line\n`, 'utf8');
  assert.equal(manager.trimLogToCap(record), true, 'the manager appends this log itself, so it can rotate between passes');
  const size = fs.statSync(record.logPath).size;
  assert.ok(size <= manager.maxLogBytes, `promoted log capped (size ${size})`);
  assert.match(fs.readFileSync(record.logPath, 'utf8'), /last-line/);
  assert.ok(Number.isFinite(record.logEpoch) && record.logEpoch >= 1);

  const fresh = manager.card(job.id, { offset: 0, limit: 512 });
  assert.equal(fresh.ok, true);
  const stale = manager.card(job.id, { offset: 100, epoch: 0, limit: 1024 });
  assert.equal(stale.ok, true);
  assert.equal(stale.reset, true, 'a stale epoch resets instead of appending garbage');
  assert.match(stale.text, /last-line/);

  fake.exit(0);
  await pause(20);
  assert.equal(record.status, 'exited');

  const shellLog = path.join(tempHome, 'shell-switch-jobs', 'shell-live.log');
  fs.writeFileSync(shellLog, `${'old-line\n'.repeat(400)}last-line\n`, 'utf8');
  const shell = { id: 'shell-live', status: 'running', logPath: shellLog, bytes: 0 };
  const liveSize = fs.statSync(shellLog).size;
  assert.equal(manager.trimLogToCap(shell), false, 'a live shell may hold an append handle at the old offset');
  assert.equal(fs.statSync(shellLog).size, liveSize, 'the live shell log is not truncated underneath the writer');
  shell.status = 'exited';
  assert.equal(manager.trimLogToCap(shell), true, 'a settled shell log is trimmed');
  assert.ok(fs.statSync(shellLog).size <= manager.maxLogBytes);

  manager.dispose();
});

test('orphan cleanup protects files referenced by the latest index from another host', () => {
  const home = fs.mkdtempSync(path.join(tempHome, 'orphan-foreign-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const owner = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    // This manager loads an empty index before the other host saves its job.
    const manager = new BackgroundSessions({ debug: () => {}, maxLogBytes: 4096, autoCleanup: false });
    try {
      const dir = path.join(home, 'shell-switch-jobs');
      const logPath = path.join(dir, 'bg-remote.log');
      for (const ext of ['.log', '.sh', '.ps1', '.cmd', '.pid']) {
        fs.writeFileSync(logPath.replace(/\.log$/i, ext), 'remote');
      }
      fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
        version: 1,
        jobs: [{
          id: 'bg-remote', kind: 'bg', label: 'remote', command: 'echo remote',
          cwd: home, sessionId: '', sessionCwd: home, ownerPid: owner.pid, pid: process.pid,
          logPath, startedAt: Date.now(), status: 'running', bytes: 6,
        }],
      }), 'utf8');

      const removed = manager.cleanupOrphanArtifacts({ minAgeMs: 0 });
      assert.equal(removed, 0, 'the other host live artifacts are protected');
      for (const ext of ['.log', '.sh', '.ps1', '.cmd', '.pid']) {
        assert.equal(fs.existsSync(logPath.replace(/\.log$/i, ext)), true, `${ext} survived cleanup`);
      }
    } finally {
      manager.dispose();
    }
  } finally {
    owner.kill();
    process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('pruning over maxJobs is persisted so old jobs do not come back on list', () => {
  const home = fs.mkdtempSync(path.join(tempHome, 'prune-persist-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const dir = path.join(home, 'shell-switch-jobs');
    fs.mkdirSync(dir, { recursive: true });
    const jobs = [];
    for (let i = 0; i < 3; i += 1) {
      const logPath = path.join(dir, `bgprune${i}.log`);
      fs.writeFileSync(logPath, `job ${i} output\n`);
      jobs.push({
        id: `bgprune${i}`, kind: 'bg', label: `job ${i}`, command: 'echo', cwd: home,
        sessionId: '', status: 'exited', startedAt: 100 + i, endedAt: 200 + i, logPath, bytes: 14,
      });
    }
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ version: 1, jobs }), 'utf8');

    const manager = new BackgroundSessions({ debug: () => {}, maxJobs: 1, autoCleanup: false });
    try {
      assert.deepEqual(manager.list().map((job) => job.id), ['bgprune2']);
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
      assert.deepEqual(saved.jobs.map((job) => job.id), ['bgprune2'], 'the prune is saved to disk');
      assert.equal(fs.existsSync(path.join(dir, 'bgprune0.log')), false);
      assert.deepEqual(manager.list().map((job) => job.id), ['bgprune2'], 'a later list does not resurrect pruned jobs');
    } finally {
      manager.dispose();
    }
  } finally {
    process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('pruning over maxJobs never deletes a live orphan', async () => {
  const home = fs.mkdtempSync(path.join(tempHome, 'prune-orphan-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const dir = path.join(home, 'shell-switch-jobs');
    fs.mkdirSync(dir, { recursive: true });
    const orphanLog = path.join(dir, 'bgorphan.log');
    fs.writeFileSync(orphanLog, 'live output\n');
    const jobs = [{
      id: 'bgorphan', kind: 'bg', label: 'orphan', command: 'sleep', cwd: home,
      sessionId: '', sessionCwd: home, ownerPid: process.pid, pid: child.pid,
      logPath: orphanLog, startedAt: 1, status: 'running', bytes: 12,
    }];
    for (let i = 0; i < 3; i += 1) {
      const logPath = path.join(dir, `bgexit${i}.log`);
      fs.writeFileSync(logPath, `job ${i} output\n`);
      jobs.push({
        id: `bgexit${i}`, kind: 'bg', label: `job ${i}`, command: 'echo', cwd: home,
        sessionId: '', status: 'exited', startedAt: 100 + i, endedAt: 200 + i, logPath, bytes: 14,
      });
    }
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ version: 1, jobs }), 'utf8');

    const manager = new BackgroundSessions({ debug: () => {}, maxJobs: 2, autoCleanup: false });
    try {
      assert.equal(manager.jobs.get('bgorphan')?.status, 'orphan');
      assert.equal(manager.jobs.has('bgorphan'), true, 'the live orphan is not pruned');
      assert.equal(fs.existsSync(orphanLog), true, 'its log is not deleted');
      assert.equal(manager.jobs.has('bgexit0'), false);
      assert.equal(manager.jobs.has('bgexit1'), false);
      assert.equal(manager.jobs.has('bgexit2'), true, 'the newest settled job is kept');
      assert.equal(manager.jobs.size, 2, 'settled jobs are pruned past maxJobs while the live orphan stays');
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
      assert.ok(saved.jobs.some((job) => job.id === 'bgorphan'), 'the orphan stays in the saved index');
    } finally {
      manager.dispose();
    }
  } finally {
    child.kill();
    process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a job loaded as orphan is watched until its process exits', async () => {
  const home = fs.mkdtempSync(path.join(tempHome, 'orphan-watch-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const dir = path.join(home, 'shell-switch-jobs');
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'bgorphanwatch.log');
    fs.writeFileSync(logPath, 'orphan output\n');
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
      version: 1,
      jobs: [{
        id: 'bgorphanwatch', kind: 'bg', label: 'orphan', command: 'sleep', cwd: home,
        sessionId: '', sessionCwd: home, ownerPid: process.pid, pid: child.pid,
        logPath, startedAt: Date.now(), status: 'running', bytes: 14,
      }],
    }), 'utf8');

    const manager = new BackgroundSessions({ debug: () => {}, autoCleanup: false });
    try {
      assert.equal(manager.jobs.get('bgorphanwatch')?.status, 'orphan');
      assert.ok(manager.sweep !== undefined, 'a loaded live job starts the liveness sweep');
      child.kill();
      await waitFor(() => manager.jobs.get('bgorphanwatch')?.status === 'exited', {
        timeout: 8000,
        message: 'the orphan settles after its process exits',
      });
      assert.equal(manager.list().find((job) => job.id === 'bgorphanwatch')?.status, 'exited');
    } finally {
      manager.dispose();
    }
  } finally {
    child.kill();
    process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a disposed manager cannot overwrite a newer manager state', async () => {
  const home = fs.mkdtempSync(path.join(tempHome, 'disposed-save-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const old = new BackgroundSessions({ debug: () => {}, autoCleanup: false });
  let fresh;
  let job;
  try {
    job = old.start({
      argv: [process.execPath, '-e', 'setTimeout(()=>{process.stdout.write("bye\\n");process.exit(0)},600)'],
      command: 'delayed exit',
      cwd: home,
      sessionId: 'session-disposed-manager',
    });
    old.dispose();

    fresh = new BackgroundSessions({ debug: () => {}, autoCleanup: false });
    const record = fresh.jobs.get(job.id);
    assert.ok(record !== undefined, 'the new manager loads the running record');
    assert.equal(record.status, 'orphan');
    fresh.bindAlias('R-new', job.id);
    const file = path.join(home, 'shell-switch-jobs', 'index.json');
    const before = JSON.parse(fs.readFileSync(file, 'utf8')).jobs.find((entry) => entry.id === job.id);
    assert.ok(before.registryIds.includes('R-new'));

    // The old manager's detached child exits now; its exit handler must not
    // save over the fresh manager's state and drop the new registry alias.
    await pause(1200);
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).jobs.find((entry) => entry.id === job.id);
    assert.ok(after !== undefined, 'the record remains in the index');
    assert.ok(after.registryIds.includes('R-new'), 'the fresh manager alias is preserved');
    assert.notEqual(after.status, 'exited', 'the disposed manager did not settle the new manager record');
  } finally {
    old.dispose();
    if (job !== undefined) {
      try {
        fresh?.kill(job.id, 'cleanup', 'call');
      } catch {
        // already settled or gone
      }
    }
    fresh?.dispose();
    process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the card snapshot survives sidebar cleanup and keeps the final output', async () => {
  const manager = new BackgroundSessions({ debug: () => {}, maxLogBytes: 4096 });
  const fake = fakeExecution();
  const job = manager.adopt({ process: fake.handle, command: 'echo final', cwd: tempHome });
  const record = manager.jobs.get(job.id);
  manager.bindAlias('alias-for-card', job.id);
  fs.appendFileSync(record.logPath, 'hello from the job\n', 'utf8');
  fake.exit(0);
  await pause(20);
  assert.equal(manager.remove(job.id).ok, true);

  const byManagerId = manager.card(job.id, { tail: true, limit: 1024 });
  assert.equal(byManagerId.ok, true);
  assert.equal(byManagerId.job.status, 'exited');
  assert.equal(byManagerId.job.exitCode, 0);
  assert.match(byManagerId.text, /hello from the job/);

  const byAlias = manager.card('alias-for-card', { tail: true, limit: 1024 });
  assert.equal(byAlias.ok, true);
  assert.match(byAlias.text, /hello from the job/);
  manager.dispose();
});

test('a silent job leaves the sidebar list but its card still answers', async () => {
  const manager = new BackgroundSessions({ debug: () => {}, maxLogBytes: 4096 });
  const fake = fakeExecution();
  const job = manager.adopt({ process: fake.handle, command: 'true', cwd: tempHome });
  fake.exit(0);
  await pause(20);
  assert.equal(manager.list().some((item) => item.id === job.id), false, 'silent job not listed');
  const card = manager.card(job.id, { stateOnly: true });
  assert.equal(card.ok, true);
  assert.equal(card.job.status, 'exited');
  manager.dispose();
});

test('two managers sharing a jobs directory do not erase each other records', async () => {
  const home = fs.mkdtempSync(path.join(tempHome, 'shared-index-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const a = new BackgroundSessions({ debug: () => {}, maxLogBytes: 4096 });
  const b = new BackgroundSessions({ debug: () => {}, maxLogBytes: 4096 });
  try {
    // b loaded the index before a created anything, exactly the race between
    // two DSH hosts (or an agent runtime and the Web host).
    const first = fakeExecution();
    const second = fakeExecution();
    const jobA = a.adopt({ process: first.handle, command: 'echo a', cwd: home });
    assert.ok(b.list().some((job) => job.id === jobA.id), 'a row added by another manager becomes visible');
    const jobB = b.adopt({ process: second.handle, command: 'echo b', cwd: home });
    const file = path.join(home, 'shell-switch-jobs', 'index.json');
    let ids = JSON.parse(fs.readFileSync(file, 'utf8')).jobs.map((job) => job.id);
    assert.ok(ids.includes(jobA.id), 'first manager record is kept');
    assert.ok(ids.includes(jobB.id), 'second manager record is added');

    // The first manager finishes and drops its silent job. The second manager
    // still has a stale copy of that row; its next save must not resurrect it.
    first.exit(0);
    await pause(20);
    assert.equal(a.remove(jobA.id).ok, true);
    b.save();
    ids = JSON.parse(fs.readFileSync(file, 'utf8')).jobs.map((job) => job.id);
    assert.equal(ids.includes(jobA.id), false, 'removed row is not resurrected');
    assert.ok(ids.includes(jobB.id));
    second.exit(0);
    await pause(20);
    b.dispose();
  } finally {
    a.dispose();
    process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a live job owned by another host is not rewritten as orphan', async () => {
  const home = fs.mkdtempSync(path.join(tempHome, 'foreign-owner-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const owner = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const dir = path.join(home, 'shell-switch-jobs');
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'bg-foreign.log');
    fs.writeFileSync(logPath, 'running\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
      version: 1,
      jobs: [{
        id: 'bg-foreign', kind: 'bg', label: 'foreign', command: 'echo foreign',
        cwd: home, sessionId: '', sessionCwd: home, ownerPid: owner.pid, pid: process.pid,
        logPath, startedAt: Date.now(), status: 'running', bytes: 8,
      }],
    }), 'utf8');
    const manager = new BackgroundSessions({ debug: () => {}, maxLogBytes: 4096 });
    try {
      assert.equal(manager.jobs.get('bg-foreign')?.status, 'running');
    } finally {
      manager.dispose();
    }
  } finally {
    owner.kill();
    process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('old embedded versions are pruned while active and rollback copies stay', () => {
  const root = path.join(tempHome, 'embedded-niubash');
  const exe = process.platform === 'win32' ? 'niu.exe' : 'niu';
  for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
    const dir = path.join(root, `v${version}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, exe), '');
  }
  fs.writeFileSync(path.join(root, 'current'), '1.2.0');
  const removed = cleanupOldEmbeddedVersions(1);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(path.join(root, 'v1.0.0')), false);
  assert.equal(fs.existsSync(path.join(root, 'v1.1.0')), true);
  assert.equal(fs.existsSync(path.join(root, 'v1.2.0')), true);
});
