/**
 * Session consent for shells the Windows sandbox cannot host.
 *
 * DSH's Windows ACL runner wraps a command in a restricted token. Git Bash /
 * MSYS2 / Cygwin aborts inside that token (its private signal pipe DACL does
 * not match the restricting SIDs), and WSL refuses the token with
 * `Wsl/E_ACCESSDENIED`. Neither shell can run inside DSH's native sandbox, so
 * instead of failing every command or asking on every call:
 *
 *   - the first restricted-mode call in one session asks DSH's approval
 *     service once;
 *   - an approval is remembered in process memory only for
 *     `session + shell (path/distro) + sandbox mode`, never written to disk;
 *   - later commands in that session use the shell without asking again and
 *     without the Windows sandbox, and the result records an honest
 *     `*-unconfined-consented` enforcement fact;
 *   - a refusal, cancellation or missing approval channel blocks the call.
 *
 * Niubash and PowerShell are not affected: they run in DSH's native sandbox.
 *
 * @module dsh-shell-switch/shell-consent
 */
import { isCygwinFamily, isWslLauncher } from './argv.js';

/** Process-scoped grants: `${agentId}:${shellKey}:${mode}`. */
const sessionGrants = new Set();

/** Test seam: forget every grant (never called from product paths). */
export function resetSessionConsents() {
  sessionGrants.clear();
}

/**
 * Which incompatibility class a shell belongs to.
 * @param {Record<string, unknown>} shell - the resolved shell.
 * @returns {'cygwin' | 'wsl' | ''} the consent class, or '' when the shell can be sandboxed normally.
 */
export function shellConsentKind(shell) {
  if (isWslLauncher(shell)) return 'wsl';
  if (isCygwinFamily(shell)) return 'cygwin';
  return '';
}

/** The in-memory key for one consent grant. */
export function shellConsentKey(agentId, shell, mode) {
  const shellKey = `${String(shell?.path ?? '').toLowerCase()}#${String(shell?.distro ?? '').toLowerCase()}`;
  return `${String(agentId)}:${shellKey}:${String(mode)}`;
}

/** Has this session + shell + mode already been granted? */
export function hasShellSessionConsent(agentId, shell, mode) {
  return sessionGrants.has(shellConsentKey(agentId, shell, mode));
}

/** The enforcement fact recorded on an approved unconfined run. */
export function sessionConsentEnforcement(kind) {
  return kind === 'wsl' ? 'wsl-unconfined-consented' : 'cygwin-unconfined-consented';
}

/** The model-facing marker that keeps the unconfined state visible in output. */
export function sessionConsentMarker(kind) {
  return `[sandbox: session-consent: ${kind === 'wsl' ? 'wsl' : 'cygwin'}]`;
}

/** Human label for one shell in approval copy. */
function shellLabel(shell) {
  const label = String(shell?.label ?? '').trim();
  return label.length > 0 ? label : 'Git Bash / MSYS2 / Cygwin';
}

/** The audit reason and localized approval text for one shell + mode. */
export function shellConsentCopy(kind, shell, mode) {
  const label = shellLabel(shell);
  const modeName = String(mode ?? '');
  if (kind === 'wsl') {
    return {
      reason: `run WSL (${label}) unconfined under sandbox mode "${modeName}" for this session; the Windows sandbox cannot confine the WSL VM, and WSL can access Windows files under /mnt`,
      displayReason: {
        en: `WSL (${label}) cannot run inside DSH's Windows restricted sandbox (the Windows sandbox cannot confine a VM; a known limit). Allow it to run without the Windows sandbox for this session? Note: WSL can read or modify Windows files under /mnt. The "Allow once" button covers the rest of this session, so later commands in this shell will not ask again. Declining blocks the command; use Niubash/PowerShell or switch the session to full access.`,
        zh: `WSL（${label}）无法在 DSH 的 Windows 受限沙箱中运行（Windows 沙箱管不到虚拟机）。是否允许它在本会话内不受 Windows 沙箱约束运行？注意：WSL 可通过 /mnt 访问和修改本机 Windows 文件。点「允许一次」后，本会话内这个 Shell 的后续命令都不再询问；拒绝则命令不执行，可改用 Niubash / PowerShell 或把会话切到完全权限。`,
      },
    };
  }
  return {
    reason: `run ${label} unconfined under sandbox mode "${modeName}" for this session; its runtime cannot start inside DSH's Windows sandbox (known compatibility limit)`,
    displayReason: {
      en: `The ${label} runtime cannot start inside DSH's Windows restricted sandbox (a known compatibility limit). Allow it to run without the Windows sandbox for this session? The "Allow once" button covers the rest of this session, so later commands in this shell will not ask again. Declining blocks the command; use Niubash/PowerShell or switch the session to full access.`,
      zh: `${label} 的运行时无法在 DSH 的 Windows 受限沙箱中启动（已知兼容限制）。是否允许它在本会话内不受 Windows 沙箱约束运行？点「允许一次」后，本会话内这个 Shell 的后续命令都不再询问；拒绝则命令不执行，可改用 Niubash / PowerShell 或把会话切到完全权限。`,
    },
  };
}

