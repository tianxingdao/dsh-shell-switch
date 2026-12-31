/**
 * Tests for the background manager's *adoption* path: the job a foreground
 * `bash` call hands over when it reaches its timeout ("promotion").
 *
 * The manager is exercised against a fake execution handle rather than a real
 * subprocess, because the point under test is the bookkeeping — the record, the
 * log mirror, settlement and restart reconciliation — not the process itself.
 *
 * `DSH_HOME` is pointed at a throwaway directory before the manager is used, so
 * a test run never touches the real job index.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-switch-test-'));
process.env.DSH_HOME = tempHome;

const { BackgroundSessions, buildSelfRedirectArgv, decodeLogBuffer } = await import('../background.js');

/** A stream reader over an append-only string buffer, read by byte offset. */
function bufferReader() {
  let text = '';
  return {
    push(chunk) {
      text += chunk;
    },
    readFrom(offset) {
      const from = Math.max(0, Math.min(offset, text.length));
      return { text: text.slice(from), nextOffset: text.length, lossy: false };
    },
  };
}

/**
 * A fake execution handle shaped like `ShellExecution`: output rings, `done`,
 * and a `kill()` that records the request.
 * @returns {object} the handle plus helpers the tests write through.
 */
function fakeExecution() {
  const stdout = bufferReader();
  const stderr = bufferReader();
  let settle;
  let fail;
  const done = new Promise((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const state = { killed: false };
  const handle = {
    status: 'running',
    exitCode: null,
    signal: null,
    observed: { stdout, stderr },
    done,
    readOutput: () => ({ delta: '', lossy: false }),
    kill: () => {
      state.killed = true;
      return true;
    },
  };
  return {
    handle,
    state,
    out: (chunk) => stdout.push(chunk),
    err: (chunk) => stderr.push(chunk),
    exit: (exitCode = 0, signal = null) => {
      handle.status = 'exited';
      settle({ exitCode, signal });
    },
    break: (error) => fail(error),
  };
}

/** Let the mirror interval (500 ms) run at least once. */
const mirrorTick = () => new Promise((resolve) => setTimeout(resolve, 650));

test('adopt() files a live foreground process as a running, promoted job', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({
    process: fake.handle,
    command: 'npm run build',
    cwd: tempHome,
    shellLabel: '内置 Niubash 1.5.2',
    sessionId: 'session-a',
    startedAt: Date.now() - 120000,
  });
  try {
    assert.equal(job.status, 'running');
    assert.equal(job.promoted, true);
    assert.equal(job.command, 'npm run build');
    assert.equal(job.sessionId, 'session-a');
    assert.ok(job.durationMs >= 120000, 'duration is measured from the foreground start');
    assert.equal(sessions.get(job.id)?.promoted, true);
  } finally {
    fake.exit(0);
    sessions.dispose();
  }
});

test('a read flushes the mirror and continues by offset', () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({ process: fake.handle, command: 'npm run build', cwd: tempHome });
  try {
    fake.out('compiling...\n');
    fake.err('warning: deprecated\n');
    // No waiting: a read flushes the pending output itself.
    const first = sessions.read(job.id, 0, 4096);
    assert.equal(first.ok, true);
    assert.match(first.text, /compiling\.\.\./);
    assert.match(first.text, /warning: deprecated/);
    // A second read continues after what the first one consumed.
    fake.out('done in 340s\n');
    const second = sessions.read(job.id, first.offset, 4096);
    assert.match(second.text, /done in 340s/);
    assert.doesNotMatch(second.text, /compiling/);
  } finally {
    fake.exit(0);
    sessions.dispose();
  }
});

test('the mirror interval keeps the log current without a reader', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({ process: fake.handle, command: 'npm run build', cwd: tempHome });
  try {
    fake.out('tick without a reader\n');
    await mirrorTick();
    const record = sessions.list().find((entry) => entry.id === job.id);
    assert.match(fs.readFileSync(record.logPath, 'utf8'), /tick without a reader/);
  } finally {
    fake.exit(0);
    sessions.dispose();
  }
});

test('the output already shown to the model is not repeated in the job log', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  fake.out('first half\n');
  const job = sessions.adopt({
    process: fake.handle,
    command: 'npm test',
    cwd: tempHome,
    // The foreground result carried these bytes; the log continues after them.
    seedOffsets: { stdout: 'first half\n'.length, stderr: 0 },
  });
  try {
    fake.out('second half\n');
    await mirrorTick();
    const read = sessions.read(job.id, 0, 4096);
    assert.doesNotMatch(read.text, /first half/);
    assert.match(read.text, /second half/);
  } finally {
    fake.exit(0);
    sessions.dispose();
  }
});

