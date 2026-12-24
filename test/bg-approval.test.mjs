/**
 * Tests for bg_start's restricted-mode approval flow and the sandbox facts
 * carried by the background job record.
 *
 * The shipped DSH approval helper is represented by a fake with the same
 * shape (pair validation, approveEscalation(request, terms), outcome modes)
 * so these tests stay offline and deterministic. The persistence test uses a
 * real short-lived detached Node process.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-switch-bg-approval-'));
process.env.DSH_HOME = tempHome;

const { BackgroundSessions } = await import('../background.js');
const { buildBackgroundTools } = await import('../background-tools.js');

class ToolArgsError extends Error {
  constructor(violations) {
    super(violations.join('; '));
    this.name = 'ToolArgsError';
    this.violations = violations;
  }
}

/** A fake approval service with the same method name the shipped helper uses. */
function fakeApprovalService() {
  const seen = [];
  return {
    seen,
    request: async (request) => {
      seen.push(request);
      return 'allowed-once';
    },
  };
}

/**
 * Build the four tools over a recording sessions fake and a configurable
 * sandbox/approval bridge.
 */
function makeTools({
  policy,
  resolvePolicyError,
  canEscalate = true,
  approveError,
  granted = 'danger-full-access',
  validateError,
  approvalService = fakeApprovalService(),
  sessionsList = [],
  sessionCwd,
  resolveError,
  dialect = 'bash',
  wslDistro,
} = {}) {
  const starts = [];
  const requests = [];
  const terms = [];
  const resolveCalls = [];
  const sessions = {
    start(input) {
      starts.push(input);
      return {
        id: 'bg-test-1',
        status: 'running',
        pid: 4242,
        cwd: input.cwd,
        shellLabel: input.shellLabel,
        logPath: path.join(tempHome, 'bg-test-1.log'),
        ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
      };
    },
    list() {
      return sessionsList;
    },
  };
  const sandbox = {
    canEscalate,
    resolvePolicy: resolvePolicyError === undefined
      ? async () => policy
      : async () => { throw resolvePolicyError; },
    validateEscalationArgs: (permissions, justification) => {
      if (permissions !== undefined && justification === undefined) {
        throw new Error('invalid escalation: sandbox_permissions requires a justification');
      }
      if (justification !== undefined && permissions === undefined) {
        throw new Error('invalid escalation: justification is only valid together with sandbox_permissions');
      }
      if (justification !== undefined && justification.trim().length === 0) {
        throw new Error('invalid justification: expected a non-empty sentence');
      }
      if (validateError !== undefined) throw validateError;
    },
    approveEscalation: async (request, approvalTerms) => {
      requests.push(request);
      terms.push(approvalTerms);
      if (approveError !== undefined) throw approveError;
      return granted;
    },
    getApproval: () => approvalService,
  };
  const defs = buildBackgroundTools({
    sessions,
    resolve: async (input) => {
      resolveCalls.push(input);
      if (resolveError !== undefined) throw resolveError;
      return {
        argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
        cwd: input.cwd ?? tempHome,
        shellLabel: 'Node',
        dialect,
        ...(wslDistro === undefined ? {} : { wslDistro }),
        env: {},
      };
    },
    ...(typeof sessionCwd === 'function' ? { sessionCwd } : {}),
    defineTool: (definition) => definition,
    ToolArgsError,
    sandbox,
  });
  return {
    tools: Object.fromEntries(defs.map((definition) => [definition.name, definition])),
    starts,
    requests,
    terms,
    resolveCalls,
    approvalService,
  };
}

function execFor(extra = {}) {
  return {
    agent: { id: 'session-a', session: { id: 'session-a' } },
    callId: 'call-7',
    ...extra,
  };
}

test('bg_start advertises the one-shot escalation parameters only when supported', () => {
  const supported = makeTools({ policy: { mode: 'workspace-write' } });
  assert.deepEqual(supported.tools.bg_start.parameters.sandbox_permissions.enum, ['danger-full-access']);
  assert.equal(Object.hasOwn(supported.tools.bg_start.parameters, 'justification'), true);
  assert.match(supported.tools.bg_start.description, /retry the same call once with/);

  const unsupported = makeTools({ policy: { mode: 'workspace-write' }, canEscalate: false });
  assert.equal(Object.hasOwn(unsupported.tools.bg_start.parameters, 'sandbox_permissions'), false);
  assert.equal(Object.hasOwn(unsupported.tools.bg_start.parameters, 'justification'), false);
  assert.match(unsupported.tools.bg_start.description, /cannot request approval/);
});

