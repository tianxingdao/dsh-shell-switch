/**
 * dsh-shell-switch — Host half.
 *
 * Adds a `bash` tool that runs commands in a shell this machine actually has
 * (Niubash, Git Bash, MSYS2, Cygwin, or any `bash.exe` on PATH) instead of
 * rewriting them for PowerShell, plus a **Settings → Shell** page that lists
 * every local shell so the choice can change without a restart.
 *
 * The PowerShell tool and the host's own `ctx.shell` executor stay untouched:
 * each Agent gets a private `shell` service scope and its own copy of the
 * shipped `@deepseek-ai/dsh-tool-bash`, so background jobs, spill files and the
 * sandbox escalation surface keep working exactly as the official tool does.
 *
 * Settings API (loopback, same origin):
 *   GET  /api/dsh-shell-switch/state     detected shells + the effective one
 *   POST /api/dsh-shell-switch/select    { path } or { action: 'reset' }
 *
 * The choice lives in `$DSH_HOME/shell-switch.json` and is re-read per command.
 *
 * @module dsh-shell-switch
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  backgroundShellEnv,
  isCmd,
  isNiu,
  isPowerShell,
  isWslLauncher,
  isEmptyShellConfig,
  normalizeShellConfig,
  NIUBASH_COMMAND_LINE_BUDGET,
  niubashArgvLengthError,
  POWERSHELL_COMMAND_LINE_BUDGET,
  powershellArgvLengthError,
  POWERSHELL_UTF8_PREFACE,
  shellArgv,
  shellConfigKey,
  shellRunEnv,
  shellSwitchEnvFacts,
  WINDOWS_COMMAND_LINE_MAX,
} from './argv.js';
import { BackgroundSessions, DEFAULT_MAX_JOBS, DEFAULT_MAX_LOG_BYTES, DEFAULT_AUTO_CLEANUP_KEEP } from './background.js';
import { buildBackgroundTools } from './background-tools.js';
import { BackgroundJobBridge, DEFAULT_OFFICIAL_RETAIN, normalizeOfficialRetain } from './background-jobs.js';
import { augmentAclFailure } from './acl-hint.js';
import { appendDebugLog } from './debug-log.js';
import { ensureShellSessionConsent, sessionConsentEnforcement, sessionConsentMarker, shellConsentKind } from './shell-consent.js';
import { registerTroubleshootingSkill } from './skill.js';
import { ForegroundLive, isShellToolName } from './foreground-live.js';
import { installTerminalIntegration, terminalPathForShell } from './terminal.js';
import { diagnoseShellPath, diagnoseWorkdir, formatCheckedPaths } from './preflight.js';
import { busyboxDescriptor, classifyPosixBinary, CMD_NOTE, NU_NOTE, orderShells, posixShells } from './posix-shells.js';
import { DIALECT_SECTION_NAME, shellGuidance } from './shell-guidance.js';
import { createSessionSelectionStore } from './session-selection.js';
import {
  assetFor as embeddedAssetFor,
  embeddedInstalled,
  installEmbedded,
  removeEmbedded,
  resolveEmbeddedExe,
  embeddedRoot,
  EMBEDDED_VERSION,
  MIN_NIUBASH_VERSION,
  isNiubashVersionBelowMinimum,
  activeVersion,
  installedVersions,
  checkUpdate,
  updateEmbedded,
  rollbackEmbedded,
  compareVersions,
  EMBEDDED_SOURCES,
  embeddedSourceCandidates,
  embeddedSourceEndpoints,
  normalizeEmbeddedSource,
  cleanupOldEmbeddedVersions,
} from './embedded.js';

const API = '/api/dsh-shell-switch';
const SETTINGS_FILE = 'shell-switch.json';
const DEFAULT_SHELL = 'auto';
const isWin = process.platform === 'win32';
/** Default window (seconds) for classifying a successful finish as "quick". */
const DEFAULT_QUICK_SUCCESS_SECONDS = 15;
/** Upper bound for the configurable quick-finish window. */
const MAX_QUICK_SUCCESS_SECONDS = 3600;

/**
 * Resolve a package that ships with the running DeepSeek Harness installation.
 * A profile-installed bundle cannot resolve `@deepseek-ai/dsh-*` on its own, so
 * the host process's own entry point is used as the resolution anchor.
 * @returns {NodeRequire} a require anchored inside the DSH installation.
 */
function dshRequire() {
  const anchors = [];
  // A global install starts through a symlink (npm: bin/dsh -> lib/bin.js, and
  // pnpm's Linux shim does the same), so the link's own directory has no
  // node_modules. Probe both the given path and its real path.
  const addAnchor = (candidate) => {
    if (candidate === undefined || candidate === '') return;
    anchors.push(candidate);
    try {
      const real = fs.realpathSync(candidate);
      if (real !== candidate) anchors.push(real);
    } catch {
      // Missing paths still produce a useful probe message below.
    }
  };
  if (process.argv[1] !== undefined) addAnchor(process.argv[1]);
  if (process.env.DSH_INSTALL !== undefined) addAnchor(path.join(process.env.DSH_INSTALL, 'package.json'));
  addAnchor(path.join(process.cwd(), 'package.json'));
  const probes = [];
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      req.resolve('@deepseek-ai/dsh-shell');
      return req;
    } catch (error) {
      probes.push(`${anchor}: ${error?.code ?? error}`);
    }
  }
  let dir = path.dirname(fileURLToPath(import.meta.url));
  const root = path.parse(dir).root;
  while (dir !== root) {
    const candidate = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-shell', 'lib', 'index.js');
    if (fs.existsSync(candidate)) return createRequire(candidate);
    dir = path.dirname(dir);
  }
  throw new Error(
    `dsh-shell-switch: cannot locate the DeepSeek Harness installation (tried ${probes.join('; ')}); set DSH_INSTALL to its directory`,
  );
}

const dsh = dshRequire();
const loadShipped = (id) => import(pathToFileURL(dsh.resolve(id)).href);

/**
 * The shipped packages, loaded once and reused.
 *
 * Loading is deferred until {@link shipped} is first awaited: creating an
 * Agent must not pay for three dynamic imports, and only attaching an Agent
 * actually needs these modules. A second Agent reuses the same promise.
 * @returns {Promise<{ SandboxBashExecutor: Function, toolBash: object, toolPwsh: object, validateEscalationArgs?: Function, approveEscalation?: Function }>} the loaded modules.
 */
let shippedPromise;
function shipped() {
  shippedPromise ??= Promise.all([
    loadShipped('@deepseek-ai/dsh-bash-sandbox'),
    loadShipped('@deepseek-ai/dsh-tool-bash'),
    // The official PowerShell tool, used when a PowerShell shell is selected.
    loadShipped('@deepseek-ai/dsh-tool-pwsh'),
  ]).then(async ([sandbox, tool, pwshTool]) => {
    // The confined path is driven locally (see the executor below), so it also
    // needs the diagnostics the shipped executor imports from dsh-sandbox.
    const diagnostics = await loadShipped('@deepseek-ai/dsh-sandbox');
    return {
      SandboxBashExecutor: sandbox.SandboxBashExecutor,
      SandboxUnavailableError: diagnostics.SandboxUnavailableError,
      classifyRunnerFailure: diagnostics.classifyRunnerFailure,
      isRunnerSpawnFailure: diagnostics.isRunnerSpawnFailure,
      sandboxDenialMarker: diagnostics.sandboxDenialMarker,
      // One-shot escalation surface for bg_start's explicit background
      // approval (the same helpers the shipped bash tool uses). Optional on
      // older hosts: a missing export keeps bg_start fail-closed in restricted
      // modes instead of silently running unconfined.
      approveEscalation: diagnostics.approveEscalation,
      validateEscalationArgs: diagnostics.validateEscalationArgs,
      SandboxEscalationError: diagnostics.SandboxEscalationError,
      toolBash: tool,
      toolPwsh: pwshTool,
    };
  });
  return shippedPromise;
}

/** The schemastery instance, loaded in parallel with the first Agent attach. */
let schemasteryPromise;
function schemastery() {
  schemasteryPromise ??= loadShipped('@deepseek-ai/schemastery').then((module) => module.default ?? module);
  return schemasteryPromise;
}

const z = await schemastery();

/** The background-session manager, created once per row apply and shared. */
let backgroundSessions = null;
/** The optional bridge to DSH's official job registry (`ctx.jobs`). */
let backgroundJobBridge = null;
// True while the optional terminal-controller decoration is installed.
let terminalControllerIntegrated = false;
/** Lazily-loaded DSH tool-definition helpers for the `bg_*` tools. */
let toolKitPromise;
function toolKit() {
  toolKitPromise ??= loadShipped('@deepseek-ai/dsh-tools').then((module) => ({
    defineTool: module.defineTool,
    ToolArgsError: module.ToolArgsError,
  }));
  return toolKitPromise;
}

/**
 * Read the `background` sub-config, unwrapping the volatile cell around it and
 * the cells around each field, so plain values come back regardless of whether
 * the row config delivered a raw object or a schemastery cell.
 * @param {Record<string, unknown>} config - the row config.
 * @returns {{ enabled: boolean, maxLogBytes: number, maxJobs: number, autoCleanup: boolean, autoCleanupKeep: number, officialRetain: number }} resolved values.
 */
function backgroundConfig(config) {
  const raw = valueOf(config?.background, undefined);
  const inner = raw !== null && typeof raw === 'object' ? raw : {};
  const saved = readStore();
  return {
    enabled: valueOf(inner.enabled, true) !== false,
    maxLogBytes: Number(valueOf(inner.maxLogBytes, DEFAULT_MAX_LOG_BYTES)),
    maxJobs: Number(valueOf(inner.maxJobs, DEFAULT_MAX_JOBS)),
    // Runtime panel choices override Config and survive a restart. With no
    // saved choice, auto-cleanup defaults on (50 newest stopped jobs, global).
    autoCleanup: saved.autoCleanup ?? (valueOf(inner.autoCleanup, true) !== false),
    autoCleanupKeep: saved.autoCleanupKeep ?? Number(valueOf(inner.autoCleanupKeep, DEFAULT_AUTO_CLEANUP_KEEP)),
    // Per-conversation retention for the official session panel. The sidebar
    // has its own auto-cleanup; this only bounds the official registry rows.
    officialRetain: saved.officialRetain
      ?? normalizeOfficialRetain(valueOf(inner.officialRetain, DEFAULT_OFFICIAL_RETAIN)),
    quickSuccessSeconds: saved.quickSuccessSeconds
      ?? normalizeQuickSuccessSeconds(valueOf(inner.quickSuccessSeconds, DEFAULT_QUICK_SUCCESS_SECONDS)),
  };
}

/** Plugin config: the bash executor's budgets plus the shell choice. */
export const Config = z.object({
  shell: z.string().default(DEFAULT_SHELL).volatile(),
  shellPath: z.string().default('').volatile(),
  cwd: z.string().volatile(),
  timeoutMs: z.number().default(120000).volatile(),
  maxTimeoutMs: z.number().default(600000).volatile(),
  maxOutputBytes: z.number().default(64000).volatile(),
  maxSpillBytes: z.number().default(64 * 1024 * 1024).volatile(),
  graceMs: z.number().default(3000).volatile(),
  /** Load the user's PowerShell profile for PowerShell commands (default: no). */
  loadProfile: z.boolean().default(false).volatile(),
  /**
   * Keep a foreground command that reaches its timeout running as a background
   * job instead of killing it (default true). The job is adopted by this
   * plugin's own manager, so it appears in the sidebar panel and is read with
   * `bg_output` / stopped with `bg_kill`, exactly like a `bg_start` job.
   */
  promoteOnTimeout: z.boolean().default(true).volatile(),
  /**
   * Persistent background sessions: `bg_start`/`bg_output`/`bg_list`/`bg_kill`
   * tools that run real detached processes surviving the call and a restart.
   * When DSH's official job registry is present, these jobs are also registered
   * there so the conversation panel and `job_*` tools show the same tasks.
   *
   * Plain (non-volatile) fields: schemastery rejects volatile inside a volatile
   * object, and these are static config, not per-read runtime values.
   */
  background: z.object({
    enabled: z.boolean().default(true),
    /** Per-job log cap in bytes; older output is dropped on rotation. */
    maxLogBytes: z.number().default(DEFAULT_MAX_LOG_BYTES),
    /** How many settled jobs to retain; oldest pruned first. */
    maxJobs: z.number().default(DEFAULT_MAX_JOBS),
    /** Auto-delete old STOPPED jobs; when on, keep only `autoCleanupKeep`. */
    autoCleanup: z.boolean().default(true),
    /** How many newest stopped jobs auto-cleanup keeps. */
    autoCleanupKeep: z.number().default(DEFAULT_AUTO_CLEANUP_KEEP),
    /** Finished jobs kept per conversation in the official session panel (0 = none). */
    officialRetain: z.number().default(DEFAULT_OFFICIAL_RETAIN),
    /** Successful finishes within this many seconds count as quick (0 = off). */
    quickSuccessSeconds: z.number().default(DEFAULT_QUICK_SUCCESS_SECONDS),
  }).default({}),
  /**
   * Embedded Niubash: ship a self-contained bash so a machine without one
   * (Windows) is ready out of the box. On Linux/macOS a system bash already
   * exists, so this is off by default there and the system bash is preferred.
   * `autoInstall` downloads the latest release on first need (pinned baseline
   * when the release lookup fails); `baseUrl` points at a mirror. Plain fields
   * (no volatile nesting).
   */
  embedded: z.object({
    /** Offer the embedded shell in the picker. Default: on Windows, off elsewhere. */
    enabled: z.boolean().default(isWin),
    /** Auto-download + extract the latest embedded bash when it is missing (Windows). */
    autoInstall: z.boolean().default(true),
    /** Release host override; defaults to the project's GitHub releases. */
    baseUrl: z.string().default(''),
    /** GitHub Releases API base override (for the online update check). */
    releasesApi: z.string().default(''),
    /** Check GitHub for a newer Niubash on startup (prompt only, never auto-download). */
    checkOnStartup: z.boolean().default(true),
  }).default({}),
});

/** Append one line to a debug log; diagnostics must never break activation. */
function debug(...parts) {
  const line = `${new Date().toISOString()} [${process.pid}] ${parts
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ')}\n`;
  appendDebugLog(line);
}

/** Read a config value that may be a plain value or a schemastery Volatile cell. */
function valueOf(cell, fallback) {
  if (cell !== undefined && cell !== null && typeof cell.get === 'function') return cell.get();
  return cell ?? fallback;
}

/**
 * Normalize a row config into the Volatile shape the shipped executor reads.
 * The executor is constructed by hand here, so wrapping is this plugin's job.
 * @param {Record<string, unknown>} config - the row config.
 * @returns {Record<string, { get: () => unknown }>} the executor config.
 */
function executorConfig(config) {
  const cell = (value, fallback) => {
    const resolved = value ?? fallback;
    if (resolved !== null && typeof resolved === 'object' && typeof resolved.get === 'function') return resolved;
    return { get: () => resolved };
  };
  return {
    shell: cell(config?.shell, DEFAULT_SHELL),
    shellPath: cell(config?.shellPath, ''),
    cwd: cell(config?.cwd, undefined),
    timeoutMs: cell(config?.timeoutMs, 120000),
    maxTimeoutMs: cell(config?.maxTimeoutMs, 600000),
    maxOutputBytes: cell(config?.maxOutputBytes, 64000),
    maxSpillBytes: cell(config?.maxSpillBytes, 64 * 1024 * 1024),
    graceMs: cell(config?.graceMs, 3000),
    loadProfile: cell(config?.loadProfile, false),
    promoteOnTimeout: cell(config?.promoteOnTimeout, true),
  };
}

/** The per-user preferences file, outside any session so every agent sees it. */
function selectionFile() {
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  return path.join(home, SETTINGS_FILE);
}

/** The status filters the sidebar's background-jobs tab can open with. */
const BG_DEFAULT_FILTERS = new Set(['all', 'running', 'failed']);
/**
 * Clamp a stored default-filter preference.
 * @param {unknown} value - the stored value.
 * @returns {'all' | 'running' | 'failed'} a valid filter (default all).
 */
function normalizeBgDefaultFilter(value) {
  return BG_DEFAULT_FILTERS.has(value) ? value : 'all';
}
/** Accept only a whole number of seconds in [0, 3600]; 0 turns the rule off. */
function normalizeQuickSuccessSeconds(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_QUICK_SUCCESS_SECONDS;
  return Math.max(0, Math.min(MAX_QUICK_SUCCESS_SECONDS, Math.floor(value)));
}

let storeCache = { at: -1, value: null };

/**
 * Read the preferences store.
 *
 * Shape: `{ shell: { path, at } | null }`. Version 0.1 wrote the shell path at
 * the top level, and 0.2 added a now-removed `disablePwsh` flag; both older
 * shapes are tolerated on read and normalized on the next write.
 * @returns {{ shell: { path: string, at?: string } | null }} the store.
 */
function readStore() {
  const file = selectionFile();
  let stamp = 0;
  try {
    stamp = fs.statSync(file).mtimeMs;
  } catch {
    stamp = 0;
  }
  if (storeCache.at === stamp) return storeCache.value;
  let shell = null;
  let customPaths = [];
  let shellConfigs = {};
  let followTerminal = true;
  let composerPicker = true;
  let autoCleanup;
  let autoCleanupKeep;
  let officialRetain;
  let bgDefaultFilter = 'all';
  let quickSuccessSeconds;
  let embeddedSource = 'auto';
  let embeddedSourceExplicit = false;
  let embeddedCardHidden = false;
  if (stamp !== 0) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const candidate = parsed?.shell ?? parsed;
      if (typeof candidate?.path === 'string' && candidate.path.length > 0) {
        shell = {
          path: candidate.path,
          ...typeof candidate.distro === 'string' && candidate.distro.length > 0 ? { distro: candidate.distro } : {},
          at: candidate.at ?? parsed?.at,
        };
      }
      if (Array.isArray(parsed?.customPaths)) {
        customPaths = parsed.customPaths.filter((p) => typeof p === 'string' && p.length > 0);
      }
      if (parsed?.shellConfigs !== null && typeof parsed?.shellConfigs === 'object' && !Array.isArray(parsed.shellConfigs)) {
        for (const [key, value] of Object.entries(parsed.shellConfigs)) {
          if (typeof key !== 'string' || key.length === 0) continue;
          const advanced = normalizeShellConfig(value);
          if (!isEmptyShellConfig(advanced)) shellConfigs[key] = advanced;
        }
      }
      // Absent means enabled for existing installs; only an explicit false
      // disables terminal following.
      if (parsed?.followTerminal === false) followTerminal = false;
      // Absent means shown, so the switch appears for existing installs too;
      // only an explicit false hides it.
      if (parsed?.composerPicker === false) composerPicker = false;
      if (typeof parsed?.autoCleanup === 'boolean') autoCleanup = parsed.autoCleanup;
      if (Number.isFinite(parsed?.autoCleanupKeep)) autoCleanupKeep = Math.max(0, Math.floor(parsed.autoCleanupKeep));
      if (Number.isFinite(parsed?.officialRetain)) officialRetain = normalizeOfficialRetain(parsed.officialRetain);
      if (BG_DEFAULT_FILTERS.has(parsed?.bgDefaultFilter)) bgDefaultFilter = parsed.bgDefaultFilter;
      if (Number.isFinite(parsed?.quickSuccessSeconds)) quickSuccessSeconds = normalizeQuickSuccessSeconds(parsed.quickSuccessSeconds);
      if (EMBEDDED_SOURCES.includes(parsed?.embeddedSource)) {
        // Older builds always wrote the default 'github' into shell-switch.json,
        // so a bare 'github' without the explicit marker is the old default and
        // migrates to 'auto' (probe both, remember the fastest).
        const legacyDefault = parsed.embeddedSource === 'github' && parsed?.embeddedSourceExplicit !== true;
        embeddedSource = legacyDefault ? 'auto' : parsed.embeddedSource;
      }
      if (parsed?.embeddedSourceExplicit === true) embeddedSourceExplicit = true;
      if (parsed?.embeddedCardHidden === true) embeddedCardHidden = true;
    } catch {
      // A corrupt file behaves like an empty one.
    }
  }
  storeCache = { at: stamp, value: { shell, customPaths, shellConfigs, followTerminal, composerPicker, autoCleanup, autoCleanupKeep, officialRetain, bgDefaultFilter, quickSuccessSeconds, embeddedSource, embeddedSourceExplicit, embeddedCardHidden } };
  return storeCache.value;
}

/**
 * Merge a patch into the store and persist it.
 * @param {{ shell?: { path: string, distro?: string, at?: string } | null, customPaths?: string[] }} patch - fields to replace.
 * @returns {{ shell: { path: string, at?: string } | null, customPaths: string[] }} the new store.
 */
function writeStore(patch) {
  const next = { ...readStore(), ...patch };
  const payload = {};
  if (next.shell !== null && next.shell !== undefined) {
    payload.shell = {
      path: next.shell.path,
      ...typeof next.shell.distro === 'string' && next.shell.distro.length > 0 ? { distro: next.shell.distro } : {},
      at: next.shell.at ?? new Date().toISOString(),
    };
  }
  if (Array.isArray(next.customPaths) && next.customPaths.length > 0) {
    payload.customPaths = next.customPaths;
  }
  // Per-shell advanced settings, keyed by `path#distro`. Only entries that
  // actually change something are written.
  const configs = Object.fromEntries(
    Object.entries(next.shellConfigs ?? {}).filter(([, value]) => !isEmptyShellConfig(value)),
  );
  if (Object.keys(configs).length > 0) payload.shellConfigs = configs;
  payload.followTerminal = next.followTerminal !== false;
  payload.composerPicker = next.composerPicker !== false;
  if (typeof next.autoCleanup === 'boolean') payload.autoCleanup = next.autoCleanup;
  if (Number.isFinite(next.autoCleanupKeep)) payload.autoCleanupKeep = Math.max(0, Math.floor(next.autoCleanupKeep));
  if (Number.isFinite(next.officialRetain)) payload.officialRetain = normalizeOfficialRetain(next.officialRetain);
  payload.bgDefaultFilter = normalizeBgDefaultFilter(next.bgDefaultFilter);
  if (Number.isFinite(next.quickSuccessSeconds)) payload.quickSuccessSeconds = normalizeQuickSuccessSeconds(next.quickSuccessSeconds);
  payload.embeddedSource = normalizeEmbeddedSource(next.embeddedSource);
  if (payload.embeddedSource !== 'auto' && next.embeddedSourceExplicit === true) {
    payload.embeddedSourceExplicit = true;
  }
  payload.embeddedCardHidden = next.embeddedCardHidden === true;
  const file = selectionFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  storeCache = { at: -1, value: null };
  return readStore();
}

/** The stored shell choice, if any. */
const readSelection = () => readStore().shell;
/** Remember one shell path. */
const writeSelection = (shellPath, distro) =>
  writeStore({
    shell: {
      path: shellPath,
      ...distro === undefined ? {} : { distro },
      at: new Date().toISOString(),
    },
  });
/** Forget the shell choice. */
const clearSelection = () => writeStore({ shell: null });