test('a settled process finishes its job and keeps the tail', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({ process: fake.handle, command: 'make', cwd: tempHome });
  fake.out('building\n');
  fake.exit(2, null);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const settled = sessions.get(job.id);
  assert.equal(settled?.status, 'exited');
  assert.equal(settled?.exitCode, 2);
  assert.ok(settled?.endedAt);
  // The final flush happens after settlement, not before it.
  assert.match(sessions.read(job.id, 0, 4096).text, /building/);
  sessions.dispose();
});

test('a failed handle marks the job failed instead of leaving it running', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({ process: fake.handle, command: 'make', cwd: tempHome });
  fake.break(new Error('range terminated'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const settled = sessions.get(job.id);
  assert.equal(settled?.status, 'failed');
  assert.match(String(settled?.error), /range terminated/);
  sessions.dispose();
});

test('kill() stops a promoted job through its own handle', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({ process: fake.handle, command: 'sleep 300', cwd: tempHome });
  const killed = sessions.kill(job.id, 'user asked', 'call');
  assert.equal(killed.ok, true);
  assert.equal(fake.state.killed, true, 'the execution handle was asked to stop');
  fake.exit(null, 'SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(sessions.get(job.id)?.status, 'killed');
  sessions.dispose();
});

test('kill source tells a manual stop from a tool-call stop', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const manualFake = fakeExecution();
  const callFake = fakeExecution();
  const manualJob = sessions.adopt({ process: manualFake.handle, command: 'a', cwd: tempHome });
  const callJob = sessions.adopt({ process: callFake.handle, command: 'b', cwd: tempHome });
  try {
    sessions.kill(manualJob.id, 'stopped from sidebar', 'manual');
    manualFake.exit(null, 'SIGTERM');
    sessions.kill(callJob.id, 'tool asked', 'call');
    callFake.exit(null, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sessions.get(manualJob.id)?.status, 'killed');
    assert.equal(sessions.get(manualJob.id)?.killSource, 'manual');
    assert.equal(sessions.get(callJob.id)?.status, 'killed');
    assert.equal(sessions.get(callJob.id)?.killSource, 'call');
  } finally {
    sessions.dispose();
  }
});

test('the public view of a promoted job is JSON-clean (no undefined pid)', () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({ process: fake.handle, command: 'npm run build', cwd: tempHome });
  try {
    // An adopted process has no pid of this manager's own; the key has to be
    // absent rather than `undefined`, or a JSON tool result is rejected.
    assert.equal('pid' in job, false, 'no pid key at all');
    for (const [key, value] of Object.entries(job)) {
      assert.notEqual(value, undefined, `${key} must be JSON-representable`);
    }
    // It also survives a round trip, which is what the tool layer does.
    assert.deepEqual(JSON.parse(JSON.stringify(job)), job);
  } finally {
    fake.exit(0);
    sessions.dispose();
  }
});

test('a promoted job cannot outlive a host restart', () => {
  const dir = path.join(tempHome, 'shell-switch-jobs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
    version: 1,
    jobs: [
      { id: 'bgrestart', kind: 'bg', promoted: true, label: 'npm run build', command: 'npm run build', cwd: tempHome, sessionId: '', status: 'running', startedAt: Date.now(), logPath: path.join(dir, 'bgrestart.log'), bytes: 0 },
      { id: 'bgdetached', kind: 'bg', label: 'dev server', command: 'node server.js', cwd: tempHome, sessionId: '', status: 'running', startedAt: Date.now(), pid: 999999, logPath: path.join(dir, 'bgdetached.log'), bytes: 0 },
    ],
  }), 'utf8');
  const sessions = new BackgroundSessions({ debug: () => {} });
  const promoted = sessions.get('bgrestart');
  assert.equal(promoted?.status, 'exited');
  assert.match(String(promoted?.error), /host restarted/);
  // A detached job keeps the old reconciliation (dead pid → exited here).
  assert.equal(sessions.get('bgdetached')?.status, 'exited');
  sessions.dispose();
});

test('bg_start asks for the job label in the user conversation language', async () => {
  const { buildBackgroundTools } = await import('../background-tools.js');
  const tools = buildBackgroundTools({
    sessions: new BackgroundSessions({ debug: () => {} }),
    resolve: async () => ({ argv: ['bash', '-c', 'true'], cwd: tempHome, shellLabel: 'test bash' }),
    defineTool: (definition) => definition,
    ToolArgsError: class extends Error {},
  });
  const start = tools.find((tool) => tool.name === 'bg_start');
  assert.match(start.parameters.label.description, /language the user is writing in/i);
  assert.match(start.description, /same language as the user is writing in/i);
});