test('bg_start starts without approval under danger-full-access and records the sandbox facts', async () => {
  const { tools, starts, requests } = makeTools({ policy: { mode: 'danger-full-access' } });
  const result = await tools.bg_start.execute(
    { command: 'node server.js', label: '预览服务器', workdir: tempHome },
    execFor(),
  );
  assert.equal(result.ok, true);
  assert.equal(result.jobId, 'bg-test-1');
  assert.deepEqual(result.sandbox, { policyMode: 'danger-full-access', enforcement: 'unconfined' });
  assert.equal(requests.length, 0);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].sandbox, result.sandbox);
});

test('bg_start resolves a relative workdir against the session workspace', async () => {
  let sessionCalls = 0;
  const { tools, starts, resolveCalls } = makeTools({
    policy: { mode: 'danger-full-access' },
    sessionCwd: async () => {
      sessionCalls += 1;
      return tempHome;
    },
  });
  const expected = path.resolve(tempHome, 'sub', 'dir');
  const result = await tools.bg_start.execute(
    { command: 'node server.js', workdir: 'sub/dir' },
    execFor(),
  );
  assert.equal(result.ok, true);
  assert.equal(sessionCalls, 1, 'the session workspace is the anchor for a relative workdir');
  assert.equal(resolveCalls[0].cwd, expected);
  assert.equal(starts[0].cwd, expected);
  assert.equal(result.cwd, expected);
});

test('bg_start defaults its workdir to the session workspace when omitted', async () => {
  let sessionCalls = 0;
  const { tools, starts, resolveCalls } = makeTools({
    policy: { mode: 'danger-full-access' },
    sessionCwd: async () => {
      sessionCalls += 1;
      return tempHome;
    },
  });
  const result = await tools.bg_start.execute({ command: 'node server.js' }, execFor());
  assert.equal(result.ok, true);
  assert.equal(sessionCalls, 1);
  assert.equal(resolveCalls[0].cwd, tempHome);
  assert.equal(starts[0].cwd, tempHome);
});

test('a resolver preflight failure returns before any restricted-mode approval or spawn', async () => {
  const { tools, starts, requests } = makeTools({
    policy: { mode: 'workspace-write' },
    resolveError: new Error('工作目录不可用（当前 shell：Node）：目录不存在：D:\\work\\missing'),
  });
  const result = await tools.bg_start.execute(
    { command: 'node server.js', workdir: tempHome },
    execFor(),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /工作目录不可用/);
  assert.match(result.error, /目录不存在/);
  assert.equal(starts.length, 0, 'no process is started');
  assert.equal(requests.length, 0, 'no approval prompt is shown for a command that cannot start');
});

test('bg_start keeps the legacy no-policy path free of sandbox approval or metadata', async () => {
  const { tools, starts, requests } = makeTools({ policy: undefined });
  const result = await tools.bg_start.execute(
    { command: 'node server.js', workdir: tempHome },
    execFor(),
  );
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result, 'sandbox'), false);
  assert.equal(requests.length, 0);
  assert.equal(starts.length, 1);
  assert.equal(Object.hasOwn(starts[0], 'sandbox'), false);
});

test('restricted-mode bg_start refuses before spawn and tells the model how to request approval', async () => {
  const { tools, starts, requests } = makeTools({ policy: { mode: 'workspace-write' } });
  const result = await tools.bg_start.execute(
    { command: 'node server.js', workdir: tempHome },
    execFor(),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /workspace-write/);
  assert.match(result.error, /sandbox_permissions: "danger-full-access"/);
  assert.match(result.error, /justification/);
  assert.deepEqual(result.sandbox, { policyMode: 'workspace-write', requiresApproval: true });
  assert.equal(starts.length, 0, 'no process was spawned');
  assert.equal(requests.length, 0, 'no approval was requested before the model asked');
});