/**
 * Move a saved default selection that still points at an older bundled-Niubash
 * directory to the currently active install, so upgrading Niubash carries the
 * choice along instead of leaving it pinned to a version that may be pruned.
 * @param {Record<string, unknown> | undefined} entry - the discovered embedded entry.
 * @returns {boolean} true when the stored selection was rewritten.
 */
function migrateEmbeddedSelection(entry) {
  if (entry === undefined || entry.installed === false || typeof entry.path !== 'string') return false;
  const selected = readSelection();
  if (selected === null || typeof selected.path !== 'string') return false;
  if (selected.path === entry.path || !isEmbeddedShellPath(selected.path)) return false;
  writeStore({ shell: { ...selected, path: entry.path } });
  debug('selection-migrated', selected.path, '->', entry.path);
  return true;
}

/**
 * Move a saved selection to the currently active bundled-Niubash install.
 * Runs immediately after an install, upgrade or rollback flips the active
 * version (and as a fallback on every discovery for a hand-edited store).
 * @returns {boolean} true when the stored selection was rewritten.
 */
function migrateEmbeddedSelectionToActive() {
  if (!embeddedInstalled()) return false;
  const exe = resolveEmbeddedExe();
  if (typeof exe !== 'string') return false;
  return migrateEmbeddedSelection({ id: 'embedded-niu', path: exe, installed: true });
}

/**
 * Per-conversation overrides kept in memory only. A conversation without an
 * entry follows the global selection above; closing it or reloading the Host
 * drops the override. The composer switch writes here instead of changing the
 * global default, so other conversations keep their own choice.
 */
const sessionSelections = createSessionSelectionStore();

/** Normalize a conversation id from an agent, string, or HTTP body. */
function sessionSelectionId(value) {
  if (typeof value === 'string') return value.trim();
  if (value !== null && typeof value === 'object' && typeof value.id === 'string') return value.id.trim();
  return '';
}

/** The override for one conversation, or null when it follows the global choice. */
const readSessionSelection = (sessionId) => {
  const id = sessionSelectionId(sessionId);
  return id.length === 0 ? null : sessionSelections.get(id);
};

/** Remember one conversation's shell override (memory only). */
const writeSessionSelection = (sessionId, shellPath, distro) => sessionSelections.set(sessionId, {
  path: shellPath,
  ...distro === undefined ? {} : { distro },
});

/** Drop one conversation's override so it follows the global choice again. */
const clearSessionSelection = (sessionId) => sessionSelections.clear(sessionId);

/** The list of manually-added shell paths. */
const readCustomPaths = () => readStore().customPaths ?? [];

/**
 * Add a manual shell path to the picker (idempotent). Does NOT select it; the
 * user picks it in the dropdown as usual.
 * @param {string} shellPath - absolute executable path.
 * @returns {string[]} the new list.
 */
function addCustomPath(shellPath) {
  const current = readCustomPaths();
  const norm = (p) => String(p).toLowerCase();
  if (current.some((p) => norm(p) === norm(shellPath))) return current;
  const next = [...current, shellPath];
  writeStore({ customPaths: next });
  return next;
}

/**
 * Remove a manual shell path from the picker.
 * @param {string} shellPath - the path to drop.
 * @returns {string[]} the new list.
 */
function removeCustomPath(shellPath) {
  const norm = (p) => String(p).toLowerCase();
  const next = readCustomPaths().filter((p) => norm(p) !== norm(shellPath));
  writeStore({ customPaths: next });
  return next;
}

// ---------------------------------------------------------------------------
// Probe caches
//
// Every probe below spawns a process, and a real machine pays seconds for some
// of them: one `reg query /s` of a hive measured 1.4 s (three hives ≈ 3 s), and
// a stopped WSL distro answers its first `bash -c` only after 4.7 s. Spawning
// them *synchronously* is what made the Settings page sit on "detecting local
// shells": the probe ran on the host's event loop, so the request that
// triggered it — and even its already-computed response — could not be written
// until the last probe had finished.
//
// So: probes spawn asynchronously, the HTTP surface only ever reads a cache,
// and a scan that is still running is reported as `pending` so the page can
// come back for the result instead of waiting for it. The caches are persisted
// next to the selection file, so a host restart does not pay for them again.
// ---------------------------------------------------------------------------

const SCAN_CACHE_FILE = 'shell-switch-scan.json';
const SCAN_TTL_MS = 10 * 60 * 1000;

/** The machine-local probe cache, next to the selection file. */
function scanCacheFile() {
  return path.join(path.dirname(selectionFile()), SCAN_CACHE_FILE);
}

/**
 * Promisified `execFile` that never throws.
 * @param {string} file - executable to spawn.
 * @param {string[]} args - its arguments.
 * @param {Record<string, unknown>} [options] - node exec options.
 * @returns {Promise<{ok: boolean, stdout: string|Buffer, error: Error|null}>} the outcome.
 */
function runFile(file, args, options = {}) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { windowsHide: true, ...options }, (error, stdout) => {
        resolve({ ok: error === null || error === undefined, stdout: stdout ?? '', error: error ?? null });
      });
    } catch (error) {
      resolve({ ok: false, stdout: '', error });
    }
  });
}

/** Hives that list installed programs. */
const UNINSTALL_KEYS = [
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
];

/**
 * Installed programs whose `InstallLocation` names a shell family.
 *
 * Both families matter: Niubash/Winuxsh for `winuxcmd`, Git for Windows (stored
 * as "Git version 2.4x.x") for `bin`/`usr\bin`, which is how a scoop or
 * portable install is found when it is not in a standard path.
 * @param {string} output - raw output of one `reg query <hive> /s`.
 * @returns {Array<{family: string, display: string, location: string}>} install locations of shell-family programs.
 */
function parseUninstallDump(output) {
  const locations = [];
  for (const block of String(output).split(/\r?\n\s*\r?\n/)) {
    const family = /niubash|winuxsh/i.test(block)
      ? 'niubash'
      : /displayname\s+REG_SZ\s+git version/i.test(block)
        ? 'git'
        : null;
    if (family === null) continue;
    const display = /DisplayName\s+REG_SZ\s+(.+)/i.exec(block)?.[1].trim() ?? family;
    const match = /InstallLocation\s+REG_SZ\s+(.+)/i.exec(block);
    const location = match !== null && match[1].trim().length > 0 ? match[1].trim() : '';
    if (location.length > 0) locations.push({ family, display, location });
  }
  return locations;
}

/** Last successful hive scan, and the pass currently in flight (if any). */
let registryCache = { at: 0, locations: [] };
let registryPending = null;

/** Is a hive scan running right now? */
function registryScanPending() {
  return registryPending !== null;
}

/**
 * One full hive scan, asynchronously — the three hives take ~3 s together, and
 * none of that may be spent on the event loop of the host process.
 * @returns {Promise<{at: number, locations: Array<object>}>} the fresh cache value.
 */