test('bg_list output is lossless JSON for a promoted job', async () => {
  // The tool layer validates a result as JSON, and `undefined` is not a JSON
  // value: a promoted job (no pid of its own) used to fail the whole call with
  // "value is not lossless JSON". The payload builder, not the manager, was
  // where the undefined came back in.
  const { buildBackgroundTools } = await import('../background-tools.js');
  const dir = path.join(tempHome, 'shell-switch-jobs');
  fs.mkdirSync(dir, { recursive: true });
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({
    process: fake.handle,
    command: 'npm run build',
    cwd: tempHome,
    sessionId: 'agent-1',
    startedAt: Date.now(),
  });
  assert.equal('pid' in job, false, 'a promoted job has no pid');
  try {
    const tools = buildBackgroundTools({
      sessions,
      resolve: async () => ({ argv: ['bash', '-c', 'true'], cwd: tempHome, shellLabel: 'test bash' }),
      defineTool: (definition) => definition,
      ToolArgsError: class extends Error {},
    });
    const list = tools.find((tool) => tool.name === 'bg_list');
    const value = await list.execute({ this_conversation: true }, { agent: { id: 'agent-1' } });
    for (const entry of value.jobs) {
      for (const [key, field] of Object.entries(entry)) {
        assert.notEqual(field, undefined, `${key} must be a JSON value`);
      }
    }
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value, 'the result round-trips');
    assert.equal(value.jobs.some((entry) => entry.jobId === job.id), true, 'the promoted job is listed');
    assert.equal(value.jobs.find((entry) => entry.jobId === job.id)?.promoted, true, 'and marked as promoted');
  } finally {
    fake.exit(0);
    sessions.dispose();
  }
});

/** Poll until `check()` is true or the timeout expires. */
async function waitUntil(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return check();
}

test('a running silent job is listed, but once it stops with no log it is dropped', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({ process: fake.handle, command: 'true', cwd: tempHome, sessionId: 'session-silent' });
  try {
    assert.equal(sessions.list().some((entry) => entry.id === job.id), true, 'running jobs show up');
    fake.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sessions.list().some((entry) => entry.id === job.id), false, 'a stopped job with no log is not listed');
    // The id is still answerable for a tool call, as an already-finished job
    // with nothing left to read.
    assert.equal(sessions.get(job.id)?.status, 'exited');
    const read = sessions.read(job.id, 0, 4096);
    assert.equal(read.ok, true);
    assert.equal(read.eof, true);
    assert.equal(read.text, '');
    // And it did not survive into the persisted index.
    const saved = JSON.parse(fs.readFileSync(path.join(tempHome, 'shell-switch-jobs', 'index.json'), 'utf8'));
    assert.equal(saved.jobs.some((entry) => entry.id === job.id), false);
  } finally {
    sessions.dispose();
  }
});

test('a stopped job that wrote a log is kept', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  const job = sessions.adopt({ process: fake.handle, command: 'make', cwd: tempHome, sessionId: 'session-kept' });
  try {
    fake.out('server ready\n');
    fake.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sessions.list().some((entry) => entry.id === job.id), true);
    assert.match(sessions.read(job.id, 0, 4096).text, /server ready/);
  } finally {
    sessions.dispose();
  }
});

test('load() drops stopped jobs whose log is missing or empty, and keeps non-empty ones', () => {
  const dir = path.join(tempHome, 'shell-switch-jobs');
  fs.mkdirSync(dir, { recursive: true });
  const missing = path.join(dir, 'bgmissing.log');
  const empty = path.join(dir, 'bgempty.log');
  const kept = path.join(dir, 'bgkept.log');
  fs.writeFileSync(empty, '');
  fs.writeFileSync(kept, 'server ready\n');
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
    version: 1,
    jobs: [
      { id: 'bgmissing', kind: 'bg', label: 'missing', command: 'true', cwd: tempHome, sessionId: '', status: 'exited', startedAt: 1, endedAt: 2, logPath: missing, bytes: 0 },
      { id: 'bgempty', kind: 'bg', label: 'empty', command: 'true', cwd: tempHome, sessionId: '', status: 'killed', startedAt: 1, endedAt: 2, logPath: empty, bytes: 0 },
      { id: 'bgkept', kind: 'bg', label: 'kept', command: 'node server.js', cwd: tempHome, sessionId: '', status: 'exited', startedAt: 1, endedAt: 2, logPath: kept, bytes: 99 },
    ],
  }), 'utf8');
  const sessions = new BackgroundSessions({ debug: () => {} });
  try {
    const ids = sessions.list().map((job) => job.id);
    assert.equal(ids.includes('bgmissing'), false, 'missing log = not a record');
    assert.equal(ids.includes('bgempty'), false, 'empty log = not a record');
    assert.equal(ids.includes('bgkept'), true, 'a log with output stays');
    assert.equal(fs.existsSync(empty), false, 'the empty log file is removed');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
    assert.deepEqual(saved.jobs.map((job) => job.id), ['bgkept']);
  } finally {
    sessions.dispose();
  }
});