/**
 * Ensure one restricted-mode call may run in a shell DSH cannot sandbox.
 *
 * The first call for a `session + shell + mode` triple asks the approval
 * service once. An `allowed-once` outcome is remembered in memory for that
 * triple; every later call skips the prompt and reports the consent fact.
 * A rejected, cancelled or unavailable ask throws before anything spawns.
 *
 * @param {object} input - the call context.
 * @param {string} input.agentId - the conversation/session owner id.
 * @param {Record<string, unknown>} input.shell - the resolved shell.
 * @param {string} input.mode - the standing sandbox mode.
 * @param {string} [input.callId] - the current tool call id, when known.
 * @param {AbortSignal} [input.signal] - the call cancellation signal.
 * @param {((request: object) => Promise<string>) | undefined} input.requestApproval - asks DSH; returns an ApprovalOutcome.
 * @returns {Promise<{granted: boolean, kind: 'cygwin' | 'wsl' | ''}>} the decision.
 */
export async function ensureShellSessionConsent({ agentId, shell, mode, callId, signal, requestApproval } = {}) {
  const kind = shellConsentKind(shell);
  if (kind === '') return { granted: false, kind: '' };
  if (mode === undefined || mode === null || mode === 'danger-full-access') return { granted: false, kind };
  if (typeof agentId !== 'string' || agentId.length === 0) {
    throw new Error(`${shellLabel(shell)} 需要会话授权才能不受 Windows 沙箱约束运行，但当前调用没有关联会话；请改用 Niubash / PowerShell，或把会话切到完全权限。`);
  }
  const key = shellConsentKey(agentId, shell, mode);
  if (sessionGrants.has(key)) return { granted: true, kind };
  if (typeof requestApproval !== 'function') {
    throw new Error(`${shellLabel(shell)} 无法在当前会话的 Windows 沙箱里启动，而本宿主没有可用的审批通道；请改用 Niubash / PowerShell，或把会话切到完全权限。`);
  }
  const { reason, displayReason } = shellConsentCopy(kind, shell, mode);
  let outcome;
  try {
    outcome = await requestApproval({
      toolName: 'bash',
      ...callId === undefined || callId === '' ? {} : { callId },
      reason,
      displayReason,
      ...signal === undefined ? {} : { signal },
    });
  } catch (error) {
    throw new Error(`无法弹出 ${shellLabel(shell)} 的会话授权窗口：${String(error?.message ?? error)}。命令未执行；请改用 Niubash / PowerShell，或把会话切到完全权限。`);
  }
  if (outcome === 'allowed-once') {
    sessionGrants.add(key);
    return { granted: true, kind };
  }
  if (outcome === 'rejected') {
    throw new Error(`用户拒绝了 ${shellLabel(shell)} 在本会话内不受 Windows 沙箱约束运行，命令未执行。不要重试该 Shell；请改用 Niubash / PowerShell，或把会话切到完全权限。`);
  }
  if (outcome === 'cancelled') {
    throw new Error(`${shellLabel(shell)} 的会话授权已取消，命令未执行。`);
  }
  throw new Error(`没有可用的审批通道来询问 ${shellLabel(shell)} 的会话授权，命令未执行；请改用 Niubash / PowerShell，或把会话切到完全权限。`);
}