async function scanUninstall() {
  if (!isWin) return { at: Date.now(), locations: [] };
  const locations = [];
  for (const key of UNINSTALL_KEYS) {
    const { ok, stdout } = await runFile('reg.exe', ['query', key, '/s'], {
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (!ok || typeof stdout !== 'string') continue;
    locations.push(...parseUninstallDump(stdout));
  }
  return { at: Date.now(), locations };
}

/**
 * Start a hive scan unless one is already running.
 * @returns {Promise<Array<object>>} the locations once the scan is done.
 */
function ensureRegistryScan() {
  if (!isWin) return Promise.resolve([]);
  if (registryPending !== null) return registryPending;
  registryPending = scanUninstall()
    .catch(() => ({ at: Date.now(), locations: [] }))
    .then((next) => {
      registryCache = next;
      registryPending = null;
      // The list that was served before this scan finished may be missing a
      // registry-only install, so the next read has to rebuild it.
      discovery = { at: 0, shells: [] };
      saveScanCache();
      return next.locations;
    });
  return registryPending;
}

/**
 * Non-blocking view of the hive scan: the cached result, refreshed in the
 * background when it is stale. Never waits — its caller is the request path.
 * @returns {Array<{family: string, display: string, location: string}>} cached install locations.
 */
function uninstallLocations() {
  if (!isWin) return [];
  if (Date.now() - registryCache.at >= SCAN_TTL_MS) void ensureRegistryScan();
  return registryCache.locations;
}

/** Wait for a fresh hive scan (explicit rescan only). */
async function uninstallLocationsSettled() {
  await ensureRegistryScan();
  return registryCache.locations;
}

/**
 * The WSL distributions installed on this machine, from `wsl -l -q`.
 *
 * `wsl.exe -l -q` writes UTF-16LE, so its output is decoded explicitly; a
 * machine without WSL (or with only the `docker-desktop` utility distro)
 * simply returns what it printed. Results are cached for ten minutes because
 * the command spawns a process.
 * @param {boolean} [refresh] - ignore the short-lived cache.
 * @returns {Array<{name: string, running: boolean, bash: boolean|null}>} installed distributions;
 *   `bash` is null until probed.
 */
let wslCache = { at: 0, distros: [] };
/** The distro scan currently in flight (if any). */
let wslPending = null;

/** Is a `wsl -l` scan running right now? */
function wslScanPending() {
  return wslPending !== null;
}

/**
 * Sanitize a WSL distribution name decoded from `wsl.exe` output.
 *
 * `wsl.exe` emits UTF-16LE, but some hosts/pipes deliver the bytes such that a
 * `utf8` decode is attempted, leaving a name like "WÖ°ØLÖ..." — UTF-16LE bytes
 * read as UTF-8 (classic mojibake). A real distro name is a short run of
 * printable `[A-Za-z0-9._-]` characters, so anything outside that set, plus any
 * lingering NUL / control / replacement characters, is stripped. When that
 * leaves nothing usable the caller drops the entry rather than showing garbage.
 * @param {string} raw - raw decoded name.
 * @returns {string} a cleaned name, possibly empty.
 */
function cleanDistroName(raw) {
  const text = String(raw ?? '');
  // A UTF-16LE sequence misread as UTF-8 (or vice versa) leaves Latin-1 /
  // Latin-Extended codepoints (e.g. "Ö°ØLÖ") in a name that should be plain
  // ASCII. That is a decode failure, not a real distro — reject it outright
  // instead of salvaging ASCII crumbs like "WLHrg".
  if (/[\u0080-\u024F]/.test(text)) return '';
  return text
    .replace(/\u0000|\uFFFD/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .trim();
}

/**
 * One `wsl.exe -l` pass, asynchronously.
 * @returns {Promise<{at: number, distros: Array<{name: string, running: boolean, bash: boolean|null}>}>} the fresh cache value.
 */
async function scanWslDistros() {
  if (!isWin) return { at: Date.now(), distros: [] };
  const verboseResult = await runFile('wsl.exe', ['-l', '-v'], {
    encoding: 'buffer',
    timeout: 5000,
    maxBuffer: 1024 * 1024,
  });
  const verbose =
    verboseResult.ok && Buffer.isBuffer(verboseResult.stdout)
      ? (verboseResult.stdout.includes(0) ? verboseResult.stdout.toString('utf16le') : verboseResult.stdout.toString('utf8'))
      : '';
  let distros = [];
  if (verbose.length > 0) {
    // Rows are "  NAME  STATE  VERSION", the default one prefixed by "*".
    for (const line of verbose.split(/\r?\n/)) {
      const match = /^\s*\*?\s*(\S+)\s+(Running|Stopped|Installing|Uninstalling)\b/i.exec(line.replace(/\u0000/g, ''));
      if (match === null) continue;
      const name = cleanDistroName(match[1]);
      if (name.length === 0) continue;
      if (/^docker-desktop/i.test(name)) continue; // utility distro, no bash
      distros.push({ name, running: /^running$/i.test(match[2]), bash: null });
    }
  }
  if (distros.length === 0) {
    const quietResult = await runFile('wsl.exe', ['-l', '-q'], {
      encoding: 'buffer',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
    const quiet =
      quietResult.ok && Buffer.isBuffer(quietResult.stdout)
        ? (quietResult.stdout.includes(0) ? quietResult.stdout.toString('utf16le') : quietResult.stdout.toString('utf8'))
        : '';
    distros = quiet
      .split(/\r?\n/)
      .map((line) => cleanDistroName(line.replace(/\u0000/g, '').replace(/^\*/, '').trim()))
      .filter((name) => name.length > 0 && !/^docker-desktop/i.test(name))
      .map((name) => ({ name, running: false, bash: null }));
  }
  debug('wsl-distros', JSON.stringify(distros));
  return { at: Date.now(), distros };
}

/**
 * Start a distro scan unless one is already running.
 * @returns {Promise<Array<object>>} the distributions once the scan is done.
 */
function ensureWslScan() {
  if (!isWin) return Promise.resolve([]);
  if (wslPending !== null) return wslPending;
  wslPending = scanWslDistros()
    .catch(() => ({ at: Date.now(), distros: [] }))
    .then((next) => {
      wslCache = next;
      wslPending = null;
      discovery = { at: 0, shells: [] };
      saveScanCache();
      return next.distros;
    });
  return wslPending;
}

/**
 * Non-blocking view of the distro list: the cached result, refreshed in the
 * background when it is stale.
 * @returns {Array<{name: string, running: boolean, bash: boolean|null}>} cached distributions.
 */
function wslDistros() {
  if (!isWin) return [];
  if (Date.now() - wslCache.at >= SCAN_TTL_MS) void ensureWslScan();
  return wslCache.distros;
}

/**
 * The distro list, waiting for the scan only when the cache is cold — that is
 * one `wsl.exe -l` (~80 ms), cheap enough to answer the first page load with a
 * complete list.
 * @returns {Promise<Array<{name: string, running: boolean, bash: boolean|null}>>} the distributions.
 */
async function wslDistrosAsync() {
  if (!isWin) return [];
  if (Date.now() - wslCache.at < SCAN_TTL_MS) return wslCache.distros;
  return ensureWslScan();
}

/**
 * Does one WSL distribution actually have bash?
 *
 * A distro can exist without it (`docker-desktop` is a utility VM), and that
 * only surfaces at command time as `execvpe(/bin/bash) ... No such file`. One
 * cheap probe moves that answer into the list instead. Results are cached with
 * the distro cache; an unprobed or unknown result stays `null` and the entry is
 * still offered.
 * @param {{name: string, bash: boolean|null}} distro - a cached distro record.
 * @returns {Promise<boolean|null>} whether bash exists there.
 */
async function probeDistroBash(distro) {
  if (distro.bash !== null) return distro.bash;
  // Spawning a stopped distro means booting its VM: measured 4.7 s on this
  // machine for the first `bash -c`. It must never run on the request path.
  const { ok } = await runFile('wsl.exe', ['-d', distro.name, '-e', 'bash', '-c', 'exit 0'], {
    timeout: 8000,
    stdio: 'ignore',
  });
  distro.bash = ok;
  saveScanCache();
  return distro.bash;
}

/**
 * Well-known shell executables on Windows. POSIX hosts have no registry or
 * fixed install roots; their shells come from `posixShells()` (see `pathShells`).
 */
function knownShells() {
  if (!isWin) return [];
  const t0 = Date.now();
  const env = process.env;
  const winRoot = env.SystemRoot ?? 'C:\\Windows';
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const localAppData = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const systemDrive = env.SystemDrive ?? 'C:';
  const entries = [];
  const add = (candidate, meta) => entries.push({ path: candidate, ...meta });

  const tReg = Date.now();
  const locations = uninstallLocations();
  debug('known-shells', 'registry=' + (Date.now() - tReg) + 'ms', 'locations=' + locations.length);
  for (const { family, display, location } of locations) {
    if (family === 'niubash') {
      for (const relative of [
        'winuxcmd\\usr\\bin\\bash.exe',
        'winuxcmd\\bin\\bash.exe',
        'usr\\bin\\bash.exe',
        'bin\\bash.exe',
        'bash.exe',
      ]) {
        add(path.join(location, relative), {
          id: 'niubash',
          label: 'Niubash bash',
          kind: 'bash',
          compatible: true,
          source: 'registry',
        });
      }
      add(path.join(location, 'winuxsh.exe'), {
        id: 'niubash-interactive',
        label: 'Niubash winuxsh.exe',
        kind: 'interactive',
        compatible: false,
        source: 'registry',
      });
      continue;
    }
    // Git for Windows: `bin\bash.exe` is the small launcher, `usr\bin\bash.exe`
    // the real one; both work, the first is what Integrations register.
    const version = /git version\s+([0-9][\w.]*)/i.exec(display)?.[1];
    for (const relative of ['bin\\bash.exe', 'usr\\bin\\bash.exe', 'git-bash.exe']) {
      add(path.join(location, relative), {
        id: 'git-bash',
        label: version === undefined ? 'Git Bash' : `Git Bash ${version}`,
        kind: 'bash',
        compatible: true,
        source: 'registry',
      });
    }
  }

  for (const candidate of [
    path.join(programFiles, 'Git', 'bin', 'bash.exe'),
    path.join(programFiles, 'Git', 'usr', 'bin', 'bash.exe'),
    path.join(programFilesX86, 'Git', 'bin', 'bash.exe'),
    path.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
  ]) {
    add(candidate, { id: 'git-bash', label: 'Git Bash', kind: 'bash', compatible: true, source: 'well-known' });
  }

  // Scoop and other portable layouts never register a `bash.exe` on PATH and
  // often have no uninstall entry, so the known roots are probed directly:
  // `<root>/apps/git/<version>/bin/bash.exe` plus the `current` junction that
  // Scoop keeps. `SCOOP` is honoured when set; the default root is checked
  // anyway, because Scoop is frequently installed without that variable.
  for (const scoopRoot of [env.SCOOP, path.join(os.homedir(), 'scoop'), path.join(`${systemDrive}\\`, 'scoop'), path.join(`${systemDrive}\\`, 'software', 'scoop')]) {
    if (typeof scoopRoot !== 'string' || scoopRoot.length === 0) continue;
    const appsRoot = path.join(scoopRoot, 'apps', 'git');
    let versions = [];
    try {
      versions = fs.readdirSync(appsRoot, { withFileTypes: true })
        .filter((item) => item.isDirectory())
        .map((item) => item.name)
        // `current` is Scoop's junction to the active version: keep the real
        // version directories first so the default entry names a version.
        .sort((a, b) => (a === 'current' ? 1 : b === 'current' ? -1 : b.localeCompare(a, undefined, { numeric: true })));
    } catch {
      versions = [];
    }
    for (const version of versions) {
      for (const relative of ['bin\\bash.exe', 'usr\\bin\\bash.exe']) {
        add(path.join(appsRoot, version, relative), {
          id: 'git-bash',
          label: version === 'current' ? 'Git Bash (scoop)' : `Git Bash ${version} (scoop)`,
          kind: 'bash',
          compatible: true,
          source: 'scoop',
        });
      }
    }
  }

  for (const candidate of [
    path.join(`${systemDrive}\\`, 'msys64', 'usr', 'bin', 'bash.exe'),
    path.join(`${systemDrive}\\`, 'msys32', 'usr', 'bin', 'bash.exe'),
  ]) {
    add(candidate, { id: 'msys2', label: 'MSYS2 bash', kind: 'bash', compatible: true, source: 'well-known' });
  }

  for (const candidate of [
    path.join(`${systemDrive}\\`, 'cygwin64', 'bin', 'bash.exe'),
    path.join(`${systemDrive}\\`, 'cygwin', 'bin', 'bash.exe'),
  ]) {
    add(candidate, { id: 'cygwin', label: 'Cygwin bash', kind: 'bash', compatible: true, source: 'well-known' });
  }

  // One entry per WSL distribution when `wsl -l -q` answers, plus the default
  // launcher. `System32\bash.exe` runs bash inside the default distro, so its
  // Windows paths must be translated (see `wslCommand`); the per-distro entries
  // go through `wsl -d <name> -e bash` and need the same translation.
  const distros = wslDistros();
  if (distros.length === 0) {
    // Launch via `wsl.exe`, NOT `System32\bash.exe`: the legacy bash.exe
    // launcher hardcodes /bin/bash, which does not exist on usrmerge distros
    // (Ubuntu 24.04+ where /bin is a symlink) and fails with execvpe(/bin/bash).
    add(path.join(winRoot, 'System32', 'wsl.exe'), {
      id: 'wsl',
      label: 'WSL bash',
      kind: 'bash',
      compatible: true,
      source: 'well-known',
      note: 'runs inside WSL: Windows paths are translated to /mnt/<drive>/...',
    });
  } else {
    for (const distro of distros) {
      add(path.join(winRoot, 'System32', 'wsl.exe'), {
        id: 'wsl',
        distro: distro.name,
        label:
          distro.bash === false
            ? `WSL · ${distro.name}（无 bash）`
            : distro.running
              ? `WSL · ${distro.name}`
              : `WSL · ${distro.name}（未运行）`,
        kind: 'bash',
        // A distro without bash cannot run anything, so it is listed but not
        // selectable; an unprobed distro stays selectable.
        compatible: distro.bash !== false,
        source: 'wsl',
        note: `runs inside WSL distro \"${distro.name}\": Windows paths are translated to /mnt/<drive>/...`,
      });
    }
  }
  add(path.join(programFiles, 'PowerShell', '7', 'pwsh.exe'), {
    id: 'pwsh',
    label: 'PowerShell 7',
    kind: 'powershell',
    dialect: 'powershell',
    compatible: true,
    source: 'well-known',
  });
  add(path.join(programFiles, 'PowerShell', '7-preview', 'pwsh.exe'), {
    id: 'pwsh-preview',
    label: 'PowerShell 7 Preview',
    kind: 'powershell',
    dialect: 'powershell',
    compatible: true,
    source: 'well-known',
  });
  add(path.join(winRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), {
    id: 'powershell',
    label: 'Windows PowerShell 5.1',
    kind: 'powershell',
    dialect: 'powershell',
    compatible: true,
    source: 'well-known',
  });
  // cmd.exe is selectable but non-native: its syntax is not bash, and the
  // model gets a cmd-specific note in the system prompt (see shell-guidance).
  add(path.join(winRoot, 'System32', 'cmd.exe'), {
    id: 'cmd',
    label: 'cmd.exe（按 cmd 语法）',
    kind: 'cmd',
    family: 'cmd',
    dialect: 'cmd',
    compatible: true,
    native: false,
    source: 'well-known',
    note: CMD_NOTE,
  });
  return entries;
}

/** Executables named on PATH (POSIX hosts delegate to `posixShells`). */
function pathShells() {
  if (!isWin) return posixShells();
  const entries = [];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter((item) => item.length > 0)) {
    const base = path.basename(dir);
    for (const exe of ['bash.exe', 'pwsh.exe', 'nu.exe']) {
      const candidate = path.join(dir, exe);
      // A Microsoft Store app-execution alias is a reparse point that the FS
      // API reports as EACCES, so `existsSync` says no while `spawn` works.
      // For the alias directories, treat a directory entry as present.
      const aliasDir = /[\\/]windowsapps$/i.test(dir);
      if (!fs.existsSync(candidate) && !aliasDir) continue;
      if (aliasDir && !fs.existsSync(candidate)) {
        let listed = false;
        try {
          listed = fs.readdirSync(dir, { withFileTypes: true }).some((item) => item.name.toLowerCase() === exe.toLowerCase());
        } catch {
          listed = false;
        }
        if (!listed) continue;
      }
      if (exe === 'bash.exe') {
        // `%SystemRoot%\System32\bash.exe` and the Store alias
        // `...\WindowsApps\bash.exe` are NOT a bash install — they are the
        // legacy WSL launchers that hardcode `/bin/bash`, which does not exist
        // on usrmerge distros (Ubuntu 24.04+), so they are broken. The real WSL
        // entry is offered separately via `wsl.exe -d <distro>` (see
        // `knownShells`), so listing these here only adds a dead, mislabelled
        // "bash" row. Skip them.
        if (/[\\/](system32|windowsapps)[\\/]bash\.exe$/i.test(candidate)) continue;
        const id = /git/i.test(dir)
          ? 'git-bash'
          : /niubash|winuxsh/i.test(dir)
            ? 'niubash'
            : /msys/i.test(dir)
              ? 'msys2'
              : /cygwin/i.test(dir)
                ? 'cygwin'
                : 'bash';
        entries.push({
          path: candidate,
          id,
          label: `bash · ${base}`,
          kind: 'bash',
          compatible: true,
          source: 'path',
          note: /\\windows\\system32/i.test(dir) ? 'runs inside WSL: Windows paths are translated to /mnt/<drive>/...' : undefined,
        });
      } else if (exe === 'nu.exe') {
        entries.push({
          path: candidate,
          id: 'nushell',
          label: 'Nushell（按 Nushell 语法）',
          kind: 'nu',
          family: 'nu',
          dialect: 'nu',
          compatible: true,
          native: false,
          source: 'path',
          note: NU_NOTE,
        });
      } else {
        // PowerShell is the second shell dialect this plugin can drive (see
        // `powershellCommand`), not a bash shell, so it has its own group.
        const alias = /windowsapps/i.test(dir);
        entries.push({
          path: candidate,
          id: alias ? 'pwsh-store' : 'pwsh',
          label: alias ? 'PowerShell 7 (Microsoft Store alias)' : `PowerShell 7 (PATH) · ${base}`,
          kind: 'powershell',
          dialect: 'powershell',
          compatible: true,
          source: 'path',
        });
      }
    }
  }
  return entries;
}

let discovery = { at: 0, shells: [], customPathDiagnostics: [] };
/** Last non-empty discovery, kept after the cache is dropped for a re-scan. */
let lastDiscoveredShells = [];

/** Live embedded-Niubash options, set by `apply` from the row config. */
let embeddedOptions = { enabled: isWin, autoInstall: true, baseUrl: '', releasesApi: '' };

/** Candidate endpoints for the stored embedded source (config overrides win). */
function embeddedCandidates() {
  return embeddedSourceCandidates(readStore().embeddedSource, {
    baseUrl: embeddedOptions.baseUrl,
    releasesApi: embeddedOptions.releasesApi,
  });
}

/** First candidate, for display and single-endpoint callers. */
function embeddedEndpoints() {
  return embeddedCandidates()[0] ?? embeddedSourceEndpoints('github', {
    baseUrl: embeddedOptions.baseUrl,
    releasesApi: embeddedOptions.releasesApi,
  });
}

/** Per-attempt timeout for release lookups; auto races two bases. */
function embeddedLookupTimeoutMs() {
  const source = normalizeEmbeddedSource(readStore().embeddedSource);
  if (source === 'auto') return 12000;
  const endpoints = embeddedEndpoints();
  return endpoints.source === 'ghproxy' || endpoints.custom ? 20000 : undefined;
}

/**
 * Persist the source that actually delivered a successful download, but only
 * while the setting is still `auto` (the automatic first-download choice) and
 * no custom config endpoints override it. Once written, later installs,
 * update checks and updates reuse the remembered source without probing.
 * @param {string | undefined} source - the working source from the install result.
 */
function embeddedRememberSource(source) {
  if (source !== 'github' && source !== 'ghproxy') return;
  if (embeddedOptions.baseUrl || embeddedOptions.releasesApi) return;
  if (normalizeEmbeddedSource(readStore().embeddedSource) !== 'auto') return;
  try {
    writeStore({ embeddedSource: source, embeddedSourceExplicit: true });
    debug('embedded-source', `remembered fastest download source: ${source}`);
  } catch (error) {
    debug('embedded-source-failed', String(error?.message ?? error));
  }
}

/** Last embedded update-check result, so the panel can show it without a call. */
let embeddedUpdateState = { status: 'unknown', at: 0 };
// Latest progress event from a running embedded install/update, or null.
// The Settings page polls GET /embedded/progress while a long install is
// in flight, because the POST itself only answers once it is finished.
let embeddedProgress = null;
// The latest embedded install/update, kept after it settles so a Settings
// page reopened mid-operation can pick the progress (or the outcome) up again.
// `job` is null until the first operation in this host process.
let embeddedJob = null;

/** Start tracking an embedded install/update; null means one is already running. */
function beginEmbeddedJob(op) {
  if (embeddedJob !== null && embeddedJob.running) return null;
  embeddedJob = {
    op,
    startedAt: Date.now(),
    finishedAt: null,
    running: true,
    cancelling: false,
    controller: new AbortController(),
    progress: null,
    result: null,
  };
  embeddedProgress = null;
  return embeddedJob;
}

/** Abort the running embedded install/update, if there is one. */
function cancelEmbeddedJob() {
  if (embeddedJob === null || embeddedJob.running !== true) return false;
  embeddedJob.cancelling = true;
  try { embeddedJob.controller.abort(); } catch { /* ignore */ }
  return true;
}

/** The job as sent to clients: never expose the AbortController. */
function publicEmbeddedJob(job) {
  if (job === null) return null;
  const { controller: _controller, ...rest } = job;
  return rest;
}

/** Record a progress event on the host and on the running job. */
function noteEmbeddedProgress(event) {
  embeddedProgress = { ...event, at: Date.now() };
  if (embeddedJob !== null && embeddedJob.running) embeddedJob.progress = embeddedProgress;
}

/** Mark a tracked job settled, keeping its result for a client that reopens. */
function finishEmbeddedJob(job, result) {
  job.running = false;
  job.finishedAt = Date.now();
  job.result = result;
}

/**
 * The embedded Niubash as a picker entry, or undefined when disabled / the
 * platform has no build. A missing install still yields an entry (so the picker
 * can offer to fetch it) when autoInstall is on; otherwise it is omitted.
 * @returns {Record<string, unknown> | undefined} a shell entry.
 */
function embeddedShellEntry() {
  if (embeddedOptions.enabled === false) return undefined;
  const desc = embeddedAssetFor();
  if (desc === undefined) return undefined;
  const exe = resolveEmbeddedExe();
  const installed = exe !== undefined;
  if (!installed && embeddedOptions.autoInstall === false) return undefined;
  const ver = activeVersion() ?? EMBEDDED_VERSION;
  return {
    path: installed ? exe : path.join(embeddedRoot(), `<not-installed-${process.platform}-${process.arch}>`),
    id: 'embedded-niu',
    label: installed ? `内置 Niubash ${ver}` : `内置 Niubash（未安装，点「重新扫描」下载）`,
    kind: 'bash',
    dialect: 'niu',
    embedded: true,
    installed,
    version: installed ? ver : '',
    compatible: true,
    source: 'embedded',
    note: installed ? '自带' : '待下载',
  };
}

/**
 * Detect every local shell, de-duplicated by real path.
 * @param {boolean} refresh - ignore the short-lived cache.
 * @returns {Array<Record<string, unknown>>} the detected shells.
 */
async function discoverShells(refresh = false) {
  if (!refresh && Date.now() - discovery.at < 15000) return discovery.shells;
  if (refresh) {
    // Force a fresh `wsl -l`, but keep the registry results on screen while the
    // new hive scan runs — it is the expensive one (~3 s) and it is awaited
    // only by an explicit rescan, never by a page load.
    wslCache = { at: 0, distros: wslCache.distros };
    registryCache = { at: 0, locations: registryCache.locations };
  }
  // A cold distro list costs one `wsl.exe -l` (~80 ms), so waiting for it keeps
  // the first reply complete. The hive scan is *not* awaited outside an
  // explicit rescan: it runs in the background and `pending.scan` tells the
  // page to come back for it.
  await wslDistrosAsync();
  if (refresh) {
    await uninstallLocationsSettled();
  } else if (registryCache.at === 0) {
    void ensureRegistryScan();
  }
  const t0 = Date.now();
  const tKnown = Date.now();
  const known = knownShells();
  const tPath = Date.now();
  const onPath = pathShells();
  debug('discover', 'known=' + (tPath - tKnown) + 'ms', 'path=' + (Date.now() - tPath) + 'ms', 'total=' + (Date.now() - t0) + 'ms');
  const shells = [];
  const seen = new Set();
  for (const entry of [...known, ...onPath]) {
    let real;
    try {
      real = fs.realpathSync.native(entry.path);
      if (!fs.statSync(real).isFile()) continue;
    } catch (error) {
      // Store app aliases answer EACCES instead of resolving; keep the path
      // `spawn` would use rather than dropping a shell the user can run.
      const alias = /[\\/]windowsapps[\\/][^\\/]+\.exe$/i.test(entry.path);
      if (!alias || (error?.code !== 'EACCES' && error?.code !== 'EPERM')) continue;
      real = entry.path;
    }
    // A per-distro WSL entry shares `System32\bash.exe` with every other
    // distro, so the de-duplication key has to include the distro name. The
    // `current` entry and the versioned entry resolve to the same real path.
    const key = entry.distro === undefined ? real.toLowerCase() : `${real.toLowerCase()}#${String(entry.distro).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    shells.push({
      // A BusyBox shell is reached through its applet symlink (`/bin/sh`):
      // running `/bin/busybox -c ...` would treat `-c` as an applet name.
      path: entry.keepPath === true ? entry.path : real,
      id: entry.id,
      ...entry.distro === undefined ? {} : { distro: entry.distro },
      ...entry.dialect === undefined ? {} : { dialect: entry.dialect },
      ...entry.family === undefined ? {} : { family: entry.family },
      ...entry.login === true ? { login: true } : {},
      label: entry.label,
      kind: entry.kind,
      compatible: entry.compatible === true,
      ...entry.native === false ? { native: false } : {},
      source: entry.source ?? '',
      ...entry.note === undefined ? {} : { note: entry.note },
      version: '',
    });
  }
  // The embedded Niubash is a plugin-provided shell (no registry/PATH file when
  // it is the not-yet-downloaded placeholder), so it is spliced in directly
  // rather than discovered. It is a bash dialect, so it sorts into tier 1.
  const embedded = embeddedShellEntry();
  if (embedded !== undefined && !shells.some((shell) => shell.id === 'embedded-niu')) {
    shells.push({ ...embedded, version: '' });
  }
  // Order: native bash on Windows first, then WSL distributions, then the rest;
  // within a tier, raw installs before linked/duplicated ones, then by label.
  // The first compatible entry is what `auto` picks, so this order decides the
  // default — a native bash (Git Bash, Niubash) beats a WSL launcher.
  // Order: compatible first, then embedded Niubash, native POSIX-family (login
  // shell, bash, zsh, ksh, POSIX sh), WSL, PowerShell, and non-native dialects
  // (fish, cmd.exe, Nushell) last. The first compatible entry is what `auto`
  // picks (see `orderShells` in posix-shells.js).
  orderShells(shells);
  // One row per *install*, not per file. A single installation ships two
  // `bash.exe` files: `<root>\usr\bin\bash.exe` (the real one) and
  // `<root>\bin\bash.exe` (a launcher shim, or a plain copy as Niubash does).
  // Listing both is noise — they are the same shell — so the list is keyed by
  // installation root plus distro, and the sort above already puts `usr\bin`
  // first, which makes it the row that survives.
  const installKey = (shell) => {
    // Collapse the two bash files of one installation:
    // `<root>\usr\bin\bash.exe` and `<root>\bin\bash.exe` -> `<root>`.
    // Anything else (PowerShell, cmd, nushell, the WSL launcher) keeps its own
    // file identity, because those neighbours are different programs that
    // happen to live in one directory.
    let dir = path.dirname(shell.path.toLowerCase());
    const isBash = /[\\/]bash\.exe$/.test(shell.path.toLowerCase());
    if (isBash) {
      if (path.basename(dir) === 'bin') {
        const parent = path.dirname(dir);
        dir = path.basename(parent) === 'usr' ? path.dirname(parent) : parent;
      }
    }
    const identity = isBash ? dir : shell.path.toLowerCase();
    return `${identity}#${String(shell.distro ?? '').toLowerCase()}`;
  };
  const unique = [];
  const seenKey = new Set();
  for (const shell of shells) {
    // The embedded Niubash is plugin-provided and must NEVER be merged with a
    // locally-installed Niubash (different binary, different version). It is
    // kept verbatim by the dedupe below and only its own entry survives.
    if (shell.id === 'embedded-niu') { unique.push(shell); continue; }
    // Non-bash rows keep their own identity so e.g. `winuxsh.exe` next to the
    // bash entries of the same install is not swallowed.
    const key = shell.compatible ? installKey(shell) : shell.path.toLowerCase();
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    unique.push(shell);
  }
  shells.length = 0;
  shells.push(...unique);

  // `WindowsApps\bash.exe` (Store alias) and `System32\bash.exe` are both just
  // the legacy WSL launcher, the same thing the named `wsl.exe -d <distro>`
  // entry drives — and both hardcode `/bin/bash`, which breaks on usrmerge
  // distros. When a real WSL entry exists, drop these dead launcher rows so the
  // list shows the working `wsl.exe` entry instead of two broken "bash" rows.
  const isWslBashLauncher = (shell) => /[\\/](?:windowsapps|windows[\\/]system32)[\\/]bash\.exe$/i.test(String(shell.path ?? ''));
  if (shells.some((shell) => shell.source === 'well-known' && shell.id === 'wsl')) {
    const filtered = shells.filter((shell) => !isWslBashLauncher(shell));
    shells.length = 0;
    shells.push(...filtered);
  }
  // Append manually-added shell paths (from the Settings "add path" field) so
  // they show up in the picker as normal, selectable options. A path already
  // detected (same real path) is skipped to avoid a duplicate row. Paths that
  // disappeared or stopped being a shell stay visible as diagnostics instead
  // of vanishing silently: the page can explain why and offer Remove.
  const knownPaths = new Set(shells.map((shell) => String(shell.path).toLowerCase()));
  const customPathDiagnostics = [];
  for (const rawPath of readCustomPaths()) {
    const diagnosis = diagnoseShellPath(rawPath);
    if (!diagnosis.ok) {
      customPathDiagnostics.push({
        path: rawPath,
        code: diagnosis.code,
        message: diagnosis.message,
        checked: diagnosis.checked,
      });
      continue;
    }
    const real = diagnosis.path;
    if (knownPaths.has(String(real).toLowerCase())) continue;
    const classified = classifyManualShell(real, path.resolve(rawPath));
    if (classified.entry === undefined) {
      const checked = [...new Set([rawPath, real])];
      const suffix = `（${formatCheckedPaths(checked)}）`;
      customPathDiagnostics.push({
        path: rawPath,
        code: classified.code ?? 'not-shell',
        message: classified.code === 'not-shell' || classified.code === undefined
          ? `${classified.message ?? `文件存在，但不是可用的 Shell：${real}`}${suffix}`
          : classified.message,
        checked,
      });
      continue;
    }
    const entry = classified.entry;
    entry.manual = true;
    shells.push(entry);
    knownPaths.add(String(real).toLowerCase());
  }
  // Per-shell advanced settings: a display label, hiding an entry from the
  // picker, and the invocation extras (arguments, environment, PATH prefixes)
  // the executor and the background manager both apply.
  const configs = readShellConfigs();
  for (const shell of shells) {
    const advanced = normalizeShellConfig(configs[shellConfigKey(shell)]);
    if (advanced.label.length > 0) shell.label = advanced.label;
    if (advanced.hidden === true) shell.hidden = true;
    shell.advanced = advanced;
  }
  // A saved selection that still points at an older bundled-Niubash directory
  // follows the upgrade: rewrite it to the active install before resolving.
  migrateEmbeddedSelection(shells.find((shell) => shell.id === 'embedded-niu'));
  discovery = { at: Date.now(), shells, customPathDiagnostics };
  lastDiscoveredShells = shells;
  return shells;
}

/** Per-shell version probe results, keyed by `path#distro`. */
const versions = new Map();

/** The probe key for one shell. */
function versionKey(shell) {
  return `${shell.path}#${shell.distro ?? ''}`;
}

// ---------------------------------------------------------------------------
// Persisted probe cache
//
// The registry scan, the WSL distro list and the per-shell versions all cost
// process spawns. Keeping them on disk means a restarted host answers the
// first Settings visit from the previous run instead of re-paying ~5 s of
// spawns (a cold WSL VM alone is 4.7 s).
// ---------------------------------------------------------------------------

let scanCacheLoaded = false;
let scanCacheTimer = null;

/** Read the persisted probe cache once (best effort; a miss is not an error). */
function loadScanCache() {
  if (scanCacheLoaded) return;
  scanCacheLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(scanCacheFile(), 'utf8'));
    if (Number.isFinite(parsed?.registry?.at) && Array.isArray(parsed.registry.locations)) {
      registryCache = {
        at: parsed.registry.at,
        locations: parsed.registry.locations.filter((entry) => entry !== null
          && typeof entry?.family === 'string'
          && typeof entry?.location === 'string'),
      };
    }
    if (Number.isFinite(parsed?.wsl?.at) && Array.isArray(parsed.wsl.distros)) {
      wslCache = {
        at: parsed.wsl.at,
        distros: parsed.wsl.distros
          .filter((distro) => typeof distro?.name === 'string' && distro.name.length > 0)
          .map((distro) => ({
            name: distro.name,
            running: distro.running === true,
            bash: distro.bash === true ? true : distro.bash === false ? false : null,
          })),
      };
    }
    if (parsed?.versions !== null && typeof parsed?.versions === 'object') {
      for (const [key, value] of Object.entries(parsed.versions)) {
        if (typeof key === 'string' && Number.isFinite(value?.at) && typeof value?.version === 'string') {
          versions.set(key, { at: value.at, version: value.version });
        }
      }
    }
  } catch {
    // A missing or corrupt cache simply means "probe again".
  }
}

/** Schedule one write of the probe cache (coalesced; never throws). */
function saveScanCache() {
  if (scanCacheTimer !== null) return;
  scanCacheTimer = setTimeout(() => {
    scanCacheTimer = null;
    try {
      const file = scanCacheFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const payload = {
        at: Date.now(),
        registry: { at: registryCache.at, locations: registryCache.locations },
        wsl: { at: wslCache.at, distros: wslCache.distros },
        versions: Object.fromEntries(versions),
      };
      fs.writeFileSync(file, `${JSON.stringify(payload)}\n`, 'utf8');
    } catch {
      // The cache is an optimisation; failing to write it must not surface.
    }
  }, 1000);
  scanCacheTimer.unref?.();
}

// The previous run's answers, so the very first Settings visit after a restart
// is already complete.
loadScanCache();

/**
 * Best-effort version probe for one shell; cached for ten minutes.
 * @param {Record<string, unknown>} shell - a detected shell.
 * @returns {Promise<string>} the version, or an empty string when it cannot be read.
 */
async function probeVersion(shell) {
  const cacheKey = versionKey(shell);
  const cached = versions.get(cacheKey);
  if (cached !== undefined && Date.now() - cached.at < SCAN_TTL_MS) return cached.version;
  let version = '';
  // Never block the event loop here: a spawned shell can take seconds
  // (PowerShell measured 0.6 s, a cold WSL distro 4.7 s).
  try {
    if (isWslLauncher(shell)) {
      // Probe the bash version INSIDE the distro. Never run `wsl.exe --version`:
      // on a localized Windows that prints UTF-16LE ("WSL 内核版本: ...") which,
      // decoded as utf8, turns into mojibake like "W\u0000S\u0000L\u0000…".
      // `wsl -d <distro> bash -c 'printf %s "$BASH_VERSION"'` returns a clean
      // ASCII version string that matches the other bash rows. Try the plain
      // form first, then `-e bash` (some configurations need the exec flag).
      const target = shell.distro ? ['-d', shell.distro] : [];
      const probeArgv = [
        [...target, 'bash', '-c', 'printf %s "$BASH_VERSION"'],
        [...target, '-e', 'bash', '-c', 'printf %s "$BASH_VERSION"'],
        [...target, '--', 'bash', '-c', 'printf %s "$BASH_VERSION"'],
      ];
      for (const argv of probeArgv) {
        const { ok, stdout } = await runFile('wsl.exe', argv, {
          encoding: 'buffer',
          timeout: 6000,
          maxBuffer: 64 * 1024,
        });
        if (!ok || !Buffer.isBuffer(stdout)) continue;
        const text = stdout.includes(0) ? stdout.toString('utf16le') : stdout.toString('utf8');
        const matched = /([0-9]+\.[0-9]+(?:\.[0-9]+)?)/.exec(text)?.[1];
        if (matched) { version = matched; break; }
      }
    } else if (isPowerShell(shell)) {
      const { ok, stdout } = await runFile(
        shell.path,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
        { encoding: 'utf8', timeout: 4000, maxBuffer: 64 * 1024 },
      );
      if (ok && typeof stdout === 'string') version = stdout.trim().split(/\r?\n/).pop() ?? '';
    } else if (isNiu(shell)) {
      // The embedded entry carries its version in the label already.
      version = '';
    } else if (isCmd(shell)) {
      // cmd.exe has no `--version`; leave the version empty.
      version = '';
    } else {
      // bash / zsh / ksh / nushell answer `--version`; dash and plain sh
      // do not, and an empty version simply stays hidden next to the label.
      const { ok, stdout } = await runFile(shell.path, ['--version'], {
        encoding: 'utf8',
        timeout: 1200,
        maxBuffer: 64 * 1024,
      });
      if (ok && typeof stdout === 'string') {
        version = /version\s+([0-9][^\s(]*)/i.exec(stdout)?.[1]
          ?? /(\d+\.\d+(?:\.\d+)?)/.exec(stdout)?.[1]
          ?? (stdout.split(/\r?\n/)[0] ?? '').trim();
      }
    }
  } catch {
    version = '';
  }
  versions.set(cacheKey, { at: Date.now(), version });
  saveScanCache();
  return version;
}

/** Shells waiting for a version probe, and whether the pump is running. */
const versionQueue = [];
let versionPumpRunning = false;

/**
 * Probe queued shells one at a time, off the request path.
 * @returns {Promise<void>} resolves when the queue drains.
 */
async function pumpVersions() {
  if (versionPumpRunning) return;
  versionPumpRunning = true;
  try {
    while (versionQueue.length > 0) {
      const shell = versionQueue.shift();
      try {
        await probeVersion(shell);
      } catch {
        // A probe failing is normal (a shell may refuse to run); it is cached
        // as an empty version by `probeVersion` itself.
      }
    }
  } finally {
    versionPumpRunning = false;
  }
}

/** Are any of these shells still waiting for a version? */
function versionsPending(shells) {
  return shells.some((shell) => shell.compatible && !versions.has(versionKey(shell)));
}

/**
 * Fill in versions for compatible shells without blocking the request.
 *
 * Each probe spawns the shell (tens of milliseconds, up to 4.7 s for a stopped
 * WSL distro), so it is queued and awaited between requests instead of being
 * run inside the response. The reply carries whatever is cached, and `pending`
 * in the payload tells the page to come back for the rest.
 * @param {Array<Record<string, unknown>>} shells - detected shells.
 * @returns {Array<Record<string, unknown>>} shells annotated with cached versions.
 */
function withVersions(shells) {
  for (const shell of shells) {
    if (!shell.compatible) continue;
    const key = versionKey(shell);
    if (versions.has(key)) continue;
    if (versionQueue.some((queued) => versionKey(queued) === key)) continue;
    versionQueue.push(shell);
  }
  if (versionQueue.length > 0) void pumpVersions();
  return shells.map((shell) => {
    const cached = versions.get(versionKey(shell));
    return { ...shell, version: cached?.version ?? '' };
  });
}

/** Does this path name one of the detected shells? */
/**
 * Is this path one of the plugin's bundled Niubash executables (any installed
 * version under the embedded root), rather than an unrelated file?
 * @param {string} realPath - resolved absolute path.
 * @returns {boolean} true for the bundled `niu.exe` / `niu` inside embeddedRoot().
 */
function isEmbeddedShellPath(realPath) {
  const rel = path.relative(embeddedRoot(), realPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
    && /(^|[\\/])niu(\.exe)?$/i.test(realPath);
}

function findByPath(shells, candidate, distro) {
  if (typeof candidate !== 'string' || candidate.length === 0) return undefined;
  const sameDistro = (shell) => String(shell.distro ?? '') === String(distro ?? '');
  // An exact literal match also covers Store app-execution aliases whose
  // realpath/stat can answer EACCES; spawning uses this path anyway.
  const literal = shells.find((shell) => shell.path.toLowerCase() === candidate.toLowerCase() && sameDistro(shell));
  if (literal !== undefined) return literal;
  // Resolve the candidate the same way manual-add validation does: this
  // follows symlinks and accepts a Windows path copied without `.exe`.
  const diagnosis = diagnoseShellPath(candidate);
  if (!diagnosis.ok) return undefined;
  const real = diagnosis.path;
  const hit = shells.find((shell) => shell.path.toLowerCase() === real.toLowerCase() && sameDistro(shell));
  if (hit !== undefined) return hit;
  // Do not misclassify the shared wsl.exe binary as a plain bash when a saved
  // WSL distribution disappeared; the resolution diagnostic explains that.
  const sameBinary = shells.find((shell) => shell.path.toLowerCase() === real.toLowerCase());
  if (sameBinary !== undefined && sameBinary.distro !== undefined && !sameDistro(sameBinary)) return undefined;
  // A saved selection pointing at an older bundled-Niubash directory keeps
  // following the bundled shell after an upgrade: return the current embedded
  // entry when it is installed. Without one, label the existing binary as the
  // bundled shell instead of reducing it to its file name (`niu.exe`).
  if (isEmbeddedShellPath(real)) {
    const embedded = shells.find((shell) => shell.id === 'embedded-niu' && shell.installed !== false);
    if (embedded !== undefined) return embedded;
  }
  // Manual path not among discovered shells: validate it is a real file and
  // classify its dialect (bash-family vs PowerShell) so a non-shell or a
  // non-bash binary is not silently accepted.
  const classified = classifyManualShell(real);
  if (classified.entry !== undefined && isEmbeddedShellPath(real)) {
    const version = String(classified.entry.version ?? '').trim();
    return {
      ...classified.entry,
      id: 'embedded-niu',
      source: 'embedded',
      label: version.length > 0 ? `内置 Niubash ${version}` : '内置 Niubash',
    };
  }
  return classified.entry;
}

/** Memo for `classifyManualShell`, keyed by path plus file stamp. */
const manualClassCache = new Map();

/**
 * Classify a manually-entered shell path.
 *
 * A manual path bypasses auto-detection, so it must be validated: the file must
 * exist, and it must be a runnable shell. The dialect is inferred from the
 * executable name and a cheap `--version` probe, so a `cmd.exe`, a Nushell or a
 * random binary is rejected with a reason instead of being treated as bash.
 *
 * Returns `{ entry }` with a synthetic shell entry (source `custom`), or
 * `{ code, message }` explaining why the path cannot be used.
 *
 * The probe spawns the candidate (60 ms for niubash, 600 ms for PowerShell), and
 * this runs on the discovery path, i.e. on every Settings page load. Its result
 * is therefore memoised against the file's mtime and size: replacing the binary
 * re-probes, a page refresh does not.
 * @param {string} realPath - an existing absolute path (realpath-resolved).
 * @param {string} [originalPath] - the path the user typed, needed for BusyBox applet symlinks.
 * @returns {{ entry: Record<string, unknown> } | { code: string, message: string }} the classification.
 */
function classifyManualShell(realPath, originalPath = '') {
  const base = path.basename(realPath).toLowerCase();
  const name = base.replace(/\.exe$/, '');
  const isPs = /^(pwsh|powershell)$/.test(name);
  const looksBash = /(bash|sh|niu)(\.exe)?$/.test(base);
  const notShell = { code: 'not-shell', message: `文件存在，但不是可用的 Shell（不是 bash、zsh、ksh、POSIX sh、fish、cmd.exe、Nushell，也不是 PowerShell）：${realPath}` };
  // Hard-reject known non-shells even if a probe happens to "succeed".
  if (/^(notepad|bash\.exe\.bak)$/.test(name)) return { ...notShell };
  let stamp = 'missing';
  try {
    const stat = fs.statSync(realPath);
    // `fs.statSync` follows symlinks: a directory or special file is not a
    // runnable shell, even when its name looks like `bash`.
    if (!stat.isFile()) return { ...notShell };
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch (error) {
    // Store app-execution aliases may refuse a stat; only a real miss rules the
    // path out up front. Other errors keep the probe fallback.
    if (error?.code !== 'EACCES' && error?.code !== 'EPERM') return { ...notShell };
  }
  // BusyBox dispatches on argv[0], so the invoked name belongs in the key: a
  // rejected `/bin/busybox` must not make a later `/tmp/ash -> busybox` (or
  // another applet symlink to the same binary) look invalid.
  const callerName = path.basename(String(originalPath ?? '')).toLowerCase();
  const cacheKey = `${realPath.toLowerCase()}#${callerName}#${stamp}`;
  if (manualClassCache.has(cacheKey)) {
    const cached = manualClassCache.get(cacheKey);
    return cached.entry === undefined ? { ...cached } : { entry: { ...cached.entry } };
  }
  /** Remember one outcome (including "not a shell") and return a fresh copy. */
  const remember = (outcome) => {
    if (manualClassCache.size > 32) manualClassCache.clear();
    const stored = outcome.entry === undefined ? { ...outcome } : { entry: { ...outcome.entry } };
    manualClassCache.set(cacheKey, stored);
    return outcome.entry === undefined ? { ...stored } : { entry: { ...stored.entry } };
  };
  // BusyBox dispatches on argv[0]: only a sh/ash symlink can run `-c`.
  if (name === 'busybox') {
    if (callerName !== 'sh' && callerName !== 'ash') {
      return remember({
        code: 'busybox-applet',
        message: `BusyBox 需要以 sh 或 ash 的名字调用（例如 /bin/sh、/bin/ash）；直接用 ${realPath} 不能执行 -c 命令`,
      });
    }
    const descriptor = busyboxDescriptor();
    const execPath = path.isAbsolute(String(originalPath)) ? path.normalize(String(originalPath)) : realPath;
    return remember({
      entry: {
        path: execPath,
        id: 'custom',
        label: path.basename(execPath),
        kind: descriptor.kind,
        family: descriptor.family,
        compatible: true,
        source: 'custom',
        note: descriptor.note,
        version: '',
      },
    });
  }
  // cmd.exe is selectable on Windows (non-native: cmd syntax, not bash).
  // On other hosts a file named `cmd` is not a usable shell.
  if (name === 'cmd') {
    if (!isWin) return { ...notShell };
    return remember({
      entry: {
        path: realPath,
        id: 'cmd',
        label: base,
        kind: 'cmd',
        family: 'cmd',
        dialect: 'cmd',
        compatible: true,
        native: false,
        source: 'custom',
        note: CMD_NOTE,
        version: '',
      },
    });
  }
  const posix = classifyPosixBinary(name);
  // Probe a version to confirm it really runs (guards against a bogus binary).
  let version = '';
  let probedVersion = false;
  try {
    if (isPs) {
      const out = execFileSync(realPath, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
        encoding: 'utf8', windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024,
      });
      version = (out.trim().split(/\r?\n/).pop() ?? '').trim();
      probedVersion = /\d+\.\d+/.test(version);
    } else {
      const out = execFileSync(realPath, ['--version'], {
        encoding: 'utf8', windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024,
      });
      const m = /version\s+([0-9][^\s(]*)/i.exec(out)?.[1] ?? /(\d+\.\d+(?:\.\d+)?)/.exec(out)?.[1];
      if (m !== undefined) { version = m; probedVersion = true; }
      else version = (out.split(/\r?\n/)[0] ?? '').trim();
    }
  } catch {
    // dash/ash/sh do not implement `--version`; a recognised name is still a shell.
    if (!isPs && !looksBash && posix === undefined) return remember({ ...notShell });
  }
  if (isPs) {
    return remember({
      entry: { path: realPath, id: 'custom-pwsh', label: base, kind: 'powershell', dialect: 'powershell', compatible: true, source: 'custom', version },
    });
  }
  if (posix !== undefined) {
    return remember({
      entry: {
        path: realPath,
        id: 'custom',
        label: base,
        kind: posix.kind,
        family: posix.family,
        compatible: true,
        ...posix.native === false ? { native: false } : {},
        source: 'custom',
        ...posix.note === undefined ? {} : { note: posix.note },
        version,
      },
    });
  }
  // bash-family: accept a bash-ish NAME, or a binary whose --version had a
  // real version number. A random binary that neither looks like bash nor
  // reports a version is refused.
  if (!looksBash && !probedVersion) return remember({ ...notShell });
  return remember({
    entry: { path: realPath, id: 'custom', label: base, kind: 'bash', compatible: true, source: 'custom', version },
  });
}

/**
 * Explain why a saved/configured shell path did not resolve to a shell.
 *
 * The diagnosis names the concrete problem (missing, directory, unexpanded
 * variable, not a shell) and lists every candidate location checked, so the
 * Settings page never has to silently fall back with only a path string.
 * @param {string} candidate - the saved path text.
 * @param {Array<Record<string, unknown>>} shells - currently detected shells.
 * @param {string} [distro] - the saved WSL distro, when one was recorded.
 * @returns {{ path: string, code: string, message: string, checked: string[] }} the diagnostic.
 */
function shellPathDiagnostic(candidate, shells, distro) {
  const diagnosis = diagnoseShellPath(candidate);
  if (!diagnosis.ok) {
    return { path: candidate, code: diagnosis.code, message: diagnosis.message, checked: diagnosis.checked };
  }
  const checked = [...new Set([candidate, diagnosis.path])];
  const oldLower = diagnosis.path.toLowerCase();
  const samePath = shells.filter((shell) => String(shell.path ?? '').toLowerCase() === oldLower);
  if (samePath.length > 0 && (distro !== undefined || samePath.some((shell) => shell.distro !== undefined))) {
    const available = samePath.map((shell) => shell.distro).filter((name) => typeof name === 'string' && name.length > 0);
    return {
      path: candidate,
      code: 'distro-missing',
      message: `该 WSL 发行版当前不可用${typeof distro === 'string' && distro.length > 0 ? `：${distro}` : ''}`
        + `（同一 wsl.exe 当前可用发行版：${available.length > 0 ? available.join('、') : '无'}）（${formatCheckedPaths(checked)}）`,
      checked,
    };
  }
  return {
    path: candidate,
    code: 'not-shell',
    message: `文件存在，但不是可用的 Shell（不是 bash、zsh、ksh、POSIX sh、fish、cmd.exe、Nushell，也不是 PowerShell）：${candidate}（${formatCheckedPaths(checked)}）`,
    checked,
  };
}

/** Build the fallback decision with the path diagnosis attached. */
function fallbackDecision(shells, prefix, candidate, distro) {
  const diagnostic = shellPathDiagnostic(candidate, shells, distro);
  return {
    shell: firstUsable(shells),
    source: 'fallback',
    warning: `${prefix}：${diagnostic.message}`,
    diagnostic,
  };
}

/**
 * Decide which shell the next command runs in: the Settings choice, then the
 * row's `shellPath`, then `shell`, then the first bash-compatible shell.
 * @param {Record<string, { get: () => unknown }>} config - the executor config.
 * @param {Array<Record<string, unknown>>} shells - detected shells.
 * @returns {{ shell: Record<string, unknown> | undefined, source: string, warning?: string, diagnostic?: object }} the decision.
 */
/**
 * The first shell that is both compatible and actually usable right now: a
 * not-yet-installed embedded Niubash is compatible in principle but cannot run,
 * so it must never be an automatic default — only an explicit selection.
 * @param {Array<Record<string, unknown>>} shells - detected shells.
 * @returns {Record<string, unknown> | undefined} the first usable shell.
 */
function firstUsable(shells) {
  return shells.find((shell) => shell.compatible && !(shell.id === 'embedded-niu' && shell.installed === false));
}

/** Resolve the global selection (the per-conversation override is handled by resolveShell). */
function resolveGlobalShell(config, shells) {
  const selected = readSelection();
  const configuredPath = String(valueOf(config.shellPath, '') ?? '');
  const configuredId = String(valueOf(config.shell, DEFAULT_SHELL) ?? DEFAULT_SHELL);
  if (selected !== null) {
    const hit = findByPath(shells, selected.path, selected.distro);
    if (hit !== undefined) return { shell: hit, source: 'selection' };
    return fallbackDecision(shells, '保存的 shell 不可用', selected.path, selected.distro);
  }
  if (configuredPath.length > 0) {
    const hit = findByPath(shells, configuredPath);
    if (hit !== undefined) return { shell: hit, source: 'config' };
    return fallbackDecision(shells, '配置的 shellPath 不可用', configuredPath);
  }
  if (configuredId.length > 0 && configuredId !== DEFAULT_SHELL) {
    const hit = shells.find((shell) => shell.id === configuredId && shell.compatible);
    if (hit !== undefined) return { shell: hit, source: 'config' };
    return {
      shell: firstUsable(shells),
      source: 'fallback',
      warning: `配置的 shell "${configuredId}" 当前不可用，已改用可用项。`,
      diagnostic: {
        path: '',
        code: 'configured-shell-missing',
        message: `未找到 id 为 "${configuredId}" 的可用 shell`,
        checked: [],
      },
    };
  }
  return { shell: firstUsable(shells), source: 'auto' };
}

/**
 * Decide which shell a command runs in: the conversation's own override when
 * present, otherwise the global selection. A stale override falls back to the
 * global decision with a diagnostic that names the missing conversation pick.
 * @param {Record<string, { get: () => unknown }>} config - the executor config.
 * @param {Array<Record<string, unknown>>} shells - detected shells.
 * @param {string} [sessionId] - the conversation (agent) id, when known.
 * @returns {{ shell: Record<string, unknown> | undefined, source: string, warning?: string, diagnostic?: object }} the decision.
 */
function resolveShell(config, shells, sessionId = '') {
  const wanted = readSessionSelection(sessionId);
  if (wanted !== null) {
    const hit = findByPath(shells, wanted.path, wanted.distro);
    if (hit !== undefined) return { shell: hit, source: 'session' };
    const fallback = fallbackDecision(shells, '本会话选择的 shell 不可用', wanted.path, wanted.distro);
    return { ...fallback, source: 'session-fallback' };
  }
  return resolveGlobalShell(config, shells);
}

/**
 * The advanced settings stored for one shell (the picker's per-entry panel).
 * @param {Record<string, unknown>} shell - the shell entry.
 * @returns {{label: string, hidden: boolean, args: string[], env: Record<string, string>, pathPrepend: string[]}} its normalized config.
 */
function shellAdvanced(shell) {
  return normalizeShellConfig(readShellConfigs()[shellConfigKey(shell)]);
}

/** Every stored per-shell config, keyed by `path#distro`. */
const readShellConfigs = () => readStore().shellConfigs ?? {};

/**
 * Store (or clear) one shell's advanced settings.
 * @param {Record<string, unknown>} shell - the shell entry.
 * @param {unknown} config - the posted config; an empty one removes the entry.
 * @returns {object} the stored value.
 */
function writeShellAdvanced(shell, config) {
  const key = shellConfigKey(shell);
  const next = normalizeShellConfig(config);
  const configs = { ...readShellConfigs() };
  if (isEmptyShellConfig(next)) delete configs[key];
  else configs[key] = next;
  writeStore({ shellConfigs: configs });
  return next;
}

/**
 * Resolve the selected shell to a detached-safe invocation for one command.
 *
 * The background manager cannot borrow the executor's live state, so the
 * invocation is rebuilt from the same pure builders the executor uses
 * (`./argv.js`), plus this shell's advanced settings: extra arguments, extra
 * environment variables and PATH prefixes.
 * @param {Record<string, unknown>} config - the row config.
 * @param {string} command - the command source.
 * @param {string} workdir - the resolved working directory.
 * @param {Record<string, string>} [dshEnv] - trusted DSH_* snapshot for this execution.
 * @param {string} [sessionId] - the conversation (agent) id whose override should win, when known.
 * @returns {Promise<{argv: string[], cwd: string, shellLabel: string}>} the detached invocation.
 */
async function resolveShellArgv(config, command, workdir, dshEnv = {}, sessionId = '') {
  const decision = resolveShell(config, await discoverShells(), sessionId);
  const shell = decision.shell;
  if (shell === undefined) {
    throw new Error('没有可用的 shell；请在 设置 → Shell 选择器 中选择，或安装 Niubash / Git Bash / MSYS2，或手动添加 shell 路径');
  }
  if (shell.compatible === false) {
    throw new Error(`${shell.label} 不能执行 bash 命令（语法不兼容）：${String(shell.note ?? '') || '请改选其它 shell'}`);
  }
  if (isNiu(shell) && shell.installed === false) {
    throw new Error('内置 Niubash 尚未安装；请在 设置 → Shell 选择器 点「安装内置 bash」或「重新扫描」下载');
  }
  // Resolve and verify the working directory before approving or spawning:
  // a relative path is anchored at the host cwd, and an invalid directory
  // must fail immediately with its own message.
  const cwdCheck = diagnoseWorkdir(workdir ?? process.cwd(), {
    shellLabel: String(shell.label ?? ''),
    isWsl: isWslLauncher(shell),
  });
  if (!cwdCheck.ok) throw new Error(cwdCheck.message);
  const cwd = cwdCheck.cwd;
  const advanced = shellAdvanced(shell);
  const invocation = shellArgv(shell, command, {
    workdir: cwd,
    loadProfile: Boolean(valueOf(config?.loadProfile, false)),
    detached: true,
    config: advanced,
    niuExe: resolveEmbeddedExe(),
  });
  // Niubash's base64 handoff, Windows PowerShell 5.1, and a detached
  // PowerShell 7 command all share Windows' ~32K command-line cap. Fail with a
  // "write a script file" instruction before any approval or spawn.
  const lengthProblem = niubashArgvLengthError(shell, invocation.argv, command, {
    budget: NIUBASH_COMMAND_LINE_BUDGET,
  }) ?? powershellArgvLengthError(shell, invocation.argv, command, {
    budget: POWERSHELL_COMMAND_LINE_BUDGET,
  });
  if (lengthProblem !== undefined) throw new Error(lengthProblem);
  return {
    argv: invocation.argv,
    cwd,
    shellLabel: shell.label,
    selfRedirect: invocation.selfRedirect,
    dialect: invocation.dialect,
    ...invocation.wslDistro === undefined ? {} : { wslDistro: invocation.wslDistro },
    ...invocation.wslLauncher === undefined ? {} : { wslLauncher: invocation.wslLauncher },
    // Match the foreground executor's env layers: shellRunEnv adds this shell's
    // bash coreutils directories, advanced variables and PATH prefix; the
    // trusted DSH_* snapshot collected for this call wins last. PATH prefixes
    // therefore ride in `env` (joined with the ambient PATH inside shellRunEnv)
    // and must not also be passed as `extraPath`, or the background manager
    // would prepend them a second time.
    env: backgroundShellEnv(shell, advanced, dshEnv),
  };
}

/**
 * The bash executor: the shipped sandbox-aware executor with one change — every
 * invocation names the resolved shell explicitly instead of `bash` on PATH.
 *
 * The base class comes from the shipped package, which is loaded lazily, so
 * this class is built on first use rather than declared with `extends`.
 */
let ShellSwitchExecutor = null;

/**
 * Live output of running foreground bash calls, keyed by the chat row's tool
 * call id. The card polls `/live?callId=…` while the command runs; entries are
 * removed as soon as the execution settles or is promoted.
 */
const foregroundLive = new ForegroundLive();

/** Sentinel the preparation race resolves with when the deadline passes first. */
const EXPIRED_BEFORE_START = Symbol('dsh-shell-switch:expired-before-start');

/**
 * Read one output ring without consuming it.
 * @param {{readFrom: (offset: number) => object}} [reader] - a `readFrom`-style stream reader.
 * @returns {{text: string, nextOffset: number, lossy?: boolean, spillPath?: string} | undefined} everything it holds.
 */
function readRing(reader) {
  if (reader === undefined || typeof reader.readFrom !== 'function') return undefined;
  try {
    return reader.readFrom(0);
  } catch {
    return undefined;
  }
}

/**
 * The result shape for a command that timed out before its process existed.
 *
 * With promotion on there is no shipped deadline to kill a hung confinement, so
 * this reproduces the deadline's own "nothing ran" outcome: an empty, timed-out
 * result. Callers get the same thing they got before promotion existed.
 * @param {number} timeoutMs - the expired budget.
 * @returns {object} a settled execution handle.
 */
function expiredHandle(timeoutMs) {
  const empty = { readFrom: () => ({ text: '', lossy: false, nextOffset: 0 }) };
  return {
    status: 'killed',
    exitCode: null,
    signal: null,
    observed: { stdout: empty, stderr: empty },
    done: Promise.resolve({ exitCode: null, signal: null }),
    readOutput: () => ({ delta: '', lossy: false }),
    kill: () => false,
    result: () => Promise.resolve({
      exitCode: null,
      signal: null,
      timedOut: true,
      aborted: false,
      timeoutMs,
      stdout: { text: '', truncated: false },
      stderr: { text: '', truncated: false },
      sandbox: { mode: 'danger-full-access', denied: false },
    }),
  };
}

/**
 * The result the model sees for a promoted command: what it produced so far,
 * then the official marker line `[still running after <n>ms; moved to
 * background job <id>]` as the very last line. DSH's client
 * (`PROMOTED_MARKER` in dsh-client-ui-tool) and this plugin's card both key
 * on that final line to decide the result has no exit status; anything after
 * it (an extra hint line, a late shell marker, a truncation notice appended by
 * the stock renderer) would hide the promotion and make the card claim a
 * finished `exit 0`. That is why stderr and the truncation notice are folded
 * in before the marker here, `stdout.truncated` stays false, and the shell /
 * consent markers are inserted before the marker by `appendStdoutMarkers`.
 * @param {string} jobId - the adopted background job.
 * @param {number} timeoutMs - the expired deadline.
 * @param {object} [out] - the stdout ring contents so far.
 * @param {object} [err] - the stderr ring contents so far.
 * @returns {object} a shell result carrying the notice.
 */
function promotedResult(jobId, timeoutMs, out, err) {
  const marker = `[still running after ${timeoutMs}ms; moved to background job ${jobId}]`;
  const outText = String(out?.text ?? '');
  const errText = String(err?.text ?? '');
  const lines = [];
  if (outText.length > 0) lines.push(outText.endsWith('\n') ? outText.slice(0, -1) : outText);
  if (errText.length > 0) lines.push(`[stderr]\n${errText.endsWith('\n') ? errText.slice(0, -1) : errText}`);
  if (out?.lossy === true) lines.push(`[output truncated; full output: ${out?.spillPath ?? '(unavailable)'}]`);
  if (err?.lossy === true) lines.push(`[output truncated; full output: ${err?.spillPath ?? '(unavailable)'}]`);
  lines.push(marker);
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs,
    stdout: { text: lines.join('\n'), truncated: false },
    stderr: { text: '', truncated: false },
    sandbox: { mode: 'danger-full-access', denied: false },
  };
}

/**
 * Append result facts (shell identity, session consent) after the output, but
 * keep a trailing promoted-job marker the very last line: DSH's client only
 * recognises `[still running after …ms; moved to background job <id>]` at the
 * end of the text. When the output is such a promoted result the facts go
 * right before that line; otherwise they are appended as usual.
 * @param {string} text - stdout text so far.
 * @param {string} marker - newline-separated fact lines to add.
 * @returns {string} the text with the facts placed correctly.
 */
function appendStdoutMarkers(text, marker) {
  const promoted = /(?:^|\n)(\[still running after [^;\n]+ms; moved to background job [^\]\n]+\])$/.exec(text);
  if (promoted === null) {
    return text.length === 0 ? marker : `${text}${text.endsWith('\n') ? '' : '\n'}${marker}`;
  }
  const before = text.slice(0, promoted.index);
  const body = before.endsWith('\n') ? before.slice(0, -1) : before;
  return body.length === 0 ? `${marker}\n${promoted[1]}` : `${body}\n${marker}\n${promoted[1]}`;
}

/**
 * Attach the actual execution identity to one result. The stock renderer keeps
 * stdout ahead of its final exit marker, so the pill still parses; the Client
 * card strips these two lines and renders them as a badge instead. Recording
 * the captured shell here (rather than reading Settings later) keeps history
 * correct when the selection changes while a command is running.
 */
function markExecutionShell(result, shell) {
  const label = String(shell?.label ?? shell?.path ?? 'shell').replace(/[\]\r\n]/g, ' ');
  const shellPath = String(shell?.path ?? '').replace(/[\]\r\n]/g, ' ');
  const marker = `[shell: ${label}]\n[shell-path: ${shellPath}]`;
  return {
    ...result,
    stdout: {
      ...result.stdout,
      text: appendStdoutMarkers(String(result.stdout?.text ?? ''), marker),
    },
  };
}

/**
 * Record that this command ran outside the Windows sandbox because the user
 * approved the shell for this session. The marker keeps the fact visible in
 * the model-facing output; the Client card strips it into a badge.
 */
function markSessionConsent(result, kind) {
  const marker = sessionConsentMarker(kind);
  return {
    ...result,
    stdout: {
      ...result.stdout,
      text: appendStdoutMarkers(String(result.stdout?.text ?? ''), marker),
    },
  };
}

/** Build the executor class once the shipped package is available. */
async function shellSwitchExecutor() {
  if (ShellSwitchExecutor !== null) return ShellSwitchExecutor;
  const {
    SandboxBashExecutor,
    SandboxUnavailableError,
    approveEscalation,
    classifyRunnerFailure,
    isRunnerSpawnFailure,
    sandboxDenialMarker,
    validateEscalationArgs,
  } = await shipped();
  /**
   * Can this execution ask DSH for a one-shot approval? The same facts the
   * official bash tool needs: shipped escalation helpers and a live approval
   * service on the Agent's context. Without them the retry would fail closed,
   * so the ACL failure keeps the repair / full-session escape routes instead.
   * @param {object} scope - the executor's context.
   * @returns {boolean} whether an approval prompt can be shown.
   */
  const canRequestApproval = (...scopes) => {
    if (typeof approveEscalation !== 'function' || typeof validateEscalationArgs !== 'function') return false;
    for (const scope of scopes) {
      if (scope === undefined || scope === null) continue;
      try {
        if (scope.approval !== undefined && scope.approval !== null) return true;
      } catch {
        // Undeclared services throw on direct property access; try get().
      }
      try {
        if (typeof scope.get !== 'function') continue;
        const service = scope.get('approval');
        if (service !== undefined && service !== null) return true;
      } catch {
        // This scope cannot read the service; try the next one.
      }
    }
    return false;
  };
  /**
   * Did the sandbox provider reject this run as a policy denial?
   * @param {{ exitCode?: number|null, stderr: { text: string } }} result - the settled result.
   * @param {readonly string[]} [signatures] - provider-provided denial markers.
   * @returns {boolean} whether the run was denied.
   */
  const classifyDenial = (result, signatures) => {
    const text = String(result?.stderr?.text ?? '');
    if (text.includes(sandboxDenialMarker)) return true;
    if (Array.isArray(signatures)) {
      return signatures.some((signature) => signature.length > 0 && text.includes(signature));
    }
    return false;
  };
  ShellSwitchExecutor = class extends SandboxBashExecutor {
    static Config = Config;
    static inject = ['subprocess', 'sandbox', 'sandboxPolicy'];

    /**
     * @param {import('@deepseek-ai/cordis').Context} ctx - the isolated host context.
     * @param {object} config - the executor config.
     */
    constructor(ctx, config) {
      super(ctx, config);
      // The base class keeps this private; the local confined path writes the
      // same per-process facts, so a name derived from the instance is used and
      // only touched when the base already created it.
      this.processFacts ??= new Map();
      // Recent bash tool call ids, captured by the pre-execute observer, so a
      // session-consent approval can attach to the exact tool card when known.
      this.pendingBashCalls = new Map();
    }

    /** Remember one in-flight bash call id for the coming execute(). */
    rememberBashCall(owner, callId, command) {
      const list = this.pendingBashCalls.get(owner) ?? [];
      list.push({ callId: String(callId ?? ''), command: String(command ?? '') });
      if (list.length > 16) list.shift();
      this.pendingBashCalls.set(owner, list);
    }

    /** Take the matching call id for one command, when one was recorded. */
    takePendingCall(owner, command) {
      const list = this.pendingBashCalls.get(owner);
      if (!Array.isArray(list) || list.length === 0) return undefined;
      const index = list.findIndex((entry) => entry.command === command);
      if (index < 0) return undefined;
      const [hit] = list.splice(index, 1);
      if (list.length === 0) this.pendingBashCalls.delete(owner);
      return hit.callId.length > 0 ? hit.callId : undefined;
    }

    /** Drop a finished call id so cancelled calls do not pile up. */
    dropPendingCall(callId) {
      if (callId === undefined || callId === null) return;
      for (const [owner, list] of this.pendingBashCalls.entries()) {
        const index = list.findIndex((entry) => entry.callId === String(callId));
        if (index >= 0) list.splice(index, 1);
        if (list.length === 0) this.pendingBashCalls.delete(owner);
      }
    }

    /** The shell every command runs through, resolved per call. */
    async current() {
      const decision = resolveShell(this.config, await discoverShells(), String(this.ownerAgent?.id ?? ''));
      if (decision.shell === undefined) {
        throw new Error('dsh-shell-switch: 没有可用的 shell；请在 设置 → Shell 选择器 中选择，或安装 Niubash / Git Bash / MSYS2，或手动添加 shell 路径');
      }
      if (decision.shell.compatible === false) {
        throw new Error(`dsh-shell-switch: ${decision.shell.label} 不能执行 bash 命令（语法不兼容）：${String(decision.shell.note ?? '') || '请改选其它 shell'}`);
      }
      return decision;
    }

    /**
     * Wrap the chosen shell's argv through the sandbox provider.
     * @param {string} command - the bash command source.
     * @param {object} policy - resolved confined execution policy.
     * @param {AbortSignal} [signal] - cancellation of confinement preparation.
     * @returns {Promise<object>} the confined argv and classification facts.
     */
    async confine(command, policy, signal, workdir, selectedShell, baseArgv) {
      const shell = selectedShell ?? (await this.current()).shell;
      const argv = baseArgv ?? this.argvFor(shell, command, policy, workdir);
      const earlyLength = niubashArgvLengthError(shell, argv, command, { budget: NIUBASH_COMMAND_LINE_BUDGET })
        ?? powershellArgvLengthError(shell, argv, command, { budget: POWERSHELL_COMMAND_LINE_BUDGET });
      if (earlyLength !== undefined) throw new Error(earlyLength);
      let prepared;
      try {
        prepared = await this.ctx.sandbox.confine(argv, policy, signal);
      } catch (error) {
        // A Windows ACL preparation failure is a file-permission problem the
        // person has to fix once; say how, instead of leaving the raw Win32 code.
        // When the host can ask for approval, also tell the model how to retry
        // this exact command once with danger-full-access, which triggers the
        // official foreground approval prompt instead of requiring a session-wide
        // switch. Without an approval service the retry would only fail closed.
        throw augmentAclFailure(error, policy?.workspaceRoot ?? workdir, {
          canEscalate: canRequestApproval(this.ctx, this.approvalScope),
        });
      }
      // A sandbox runner prefix shares the same Windows command-line budget;
      // re-check the final argv so a command that only barely fit raw does not
      // reach CreateProcess with a truncated/failed line.
      const wrappedLength = niubashArgvLengthError(shell, prepared?.argv, command, { budget: WINDOWS_COMMAND_LINE_MAX - 1 })
        ?? powershellArgvLengthError(shell, prepared?.argv, command, { budget: WINDOWS_COMMAND_LINE_MAX - 1 });
      if (wrappedLength !== undefined) throw new Error(wrappedLength);
      return prepared;
    }

    /**
     * The inner argv for one command. Native bash runs `-c` as-is; the WSL
     * launcher gets the command and the working directory translated, because
     * the child process lives inside the distro.
     * @param {Record<string, unknown>} shell - the resolved shell.
     * @param {string} command - the bash command source.
     * @param {{ workspaceRoot?: string }} policy - resolved policy, for its root.
     * @param {string} [workdir] - the resolved command working directory.
     * @returns {string[]} argv handed to the sandbox provider or the subprocess.
     */
    argvFor(shell, command, policy, workdir) {
      // The embedded launcher may sit at a versioned path that differs from the
      // entry's placeholder; `shellArgv` takes the resolved one when it exists.
      return shellArgv(shell, command, {
        workdir: workdir ?? policy?.workspaceRoot ?? process.cwd(),
        loadProfile: Boolean(this.config?.loadProfile?.get?.()),
        config: shellAdvanced(shell),
        niuExe: resolveEmbeddedExe(),
      }).argv;
    }

    /**
     * The spec fields a PowerShell command needs: the base64 source for stdin.
     * @param {object} spec - the resolved spec carrying the command.
     * @returns {{ stdin: string }} the stdin payload.
     */
    powershellSpec(spec) {
      return { stdin: Buffer.from(`${POWERSHELL_UTF8_PREFACE}\n${spec.command}`, 'utf8').toString('base64') };
    }

    /**
     * Run one resolved spec. Full-access runs bypass confinement and therefore
     * need their own argv; confined runs go through `confine` above.
     *
     * A foreground command that reaches its timeout is *promoted* instead of
     * killed when the background manager is available (see `promoteOnTimeout`):
     * the still-running process is handed to `BackgroundSessions.adopt()`, the
     * call returns a job id, and the work continues — appearing in the sidebar
     * like a `bg_start` job. That is why the shipped deadline is replaced by
     * this method's own wiring below.
     * @param {object} spec - the resolved execution spec.
     * @returns {Promise<object>} the execution handle.
     */
    async execute(spec) {
      const policy = spec.sandboxPolicy;
      // A PowerShell command travels on stdin (base64 UTF-8 source), so the
      // executed spec carries that payload; bash and WSL keep the command in
      // argv and leave stdin alone.
      const { shell } = await this.current();
      // A stale mount: the offered tool (bash or pwsh) no longer matches the
      // shell the selection resolves to, e.g. when shell-switch.json changed
      // outside the Settings page after the step captured its tools. The
      // command source is written in the offered tool's dialect, so running it
      // under the other shell would only fail; refuse and let the next
      // pre-step swap the tool (see reconcileShellTool).
      const guardAgent = this.ownerAgent;
      const guardBinding = guardAgent === undefined ? undefined : agentShellBindings.get(guardAgent);
      if (guardBinding !== undefined
        && guardBinding.toolFiber !== undefined
        && guardBinding.toolIsPwsh !== isPowerShell(shell)) {
        const wantLabel = guardBinding.toolIsPwsh === true ? 'bash' : 'PowerShell';
        throw new Error(
          `dsh-shell-switch: 设置里的 Shell 已改成「${shell.label}」，但这次调用用的还是之前的 ${guardBinding.toolLabel} 工具，命令没有执行。`
          + `下一步开始前会自动换成 ${wantLabel} 工具，请按 ${wantLabel} 语法重新发起这条命令。`,
        );
      }
      // Preflight the working directory and command length before the sandbox
      // prepares anything or a process is spawned. The failure then names the
      // offending directory / command instead of surfacing a raw spawn ENOENT.
      const requestedCwd = typeof spec.workdir === 'string' && spec.workdir.length > 0
        ? spec.workdir
        : (this.config?.cwd?.get?.() ?? process.cwd());
      const cwdCheck = diagnoseWorkdir(requestedCwd, {
        shellLabel: String(shell.label ?? ''),
        isWsl: isWslLauncher(shell),
      });
      if (!cwdCheck.ok) throw new Error(cwdCheck.message);
      const cwd = cwdCheck.cwd;
      const argv = this.argvFor(shell, spec.command, policy, cwd);
      const commandLength = niubashArgvLengthError(shell, argv, String(spec.command ?? ''), {
        budget: NIUBASH_COMMAND_LINE_BUDGET,
      }) ?? powershellArgvLengthError(shell, argv, String(spec.command ?? ''), {
        budget: POWERSHELL_COMMAND_LINE_BUDGET,
      });
      if (commandLength !== undefined) throw new Error(commandLength);
      // Git Bash/MSYS2/Cygwin and WSL cannot run inside DSH's Windows sandbox.
      // Ask the user once per session + shell + mode through DSH's approval
      // service, directly inside this call; an approval runs this and later
      // commands in the session unconfined, without asking per command.
      const standingMode = policy?.mode;
      let consentKind = '';
      let consentGranted = false;
      if (standingMode !== undefined && standingMode !== 'danger-full-access') {
        const kind = shellConsentKind(shell);
        if (kind !== '') {
          const approval = optionalService([this.ctx, this.approvalScope], 'approval');
          const requestApproval = approval !== undefined && typeof approval.request === 'function'
            ? (payload) => approval.request({ agent: this.ownerAgent, ...payload })
            : undefined;
          const callId = this.takePendingCall(String(this.ownerAgent?.id ?? ''), String(spec.command ?? ''));
          await ensureShellSessionConsent({
            agentId: String(this.ownerAgent?.id ?? ''),
            shell,
            mode: standingMode,
            callId,
            signal: spec.signal,
            requestApproval,
          });
          consentKind = kind;
          consentGranted = true;
        }
      }
      const promote = this.promotable(spec);
      // The shell's own advanced settings (extra variables, PATH prefix) ride on
      // the spec's env map, which the base layers over the ambient environment.
      const runSpec = {
        ...(isPowerShell(shell) ? { ...spec, ...this.powershellSpec(spec) } : spec),
        workdir: cwd,
        env: shellRunEnv(shell, shellAdvanced(shell), spec.env),
        ...promote.take ? { onExpiry: 'none', signal: promote.signal } : {},
      };
      const startedAt = Date.now();
      const fullAccess = policy?.mode === 'danger-full-access';
      const skipConfine = fullAccess || consentGranted;
      const { mode } = policy ?? {};
      let confined;
      const pending = skipConfine
        ? this.executeArgv(runSpec, argv)
        : this.executeArgv(
          runSpec,
          async (signal) => {
            const prepared = await this.confine(spec.command, { ...policy, mode }, signal, cwd, shell, argv);
            signal.throwIfAborted();
            confined = prepared;
            return prepared.argv;
          },
          (process) => {
            const facts = confined;
            if (facts === undefined) return;
            this.processFacts.set(process, {
              mode,
              enforcement: facts.enforcement,
              denialSignatures: facts.denialSignatures,
              runnerFailureRules: facts.runnerFailureRules,
              runnerProgram: facts.argv[0],
              workdir: cwd,
            });
          },
        );
      // The deadline used to cover confinement preparation too. Promotion only
      // applies to a process that exists, so a preparation that eats the whole
      // budget keeps the old "nothing ran" outcome instead of hanging.
      const started = await this.awaitStart(pending, promote.take ? runSpec.timeoutMs : 0);
      // Full-access runs bypass confinement, so their result carries the mode
      // verbatim; confined runs classify a denial / runner failure here.
      const map = fullAccess
        ? (result) => markExecutionShell({
          ...result,
          sandbox: { mode: 'danger-full-access', denied: false },
        }, shell)
        : consentGranted
          ? (result) => markExecutionShell(markSessionConsent({
            ...result,
            sandbox: {
              mode: standingMode,
              denied: false,
              enforcement: sessionConsentEnforcement(consentKind),
            },
          }, consentKind), shell)
          : (result) => {
            if (confined === undefined) {
              return markExecutionShell({ ...result, sandbox: { mode, denied: false } }, shell);
            }
            const runnerFailure = classifyRunnerFailure(result.exitCode, result.stderr.text, confined.runnerFailureRules);
            if (runnerFailure !== undefined) throw new SandboxUnavailableError(mode, runnerFailure.detail);
            return markExecutionShell({
              ...result,
              sandbox: {
                mode,
                denied: classifyDenial(result, confined.denialSignatures),
                enforcement: confined.enforcement,
              },
            }, shell);
          };
      const mapError = skipConfine
        ? undefined
        : (error) => {
          if (spec.signal?.aborted === true) spec.signal.throwIfAborted();
          if (confined !== undefined && isRunnerSpawnFailure(error, confined.argv[0], cwd)) {
            throw new SandboxUnavailableError(mode, String(error));
          }
          throw error;
        };
      const handle = started.expired === true
        ? expiredHandle(runSpec.timeoutMs)
        : promote.take
          ? this.armPromotion(started.execution, {
            spec: runSpec,
            shell,
            startedAt,
            forward: promote.detach,
          })
          : started.execution;
      // Mirror the observed output while the command runs, keyed by the tool
      // call the card shows. A call that cannot be matched (for example a
      // synthetic execution) simply gets no live preview.
      if (started.expired !== true) {
        try {
          foregroundLive.attach({
            owner: String(this.ownerAgent?.id ?? ''),
            command: spec.command,
            cwd,
            shellLabel: String(shell?.label ?? ''),
            handle,
          });
        } catch (error) {
          debug('live-output-failed', String(error?.message ?? error));
        }
      }
      return SandboxBashExecutor.decorateResult(handle, map, mapError);
    }

    /**
     * Decide whether this call may be promoted, and prepare its cancellation.
     *
     * The process is spawned with a signal this method owns: it follows the
     * tool call's own cancellation while the command is still in the
     * foreground, and stops following it once the job is promoted — the caller
     * no longer owns a process it cannot reach.
     * @param {object} spec - the resolved execution spec.
     * @returns {{ take: boolean, signal?: AbortSignal, detach: () => void }} the decision.
     */
    promotable(spec) {
      const enabled = backgroundSessions !== null && this.config?.promoteOnTimeout?.get?.() !== false;
      const timeoutMs = Number(spec.timeoutMs);
      if (!enabled || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return { take: false, detach: () => {} };
      }
      const controller = new AbortController();
      const source = spec.signal;
      const forward = () => {
        controller.abort(source?.reason);
      };
      source?.addEventListener?.('abort', forward, { once: true });
      const detach = () => {
        source?.removeEventListener?.('abort', forward);
      };
      return { take: true, signal: controller.signal, detach };
    }

    /**
     * Await the execution handle, keeping the deadline's meaning for the
     * preparation phase only. With promotion on there is no shipped deadline, so
     * a confinement step that never returns is bounded here.
     * @param {Promise<object>} pending - the in-flight `executeArgv` promise.
     * @param {number} timeoutMs - the call's budget; 0 when no bound applies.
     * @returns {Promise<{execution?: object, expired?: boolean}>} the outcome.
     */
    async awaitStart(pending, timeoutMs) {
      const bound = Number(timeoutMs);
      if (!Number.isFinite(bound) || bound <= 0) return { execution: await pending };
      let timer;
      const expired = new Promise((resolve) => {
        timer = setTimeout(() => resolve(EXPIRED_BEFORE_START), Math.max(1, bound));
        timer.unref?.();
      });
      try {
        const raced = await Promise.race([pending, expired]);
        if (raced === EXPIRED_BEFORE_START) {
          // The preparation only now produced a process; it is past its budget.
          void pending.then((handle) => {
            try {
              handle?.kill?.();
            } catch {
              // nothing to stop
            }
          }, () => {});
          return { expired: true };
        }
        return { execution: raced };
      } finally {
        clearTimeout(timer);
      }
    }

    /**
     * Arm the timeout that promotes the command instead of killing it.
     * @param {object} execution - the live execution handle.
     * @param {object} context - the promotion context.
     * @param {object} context.spec - the resolved execution spec.
     * @param {object} context.shell - the shell running the command.
     * @param {number} context.startedAt - when the foreground call started.
     * @param {() => void} context.forward - stop following the caller's cancellation.
     * @returns {object} the same handle, with `result()` racing the promotion.
     */
    armPromotion(execution, context) {
      const timeoutMs = Number(context.spec.timeoutMs);
      let settle;
      const promoted = new Promise((resolve) => {
        settle = resolve;
      });
      const timer = setTimeout(() => {
        try {
          const value = this.promoteNow(execution, context, timeoutMs);
          if (value !== undefined) {
            context.forward();
            settle(value);
          }
        } catch (error) {
          debug('promote-failed', String(error?.message ?? error));
        }
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      const base = execution.result.bind(execution);
      execution.result = () => {
        const settled = base();
        // Once the command settles on its own there is nothing left to promote:
        // drop the timer and stop following the caller's cancellation.
        const disarm = () => {
          clearTimeout(timer);
          context.forward();
        };
        void settled.then(disarm, disarm);
        return Promise.race([settled, promoted]);
      };
      return execution;
    }

    /**
     * Turn the live process into a background job and shape the result the
     * model sees. Returns undefined when there is nothing to promote (the
     * command settled first), in which case the real result wins the race.
     * @param {object} execution - the live execution handle.
     * @param {object} context - the promotion context.
     * @param {number} timeoutMs - the expired deadline.
     * @returns {object|undefined} the promoted result value.
     */
    promoteNow(execution, context, timeoutMs) {
      if (execution.status !== 'running') return undefined;
      const sessions = backgroundSessions;
      if (sessions === null) {
        try {
          execution.kill?.();
        } catch {
          // nothing to stop
        }
        return undefined;
      }
      // Hand the model everything produced so far, and let the job's log start
      // where that result ends — the same split the shipped promotion makes.
      const seeded = { stdout: 0, stderr: 0 };
      const out = readRing(execution.observed?.stdout);
      const err = readRing(execution.observed?.stderr);
      seeded.stdout = out?.nextOffset ?? 0;
      seeded.stderr = err?.nextOffset ?? 0;
      let job;
      try {
        job = sessions.adopt({
          process: execution,
          command: context.spec.command,
          cwd: context.spec.workdir,
          label: context.spec.command,
          shellLabel: String(context.shell?.label ?? ''),
          sessionId: String(this.ownerAgent?.id ?? ''),
          sessionCwd: context.spec.workdir,
          startedAt: context.startedAt,
          seedOffsets: seeded,
        });
      } catch (error) {
        debug('promote-adopt-failed', String(error?.message ?? error));
        try {
          execution.kill?.();
        } catch {
          // nothing to stop
        }
        return undefined;
      }
      debug('promoted', job.id, String(timeoutMs));
      // The promoted job is now a real background job too. Register it with
      // the official registry when one is present; the model keeps seeing the
      // registry id (the manager's id remains valid through an alias) so
      // job_output and bg_output agree on the same handle.
      let publicId = job.id;
      const owner = String(this.ownerAgent?.id ?? '');
      if (backgroundJobBridge !== null && owner.length > 0) {
        try {
          const registryId = backgroundJobBridge.registerExisting(job.id, { owner, kind: 'bash' });
          if (registryId !== undefined) publicId = registryId;
        } catch (error) {
          debug('promote-registry-failed', String(error?.message ?? error));
        }
      }
      return promotedResult(publicId, timeoutMs, out, err);
    }
  };
  return ShellSwitchExecutor;
}

/** JSON response helper. */
function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Only the page served by this harness may read or change the shell choice.
 *
 * A remote-address check is wrong here: the GUI is reachable over a LAN or a
 * reverse proxy, so legitimate calls arrive from a non-loopback address. The
 * boundary that matters is same-origin — a cross-site page must not be able to
 * drive this API — plus the browser's `Sec-Fetch-Site` hint when present.
 * Mutating requests additionally require a JSON content type, which forces a
 * CORS preflight that this route never answers.
 */
function trusted(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && !['same-origin', 'none'].includes(site)) return false;
  return true;
}

/** Read a small JSON request body. */
async function readJson(req, limit = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * The state the Settings page renders.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context.
 * @param {Record<string, unknown>} config - the row config.
 * @param {boolean} refresh - bypass the discovery cache.
 * @param {boolean} settle - wait for the scans (explicit rescan only).
 * @returns {Promise<object>} the payload.
 */
async function statePayload(ctx, config, refresh, settle = false, cachedShells = false, sessionId = '') {
  if (settle) refresh = true; // `discoverShells(true)` re-runs and awaits both scans.
  // Preference-only updates do not change the shell list. Reuse the last scan
  // instead of awaiting a possibly stale WSL/registry refresh inside the save
  // request; the next full /state read still refreshes it lazily.
  const shells = withVersions(cachedShells
    ? (discovery.shells.length > 0 ? discovery.shells : lastDiscoveredShells)
    : await discoverShells(refresh));
  const sessionKey = sessionSelectionId(sessionId);
  const globalSelected = readSelection();
  const sessionOverride = sessionKey.length > 0 ? sessionSelections.get(sessionKey) : null;
  const selected = sessionOverride ?? globalSelected;
  const decision = resolveShell(config, shells, sessionKey);
  let policy;
  try {
    const resolved = ctx.sandboxPolicy?.resolve?.();
    policy = resolved === undefined ? undefined : { mode: resolved.mode, workspaceRoot: resolved.workspaceRoot };
  } catch {
    policy = undefined;
  }
  const embInstalled = embeddedInstalled();
  const embVersion = activeVersion();
  const embNeedsUpgrade = embInstalled && isNiubashVersionBelowMinimum(embVersion);
  return {
    ok: true,
    shells,
    selected,
    globalSelected,
    session: sessionKey.length > 0
      ? { id: sessionKey, override: sessionOverride, followGlobal: sessionOverride === null }
      : null,
    effective:
      decision.shell === undefined
        ? null
        : {
            path: decision.shell.path,
            ...decision.shell.distro === undefined ? {} : { distro: decision.shell.distro },
            label: decision.shell.label,
            kind: decision.shell.kind,
            version: decision.shell.version ?? '',
            compatible: decision.shell.compatible,
            exists: fs.existsSync(decision.shell.path),
          },
    source: decision.source,
    warning: decision.warning ?? null,
    diagnostic: decision.diagnostic ?? null,
    customPathDiagnostics: Array.isArray(discovery.customPathDiagnostics) ? discovery.customPathDiagnostics : [],
    customPaths: readCustomPaths(),
    terminal: {
      controller: terminalControllerIntegrated,
      follow: readStore().followTerminal !== false,
      selectedPath: decision.shell === undefined ? null : terminalPathForShell(decision.shell),
    },
    ui: {
      composerPicker: readStore().composerPicker !== false,
      officialRetain: backgroundConfig(config).officialRetain,
      bgDefaultFilter: normalizeBgDefaultFilter(readStore().bgDefaultFilter),
      quickSuccessSeconds: backgroundConfig(config).quickSuccessSeconds,
      embeddedSource: normalizeEmbeddedSource(readStore().embeddedSource),
      embeddedCardHidden: readStore().embeddedCardHidden === true,
    },
    sandbox: policy ?? null,
    settingsFile: selectionFile(),
    defaults: { shell: String(valueOf(config.shell, DEFAULT_SHELL) ?? DEFAULT_SHELL) },
    embedded: {
      enabled: embeddedOptions.enabled !== false,
      supported: embeddedAssetFor() !== undefined,
      installed: embInstalled,
      version: embVersion ?? EMBEDDED_VERSION,
      minVersion: MIN_NIUBASH_VERSION,
      needsUpgrade: embNeedsUpgrade,
      versions: installedVersions(),
      lastCheck: embeddedUpdateState,
      platform: process.platform,
      arch: process.arch,
    },
    pwsh: {
      hidden: isWin,
      restrictedAgents: diagnostics.restricted,
      errorCode: diagnostics.pwshError ?? null,
    },
    diagnostics: {
      agentsAttached: diagnostics.attached,
      toolMounted: diagnostics.tool,
      error: diagnostics.error,
    },
    // What the reply had to leave out because a probe is still running. The page
    // re-reads while something is pending instead of blocking on it, which is
    // what keeps this endpoint in the low milliseconds even on a cold start.
    pending: {
      scan: registryScanPending() || wslScanPending(),
      versions: versionsPending(shells),
    },
  };
}

/** Register the Settings page's HTTP surface. */
/** Attach the DSH conversation title to job views (best effort; no sessionQuery = no title). */
/** Session title lookups are a display nicety; cache them so polls stay fast. */
const SESSION_TITLE_TTL_MS = 60_000;
const SESSION_TITLE_CACHE_MAX = 200;
/** sessionId → { title, at }; an empty title caches a session that has none. */
const sessionTitleCache = new Map();
/** In-flight per-session lookups, so concurrent polls share one read. */
const sessionTitlePending = new Map();

/**
 * Read the titles missing from the cache, batching what no other caller is
 * already reading. Failures resolve to an empty map: titles never break /jobs.
 * @param {object} query - the host session query service.
 * @param {string[]} ids - session ids to read.
 * @returns {Promise<Map<string, string>>} resolved titles (empty title = none).
 */
async function readSessionTitles(query, ids) {
  const out = new Map();
  const shared = [];
  const waits = [];
  for (const id of ids) {
    const pending = sessionTitlePending.get(id);
    if (pending !== undefined) waits.push(pending.then((title) => { out.set(id, title); }));
    else shared.push(id);
  }
  if (shared.length > 0) {
    const batch = (async () => {
      const found = new Map();
      try {
        const results = await query.readTitleSnapshots(shared);
        for (const result of results ?? []) {
          if (result?.status !== 'fulfilled') continue;
          const id = String(result.sessionId ?? '');
          if (id.length === 0) continue;
          const title = result.value?.title?.title;
          const text = typeof title === 'string' ? title : '';
          found.set(id, text);
          sessionTitleCache.delete(id);
          sessionTitleCache.set(id, { title: text, at: Date.now() });
          if (sessionTitleCache.size > SESSION_TITLE_CACHE_MAX) {
            const oldest = sessionTitleCache.keys().next().value;
            if (oldest !== undefined) sessionTitleCache.delete(oldest);
          }
        }
      } catch {
        // Titles are optional; retry on the next poll.
      }
      return found;
    })();
    for (const id of shared) {
      const perId = batch.then((found) => found.get(id) ?? '');
      sessionTitlePending.set(id, perId);
      waits.push(perId.then((title) => { out.set(id, title); }));
      void perId.finally(() => {
        if (sessionTitlePending.get(id) === perId) sessionTitlePending.delete(id);
      });
    }
  }
  if (waits.length > 0) await Promise.all(waits);
  return out;
}

/**
 * Decorate a `/jobs` payload with conversation titles.
 * @param {object} ctx - plugin context.
 * @param {object} payload - response body.
 * @param {{ fetch?: boolean }} [options] - fetch=false only applies cached titles.
 * @returns {Promise<object>} the same payload, titles applied.
 */
async function withSessionTitles(ctx, payload, options = {}) {
  try {
    const query = ctx.get?.('sessionQuery') ?? ctx.sessionQuery;
    if (query === undefined || query === null || typeof query.readTitleSnapshots !== 'function') return payload;
    const ids = new Set();
    const collect = (job) => {
      if (typeof job?.sessionId === 'string' && job.sessionId.length > 0) ids.add(job.sessionId);
    };
    if (Array.isArray(payload.jobs)) payload.jobs.forEach(collect);
    if (Array.isArray(payload.active)) payload.active.forEach(collect);
    if (Array.isArray(payload.groups)) {
      for (const group of payload.groups) {
        if (typeof group?.sessionId === 'string' && group.sessionId.length > 0) ids.add(group.sessionId);
        (group?.jobs ?? []).forEach(collect);
      }
    }
    if (ids.size === 0) return payload;
    const now = Date.now();
    const titles = new Map();
    const missing = [];
    for (const id of ids) {
      const cached = sessionTitleCache.get(id);
      if (cached !== undefined && now - cached.at < SESSION_TITLE_TTL_MS) {
        if (cached.title.length > 0) titles.set(id, cached.title);
      } else {
        missing.push(id);
      }
    }
    if (options.fetch !== false && missing.length > 0) {
      const fresh = await readSessionTitles(query, missing);
      for (const [id, title] of fresh) {
        if (title.length > 0) titles.set(id, title);
      }
    }
    const apply = (job) => {
      const title = titles.get(job?.sessionId);
      if (title !== undefined) job.sessionTitle = title;
      return job;
    };
    if (Array.isArray(payload.jobs)) payload.jobs.forEach(apply);
    if (Array.isArray(payload.active)) payload.active.forEach(apply);
    if (Array.isArray(payload.groups)) {
      for (const group of payload.groups) {
        const title = titles.get(group?.sessionId);
        if (title !== undefined) group.sessionTitle = title;
        (group?.jobs ?? []).forEach(apply);
      }
    }
  } catch {
    // Titles are a display nicety; a missing or failing query service must not break /jobs.
  }
  return payload;
}

/**
 * Re-file a conversation's still-running jobs in the official registry.
 *
 * The bg_* tools are mounted per Agent, so an Agent that was already alive
 * before a plugin reload can keep calling tools from the previous plugin
 * lifetime. Such a tool can start a job in the shared manager without using
 * the current official bridge. Reading the jobs API for the active
 * conversation gives the live bridge another chance to adopt those records,
 * so the official panel shows the same running jobs as the sidebar.
 */
function adoptRunningJobsForSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || backgroundJobBridge === null) return;
  try {
    const agents = ctx.get?.('agents');
    const agent = agents?.get?.(sessionId);
    if (agent !== undefined) backgroundJobBridge.adoptOwner(agent);
  } catch (error) {
    debug('job-adopt-on-read-failed', String(error?.stack ?? error));
  }
}

function registerRoutes(ctx, config) {
  const dispose = ctx.webServer.register({
    kind: 'prefix',
    path: API,
    handler: async (req, res) => {
      try {
        // Host admission first. On DSH 0.2.x the host connection service's
        // requestRejection answers 401 for an unauthenticated request and 403
        // for an untrusted one. On 0.3.x that API is gone: WebServer
        // authenticates the route itself before dispatch (its default auth
        // policy is `required`, answered by the connection plugin's
        // webserver/authorize listener), so requestRejection is undefined here
        // and this falls through to the same-origin check below.
        // The service is read with ctx.get(): an optional read, so a host
        // without a connection service still loads and keeps the same-origin check.
        const connection = ctx.get('connection');
        const rejection = connection?.requestRejection?.(req);
        if (rejection !== undefined) {
          return json(res, rejection, { ok: false, error: rejection === 401 ? 'unauthorized' : 'forbidden' });
        }
        if (!trusted(req)) return json(res, 403, { ok: false, error: 'forbidden' });
        const url = new URL(req.url ?? '/', 'http://localhost');
        const tail = url.pathname.slice(API.length) || '/';
        if (req.method === 'GET' && tail === '/embedded') {
          const desc = embeddedAssetFor();
          const embInstalled = embeddedInstalled();
          const embVersion = activeVersion();
          return json(res, 200, {
            ok: true,
            supported: desc !== undefined,
            enabled: embeddedOptions.enabled !== false,
            installed: embInstalled,
            version: embVersion ?? EMBEDDED_VERSION,
            minVersion: MIN_NIUBASH_VERSION,
            needsUpgrade: embInstalled && isNiubashVersionBelowMinimum(embVersion),
            versions: installedVersions(),
            asset: desc?.asset ?? null,
            platform: process.platform,
            arch: process.arch,
            root: embeddedRoot(),
            exe: resolveEmbeddedExe() ?? null,
            lastCheck: embeddedUpdateState,
          });
        }
        if (req.method === 'GET' && tail === '/embedded/progress') {
          // Live progress of an in-flight install/update (or the tail of the
          // last one until the page navigates away). `job` carries the running
          // flag and the final result so a reopened Settings page resumes the
          // same operation instead of losing it. Read-only, so it stays behind
          // the same-origin check above like every other route.
          return json(res, 200, { ok: true, progress: embeddedProgress, job: publicEmbeddedJob(embeddedJob) });
        }
        if (req.method === 'POST' && tail === '/embedded/cancel') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          if (!cancelEmbeddedJob()) {
            // Nothing left to abort (it finished between the click and this
            // request): not an error, the client simply waits for the result.
            return json(res, 200, { ok: true, cancelling: false });
          }
          return json(res, 200, { ok: true, cancelling: true });
        }
        if (req.method === 'POST' && tail === '/embedded/install') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          const job = beginEmbeddedJob('install');
          if (job === null) return json(res, 409, { ok: false, error: 'another embedded operation is already running' });
          const signal = job.controller.signal;
          let result;
          const sourceSetting = normalizeEmbeddedSource(readStore().embeddedSource);
          const overrides = { baseUrl: embeddedOptions.baseUrl, releasesApi: embeddedOptions.releasesApi };
          try {
            result = await installEmbedded({
              source: sourceSetting,
              overrides,
              timeoutMs: embeddedLookupTimeoutMs(),
              debug: (...p) => debug('embedded', ...p),
              signal,
              // Forward progress to the polling endpoint. An HTTP reply is
              // single-shot, so intermediate JSON written to the same res 
              // would corrupt the final result; a poll keeps the channel clean.
              onEvent: noteEmbeddedProgress,
            });
            if (job.cancelling && result.ok !== true) {
              result = { ok: false, cancelled: true, error: 'cancelled' };
            }
            if (result.ok) {
              embeddedRememberSource(result.source);
              discovery = { at: 0, shells: [] };
              embeddedUpdateState = { status: 'unknown', at: Date.now() };
              migrateEmbeddedSelectionToActive();
            }
          } finally {
            finishEmbeddedJob(job, result ?? { ok: false, error: 'install aborted' });
          }
          return json(res, result.ok ? 200 : 500, result);
        }
        if (req.method === 'POST' && tail === '/embedded/check') {
          // Live check against GitHub Releases; read-only (never downloads).
          const result = await checkUpdate({
            apiBases: embeddedCandidates().map((candidate) => candidate.releasesApi),
            timeoutMs: embeddedLookupTimeoutMs(),
          });
          embeddedUpdateState = { ...result, at: Date.now() };
          return json(res, 200, { ok: result.status !== 'unknown', ...embeddedUpdateState });
        }
        if (req.method === 'POST' && tail === '/embedded/update') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          if (embeddedJob !== null && embeddedJob.running) {
            return json(res, 409, { ok: false, error: 'another embedded operation is already running' });
          }
          // Track the job before the target lookup, so a Settings page reopened
          // during the lookup already sees this operation as running.
          const job = beginEmbeddedJob('update');
          if (job === null) return json(res, 409, { ok: false, error: 'another embedded operation is already running' });
          const signal = job.controller.signal;
          let result;
          const sourceSetting = normalizeEmbeddedSource(readStore().embeddedSource);
          const overrides = { baseUrl: embeddedOptions.baseUrl, releasesApi: embeddedOptions.releasesApi };
          try {
            let body = {};
            try { body = await readJson(req); } catch { body = {}; }
            // Resolve the target tag: explicit body.tag, else re-check for latest.
            let target = typeof body?.tag === 'string' ? body.tag : undefined;
            if (target === undefined) {
              const checked = await checkUpdate({
                apiBases: embeddedCandidates().map((candidate) => candidate.releasesApi),
                timeoutMs: embeddedLookupTimeoutMs(),
                signal,
              });
              if (job.cancelling) {
                result = { ok: false, cancelled: true, error: 'cancelled' };
                return json(res, 500, result);
              }
              if (checked.status !== 'update-available' || typeof checked.latest !== 'string') {
                result = { ok: false, error: checked.status === 'up-to-date' ? 'already up to date' : (checked.error ?? 'no newer version found') };
                return json(res, 400, result);
              }
              target = checked.latest;
            }
            result = await updateEmbedded(target, {
              source: sourceSetting,
              overrides,
              keep: 1,
              debug: (...p) => debug('embedded', ...p),
              signal,
              // Forward progress to the polling endpoint. An HTTP reply is
              // single-shot, so intermediate JSON written to the same res 
              // would corrupt the final result; a poll keeps the channel clean.
              onEvent: noteEmbeddedProgress,
            });
            if (job.cancelling && result.ok !== true) {
              result = { ok: false, cancelled: true, error: 'cancelled' };
            }
            if (result.ok) {
              embeddedRememberSource(result.source);
              discovery = { at: 0, shells: [] };
              embeddedUpdateState = { status: 'up-to-date', current: result.version, latest: result.version, at: Date.now() };
              migrateEmbeddedSelectionToActive();
            }
            return json(res, result.ok ? 200 : 500, result);
          } finally {
            finishEmbeddedJob(job, result ?? { ok: false, error: 'update aborted' });
          }
        }
        if (req.method === 'POST' && tail === '/embedded/rollback') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          if (embeddedJob !== null && embeddedJob.running) {
            return json(res, 409, { ok: false, error: 'another embedded operation is already running' });
          }
          let body = {};
          try { body = await readJson(req); } catch { body = {}; }
          const result = rollbackEmbedded(typeof body?.tag === 'string' ? body.tag : undefined);
          if (result.ok) {
            discovery = { at: 0, shells: [] };
            embeddedUpdateState = { status: 'unknown', current: result.version, at: Date.now() };
            migrateEmbeddedSelectionToActive();
          }
          return json(res, result.ok ? 200 : 400, result);
        }
        if (req.method === 'POST' && tail === '/embedded/remove') {
          if (embeddedJob !== null && embeddedJob.running) {
            return json(res, 409, { ok: false, error: 'another embedded operation is already running' });
          }
          const result = removeEmbedded();
          discovery = { at: 0, shells: [] };
          embeddedUpdateState = { status: 'unknown', at: Date.now() };
          return json(res, 200, result);
        }
        if (req.method === 'GET' && (tail === '/' || tail === '/state')) {
          return json(res, 200, await statePayload(
            ctx, config,
            url.searchParams.get('refresh') === '1',
            url.searchParams.get('settle') === '1',
            false,
            url.searchParams.get('session') ?? '',
          ));
        }
        if (req.method === 'POST' && tail === '/select') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body;
          try {
            body = await readJson(req);
          } catch {
            return json(res, 400, { ok: false, error: 'invalid JSON body' });
          }
          // A conversation may override the global shell for itself. The
          // composer switch sends `session`; the Settings page omits it and
          // edits the global default. Without an explicit `session` field the
          // existing global behavior is unchanged.
          const requestedSession = body?.session ?? body?.sessionId;
          const sessionId = sessionSelectionId(requestedSession);
          if (requestedSession !== undefined && requestedSession !== null && sessionId.length === 0) {
            return json(res, 400, { ok: false, error: 'session must be a non-empty string' });
          }
          if (body?.action === 'reset') {
            if (sessionId.length > 0) clearSessionSelection(sessionId);
            else clearSelection();
            await refilterTools();
            return json(res, 200, await statePayload(ctx, config, false, false, false, sessionId));
          }
          // Saving a choice does not need a fresh scan: the paths in the request
          // came from the list the page just rendered, and a fresh scan would
          // spend ~3 s on hive queries for nothing (that is what the rescan
          // button is for). `pending` in the reply covers a scan still running.
          const shells = await discoverShells(false);
          const customPath = typeof body?.path === 'string' ? body.path.trim() : '';
          const hit = findByPath(shells, customPath, body?.distro);
          if (hit === undefined) {
            const diagnostic = shellPathDiagnostic(customPath, shells, body?.distro);
            return json(res, 400, {
              ok: false,
              error: diagnostic.message,
              code: diagnostic.code,
              checked: diagnostic.checked,
            });
          }
          if (hit.compatible !== true) {
            return json(res, 400, { ok: false, error: `${hit.label} 无法执行 bash 命令（语法不兼容）：${String(hit.note ?? '请改选其它 shell')}` });
          }
          if (sessionId.length > 0) writeSessionSelection(sessionId, hit.path, hit.distro);
          else writeSelection(hit.path, hit.distro);
          await refilterTools();
          return json(res, 200, await statePayload(ctx, config, false, false, false, sessionId));
        }
        // Add or remove a manually-entered shell path from the picker. Adding
        // validates the path (exists + is a shell) but does NOT select it — the
        // user then chooses it in the dropdown and saves.
        if (req.method === 'POST' && tail === '/custom/add') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body;
          try {
            body = await readJson(req);
          } catch {
            return json(res, 400, { ok: false, error: 'invalid JSON body' });
          }
          const rawPath = typeof body?.path === 'string' ? body.path.trim() : '';
          if (rawPath.length === 0) return json(res, 400, { ok: false, error: '路径为空' });
          // Explain missing paths, directories, unexpanded variables and
          // extensionless Windows paths before probing the binary. The reply
          // carries the checked locations for the page's status line.
          const diagnosis = diagnoseShellPath(rawPath);
          if (!diagnosis.ok) {
            return json(res, 400, {
              ok: false,
              error: diagnosis.message,
              code: diagnosis.code,
              checked: diagnosis.checked,
            });
          }
          const real = diagnosis.path;
          const classified = classifyManualShell(real, path.resolve(rawPath));
          if (classified.entry === undefined) {
            const checked = [...new Set([rawPath, real])];
            const message = classified.code === 'not-shell' || classified.code === undefined
              ? `${classified.message ?? `文件存在，但不是可用的 Shell：${real}`}（${formatCheckedPaths(checked)}）`
              : classified.message;
            return json(res, 400, {
              ok: false,
              error: message,
              code: classified.code ?? 'not-shell',
              checked,
            });
          }
          // A BusyBox shell must stay reachable through its applet symlink
          // (`/bin/sh`): storing the realpath `/bin/busybox` would break `-c`.
          addCustomPath(classified.entry.path);
          discovery = { at: 0, shells: [] }; // force re-discovery so it appears
          return json(res, 200, await statePayload(ctx, config, true));
        }
        if (req.method === 'POST' && tail === '/custom/remove') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body;
          try {
            body = await readJson(req);
          } catch {
            return json(res, 400, { ok: false, error: 'invalid JSON body' });
          }
          const rawPath = typeof body?.path === 'string' ? body.path.trim() : '';
          if (rawPath.length === 0) return json(res, 400, { ok: false, error: '路径为空' });
          removeCustomPath(rawPath);
          discovery = { at: 0, shells: [] };
          return json(res, 200, await statePayload(ctx, config, true));
        }
        // Per-shell advanced settings: extra arguments, extra environment
        // variables, PATH prefixes, a display label, or hiding the entry from
        // the picker. Stored per shell (`path#distro`), not per selection, so
        // the same binary keeps its settings when it is not the active one.
        if (req.method === 'POST' && tail === '/shell/config') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body;
          try {
            body = await readJson(req);
          } catch {
            return json(res, 400, { ok: false, error: 'invalid JSON body' });
          }
          const rawPath = typeof body?.path === 'string' ? body.path.trim() : '';
          if (rawPath.length === 0) return json(res, 400, { ok: false, error: '路径为空' });
          const shells = await discoverShells(false);
          const hit = findByPath(shells, rawPath, body?.distro);
          if (hit === undefined) {
            const diagnostic = shellPathDiagnostic(rawPath, shells, body?.distro);
            return json(res, 404, { ok: false, error: diagnostic.message, code: diagnostic.code, checked: diagnostic.checked });
          }
          const stored = writeShellAdvanced(hit, body?.config);
          discovery = { at: 0, shells: [] }; // the list carries the label/hidden flags
          return json(res, 200, { ...(await statePayload(ctx, config, false)), config: stored });
        }
        if (req.method === 'POST' && tail === '/terminal/follow') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body;
          try {
            body = await readJson(req);
          } catch {
            return json(res, 400, { ok: false, error: 'invalid JSON body' });
          }
          if (typeof body?.follow !== 'boolean') {
            return json(res, 400, { ok: false, error: 'follow must be a boolean' });
          }
          writeStore({ followTerminal: body.follow });
          return json(res, 200, await statePayload(ctx, config, false, false, true));
        }
        if (req.method === 'POST' && tail === '/ui') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body;
          try {
            body = await readJson(req);
          } catch {
            return json(res, 400, { ok: false, error: 'invalid JSON body' });
          }
          const patch = {};
          if (Object.prototype.hasOwnProperty.call(body ?? {}, 'composerPicker')) {
            if (typeof body.composerPicker !== 'boolean') {
              return json(res, 400, { ok: false, error: 'composerPicker must be a boolean' });
            }
            patch.composerPicker = body.composerPicker;
          }
          if (Object.prototype.hasOwnProperty.call(body ?? {}, 'officialRetain')) {
            if (typeof body.officialRetain !== 'number' || !Number.isFinite(body.officialRetain)) {
              return json(res, 400, { ok: false, error: 'officialRetain must be a number' });
            }
            patch.officialRetain = normalizeOfficialRetain(body.officialRetain);
          }
          if (Object.prototype.hasOwnProperty.call(body ?? {}, 'bgDefaultFilter')) {
            if (!BG_DEFAULT_FILTERS.has(body.bgDefaultFilter)) {
              return json(res, 400, { ok: false, error: 'bgDefaultFilter must be all, running or failed' });
            }
            patch.bgDefaultFilter = body.bgDefaultFilter;
          }
          if (Object.prototype.hasOwnProperty.call(body ?? {}, 'quickSuccessSeconds')) {
            if (typeof body.quickSuccessSeconds !== 'number' || !Number.isFinite(body.quickSuccessSeconds)) {
              return json(res, 400, { ok: false, error: 'quickSuccessSeconds must be a number' });
            }
            patch.quickSuccessSeconds = normalizeQuickSuccessSeconds(body.quickSuccessSeconds);
          }
          if (Object.prototype.hasOwnProperty.call(body ?? {}, 'embeddedSource')) {
            if (!EMBEDDED_SOURCES.includes(body.embeddedSource)) {
              return json(res, 400, { ok: false, error: 'embeddedSource must be auto, github or ghproxy' });
            }
            patch.embeddedSource = body.embeddedSource;
            patch.embeddedSourceExplicit = body.embeddedSource !== 'auto';
          }
          if (Object.prototype.hasOwnProperty.call(body ?? {}, 'embeddedCardHidden')) {
            if (typeof body.embeddedCardHidden !== 'boolean') {
              return json(res, 400, { ok: false, error: 'embeddedCardHidden must be a boolean' });
            }
            patch.embeddedCardHidden = body.embeddedCardHidden;
          }
          if (Object.keys(patch).length === 0) {
            return json(res, 400, { ok: false, error: 'composerPicker, officialRetain, bgDefaultFilter, quickSuccessSeconds, embeddedSource or embeddedCardHidden is required' });
          }
          writeStore(patch);
          if (patch.officialRetain !== undefined) backgroundJobBridge?.setRetain?.(patch.officialRetain);
          if (patch.quickSuccessSeconds !== undefined && backgroundSessions !== null) {
            backgroundSessions.quickSuccessMs = patch.quickSuccessSeconds * 1000;
          }
          if (patch.embeddedSource !== undefined) embeddedUpdateState = { status: 'unknown', at: Date.now() };
          return json(res, 200, await statePayload(ctx, config, false, false, true));
        }
        if (req.method === 'GET' && tail === '/live') {
          const live = foregroundLive.snapshot(url.searchParams.get('callId') ?? '');
          if (live === undefined) return json(res, 404, { ok: false, error: 'no live output for this call' });
          return json(res, 200, { ok: true, ...live });
        }
        if (backgroundSessions === null) {
          return json(res, 404, { ok: false, error: 'background sessions are disabled' });
        }
        if (req.method === 'GET' && tail === '/jobs') {
          const active = url.searchParams.get('session') ?? '';
          const all = url.searchParams.get('all') === '1';
          adoptRunningJobsForSession(ctx, active);
          const auto = { enabled: backgroundSessions.autoCleanup, keep: backgroundSessions.autoCleanupKeep };
          const officialRetain = backgroundJobBridge?.retain ?? backgroundConfig(config).officialRetain;
          // `titles=0` skips the (sometimes slow) title lookup for callers that
          // only match commands, such as the sidebar's drawer bridge.
          const titles = { fetch: url.searchParams.get('titles') !== '0' };
          if (all) {
            return json(res, 200, await withSessionTitles(ctx, {
              ok: true,
              jobs: backgroundSessions.list(),
              autoCleanup: auto,
              officialRetain,
            }, titles));
          }
          return json(res, 200, await withSessionTitles(ctx, {
            ok: true,
            ...backgroundSessions.grouped(active),
            autoCleanup: auto,
            officialRetain,
          }, titles));
        }
        const logMatch = /^\/jobs\/([^/]+)\/log$/.exec(tail);
        if (req.method === 'GET' && logMatch !== null) {
          const offset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
          const limit = Number.parseInt(url.searchParams.get('limit') ?? '', 10) || undefined;
          const epochRaw = url.searchParams.get('epoch');
          const epoch = epochRaw === null || epochRaw === '' ? undefined : Number.parseInt(epochRaw, 10);
          const result = backgroundSessions.read(
            decodeURIComponent(logMatch[1]),
            offset,
            limit,
            Number.isFinite(epoch) ? epoch : undefined,
          );
          if (!result.ok) return json(res, 404, result);
          return json(res, 200, { ok: true, ...result });
        }
        // Conversation-card view: also answers for quick/silent jobs and for
        // jobs removed from the sidebar, keeping card data independent.
        const cardMatch = /^\/jobs\/([^/]+)\/card$/.exec(tail);
        if (req.method === 'GET' && cardMatch !== null) {
          const offsetRaw = url.searchParams.get('offset');
          const limitRaw = url.searchParams.get('limit');
          const epochRaw = url.searchParams.get('epoch');
          const offset = offsetRaw === null || offsetRaw === '' ? undefined : Number.parseInt(offsetRaw, 10);
          const limit = limitRaw === null || limitRaw === '' ? undefined : Number.parseInt(limitRaw, 10);
          const epoch = epochRaw === null || epochRaw === '' ? undefined : Number.parseInt(epochRaw, 10);
          const result = backgroundSessions.card(decodeURIComponent(cardMatch[1]), {
            offset: Number.isFinite(offset) ? offset : undefined,
            limit: Number.isFinite(limit) ? limit : undefined,
            epoch: Number.isFinite(epoch) ? epoch : undefined,
            tail: url.searchParams.get('tail') === '1',
            stateOnly: url.searchParams.get('state') === '1',
          });
          if (!result.ok) return json(res, 404, result);
          return json(res, 200, result);
        }
        const killMatch = /^\/jobs\/([^/]+)\/kill$/.exec(tail);
        if (req.method === 'POST' && killMatch !== null) {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body = {};
          try {
            body = await readJson(req);
          } catch {
            body = {};
          }
          const result = backgroundSessions.kill(decodeURIComponent(killMatch[1]), body?.reason, 'manual');
          if (!result.ok) return json(res, 404, result);
          return json(res, 200, result);
        }
        // Delete one STOPPED job (log included). Live jobs are refused.
        const removeMatch = /^\/jobs\/([^/]+)\/remove$/.exec(tail);
        if (req.method === 'POST' && removeMatch !== null) {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          const result = backgroundSessions.remove(decodeURIComponent(removeMatch[1]));
          if (!result.ok) return json(res, 400, result);
          return json(res, 200, result);
        }
        // Delete every STOPPED job (optionally scoped to one session).
        if (req.method === 'POST' && tail === '/jobs/cleanup') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body = {};
          try {
            body = await readJson(req);
          } catch {
            body = {};
          }
          const sessionId = typeof body?.session === 'string' && body.session.length > 0 ? body.session : undefined;
          // Also drop this plugin's finished records from the official job
          // registry first, while the manager still knows the registry ids
          // each finished record was registered under (including ids from an
          // earlier plugin lifetime), and mirror that removal into index.json.
          const cleared = backgroundJobBridge?.clearFinished?.(sessionId) ?? 0;
          const removed = backgroundSessions.removeStopped(sessionId);
          return json(res, 200, { ok: true, removed, cleared });
        }
        // Update the auto-cleanup policy at runtime.
        if (req.method === 'POST' && tail === '/jobs/auto-cleanup') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
            return json(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          let body = {};
          try {
            body = await readJson(req);
          } catch {
            body = {};
          }
          const applied = backgroundSessions.setAutoCleanup({ enabled: body?.enabled, keep: body?.keep });
          writeStore({ autoCleanup: applied.enabled, autoCleanupKeep: applied.keep });
          return json(res, 200, { ok: true, ...applied });
        }
        return json(res, 404, { ok: false, error: 'not found' });
      } catch (error) {
        return json(res, 500, { ok: false, error: String(error?.message ?? error) });
      }
    },
  });
  return () => {
    if (typeof dispose === 'function') dispose();
  };
}