test('start() retires a real command that exits without writing to its log', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  try {
    const job = sessions.start({
      argv: [process.execPath, '-e', 'process.exit(0)'],
      command: 'node -e "process.exit(0)"',
      cwd: tempHome,
      sessionId: 'session-real-silent',
    });
    assert.equal(job.status, 'running');
    assert.equal(await waitUntil(() => sessions.list().every((entry) => entry.id !== job.id)), true, 'the silent job leaves the list');
    assert.equal(sessions.get(job.id)?.status, 'exited');
  } finally {
    sessions.dispose();
  }
});

test('start() keeps a real command that wrote output', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  try {
    const job = sessions.start({
      argv: [process.execPath, '-e', 'process.stdout.write("hello\\n")'],
      command: 'node -e "process.stdout.write(\'hello\\n\')"',
      cwd: tempHome,
      sessionId: 'session-real-output',
    });
    assert.equal(await waitUntil(() => sessions.get(job.id)?.status === 'exited'), true, 'the job settles');
    assert.equal(sessions.list().some((entry) => entry.id === job.id), true, 'a job with output stays listed');
    assert.match(sessions.read(job.id, 0, 4096).text, /hello/);
  } finally {
    sessions.dispose();
  }
});

test('start() drops ambient DSH_* and layers the foreground DSH snapshot', async () => {
  process.env.DSH_AMBIENT_ONLY = 'ambient';
  process.env.DSH_SHELL_SWITCH_SHELL = 'stale-ambient';
  const sessions = new BackgroundSessions({ debug: () => {} });
  try {
    const code = 'process.stdout.write(JSON.stringify({ambient:process.env.DSH_AMBIENT_ONLY??null,shell:process.env.DSH_SHELL_SWITCH_SHELL??null,flag:process.env.JOB_FLAG??null,home:process.env.DSH_HOME??null}))';
    const job = sessions.start({
      argv: [process.execPath, '-e', code],
      command: 'env probe',
      cwd: tempHome,
      shellLabel: 'Node',
      dialect: 'bash',
      env: { DSH_HOME: 'collected-home', DSH_SHELL_SWITCH_SHELL: 'Niubash', JOB_FLAG: '1' },
    });
    assert.equal(await waitUntil(() => sessions.get(job.id)?.status === 'exited'), true, 'the job settles');
    const text = sessions.read(job.id, 0, 4096).text;
    assert.match(text, /"ambient":null/, 'ambient DSH_* values are not inherited');
    assert.match(text, /"shell":"Niubash"/, 'the collected DSH snapshot wins');
    assert.match(text, /"flag":"1"/, 'per-shell advanced env is preserved');
    assert.match(text, /"home":"collected-home"/, 'the explicit env map is layered last');
  } finally {
    delete process.env.DSH_AMBIENT_ONLY;
    delete process.env.DSH_SHELL_SWITCH_SHELL;
    sessions.dispose();
  }
});



test('decodeLogBuffer decodes a GBK cmd.exe line without touching UTF-8 lines', () => {
  const gbkLine = Buffer.concat([
    Buffer.from("'\"node\"' ", 'utf8'),
    Buffer.from([0xb2, 0xbb, 0xca, 0xc7]),
    Buffer.from('\r\n', 'utf8'),
  ]);
  const raw = Buffer.concat([
    Buffer.from('\u001b[32mVITE\u001b[39m \u279c Local: http://localhost:5173/\n', 'utf8'),
    Buffer.from('\u4e2d\u6587\u65e5\u5fd7\n', 'utf8'),
    gbkLine,
    Buffer.from('tail', 'utf8'),
  ]);
  assert.equal(
    decodeLogBuffer(raw, true),
    "\u001b[32mVITE\u001b[39m \u279c Local: http://localhost:5173/\n\u4e2d\u6587\u65e5\u5fd7\n'\"node\"' \u4e0d\u662f\r\ntail",
  );
});