test('restricted-mode bg_start with a justification asks for one-shot approval and starts on approval', async () => {
  const approvalService = fakeApprovalService();
  const { tools, starts, requests, terms } = makeTools({
    policy: { mode: 'read-only' },
    approvalService,
  });
  const controller = new AbortController();
  const exec = execFor({ signal: controller.signal });
  const result = await tools.bg_start.execute(
    {
      command: 'node server.js',
      workdir: tempHome,
      sandbox_permissions: 'danger-full-access',
      justification: '启动本地预览服务器供用户验收',
    },
    exec,
  );
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(
    {
      requestedMode: requests[0].requestedMode,
      effectiveMode: requests[0].effectiveMode,
      subject: requests[0].subject,
    },
    {
      requestedMode: 'danger-full-access',
      effectiveMode: 'read-only',
      subject: 'background command',
    },
  );
  assert.match(requests[0].justification, /^persistent background job outside the sandbox until stopped \[shell: Node\]: /);
  assert.match(requests[0].justification, /启动本地预览服务器供用户验收/);
  assert.equal(terms[0].approver, approvalService);
  assert.equal(terms[0].toolName, 'bg_start');
  assert.equal(terms[0].agent, exec.agent);
  assert.equal(terms[0].callId, 'call-7');
  assert.equal(terms[0].signal, controller.signal);
  assert.deepEqual(result.sandbox, {
    policyMode: 'read-only',
    requestedMode: 'danger-full-access',
    approved: true,
    enforcement: 'bg-unconfined-approved',
  });
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].sandbox, result.sandbox);
});

test('restricted-mode bg_start names the /mnt exposure for WSL in refusal and approval text', async () => {
  const { tools, requests } = makeTools({
    policy: { mode: 'workspace-write' },
    dialect: 'wsl',
    wslDistro: 'Ubuntu-24.04',
  });
  const exec = execFor();
  const refused = await tools.bg_start.execute(
    { command: 'node server.js', workdir: tempHome },
    exec,
  );
  assert.equal(refused.ok, false);
  assert.match(refused.error, /WSL is outside the Windows file sandbox/);
  assert.match(refused.error, /\/mnt/);

  const approved = await tools.bg_start.execute(
    {
      command: 'node server.js',
      workdir: tempHome,
      sandbox_permissions: 'danger-full-access',
      justification: 'run a WSL preview server',
    },
    exec,
  );
  assert.equal(approved.ok, true);
  assert.equal(requests.length, 1);
  assert.match(requests[0].justification, /WSL is outside the Windows file sandbox/);
  assert.match(requests[0].justification, /\/mnt/);
  assert.match(requests[0].justification, /不受 Windows 沙箱限制/);
});

test('bg_start hands the current execution to the resolver so shellEnv can be collected', async () => {
  const { tools, resolveCalls } = makeTools({ policy: { mode: 'danger-full-access' } });
  const exec = execFor();
  const result = await tools.bg_start.execute(
    { command: 'node server.js', workdir: tempHome },
    exec,
  );
  assert.equal(result.ok, true);
  assert.equal(resolveCalls.length, 1);
  assert.equal(resolveCalls[0].exec, exec);
});

test('a rejected approval starts nothing and reports the rejection code', async () => {
  const rejection = Object.assign(
    new Error('the user rejected escalating this background command to "danger-full-access"; it stays denied, so stop and explain instead of working around it'),
    { code: 'SANDBOX_ESCALATION_REJECTED' },
  );
  const { tools, starts } = makeTools({
    policy: { mode: 'workspace-write' },
    approveError: rejection,
  });
  const result = await tools.bg_start.execute(
    {
      command: 'node server.js',
      workdir: tempHome,
      sandbox_permissions: 'danger-full-access',
      justification: '需要长期运行',
    },
    execFor(),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /user rejected escalating/);
  assert.deepEqual(result.sandbox, {
    policyMode: 'workspace-write',
    requestedMode: 'danger-full-access',
    approved: false,
    errorCode: 'SANDBOX_ESCALATION_REJECTED',
  });
  assert.equal(starts.length, 0);
});

test('a missing approval channel stays fail-closed with the host error code', async () => {
  const unavailable = Object.assign(
    new Error('sandbox escalation to "danger-full-access" requires approval, but no approval service is composed'),
    { code: 'SANDBOX_ESCALATION_UNAVAILABLE' },
  );
  const { tools, starts } = makeTools({
    policy: { mode: 'workspace-write' },
    approveError: unavailable,
  });
  const result = await tools.bg_start.execute(
    {
      command: 'node server.js',
      workdir: tempHome,
      sandbox_permissions: 'danger-full-access',
      justification: '需要长期运行',
    },
    execFor(),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /no approval service is composed/);
  assert.equal(result.sandbox?.approved, false);
  assert.equal(result.sandbox?.errorCode, 'SANDBOX_ESCALATION_UNAVAILABLE');
  assert.equal(starts.length, 0);
});