/**
 * Build the sandbox/approval bridge for one Agent's background tools.
 *
 * The tools run inside the Agent's isolated shell scope, while the approval
 * service lives on the host context; both are probed by name through `get`
 * (and direct injected properties) so an undeclared optional service never
 * turns into a property-access throw. Missing shipped helpers keep
 * `canEscalate` false, which makes restricted-mode bg_start fail closed.
 * @param {object} inner - the Agent's isolated shell-scope context.
 * @param {object} outer - the plugin row context.
 * @param {object} modules - the shipped modules returned by {@link shipped}.
 * @returns {object} the deps.sandbox bridge consumed by buildBackgroundTools.
 */
/** Read an optional service from the first scope that exposes it. */
function optionalService(scopes, key) {
  for (const scope of scopes ?? []) {
    if (scope === undefined || scope === null) continue;
    try {
      const direct = scope[key];
      if (direct !== undefined && direct !== null) return direct;
    } catch {
      // Undeclared services throw on direct property access; try get().
    }
    try {
      const viaGet = typeof scope.get === 'function' ? scope.get(key) : undefined;
      if (viaGet !== undefined && viaGet !== null) return viaGet;
    } catch {
      // This scope cannot read the service; try the next one.
    }
  }
  return undefined;
}

function backgroundSandboxSupport(inner, outer, modules) {
  const getService = (key) => optionalService([inner, outer], key);
  const policyService = getService('sandboxPolicy');
  const canEscalate = typeof policyService?.resolve === 'function'
    && typeof modules?.validateEscalationArgs === 'function'
    && typeof modules?.approveEscalation === 'function';
  return {
    canEscalate,
    ...(typeof policyService?.resolve === 'function'
      ? {
        resolvePolicy: (exec) => policyService.resolve(
          exec?.agent === undefined ? {} : { session: exec.agent.session },
        ),
      }
      : {}),
    getApproval: () => getService('approval'),
    validateEscalationArgs: modules?.validateEscalationArgs,
    approveEscalation: modules?.approveEscalation,
  };
}