test('decodeLogBuffer keeps split UTF-8 or mid-line chunks on the lossy UTF-8 path', () => {
  // 'A' + first byte of the 3-byte arrow U+279C
  assert.equal(decodeLogBuffer(Buffer.from([0x41, 0xe2]), true), 'A\ufffd');
  // Continuation bytes of that arrow, plus a newline, read at a mid-line offset.
  assert.equal(decodeLogBuffer(Buffer.from([0x9e, 0x9c, 0x0a]), false), '\ufffd\ufffd\n');
});

test('read() resumes on complete UTF-8 characters across paging boundaries', () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const fake = fakeExecution();
  try {
    const job = sessions.adopt({ process: fake.handle, command: 'echo utf8', cwd: tempHome });
    const record = sessions.jobs.get(job.id);
    // 64 KiB boundaries land inside a 3-byte Chinese character here.
    const body = `开头${'中文日志'.repeat(20000)}\n结尾\n`;
    fs.writeFileSync(record.logPath, body, 'utf8');
    record.bytes = Buffer.byteLength(body);
    let offset = 0;
    let text = '';
    for (let i = 0; i < 20; i += 1) {
      const read = sessions.read(job.id, offset);
      assert.equal(read.ok, true);
      assert.equal(read.text.includes('\uFFFD'), false, `chunk ${i} has no replacement character`);
      text += read.text;
      assert.ok(read.offset > offset || read.offset >= read.size, `chunk ${i} advances the offset`);
      offset = read.offset;
      if (offset >= read.size) break;
    }
    assert.equal(text, body, 'concatenated pages reproduce the log exactly');
  } finally {
    fake.exit(0);
    sessions.dispose();
  }
});

test('read() returns a real job log with GBK cmd.exe output decoded', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  try {
    const code = "const b=Buffer.concat([Buffer.from('VITE ready\\n'),Buffer.from([0x27,0x22,0x6e,0x6f,0x64,0x65,0x22,0x27,0x20,0xb2,0xbb,0xca,0xc7,0x0d,0x0a])]);process.stdout.write(b)";
    const job = sessions.start({
      argv: [process.execPath, '-e', code],
      command: 'encoding probe',
      cwd: tempHome,
      shellLabel: 'Node',
      dialect: 'bash',
    });
    assert.equal(await waitUntil(() => sessions.get(job.id)?.status === 'exited'), true, 'the job settles');
    const read = sessions.read(job.id, 0, 4096);
    assert.equal(read.text, "VITE ready\n'\"node\"' \u4e0d\u662f\r\n");
  } finally {
    sessions.dispose();
  }
});

test('registry aliases are persisted and stay resolvable after a manager reload', () => {
  const dir = path.join(tempHome, 'shell-switch-jobs');
  const logPath = path.join(dir, 'bg-alias-test.log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(logPath, 'ready\n');
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
    version: 1,
    jobs: [{
      id: 'bg-alias-test', kind: 'bg', label: 'alias', command: 'node server.js', cwd: tempHome,
      sessionId: 'session-alias', status: 'exited', startedAt: 1, endedAt: 2, logPath, bytes: 6,
    }],
  }), 'utf8');
  const first = new BackgroundSessions({ debug: () => {} });
  try {
    first.bindAlias('bash-alias-one', 'bg-alias-test');
  } finally {
    first.dispose();
  }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  assert.deepEqual(saved.jobs[0].registryIds, ['bash-alias-one']);
  const second = new BackgroundSessions({ debug: () => {} });
  try {
    const job = second.get('bash-alias-one');
    assert.equal(job?.id, 'bash-alias-one');
    assert.deepEqual(job?.registryIds, ['bg-alias-test', 'bash-alias-one']);
    assert.equal(second.get('bg-alias-test')?.id, 'bash-alias-one', 'the old id still resolves to the same job');
    assert.equal(second.read('bash-alias-one', 0, 4096).ok, true);
    second.bindAlias('bash-alias-two', 'bg-alias-test');
    const rebound = second.get('bash-alias-two');
    assert.equal(rebound?.id, 'bash-alias-two');
    assert.deepEqual(rebound?.registryIds, ['bg-alias-test', 'bash-alias-one', 'bash-alias-two']);
    assert.equal(second.get('bash-alias-one')?.id, 'bash-alias-two', 'an earlier alias still resolves');
  } finally {
    second.remove('bash-alias-two');
    second.dispose();
  }
});