test('malformed escalation arguments and non-full-access targets are rejected before approval', async () => {
  const { tools, starts, requests } = makeTools({ policy: { mode: 'workspace-write' } });
  await assert.rejects(
    () => tools.bg_start.execute(
      { command: 'node server.js', workdir: tempHome, sandbox_permissions: 'danger-full-access' },
      execFor(),
    ),
    (error) => error instanceof ToolArgsError && /requires a justification/.test(error.message),
  );
  await assert.rejects(
    () => tools.bg_start.execute(
      { command: 'node server.js', workdir: tempHome, justification: 'why' },
      execFor(),
    ),
    (error) => error instanceof ToolArgsError && /only valid together/.test(error.message),
  );
  await assert.rejects(
    () => tools.bg_start.execute(
      {
        command: 'node server.js',
        workdir: tempHome,
        sandbox_permissions: 'workspace-write',
        justification: 'why',
      },
      execFor(),
    ),
    (error) => error instanceof ToolArgsError && /only supports sandbox_permissions/.test(error.message),
  );
  assert.equal(starts.length, 0);
  assert.equal(requests.length, 0);
});

test('a policy resolution failure fails closed before approval or spawn', async () => {
  const { tools, starts, requests } = makeTools({
    resolvePolicyError: new Error('policy service unavailable'),
  });
  const result = await tools.bg_start.execute(
    { command: 'node server.js', workdir: tempHome },
    execFor(),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /could not resolve the session sandbox policy/);
  assert.equal(starts.length, 0);
  assert.equal(requests.length, 0);
});

test('without escalation support a restricted mode stays refused and rejects escalation args', async () => {
  const { tools, starts, requests } = makeTools({
    policy: { mode: 'workspace-write' },
    canEscalate: false,
  });
  const result = await tools.bg_start.execute(
    { command: 'node server.js', workdir: tempHome },
    execFor(),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /cannot request approval/);
  await assert.rejects(
    () => tools.bg_start.execute(
      {
        command: 'node server.js',
        workdir: tempHome,
        sandbox_permissions: 'danger-full-access',
        justification: 'why',
      },
      execFor(),
    ),
    (error) => error instanceof ToolArgsError && /not available on this host/.test(error.message),
  );
  assert.equal(starts.length, 0);
  assert.equal(requests.length, 0);
});

test('escalation parameters without any sandbox policy are rejected instead of starting unconfined', async () => {
  const { tools, starts, requests } = makeTools({ policy: undefined });
  const result = await tools.bg_start.execute(
    {
      command: 'node server.js',
      workdir: tempHome,
      sandbox_permissions: 'danger-full-access',
      justification: 'why',
    },
    execFor(),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /no sandbox policy to escalate/);
  assert.equal(starts.length, 0);
  assert.equal(requests.length, 0);
});

test('bg_list exposes the sandbox approval facts on a job', async () => {
  const sandbox = {
    policyMode: 'workspace-write',
    requestedMode: 'danger-full-access',
    approved: true,
    enforcement: 'bg-unconfined-approved',
  };
  const { tools } = makeTools({
    policy: undefined,
    sessionsList: [{
      id: 'bg-test-9',
      label: '预览服务器',
      status: 'running',
      pid: 9001,
      sessionId: 'session-a',
      startedAt: 1,
      promoted: false,
      sandbox,
    }],
  });
  const result = await tools.bg_list.execute({}, execFor());
  assert.equal(result.ok, true);
  assert.deepEqual(result.jobs[0].sandbox, sandbox);
  assert.equal(result.jobs[0].jobId, 'bg-test-9');
});

test('BackgroundSessions keeps sandbox facts on the persisted public job record', async () => {
  const sessions = new BackgroundSessions({ debug: () => {} });
  const sandbox = {
    policyMode: 'workspace-write',
    requestedMode: 'danger-full-access',
    approved: true,
    enforcement: 'bg-unconfined-approved',
  };
  let id;
  try {
    const job = sessions.start({
      argv: [process.execPath, '-e', "console.log('sandbox-facts')"],
      command: "node -e console.log('sandbox-facts')",
      cwd: tempHome,
      label: 'sandbox facts test',
      shellLabel: 'Node',
      sandbox,
    });
    id = job.id;
    assert.deepEqual(job.sandbox, sandbox);
    const deadline = Date.now() + 8000;
    let settled = sessions.get(id);
    while (Date.now() < deadline && settled !== undefined
      && (settled.status === 'running' || settled.status === 'stopping')) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      settled = sessions.get(id);
    }
    assert.ok(settled !== undefined, 'job snapshot exists after settlement');
    assert.notEqual(settled.status, 'running');
    assert.deepEqual(settled.sandbox, sandbox);
    assert.deepEqual(JSON.parse(JSON.stringify(settled)), settled);
  } finally {
    if (id !== undefined) sessions.kill(id, 'test cleanup', 'call');
    sessions.dispose();
  }
});