/** Plugin row name, used by the Loader and the settings page. */
export const name = 'shell-switch';
/** Services this row touches directly. */
export const inject = ['webServer', 'subprocess', 'sandbox', 'sandboxPolicy'];

/** Mount-time facts the settings page surfaces when a mount fails. */
const diagnostics = { tool: 'idle', attached: 0, restricted: 0, pending: 0, error: null, pwshError: null };
const attached = new WeakMap();
/** Every Agent currently mounted, so a selection change can re-filter tools. */
const liveAgents = new Set();
/** Per-Agent mounted shell tool, so a selection change can swap bash ↔ pwsh in place. */
const agentShellBindings = new WeakMap();
/** Agent → disposer of the `pwsh` deny filter this plugin installed. */
const pwshFilters = new WeakMap();

/**
 * Make exactly one shell tool visible for one Agent.
 *
 * One shell tool is mounted locally at a time: `bash` (this plugin's executor)
 * or the official `pwsh`, both running through the selected-shell executor.
 * The preset may also inherit its own `bash` / `pwsh`; depending on the
 * selection, hide the inherited tool of the other dialect so exactly one is
 * visible:
 *
 * - a bash-family shell (Git Bash, Niubash, MSYS2, WSL, ...): hide `pwsh`, so
 *   `bash` is the only shell tool and commands are bash;
 * - a PowerShell selection: hide `bash`, so the official `pwsh` tool is the
 *   only shell tool and commands are PowerShell, with its own params, sandbox
 *   facts and prompt guidance.
 *
 * The locally mounted tool is an own registration and is exempt from
 * `tools.restrict()`; this filter masks the preset's inherited tools that the
 * plugin did not mount. It is reapplied after every (re)mount so a Settings
 * change between bash and PowerShell leaves exactly one visible shell tool.
 * @param {object} agent - the Agent whose catalog is adjusted.
 * @param {boolean} [retry] - schedule a retry when the named tool is missing.
 */
