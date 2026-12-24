// The live foreground-output mirror used by the chat card.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ForegroundLive, isShellToolName, joinLiveOutput } from '../foreground-live.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeReader() {
  const reader = {
    text: '',
    lossy: false,
    readFrom() {
      return { text: reader.text, lossy: reader.lossy, nextOffset: reader.text.length };
    },
  };
  return reader;
}

function fakeHandle() {
  const stdout = fakeReader();
  const stderr = fakeReader();
  let settle;
  const handle = {
    observed: { stdout, stderr },
    result: () => new Promise((resolve) => { settle = resolve; }),
    settle: (value) => settle(value),
  };
  return handle;
}

test('a running call exposes output as it arrives and disappears when it settles', async () => {
  const live = new ForegroundLive({ pollMs: 50 });
  const handle = fakeHandle();
  live.noteCall('session-1', 'call-1', 'echo hi');
  const attached = live.attach({
    owner: 'session-1',
    command: 'echo hi',
    cwd: 'D:/work',
    shellLabel: 'Niubash',
    handle,
  });
  assert.equal(attached.callId, 'call-1');
  assert.equal(live.snapshot('call-1').stdout, '');
  assert.equal(live.snapshot('call-1').cwd, 'D:/work');

  handle.observed.stdout.text = 'hi\n';
  await sleep(90);
  const growing = live.snapshot('call-1');
  assert.equal(growing.stdout, 'hi\n');
  assert.equal(growing.output, 'hi\n');

  handle.observed.stderr.text = 'oops\n';
  handle.observed.stdout.lossy = true;
  await sleep(90);
  const both = live.snapshot('call-1');
  assert.equal(both.output, 'hi\noops\n');
  assert.equal(both.truncated, true);

  const result = handle.result();
  handle.settle({ exitCode: 0 });
  assert.deepEqual(await result, { exitCode: 0 });
  await sleep(10);
  assert.equal(live.snapshot('call-1'), undefined);
});

test('a failed execution still clears its live entry', async () => {
  const live = new ForegroundLive({ pollMs: 50 });
  const handle = fakeHandle();
  live.noteCall('session-1', 'call-2', 'false');
  live.attach({ owner: 'session-1', command: 'false', handle });
  const result = handle.result();
  handle.settle(Promise.reject(new Error('boom')));
  await assert.rejects(result, /boom/);
  await sleep(10);
  assert.equal(live.snapshot('call-2'), undefined);
});

test('only a dispatched call that matches owner and command is mirrored', () => {
  const live = new ForegroundLive({ pollMs: 50 });
  const handle = fakeHandle();
  live.noteCall('session-1', 'call-3', 'sleep 5');
  assert.equal(live.attach({ owner: 'other', command: 'sleep 5', handle }), undefined);
  assert.equal(live.snapshot('call-3'), undefined);
  assert.equal(live.attach({ owner: 'session-1', command: 'sleep 5', handle }).callId, 'call-3');
});

test('duplicate commands are matched in dispatch order', () => {
  const live = new ForegroundLive({ pollMs: 50 });
  const first = fakeHandle();
  const second = fakeHandle();
  live.noteCall('session-1', 'call-a', 'echo same');
  live.noteCall('session-1', 'call-b', 'echo same');
  assert.equal(live.attach({ owner: 'session-1', command: 'echo same', handle: first }).callId, 'call-a');
  assert.equal(live.attach({ owner: 'session-1', command: 'echo same', handle: second }).callId, 'call-b');
});

test('dropCall forgets a denied or cancelled call before it reaches the executor', () => {
  const live = new ForegroundLive({ pollMs: 50 });
  live.noteCall('session-1', 'call-4', 'echo denied');
  live.dropCall('call-4');
  assert.equal(live.attach({ owner: 'session-1', command: 'echo denied', handle: fakeHandle() }), undefined);
});

test('a pending call expires so a later identical command cannot claim it', () => {
  let now = 1000;
  const live = new ForegroundLive({ pollMs: 50, now: () => now });
  live.noteCall('session-1', 'call-old', 'echo later');
  now += 11 * 60_000;
  assert.equal(live.attach({ owner: 'session-1', command: 'echo later', handle: fakeHandle() }), undefined);
});

test('joinLiveOutput keeps stream boundaries readable', () => {
  assert.equal(joinLiveOutput('a', ''), 'a');
  assert.equal(joinLiveOutput('', 'b'), 'b');
  assert.equal(joinLiveOutput('a', 'b'), 'a\nb');
  assert.equal(joinLiveOutput('a\n', 'b'), 'a\nb');
});


test('both bash and pwsh foreground calls are mirrored', () => {
  assert.equal(isShellToolName('bash'), true);
  assert.equal(isShellToolName('pwsh'), true);
  assert.equal(isShellToolName('bg_start'), false);
  assert.equal(isShellToolName('read'), false);
  assert.equal(isShellToolName(undefined), false);
});
