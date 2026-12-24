/**
 * Tests for session-scoped consent when Git Bash / MSYS2 / Cygwin or WSL
 * cannot run inside DSH's Windows sandbox.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ensureShellSessionConsent,
  hasShellSessionConsent,
  resetSessionConsents,
  sessionConsentEnforcement,
  sessionConsentMarker,
  shellConsentKind,
} from '../shell-consent.js';

const GIT_BASH = {
  path: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  id: 'git',
  label: 'Git Bash',
  kind: 'bash',
  compatible: true,
};
const MSYS2 = {
  path: 'C:\\msys64\\usr\\bin\\bash.exe',
  id: 'msys2',
  label: 'MSYS2',
  kind: 'bash',
  compatible: true,
};
const CYGWIN = {
  path: 'C:\\cygwin64\\bin\\bash.exe',
  id: 'cygwin',
  label: 'Cygwin',
  kind: 'bash',
  compatible: true,
};
const WSL = {
  path: 'C:\\Windows\\System32\\wsl.exe',
  id: 'wsl',
  label: 'WSL · Ubuntu',
  distro: 'Ubuntu-24.04',
  kind: 'bash',
  compatible: true,
};
const WSL_DEBIAN = { ...WSL, label: 'WSL · Debian', distro: 'Debian' };
const EMBEDDED = {
  path: 'C:\\Users\\demo\\.dsh\\embedded-niubash\\niu.exe',
  id: 'embedded-niu',
  label: '内置 Niubash',
  kind: 'bash',
  dialect: 'niu',
};
const LOCAL_NIU = {
  path: 'C:\\tools\\niubash\\niu.exe',
  id: 'niubash',
  label: 'Niubash',
  kind: 'bash',
};
const PWSH = {
  path: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  id: 'pwsh',
  label: 'PowerShell 7',
  kind: 'powershell',
  dialect: 'powershell',
};

test('only Cygwin-family shells and WSL need session consent', () => {
  assert.equal(shellConsentKind(GIT_BASH), 'cygwin');
  assert.equal(shellConsentKind(MSYS2), 'cygwin');
  assert.equal(shellConsentKind(CYGWIN), 'cygwin');
  assert.equal(shellConsentKind({ ...GIT_BASH, path: 'D:\\tools\\git-custom\\usr\\bin\\bash.exe', id: 'custom' }), 'cygwin');
  assert.equal(shellConsentKind(WSL), 'wsl');
  assert.equal(shellConsentKind(EMBEDDED), '');
  assert.equal(shellConsentKind(LOCAL_NIU), '');
  assert.equal(shellConsentKind(PWSH), '');
});

test('the first restricted-mode call asks once and the grant covers later calls in the session', async () => {
  resetSessionConsents();
  const requests = [];
  const signal = new AbortController().signal;
  const requestApproval = async (payload) => {
    requests.push(payload);
    return 'allowed-once';
  };
  const first = await ensureShellSessionConsent({
    agentId: 'session-a',
    shell: GIT_BASH,
    mode: 'workspace-write',
    callId: 'call-1',
    signal,
    requestApproval,
  });
  assert.deepEqual(first, { granted: true, kind: 'cygwin' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolName, 'bash');
  assert.equal(requests[0].callId, 'call-1');
  assert.equal(requests[0].signal, signal);
  assert.match(requests[0].displayReason.zh, /本会话/);
  assert.match(requests[0].displayReason.zh, /不受 Windows 沙箱约束/);
  assert.match(requests[0].displayReason.zh, /已知兼容限制/);
  assert.match(requests[0].displayReason.en, /for this session/i);
  assert.match(requests[0].displayReason.en, /known compatibility limit/i);
  assert.equal(hasShellSessionConsent('session-a', GIT_BASH, 'workspace-write'), true);

  const second = await ensureShellSessionConsent({
    agentId: 'session-a',
    shell: GIT_BASH,
    mode: 'workspace-write',
    callId: 'call-2',
    signal,
    requestApproval,
  });
  assert.deepEqual(second, { granted: true, kind: 'cygwin' });
  assert.equal(requests.length, 1, 'the second command does not ask again');
});

test('grants are scoped to session, shell/distro and sandbox mode', async () => {
  resetSessionConsents();
  let asks = 0;
  const requestApproval = async () => {
    asks += 1;
    return 'allowed-once';
  };
  await ensureShellSessionConsent({ agentId: 's1', shell: GIT_BASH, mode: 'workspace-write', requestApproval });
  assert.equal(asks, 1);

  await ensureShellSessionConsent({ agentId: 's2', shell: GIT_BASH, mode: 'workspace-write', requestApproval });
  assert.equal(asks, 2, 'another session asks again');

  await ensureShellSessionConsent({ agentId: 's1', shell: MSYS2, mode: 'workspace-write', requestApproval });
  assert.equal(asks, 3, 'another shell asks again');

  await ensureShellSessionConsent({ agentId: 's1', shell: GIT_BASH, mode: 'read-only', requestApproval });
  assert.equal(asks, 4, 'another sandbox mode asks again');

  await ensureShellSessionConsent({ agentId: 's1', shell: WSL, mode: 'workspace-write', requestApproval });
  assert.equal(asks, 5, 'WSL asks once');
  await ensureShellSessionConsent({ agentId: 's1', shell: WSL_DEBIAN, mode: 'workspace-write', requestApproval });
  assert.equal(asks, 6, 'another WSL distribution asks separately');
  await ensureShellSessionConsent({ agentId: 's1', shell: WSL, mode: 'workspace-write', requestApproval });
  assert.equal(asks, 6, 'the same WSL distribution is already granted');
});

test('sandboxable shells and full-access mode never ask for session consent', async () => {
  resetSessionConsents();
  let asks = 0;
  const requestApproval = async () => {
    asks += 1;
    return 'allowed-once';
  };
  for (const shell of [EMBEDDED, LOCAL_NIU, PWSH]) {
    const result = await ensureShellSessionConsent({ agentId: 's1', shell, mode: 'workspace-write', requestApproval });
    assert.deepEqual(result, { granted: false, kind: '' });
  }
  const full = await ensureShellSessionConsent({ agentId: 's1', shell: GIT_BASH, mode: 'danger-full-access', requestApproval });
  assert.equal(full.granted, false, 'full access never needs a session grant');
  assert.equal(asks, 0);
});

test('WSL approval copy and console marker spell out the /mnt exposure', async () => {
  resetSessionConsents();
  const requests = [];
  await ensureShellSessionConsent({
    agentId: 's1',
    shell: WSL,
    mode: 'read-only',
    requestApproval: async (payload) => {
      requests.push(payload);
      return 'allowed-once';
    },
  });
  assert.equal(requests.length, 1);
  assert.match(requests[0].reason, /\/mnt/);
  assert.match(requests[0].reason, /cannot confine the WSL VM/i);
  assert.match(requests[0].displayReason.zh, /\/mnt/);
  assert.match(requests[0].displayReason.zh, /管不到虚拟机/);
  assert.match(requests[0].displayReason.en, /\/mnt/);
  assert.match(requests[0].displayReason.en, /cannot confine a VM/i);
  assert.equal(sessionConsentEnforcement('wsl'), 'wsl-unconfined-consented');
  assert.equal(sessionConsentEnforcement('cygwin'), 'cygwin-unconfined-consented');
  assert.equal(sessionConsentMarker('wsl'), '[sandbox: session-consent: wsl]');
  assert.equal(sessionConsentMarker('cygwin'), '[sandbox: session-consent: cygwin]');
});

test('a rejected consent blocks the command, stays un-granted and tells the model not to retry', async () => {
  resetSessionConsents();
  let asks = 0;
  const requestApproval = async () => {
    asks += 1;
    return 'rejected';
  };
  await assert.rejects(
    ensureShellSessionConsent({ agentId: 's1', shell: GIT_BASH, mode: 'workspace-write', requestApproval }),
    (error) => {
      assert.match(error.message, /拒绝/);
      assert.match(error.message, /不要重试/);
      assert.match(error.message, /Niubash/);
      return true;
    },
  );
  assert.equal(hasShellSessionConsent('s1', GIT_BASH, 'workspace-write'), false);
  await assert.rejects(
    ensureShellSessionConsent({ agentId: 's1', shell: GIT_BASH, mode: 'workspace-write', requestApproval }),
  );
  assert.equal(asks, 2, 'a rejection is not remembered as a grant');
});

test('cancelled and unavailable approvals fail closed and grant nothing', async () => {
  resetSessionConsents();
  for (const outcome of ['cancelled', 'unavailable']) {
    await assert.rejects(
      ensureShellSessionConsent({
        agentId: 's1',
        shell: WSL,
        mode: 'workspace-write',
        requestApproval: async () => outcome,
      }),
      outcome === 'cancelled' ? /取消/ : /审批通道/,
    );
    assert.equal(hasShellSessionConsent('s1', WSL, 'workspace-write'), false);
  }
});

test('missing approval channel, missing agent and a thrown approval request fail closed', async () => {
  resetSessionConsents();
  await assert.rejects(
    ensureShellSessionConsent({ agentId: 's1', shell: GIT_BASH, mode: 'workspace-write' }),
    (error) => {
      assert.match(error.message, /没有可用的审批通道/);
      assert.match(error.message, /Niubash/);
      return true;
    },
  );
  await assert.rejects(
    ensureShellSessionConsent({
      agentId: '',
      shell: GIT_BASH,
      mode: 'workspace-write',
      requestApproval: async () => 'allowed-once',
    }),
    /没有关联会话/,
  );
  await assert.rejects(
    ensureShellSessionConsent({
      agentId: 's1',
      shell: WSL,
      mode: 'workspace-write',
      requestApproval: async () => {
        throw new Error('approval service unavailable');
      },
    }),
    (error) => {
      assert.match(error.message, /无法弹出/);
      assert.match(error.message, /approval service unavailable/);
      return true;
    },
  );
  assert.equal(hasShellSessionConsent('s1', WSL, 'workspace-write'), false);
});