function applyPwshPolicy(agent, retry = true, scope = undefined) {
  if (agent === null || agent === undefined || agent.ctx === undefined) return;
  // `restrict()` only masks inherited tools; the one shell tool this plugin
  // mounts locally stays visible. The deny filter belongs on the Agent scope,
  // where the preset's inherited `bash`/`pwsh` tools are visible.
  const target = agent.ctx;
  const existing = pwshFilters.get(agent);
  if (existing !== undefined) {
    try {
      existing();
    } catch {
      // already released
    }
    pwshFilters.delete(agent);
    diagnostics.restricted = Math.max(0, diagnostics.restricted - 1);
  }
  const powerShellSelected = wantPowerShellTool(String(agent?.id ?? ''));
  const hidden = powerShellSelected ? 'bash' : 'pwsh';
  try {
    const dispose = target.tools.restrict({ deny: [hidden] });
    pwshFilters.set(agent, dispose);
    diagnostics.restricted += 1;
    diagnostics.pwshError = null;
    diagnostics.pending = 0;
    debug('tool-filter', `deny=${hidden}`, agent.id ?? 'unknown');
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/unknown global tool/i.test(message)) {
      // The tools are still mounting; retry shortly rather than leave the
      // Agent with two shell tools.
      diagnostics.pending = (diagnostics.pending ?? 0) + 1;
      debug('tool-filter-pending', `deny=${hidden}`, agent.id ?? 'unknown');
      if (retry) {
        const timer = setTimeout(() => applyPwshPolicy(agent, false, scope), 1500);
        timer.unref?.();
      }
      return;
    }
    diagnostics.pwshError = message;
    debug('tool-filter-failed', message.slice(0, 300));
  }
}

