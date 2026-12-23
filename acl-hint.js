/**
 * Turn a Windows ACL preparation failure into something the person can act on.
 *
 * DSH's sandbox must add its access rules (a write ACE plus a Low integrity
 * label) to the workspace directory before it runs a command. That is itself a
 * permission change, so it needs WRITE_DAC there; without it the preparation
 * throws `SetNamedSecurityInfoW failed (Win32 5)` and the command never runs.
 * The provider's own message says to check permissions but not how, so this
 * module appends the concrete check and repair steps, plus the one-shot
 * foreground retry path when the host can ask for approval.
 *
 * None of this is a plugin or shell failure: no shell choice affects it.
 */

/** The workspace/temp grant steps whose failure means "cannot change permissions". */
const GRANT_STEPS = /grantWrite|SetNamedSecurityInfoW|AddMandatoryAce/;
/** The per-path lock file the provider creates under TEMP before granting. */
const LOCK_FILE = /dsh-acl-locks/;

/**
 * Model-facing cue that rides the error, matching the official denial hints:
 * the sanctioned retry is one call with the approval fields, not a workaround.
 */
const RETRY_MARKER = '[sandbox: sandbox preparation failed — retry this exact command once with '
  + 'sandbox_permissions: "danger-full-access" + justification; the approval prompt asks the user]';

/** Did this error come from the Windows ACL preparation step? */
export function isAclPreparationFailure(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  // Win32 5 = ERROR_ACCESS_DENIED, named by the call that failed.
  if (!/Win32 5\b/.test(message)) return false;
  return GRANT_STEPS.test(message) || LOCK_FILE.test(message);
}

/** The directory the provider named, when its message carries one. */
export function aclFailureTarget(error, fallback) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const named = /grantWrite\(([^)]+)\)/.exec(message)?.[1];
  if (named !== undefined && named.length > 0) return named.trim();
  return typeof fallback === 'string' && fallback.length > 0 ? fallback : '';
}

/**
 * Lines describing the one-shot foreground route: retry the same call with the
 * official approval fields. Only offered when the host has an approval
 * channel; otherwise the retry would just fail closed.
 * @param {boolean} canEscalate - whether one-shot approval is available.
 * @returns {string[]} guidance lines.
 */
function escalationLines(canEscalate) {
  if (!canEscalate) {
    return ['此宿主没有可用的审批通道，不能只放行这一条命令。'];
  }
  return [
    '只放行这一条命令（不改整个会话）:',
    '  让 Agent 原样重试同一条命令，并带上 sandbox_permissions: "danger-full-access" 和一句 justification；DSH 会弹窗让你确认。',
    '  同意后只这一次按完全权限运行，不会记住；拒绝就不运行。',
  ];
}

/** Guidance for a directory the sandbox cannot provision. */
function workspaceHint(target, canEscalate = false) {
  const quoted = target.length > 0 ? `"${target}"` : '"<session workspace>"';
  const shown = target.length > 0 ? target : '<session workspace>';
  return [
    '',
    '[hint] Windows 文件权限挡住了 DSH 的沙箱准备，不是 shell 或插件的问题：执行命令前，DSH 需要给工作区目录添加沙箱权限（写 ACL + 降完整性标签），而当前账户对该目录没有"更改权限"(WRITE_DAC)，Win32 5 = 拒绝访问。命令没有执行。',
    '',
    '自查 / check:',
    `  icacls ${quoted}`,
    `  powershell -c "(Get-Acl '${shown}').Owner"`,
    '需要：你自己的账户在该目录上有一条显式 (F)（完全控制），或者你是该目录的所有者。',
    '     只有 BUILTIN\\Authenticated Users:(M) 不够 —— Modify 不含"更改权限"。',
    '',
    '修复 / fix（管理员终端执行一次）:',
    `  takeown /F ${quoted} /R /D Y`,
    `  icacls ${quoted} /grant "%USERNAME%":(OI)(CI)F /T`,
    '',
    ...escalationLines(canEscalate),
    '或者临时把本会话访问模式切到 danger-full-access（影响整个会话，失去沙箱隔离）。',
    '推荐：让 Agent 加载内置技能 diagnose-windows-sandbox-acl —— 一条命令诊断并修复（会请求一次审批，不提权）。',
    ...(canEscalate ? ['', RETRY_MARKER] : []),
  ].join('\n');
}

/** Guidance for the lock file DSH creates under TEMP before it grants. */
function tempHint(canEscalate = false) {
  return [
    '',
    '[hint] Windows 文件权限挡住了 DSH 的沙箱准备：它在 %TEMP%\\dsh-acl-locks 下创建每个路径的锁文件时被拒绝（Win32 5 = 拒绝访问），命令没有执行。这不是 shell 或插件的问题；通常是 TEMP 指向了无写权限的目录，或被安全软件拦截。',
    '',
    '自查 / check:',
    '  echo %TEMP%',
    '  icacls "%TEMP%"',
    '  icacls "%TEMP%\\dsh-acl-locks"',
    '需要：当前账户对 %TEMP%（含 dsh-acl-locks）有写权限；可以把 TEMP/TMP 改回你自己的用户临时目录。',
    '',
    ...escalationLines(canEscalate),
    ...(canEscalate ? ['', RETRY_MARKER] : []),
  ].join('\n');
}

/**
 * The guidance appended to the provider's error.
 * @param {string} target - the directory DSH could not provision.
 * @param {string} [message] - the provider message, to pick the right guidance.
 * @param {boolean} [windows] - whether this is the Windows ACL case.
 * @param {{ canEscalate?: boolean }} [options] - whether the host can ask for a one-shot approval.
 * @returns {string} a multi-line hint, or '' when it does not apply.
 */
export function aclFailureHint(target, message = '', windows = process.platform === 'win32', options = {}) {
  if (!windows) return '';
  const canEscalate = options?.canEscalate === true;
  if (!GRANT_STEPS.test(message) && LOCK_FILE.test(message)) return tempHint(canEscalate);
  if (!GRANT_STEPS.test(message)) return '';
  return workspaceHint(target, canEscalate);
}

/**
 * Append the guidance to an ACL preparation error, in place.
 *
 * The error keeps its identity (code, cause, stack) because callers classify it;
 * only `message` grows, and an already-augmented message is left alone.
 * @param {unknown} error - the thrown preparation failure.
 * @param {string} [fallbackPath] - workspace root to name when the message has none.
 * @param {{ canEscalate?: boolean }} [options] - whether the host can ask for a one-shot approval.
 * @returns {unknown} the same error (augmented when applicable).
 */
export function augmentAclFailure(error, fallbackPath, options = {}) {
  if (!isAclPreparationFailure(error)) return error;
  const message = error.message;
  // Idempotent: a hint that reached the user once is not repeated.
  if (message.includes('diagnose-windows-sandbox-acl') || message.includes('[hint]')) return error;
  // The error is already proven to be the Windows ACL failure by
  // isAclPreparationFailure(), so the hint is useful even when this module is
  // exercised on another host.
  const hint = aclFailureHint(aclFailureTarget(error, fallbackPath), message, true, options);
  if (hint === '') return error;
  try {
    error.message = `${message}\n${hint}`;
  } catch {
    // A frozen error keeps its original text; classification matters more.
  }
  return error;
}