/**
 * Should the official `pwsh` tool be the visible one?
 *
 * Decided from the resolved shell: a PowerShell choice is identified by the
 * entry it resolves to (its dialect). Before the first discovery the list is
 * empty, so the stored path is inspected instead — it names
 * `pwsh.exe`/`powershell.exe` exactly when the user picked a PowerShell.
 * @returns {boolean} true when PowerShell is selected.
 */
function wantPowerShellTool(sessionId = '') {
  try {
    // A conversation's own override wins; otherwise the stored global choice
    // is authoritative and always available: a PowerShell pick names a
    // `pwsh.exe`/`powershell.exe` path, a bash pick does not.
    const sessionSelected = readSessionSelection(sessionId);
    const chosen = sessionSelected ?? readSelection();
    if (chosen !== null) {
      const stored = discovery.shells.find(
        (shell) => shell.path.toLowerCase() === String(chosen.path).toLowerCase()
          && String(shell.distro ?? '') === String(chosen.distro ?? ''),
      );
      if (stored !== undefined) return isPowerShell(stored);
      if (sessionSelected === null || discovery.shells.length === 0) {
        return /[/\\](pwsh|powershell)\.exe$/i.test(String(chosen.path ?? ''));
      }
    }
    if (discovery.shells.length === 0) return false;
    const selected = resolveShell(executorConfig({}), discovery.shells, sessionId);
    return isPowerShell(selected.shell ?? {});
  } catch {
    return false;
  }
}

/** Filter tools from the Agent's inner shell scope, where they were mounted. */
function applyToolsFilter(agent, scope) {
  applyPwshPolicy(agent, true, scope);
}

/** Choose the single tool plugin for the selected dialect. */
function shellToolChoice(modules, wantPwsh) {
  return wantPwsh
    ? { tool: modules.toolPwsh, label: 'pwsh', config: { enableRunInBackground: false, promoteOnTimeout: false } }
    : { tool: modules.toolBash, label: 'bash', config: { enableRunInBackground: false } };
}

/** Mount the selected dialect's shell tool into one Agent's shell binding. */
async function mountAgentShellTool(agent, binding, wantPwsh) {
  const choice = shellToolChoice(binding.modules, wantPwsh);
  const toolFiber = binding.inner.plugin(choice.tool, choice.config);
  await Promise.resolve(toolFiber);
  binding.toolFiber = toolFiber;
  binding.toolIsPwsh = wantPwsh;
  binding.toolLabel = choice.label;
  diagnostics.tool = 'active';
  diagnostics.error = null;
  debug('tool-active', choice.label, agent.id ?? 'unknown');
}

/** Dispose the currently mounted shell tool before swapping dialects. */
async function unmountAgentShellTool(agent, binding) {
  const fiber = binding.toolFiber;
  binding.toolFiber = undefined;
  binding.toolIsPwsh = undefined;
  if (fiber === undefined) return;
  try {
    await fiber.dispose?.();
  } catch (error) {
    debug('tool-dispose-failed', agent.id ?? 'unknown', String(error?.stack ?? error));
  }
}

/** Re-filter every Agent: swap the mounted tool when the dialect changed. */
async function refilterTools() {
  await Promise.all([...liveAgents].map((agent) => remountAgentShellTool(agent)));
}

/** Swap one Agent's mounted shell tool to match the current selection. */
async function remountAgentShellTool(agent) {
  const binding = agentShellBindings.get(agent);
  if (binding === undefined) {
    applyPwshPolicy(agent);
    return;
  }
  const run = binding.switching.then(async () => {
    if (!liveAgents.has(agent) || agentShellBindings.get(agent) !== binding) return;
    const wantPwsh = wantPowerShellTool(String(agent.id ?? ''));
    if (binding.toolFiber !== undefined && binding.toolIsPwsh === wantPwsh) {
      applyPwshPolicy(agent);
      return;
    }
    await unmountAgentShellTool(agent, binding);
    try {
      await mountAgentShellTool(agent, binding, wantPwsh);
      debug('tool-switched', binding.toolLabel, agent.id ?? 'unknown');
    } catch (error) {
      const label = wantPwsh ? 'pwsh' : 'bash';
      diagnostics.tool = 'failed';
      diagnostics.error = `[${label}] ${String(error?.stack ?? error)}`;
      debug('tool-failed', label, diagnostics.error);
    }
    applyPwshPolicy(agent);
  });
  binding.switching = run.then(undefined, (error) => {
    debug('tool-switch-failed', agent.id ?? 'unknown', String(error?.stack ?? error));
  });
  await binding.switching;
}

/**
 * Re-align one Agent's mounted shell tool with the current selection.
 *
 * A selection usually changes through this plugin's Settings route, which
 * swaps the mounted tool right away (see refilterTools). It can also change
 * without us: shell-switch.json is edited by hand, a backup is copied over
 * it, or another DSH host shares the same home. Execution resolves the store
 * on every call, so a stale mount would offer `pwsh` while commands run in
 * bash (or the reverse) until the Host restarts. Comparing the two and
 * swapping only on a real mismatch keeps the offered tool and the shell that
 * runs commands in agreement; called before each step it is a plain
 * comparison when the two already agree.
 * @param {object} agent - a live Agent.
 */
async function reconcileShellTool(agent) {
  const binding = agentShellBindings.get(agent);
  if (binding === undefined || !liveAgents.has(agent)) return;
  let wantPwsh;
  try {
    wantPwsh = wantPowerShellTool(String(agent.id ?? ''));
  } catch {
    return;
  }
  if (binding.toolIsPwsh === wantPwsh) return;
  await remountAgentShellTool(agent);
}

/** Remove one Agent's tool deny filter, if this plugin installed it. */
function releasePwshPolicy(agent) {
  const dispose = pwshFilters.get(agent);
  if (dispose === undefined) return;
  pwshFilters.delete(agent);
  diagnostics.restricted = Math.max(0, diagnostics.restricted - 1);
  try {
    dispose?.();
  } catch {
    // Already released with the Agent's scope.
  }
}

/**
 * Give one Agent its own shell scope, executor, and shipped bash tool. The
 * tool is registered inside `agent.ctx`, where every preset tool lives; a
 * context-global registration would not be visible to a Session.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context.
 * @param {Record<string, unknown>} config - the row config.
 * @param {object} agent - the Agent being attached.
 */
function attachAgent(ctx, config, agent) {
  if (agent === null || agent === undefined || attached.has(agent) || agent.ctx === undefined) return;
  try {
    const branch = agent.ctx.isolate('shell');
    const fiber = branch.plugin({
      name: 'shell-switch-agent',
      inject: ['subprocess', 'sandbox', 'sandboxPolicy', 'tools', 'workingDirectory'],
      async apply(inner) {
        // Deferred here so creating an Agent costs nothing until it really needs
        // a shell tool; every call is memoized after the first Agent.
        //
        // One shell tool is mounted at a time (`bash` for a bash-family
        // selection, the official `pwsh` tool for PowerShell), and both run on
        // this plugin's executor. Switching in Settings swaps the mounted tool
        // in place and reapplies the visibility filter.
        const [Executor, modules] = await Promise.all([shellSwitchExecutor(), shipped()]);
        const executor = new Executor(inner, executorConfig(config));
        // The executor has no idea which Agent it serves (the shipped contract
        // does not pass one), but a promoted job is filed under the conversation
        // that ran the command, exactly like `bg_start` does.
        executor.ownerAgent = agent;
        // The approval service may live on the plugin's outer context; the
        // executor only receives the isolated Agent scope, so keep a lookup
        // scope for the one-shot ACL retry hint.
        executor.approvalScope = ctx;
        // Mirror the running command's output for the chat card. Both tool
        // names are accepted because a Settings change can swap the mounted
        // dialect while this Agent remains alive; both executors are ours.
        if (typeof inner.on === 'function') {
          const liveOwner = String(agent.id ?? '');
          inner.on('tools/pre-execute', (exec, next) => {
            try {
              if (isShellToolName(exec?.name)
                && typeof exec.arguments?.command === 'string') {
                foregroundLive.noteCall(liveOwner, exec.callId, exec.arguments.command);
                if (exec.name === 'bash') {
                  executor.rememberBashCall(liveOwner, exec.callId, exec.arguments.command);
                }
              }
            } catch {
              // Observation only: never disturb a tool call.
            }
            return next();
          });
          inner.on('tools/result', (exec) => {
            try {
              foregroundLive.dropCall(exec?.callId);
              executor.dropPendingCall(exec?.callId);
            } catch {
              // Observation only.
            }
          });
        }
        // Only one shell tool is mounted per Agent: the local registration
        // shadows any inherited preset tool of the same name, and the other
        // dialect is hidden by the scope filter. A selection change swaps this
        // fiber in place (see remountAgentShellTool), so the next model request
        // sees exactly the newly selected tool.
        //
        // `run_in_background` is disabled on both shell tools: background work
        // is provided by this plugin's detached `bg_*` tools (see below), which
        // register with the DSH job registry when the host has one. Without
        // this, PowerShell would expose a second background path invisible to
        // the sidebar and bg_* tools.
        const binding = {
          inner,
          modules,
          toolFiber: undefined,
          toolIsPwsh: undefined,
          toolLabel: '',
          switching: Promise.resolve(),
        };
        agentShellBindings.set(agent, binding);
        // Model-facing dialect note. The mounted `bash`/`pwsh` tool describes
        // bash / PowerShell 7, so a different dialect (zsh, ksh, POSIX sh, fish, cmd.exe, Nushell, or legacy PowerShell 5.1)
        // or Windows PowerShell 5.1 would otherwise be handed syntax it
        // rejects. The provider runs on every prompt assembly against the
        // selection in force, so a switch updates the note without remounting
        // the tool, and an empty string withdraws the section (plain bash or
        // PowerShell 7 adds nothing). A missing systemPrompt service only
        // drops the note — it must never block the shell tool itself.
        try {
          inner.plugin({
            name: 'shell-switch-guidance',
            inject: ['systemPrompt'],
            apply(guidance) {
              try {
                const base = guidance.systemPrompt.getSectionOrder('TOOL_BASH');
                guidance.systemPrompt.section({
                  name: DIALECT_SECTION_NAME,
                  order: (Number.isFinite(base) ? base : 1000) + 5,
                  text: () => {
                    try {
                      const decision = resolveShell(config, discovery.shells, String(agent.id ?? ''));
                      return shellGuidance(decision.shell);
                    } catch {
                      return '';
                    }
                  },
                  interpolate: false,
                  retirement: 'The selected shell dialect note no longer applies.',
                });
              } catch (error) {
                debug('guidance-failed', String(error?.message ?? error));
              }
            },
          });
        } catch (error) {
          debug('guidance-failed', String(error?.message ?? error));
        }
        // Fill the discovery cache the note reads from, so the first prompt of
        // an Agent attached before the settings page was opened already knows
        // the dialect.
        void discoverShells().catch((error) => debug('guidance-discover-failed', String(error?.message ?? error)));
        const mounted = [];
        const initialWantPwsh = wantPowerShellTool(String(agent.id ?? ''));
        const initialTool = (async () => {
          try {
            await mountAgentShellTool(agent, binding, initialWantPwsh);
          } catch (error) {
            const label = initialWantPwsh ? 'pwsh' : 'bash';
            diagnostics.tool = 'failed';
            diagnostics.error = `[${label}] ${String(error?.stack ?? error)}`;
            debug('tool-failed', label, diagnostics.error);
          }
          applyPwshPolicy(agent);
        })();
        binding.switching = initialTool.catch((error) => {
          debug('tool-initial-failed', String(error?.stack ?? error));
        });
        mounted.push(binding.switching);
        // Mount the background tools beside whichever shell tool this selection
        // uses: they work for bash, WSL and PowerShell alike (the resolver picks
        // the dialect), and run detached processes that outlive the call.
        if (backgroundSessions !== null && backgroundConfig(config).enabled) {
          const kit = await toolKit();
          // Background jobs use the same trusted DSH_* snapshot as foreground
          // shell calls. ctx.shellEnv is optional (DSH 0.2.x has no registry)
          // and ctx.get() is the safe optional read on a cordis Proxy.
          const collectBackgroundDshEnv = (exec) => {
            try {
              const service = ctx.get?.('shellEnv');
              if (service === undefined || typeof service.collect !== 'function') return {};
              try {
                return service.collect(exec ?? {});
              } catch {
                // Synthetic/partial executions may lack agent.session.header;
                // the tool-independent facts (DSH_HOME, etc.) still apply.
                return service.collect({});
              }
            } catch {
              return {};
            }
          };
          const bgDefs = buildBackgroundTools({
            sessions: backgroundSessions,
            resolve: ({ cwd, command, exec }) => resolveShellArgv(config, command, cwd, collectBackgroundDshEnv(exec), String(exec?.agent?.id ?? '')),
            // Default the working directory to the Agent's session workspace,
            // exactly as the `bash` tool does, so a relative command behaves
            // the same in the foreground and the background.
            sessionCwd: (agent, signal) => inner.workingDirectory.ensure(agent, signal),
            jobRegistry: () => backgroundJobBridge,
            // bg_start is refused in restricted sandbox modes unless the user
            // approves one unconfined background run through this bridge.
            sandbox: backgroundSandboxSupport(inner, ctx, modules),
            debug: (...parts) => debug('bg-tool', ...parts),
            defineTool: kit.defineTool,
            ToolArgsError: kit.ToolArgsError,
          });
          for (const def of bgDefs) {
            // A plugin reload can attach a new fiber before the old agent
            // fiber's tool registrations finish disposing. Keep the tools the
            // scope already has rather than throwing "already registered" and
            // aborting the rest of this attach; the jobs API's adoption pass
            // still brings any live jobs they start into the official panel.
            let alreadyRegistered = false;
            try {
              alreadyRegistered = typeof inner.tools.get === 'function'
                && inner.tools.get(def.name, agent) !== undefined;
            } catch {
              // An unavailable registry just falls through to register().
            }
            if (alreadyRegistered) continue;
            try {
              const reg = inner.tools.register(def);
              mounted.push(Promise.resolve(reg).then(
                () => debug('bg-tool-active', def.name, agent.id ?? 'unknown'),
                (error) => debug('bg-tool-failed', def.name, String(error?.stack ?? error)),
              ));
            } catch (error) {
              debug('bg-tool-failed', def.name, String(error?.stack ?? error));
            }
          }
        }
        // Only now can a filter name both tools, so the visible one is chosen
        // once the mounts settle rather than at Agent creation. The mount
        // itself is awaited by the fiber, so the filter runs just after this
        // apply returns.
        await Promise.all(mounted);
        // Jobs that outlived a host restart (or a plugin reload) are re-filed
        // under this conversation as soon as its Agent is back. A failure here
        // must never keep the shell tools from mounting.
        try {
          backgroundJobBridge?.adoptOwner(agent);
        } catch (error) {
          debug('bg-adopt-failed', String(error?.stack ?? error));
        }
      },
    });
    attached.set(agent, fiber);
    liveAgents.add(agent);
    diagnostics.attached += 1;
  } catch (error) {
    diagnostics.tool = 'threw';
    diagnostics.error = String(error?.stack ?? error);
    debug('attach-threw', diagnostics.error);
  }
}

/** Drop one Agent's scope, executor, and tool. */
function detachAgent(agent) {
  // Closing the conversation drops its in-memory shell override, so a future
  // visit follows the global selection again (same as a Host reload).
  const detachedSession = String(agent?.id ?? '');
  if (detachedSession.length > 0) sessionSelections.clear(detachedSession);
  // Tell the registry bridge the owner is going away. Its teardown hook will
  // settle the registry record without killing the detached process.
  try {
    backgroundJobBridge?.ownerDetached(String(agent?.id ?? ''));
  } catch {
    // best effort; registry teardown still reaches the bridge's cancel().
  }
  releasePwshPolicy(agent);
  liveAgents.delete(agent);
  agentShellBindings.delete(agent);
  const fiber = attached.get(agent);
  if (fiber === undefined) return undefined;
  attached.delete(agent);
  diagnostics.attached = Math.max(0, diagnostics.attached - 1);
  try {
    return fiber?.dispose?.();
  } catch {
    // The Agent's own teardown already released it.
    return undefined;
  }
}

/**
 * DSH 0.3's `ctx.shellEnv` registry: expose the shell chosen in the selector
 * to every model shell call as trusted DSH_* facts. The service is optional:
 * ctx.inject runs the callback only when the host provides it (0.2.x hosts do
 * not), so the plugin keeps loading without it.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context.
 * @param {Record<string, unknown>} config - the validated row config.
 */
function registerShellEnvFacts(ctx, config) {
  ctx.inject(['shellEnv'], (serviceCtx) => {
    serviceCtx.effect(() => {
      const service = serviceCtx.shellEnv ?? serviceCtx.get?.('shellEnv');
      if (service === undefined || typeof service.register !== 'function') return () => {};
      return service.register({
        name: 'dsh-shell-switch',
        variables: {
          DSH_SHELL_SWITCH_SHELL: { description: 'Display name of the shell chosen in dsh-shell-switch.' },
          DSH_SHELL_SWITCH_SHELL_PATH: { description: 'Executable path of the shell chosen in dsh-shell-switch.' },
        },
        resolve: (execution) => {
          try {
            const sessionId = String(execution?.agent?.id ?? '');
            const known = discovery.shells.length > 0 ? discovery.shells : lastDiscoveredShells;
            const chosen = resolveShell(config, known, sessionId).shell;
            if (chosen !== undefined) return shellSwitchEnvFacts(chosen);
            // A call racing the first discovery still sees the stored choice.
            const saved = readSessionSelection(sessionId) ?? readSelection();
            if (saved !== null) return shellSwitchEnvFacts({ path: saved.path });
            const configured = String(valueOf(config?.shellPath, '') ?? '');
            if (configured.length > 0) return shellSwitchEnvFacts({ path: configured });
            return {};
          } catch {
            return {};
          }
        },
      });
    }, 'dsh-shell-switch: shellEnv contributor');
  });
}

/**
 * Mount the settings API and give every Agent (existing and future) its own
 * configurable bash tool.
 * @param {import('@deepseek-ai/cordis').Context} ctx - the plugin context.
 * @param {Record<string, unknown>} config - the validated row config.
 */
export function apply(ctx, config) {
  // Capture the embedded-Niubash options and, on a platform that ships one,
  // start a one-shot background install so the first visit finds it ready.
  // (Windows is enabled by default; Linux/macOS default off — they have bash.)
  {
    const raw = valueOf(config?.embedded, undefined);
    const inner = raw !== null && typeof raw === 'object' ? raw : {};
    embeddedOptions = {
      enabled: valueOf(inner.enabled, isWin) !== false,
      autoInstall: valueOf(inner.autoInstall, true) !== false,
      baseUrl: String(valueOf(inner.baseUrl, '') ?? ''),
      releasesApi: String(valueOf(inner.releasesApi, '') ?? ''),
      checkOnStartup: valueOf(inner.checkOnStartup, true) !== false,
    };
    const anyInstalled = embeddedInstalled();
    if (anyInstalled) {
      const cleanupTimer = setTimeout(() => {
        try {
          const removed = cleanupOldEmbeddedVersions(1);
          if (removed > 0) debug('embedded-cleanup', `removed ${removed} old version(s)`);
        } catch (error) {
          debug('embedded-cleanup-failed', String(error?.message ?? error));
        }
      }, 1500);
      cleanupTimer.unref?.();
    }
    if (embeddedOptions.enabled && embeddedOptions.autoInstall && !anyInstalled && embeddedAssetFor() !== undefined) {
      const timer = setTimeout(() => {
        const job = beginEmbeddedJob('install');
        if (job === null) return;
        let result;
        const sourceSetting = normalizeEmbeddedSource(readStore().embeddedSource);
        const overrides = { baseUrl: embeddedOptions.baseUrl, releasesApi: embeddedOptions.releasesApi };
        void installEmbedded({
          source: sourceSetting,
          overrides,
          timeoutMs: embeddedLookupTimeoutMs(),
          debug: (...p) => debug('embedded', ...p),
          signal: job.controller.signal,
          onEvent: noteEmbeddedProgress,
        })
          .then((r) => {
            result = job.cancelling && r.ok !== true
              ? { ok: false, cancelled: true, error: 'cancelled' }
              : r;
            if (r.ok) {
              embeddedRememberSource(r.source);
              discovery = { at: 0, shells: [] };
              debug('embedded-installed', r.path ?? '');
              migrateEmbeddedSelectionToActive();
            } else if (!r.skipped) {
              debug('embedded-install-failed', r.error ?? '');
            }
          })
          .catch(() => {})
          .finally(() => finishEmbeddedJob(job, result ?? { ok: false, error: 'install aborted' }));
      }, 2500);
      timer.unref?.();
    }
    // Online update check at startup: PROMPT ONLY. It records the result (so the
    // Settings panel shows "update available") but never downloads or switches
    // anything — the user must click Update. Runs after the install above so a
    // fresh install is checked once, and is deliberately delayed + non-blocking.
    if (embeddedOptions.enabled && embeddedOptions.checkOnStartup && embeddedAssetFor() !== undefined) {
      const checkTimer = setTimeout(() => {
        void checkUpdate({
          apiBases: embeddedCandidates().map((candidate) => candidate.releasesApi),
          timeoutMs: embeddedLookupTimeoutMs(),
        })
          .then((r) => {
            embeddedUpdateState = { ...r, at: Date.now() };
            debug('embedded-check', r.status, r.current ?? '', r.latest ?? '');
          })
          .catch(() => {});
      }, anyInstalled ? 4000 : 12000);
      checkTimer.unref?.();
    }
  }
  // Create the shared background manager once, before any Agent attaches so
  // their `bg_*` tools have a live sessions store to register against. It is
  // disposed (sweep timer only; jobs keep running) with this row's fiber.
  ctx.effect(() => {
    const bg = backgroundConfig(config);
    if (!bg.enabled) return () => {};
    backgroundSessions = new BackgroundSessions({
      maxLogBytes: bg.maxLogBytes,
      maxJobs: bg.maxJobs,
      autoCleanup: bg.autoCleanup,
      autoCleanupKeep: bg.autoCleanupKeep,
      quickSuccessMs: bg.quickSuccessSeconds * 1000,
      debug: (...parts) => debug('bg', ...parts),
    });
    return () => {
      try {
        backgroundSessions?.dispose();
      } catch {
        // ignore
      }
      backgroundSessions = null;
    };
  }, 'dsh-shell-switch: background sessions');
  // DSH's official job registry is optional: on a host that has it (the Web
  // app loads dsh-jobs-local), register every bg_start job there as well, so
  // the conversation panel, job_output, job_kill, completion notices, and the
  // stop button all work on the same task. On an older/minimal host the
  // detached manager and its own tools keep working unchanged.
  ctx.inject(['jobs'], (jobsCtx) => {
    jobsCtx.effect(() => {
      if (backgroundSessions === null) return () => {};
      const jobs = jobsCtx.jobs ?? jobsCtx.get?.('jobs');
      if (jobs === undefined || typeof jobs.start !== 'function') return () => {};
      const bridge = new BackgroundJobBridge({
        sessions: backgroundSessions,
        jobs,
        retain: backgroundConfig(config).officialRetain,
        debug: (...parts) => debug('job-registry', ...parts),
      });
      backgroundJobBridge = bridge;
      try {
        for (const agent of ctx.get('agents')?.list?.() ?? []) bridge.adoptOwner(agent);
        for (const agent of liveAgents) bridge.adoptOwner(agent);
      } catch (error) {
        debug('job-registry-adopt-failed', String(error?.stack ?? error));
      }
      debug('attached');
      return () => {
        if (backgroundJobBridge === bridge) backgroundJobBridge = null;
        bridge.dispose();
      };
    }, 'dsh-shell-switch: official job registry');
  });
  ctx.effect(() => {
    const agents = ctx.get('agents');
    for (const agent of agents?.list?.() ?? []) attachAgent(ctx, config, agent);
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      attachAgent(ctx, config, agent);
    });
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      void Promise.resolve().then(() => detachAgent(agent)).catch((error) => {
        debug('detach-failed', String(error?.stack ?? error));
      });
    });
    // The stored choice can also change without going through this plugin's
    // Settings route (a hand-edited shell-switch.json, a restored backup, or
    // another DSH host sharing the same home). Re-check the mounted tool right
    // before every model step: this waterfall is awaited before the step
    // captures its tool list, so a mismatch is swapped in time for the very
    // request that would otherwise offer a tool for the wrong dialect.
    const offPreStep = ctx.on('agent/pre-step', async ({ agent }, next) => {
      try {
        await reconcileShellTool(agent);
      } catch (error) {
        debug('tool-reconcile-failed', agent?.id ?? 'unknown', String(error?.stack ?? error));
      }
      return next();
    });
    return async () => {
      try {
        offCreated?.();
      } catch {
        // already disposed
      }
      try {
        offDisposed?.();
      } catch {
        // already disposed
      }
      try {
        offPreStep?.();
      } catch {
        // already disposed
      }
      // Tool registrations are released asynchronously by the agent fibers.
      // Wait for them before this plugin instance finishes unloading, so a
      // reload's new instance sees the names free and mounts fresh bg_* tools
      // instead of skipping them while the old fibers tear down.
      await Promise.all([...attached.keys()].map(async (agent) => {
        try {
          await detachAgent(agent);
        } catch (error) {
          debug('detach-failed', String(error?.stack ?? error));
        }
      }));
    };
  }, 'dsh-shell-switch: per-agent bash tool');
  ctx.effect(() => registerRoutes(ctx, config), 'dsh-shell-switch: settings API');
  registerShellEnvFacts(ctx, config);
  registerTroubleshootingSkill(ctx, { debug });
  // Optional better-sidebar / official-terminal integration. The controller is
  // decorated in memory only: no other plugin's files or Config are changed.
  ctx.inject(['terminalController'], (serviceCtx) => {
    serviceCtx.effect(() => {
      const controller = serviceCtx.terminalController ?? serviceCtx.get?.('terminalController');
      if (typeof controller?.shells !== 'function' || typeof controller?.create !== 'function') return () => {};
      const restore = installTerminalIntegration(controller, {
        discover: () => discoverShells(false),
        current: async (sessionId) => resolveShell(config, await discoverShells(false), sessionId).shell,
        following: () => readStore().followTerminal !== false,
      });
      terminalControllerIntegrated = true;
      debug('terminal-controller-integrated');
      return () => {
        terminalControllerIntegrated = false;
        try { restore(); } catch { /* best effort during teardown */ }
      };
    }, 'dsh-shell-switch: terminal controller integration');
  });
  // Warm the probe caches at mount so the first visit to the Settings page is
  // answered from memory instead of spawning anything. Every step below is
  // asynchronous — a synchronous probe here would freeze the whole host (and
  // with it the page that is waiting to be served) for the duration.
  ctx.effect(() => {
    let cancelled = false;
    void ensureRegistryScan();
    const timer = setTimeout(() => {
      if (cancelled) return;
      void (async () => {
        try {
          const shells = await discoverShells(true);
          if (cancelled) return;
          // Whether each distro can run bash at all. A stopped one boots its VM
          // for this (4.7 s measured), which is exactly why it happens here and
          // not on a request.
          for (const distro of wslDistros()) {
            if (cancelled) return;
            await probeDistroBash(distro);
          }
          for (const shell of shells) {
            if (cancelled) return;
            if (shell.compatible) await probeVersion(shell);
          }
          if (cancelled) return;
          // Drop the cached list so the page's next read reflects the probes.
          discovery = { at: 0, shells: [] };
        } catch {
          // best effort
        }
      })();
    }, 1500);
    timer.unref?.();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, 'dsh-shell-switch: shell cache warm-up');
  debug('row-apply');
}
