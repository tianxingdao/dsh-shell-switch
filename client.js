window.__ModuleLoader__.load({
  id: 'dsh-shell-switch',
  factory(require) {
    const React = require('react');
    const ReactDOM = require('react-dom');
    // Only needed for the official-panel fullscreen log; an older host without
    // the client entry keeps the plugin and its sidebar working unchanged.
    let ReactDOMClient = null;
    try { ReactDOMClient = require('react-dom/client'); } catch { /* optional */ }
    const h = React.createElement;
    const NS = 'settings.shell-switch';
    /** The id of the sidebar tab that shows this plugin's background jobs. */
    const JOBS_TAB_ID = 'dsh-shell-switch:jobs';
    /** The status filters the sidebar's jobs tab can open with. */
    const BG_DEFAULT_FILTERS = new Set(['all', 'running', 'failed']);
    const normalizeJobFilter = (value) => (BG_DEFAULT_FILTERS.has(value) ? value : 'all');
    /** Built-in Niubash download sources; auto races both and remembers the fastest. */
    const EMBEDDED_SOURCES = new Set(['auto', 'github', 'ghproxy']);
    const normalizeEmbeddedSource = (value) => (EMBEDDED_SOURCES.has(value) ? value : 'auto');

    // Optional integration presence is reactive: better-sidebar may load after
    // this settings page is already mounted.
    let betterSidebarPresent = false;
    /** The optional dsh-better-sidebar service once it is mounted. */
    let betterSidebarService = null;
    /**
     * Finished background jobs fed into the official session panel. Keyed by
     * every registry id the job used, so the panel enhancement recognizes rows
     * from earlier registrations too. Values are `{ sessionId, job }`.
     */
    const officialHistoryLookup = new Map();
    const presenceListeners = new Set();
    let terminalService;
    const setBetterSidebarPresent = (value) => {
      betterSidebarPresent = value;
      for (const listener of presenceListeners) listener();
    };
    function useBetterSidebarPresent() {
      const [present, setPresent] = React.useState(betterSidebarPresent);
      React.useEffect(() => {
        const listener = () => setPresent(betterSidebarPresent);
        presenceListeners.add(listener);
        return () => presenceListeners.delete(listener);
      }, []);
      return present;
    }
    /**
     * Open this plugin's section in the DSH Settings dialog from outside it.
     * The Settings shell has no public navigation service, and its notice slot
     * is a single slot already owned by the account plugin, so this drives the
     * same Settings trigger and section-nav buttons a user would click.
     */
    function openShellSettings(t) {
      const selectSection = () => {
        const dialog = document.querySelector('[data-shortcut-modal="settings"]');
        if (dialog === null) return false;
        const label = t('nav');
        const buttons = Array.from(dialog.querySelectorAll('nav button'));
        const target = buttons.find((button) => (button.textContent ?? '').trim() === label);
        if (!(target instanceof HTMLElement)) return false;
        target.click();
        return true;
      };
      const isVisible = (element) => element instanceof HTMLElement
        && !element.disabled
        && element.offsetParent !== null;
      /** The settings entry inside an open account menu (0.3.x moves it there). */
      const settingsMenuItem = () => Array.from(document.querySelectorAll('[role="menu"] button[role="menuitem"]'))
        .find((button) => button.querySelector('use[href="#dsw-icon-settings-outline-regular"]') !== null
          || /^(Control|Meta)\+Alt\+,$/i.test((button.getAttribute('aria-keyshortcuts') ?? '').trim()));
      if (selectSection()) return;
      if (document.querySelector('[data-shortcut-modal="settings"]') === null) {
        const triggers = Array.from(document.querySelectorAll('button[aria-haspopup="dialog"][aria-expanded]'));
        const visible = triggers.filter(isVisible);
        const trigger = visible.find((button) => button.hasAttribute('aria-keyshortcuts'))
          ?? visible.find((button) => /^(设置|settings|設定|einstellungen|réglages|configuración|настройки)$/i
            .test((button.getAttribute('aria-label') ?? '').trim()));
        if (trigger instanceof HTMLElement) trigger.click();
        else {
          // DSH 0.3 makes the settings launcher an account-menu item instead of
          // a dialog trigger. Open that menu first; the poll below finds the
          // item by its icon, shortcut or label and clicks it.
          const menus = Array.from(document.querySelectorAll('button[aria-haspopup="menu"][aria-expanded="false"]'));
          const accountTrigger = menus.filter(isVisible)
            .find((button) => button.querySelector('use[href="#dsw-icon-ellipsis-outline-medium"]') !== null)
            ?? menus.filter(isVisible)
              .find((button) => /账号|账户|account|更多|more/i.test((button.getAttribute('aria-label') ?? '').trim()));
          if (accountTrigger instanceof HTMLElement) accountTrigger.click();
          else {
            // Last resort for a launcher this script cannot see: press the
            // default settings shortcut through the app's own key handler.
            for (const [ctrlKey, metaKey] of [[true, false], [false, true]]) {
              const event = new KeyboardEvent('keydown', {
                key: ',',
                code: 'Comma',
                ctrlKey,
                metaKey,
                altKey: true,
                bubbles: true,
                cancelable: true,
              });
              (document.activeElement ?? document.body).dispatchEvent(event);
            }
          }
        }
      }
      let tries = 0;
      const timer = window.setInterval(() => {
        tries += 1;
        if (selectSection()) {
          window.clearInterval(timer);
          return;
        }
        const item = settingsMenuItem();
        if (item !== undefined) item.click();
        if (tries >= 20) window.clearInterval(timer);
      }, 50);
    }
    /** Keep the terminal client's remembered default aligned when following. */
    function syncTerminalPreference(state) {
      const path = state?.terminal?.selectedPath;
      if (state?.terminal?.follow === true && typeof path === 'string' && path.length > 0) {
        try { terminalService?.selectShell?.(path); } catch { /* optional integration */ }
      }
    }

    /** Where this browser keeps the last shell list it rendered. */
    const STATE_CACHE_KEY = 'dsh-shell-switch.state.v1';
    /** A cached list older than this is not worth painting. */
    const STATE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

    /**
     * The shell state this browser rendered last time, or null.
     *
     * The host probes lazily (a cold WSL distro costs seconds), so a fresh page
     * would otherwise start from an empty screen. Reusing the previous answer
     * makes the visited page open with the list already on screen; the live
     * reply replaces it as soon as it arrives.
     * @returns {Record<string, unknown> | null} a previous state payload.
     */
    function readStateCache() {
      try {
        if (typeof localStorage === 'undefined') return null;
        const raw = localStorage.getItem(STATE_CACHE_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object') return null;
        if (!Number.isFinite(parsed.at) || Date.now() - parsed.at > STATE_CACHE_MAX_AGE_MS) return null;
        const cached = parsed.state;
        if (cached === null || typeof cached !== 'object' || !Array.isArray(cached.shells)) return null;
        return cached;
      } catch {
        return null;
      }
    }

    /**
     * Remember one state payload for the next visit (best effort — private mode
     * and a full quota simply skip it).
     * @param {Record<string, unknown>} state - the payload just rendered.
     * @returns {void}
     */
    function writeStateCache(state) {
      try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(STATE_CACHE_KEY, JSON.stringify({ at: Date.now(), state }));
      } catch {
        // Not being able to cache only costs one slow first paint.
      }
    }

    // The settings page and the composer switch are two views of one setting.
    // Without a broadcast the composer switch cannot come back after being
    // hidden: while hidden it renders nothing, so nothing there would ever ask
    // the host again, and the checkbox in Settings would look broken.
    const stateSubscribers = new Set();

    function publishState(state) {
      writeStateCache(state);
      for (const notify of [...stateSubscribers]) {
        try {
          notify(state);
        } catch {
          // One dead subscriber must not stop the rest from updating.
        }
      }
    }

    /** Follow the shared state: re-render whenever any view publishes a reply. */
    function useStateSubscription(setState) {
      React.useEffect(() => {
        stateSubscribers.add(setState);
        // A write may have landed while this view was unmounted.
        const cached = readStateCache();
        if (cached !== null) setState(cached);
        const onStorage = (event) => {
          if (event.key !== STATE_CACHE_KEY) return;
          const next = readStateCache();
          if (next !== null) setState(next);
        };
        // Another tab or window can flip the same preference.
        window.addEventListener('storage', onStorage);
        return () => {
          stateSubscribers.delete(setState);
          window.removeEventListener('storage', onStorage);
        };
      }, [setState]);
    }

    /** English copy for the Shell selector page. */
    const en = {
      shellPageTitle: 'Shell selector (dsh-shell-switch)',
      shellPageHint: 'dsh-shell-switch supplies the bash tool on this host: choose the default shell for all conversations here. The switch in a conversation box changes only that conversation.',
      limitsNote: 'and the Command timeout / Per-stream output cap on the Plugins → Terminal page belong to the official terminal executor only — this plugin has its own timeoutMs / maxOutputBytes.',
      notesTitle: 'Plugin info',
      infoMore: 'More information',
      caveatJoin: ' ',
      detailsTitle: 'Status details',
      groupShell: 'Shell',
      groupBehavior: 'Behaviour',
      embActions: 'Install and update',
      nav: 'Shell',
      title: 'Shell selector',
      shell: 'Shell choice',
      compatible: 'Bash series',
      powershell: 'PowerShell series',
      nonNative: 'Other shells',
      syntaxTagFish: 'fish syntax',
      syntaxTagCmd: 'cmd syntax',
      syntaxTagNu: 'Nushell syntax',
      syntaxTagOther: 'own syntax',
      other: 'Detected, not selectable (incompatible syntax)',
      detected: 'Detected shells',
      effective: 'In effect now',
      selected: 'Saved choice',
      path: 'path',
      reason: 'Reason',
      sandboxHint: 'Commands still run under the session file policy and this page never changes the sandbox;',
      refresh: 'Rescan',
      advTitle: 'Advanced settings for this shell',
      advToggle: 'Advanced',
      advExpand: 'Configure',
      advCollapse: 'Collapse',
      advHint: 'Applies to every command this shell runs — foreground and background alike. Other shells keep their own.',
      advLabel: 'Display name',
      advLabelPlaceholder: 'e.g. JDK 17 bash (empty: the detected name)',
      advHidden: 'Hide this entry from the picker',
      advArgs: 'Extra arguments (one per line)',
      advArgsPlaceholder: '--noprofile\n--norc',
      advEnv: 'Extra environment (KEY=VALUE, one per line)',
      advEnvPlaceholder: 'MSYS=winsymlinks:nativestrict',
      advPath: 'PATH prefixes (one directory per line)',
      advHiddenTag: 'hidden',
      advPathPlaceholder: 'C:\\tools\\bin',
      advSave: 'Save advanced',
      advClear: 'Clear',
      advSaved: 'Advanced settings saved.',
      advIgnored: 'ignored (no KEY=VALUE): ',
      composerTitle: 'Command shell',
      composerHeader: 'Shell switch',
      composerHeaderSession: 'Shell switch · this conversation',
      composerSession: 'this conversation',
      composerNone: 'Auto',
      composerFollowGlobal: 'Follow global setting',
      composerHide: 'Hide from this box',
      composerHideHint: 'Bring it back from Settings → Shell.',
      composerPickerToggle: 'Show the shell switch in the composer',
      composerPickerSaved: 'Composer shell switch updated.',
      save: 'Save',
      reset: 'Use default',
      saved: 'Saved. The next bash command uses this shell.',
      resetDone: 'Reset to the deployment default.',
      terminalFollow: 'New sidebar terminals follow this shell selection (dsh-better-sidebar)',
      terminalFollowSaved: 'Terminal following preference saved.',
      terminalFollowFailed: 'Could not save the terminal preference',
      bgDefaultFilterSaved: 'Default sidebar job filter saved.',
      manualAdd: 'Add manually',
      manualCancel: 'Cancel',
      manualPlaceholder: 'e.g. D:\\tools\\git\\bin\\bash.exe',
      manualUse: 'Add this path',
      manualGroup: 'Manually added',
      manualTag: 'manual',
      manualRemove: 'Remove',
      added: 'Added to the list. Pick it in the dropdown above, then Save.',
      removed: 'Removed.',
      addFailed: 'Could not add the path',
      loading: 'Detecting local shells…',
      empty: 'No shell detected on this machine.',
      incompatible: 'not bash-compatible',
      saveFailed: 'The change was not accepted',
      loadFailed: 'Could not read the shell list',
      settingsFile: 'Saved in',
      pwshHiddenNote: 'on Windows the shipped pwsh tool stays hidden from every Agent while this plugin is active (disable or remove it to bring it back),',
      embGroup: 'Built-in bash (bundled)',
      embTitle: 'Built-in Niubash',
      embHide: 'Hide',
      embShow: 'Show built-in Niubash',
      embHideSaved: 'Built-in Niubash section hidden.',
      embSource: 'Download source',
      embSourceAuto: 'Automatic (fastest source)',
      embSourceGithub: 'GitHub (official)',
      embSourceGhproxy: 'China mirror (gh-proxy.com)',
      embSourceHint: 'Automatic speeds up both GitHub and the China mirror before the first download, then remembers the faster one as the default source. You can also pin a source. The China mirror goes through the third-party gh-proxy.com service for update checks, the release archive and its checksum file; a custom embedded.baseUrl or embedded.releasesApi in the plugin config takes precedence.',
      embSourceSaved: 'Download source updated',
      embStateInstalled: 'Installed',
      embCurrentVersion: 'Current version',
      embStateMissing: 'Not installed',
      embNeedsUpgrade: 'This built-in version is below the recommended minimum {min}; use "Check for updates" to upgrade. Official niubash issues warn that versions below it may delete directory contents.',
      embExplain: 'The bash bundled with this plugin — Windows needs no separate Bash install. A fresh install downloads the latest Niubash release (falling back to the pinned baseline when the check fails). Linux/macOS already ship bash, so this item is optional.',
      embInstall: 'Download built-in bash',
      embRemove: 'Remove built-in bash',
      embWorking: 'Working…',
      embStop: 'Stop download',
      embStopping: 'Stopping…',
      embStopped: 'Download stopped.',
      embInstalled: 'Built-in bash installed',
      embRemoved: 'Built-in bash removed',
      embFailed: 'Built-in bash action failed',
      embProgressChecking: 'Checking the latest release…',
      embProgressProbe: 'Testing download sources…',
      embProgressDownload: 'Downloading…',
      embProgressVerify: 'Verifying SHA256…',
      embProgressExtract: 'Extracting…',
      embProgressHealth: 'Running self-check…',
      embProgressDone: 'Finishing…',
      embNotInstalled: 'not installed',
      embCheck: 'Check for updates',
      embChecking: 'Checking…',
      embCheckingNotice: 'Checking for updates…',
      embUpToDate: 'Up to date',
      embLatestSuffix: ' (latest)',
      embUpdate: 'Update',
      embUpdating: 'Updating…',
      embRollback: 'Roll back',
      embRollingBack: 'Rolling back…',
      embUnknown: 'Check failed (retry)',
      embLatest: 'latest',
      embCurrent: 'current',
      embUpdated: 'Built-in bash updated',
      embRolledBack: 'Rolled back',
      embVersion: 'Version',
      // Background jobs tab (better-sidebar).
      bgNav: 'Background jobs',
      bgDescription: 'Persistent background processes started by the shell',
      bgDetail: 'Details',
      bgDrawerJump: 'More',
      bgDrawerJumpTitle: 'More: switch to the background jobs tab',
      bgViewLog: 'View',
      bgViewLogTitle: 'View the full log',
      bgOfficialCleanupConfirm: 'Clear finished background jobs in this conversation? Running jobs are kept.',
      bgOfficialCleanupCancel: 'Cancel',
      bgOfficialCleanupOk: 'Clear',
      bgOpenSidebar: 'Open background jobs in the sidebar',
      bgThis: 'This conversation',
      bgAll: 'All conversations',
      bgRefresh: 'Refresh',
      bgRunning: 'running',
      bgEnded: 'finished',
      bgEndManual: 'stopped manually',
      bgEndCall: 'stopped by tool call',
      bgEndNormal: 'exited normally',
      bgEndFailed: 'failed',
      bgExitCode: 'exit {n}',
      bgOrphan: 'detached',
      bgPromoted: 'took over on timeout',
      bgApprovedUnconfined: 'user-approved unconfined',
      sessionUnconfined: 'unconfined this session',
      bgJobId: 'job id',
      bgStopping: 'stopping',
      bgDurationSeconds: '{seconds}s',
      bgDurationMinutes: '{minutes}m {seconds}s',
      bgDurationHours: '{hours}h {minutes}m',
      bgEmpty: 'No background jobs yet.',
      bgEmptySession: 'No background jobs in this conversation.',
      bgKill: 'Stop',
      bgKilling: 'Stopping…',
      bgOpenLog: 'Log',
      bgCloseLog: 'Hide log',
      bgLoadingLog: 'Loading…',
      bgLogEmpty: 'No output.',
      bgOtherSessions: 'Other conversations',
      bgNoOwner: 'No owner',
      bgJump: 'Open conversation',
      bgExpandAll: 'Expand all',
      bgCollapseAll: 'Collapse all',
      bgFilterAll: 'All',
      bgFilterRunning: 'Running',
      bgFilterFailed: 'Failed',
      bgFilterEmptyRunning: 'No running background jobs.',
      bgFilterEmptyFailed: 'No failed background jobs.',
      bgOtherHint: 'Other conversations have',
      bgViewAll: 'view all',
      bgRunningGroup: 'Running',
      bgStoppedGroup: 'Finished',
      bgCleanup: 'Clear',
      bgCleanupStopped: 'Clear ended',
      bgCleanupHint: 'Delete finished jobs and their logs (running jobs are kept)',
      bgCleanupFailed: 'Cleanup failed',
      bgCleanupConfirm: 'Clear finished background jobs in this conversation? Running jobs are kept.',
      bgCleanupConfirmAll: 'Clear finished background jobs in all conversations? Running jobs are kept.',
      bgAutoCleanup: 'Auto-clean finished jobs',
      bgAutoKeep: 'Keep latest',
      bgAutoKeepUnit: 'jobs',
      bgAutoHint: 'Across ALL conversations combined, keep only the newest N ended jobs; older ones and their logs are deleted automatically. Running jobs are never touched',
      bgOfficialRetain: 'Official panel finished jobs',
      bgOfficialRetainHint: 'Per conversation, the official session panel keeps only the newest N finished jobs registered by this plugin. Older finished records are removed from the official registry and from the local job index, so the sidebar history keeps only the retained ones. Jobs with no log and quick successful finishes are not kept. 0 keeps no finished jobs. Running jobs are never touched.',
      bgOfficialRetainUnit: 'jobs',
      bgOfficialRetainSaved: 'Official panel retention updated.',
      bgQuickSeconds: 'Quick-finish command threshold',
      bgQuickSecondsHint: 'A command that succeeds and finishes within this many seconds counts as quick; the sidebar can hide quick commands. 0 turns the quick classification off.',
      bgQuickSecondsUnit: 's',
      bgQuickSecondsSaved: 'Quick-finish threshold saved.',
      bgDefaultFilter: 'Default sidebar job filter (dsh-better-sidebar)',
      bgFollowOn: 'Following',
      bgFollowOff: 'Follow',
      bgFollowHint: 'Auto-scroll to the newest output',
      bgSearchPh: 'Search log…',
      bgSearchClear: 'Clear search',
      bgCopy: 'Copy',
      bgCopyCommand: 'Copy command',
      bgCopyLog: 'Copy log',
      bgTerminalMeta: 'Terminal',
      bgExecPath: 'Working directory',
      bgCopied: 'Copied',
      bgDownload: 'Download',
      bgFullscreen: 'Fullscreen',
      bgExitFull: 'Exit',
      bgLoadFailed: 'Could not read the job list',
      bgKillFailed: 'Stop request failed',
      bgStarted: 'started',
      cardCommand: 'Command',
      cardOutput: 'Output',
      cardRunning: 'Running',
      cardExit: 'exit',
      cardInspect: 'Inspect',
      cardNoOutput: '(no output)',
      cardJobMissing: 'Job record cleared',
      cardLiveOutput: 'Live output',
      cardNoLiveOutput: '(no output yet)',
      cardLiveTruncated: 'Output is long; only the buffered part is shown.',
      cardBackground: 'Background job',
      cardStartFailed: 'Start failed',
      cardError: 'Error',
      cardJobId: 'Job ID',
      cardBgTruncated: 'Output is long; only the latest part is shown.',
      bgHideQuick: 'Hide quick-finishing jobs',
      bgQuickSettings: 'Open Shell settings',
      bgQuickCount: ' ({n})',
      bgQuickOnly: 'Only quick-finishing jobs are shown here. Other jobs, such as long-running services (java, node, go, python, web), appear once they start.',
    };

    /** Simplified Chinese copy for the Shell selector page. */
    const zh = {
      shellPageTitle: 'Shell 选择器（dsh-shell-switch）',
      shellPageHint: '本机实际的 bash 工具由 dsh-shell-switch 提供：这里选择所有会话的默认 Shell；对话框里的 Shell 选择器只改当前会话。',
      limitsNote: '而插件 → 终端 页的「命令超时」「单流输出上限」只作用于官方终端执行器，本插件另有自己的 timeoutMs / maxOutputBytes。',
      notesTitle: '插件信息',
      infoMore: '更多说明',
      // Chinese clauses already end in punctuation; a space would show as a gap.
      caveatJoin: '',
      detailsTitle: '状态详情',
      groupShell: '常规',
      groupBehavior: '行为',
      embActions: '安装与更新',
      nav: 'Shell',
      title: 'Shell 选择器',
      shell: 'Shell 选择',
      compatible: 'Bash 系列',
      powershell: 'PowerShell系列',
      nonNative: '其它 Shell',
      syntaxTagFish: '按 fish 语法',
      syntaxTagCmd: '按 cmd 语法',
      syntaxTagNu: '按 Nushell 语法',
      syntaxTagOther: '按各自语法',
      other: '已检测到，但不可选（语法不兼容）',
      detected: '检测到的 shell',
      effective: '当前生效',
      selected: '已保存的选择',
      path: '路径',
      reason: '原因',
      sandboxHint: '命令仍受会话文件策略约束、本页不改动沙箱，',
      refresh: '重新扫描',
      advTitle: '此 shell 的高级配置',
      advToggle: '高级',
      advExpand: '配置',
      advCollapse: '收起',
      advHint: '作用于这个 shell 的所有命令（前台与后台），其它 shell 互不影响。',
      advLabel: '显示名',
      advLabelPlaceholder: '例如 JDK 17 bash（留空则用检测到的名字）',
      advHidden: '在选择器中隐藏这个条目',
      advArgs: '附加参数（一行一个）',
      advArgsPlaceholder: '--noprofile\n--norc',
      advEnv: '环境变量（KEY=VALUE，一行一个）',
      advEnvPlaceholder: 'MSYS=winsymlinks:nativestrict',
      advPath: 'PATH 前缀（一行一个目录）',
      advHiddenTag: '已隐藏',
      advPathPlaceholder: 'C:\\tools\\bin',
      advSave: '保存高级配置',
      advClear: '清除',
      advSaved: '高级配置已保存。',
      advIgnored: '已忽略（缺少 KEY=VALUE）：',
      composerTitle: '命令终端',
      composerHeader: 'Shell 选择',
      composerHeaderSession: 'Shell 选择 · 本会话',
      composerSession: '本会话',
      composerNone: '自动',
      composerFollowGlobal: '跟随全局',
      composerHide: '不再显示',
      composerHideHint: '可在 设置 → Shell 中重新开启。',
      composerPickerToggle: '在对话框中显示 Shell 选择器',
      composerPickerSaved: '对话框里的 Shell 选择器设置已保存。',
      save: '保存',
      reset: '恢复默认',
      saved: '已保存，下一条 bash 命令将使用该 shell。',
      resetDone: '已恢复为部署默认值。',
      terminalFollow: '新建侧边终端跟随这里的 Shell 选择(dsh-better-sidebar)',
      terminalFollowSaved: '终端跟随设置已保存。',
      terminalFollowFailed: '终端跟随设置保存失败',
      bgDefaultFilterSaved: '后台任务侧栏默认筛选已保存。',
      manualAdd: '手动添加',
      manualCancel: '取消',
      manualPlaceholder: '例如 D:\\tools\\git\\bin\\bash.exe',
      manualUse: '添加此路径',
      manualGroup: '手动添加',
      manualTag: '手动',
      manualRemove: '移除',
      added: '已添加到列表，请在上方下拉框选中它再点保存。',
      removed: '已移除。',
      addFailed: '添加路径失败',
      loading: '正在检测本机 shell…',
      empty: '本机未检测到任何 shell。',
      incompatible: '不兼容 bash',
      saveFailed: '修改未被接受',
      loadFailed: '读取 shell 列表失败',
      settingsFile: '保存位置',
      pwshHiddenNote: '在 Windows 上本插件启用期间官方 pwsh 工具对所有 Agent 隐藏（停用或卸载即恢复），',
      embGroup: '内置 bash（插件自带）',
      embTitle: '内置 Niubash',
      embHide: '隐藏',
      embShow: '显示内置 Niubash',
      embHideSaved: '已隐藏内置 Niubash 区域。',
      embSource: '下载源',
      embSourceAuto: '自动（选最快的源）',
      embSourceGithub: 'GitHub 官方',
      embSourceGhproxy: '国内加速（gh-proxy.com）',
      embSourceHint: '选「自动」时，首次下载前会同时测速 GitHub 官方和国内加速，选最快并记住为默认下载源；之后不用再测。也可以手动固定一个源。国内加速通过第三方服务 gh-proxy.com 访问 GitHub（更新检查、安装包和校验文件都会走这个源）；插件配置里的 embedded.baseUrl / embedded.releasesApi 如已填写则优先。',
      embSourceSaved: '下载源已切换',
      embStateInstalled: '已安装',
      embCurrentVersion: '当前版本',
      embStateMissing: '未安装',
      embNeedsUpgrade: '当前内置版本低于建议的最低版本 {min}，建议点击「检查更新」升级。niubash官方issues提示低于此版本可能误删目录内容',
      embExplain: '本插件自带的 bash，Windows 上无需另装 Bash。首次安装会自动下载最新的 Niubash 版本（检查失败时使用内置基线版）。Linux/macOS 系统已有 bash，此项为可选项。',
      embInstall: '下载内置 bash',
      embRemove: '移除内置 bash',
      embWorking: '处理中…',
      embStop: '停止下载',
      embStopping: '停止中…',
      embStopped: '已停止下载。',
      embInstalled: '内置 bash 已安装',
      embRemoved: '内置 bash 已移除',
      embFailed: '内置 bash 操作失败',
      embProgressChecking: '正在获取最新版本…',
      embProgressProbe: '正在测试下载源速度…',
      embProgressDownload: '正在下载…',
      embProgressVerify: '正在校验 SHA256…',
      embProgressExtract: '正在解压…',
      embProgressHealth: '正在自检…',
      embProgressDone: '即将完成…',
      embNotInstalled: '未安装',
      embCheck: '检查更新',
      embChecking: '检查中…',
      embCheckingNotice: '正在检查更新…',
      embUpToDate: '已是最新',
      embLatestSuffix: '(最新)',
      embUpdate: '更新',
      embUpdating: '更新中…',
      embRollback: '回退',
      embRollingBack: '回退中…',
      embUnknown: '检查失败（可重试）',
      embLatest: '最新',
      embCurrent: '当前',
      embUpdated: '内置 bash 已更新',
      embRolledBack: '已回退',
      embVersion: '版本',
      // 后台任务 tab（better-sidebar）。
      bgNav: '后台任务',
      bgDescription: '由 shell 启动的持久化后台进程',
      bgDetail: '详情',
      bgDrawerJump: '更多',
      bgDrawerJumpTitle: '更多：切换到后台任务页',
      bgViewLog: '查看',
      bgViewLogTitle: '查看完整日志',
      bgOfficialCleanupConfirm: '清理本会话已结束的后台任务？运行中的任务会保留。',
      bgOfficialCleanupCancel: '取消',
      bgOfficialCleanupOk: '清理',
      bgOpenSidebar: '在侧栏查看后台任务',
      bgThis: '本会话',
      bgAll: '全部会话',
      bgRefresh: '刷新',
      bgRunning: '运行中',
      bgEnded: '已结束',
      bgEndManual: '手动停止',
      bgEndCall: '调用结束',
      bgEndNormal: '正常退出',
      bgEndFailed: '失败终止',
      bgExitCode: '退出码 {n}',
      bgOrphan: '已脱管',
      bgPromoted: '超时接管',
      bgApprovedUnconfined: '经授权免沙箱',
      sessionUnconfined: '本会话未套沙箱',
      bgJobId: '任务 id',
      bgStopping: '停止中',
      bgDurationSeconds: '{seconds}秒',
      bgDurationMinutes: '{minutes}分{seconds}秒',
      bgDurationHours: '{hours}小时{minutes}分',
      bgEmpty: '暂无后台任务。',
      bgEmptySession: '本会话暂无后台任务。',
      bgKill: '停止',
      bgKilling: '停止中…',
      bgOpenLog: '日志',
      bgCloseLog: '收起日志',
      bgLoadingLog: '加载中…',
      bgLogEmpty: '暂无输出（该命令没有产生日志）。',
      bgOtherSessions: '其它会话',
      bgNoOwner: '无归属',
      bgJump: '前往会话',
      bgExpandAll: '全部展开',
      bgCollapseAll: '全部折叠',
      bgFilterAll: '全部',
      bgFilterRunning: '运行中',
      bgFilterFailed: '失败',
      bgFilterEmptyRunning: '没有运行中的后台任务。',
      bgFilterEmptyFailed: '没有失败的后台任务。',
      bgOtherHint: '其它会话还有',
      bgViewAll: '查看全部',
      bgRunningGroup: '运行中',
      bgStoppedGroup: '已结束',
      bgCleanup: '清理',
      bgCleanupStopped: '清理已结束',
      bgCleanupHint: '删除已结束的任务及其日志（运行中的任务会保留）',
      bgCleanupFailed: '清理失败',
      bgCleanupConfirm: '清理本会话已结束的后台任务？运行中的任务会保留。',
      bgCleanupConfirmAll: '清理所有会话已结束的后台任务？运行中的任务会保留。',
      bgAutoCleanup: '自动清理已结束任务',
      bgAutoKeep: '保留最近',
      bgAutoKeepUnit: '条',
      bgAutoHint: '对所有会话合计只保留最新 N 个已结束任务；更早的任务及其日志自动删除，运行中的任务不受影响',
      bgOfficialRetain: '官方面板保留已结束任务',
      bgOfficialRetainHint: '每个会话的官方会话面板只保留最近 N 条本插件登记的已结束任务；更早的记录会从官方登记和本地任务索引中移除，侧栏历史也只保留这些被保留的任务。无日志和快速成功结束的命令不保留；运行中的任务不受影响。0 表示不保留已结束任务。',
      bgOfficialRetainUnit: '条',
      bgOfficialRetainSaved: '官方面板保留数量已保存。',
      bgQuickSeconds: '快速结束的命令阈值',
      bgQuickSecondsHint: '成功结束且运行时间不超过 N 秒的命令会被视为快速结束的命令，后台任务侧栏可将其隐藏。0 表示不按快速结束处理。',
      bgQuickSecondsUnit: '秒',
      bgQuickSecondsSaved: '快速结束的命令阈值已保存。',
      bgDefaultFilter: '后台任务侧栏默认查看(dsh-better-sidebar)',
      bgFollowOn: '跟随最新',
      bgFollowOff: '跟随',
      bgFollowHint: '自动滚动到最新输出',
      bgSearchPh: '搜索日志…',
      bgSearchClear: '清空搜索',
      bgCopy: '复制',
      bgCopyCommand: '复制命令',
      bgCopyLog: '复制日志',
      bgTerminalMeta: '终端',
      bgExecPath: '执行路径',
      bgCopied: '已复制',
      bgDownload: '下载',
      bgFullscreen: '全屏',
      bgExitFull: '退出',
      bgLoadFailed: '读取任务列表失败',
      bgKillFailed: '停止请求失败',
      bgStarted: '启动于',
      cardCommand: '命令',
      cardOutput: '输出',
      cardRunning: '运行中',
      cardExit: '退出码',
      cardInspect: '检查调用',
      cardNoOutput: '（无输出）',
      cardJobMissing: '任务记录已清理',
      cardLiveOutput: '实时输出',
      cardNoLiveOutput: '（暂无输出）',
      cardLiveTruncated: '输出较长，只显示已缓存的部分。',
      cardBackground: '后台任务',
      cardStartFailed: '启动失败',
      cardError: '错误',
      cardJobId: '任务 ID',
      cardBgTruncated: '输出较长，只显示最后一部分。',
      bgHideQuick: '隐藏快速结束的命令',
      bgQuickSettings: '打开 Shell 设置',
      bgQuickCount: '（{n}条）',
      bgQuickOnly: '当前只有快速结束的命令。java / node / go / python / web 这类长时服务启动后会出现在这里。',
    };

    /**
     * The `<option>` value for one shell. Several WSL distributions share one
     * launcher path, so the distro name is part of the identity.
     * @param {{ path?: string, distro?: string }} shell - a detected shell.
     * @returns {string} the encoded option value.
     */
    /** Friendly terminal name for older records that stored a bare `niu.exe`. */
    function shellDisplayLabel(label) {
      const text = String(label ?? '').trim();
      if (/^niu(\.exe)?$/i.test(text)) return '内置 Niubash';
      return text;
    }
    function optionValue(shell) {
      const base = String(shell?.path ?? '');
      return typeof shell?.distro === 'string' && shell.distro.length > 0 ? `${base}#${shell.distro}` : base;
    }

    /**
     * Split an `<option>` value back into the request body fields.
     * @param {string} value - an encoded option value.
     * @returns {{ path: string, distro?: string }} the selection payload.
     */
    function decodeOption(value) {
      const index = String(value).indexOf('#');
      if (index < 0) return { path: value };
      return { path: value.slice(0, index), distro: value.slice(index + 1) };
    }

    /** Split a textarea value into non-empty trimmed lines. */
    function lines(text) {
      return String(text ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    }

    /**
     * Parse `KEY=VALUE` lines into an env object.
     * @param {string} text - the textarea value.
     * @returns {{ env: Record<string, string>, ignored: string[] }} parsed values and ignored lines.
     */
    function parseEnvLines(text) {
      const env = {};
      const ignored = [];
      for (const line of lines(text)) {
        const index = line.indexOf('=');
        const key = index > 0 ? line.slice(0, index).trim() : '';
        if (key.length === 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          ignored.push(line);
          continue;
        }
        env[key] = line.slice(index + 1);
      }
      return { env, ignored };
    }

    /** Render an env object back into `KEY=VALUE` lines. */
    function envLines(env) {
      return Object.entries(env ?? {})
        .map(([key, value]) => `${key}=${value}`)
        .join('\n');
    }

    /** Resolve the API prefix against the page's base so sub-path deployments work. */
    function apiBase() {
      const fallback = '/api/dsh-shell-switch';
      if (typeof document === 'undefined') return fallback;
      try {
        const base = document.baseURI;
        const dir = new URL('.', base).pathname;
        return `${dir.replace(/\/$/, '')}/api/dsh-shell-switch`;
      } catch {
        return fallback;
      }
    }

    /** One JSON call against this plugin's host surface. */
    async function request(tail, init) {
      const response = await fetch(`${apiBase()}${tail}`, init);
      const data = await response.json().catch(() => ({}));
      if (!response.ok || data.ok === false) throw new Error(data.error ?? `HTTP ${response.status}`);
      return data;
    }

    const styles = {
      page: { display: 'grid', gap: '18px', maxWidth: '760px' },
      title: { margin: 0, fontSize: '18px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      description: { margin: 0, fontSize: '13px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' },

      // --- Native settings shape: a muted group heading over a rounded card of
      // label/description rows, each with its control on the right. The host's
      // own settings pages are built exactly this way, so the Shell page reads
      // as part of them instead of as a form pasted on top.
      stack: { display: 'grid', gap: '8px' },
      groupTitle: { margin: 0, fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' },
      cardBox: {
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-1)', overflow: 'hidden',
      },
      srow: { display: 'flex', alignItems: 'center', gap: '16px', padding: '13px 16px' },
      srowBorder: { borderTop: '1px solid var(--dsw-alias-border-l1)' },
      srowMain: { display: 'grid', gap: '2px', minWidth: 0, flex: '1 1 auto' },
      srowTitle: { fontSize: '13px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
      srowDesc: { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      srowControl: { display: 'flex', alignItems: 'center', gap: '8px', flex: '0 0 auto' },
      formLabelRow: { display: 'inline-flex', alignItems: 'center', gap: '5px' },
      tipIcon: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: '15px', height: '15px', borderRadius: '50%',
        border: '1px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '10px', fontWeight: 700, lineHeight: 1,
        cursor: 'help', userSelect: 'none', flex: '0 0 auto',
      },
      tipBubble: {
        position: 'fixed', zIndex: 2147483000, padding: '9px 11px',
        borderRadius: '9px', border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        boxShadow: '0 8px 28px rgba(0, 0, 0, 0.18)',
        fontSize: '12px', lineHeight: 1.65, whiteSpace: 'normal',
        pointerEvents: 'none',
      },
      pill: {
        display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '6px 12px',
        borderRadius: '8px', border: 'none', background: 'rgba(127, 127, 127, 0.14)',
        color: 'var(--dsw-alias-label-primary)', fontSize: '13px', lineHeight: 1.4,
        cursor: 'pointer', whiteSpace: 'nowrap',
      },
      pillPrimary: { background: 'var(--dsw-alias-brand-primary)', color: '#fff' },
      pillQuiet: { background: 'transparent', color: 'var(--dsw-alias-label-secondary)' },
      retainInput: {
        width: '72px', boxSizing: 'border-box', padding: '6px 8px', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)', fontSize: '13px', textAlign: 'right',
      },
      filterSelect: {
        minWidth: '104px', boxSizing: 'border-box', padding: '6px 8px', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)', fontSize: '13px',
      },
      switch: { position: 'relative', display: 'inline-flex', width: '36px', height: '20px', flex: '0 0 auto', cursor: 'pointer' },
      switchInput: { position: 'absolute', inset: 0, width: '100%', height: '100%', margin: 0, opacity: 0, cursor: 'pointer' },
      switchTrack: { position: 'absolute', inset: 0, borderRadius: '999px', background: 'rgba(127, 127, 127, 0.24)', transition: 'background .15s' },
      switchTrackOn: { background: 'var(--dsw-alias-brand-primary)' },
      switchKnob: {
        position: 'absolute', top: '2px', width: '16px', height: '16px', borderRadius: '50%',
        background: '#fff', boxShadow: '0 1px 2px rgba(0, 0, 0, 0.25)',
        transition: 'left .15s', pointerEvents: 'none',
      },
      noteRow: { padding: '12px 16px', fontSize: '12px', lineHeight: 1.65, color: 'var(--dsw-alias-label-secondary)' },
      inlineRow: { display: 'flex', alignItems: 'center', gap: '8px', padding: '12px 16px' },
      formBlock: { display: 'grid', gap: '10px', padding: '14px 16px' },
      formLabel: { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      selectFull: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '8px 10px',
        borderRadius: '8px',
        // The theme's border token resolves to rgba(0,0,0,.04) here — a field
        // that disappears into its card. A neutral translucent grey reads the
        // same in light and dark: it darkens a white surface and lightens a
        // dark one, so no theme-specific colour is needed.
        border: '1px solid rgba(127, 127, 127, 0.4)',
        background: 'rgba(127, 127, 127, 0.06)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        appearance: 'none',
        backgroundImage:
          "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'><path d='M2.5 4.5 6 8l3.5-3.5' fill='none' stroke='%23888' stroke-width='1.4' stroke-linecap='round' stroke-linejoin='round'/></svg>\")",
        backgroundRepeat: 'no-repeat',
        backgroundPosition: 'right 10px center',
        paddingRight: '30px',
      },
      buttonRow: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      grow: { flex: '1 1 auto' },

      label: { fontSize: '13px', fontWeight: 500, color: 'var(--dsw-alias-label-primary)' },
      composerWrap: { position: 'relative', display: 'inline-flex' },
      composerButton: {
        display: 'inline-flex', alignItems: 'center', gap: '6px',
        maxWidth: '160px', padding: '3px 8px', borderRadius: '999px',
        border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: 1.5,
        cursor: 'pointer', whiteSpace: 'nowrap',
      },
      composerButtonOpen: { background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)' },
      composerGlyph: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px', opacity: 0.75 },
      composerLabel: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
      composerCaret: { fontSize: '10px', opacity: 0.7 },
      // Same look as the permission / model menus next to it: a light card on
      // the layer colour, not the tinted overlay these used to sit on.
      composerPanel: {
        position: 'absolute', bottom: 'calc(100% + 6px)', left: 0, zIndex: 30,
        minWidth: '220px', maxWidth: '320px', maxHeight: '300px', overflowY: 'auto',
        display: 'grid', gap: '1px', padding: '4px', borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)',
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.12)',
      },
      composerHeader: {
        padding: '6px 8px 4px', fontSize: '11px', letterSpacing: '0.02em',
        color: 'var(--dsw-alias-label-secondary)',
      },
      composerDivider: {
        height: '1px', margin: '4px 2px', background: 'var(--dsw-alias-border-l1)',
      },
      composerItem: {
        display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
        padding: '6px 8px', borderRadius: '7px', border: 'none', background: 'transparent',
        color: 'var(--dsw-alias-label-primary)', fontSize: '12px', lineHeight: 1.5,
        textAlign: 'left', cursor: 'pointer',
      },
      composerItemActive: { background: 'var(--dsw-alias-bg-layer-2)', fontWeight: 600 },
      composerCheck: { width: '12px', flex: '0 0 12px', fontSize: '11px', opacity: 0.8 },
      composerItemSub: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },

      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      textarea: {
        width: '100%',
        boxSizing: 'border-box',
        minHeight: '56px',
        padding: '8px 10px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: '12px',
        lineHeight: 1.5,
        resize: 'vertical',
      },
      input: {
        flex: '1 1 260px',
        minWidth: '200px',
        padding: '8px 10px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      },
      button: {
        padding: '7px 14px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        cursor: 'pointer',
      },
      primary: {
        padding: '7px 14px',
        borderRadius: '8px',
        border: '1px solid transparent',
        background: 'var(--dsw-alias-brand-primary)',
        color: '#fff',
        fontSize: '13px',
        cursor: 'pointer',
      },
      line: { display: 'grid', gridTemplateColumns: '104px 1fr', gap: '12px', padding: '12px 16px', fontSize: '13px', lineHeight: 1.6 },
      lineBorder: { borderTop: '1px solid var(--dsw-alias-border-l1)' },
      labelCell: { color: 'var(--dsw-alias-label-secondary)' },
      valueCell: { color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
      // Feedback lives on a line that is always there, 18px tall whether it
      // holds text or not: nothing below it can move, and it cannot collide
      // with the host's dialog stacking the way a floating toast did (the
      // toast sat at the right coordinates but painted under the dialog).
      statusLine: {
        minHeight: '18px',
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        marginTop: '2px',
        fontSize: '12px',
        lineHeight: '18px',
      },
      statusOk: { color: 'var(--dsw-alias-state-success-primary)' },
      statusBad: { color: 'var(--dsw-alias-state-error-primary)' },
      statusMark: { fontSize: '12px' },
      hint: { fontSize: '12px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' },
      toggle: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', wordBreak: 'break-all' },
      advPanel: {
        display: 'grid',
        gap: '8px',
        padding: '14px 16px',
        borderRadius: '12px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      advPanelTitle: { display: 'flex', alignItems: 'baseline', gap: '6px', margin: 0, fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      advPanelShell: { fontSize: '12px', fontWeight: 400, color: 'var(--dsw-alias-label-secondary)' },
    };

    /** One label/value row inside the "in effect" card. */
    function InfoRow(props) {
      return h('div', {
        style: props.first === true ? styles.line : { ...styles.line, ...styles.lineBorder },
      },
        h('span', { style: styles.labelCell }, props.label),
        h('span', { style: styles.valueCell }, props.value ?? '—'));
    }

    /** A circled exclamation mark whose hint shows in a hover/focus bubble. */
    function InfoTip(props) {
      const { text, label } = props;
      const [open, setOpen] = React.useState(false);
      const [pos, setPos] = React.useState(null);
      React.useEffect(() => {
        if (!open) return undefined;
        const hide = () => setOpen(false);
        window.addEventListener('resize', hide);
        // Capture catches the settings panel's own scroller as well.
        window.addEventListener('scroll', hide, true);
        return () => {
          window.removeEventListener('resize', hide);
          window.removeEventListener('scroll', hide, true);
        };
      }, [open]);
      const show = (event) => {
        if (typeof window === 'undefined') return;
        const rect = event.currentTarget.getBoundingClientRect();
        const width = Math.min(380, Math.max(220, window.innerWidth - 24));
        const left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12));
        // Prefer below; near the bottom of the window, grow upward instead.
        setPos(window.innerHeight - rect.bottom > 190
          ? { left, width, top: rect.bottom + 8 }
          : { left, width, bottom: window.innerHeight - rect.top + 8 });
        setOpen(true);
      };
      const hide = () => setOpen(false);
      const bubble = open && pos !== null
        ? ReactDOM.createPortal(h('div', {
          role: 'tooltip',
          'data-dsh-switch-info-tip': '',
          style: { ...styles.tipBubble, ...pos },
        }, text), document.body)
        : null;
      return h(React.Fragment, null,
        h('span', {
          role: 'img',
          tabIndex: 0,
          'aria-label': `${label}: ${text}`,
          style: styles.tipIcon,
          onMouseEnter: show,
          onMouseLeave: hide,
          onFocus: show,
          onBlur: hide,
        }, '!'),
        bubble);
    }

    /** The Shell selector page registered into the Settings panel. */
    function ShellSection(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      // Paint the list this browser saw last time straight away: the host's
      // reply re-renders it a moment later, but the page never shows "detecting
      // local shells" again once it has an answer.
      const [state, setState] = React.useState(readStateCache);
      useStateSubscription(setState);
      const [draft, setDraft] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      // Success text is a toast now, so it has to clear itself; errors stay
      // inline (they are not transient and the user must be able to re-read).
      React.useEffect(() => {
        if (message === null) return undefined;
        const timer = setTimeout(() => setMessage((current) => (current === message ? null : current)), 2800);
        return () => clearTimeout(timer);
      }, [message]);
      const [error, setError] = React.useState(null);
      const [embBusy, setEmbBusy] = React.useState(false);
      const [embMsg, setEmbMsg] = React.useState(null);
      // Confirmation/error for the embedded download source, shown inside the
      // Built-in Niubash card and cleared on its own.
      const [embSourceMsg, setEmbSourceMsg] = React.useState(null);
      React.useEffect(() => {
        if (embSourceMsg === null) return undefined;
        const timer = setTimeout(() => setEmbSourceMsg((current) => (current === embSourceMsg ? null : current)), 2800);
        return () => clearTimeout(timer);
      }, [embSourceMsg]);
      // Per-row feedback for the Behaviour switches/inputs: it belongs under
      // the control that changed, not on the Shell form's status line.
      const [behaviorMsg, setBehaviorMsg] = React.useState(null);
      React.useEffect(() => {
        if (behaviorMsg === null) return undefined;
        const timer = setTimeout(() => setBehaviorMsg((current) => (current === behaviorMsg ? null : current)), 2600);
        return () => clearTimeout(timer);
      }, [behaviorMsg]);
      const [embCheck, setEmbCheck] = React.useState(null);
      const [embOp, setEmbOp] = React.useState(null);
      const [embStopping, setEmbStopping] = React.useState(false);
      const [embProgress, setEmbProgress] = React.useState(null);
      // The polling timer of a running install/update, so closing the
      // Settings page stops it and a remount can start a fresh one.
      const embPollRef = React.useRef(null);
      const [manualPath, setManualPath] = React.useState('');
      const [manualAddOpen, setManualAddOpen] = React.useState(false);
      // Text while editing: an empty field must stay empty instead of jumping
      // to 0 on every keystroke; the value is saved when the field loses focus.
      const [officialRetainDraft, setOfficialRetainDraft] = React.useState('20');
      const [quickSecondsDraft, setQuickSecondsDraft] = React.useState('15');
      const betterSidebar = useBetterSidebarPresent();
      // Follow-up reads while the host is still probing (see `load`).
      const retryTimer = React.useRef(null);
      const retries = React.useRef(0);
      const mounted = React.useRef(true);
      // Per-shell advanced settings, edited for the entry the dropdown shows.
      const [adv, setAdv] = React.useState({ label: '', hidden: false, args: '', env: '', pathPrepend: '' });
      const [advMsg, setAdvMsg] = React.useState(null);
      const [advOpen, setAdvOpen] = React.useState(false);
      const advApplied = React.useRef(null);
      // Which shell the message in the form belongs to: the confirmation is
      // dropped when the dropdown moves to another entry, not when the form is
      // refilled from the reply to a save.
      const advMessageShell = React.useRef(null);
      // The entry the dropdown currently shows. It is computed *here*, above the
      // `state === null` early return below, because the effect that refills
      // the advanced form closes over it: a `const` declared past that return
      // would still be uninitialized when the effect first runs, which blanks
      // the whole page with a ReferenceError.
      const currentValue = optionValue(state?.selected ?? {});
      const activeValue = draft === '' ? currentValue : draft;

      /** Map a host progress event to its (localized) one-line label. */
      const embProgressText = (p) => {
        const keys = {
          checking: 'embProgressChecking',
          probing: 'embProgressProbe',
          'download-start': 'embProgressDownload',
          'download-progress': 'embProgressDownload',
          verify: 'embProgressVerify',
          extract: 'embProgressExtract',
          healthcheck: 'embProgressHealth',
          done: 'embProgressDone',
        };
        const pct = typeof p?.percent === 'number' ? ' ' + p.percent + '%' : '';
        return t(keys[p?.phase] ?? 'embProgressDownload') + pct;
      };
 
      /** Poll the host progress endpoint while a long embedded op runs; returns a stop function. */
      const pollEmbProgress = (op, onFinish) => {
        let finished = false;
        const timer = setInterval(async () => {
          if (finished) return;
          try {
            const res = await request('/embedded/progress');
            const job = res?.job;
            if (job && job.op === op) {
              if (job.progress) setEmbProgress(job.progress);
              if (job.running === false) {
                finished = true;
                clearInterval(timer);
                if (typeof onFinish === 'function') onFinish(job.result ?? null);
              }
            }
          } catch { /* best-effort: the install itself keeps going */ }
        }, 500);
        return () => { finished = true; clearInterval(timer); };
      };

      /** Start an embedded progress poll and remember it for unmount cleanup. */
      const startEmbPoll = (op, onFinish) => {
        embPollRef.current?.();
        let stop = null;
        stop = pollEmbProgress(op, (result) => {
          if (embPollRef.current === stop) embPollRef.current = null;
          if (typeof onFinish === 'function') onFinish(result);
        });
        embPollRef.current = stop;
        return stop;
      };

      /** Apply an install/update outcome to the page (message, update check, state). */
      const showEmbOutcome = async (op, result) => {
        if (result?.cancelled === true || result?.error === 'cancelled') {
          setEmbMsg(t('embStopped'));
          await load(true);
          return;
        }
        if (op === 'install') {
          setEmbMsg(result?.ok === true
            ? `${t('embInstalled')}${result.path ? `：${result.path}` : ''}`
            : `${t('embFailed')}：${result?.error ?? ''}`);
          await load(true);
          return;
        }
        if (op === 'update') {
          if (result?.ok === true) {
            // The version row marks the new version as (latest); no separate
            // success line is needed.
            setEmbCheck({ status: 'up-to-date', current: result.version, latest: result.version });
            await load(true);
          } else {
            setEmbMsg(`${t('embFailed')}：${result?.error ?? ''}`);
          }
        }
      };
 
      /** Install or remove the embedded Niubash, then refresh the shell list. */
      const embeddedAction = async (action) => {
        setEmbBusy(true);
        setError(null);
        setEmbMsg(null);
        // Only the install (download+extract) is long enough to be worth polling.
        const stopPoll = action === 'install' ? startEmbPoll('install') : null;
        setEmbStopping(false);
        try {
          const res = await request(`/embedded/${action}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          if (action === 'install') {
            await showEmbOutcome('install', res);
          } else {
            setEmbMsg(t('embRemoved'));
            await load(true);
          }
        } catch (failure) {
          setEmbMsg(failure.message === 'cancelled'
            ? t('embStopped')
            : `${t('embFailed')}：${failure.message}`);
        } finally {
          if (stopPoll !== null) { stopPoll(); if (embPollRef.current === stopPoll) embPollRef.current = null; setEmbProgress(null); }
          setEmbBusy(false);
          setEmbStopping(false);
        }
      };

      /** Ask the host to abort the running embedded download/update. */
      const stopEmbedded = async () => {
        if (embStopping) return;
        setEmbStopping(true);
        try {
          await request('/embedded/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
        } catch (failure) {
          setEmbStopping(false);
          setEmbMsg(`${t('embFailed')}：${failure.message}`);
        }
      };

      /** Check GitHub for a newer embedded Niubash (read-only; never downloads). */
      const checkEmbUpdate = async () => {
        setEmbCheck('busy');
        setEmbMsg(null);
        try {
          const res = await request('/embedded/check', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          setEmbCheck(res);
          if (res.status === 'unknown') setEmbMsg(`${t('embUnknown')}${res.error ? `：${res.error}` : ''}`);
        } catch (failure) {
          setEmbCheck({ status: 'unknown', error: failure.message });
          setEmbMsg(`${t('embUnknown')}：${failure.message}`);
        }
      };

      /** Download + switch to the latest embedded Niubash (manual click only). */
      const updateEmb = async () => {
        setEmbOp('update');
        setEmbStopping(false);
        setEmbMsg(null);
        const stopPoll = startEmbPoll('update');
        try {
          const res = await request('/embedded/update', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          await showEmbOutcome('update', res);
        } catch (failure) {
          setEmbMsg(failure.message === 'cancelled'
            ? t('embStopped')
            : `${t('embFailed')}：${failure.message}`);
        } finally {
          stopPoll();
          if (embPollRef.current === stopPoll) embPollRef.current = null;
          setEmbProgress(null);
          setEmbOp(null);
          setEmbStopping(false);
        }
      };

      /** Roll back to the previously installed embedded Niubash version. */
      const rollbackEmb = async () => {
        setEmbOp('rollback');
        setEmbMsg(null);
        try {
          const res = await request('/embedded/rollback', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          if (res.ok) {
            setEmbMsg(`${t('embRolledBack')}：v${res.version}`);
            setEmbCheck({ status: 'unknown', current: res.version });
            await load(true);
          } else {
            setEmbMsg(`${t('embFailed')}：${res.error ?? ''}`);
          }
        } catch (failure) {
          setEmbMsg(`${t('embFailed')}：${failure.message}`);
        } finally {
          setEmbOp(null);
        }
      };

      /**
       * Read the host state.
       * @param {boolean} [force] - bypass the host's discovery cache.
       * @param {boolean} [settle] - also wait for the host's scans (rescan button).
       * @param {boolean} [quiet] - follow-up read: keep the controls enabled.
       */
      const load = React.useCallback(async (force, settle, quiet) => {
        if (quiet !== true) setBusy(true);
        setError(null);
        try {
          const tail = settle === true ? '/state?refresh=1&settle=1' : force === true ? '/state?refresh=1' : '/state';
          const next = await request(tail);
          setState(next);
          publishState(next);
          syncTerminalPreference(next);
          setDraft(next.selected?.path ?? next.effective?.path ?? '');
          // Surface a startup update-check result without requiring a click.
          const lc = next?.embedded?.lastCheck;
          if (lc && typeof lc === 'object' && typeof lc.status === 'string') {
            setEmbCheck((prev) => (prev === 'busy' ? prev : lc));
          }
          // The host answers from its caches and reports anything it still left
          // out (`pending`), so a short quiet follow-up picks up the
          // registry-only installs and the shell versions — and a warm visit
          // never asks twice.
          if (retryTimer.current !== null) {
            clearTimeout(retryTimer.current);
            retryTimer.current = null;
          }
          const waiting = next?.pending;
          const more = waiting !== null && waiting !== undefined
            && (waiting.scan === true || waiting.versions === true);
          if (more && retries.current < 8 && mounted.current) {
            retries.current += 1;
            retryTimer.current = setTimeout(() => {
              retryTimer.current = null;
              if (mounted.current) void load(false, false, true);
            }, 700);
          } else if (!more) {
            retries.current = 0;
          }
        } catch (failure) {
          setError(`${t('loadFailed')}：${failure.message}`);
          retries.current = 0;
        } finally {
          if (quiet !== true) setBusy(false);
        }
      }, [t]);

      React.useEffect(() => { load(false); }, [load]);

      // Settings can be closed while an install/update is still running on the
      // host. On mount, pick the running job up again (or show the outcome of
      // one that finished a moment ago) so closing the page hides nothing.
      React.useEffect(() => {
        let cancelled = false;
        void (async () => {
          try {
            const res = await request('/embedded/progress');
            const job = res?.job;
            if (cancelled || job === null || job === undefined) return;
            if (job.running === true && (job.op === 'update' || job.op === 'install')) {
              if (job.op === 'install') setEmbBusy(true);
              else setEmbOp('update');
              setEmbStopping(job.cancelling === true);
              setEmbProgress(job.progress ?? { op: job.op, phase: 'download-start' });
              startEmbPoll(job.op, async (result) => {
                if (cancelled) return;
                await showEmbOutcome(job.op, result);
                if (cancelled) return;
                setEmbProgress(null);
                setEmbBusy(false);
                setEmbOp(null);
                setEmbStopping(false);
              });
            } else if (typeof job.finishedAt === 'number' && Date.now() - job.finishedAt < 300000) {
              await showEmbOutcome(job.op, job.result);
            }
          } catch { /* the page still works without restoring an old job */ }
        })();
        return () => {
          cancelled = true;
          embPollRef.current?.();
          embPollRef.current = null;
        };
      }, []);

      // Keep the field in sync with a host reply (first load, another tab,
      // or the save that just completed). An unchanged value leaves an edit
      // in progress alone.
      React.useEffect(() => {
        const saved = state?.ui?.officialRetain;
        if (Number.isFinite(saved)) setOfficialRetainDraft(String(saved));
      }, [state?.ui?.officialRetain]);
      React.useEffect(() => {
        const saved = state?.ui?.quickSuccessSeconds;
        if (Number.isFinite(saved)) setQuickSecondsDraft(String(saved));
      }, [state?.ui?.quickSuccessSeconds]);

      // Stop the follow-up loop when the page goes away (and restart it on a
      // remount, which a StrictMode double-mount does).
      React.useEffect(() => {
        mounted.current = true;
        return () => {
          mounted.current = false;
          if (retryTimer.current !== null) clearTimeout(retryTimer.current);
          retryTimer.current = null;
          embPollRef.current?.();
          embPollRef.current = null;
        };
      }, []);

      // Load the advanced settings of whichever entry the dropdown shows. The
      // pending value guards against a background re-read wiping edits in
      // progress: only a *change of shell* refills the form.
      React.useEffect(() => {
        const shellChanged = advMessageShell.current !== activeValue;
        if (!shellChanged && advApplied.current === activeValue) return;
        advMessageShell.current = activeValue;
        advApplied.current = activeValue;
        const shell = Array.isArray(state?.shells)
          ? state.shells.find((entry) => optionValue(entry) === activeValue)
          : undefined;
        const stored = shell?.advanced ?? {};
        setAdv({
          label: typeof stored.label === 'string' ? stored.label : '',
          hidden: stored.hidden === true,
          args: Array.isArray(stored.args) ? stored.args.join('\n') : '',
          env: envLines(stored.env),
          pathPrepend: Array.isArray(stored.pathPrepend) ? stored.pathPrepend.join('\n') : '',
        });
        if (shellChanged) setAdvMsg(null);
      }, [activeValue, state]);

      /** Store (or clear) the advanced settings of the shown entry. */
      const saveAdvanced = async (clear) => {
        const shell = Array.isArray(state?.shells)
          ? state.shells.find((entry) => optionValue(entry) === activeValue)
          : undefined;
        if (shell === undefined) return;
        setBusy(true);
        setError(null);
        setAdvMsg(null);
        try {
          const parsed = clear === true ? { env: {}, ignored: [] } : parseEnvLines(adv.env);
          const next = await request('/shell/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              path: shell.path,
              distro: shell.distro,
              config: clear === true
                ? {}
                : {
                  label: adv.label,
                  hidden: adv.hidden,
                  args: lines(adv.args),
                  env: parsed.env,
                  pathPrepend: lines(adv.pathPrepend),
                },
            }),
          });
          setState(next);
          publishState(next);
          advApplied.current = null; // refill from what the host actually stored
          setAdvMsg(parsed.ignored.length > 0
            ? `${t('advSaved')} · ${t('advIgnored')}${parsed.ignored.join(' , ')}`
            : t('advSaved'));
        } catch (failure) {
          setError(`${t('loadFailed')}：${failure.message}`);
        } finally {
          setBusy(false);
        }
      };

      const save = async () => {
        if (draft === '') return;
        setBusy(true);
        setError(null);
        setMessage(null);
        try {
          const next = await request('/select', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(decodeOption(draft)),
          });
          setState(next);
          syncTerminalPreference(next);
          setDraft(next.selected?.path ?? next.effective?.path ?? draft);
          setMessage(t('saved'));
        } catch (failure) {
          setError(`${t('saveFailed')}：${failure.message}`);
        } finally {
          setBusy(false);
        }
      };

      const reset = async () => {
        setBusy(true);
        setError(null);
        setMessage(null);
        try {
          const next = await request('/select', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'reset' }),
          });
          setState(next);
          syncTerminalPreference(next);
          setDraft(next.effective?.path ?? '');
          setMessage(t('resetDone'));
        } catch (failure) {
          setError(`${t('saveFailed')}：${failure.message}`);
        } finally {
          setBusy(false);
        }
      };

      const toggleTerminalFollow = async (follow) => {
        setBusy(true);
        setError(null);
        setMessage(null);
        setBehaviorMsg(null);
        try {
          const next = await request('/terminal/follow', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ follow }),
          });
          setState(next);
          syncTerminalPreference(next);
          setBehaviorMsg({ id: 'follow', text: t('terminalFollowSaved'), bad: false });
        } catch (failure) {
          setBehaviorMsg({ id: 'follow', text: `${t('terminalFollowFailed')}：${failure.message}`, bad: true });
        } finally {
          setBusy(false);
        }
      };

      // The composer switch can be hidden from the switch itself; this is the
      // only way back, so it always sits here.
      const toggleComposerPicker = async (show) => {
        setBusy(true);
        setError(null);
        setMessage(null);
        setBehaviorMsg(null);
        try {
          const next = await request('/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ composerPicker: show }),
          });
          // Publish, not just setState: the composer switch itself has to hear
          // about it, and while hidden it renders nothing that could reload.
          publishState(next);
          setBehaviorMsg({ id: 'composer', text: t('composerPickerSaved'), bad: false });
        } catch (failure) {
          setBehaviorMsg({ id: 'composer', text: `${t('saveFailed')}：${failure.message}`, bad: true });
        } finally {
          setBusy(false);
        }
      };

      // Retention for the official conversation panel. This is separate from
      // the sidebar's auto-cleanup: it only caps the registry rows, and the
      // bridge also drops finished jobs that the sidebar hides as noise.
      const saveOfficialRetain = async () => {
        const saved = Number.isFinite(state?.ui?.officialRetain) ? state.ui.officialRetain : 20;
        const parsed = Number.parseInt(String(officialRetainDraft).trim(), 10);
        const value = Number.isFinite(parsed) ? Math.max(0, Math.min(999, parsed)) : saved;
        setOfficialRetainDraft(String(value));
        if (value === saved) return;
        setBusy(true);
        setError(null);
        setMessage(null);
        setBehaviorMsg(null);
        try {
          const next = await request('/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ officialRetain: value }),
          });
          setState(next);
          publishState(next);
          setBehaviorMsg({ id: 'official-retain', text: t('bgOfficialRetainSaved'), bad: false });
        } catch (failure) {
          setBehaviorMsg({ id: 'official-retain', text: `${t('saveFailed')}：${failure.message}`, bad: true });
          setOfficialRetainDraft(String(saved));
        } finally {
          setBusy(false);
        }
      };

      // How long a successful command may run and still count as a "quick"
      // command. 0 turns the classification off, so nothing is hidden.
      const saveQuickSeconds = async () => {
        const saved = Number.isFinite(state?.ui?.quickSuccessSeconds) ? state.ui.quickSuccessSeconds : 15;
        const parsed = Number.parseInt(String(quickSecondsDraft).trim(), 10);
        const value = Number.isFinite(parsed) ? Math.max(0, Math.min(3600, parsed)) : saved;
        setQuickSecondsDraft(String(value));
        if (value === saved) return;
        setBusy(true);
        setError(null);
        setMessage(null);
        setBehaviorMsg(null);
        try {
          const next = await request('/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ quickSuccessSeconds: value }),
          });
          setState(next);
          publishState(next);
          setBehaviorMsg({ id: 'quick-seconds', text: t('bgQuickSecondsSaved'), bad: false });
        } catch (failure) {
          setBehaviorMsg({ id: 'quick-seconds', text: `${t('saveFailed')}：${failure.message}`, bad: true });
          setQuickSecondsDraft(String(saved));
        } finally {
          setBusy(false);
        }
      };

      // The sidebar jobs tab opens with this filter; the manual filter buttons
      // inside the tab still override it for the current view.
      const saveBgDefaultFilter = async (value) => {
        const nextValue = normalizeJobFilter(value);
        if (nextValue === normalizeJobFilter(state?.ui?.bgDefaultFilter)) return;
        setBusy(true);
        setError(null);
        setMessage(null);
        setBehaviorMsg(null);
        try {
          const next = await request('/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bgDefaultFilter: nextValue }),
          });
          setState(next);
          publishState(next);
          setBehaviorMsg({ id: 'bg-default-filter', text: t('bgDefaultFilterSaved'), bad: false });
        } catch (failure) {
          setBehaviorMsg({ id: 'bg-default-filter', text: `${t('saveFailed')}：${failure.message}`, bad: true });
        } finally {
          setBusy(false);
        }
      };

      // Built-in Niubash download source. Stored like the other UI preferences
      // so changing it takes effect on the next install/update check without a
      // restart. The host resets its last-check result; drop the local result
      // too so an error from the previous source is not shown as current.
      const saveEmbeddedSource = async (value) => {
        const nextValue = normalizeEmbeddedSource(value);
        if (nextValue === normalizeEmbeddedSource(state?.ui?.embeddedSource)) return;
        setBusy(true);
        setError(null);
        setMessage(null);
        try {
          const next = await request('/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ embeddedSource: nextValue }),
          });
          setState(next);
          publishState(next);
          setEmbCheck(null);
          setEmbSourceMsg({ text: t('embSourceSaved'), bad: false });
        } catch (failure) {
          setEmbSourceMsg({ text: `${t('saveFailed')}：${failure.message}`, bad: true });
        } finally {
          setBusy(false);
        }
      };

      // Hides the Built-in Niubash section once the embedded bash is removed.
      // The Behaviour group then offers a switch to bring the section back.
      const saveEmbeddedCardHidden = async (hidden) => {
        if (hidden === (state?.ui?.embeddedCardHidden === true)) return;
        setBusy(true);
        setError(null);
        setMessage(null);
        setBehaviorMsg(null);
        try {
          const next = await request('/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ embeddedCardHidden: hidden }),
          });
          setState(next);
          publishState(next);
          if (hidden) {
            setBehaviorMsg({ id: 'embedded-card', text: t('embHideSaved'), bad: false });
          } else {
            setEmbMsg(null);
          }
        } catch (failure) {
          const text = `${t('saveFailed')}：${failure.message}`;
          if (hidden) {
            setEmbMsg(text);
          } else {
            setBehaviorMsg({ id: 'embedded-card', text, bad: true });
          }
        } finally {
          setBusy(false);
        }
      };

      const addManual = async () => {
        const value = manualPath.trim();
        if (value === '') return;
        setBusy(true);
        setError(null);
        setMessage(null);
        try {
          // Add the path to the picker (does not switch to it); the user then
          // selects it in the dropdown and saves.
          const next = await request('/custom/add', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: value }),
          });
          setState(next);
          setManualPath('');
          setManualAddOpen(false);
          setMessage(t('added'));
        } catch (failure) {
          setError(`${t('addFailed')}：${failure.message}`);
        } finally {
          setBusy(false);
        }
      };

      const removeManual = async (value) => {
        setBusy(true);
        setError(null);
        setMessage(null);
        try {
          const next = await request('/custom/remove', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ path: value }),
          });
          setState(next);
          // If the removed entry was the one shown in the dropdown, drop the
          // stale draft too; otherwise Save/Configure keep pointing at a path
          // that no longer exists.
          setDraft((current) => (current === value ? '' : current));
          setMessage(t('removed'));
        } catch (failure) {
          setError(`${t('addFailed')}：${failure.message}`);
        } finally {
          setBusy(false);
        }
      };

      if (state === null) {
        return h('div', { style: styles.page }, h('p', { style: styles.description }, busy || error === null ? t('loading') : error));
      }

      const all = Array.isArray(state.shells) ? state.shells : [];
      // Hidden entries remain in the Settings dropdown: that is the only place
      // their advanced panel (and therefore "unhide") can be reached. The
      // composer picker still leaves them out; options carry a suffix here.
      const shells = all;
      const isPs = (shell) => shell.dialect === 'powershell' || shell.kind === 'powershell';
      const isEmbedded = (shell) => shell.id === 'embedded-niu' || shell.source === 'embedded';
      const isManual = (shell) => shell.manual === true;
      const embedded = shells.find(isEmbedded) ?? null;
      // A locally-installed Niubash stays a normal bash-family shell and lives
      // in the generic "can runs bash" group — only the plugin's OWN embedded
      // bash gets a separate group. Manually-added paths get their own group.
      const manual = shells.filter((shell) => isManual(shell) && shell.compatible === true);
      const manualIssues = Array.isArray(state?.customPathDiagnostics) ? state.customPathDiagnostics : [];
      const isNonNative = (shell) => shell.native === false;
      const compatible = shells.filter((shell) => shell.compatible === true && !isNonNative(shell) && !isPs(shell) && !isEmbedded(shell) && !isManual(shell));
      const nonNative = shells.filter((shell) => shell.compatible === true && isNonNative(shell) && !isManual(shell));
      const powershell = shells.filter((shell) => shell.compatible === true && isPs(shell) && !isManual(shell));
      const others = shells.filter((shell) => shell.compatible !== true);
      const activeShell = all.find((shell) => optionValue(shell) === activeValue) ?? null;
      const dirty = draft !== currentValue;

      // `label · version`, unless the "version" is not one: the bundled bash
      // reports a whole sentence there ("Niubash 1.5.3 — bash-compatible shell
      // for Windows, Linux, macOS, and Android"), which stretches the option
      // to three times its width without telling anyone anything new — the
      // label already carries the version.
      const optionLabel = (shell) => {
        const version = typeof shell.version === 'string' ? shell.version : '';
        let syntaxTag = '';
        if (shell.native === false) {
          const family = shell.family ?? shell.kind;
          const key = family === 'fish' ? 'syntaxTagFish' : family === 'cmd' ? 'syntaxTagCmd' : family === 'nu' ? 'syntaxTagNu' : 'syntaxTagOther';
          const tag = `（${t(key)}）`;
          if (!String(shell.label).includes(tag)) syntaxTag = tag;
        }
        return `${shell.label}${version !== '' && version.length <= 16 ? ` · ${version}` : ''}${syntaxTag}${shell.hidden === true ? `（${t('advHiddenTag')}）` : ''}`;
      };

      const groups = [];
      // The embedded Niubash gets its own group at the top — it is the
      // plugin-provided, self-contained bash, never merged with a local Niubash.
      if (embedded !== null) {
        groups.push(h('optgroup', { key: 'embedded', label: t('embGroup') },
          h('option', { key: embedded.path, value: optionValue(embedded), disabled: embedded.installed === false },
            `${optionLabel(embedded)}${embedded.installed === false ? `（${t('embNotInstalled')}）` : ''}`)));
      }
      // Manually-added paths first (right under embedded) so the user sees the
      // path they just added.
      if (manual.length > 0) groups.push(h('optgroup', { key: 'manual', label: t('manualGroup') },
        manual.map((shell) => h('option', { key: shell.path, value: optionValue(shell) },
          `${optionLabel(shell)}（${t('manualTag')}）`))));
      if (compatible.length > 0) groups.push(h('optgroup', { key: 'compatible', label: t('compatible') },
        compatible.map((shell) => h('option', { key: shell.path, value: optionValue(shell) },
          optionLabel(shell)))));
      if (powershell.length > 0) groups.push(h('optgroup', { key: 'powershell', label: t('powershell') },
        powershell.map((shell) => h('option', { key: shell.path, value: optionValue(shell) },
          optionLabel(shell)))));
      // Non-native dialects stay selectable, but are told apart from the
      // native groups so nobody expects bash-compatible behaviour.
      if (nonNative.length > 0) groups.push(h('optgroup', { key: 'nonNative', label: t('nonNative') },
        nonNative.map((shell) => h('option', { key: shell.path, value: optionValue(shell) },
          optionLabel(shell)))));
      if (others.length > 0) groups.push(h('optgroup', { key: 'others', label: t('other') },
        others.map((shell) => h('option', { key: shell.path, value: optionValue(shell), disabled: true },
          `${shell.label}${shell.hidden === true ? `（${t('advHiddenTag')}）` : ''}（${t('incompatible')}）`))));

      const selectedShell = shells.find((shell) => optionValue(shell) === currentValue) ?? null;
      // A stored selection only; null means automatic, which is not a choice
      // worth a row of its own.
      const savedChoice = typeof state?.selected?.path === 'string' && state.selected.path !== ''
        ? state.selected.path
        : null;
      const embInfo = state.embedded ?? null;
      const embeddedSource = normalizeEmbeddedSource(state?.ui?.embeddedSource);
      const embeddedCardHidden = state?.ui?.embeddedCardHidden === true;

      // One page, in the order the questions come: which shell, what that
      // choice resolves to, how it is tuned, what else follows it, and finally
      // what it does not control. No tab bar — it all fits and is worth seeing.
      //
      // Per-shell tuning opens from the button beside Save and always edits
      // the entry the dropdown shows: switching the dropdown switches whose
      // arguments, environment and PATH you are editing, and every shell
      // keeps its own values. A tab of its own would hide which entry it
      // tunes.
      const advPanelEl = advOpen && activeShell !== null
        ? h('section', { style: styles.advPanel },
          h('h4', { style: styles.advPanelTitle },
            t('advTitle'),
            h('span', { style: styles.advPanelShell }, activeShell.label)),
          h('p', { style: styles.hint }, t('advHint')),
          h('label', { style: styles.label, htmlFor: 'shell-adv-label' }, t('advLabel')),
          h('input', {
            id: 'shell-adv-label',
            type: 'text',
            style: styles.input,
            placeholder: t('advLabelPlaceholder'),
            value: adv.label,
            spellCheck: false,
            onChange: (event) => setAdv({ ...adv, label: event.target.value }),
          }),
          h('label', { style: styles.toggle },
            h('input', {
              type: 'checkbox',
              checked: adv.hidden,
              onChange: (event) => setAdv({ ...adv, hidden: event.target.checked }),
            }),
            h('span', null, t('advHidden'))),
          h('label', { style: styles.label, htmlFor: 'shell-adv-args' }, t('advArgs')),
          h('textarea', {
            id: 'shell-adv-args',
            style: styles.textarea,
            placeholder: t('advArgsPlaceholder'),
            value: adv.args,
            spellCheck: false,
            onChange: (event) => setAdv({ ...adv, args: event.target.value }),
          }),
          h('label', { style: styles.label, htmlFor: 'shell-adv-env' }, t('advEnv')),
          h('textarea', {
            id: 'shell-adv-env',
            style: styles.textarea,
            placeholder: t('advEnvPlaceholder'),
            value: adv.env,
            spellCheck: false,
            onChange: (event) => setAdv({ ...adv, env: event.target.value }),
          }),
          h('label', { style: styles.label, htmlFor: 'shell-adv-path' }, t('advPath')),
          h('textarea', {
            id: 'shell-adv-path',
            style: styles.textarea,
            placeholder: t('advPathPlaceholder'),
            value: adv.pathPrepend,
            spellCheck: false,
            onChange: (event) => setAdv({ ...adv, pathPrepend: event.target.value }),
          }),
          h('div', { style: styles.row },
            h('button', { type: 'button', style: styles.primary, disabled: busy, onClick: () => saveAdvanced(false) }, t('advSave')),
            h('button', { type: 'button', style: styles.button, disabled: busy, onClick: () => saveAdvanced(true) }, t('advClear'))),
          advMsg !== null
            ? h('p', { style: { ...styles.statusLine, ...styles.statusOk, margin: 0 }, role: 'status' }, advMsg)
            : null)
        : null;

      // The version a roll back would land on: the retained install that is not
      // the one currently in use. Only two can ever exist, so the button names it
      // instead of listing them all in the body.
      const embRollbackTarget = embInfo !== null && Array.isArray(embInfo.versions)
        ? embInfo.versions.filter((version) => version !== embInfo.version)[0] ?? null
        : null;

      // --- native settings shape -----------------------------------------
      // The host's own settings pages are a muted group heading over a rounded
      // card of label/description rows with the control on the right; these
      // three builders keep every block on that pattern.
      const card = (children) => h('div', { style: styles.cardBox }, children);
      const row = (key, title, desc, control, first) => h('div', {
        key,
        style: first === true ? styles.srow : { ...styles.srow, ...styles.srowBorder },
      },
        h('div', { style: styles.srowMain },
          h('span', { style: styles.srowTitle }, title),
          desc === null || desc === undefined ? null : h('span', { style: styles.srowDesc }, desc)),
        control === null || control === undefined ? null : h('div', { style: styles.srowControl }, control));
      const toggleSwitch = (checked, onChange, disabled) => h('label', { style: styles.switch },
        h('input', {
          type: 'checkbox',
          style: styles.switchInput,
          checked,
          disabled,
          onChange: (event) => onChange(event.target.checked),
        }),
        h('span', { style: checked ? { ...styles.switchTrack, ...styles.switchTrackOn } : styles.switchTrack }),
        h('span', { style: { ...styles.switchKnob, left: checked ? '18px' : '2px' } }));

      // One reserved line for both outcomes, directly under the buttons that
      // cause them. It keeps its 18px whether or not it holds text, so saving
      // never nudges the page, and it cannot lose a stacking fight with the
      // host dialog the way an overlaid toast did.
      const statusLine = h('div', {
        style: styles.statusLine,
        role: error !== null ? 'alert' : 'status',
        'aria-live': 'polite',
      },
        error !== null || message !== null
          ? h('span', { style: error !== null ? styles.statusBad : styles.statusOk },
            `${error !== null ? '!' : '✓'} ${error !== null ? error : message}`)
          : null);

      // Behaviour caveats: kept next to the control they qualify (the Shell
      // selector) rather than as a wall of text at the bottom of the page.
      // A POSIX sh (dash/ash/BusyBox) runs plain commands but not bash-only
      // syntax; say so next to the selector while it is the pick.
      const picked = all.find((shell) => optionValue(shell) === (draft === '' ? currentValue : draft));
      const dialectNote = typeof picked?.note === 'string' && picked.note.length > 0
        && (picked.family === 'posix' || picked.native === false)
        ? picked.note
        : null;
      const caveats = [
        t('sandboxHint'),
        state.pwsh?.hidden === true ? t('pwshHiddenNote') : null,
        dialectNote,
        t('limitsNote'),
      ].filter(Boolean).join(t('caveatJoin'));

      const shellSection = h('div', { style: styles.stack },
        h('h3', { style: styles.groupTitle }, t('groupShell')),
        // One block, not one row per action: choosing a shell, saving it and
        // the neighbours of that choice belong together — spreading them over
        // five rows put Save a row away from the dropdown it saves and made a
        // single decision look like five unrelated settings.
        card(h('div', { style: styles.formBlock },
          h('div', { style: styles.formLabelRow },
            h('label', { style: styles.formLabel, htmlFor: 'shell-switch-select' }, t('shell')),
            h(InfoTip, { text: caveats, label: t('infoMore') })),
          h('select', {
            id: 'shell-switch-select',
            style: styles.selectFull,
            title: (state.shells ?? []).find((shell) => optionValue(shell) === (draft === '' ? currentValue : draft))?.label ?? '',
            value: draft === '' ? currentValue : draft,
            disabled: busy,
            onChange: (event) => setDraft(event.target.value),
          }, groups.length > 0 ? groups : h('option', { value: '' }, t('empty'))),
          h('div', { style: styles.buttonRow },
            h('button', {
              type: 'button',
              style: { ...styles.pill, ...styles.pillPrimary },
              disabled: busy || !dirty,
              onClick: save,
              // Fixed label: swapping it for "Saving…" resized the button under
              // the pointer mid-click and shifted its neighbours. Progress is
              // carried by `disabled` alone; the outcome lands on the status
              // line under the row.
            }, t('save')),
            activeShell !== null
              ? h('button', {
                type: 'button',
                style: styles.pill,
                'aria-expanded': advOpen,
                title: t('advToggle'),
                onClick: () => setAdvOpen(!advOpen),
              }, advOpen ? t('advCollapse') : t('advExpand'))
              : null,
            h('button', { type: 'button', style: styles.pill, disabled: busy, onClick: reset }, t('reset')),
            h('button', {
              type: 'button',
              style: styles.pill,
              disabled: busy,
              onClick: () => setManualAddOpen(!manualAddOpen),
            }, t('manualAdd')),
            h('span', { style: styles.grow }),
            h('button', { type: 'button', style: { ...styles.pill, ...styles.pillQuiet }, disabled: busy, onClick: () => load(false, true) }, t('refresh'))),
          statusLine)),
        advPanelEl,
        // A shell auto-detection missed is a side errand: its input appears on
        // demand, and an added path can be dropped again right here.
        manualAddOpen
          ? card(h('div', { style: styles.inlineRow },
            h('input', {
              id: 'shell-switch-manual',
              type: 'text',
              style: styles.input,
              placeholder: t('manualPlaceholder'),
              value: manualPath,
              disabled: busy,
              spellCheck: false,
              onChange: (event) => setManualPath(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') addManual(); },
            }),
            h('button', {
              type: 'button',
              style: { ...styles.pill, ...styles.pillPrimary },
              disabled: busy || manualPath.trim() === '',
              onClick: addManual,
            }, t('manualUse')),
            h('button', {
              type: 'button',
              style: styles.pill,
              disabled: busy,
              onClick: () => { setManualPath(''); setManualAddOpen(false); },
            }, t('manualCancel'))))
          : null,
        manual.length > 0 || manualIssues.length > 0
          ? card([
            ...manual.map((shell, index) => h('div', {
              key: shell.path,
              style: index === 0 ? styles.inlineRow : { ...styles.inlineRow, ...styles.srowBorder },
            },
              h('span', {
                style: { ...styles.mono, flex: '1 1 auto', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
                title: shell.path,
              }, shell.path),
              h('button', {
                type: 'button',
                style: styles.pill,
                disabled: busy,
                title: t('manualRemove'),
                onClick: () => removeManual(shell.path),
              }, t('manualRemove')))),
            // A manual path that disappeared or is no longer a shell stays
            // visible with the reason (and checked locations) plus Remove.
            ...manualIssues.map((issue, index) => {
              const rowIndex = manual.length + index;
              return h('div', {
                key: `manual-issue-${issue.path}-${index}`,
                style: {
                  ...styles.inlineRow,
                  ...(rowIndex === 0 ? {} : styles.srowBorder),
                  alignItems: 'flex-start',
                },
              },
                h('div', { style: { flex: '1 1 auto', minWidth: 0 } },
                  h('span', {
                    style: { ...styles.mono, display: 'block', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
                    title: issue.path,
                  }, issue.path),
                  h('span', {
                    role: 'status',
                    style: { ...styles.statusBad, display: 'block', fontSize: '12px', lineHeight: 1.5, marginTop: '2px', wordBreak: 'break-word' },
                  }, issue.message ?? '')),
                h('button', {
                  type: 'button',
                  style: styles.pill,
                  disabled: busy,
                  title: t('manualRemove'),
                  onClick: () => removeManual(issue.path),
                }, t('manualRemove')));
            }),
          ])
          : null);

      const behaviorRows = [];
      const behaviorNote = (id) => behaviorMsg !== null && behaviorMsg.id === id
        ? h('div', {
          key: `behavior-msg-${id}`,
          role: behaviorMsg.bad ? 'alert' : 'status',
          style: { ...styles.noteRow, ...styles.srowBorder, ...(behaviorMsg.bad ? styles.statusBad : styles.statusOk) },
        }, behaviorMsg.text)
        : null;
      if (betterSidebar) {
        behaviorRows.push(row('bg-default-filter', t('bgDefaultFilter'), null,
          h('select', {
            style: styles.filterSelect,
            value: normalizeJobFilter(state.ui?.bgDefaultFilter),
            disabled: busy,
            'aria-label': t('bgDefaultFilter'),
            onChange: (event) => { void saveBgDefaultFilter(event.target.value); },
          },
            [['all', 'bgFilterAll'], ['running', 'bgFilterRunning'], ['failed', 'bgFilterFailed']].map(
              ([value, key]) => h('option', { key: value, value }, t(key)),
            )), true));
        behaviorRows.push(behaviorNote('bg-default-filter'));
      }
      // Following the selection in new terminals is the default, so the label
      // alone carries it.
      if (betterSidebar) {
        behaviorRows.push(row('follow', t('terminalFollow'), null,
          toggleSwitch(state.terminal?.follow !== false, toggleTerminalFollow, busy), behaviorRows.length === 0));
        behaviorRows.push(behaviorNote('follow'));
      }
      behaviorRows.push(row('composer', t('composerPickerToggle'), null,
        toggleSwitch(state.ui?.composerPicker !== false, toggleComposerPicker, busy), behaviorRows.length === 0));
      behaviorRows.push(behaviorNote('composer'));
      behaviorRows.push(row('official-retain',
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
          t('bgOfficialRetain'),
          h(InfoTip, { text: t('bgOfficialRetainHint'), label: t('infoMore') })),
        null,
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
          h('input', {
            type: 'number',
            min: 0,
            max: 999,
            step: 1,
            value: officialRetainDraft,
            disabled: busy,
            style: styles.retainInput,
            'aria-label': t('bgOfficialRetain'),
            onChange: (event) => setOfficialRetainDraft(event.target.value),
            onBlur: () => { void saveOfficialRetain(); },
            onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur(); },
          }),
          h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, t('bgOfficialRetainUnit')))));
      behaviorRows.push(behaviorNote('official-retain'));
      behaviorRows.push(row('quick-seconds',
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
          t('bgQuickSeconds'),
          h(InfoTip, { text: t('bgQuickSecondsHint'), label: t('infoMore') })),
        null,
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
          h('input', {
            type: 'number',
            min: 0,
            max: 3600,
            step: 1,
            value: quickSecondsDraft,
            disabled: busy,
            style: styles.retainInput,
            'aria-label': t('bgQuickSeconds'),
            onChange: (event) => setQuickSecondsDraft(event.target.value),
            onBlur: () => { void saveQuickSeconds(); },
            onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur(); },
          }),
          h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, t('bgQuickSecondsUnit')))));
      behaviorRows.push(behaviorNote('quick-seconds'));
      // Only offered while the removed built-in section is hidden: turning it
      // on brings the Built-in Niubash card back; hiding it again is the
      // section's own Hide button.
      if (embInfo !== null && embInfo.supported === true && embInfo.installed !== true && embeddedCardHidden) {
        behaviorRows.push(row('embedded-card', t('embShow'), null,
          toggleSwitch(false, (checked) => { if (checked) void saveEmbeddedCardHidden(false); }, busy)));
        behaviorRows.push(behaviorNote('embedded-card'));
      }
      const behaviorSection = h('div', { style: styles.stack },
        h('h3', { style: styles.groupTitle }, t('groupBehavior')),
        card(behaviorRows));

      // The status group exists for one case only: the saved shell is gone and
      // the selection fell back to another one. When saved and effective agree
      // (or nothing is saved) the dropdown already says what runs, so a card
      // repeating it is noise — the whole group stays out of the page.
      const diagnostic = state?.diagnostic ?? null;
      const fellBack = savedChoice !== null && state.effective !== null
        && savedChoice !== state.effective.path;
      const statusItems = [];
      if (savedChoice !== null) statusItems.push({ label: t('selected'), value: savedChoice });
      if (diagnostic !== null && typeof diagnostic.path === 'string' && diagnostic.path.length > 0
        && diagnostic.path !== savedChoice) {
        statusItems.push({ label: t('path'), value: diagnostic.path });
      }
      if (state.effective !== null) {
        statusItems.push({ label: t('effective'), value: state.effective.label });
        statusItems.push({ label: t('path'), value: state.effective.path });
      }
      if (diagnostic !== null && typeof diagnostic.message === 'string' && diagnostic.message.length > 0) {
        statusItems.push({ label: t('reason'), value: diagnostic.message });
      }
      const statusSection = (fellBack || diagnostic !== null) && statusItems.length > 0
        ? h('div', { style: styles.stack },
          h('h3', { style: styles.groupTitle }, t('detailsTitle')),
          card(statusItems.map((item, index) => h(InfoRow, {
            key: `${item.label}-${index}`,
            first: index === 0,
            label: item.label,
            value: item.value,
          }))))
        : null;

      // While an install, update or rollback runs, the row keeps only the
      // button for that operation; the other actions would be misleading
      // (or fail with "another operation is already running").
      const embUpdateButton = (running) => h('button', {
        key: 'update',
        type: 'button',
        style: { ...styles.pill, ...styles.pillPrimary },
        disabled: running,
        onClick: updateEmb,
      }, running ? t('embUpdating') : `${t('embUpdate')} → v${embCheck.latest}`);
      const embRollbackButton = (running) => h('button', {
        key: 'rollback',
        type: 'button',
        style: styles.pill,
        disabled: running || embOp !== null,
        onClick: rollbackEmb,
      }, running
        ? t('embRollingBack')
        : embRollbackTarget === null ? t('embRollback') : `${t('embRollback')} → v${embRollbackTarget}`);
      const embStopButton = h('button', {
        key: 'stop',
        type: 'button',
        style: styles.pill,
        disabled: embStopping,
        onClick: () => { void stopEmbedded(); },
      }, embStopping ? t('embStopping') : t('embStop'));
      const embButtons = [];
      if (embBusy || embOp !== null) {
        if (embOp === 'update') {
          embButtons.push(embUpdateButton(true));
          embButtons.push(embStopButton);
        } else if (embOp === 'rollback') {
          embButtons.push(embRollbackButton(true));
        } else if (embInfo.installed === true) {
          embButtons.push(h('button', {
            key: 'remove',
            type: 'button',
            style: styles.pill,
            disabled: true,
            onClick: () => embeddedAction('remove'),
          }, t('embWorking')));
        } else {
          embButtons.push(h('button', {
            key: 'install',
            type: 'button',
            style: { ...styles.pill, ...styles.pillPrimary },
            disabled: true,
            onClick: () => embeddedAction('install'),
          }, t('embWorking')));
          embButtons.push(embStopButton);
        }
      } else {
        embButtons.push(embInfo.installed === true
          ? h('button', {
            key: 'remove',
            type: 'button',
            style: styles.pill,
            onClick: () => embeddedAction('remove'),
          }, t('embRemove'))
          : h('button', {
            key: 'install',
            type: 'button',
            style: { ...styles.pill, ...styles.pillPrimary },
            onClick: () => embeddedAction('install'),
          }, t('embInstall')));
        // Update controls only make sense once installed.
        if (embInfo.installed === true) {
          embButtons.push(h('button', {
            key: 'check',
            type: 'button',
            style: styles.pill,
            disabled: embCheck === 'busy',
            onClick: checkEmbUpdate,
          }, embCheck === 'busy' ? t('embChecking') : t('embCheck')));
          // Update when a newer version is known; roll back when an older
          // one is retained. The button names its target version.
          if (embCheck !== null && embCheck !== 'busy' && embCheck.status === 'update-available') {
            embButtons.push(embUpdateButton(false));
          }
          if (Array.isArray(embInfo.versions) && embInfo.versions.length > 1) {
            embButtons.push(embRollbackButton(false));
          }
        }
      }

      // Built-in Niubash: part of choosing a shell, so it stays on this page.
      // Once the embedded bash is removed, the section can be hidden; an
      // installed embedded bash always keeps it visible.
      const embeddedSection = embInfo !== null && embInfo.supported === true
        && (embInfo.installed === true || !embeddedCardHidden)
        ? h('div', { style: styles.stack },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
            h('h3', { style: styles.groupTitle }, t('embTitle')),
            embInfo.installed === true
              ? null
              : h('button', {
                type: 'button',
                style: { ...styles.pill, ...styles.pillQuiet, padding: '3px 8px', fontSize: '12px' },
                disabled: busy || embBusy || embOp !== null,
                onClick: () => { void saveEmbeddedCardHidden(true); },
              }, t('embHide'))),
          card([
            row('emb-version', t('embCurrentVersion'),
              embInfo.installed === true ? null : t('embStateMissing'),
              h('span', { style: { ...styles.srowTitle, color: 'var(--dsw-alias-label-secondary)' } },
                `v${embInfo.version}${embCheck !== null && embCheck !== 'busy' && embCheck.status === 'up-to-date' ? t('embLatestSuffix') : ''}`),
              true),
            embInfo.installed === true && embInfo.needsUpgrade === true
              ? h('div', {
                key: 'emb-upgrade-advisory',
                role: 'status',
                style: { ...styles.noteRow, ...styles.srowBorder, ...styles.statusBad },
              }, t('embNeedsUpgrade').split('{min}').join(String(embInfo.minVersion ?? '1.5.7')))
              : null,
            row('emb-source',
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } },
                t('embSource'),
                h(InfoTip, { text: t('embSourceHint'), label: t('infoMore') })),
              null,
              h('select', {
                style: { ...styles.filterSelect, minWidth: '168px' },
                value: embeddedSource,
                disabled: busy || embBusy || embOp !== null,
                'aria-label': t('embSource'),
                onChange: (event) => { void saveEmbeddedSource(event.target.value); },
              },
                [['auto', 'embSourceAuto'], ['github', 'embSourceGithub'], ['ghproxy', 'embSourceGhproxy']].map(
                  ([value, key]) => h('option', { key: value, value }, t(key))))),
            embSourceMsg !== null
              ? h('div', {
                key: 'emb-source-msg',
                style: { ...styles.noteRow, ...styles.srowBorder, ...(embSourceMsg.bad ? styles.statusBad : styles.statusOk) },
              }, embSourceMsg.text)
              : null,
            row('emb-actions', t('embActions'), null, embButtons),
            embCheck === 'busy'
              ? h('div', { key: 'emb-checking', role: 'status', style: { ...styles.noteRow, ...styles.srowBorder } }, t('embCheckingNotice'))
              : null,
            // A known update is spelled out on the update button, and up-to-date
            // is marked on the version row; only a failed check gets a line.
            embCheck !== null && embCheck !== 'busy' && embCheck.status !== 'update-available' && embCheck.status !== 'up-to-date'
              ? h('div', { key: 'emb-check', style: { ...styles.noteRow, ...styles.srowBorder } },
                `${t('embUnknown')}${embCheck.error ? `：${embCheck.error}` : ''}`)
              : null,
            // Live progress while the host is downloading/extracting.
            embProgress !== null && (embBusy === true || embOp === 'update')
              ? h('div', { key: 'emb-progress', style: { ...styles.noteRow, ...styles.srowBorder } }, embProgressText(embProgress))
              : null,
            embMsg !== null
              ? h('div', { key: 'emb-msg', style: { ...styles.noteRow, ...styles.srowBorder } }, embMsg)
              : null,
            // What this is, last: context after the actions, not before them.
            h('div', { key: 'emb-explain', style: { ...styles.noteRow, ...styles.srowBorder } }, t('embExplain')),
          ].filter(Boolean)))
        : null;

      // Everything that only explains or warns closes the page: one sentence
      // for the behaviour caveats (the pwsh clause is dropped where the tool is
      // not hidden, so the sentence never claims something untrue) and one row
      // for the settings file, which is a fact to look up rather than a caveat.
      const noteLines = [
        `${t('settingsFile')}：${state.settingsFile}`,
      ].filter(Boolean);
      const notesSection = h('div', { style: styles.stack },
        h('h3', { style: styles.groupTitle }, t('notesTitle')),
        card(noteLines.map((text, index) => h('div', {
          key: `note-${index}`,
          style: index === 0 ? styles.noteRow : { ...styles.noteRow, ...styles.srowBorder },
        }, text))));

      return h('div', { style: styles.page },
        props.compact === true ? null : h('h2', { style: styles.title }, t('title')),
        shellSection,
        statusSection,
        embeddedSection,
        behaviorSection,
        notesSection,
        state.warning && diagnostic === null
          ? h('p', { style: { ...styles.statusLine, ...styles.statusBad }, role: 'alert' }, state.warning)
          : null);
    }

    /**
     * The dsh-shell-switch block appended to the official Shell settings page
     * (plugins.detail.section, subject item `shell`). The official page owns
     * the terminal budget fields; this block brings the actual shell selector
     * onto the same page.
     */
    function ShellPluginsDetailSection(props) {
      if (props?.subject?.kind !== 'item' || props.subject.id !== 'shell') return null;
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      return h('section', {
        style: {
          marginTop: '18px', paddingTop: '14px', display: 'grid', gap: '10px',
          borderTop: '1px solid var(--dsw-alias-border-l1)',
        },
      },
        h('strong', { style: { fontSize: '15px' } }, t('shellPageTitle')),
        h('p', { style: styles.hint }, t('shellPageHint')),
        h(ShellSection, { t, compact: true }));
    }

    /**
     * Squeeze a detected shell label into a composer-toolbar pill.
     *
     * Labels carry the discovery detail the settings page needs ("Git Bash
     * 2.55.0.2 (scoop)"), which is far too long for a 14px-tall toolbar. Drop
     * the parenthetical and the dotted version tail; keep the family name.
     * @param {string} label - a detected shell label.
     * @returns {string} a short label.
     */
    function shortShellLabel(label) {
      const source = String(label ?? '').trim();
      let text = source
        .replace(/\s*\([^)]*\)\s*$/, '')
        .replace(/\s*·\s*/g, ' ')
        .replace(/\s+v?\d+\.\d+(?:\.\d+)*\s*$/, '')
        .trim();
      return text.length > 0 ? text : source;
    }

    /**
     * Compact shell switch for the composer tool row.
     *
     * The shell a command runs in belongs next to the permission and model
     * controls instead of three dialogs away. This switch edits only the
     * current conversation's in-memory override; the Settings page still owns
     * the global default. It reads the conversation-scoped state on open so an
     * edit made in Settings is never shown stale.
     * @param {{ t: (key: string) => string, sessionId?: string }} props - slot props with the bound translator and conversation id.
     * @returns {unknown} the picker element tree.
     */
    function ComposerShellPicker(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      // Session-scoped slot: the conversation id lets this switch edit only
      // the current conversation's override, leaving the global default alone.
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const [state, setState] = React.useState(() => readStateCache());
      useStateSubscription(setState);
      const [open, setOpen] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(null);
      const box = React.useRef(null);

      const load = React.useCallback(async () => {
        try {
          const query = sessionId.length > 0 ? `?session=${encodeURIComponent(sessionId)}` : '';
          const next = await request(`/state${query}`);
          setState(next);
          publishState(next);
          setError(null);
        } catch (failure) {
          setError(failure.message);
        }
      }, [sessionId]);

      // Paint from the cache, then replace it with the live answer.
      React.useEffect(() => { load(); }, [load]);

      // The panel lives inside the docked composer, so it has to close itself:
      // an outside click or Escape, never a page-level overlay.
      React.useEffect(() => {
        if (!open) return undefined;
        const onDown = (event) => {
          if (box.current !== null && !box.current.contains(event.target)) setOpen(false);
        };
        const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('mousedown', onDown);
          document.removeEventListener('keydown', onKey);
        };
      }, [open]);

      const choose = async (shell) => {
        setBusy(true);
        setError(null);
        try {
          const payload = shell === null
            ? { action: 'reset', ...(sessionId.length > 0 ? { session: sessionId } : {}) }
            : { ...decodeOption(optionValue(shell)), ...(sessionId.length > 0 ? { session: sessionId } : {}) };
          const next = await request('/select', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          setState(next);
          publishState(next);
          // A conversation override must not rewrite the terminal client's
          // global remembered default; terminal-follow resolves the agent's
          // own override through the host callback.
          if (sessionId.length === 0) syncTerminalPreference(next);
          setOpen(false);
        } catch (failure) {
          setError(`${t('saveFailed')}：${failure.message}`);
        } finally {
          setBusy(false);
        }
      };

      // Hiding is a per-install preference: the switch disappears from every
      // conversation box until it is switched back on in Settings.
      const hide = async () => {
        setBusy(true);
        setError(null);
        try {
          const next = await request('/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ composerPicker: false }),
          });
          setState(next);
          publishState(next);
          setOpen(false);
        } catch (failure) {
          setError(`${t('saveFailed')}：${failure.message}`);
        } finally {
          setBusy(false);
        }
      };

      if (state?.ui?.composerPicker === false) return null;

      const current = state?.effective ?? null;
      const currentPath = typeof current?.path === 'string' ? current.path : '';
      const sessionInfo = state?.session ?? null;
      const isAuto = state?.selected === null || state?.selected === undefined;
      // In a conversation, "follow global" means no session override yet;
      // outside one (legacy fallback) it means the global selection is auto.
      const followGlobal = sessionInfo !== null ? sessionInfo.followGlobal === true : isAuto;
      const override = sessionInfo?.override ?? null;
      const savedPath = sessionInfo !== null
        ? (typeof override?.path === 'string' ? override.path : '')
        : (typeof state?.selected?.path === 'string' ? state.selected.path : '');
      const savedDistro = sessionInfo !== null
        ? String(override?.distro ?? '')
        : String(state?.selected?.distro ?? '');
      // A sub-line only earns its place when it is a version: the embedded
      // entry's "version" is a one-line description, far too long to show.
      const versionNote = (version) => (typeof version === 'string' && version.length > 0 && version.length <= 16
        ? h('span', { style: styles.composerItemSub }, version)
        : null);
      const shells = (Array.isArray(state?.shells) ? state.shells : [])
        .filter((shell) => shell.compatible === true && shell.hidden !== true);

      return h('div', { ref: box, style: styles.composerWrap },
        h('button', {
          type: 'button',
          style: { ...styles.composerButton, ...(open === true ? styles.composerButtonOpen : null) },
          title: current === null
            ? t('composerTitle')
            : `${t('composerTitle')}${sessionInfo !== null && followGlobal === false ? `（${t('composerSession')}）` : ''}：${current.label}`,
          'aria-haspopup': 'listbox',
          'aria-expanded': open === true,
          disabled: busy,
          onClick: () => setOpen((value) => !value),
        },
          h('span', { style: styles.composerGlyph }, '>_'),
          h('span', { style: styles.composerLabel }, current === null ? t('composerNone') : shortShellLabel(current.label)),
          h('span', { style: styles.composerCaret }, open === true ? '▴' : '▾')),
        open === true
          ? h('div', { style: styles.composerPanel, role: 'listbox', 'aria-label': t('composerTitle') },
            h('div', { style: styles.composerHeader }, sessionId.length > 0 ? t('composerHeaderSession') : t('composerHeader')),
            error !== null
              ? h('p', { style: { ...styles.statusLine, ...styles.statusBad, margin: '2px 0 6px' }, role: 'alert' }, error)
              : null,
            h('button', {
              type: 'button',
              style: { ...styles.composerItem, ...(followGlobal ? styles.composerItemActive : null) },
              disabled: busy,
              onClick: () => choose(null),
            },
              h('span', { style: styles.composerCheck }, followGlobal ? '✓' : ''),
              h('span', { style: { flex: '1 1 auto' } }, t('composerFollowGlobal')),
              followGlobal && current !== null
                ? h('span', { style: styles.composerItemSub }, shortShellLabel(current.label))
                : null),
            shells.map((shell) => {
              const saved = savedPath.length > 0 && shell.path === savedPath
                && (shell.distro ?? '') === savedDistro;
              return h('button', {
                key: optionValue(shell),
                type: 'button',
                style: { ...styles.composerItem, ...(saved ? styles.composerItemActive : null) },
                disabled: busy,
                title: shell.path,
                onClick: () => choose(shell),
              },
                h('span', { style: styles.composerCheck }, saved ? '✓' : ''),
                h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  shortShellLabel(shell.label)),
                versionNote(shell.version));
            }),
            h('div', { style: styles.composerDivider }),
            h('button', {
              type: 'button',
              style: styles.composerItem,
              disabled: busy,
              title: t('composerHideHint'),
              onClick: hide,
            },
              h('span', { style: styles.composerCheck }, ''),
              h('span', { style: { flex: '1 1 auto', color: 'var(--dsw-alias-label-secondary)' } }, t('composerHide'))))
          : null);
    }

    // --- Background jobs panel (rendered inside dsh-better-sidebar) --------

    /** Extra styles for the jobs panel. */
    /** Parse the actual shell identity recorded by the Host executor. */
    function executionFacts(text) {
      const source = String(text ?? '');
      return {
        label: /^\[shell: ([^\]]+)\]$/m.exec(source)?.[1],
        path: /^\[shell-path: ([^\]]*)\]$/m.exec(source)?.[1],
        sessionConsent: /^\[sandbox: session-consent: ([^\]]+)\]$/m.exec(source)?.[1],
      };
    }

    /** The execution markers belong in the badge, not in the output body. */
    function stripExecutionFacts(text) {
      return String(text ?? '').split('\n')
        .filter((line) => !/^\[shell: [^\]]+\]$/.test(line)
          && !/^\[shell-path: [^\]]*\]$/.test(line)
          && !/^\[sandbox: session-consent: [^\]]+\]$/.test(line))
        .join('\n');
    }

    /** Parse the stock final exit/signal marker without changing its contract. */
    function executionExit(text, settled, isError) {
      const signal = /(?:^|\n)\[killed by signal: ([^\]\n]+)\]\s*$/.exec(text);
      if (signal !== null) return { output: text.slice(0, signal.index), signal: signal[1], exitCode: undefined };
      const exit = /(?:^|\n)\[exit code: (\d+)\]\s*$/.exec(text);
      if (exit !== null) return { output: text.slice(0, exit.index), signal: undefined, exitCode: Number(exit[1]) };
      return { output: text, signal: undefined, exitCode: settled && !isError ? 0 : undefined };
    }

    /**
     * The official DSH 0.4 marker for a foreground command that outlived its
     * timeout and continues as a background job (same literal as
     * `PROMOTED_MARKER` in dsh-client-ui-tool). A result ending with it has no
     * exit status: the card must not invent `exit 0` or show an exit badge.
     */
    const promotedNotice = /(?:^|\n)\[still running after [^;\n]+ms; moved to background job ([^\]\n]+)\]\s*$/;

    /** Job id of a promoted result, or null for a normal result. */
    function promotedJobOf(text) {
      const match = promotedNotice.exec(String(text ?? ''));
      return match === null ? null : match[1];
    }

    function cardDisplayCwd(workdir, sessionCwd) {
      const base = workdir || sessionCwd || '';
      if (!workdir || !sessionCwd || /^(?:[A-Za-z]:|[/\\])/.test(workdir)) return base;
      return `${sessionCwd.replace(/[/\\]+$/, '')}${sessionCwd.includes('\\') ? '\\' : '/'}${workdir}`;
    }

    /**
     * Read the fields of one shell tool call from the argument view DSH hands
     * to tool rows. Current DSH versions pass a lazy PartialArguments reader
     * (`text()` / `value()`) that is also readable while the tool is still
     * preparing or running; older payloads and stored results may be plain
     * objects. Accepting both lets the card show the command and its
     * description during execution instead of only after the result lands.
     */
    function shellToolArgs(args) {
      const read = (key) => {
        if (args === null || typeof args !== 'object') return undefined;
        if (typeof args.text === 'function') {
          const text = args.text(key);
          if (typeof text === 'string') return text;
        }
        if (typeof args.value === 'function') {
          const value = args.value(key);
          if (value !== undefined) return value;
        }
        return args[key];
      };
      const asString = (value) => (typeof value === 'string' ? value : '');
      return {
        command: asString(read('command')),
        description: asString(read('description')),
        label: asString(read('label')),
        workdir: asString(read('workdir')),
      };
    }

    /**
     * Remove terminal control sequences from captured command output, so the
     * card's <pre> shows the text a terminal would show instead of raw color
     * codes such as `[32mVITE[39m`. Handles SGR colors, other CSI sequences,
     * OSC sequences (titles, hyperlinks), and two-character escapes.
     */
    function stripAnsi(text) {
      return String(text ?? '').replace(
        /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\|$)|[PX^_][^\x1b]*(?:\x1b\\|$)|\[[0-?]*[ -/]*$|(?![\[\]PX^_])[ -/]*[0-~]|$)/g,
        '',
      );
    }

    /**
     * Remove terminal control sequences while keeping SGR color escapes, so a
     * log detail view can drop OSC/private-CSI noise and still render colors.
     */
    function stripNonSgrAnsi(text) {
      return String(text ?? '').replace(
        /\x1b(?:\[(?![0-9;:]*m)[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\|$)|[PX^_][^\x1b]*(?:\x1b\\|$)|\[[0-?]*[ -/]*$|(?![\[\]PX^_])[ -/]*[0-~]|$)/g,
        '',
      );
    }

    const toolCardStyles = {
      root: { padding: '3px 0', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '20px' },
      row: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0, cursor: 'pointer', userSelect: 'none' },
      chevron: { width: '12px', flex: 'none', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'monospace' },
      tool: { flex: 'none', color: 'var(--dsw-alias-label-primary)', fontWeight: 500 },
      summary: { minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      badge: { flex: 'none', maxWidth: '260px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', padding: '0 7px', borderRadius: '999px', border: '1px solid var(--dsw-alias-border-l1)', color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-bg-layer-1)', fontSize: '11px', lineHeight: '18px' },
      exit: { flex: 'none', fontFamily: 'ui-monospace, monospace', fontSize: '11px', lineHeight: '18px' },
      body: { margin: '5px 0 7px 19px', overflow: 'hidden', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-1)' },
      meta: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '6px 10px', borderBottom: '1px solid var(--dsw-alias-border-l1)', color: 'var(--dsw-alias-label-secondary)', fontSize: '11px' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', wordBreak: 'break-all' },
      sectionLabel: { padding: '6px 10px 0', color: 'var(--dsw-alias-label-secondary)', fontSize: '11px' },
      pre: { margin: 0, padding: '7px 10px 9px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--dsw-alias-label-primary)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px', lineHeight: '18px' },
      output: { borderTop: '1px solid var(--dsw-alias-border-l1)', maxHeight: '360px', overflow: 'auto' },
      actions: { display: 'flex', gap: '6px', padding: '6px 10px', borderTop: '1px solid var(--dsw-alias-border-l1)' },
      action: { padding: '2px 8px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '6px', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: '11px' },
    };

    /**
     * Shell tool row with the actual execution identity, cwd and exit status.
     * The stock card remains responsible for every other tool; this keyed view
     * is registered only for bash/pwsh.
     */
    function ShellToolCard(props) {
      const t = props.t;
      const block = props.block ?? {};
      const settled = props.phase === 'result';
      const call = block.call ?? block;
      let args = call.args && typeof call.args === 'object' ? call.args : null;
      if (args === null && typeof call.argsRaw === 'string') {
        try {
          const parsed = JSON.parse(call.argsRaw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
        } catch { /* preparing args may be incomplete */ }
      }
      const argView = shellToolArgs(args);
      const command = argView.command;
      const description = argView.description;
      const raw = (block.content ?? []).map((part) => part.type === 'text' ? part.text : '').filter(Boolean).join('\n');
      const facts = executionFacts(raw);
      const isError = block.isError === true || block.error !== undefined;
      const strippedRaw = stripExecutionFacts(raw);
      // A promoted result ends with the official marker, not an exit status.
      const promotedJob = settled && !isError ? promotedJobOf(strippedRaw) : null;
      const tail = promotedJob !== null
        ? { output: strippedRaw, signal: undefined, exitCode: undefined }
        : executionExit(strippedRaw, settled, isError);
      const cwd = cardDisplayCwd(argView.workdir, props.cwd);
      const disclosure = props.useDisclosure();
      const [fallbackOpen, setFallbackOpen] = React.useState(false);
      const expanded = disclosure?.expanded ?? fallbackOpen;
      const toggle = disclosure?.toggle ?? (() => setFallbackOpen((value) => !value));
      const [copied, setCopied] = React.useState('');
      const copy = async (key, text, event) => {
        event.stopPropagation();
        try {
          await navigator.clipboard.writeText(text);
          setCopied(key);
        } catch { /* clipboard may be unavailable */ }
      };
      const expandable = command !== '' || description !== '' || raw !== '';
      const open = expanded && expandable;
      const failed = isError || tail.signal !== undefined || (tail.exitCode !== undefined && tail.exitCode !== 0);
      const exitLabel = tail.signal !== undefined ? tail.signal : tail.exitCode !== undefined ? `${t('cardExit')} ${tail.exitCode}` : '';
      const shellBadge = facts.label || facts.sessionConsent
        ? h(React.Fragment, null,
          facts.label
            ? h('span', { key: 'shell', style: toolCardStyles.badge, title: facts.path || facts.label }, shellDisplayLabel(facts.label))
            : null,
          facts.sessionConsent
            ? h('span', {
              key: 'session-consent',
              style: { ...toolCardStyles.badge, marginLeft: '4px' },
              title: t('sessionUnconfined'),
            }, t('sessionUnconfined'))
            : null)
        : null;
      // While the command runs and the card is open, poll the plugin's own
      // mirror of the captured output so the reader can see progress before
      // the settled result arrives.
      const liveCallId = typeof props.callId === 'string' ? props.callId : '';
      const [live, setLive] = React.useState(null);
      React.useEffect(() => {
        if (settled || !open || liveCallId === '') {
          setLive(null);
          return undefined;
        }
        let cancelled = false;
        const poll = async () => {
          try {
            const data = await request(`/live?callId=${encodeURIComponent(liveCallId)}`);
            if (!cancelled) setLive(data);
          } catch {
            // The command may have finished between polls; the settled card takes over.
          }
        };
        void poll();
        const timer = setInterval(poll, 400);
        return () => {
          cancelled = true;
          clearInterval(timer);
        };
      }, [settled, open, liveCallId]);
      const liveText = live === null ? '' : String(live.output ?? '');
      const outputText = stripAnsi(tail.output);
      const liveOutputText = stripAnsi(liveText);
      const actionButton = (key, label, text) => h('button', {
        key, type: 'button', style: toolCardStyles.action,
        onClick: (event) => copy(key, text, event),
      }, copied === key ? t('bgCopied') : label);

      return h('div', { style: toolCardStyles.root },
        h('div', {
          style: toolCardStyles.row,
          role: expandable ? 'button' : undefined,
          tabIndex: expandable ? 0 : undefined,
          'aria-expanded': expandable ? open : undefined,
          onClick: expandable ? toggle : undefined,
          onKeyDown: expandable ? (event) => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); }
          } : undefined,
        },
          h('span', { style: toolCardStyles.chevron }, expandable ? (open ? '▾' : '▸') : '›'),
          h('span', { style: toolCardStyles.tool }, props.toolName),
          shellBadge,
          h('span', { style: { ...toolCardStyles.summary, ...(failed ? { color: 'var(--dsw-alias-state-error-primary)' } : {}) } },
            description || (!settled ? t('cardRunning') : command)),
          promotedJob !== null
            ? h('span', { key: 'promoted', style: { ...toolCardStyles.badge, marginLeft: '4px' }, title: promotedJob }, t('bgPromoted'))
            : exitLabel ? h('span', { style: { ...toolCardStyles.exit, color: failed ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)' } }, exitLabel) : null),
        open
          ? h('div', { style: toolCardStyles.body },
            h('div', { style: toolCardStyles.meta },
              shellBadge,
              cwd ? h('span', { style: toolCardStyles.mono, title: cwd }, cwd) : null,
              facts.path ? h('span', { style: toolCardStyles.mono, title: facts.path }, facts.path) : null),
            command ? h('div', null,
              h('div', { style: toolCardStyles.sectionLabel }, t('cardCommand')),
              h('pre', { style: toolCardStyles.pre }, command)) : null,
            settled ? h('div', { style: toolCardStyles.output },
              h('div', { style: toolCardStyles.sectionLabel }, t('cardOutput')),
              h('pre', { style: { ...toolCardStyles.pre, ...(isError ? { color: 'var(--dsw-alias-state-error-primary)' } : {}) } },
                outputText.trim() === '' ? t('cardNoOutput') : outputText.replace(/\n+$/, '')))
              : live === null ? null : h('div', { style: toolCardStyles.output },
                h('div', { style: toolCardStyles.sectionLabel }, t('cardLiveOutput')),
                h('pre', { style: toolCardStyles.pre },
                  liveOutputText.trim() === '' ? t('cardNoLiveOutput') : liveOutputText.replace(/\n+$/, '')),
                live.truncated === true
                  ? h('div', { style: { ...toolCardStyles.sectionLabel, paddingTop: 0 } }, t('cardLiveTruncated'))
                  : null),
            h('div', { style: toolCardStyles.actions },
              command ? actionButton('command', t('bgCopyCommand'), command) : null,
              settled
                ? actionButton('output', t('bgCopyLog'), outputText)
                : liveOutputText !== '' ? actionButton('live-output', t('bgCopyLog'), liveOutputText) : null,
              typeof props.inspect === 'function' ? h('button', {
                type: 'button', style: toolCardStyles.action,
                onClick: (event) => { event.stopPropagation(); props.inspect(); },
              }, t('cardInspect')) : null))
          : null);
    }

    /** Parse the stable result line written by the bg_start tool. */
    function backgroundStartOutcome(raw) {
      const source = String(raw ?? '');
      const failed = /(?:^|\n)bg_start failed: ([^\n]*)/.exec(source);
      if (failed !== null) {
        return { jobId: '', pid: '', shellLabel: '', cwd: '', failed: true, error: failed[1] };
      }
      const started = /(?:^|\n)started background job (\S+) \(pid ([^,]+), ([^)]+)\) in ([^\n]*)/.exec(source);
      if (started === null) {
        return { jobId: '', pid: '', shellLabel: '', cwd: '', failed: false, error: '' };
      }
      return {
        jobId: started[1],
        pid: started[2],
        shellLabel: started[3],
        cwd: started[4],
        failed: false,
        error: '',
      };
    }

    const BACKGROUND_TERMINAL_STATUSES = new Set(['exited', 'killed', 'failed']);
    const BACKGROUND_CARD_LOG_LIMIT = 64 * 1024;
    const BACKGROUND_CARD_CACHE_PREFIX = 'dsh-shell-switch.bgcard.v1:';
    const BACKGROUND_CARD_CACHE_INDEX = 'dsh-shell-switch.bgcard.v1.index';
    const BACKGROUND_CARD_CACHE_MAX_ENTRIES = 60;
    const BACKGROUND_CARD_CACHE_MAX_CHARS = 600000;

    /** One compact status label and failure flag for a background job row. */
    function backgroundJobRowState(job, t) {
      if (job === null || job === undefined) return { label: '', failed: false };
      if (job.status === 'running' || job.status === 'orphan') return { label: t('cardRunning'), failed: false };
      if (job.status === 'stopping') return { label: t('bgStopping'), failed: false };
      if (job.status === 'failed') {
        return {
          label: Number.isFinite(job.exitCode) ? `${t('cardExit')} ${job.exitCode}` : t('bgEndFailed'),
          failed: true,
        };
      }
      if (Number.isFinite(job.exitCode)) {
        return { label: `${t('cardExit')} ${job.exitCode}`, failed: job.exitCode !== 0 };
      }
      return { label: t('bgEnded'), failed: false };
    }

    /** One browser-cache key per tool call; the final snapshot outlives the job list. */
    function backgroundCardCacheKey(sessionId, callId, jobId) {
      return `${BACKGROUND_CARD_CACHE_PREFIX}${String(sessionId ?? '')}:${String(callId ?? '')}:${String(jobId ?? '')}`;
    }

    /** Restore a finalized card from this browser's cache, when present. */
    function readBackgroundCardCache(key, jobId) {
      try {
        if (typeof localStorage === 'undefined') return null;
        const raw = localStorage.getItem(key);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (parsed === null || parsed.v !== 1 || parsed.jobId !== jobId
          || parsed.job === null || typeof parsed.job !== 'object') return null;
        return {
          job: parsed.job,
          text: typeof parsed.text === 'string' ? parsed.text : '',
          truncated: parsed.truncated === true,
        };
      } catch {
        return null;
      }
    }

    /**
     * Save a finalized card, keeping a bounded number/size of entries so this
     * browser cache can never grow without limit. Storage failures are ignored:
     * the server-side archive still covers the current page.
     */
    function writeBackgroundCardCache(key, jobId, job, text, truncated) {
      try {
        if (typeof localStorage === 'undefined' || job === null || typeof job !== 'object') return;
        const snapshot = {
          v: 1,
          jobId,
          job: {
            id: job.id,
            label: job.label,
            shellLabel: job.shellLabel,
            cwd: job.cwd,
            pid: job.pid,
            status: job.status,
            exitCode: job.exitCode,
            endedAt: job.endedAt,
            startedAt: job.startedAt,
            error: job.error,
          },
          text: typeof text === 'string' ? text.slice(-BACKGROUND_CARD_LOG_LIMIT) : '',
          truncated: truncated === true,
          savedAt: Date.now(),
        };
        const serialized = JSON.stringify(snapshot);
        let index = [];
        try {
          const raw = localStorage.getItem(BACKGROUND_CARD_CACHE_INDEX);
          const parsed = raw === null ? [] : JSON.parse(raw);
          if (Array.isArray(parsed)) {
            index = parsed.filter((entry) => entry !== null && typeof entry === 'object'
              && typeof entry.key === 'string' && entry.key !== key);
          }
        } catch {
          index = [];
        }
        const totalChars = () => index.reduce((sum, entry) => sum + (Number(entry.chars) || 0), 0);
        while (index.length > 0 && (index.length >= BACKGROUND_CARD_CACHE_MAX_ENTRIES
          || totalChars() + serialized.length > BACKGROUND_CARD_CACHE_MAX_CHARS)) {
          const oldest = index.shift();
          try { localStorage.removeItem(oldest.key); } catch { /* ignore */ }
        }
        localStorage.setItem(key, serialized);
        index.push({ key, chars: serialized.length, at: snapshot.savedAt });
        localStorage.setItem(BACKGROUND_CARD_CACHE_INDEX, JSON.stringify(index));
      } catch {
        // Storage may be unavailable or full; keep the server archive as fallback.
      }
    }

    /**
     * A bg_start call rendered like the shell cards. The start tool returns as
     * soon as the process is detached, so the card keeps following the job's
     * status and streams its log through the same /jobs endpoints as the
     * background-jobs panel until the job ends.
     */
    function BackgroundStartCard(props) {
      const t = props.t;
      const block = props.block ?? {};
      const settled = props.phase === 'result';
      const call = block.call ?? block;
      let args = call.args && typeof call.args === 'object' ? call.args : null;
      if (args === null && typeof call.argsRaw === 'string') {
        try {
          const parsed = JSON.parse(call.argsRaw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
        } catch { /* preparing args may be incomplete */ }
      }
      const argView = shellToolArgs(args);
      const command = argView.command;
      const label = argView.label;
      const raw = (block.content ?? []).map((part) => part.type === 'text' ? part.text : '').filter(Boolean).join('\n');
      const start = backgroundStartOutcome(raw);
      const hasJob = start.jobId !== '';
      const callError = block.isError === true || block.error !== undefined;
      const errorText = start.failed
        ? start.error
        : callError
          ? (raw.trim() !== '' ? raw.trim() : [block.error?.name, block.error?.code].filter(Boolean).join(': ') || t('cardStartFailed'))
          : '';

      const disclosure = props.useDisclosure();
      const [fallbackOpen, setFallbackOpen] = React.useState(false);
      const expanded = disclosure?.expanded ?? fallbackOpen;
      const toggle = disclosure?.toggle ?? (() => setFallbackOpen((value) => !value));
      const [copied, setCopied] = React.useState('');
      const copy = async (key, text, event) => {
        event.stopPropagation();
        try {
          await navigator.clipboard.writeText(text);
          setCopied(key);
        } catch { /* clipboard may be unavailable */ }
      };

      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      const callId = typeof props.callId === 'string' ? props.callId : '';
      const cacheKey = hasJob ? backgroundCardCacheKey(sessionId, callId, start.jobId) : '';
      const [job, setJob] = React.useState(null);
      const [jobGone, setJobGone] = React.useState(false);
      const [cacheChecked, setCacheChecked] = React.useState(false);
      const [hasFinal, setHasFinal] = React.useState(false);
      const [logText, setLogText] = React.useState('');
      const [logTruncated, setLogTruncated] = React.useState(false);
      const logRef = React.useRef('');
      const truncatedRef = React.useRef(false);
      const offsetRef = React.useRef(0);
      const epochRef = React.useRef(-1);
      const jobTerminal = job !== null && BACKGROUND_TERMINAL_STATUSES.has(job.status);

      // Once the job settles, its final state and output are kept by this card
      // itself (browser cache + the plugin's bounded card archive). Clearing
      // the sidebar list can therefore no longer take the card's output away.
      React.useEffect(() => {
        if (!hasJob) return undefined;
        let alive = true;
        setCacheChecked(false);
        setHasFinal(false);
        setJobGone(false);
        setJob(null);
        setLogText('');
        setLogTruncated(false);
        logRef.current = '';
        truncatedRef.current = false;
        offsetRef.current = 0;
        epochRef.current = -1;
        const cached = readBackgroundCardCache(cacheKey, start.jobId);
        if (cached !== null) {
          logRef.current = cached.text;
          truncatedRef.current = cached.truncated;
          setJob(cached.job);
          setLogText(cached.text);
          setLogTruncated(cached.truncated);
          setHasFinal(true);
        }
        setCacheChecked(true);
        return () => { alive = false; };
      }, [hasJob, cacheKey, start.jobId]);

      // Follow the job even while the card is collapsed. The per-job card
      // endpoint answers for quick/silent jobs and for jobs already removed
      // from the sidebar, so this never depends on the sidebar list.
      React.useEffect(() => {
        if (!hasJob || !cacheChecked || hasFinal || jobTerminal) return undefined;
        let cancelled = false;
        let timer = null;
        let failures = 0;
        const tick = async () => {
          try {
            const data = await request(`/jobs/${encodeURIComponent(start.jobId)}/card?state=1`);
            if (cancelled) return;
            if (!data || data.ok !== true || !data.job) {
              setJobGone(true);
              return;
            }
            failures = 0;
            setJobGone(false);
            setJob(data.job);
            if (BACKGROUND_TERMINAL_STATUSES.has(data.job.status)) return;
          } catch {
            if (cancelled) return;
            failures += 1;
            if (failures >= 3) {
              setJobGone(true);
              return;
            }
          }
          if (!cancelled) timer = setTimeout(tick, 1500);
        };
        void tick();
        return () => {
          cancelled = true;
          if (timer !== null) clearTimeout(timer);
        };
      }, [hasJob, cacheChecked, hasFinal, jobTerminal, start.jobId]);

      const expandable = command !== '' || label !== '' || raw !== '';
      const open = expanded && expandable;
      const running = !settled || (hasJob && !hasFinal && !jobGone && (job === null || !jobTerminal));

      // Stream the live log while expanded. Offset + epoch keep each chunk
      // once; a head-trim resets the local text instead of duplicating it.
      React.useEffect(() => {
        if (!open || !hasJob || !cacheChecked || hasFinal || jobTerminal || jobGone) return undefined;
        let cancelled = false;
        let timer = null;
        const tick = async () => {
          try {
            const query = new URLSearchParams();
            query.set('offset', String(offsetRef.current));
            if (epochRef.current >= 0) query.set('epoch', String(epochRef.current));
            const read = await request(`/jobs/${encodeURIComponent(start.jobId)}/card?${query.toString()}`);
            if (cancelled) return;
            if (read.job) setJob(read.job);
            if (Number.isFinite(read.epoch)) epochRef.current = read.epoch;
            const chunk = typeof read.text === 'string' ? read.text : '';
            if (read.reset === true) logRef.current = chunk;
            else if (chunk.length > 0) logRef.current += chunk;
            let next = logRef.current;
            let truncated = truncatedRef.current;
            if (next.length > BACKGROUND_CARD_LOG_LIMIT) {
              next = next.slice(next.length - BACKGROUND_CARD_LOG_LIMIT);
              truncated = true;
              logRef.current = next;
            }
            truncatedRef.current = truncated;
            setLogText(next);
            if (Number.isFinite(read.offset)) offsetRef.current = read.offset;
            if (read.eof === true) return;
            if (read.job && BACKGROUND_TERMINAL_STATUSES.has(read.job.status)) return;
          } catch {
            // A transient read failure must not freeze live output; retry on
            // the next tick instead of giving up until the job settles.
          }
          if (!cancelled) timer = setTimeout(tick, 1000);
        };
        void tick();
        return () => {
          cancelled = true;
          if (timer !== null) clearTimeout(timer);
        };
      }, [open, hasJob, cacheChecked, hasFinal, jobTerminal, jobGone, start.jobId]);

      // On settlement replace the live text with the complete final tail and
      // keep it for future renders, reloads and sidebar cleanups.
      React.useEffect(() => {
        if (!hasJob || !cacheChecked || hasFinal || !jobTerminal) return undefined;
        let cancelled = false;
        const finalize = async () => {
          let finalJob = job;
          let text = logRef.current;
          let truncated = truncatedRef.current;
          try {
            const read = await request(`/jobs/${encodeURIComponent(start.jobId)}/card?tail=1&limit=${BACKGROUND_CARD_LOG_LIMIT}`);
            if (!cancelled && read && read.ok === true) {
              if (read.job) finalJob = read.job;
              if (typeof read.text === 'string') {
                text = read.text;
                truncated = read.truncated === true;
              }
            }
          } catch { /* keep whatever live text we already have */ }
          if (cancelled) return;
          if (text.length > BACKGROUND_CARD_LOG_LIMIT) {
            text = text.slice(text.length - BACKGROUND_CARD_LOG_LIMIT);
            truncated = true;
          }
          logRef.current = text;
          truncatedRef.current = truncated;
          setJob(finalJob);
          setLogText(text);
          setLogTruncated(truncated);
          writeBackgroundCardCache(cacheKey, start.jobId, finalJob, text, truncated);
          setHasFinal(true);
        };
        void finalize();
        return () => { cancelled = true; };
      }, [hasJob, cacheChecked, hasFinal, jobTerminal, job, start.jobId, cacheKey]);

      const rowState = backgroundJobRowState(job, t);
      let statusLabel = '';
      let statusFailed = false;
      if (!settled) {
        statusLabel = t('cardRunning');
      } else if (start.failed || callError) {
        statusLabel = t('cardStartFailed');
        statusFailed = true;
      } else if (job !== null) {
        statusLabel = rowState.label;
        statusFailed = rowState.failed;
      } else if (hasJob && jobGone) {
        statusLabel = t('cardJobMissing');
      } else if (hasJob) {
        statusLabel = t('cardRunning');
      }
      const failed = statusFailed;
      const shellLabel = job?.shellLabel || start.shellLabel || '';
      const shellBadge = shellLabel !== ''
        ? h('span', { key: 'shell', style: toolCardStyles.badge, title: shellLabel }, shellDisplayLabel(shellLabel))
        : null;
      const cwd = job?.cwd || start.cwd || cardDisplayCwd(argView.workdir, props.cwd);
      const pid = job?.pid !== undefined && job?.pid !== null ? String(job.pid) : start.pid;
      const summary = label || command || (hasJob ? start.jobId : '');
      const actionButton = (key, actionLabel, text) => h('button', {
        key, type: 'button', style: toolCardStyles.action,
        onClick: (event) => copy(key, text, event),
      }, copied === key ? t('bgCopied') : actionLabel);
      const emptyOutputText = running
        ? t('cardNoLiveOutput')
        : (job === null && jobGone ? t('cardJobMissing') : t('cardNoOutput'));
      const outputText = stripAnsi(logText);

      return h('div', { style: toolCardStyles.root },
        h('div', {
          style: toolCardStyles.row,
          role: expandable ? 'button' : undefined,
          tabIndex: expandable ? 0 : undefined,
          'aria-expanded': expandable ? open : undefined,
          onClick: expandable ? toggle : undefined,
          onKeyDown: expandable ? (event) => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); }
          } : undefined,
        },
          h('span', { style: toolCardStyles.chevron }, expandable ? (open ? '▾' : '▸') : '›'),
          h('span', { style: toolCardStyles.tool, title: props.toolName }, t('cardBackground')),
          shellBadge,
          h('span', { style: { ...toolCardStyles.summary, ...(failed ? { color: 'var(--dsw-alias-state-error-primary)' } : {}) } }, summary),
          statusLabel !== '' ? h('span', {
            style: {
              ...toolCardStyles.exit,
              color: failed ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
            },
          }, statusLabel) : null),
        open
          ? h('div', { style: toolCardStyles.body },
            h('div', { style: toolCardStyles.meta },
              shellBadge,
              cwd ? h('span', { style: toolCardStyles.mono, title: cwd }, cwd) : null,
              pid !== '' && pid !== '?' ? h('span', { style: toolCardStyles.mono }, `pid ${pid}`) : null,
              hasJob ? h('span', { style: toolCardStyles.mono, title: t('cardJobId') }, start.jobId) : null),
            command ? h('div', null,
              h('div', { style: toolCardStyles.sectionLabel }, t('cardCommand')),
              h('pre', { style: toolCardStyles.pre }, command)) : null,
            errorText !== '' ? h('div', null,
              h('div', { style: toolCardStyles.sectionLabel }, t('cardError')),
              h('pre', { style: { ...toolCardStyles.pre, color: 'var(--dsw-alias-state-error-primary)' } }, errorText)) : null,
            hasJob ? h('div', { style: toolCardStyles.output },
              h('div', { style: toolCardStyles.sectionLabel }, running ? t('cardLiveOutput') : t('cardOutput')),
              h('pre', { style: { ...toolCardStyles.pre, ...(failed ? { color: 'var(--dsw-alias-state-error-primary)' } : {}) } },
                outputText.trim() === ''
                  ? emptyOutputText
                  : outputText.replace(/\n+$/, '')),
              logTruncated
                ? h('div', { style: { ...toolCardStyles.sectionLabel, paddingTop: 0 } }, t('cardBgTruncated'))
                : null) : null,
            h('div', { style: toolCardStyles.actions },
              command ? actionButton('command', t('bgCopyCommand'), command) : null,
              hasJob && outputText !== '' ? actionButton('output', t('bgCopyLog'), outputText) : null,
              typeof props.inspect === 'function' ? h('button', {
                type: 'button', style: toolCardStyles.action,
                onClick: (event) => { event.stopPropagation(); props.inspect(); },
              }, t('cardInspect')) : null))
          : null);
    }

    const jobStyles = {
      root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, fontSize: '12px', color: 'var(--dsw-alias-label-primary)' },

      // --- top bars ------------------------------------------------------
      toolbar: { display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 10px 6px', flexWrap: 'wrap' },
      seg: { display: 'inline-flex', alignItems: 'center', gap: '2px', padding: '2px', borderRadius: '8px', background: 'rgba(127, 127, 127, 0.12)' },
      segBtn: (active) => ({
        padding: '3px 8px', fontSize: '12px', lineHeight: '18px', cursor: 'pointer',
        border: 'none', borderRadius: '6px', background: active ? 'var(--dsw-alias-bg-layer-1)' : 'transparent',
        color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        fontWeight: active ? 600 : 400,
        boxShadow: active ? '0 1px 2px rgba(0, 0, 0, 0.08)' : 'none',
      }),
      countPill: { padding: '1px 8px', borderRadius: '999px', background: 'rgba(127, 127, 127, 0.12)', color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', lineHeight: '18px' },
      spacer: { flex: '1 1 auto' },
      options: { display: 'flex', alignItems: 'center', gap: '6px 16px', padding: '0 12px 8px', flexWrap: 'wrap', borderBottom: '1px solid var(--dsw-alias-border-l1)' },
      optLabel: { display: 'inline-flex', alignItems: 'center', gap: '7px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', userSelect: 'none' },
      switchBox: { position: 'relative', display: 'inline-flex', width: '30px', height: '17px', flex: '0 0 auto' },
      switchInput: { position: 'absolute', inset: 0, width: '100%', height: '100%', margin: 0, opacity: 0, cursor: 'pointer' },
      switchTrack: { position: 'absolute', inset: 0, borderRadius: '999px', background: 'rgba(127, 127, 127, 0.28)', transition: 'background .15s' },
      switchTrackOn: { background: 'var(--dsw-alias-brand-primary)' },
      switchKnob: { position: 'absolute', top: '2px', width: '13px', height: '13px', borderRadius: '50%', background: '#fff', boxShadow: '0 1px 2px rgba(0, 0, 0, 0.25)', transition: 'left .15s', pointerEvents: 'none' },
      optNum: { width: '46px', boxSizing: 'border-box', padding: '2px 6px', fontSize: '12px', lineHeight: '16px', borderRadius: '6px', border: '1px solid rgba(127, 127, 127, 0.35)', background: 'transparent', color: 'var(--dsw-alias-label-primary)' },

      // --- list ----------------------------------------------------------
      scroller: { flex: '1 1 auto', overflow: 'auto', minHeight: 0, padding: '10px 12px 14px', display: 'grid', gap: '12px', alignContent: 'start' },
      group: { display: 'grid', gap: '6px', minWidth: 0 },
      groupHead: { display: 'flex', alignItems: 'center', gap: '6px', padding: '0 2px', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)', userSelect: 'none', minWidth: 0 },
      groupHeadClickable: { cursor: 'pointer' },
      caret: { width: '12px', flex: 'none', fontSize: '11px', opacity: 0.8 },
      groupTitle: { fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      groupCount: { color: 'var(--dsw-alias-label-secondary)', opacity: 0.75 },
      card: { border: '1px solid rgba(127, 127, 127, 0.16)', borderRadius: '12px', background: 'var(--dsw-alias-bg-layer-1)', overflow: 'hidden' },
      sectionHead: { display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 14px 4px', fontSize: '11.5px', lineHeight: '16px', color: 'var(--dsw-alias-label-secondary)' },
      sectionHeadBorder: { borderTop: '1px solid rgba(127, 127, 127, 0.12)' },
      sectionLabel: { fontWeight: 600, letterSpacing: '0.02em' },
      job: { display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '10px 14px', flexWrap: 'wrap' },
      jobBorder: { borderTop: '1px solid rgba(127, 127, 127, 0.12)' },
      dot: (tone) => ({ width: '8px', height: '8px', borderRadius: '50%', flex: '0 0 auto', marginTop: '6px', background: tone }),
      jobMain: { flex: '1 1 220px', minWidth: 0, display: 'grid', gap: '2px' },
      label: { fontSize: '13px', lineHeight: '1.5', color: 'var(--dsw-alias-label-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      command: { fontSize: '11.5px', lineHeight: '1.5', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
      meta: { fontSize: '11.5px', lineHeight: '1.5', color: 'var(--dsw-alias-label-secondary)', display: 'inline-flex', alignItems: 'center', flexWrap: 'wrap', columnGap: '8px', rowGap: '2px', minWidth: 0 },
      metaParts: { color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
      metaStatus: { fontWeight: 600, whiteSpace: 'nowrap' },
      metaTime: { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      jobActions: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px', rowGap: '4px', flex: '0 1 auto', marginLeft: 'auto', flexWrap: 'wrap' },
      minibtn: { padding: '4px 10px', fontSize: '12px', lineHeight: '16px', cursor: 'pointer', borderRadius: '7px', border: '1px solid rgba(127, 127, 127, 0.24)', background: 'rgba(127, 127, 127, 0.06)', color: 'var(--dsw-alias-label-primary)', whiteSpace: 'nowrap' },
      btnLog: { padding: '4px 10px', fontSize: '12px', lineHeight: '16px', cursor: 'pointer', borderRadius: '7px', border: '1px solid rgba(127, 127, 127, 0.24)', background: 'rgba(127, 127, 127, 0.06)', color: 'var(--dsw-alias-label-primary)', whiteSpace: 'nowrap' },
      toolBtn: { padding: '4px 8px', fontSize: '12px', lineHeight: '16px', cursor: 'pointer', borderRadius: '7px', border: '1px solid rgba(127, 127, 127, 0.24)', background: 'rgba(127, 127, 127, 0.06)', color: 'var(--dsw-alias-label-primary)', whiteSpace: 'nowrap' },
      btnLogOpen: { padding: '4px 10px', fontSize: '12px', lineHeight: '16px', cursor: 'pointer', borderRadius: '7px', border: '1px solid rgba(65, 118, 230, 0.30)', background: 'rgba(65, 118, 230, 0.08)', color: '#4176e6', whiteSpace: 'nowrap' },
      btnDanger: { padding: '4px 10px', fontSize: '12px', lineHeight: '16px', cursor: 'pointer', borderRadius: '7px', border: '1px solid rgba(236, 19, 19, 0.30)', background: 'rgba(236, 19, 19, 0.07)', color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'nowrap' },
      logWrap: { padding: '0 14px 12px' },
      logMeta: { fontSize: '11.5px', lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all', marginBottom: '6px' },
      empty: { padding: '28px 16px', textAlign: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: '12.5px', lineHeight: '1.7' },
      err: { margin: '0 12px 8px', padding: '8px 10px', borderRadius: '8px', background: 'rgba(236, 19, 19, 0.07)', color: 'var(--dsw-alias-state-error-primary)', fontSize: '12px', lineHeight: '1.5' },

      // --- terminal log: a fixed dark palette independent of the light/dark
      // theme, so it always reads as a real console. Colors are hard-coded on
      // purpose (a terminal is dark); no theme tokens leak in.
      term: { margin: 0, background: '#0d1117', color: '#c9d1d9', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '11.5px', lineHeight: 1.55, borderRadius: '10px', border: '1px solid #21262d', overflow: 'auto', boxShadow: 'inset 0 1px 3px rgba(0,0,0,0.5)' },
      termChrome: { display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 10px', background: '#161b22', borderBottom: '1px solid #21262d', borderTopLeftRadius: '10px', borderTopRightRadius: '10px' },
      termDot: (c) => ({ width: '9px', height: '9px', borderRadius: '50%', background: c }),
      termTitle: { flex: '1 1 auto', fontSize: '11px', color: '#8b949e', marginLeft: '4px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      termBody: { padding: '8px 0', display: 'block' },
      termLine: { display: 'flex', alignItems: 'flex-start', whiteSpace: 'pre-wrap', wordBreak: 'break-word', padding: '0 10px 0 0' },
      gutter: { flex: '0 0 auto', width: '40px', textAlign: 'right', paddingRight: '10px', paddingLeft: '8px', color: '#484f58', userSelect: 'none', WebkitUserSelect: 'none' },
      lineText: { flex: '1 1 auto', minWidth: 0 },
      termCmd: { paddingBottom: '4px', marginBottom: '4px', borderBottom: '1px solid #21262d' },
      lineErrBg: { background: 'rgba(248,81,73,0.14)' },
      lineWarnBg: { background: 'rgba(187,128,9,0.14)' },
      tokTime: { color: '#7d8590' },
      tokErr: { color: '#ff7b72', fontWeight: 600 },
      tokWarn: { color: '#d29922', fontWeight: 600 },
      tokInfo: { color: '#58a6ff' },
      tokDebug: { color: '#8b949e' },
      tokStr: { color: '#a5d6ff' },
      tokNum: { color: '#79c0ff' },
      tokUrl: { color: '#56d4dd', textDecoration: 'underline' },
      tokPath: { color: '#d2a8ff' },
      tokStack: { color: '#8b949e' },
      logBar: { display: 'flex', alignItems: 'center', gap: '6px', padding: '0 0 6px', flexWrap: 'wrap' },
      logSearch: { padding: '3px 8px', fontSize: '12px', borderRadius: '7px', border: '1px solid rgba(127, 127, 127, 0.3)', background: 'transparent', color: 'var(--dsw-alias-label-primary)' },
      logSearchWrap: { flex: '1 1 120px', minWidth: '80px', display: 'flex', alignItems: 'center', position: 'relative' },
      logSearchClear: { position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)', width: '18px', height: '18px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: '14px', lineHeight: 1, borderRadius: '50%' },
      followOn: { padding: '4px 9px', fontSize: '11.5px', lineHeight: '16px', cursor: 'pointer', borderRadius: '7px', border: 'none', background: 'var(--dsw-alias-brand-primary)', color: '#fff', whiteSpace: 'nowrap' },
      followOff: { padding: '4px 9px', fontSize: '11.5px', lineHeight: '16px', cursor: 'pointer', borderRadius: '7px', border: 'none', background: 'rgba(127, 127, 127, 0.14)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
      mark: { background: 'rgba(255,210,0,0.55)', color: '#0d1117', borderRadius: '2px' },
      modalMask: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' },
      modalBox: { display: 'flex', flexDirection: 'column', width: '90vw', maxWidth: '1100px', height: '85vh', background: 'var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-layer-2))', borderRadius: '12px', overflow: 'hidden', border: '1px solid var(--dsw-alias-border-l1)' },
      modalHead: { display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 14px', borderBottom: '1px solid var(--dsw-alias-border-l1)' },
      modalClose: { width: '28px', height: '28px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', padding: 0, borderRadius: '8px', border: '1px solid rgba(127, 127, 127, 0.24)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: '14px', lineHeight: 1 },
      modalBody: { display: 'flex', flexDirection: 'column', gap: '8px', flex: '1 1 auto', minHeight: 0, padding: '10px 14px 14px', boxSizing: 'border-box' },
      fullMeta: { display: 'flex', flexWrap: 'nowrap', alignItems: 'center', gap: '12px', minWidth: 0, fontSize: '11.5px', lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary)' },
      fullMetaLeft: { display: 'flex', alignItems: 'center', gap: '12px', flex: '0 0 auto', whiteSpace: 'nowrap' },
      fullMetaRight: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '12px', marginLeft: 'auto', minWidth: 0, overflow: 'hidden' },
      fullMetaItem: { minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
    };

    /** Hover feedback for the panel's small buttons (inline styles have no :hover). */
    const jobCss = [
      '.dsh-sw-act:hover{background:rgba(127,127,127,0.12)}',
      '.dsh-sw-jump:hover{background:rgba(127,127,127,0.14)}',
      '.dsh-sw-log:hover{background:rgba(127,127,127,0.14)}',
      '.dsh-sw-danger:hover{background:rgba(236,19,19,0.15)}',
      '.dsh-sw-clean:hover,.dsh-sw-copy:hover{background:rgba(127,127,127,0.14)}',
    ].join('');

    /** One compact switch + label for the jobs-panel options row. */
    const jobToggle = (checked, onChange, label, title, disabled) => h('label', {
      style: { ...jobStyles.optLabel, ...(disabled ? { opacity: 0.6, cursor: 'default' } : null) },
      title,
    },
      h('span', { style: jobStyles.switchBox },
        h('input', {
          type: 'checkbox', style: jobStyles.switchInput, checked, disabled,
          onChange: (event) => onChange(event.target.checked),
        }),
        h('span', { style: checked ? { ...jobStyles.switchTrack, ...jobStyles.switchTrackOn } : jobStyles.switchTrack }),
        h('span', { style: { ...jobStyles.switchKnob, left: checked ? '15px' : '2px' } })),
      h('span', null, label));

    /**
     * Human-friendly elapsed duration in the active UI language: Chinese
     * "2小时25分" / "20分14秒" / "18秒", English "2h 25m" / "20m 14s" / "18s".
     * Uses the same word choices and placeholders as the official session
     * panel so the two timers cannot alternate between Chinese and English.
     * Falls back to the compact English form when no translator is supplied.
     */
    function elapsed(from, to, t) {
      const totalSeconds = Math.floor(Math.max(0, (to ?? Date.now()) - (from ?? to ?? Date.now())) / 1000);
      const seconds = totalSeconds % 60;
      const totalMinutes = Math.floor(totalSeconds / 60);
      const minutes = totalMinutes % 60;
      const hours = Math.floor(totalMinutes / 60);
      if (typeof t === 'function') {
        if (hours > 0) return t('bgDurationHours', { hours, minutes });
        if (totalMinutes > 0) return t('bgDurationMinutes', { minutes: totalMinutes, seconds });
        return t('bgDurationSeconds', { seconds: totalSeconds });
      }
      if (hours > 0) return `${hours}h ${minutes}m`;
      if (totalMinutes > 0) return `${totalMinutes}m ${seconds}s`;
      return `${totalSeconds}s`;
    }

    /**
     * Collect one conversation's manager job times by every id the job has
     * carried. The official registry stamps its own startedAt when a live job
     * is re-registered after a plugin reload, so its projection is patched
     * from these manager times instead of rewriting the rendered DOM.
     */
    function managerTimesOf(activeJobs) {
      const times = new Map();
      for (const job of Array.isArray(activeJobs) ? activeJobs : []) {
        if (job === null || typeof job !== 'object' || typeof job.id !== 'string' || job.id.length === 0) continue;
        if (!Number.isFinite(job.startedAt)) continue;
        const time = {
          startedAt: job.startedAt,
          ...Number.isFinite(job.endedAt) ? { finishedAt: job.endedAt } : {},
        };
        for (const id of [job.id, ...(Array.isArray(job.registryIds) ? job.registryIds : [])]) {
          if (typeof id === 'string' && id.length > 0) times.set(id, time);
        }
      }
      return times;
    }

    /**
     * Replace official rows' registration/settlement times with the manager's
     * real times when an id matches. Returns the same array when nothing
     * changed, or a shallow patched copy (official rows are never mutated).
     */
    function preferManagerTimes(rows, times) {
      if (!Array.isArray(rows) || !(times instanceof Map) || times.size === 0) return rows;
      let changed = false;
      const next = rows.map((row) => {
        if (row === null || typeof row !== 'object' || row.id === undefined) return row;
        const time = times.get(String(row.id));
        if (time === undefined) return row;
        const startedAt = Number.isFinite(time.startedAt) ? time.startedAt : row.startedAt;
        const hasFinished = Number.isFinite(time.finishedAt);
        const finishedAt = hasFinished ? time.finishedAt : row.finishedAt;
        if (startedAt === row.startedAt && finishedAt === row.finishedAt) return row;
        changed = true;
        return { ...row, startedAt, ...(hasFinished ? { finishedAt } : {}) };
      });
      return changed ? next : rows;
    }

    /** Local "YYYY-MM-DD HH:mm:ss" for a timestamp in milliseconds. */
    function formatDateTime(ms) {
      const d = new Date(ms);
      if (!Number.isFinite(d.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    /** How a non-live job ended: manual stop, tool-call stop, normal exit or failure. */
    function jobEndKind(job) {
      if (job.status === 'killed') return job.killSource === 'manual' ? 'manual' : 'call';
      if (job.status === 'failed') return 'failed';
      if (job.exitCode !== null && job.exitCode !== undefined && job.exitCode !== 0) return 'failed';
      return 'normal';
    }

    /** The user-facing state text for one job ("finished · stopped by tool call"). */
    function jobStatusLabel(job, t) {
      if (job.status === 'running' || job.status === 'orphan') return t('bgRunning');
      if (job.status === 'stopping') return t('bgStopping');
      const base = t('bgEnded');
      const kind = jobEndKind(job);
      if (kind === 'manual') return `${base} · ${t('bgEndManual')}`;
      if (kind === 'call') return `${base} · ${t('bgEndCall')}`;
      if (kind === 'failed') {
        const label = `${base} · ${t('bgEndFailed')}`;
        return job.exitCode !== null && job.exitCode !== undefined && job.exitCode !== 0
          ? `${label} · ${t('bgExitCode').replace('{n}', String(job.exitCode))}`
          : label;
      }
      return `${base} · ${t('bgEndNormal')}`;
    }

    /** Only running is green and only failure is red; every other state is neutral. */
    function jobStatusTone(job) {
      if (job.status === 'running' || job.status === 'orphan') return 'var(--dsw-alias-state-success-primary)';
      if (job.status === 'failed') return 'var(--dsw-alias-state-error-primary)';
      if (job.status === 'exited' && job.exitCode !== null && job.exitCode !== undefined && job.exitCode !== 0) {
        return 'var(--dsw-alias-state-error-primary)';
      }
      return 'var(--dsw-alias-label-secondary)';
    }

    /** Short id for a session: drop the `session-` prefix, keep 8 hex chars. */
    function shortSession(id) {
      if (typeof id !== 'string' || id.length === 0) return '';
      const core = id.startsWith('session-') ? id.slice('session-'.length) : id;
      return core.length > 8 ? core.slice(0, 8) : core;
    }

    /** Last path segment of a directory (both / and \ separators). */
    function baseName(p) {
      if (typeof p !== 'string' || p.length === 0) return '';
      const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
      return parts[parts.length - 1] || p;
    }

    /**
     * A human label for an owner session: its working-directory basename when
     * known (a project name reads far better than a uuid), plus a short id so
     * two sessions in the same directory stay distinguishable.
     * @param {{ sessionId?: string, sessionCwd?: string, cwd?: string }} job - any job from that session.
     * @returns {string} the display label.
     */
    function sessionLabel(job) {
      const title = typeof job?.sessionTitle === 'string' ? job.sessionTitle.trim() : '';
      if (title.length > 0) return title;
      const id = shortSession(job?.sessionId);
      const dir = baseName(job?.sessionCwd || job?.cwd || '');
      if (dir && id) return `${dir} · ${id}`;
      if (dir) return dir;
      if (id) return id;
      return '';
    }

    /**
     * Streaming log viewer for one job.
     *
     * Renders the accumulated text with a toolbar offering: follow-latest
     * (auto-scroll), a search box that highlights matches, error/warn line
     * tinting, copy, download, clear-the-view, and a fullscreen modal. It keeps
     * its own UI state so the parent stays simple.
     * @param {object} props - { job, text, t, onClose }.
     */
    function LogView(props) {
      const t = props.t;
      const text = props.text ?? '';
      const loading = props.loading === true;
      const [follow, setFollow] = React.useState(true);
      const [search, setSearch] = React.useState('');
      const forceFull = props.forceFull === true;
      const [full, setFull] = React.useState(forceFull);
      const [copied, setCopied] = React.useState(false);
      const [copiedCommand, setCopiedCommand] = React.useState(false);
      const boxRef = React.useRef(null);
      const modalBoxRef = React.useRef(null);
      const modalShellRef = React.useRef(null);
      const [modalFullscreen, setModalFullscreen] = React.useState(false);

      const toggleModalFullscreen = () => {
        setModalFullscreen((prev) => !prev);
      };

      // Auto-scroll to the newest line while follow is on.
      React.useEffect(() => {
        if (!follow) return;
        for (const el of [boxRef.current, modalBoxRef.current]) {
          if (el) el.scrollTop = el.scrollHeight;
        }
      }, [text, follow, full]);

      const onScroll = (event) => {
        const el = event.currentTarget;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        setFollow(atBottom);
      };

      /**
       * Colorize one plain line into tokens: a leading timestamp, then the
       * level keyword, URLs, quoted strings, paths, stack frames, and numbers.
       * Only used when NO search is active (search keeps plain text so the
       * match highlight stays legible).
       */
      const ansiColor = (code) => {
        // Standard + bright foreground SGR codes → readable-on-dark colors.
        switch (code) {
          case 30: case 90: return '#8b949e'; // black/gray
          case 31: case 91: return '#ff7b72'; // red
          case 32: case 92: return '#7ee787'; // green
          case 33: case 93: return '#e3b341'; // yellow
          case 34: case 94: return '#79c0ff'; // blue
          case 35: case 95: return '#d2a8ff'; // magenta
          case 36: case 96: return '#56d4dd'; // cyan
          case 37: case 97: return '#c9d1d9'; // white
          default: return undefined;
        }
      };

      /**
       * Parse ANSI SGR color escapes (java/Spring logs are full of them) into
       * colored spans, so a colorized log renders as its intended colors rather
       * than a wall of `[34mINFO[0;39m`. Non-SGR sequences (cursor moves, etc.)
       * are stripped.
       * @param {string} line - one raw log line, possibly with escapes.
       * @returns {Array} react nodes.
       */
      const parseAnsi = (line) => {
        const nodes = [];
        const re = /\x1b\[([0-9;:]*)m|\x1b\[[0-?]*[ -/]*[@-~]/g;
        let last = 0;
        let color;
        let key = 0;
        let m;
        while ((m = re.exec(line)) !== null) {
          if (m.index > last) {
            const seg = line.slice(last, m.index);
            nodes.push(color ? h('span', { key: `a${key++}`, style: { color } }, seg) : seg);
          }
          if (m[1] !== undefined) {
            const parts = m[1].split(';');
            for (let i = 0; i < parts.length; i += 1) {
              const part = parts[i];
              const code = part === '' ? 0 : Number(part);
              if (code === 38 || code === 48 || code === 58) {
                // Extended foreground/background/underline color: skip its
                // parameters so `38;2;255;0;0` does not treat 0 as a reset.
                const mode = Number(parts[i + 1]);
                if (mode === 5) i += 2;
                else if (mode === 2) i += 4;
                else i += 1;
                continue;
              }
              if (code === 0 || code === 39) color = undefined;
              else if (ansiColor(code) !== undefined) color = ansiColor(code);
              // bold(1)/dim(2)/underline(4) etc. are ignored; color is enough.
            }
          }
          last = re.lastIndex;
        }
        if (last < line.length) {
          const seg = line.slice(last);
          nodes.push(color ? h('span', { key: `a${key++}`, style: { color } }, seg) : seg);
        }
        return nodes.length > 0 ? nodes : [line];
      };

      /** True when the raw text carries ANSI SGR escapes. */
      const hasSgr = /\x1b\[[0-9;:]*m/.test(text);

      const tokenize = (line) => {
        const nodes = [];
        let rest = line;
        let key = 0;
        // Leading timestamp: 2026-11-18T..., [12:34:56], 12:34:56.789
        const tsMatch = /^(\[?\d{2,4}[-/:.]\d{2}[-/:.]\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?)?\]?)\s?/.exec(rest);
        if (tsMatch) {
          nodes.push(h('span', { key: `t${key++}`, style: jobStyles.tokTime }, tsMatch[1]));
          rest = rest.slice(tsMatch[0].length);
        }
        // Split the remainder on a combined token regex, keeping separators.
        const re = /(\b(?:ERROR|FATAL|SEVERE|Exception|Traceback|PANIC)\b|\b(?:WARN|WARNING|DEPRECATED)\b|\b(?:INFO|DEBUG|TRACE|NOTICE)\b|https?:\/\/[^\s"')]+|"[^"]*"|'[^']*'|\bat\s+[\w$.<>]+\([^)]*\)|[A-Za-z]:\\[^\s"']+|\/(?:[\w.-]+\/)+[\w.-]+|\b\d+(?:\.\d+)?\b)/g;
        let last = 0;
        let m;
        while ((m = re.exec(rest)) !== null) {
          if (m.index > last) nodes.push(rest.slice(last, m.index));
          const tok = m[0];
          let style;
          if (/^(ERROR|FATAL|SEVERE|Exception|Traceback|PANIC)$/.test(tok)) style = jobStyles.tokErr;
          else if (/^(WARN|WARNING|DEPRECATED)$/i.test(tok)) style = jobStyles.tokWarn;
          else if (/^(INFO|DEBUG|TRACE|NOTICE)$/.test(tok)) style = /^(DEBUG|TRACE)$/.test(tok) ? jobStyles.tokDebug : jobStyles.tokInfo;
          else if (/^https?:\/\//.test(tok)) style = jobStyles.tokUrl;
          else if (/^["']/.test(tok)) style = jobStyles.tokStr;
          else if (/^at\s/.test(tok)) style = jobStyles.tokStack;
          else if (/^[A-Za-z]:\\/.test(tok) || /^\//.test(tok)) style = jobStyles.tokPath;
          else style = jobStyles.tokNum;
          nodes.push(h('span', { key: `k${key++}`, style }, tok));
          last = m.index + tok.length;
        }
        if (last < rest.length) nodes.push(rest.slice(last));
        return nodes;
      };

      /** Split into terminal lines with a gutter and token coloring. */
      const renderLines = () => {
        if (text.length === 0) {
          return [h('div', { key: 'empty', style: { color: '#8b949e', padding: '4px 10px' } }, loading ? t('bgLoadingLog') : t('bgLogEmpty'))];
        }
        const lines = text.split('\n');
        const q = search.trim();
        const lc = q.toLowerCase();
        const errRe = /\b(error|exception|failed|fatal|traceback|panic|severe)\b/i;
        const warnRe = /\b(warn|warning|deprecated)\b/i;
        const out = [];
        for (let i = 0; i < lines.length; i += 1) {
          const rawLine = lines[i];
          // Drop non-SGR control sequences (OSC titles/hyperlinks, private
          // CSI, cursor moves, ...) first; SGR stays for the color parser.
          const styledLine = stripNonSgrAnsi(rawLine);
          // For matching/tinting, work on the fully ANSI-stripped text.
          const line = stripAnsi(styledLine);
          let content;
          if (q.length > 0 && lc.length > 0) {
            // Search mode: plain text with <mark> on matches.
            const lcLine = line.toLowerCase();
            if (lcLine.includes(lc)) {
              content = [];
              let from = 0;
              let at = lcLine.indexOf(lc, from);
              let key = 0;
              while (at >= 0) {
                if (at > from) content.push(line.slice(from, at));
                content.push(h('mark', { key: `m${key++}`, style: jobStyles.mark }, line.slice(at, at + q.length)));
                from = at + q.length;
                at = lcLine.indexOf(lc, from);
              }
              if (from < line.length) content.push(line.slice(from));
            } else {
              content = line === '' ? '\u00a0' : line;
            }
          } else if (hasSgr) {
            // A colorized log renders in its own ANSI colors.
            content = line === '' ? '\u00a0' : parseAnsi(styledLine);
          } else {
            content = line === '' ? '\u00a0' : tokenize(line);
          }
          const bgStyle = q.length === 0
            ? errRe.test(line) ? jobStyles.lineErrBg : warnRe.test(line) ? jobStyles.lineWarnBg : null
            : null;
          out.push(h('div', { key: `l${i}`, style: { ...jobStyles.termLine, ...(bgStyle ?? {}) }, 'data-line': i + 1 },
            h('span', { style: jobStyles.gutter }, String(i + 1)),
            h('span', { style: jobStyles.lineText }, content)));
        }
        return out;
      };

      const download = () => {
        try {
          const blob = new Blob([stripAnsi(text)], { type: 'text/plain;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${props.job?.label ? props.job.label.replace(/[^\w.-]+/g, '_').slice(0, 40) : 'job'}.log`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
        } catch { /* ignore */ }
      };

      const copy = async () => {
        try {
          await navigator.clipboard.writeText(stripAnsi(text));
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch { /* ignore */ }
      };

      const copyLaunchedCommand = async () => {
        const value = typeof props.job?.command === 'string' ? props.job.command : '';
        if (value.length === 0) return;
        let ok = false;
        try {
          await navigator.clipboard.writeText(value);
          ok = true;
        } catch {
          try {
            const area = document.createElement('textarea');
            area.value = value;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            ok = document.execCommand('copy');
            area.remove();
          } catch { ok = false; }
        }
        if (!ok) return;
        setCopiedCommand(true);
        setTimeout(() => setCopiedCommand(false), 1500);
      };

      const toolbar = (big) => h('div', { style: jobStyles.logBar },
        h('button', { type: 'button', style: follow ? jobStyles.followOn : jobStyles.followOff, onClick: () => setFollow((v) => !v), title: t('bgFollowHint') },
          follow ? `⬇ ${t('bgFollowOn')}` : `⬇ ${t('bgFollowOff')}`),
        h('div', { style: jobStyles.logSearchWrap },
          h('input', {
            style: { ...jobStyles.logSearch, width: '100%', minWidth: 0, boxSizing: 'border-box', ...(search.length > 0 ? { paddingRight: '28px' } : null) },
            placeholder: t('bgSearchPh'),
            value: search,
            onChange: (e) => setSearch(e.target.value),
          }),
          search.length > 0
            ? h('button', {
              type: 'button',
              className: 'dsh-sw-search-clear',
              style: jobStyles.logSearchClear,
              title: t('bgSearchClear'),
              'aria-label': t('bgSearchClear'),
              onClick: () => setSearch(''),
            }, '×')
            : null),
        big ? h('button', { type: 'button', style: jobStyles.minibtn, onClick: copyLaunchedCommand }, copiedCommand ? t('bgCopied') : t('bgCopyCommand')) : null,
        h('button', { type: 'button', style: jobStyles.minibtn, onClick: copy }, copied ? t('bgCopied') : t('bgCopyLog')),
        h('button', { type: 'button', style: jobStyles.minibtn, onClick: download }, t('bgDownload')),
        big ? null : h('button', { type: 'button', style: jobStyles.minibtn, onClick: () => setFull((v) => !v) }, t('bgFullscreen')));

      /** The terminal surface: chrome bar, the launched command, then the scrollable output. */
      const commandText = typeof props.job?.command === 'string' ? props.job.command.trim() : '';
      const commandRow = commandText.length > 0
        ? h('div', { className: 'dsh-sw-term-cmd', style: { ...jobStyles.termLine, ...jobStyles.termCmd }, title: commandText },
          h('span', { style: jobStyles.gutter }, '$'),
          h('span', { style: jobStyles.lineText }, commandText))
        : null;
      const terminal = (bodyRef, bodyStyle, title, outerStyle) => h('div', { style: { ...jobStyles.term, ...(outerStyle ?? null) } },
        h('div', { style: jobStyles.termChrome },
          h('span', { style: jobStyles.termDot('#ff5f56') }),
          h('span', { style: jobStyles.termDot('#ffbd2e') }),
          h('span', { style: jobStyles.termDot('#27c93f') }),
          h('span', { style: jobStyles.termTitle }, title ?? '')),
        h('div', { ref: bodyRef, style: { ...jobStyles.termBody, ...bodyStyle }, onScroll }, commandRow, renderLines()));

      const closeFull = () => {
        if (typeof props.onExitFull === 'function') props.onExitFull();
        else setFull(false);
      };
      const modal = full
        ? ReactDOM.createPortal(
          h('div', { style: jobStyles.modalMask, onClick: (e) => { if (e.target === e.currentTarget) closeFull(); } },
            h('div', {
              ref: modalShellRef,
              style: modalFullscreen
                ? {
                  ...jobStyles.modalBox,
                  position: 'fixed',
                  inset: 0,
                  zIndex: 10000,
                  width: '100vw',
                  maxWidth: 'none',
                  height: '100vh',
                  borderRadius: 0,
                  border: 'none',
                }
                : jobStyles.modalBox,
            },
              h('div', { style: jobStyles.modalHead },
                h('strong', { style: { flex: '1 1 auto', fontSize: '13px' } }, props.job?.label ?? 'log'),
                h('button', {
                  type: 'button',
                  style: { ...jobStyles.modalClose, width: 'auto', padding: '0 9px', fontSize: '12px' },
                  title: modalFullscreen ? t('bgExitFull') : t('bgFullscreen'),
                  'aria-label': modalFullscreen ? t('bgExitFull') : t('bgFullscreen'),
                  onClick: toggleModalFullscreen,
                }, modalFullscreen ? t('bgExitFull') : t('bgFullscreen')),
                h('button', { type: 'button', style: jobStyles.modalClose, title: t('bgExitFull'), 'aria-label': t('bgExitFull'), onClick: closeFull }, '✕')),
              h('div', { style: jobStyles.modalBody },
                h('div', { className: 'dsh-sw-full-meta', style: jobStyles.fullMeta },
                  h('div', { style: jobStyles.fullMetaLeft },
                    props.job?.pid ? h('span', null, `pid ${props.job.pid}`) : null,
                    props.job ? h('span', { style: { color: jobStatusTone(props.job) } }, jobStatusLabel(props.job, t)) : null,
                    props.job ? h('span', null, elapsed(props.job.startedAt, props.job.endedAt, t)) : null),
                  h('div', { style: jobStyles.fullMetaRight },
                    props.job?.shellLabel ? h('span', { style: { whiteSpace: 'nowrap', flex: '0 0 auto' } }, `${t('bgTerminalMeta')}：${shellDisplayLabel(props.job.shellLabel)}`) : null,
                    props.job?.cwd ? h('span', { style: { ...jobStyles.fullMetaItem, flex: '0 1 auto', minWidth: 0 }, title: props.job.cwd }, `${t('bgExecPath')}：${props.job.cwd}`) : null,
                    props.job?.startedAt ? h('span', { style: { whiteSpace: 'nowrap', flex: '0 0 auto' } }, `${t('bgStarted')}：${formatDateTime(props.job.startedAt)}`) : null)),
                toolbar(true),
                terminal(
                  modalBoxRef,
                  { flex: '1 1 auto', minHeight: 0, overflow: 'auto' },
                  props.job?.label ?? '',
                  { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' },
                )))),
          document.body,
        )
        : null;

      if (forceFull) return modal;
      return h('div', null,
        h('div', { style: { display: 'flex', flexDirection: 'column' } },
          toolbar(false),
          terminal(boxRef, { maxHeight: '260px', overflow: 'auto' }, props.job?.label ?? '')),
        modal);
    }

    /**
     * Fullscreen log opened from a row in the official session panel's
     * background-jobs section. Reuses the sidebar's LogView and streams the
     * same per-job log endpoint, so both surfaces show the same terminal.
     */
    function OfficialJobLogOverlay(props) {
      const { job, t, onClose } = props;
      const [text, setText] = React.useState('');
      const [loading, setLoading] = React.useState(true);
      // Effects can mount twice (strict-mode / fast-refresh). Keep the offset
      // and the single in-flight read across that re-mount so the same bytes
      // are never appended twice.
      const offsetRef = React.useRef(0);
      const epochRef = React.useRef(-1);
      const inFlight = React.useRef(false);
      React.useEffect(() => {
        let cancelled = false;
        let timer = null;
        const tick = async () => {
          if (inFlight.current) return;
          inFlight.current = true;
          try {
            const query = new URLSearchParams();
            query.set('offset', String(offsetRef.current));
            if (epochRef.current >= 0) query.set('epoch', String(epochRef.current));
            const read = await request(`/jobs/${encodeURIComponent(job.id)}/log?${query.toString()}`);
            if (cancelled) return;
            const chunk = typeof read.text === 'string' ? read.text : '';
            if (read.reset === true) setText(chunk);
            else if (chunk.length > 0) setText((previous) => previous + chunk);
            setLoading(false);
            if (Number.isFinite(read.offset)) offsetRef.current = read.offset;
            if (Number.isFinite(read.epoch)) epochRef.current = read.epoch;
          } catch {
            if (!cancelled) setLoading(false);
          } finally {
            inFlight.current = false;
          }
        };
        void tick();
        timer = setInterval(() => { void tick(); }, 1500);
        return () => {
          cancelled = true;
          if (timer !== null) clearInterval(timer);
        };
      }, [job.id]);
      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [onClose]);
      return h(LogView, { job, t, text, loading, forceFull: true, onExitFull: onClose });
    }

    /**
     * Make the official session panel's background-jobs section include jobs
     * that finished before this DSH process started. The official client only
     * mirrors the host's in-memory job registry, while this plugin keeps its
     * finished jobs in index.json. Without this bridge the official panel is
     * empty after a restart even though the sidebar still shows the history.
     *
     * The wrapper only adds rows the live official roster does not already
     * contain (matched by every registry id), so a running job is never
     * listed twice and the official rows remain authoritative. It relies on
     * the optional official jobs client service and does nothing when that
     * service is absent or has a different shape.
     */
    function installOfficialJobHistory(serviceCtx) {
      const service = serviceCtx.jobs ?? (typeof serviceCtx.get === 'function' ? serviceCtx.get('jobs') : undefined);
      const state = service?.state;
      if (service === undefined || state === undefined
        || typeof state.getSnapshot !== 'function'
        || typeof service.watchRows !== 'function') {
        return () => {};
      }
      const originalGetSnapshot = state.getSnapshot;
      const originalWatchRows = service.watchRows;
      const sessions = new Map();
      let version = 0;
      let cache = null;

      const isTerminal = (status) => status === 'exited' || status === 'killed' || status === 'failed';
      /** Project one manager record into the official live-row shape. */
      const toOfficialView = (job) => {
        const view = {
          id: String(job.id),
          kind: /powershell|\bpwsh\b/i.test(String(job.shellLabel ?? '')) ? 'pwsh' : 'bash',
          label: String(job.command ?? job.label ?? 'background job'),
          ...(typeof job.sessionId === 'string' && job.sessionId.length > 0 ? { owner: job.sessionId } : {}),
          status: job.status === 'killed' ? 'killed' : job.status === 'failed' ? 'failed' : 'completed',
          startedAt: Number.isFinite(job.startedAt) ? job.startedAt : 0,
          finishedAt: Number.isFinite(job.endedAt) ? job.endedAt : (Number.isFinite(job.startedAt) ? job.startedAt : 0),
          output: {
            total: Number.isFinite(job.bytes) && job.bytes > 0 ? job.bytes : 0,
            earliest: 0,
          },
        };
        if (job.status === 'failed') {
          const detail = String(job.error ?? '').trim();
          if (detail.length > 0) view.detail = detail;
        } else if (job.status === 'killed') {
          const detail = String(job.killReason ?? '').trim();
          if (detail.length > 0) view.detail = detail;
        }
        if (Number.isInteger(job.exitCode)) view.exitCode = job.exitCode;
        return view;
      };
      /** Let the official jobs consumers re-read the merged roster. */
      const publish = () => {
        version += 1;
        try { state.changed?.(); } catch { /* the next poll retries */ }
      };
      /** Load one conversation's saved finished jobs while its panel is open. */
      const refresh = async (sessionId, entry) => {
        if (entry.loading || entry.disposed) return;
        entry.loading = true;
        try {
          const data = await request(`/jobs?session=${encodeURIComponent(sessionId)}&titles=0`);
          if (entry.disposed) return;
          const rawLimit = Number(data?.officialRetain);
          const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 20;
          const activeJobs = Array.isArray(data?.active) ? data.active : [];
          const jobs = activeJobs
            .filter((job) => job !== null && typeof job === 'object'
              && typeof job.id === 'string' && job.id.length > 0
              && isTerminal(job.status)
              && job.quickSuccess !== true
              && Number(job.bytes ?? 0) > 0)
            .sort((left, right) => (Number(right.endedAt) || 0) - (Number(left.endedAt) || 0))
            .slice(0, limit);
          const times = managerTimesOf(activeJobs);
          const signature = `${limit}:` + jobs
            .map((job) => `${job.id}:${job.status}:${job.endedAt ?? ''}:${job.bytes ?? 0}`)
            .join('|') + '#' + [...times.entries()]
            .map(([id, time]) => `${id}:${time.startedAt}:${time.finishedAt ?? ''}`)
            .sort().join('|');
          if (entry.signature === signature) return;
          const hadHistory = entry.jobs.length > 0 || entry.times.size > 0;
          entry.signature = signature;
          entry.jobs = jobs;
          entry.times = times;
          indexHistory(sessionId, jobs);
          writeCachedHistory(sessionId, jobs, times);
          // An empty roster on a fresh session changes nothing the official
          // store can see; notifying there only re-renders its subscribers.
          if (hadHistory || jobs.length > 0 || times.size > 0) publish();
        } catch {
          // Keep the last snapshot; the next poll retries.
        } finally {
          entry.loading = false;
        }
      };
      /**
       * Merge saved finished rows into the official roster snapshot. Live
       * official rows always win, and a job whose current alias is already
       * listed is skipped so a restart cannot produce duplicate rows.
       */
      const getSnapshotWrapper = function () {
        const base = originalGetSnapshot.call(state);
        if (cache !== null && cache.base === base && cache.version === version) return cache.snapshot;
        const rows = { ...(base.rows ?? {}) };
        for (const [sessionId, entry] of sessions) {
          if (entry.jobs.length === 0 && entry.times.size === 0) continue;
          const officialRows = Array.isArray(rows[sessionId]) ? rows[sessionId] : [];
          const live = preferManagerTimes(officialRows, entry.times);
          if (live !== officialRows) rows[sessionId] = live;
          const liveIds = new Set();
          for (const row of live) {
            if (row !== null && typeof row === 'object' && row.id !== undefined) liveIds.add(String(row.id));
          }
          const additions = [];
          for (const job of entry.jobs) {
            const ids = [job.id, ...(Array.isArray(job.registryIds) ? job.registryIds : [])]
              .filter((id) => typeof id === 'string' && id.length > 0)
              .map(String);
            if (ids.some((id) => liveIds.has(id))) continue;
            const view = toOfficialView(job);
            if (additions.some((item) => item.id === view.id)) continue;
            additions.push(view);
          }
          if (additions.length > 0) rows[sessionId] = [...live, ...additions];
          else if (live !== officialRows) rows[sessionId] = live;
        }
        const snapshot = { ...base, rows };
        cache = { base, version, snapshot };
        return snapshot;
      };
      /** Cache one conversation's merged rows so a reload shows them at once. */
      const HISTORY_CACHE_PREFIX = 'dsh-shell-switch:history:';
      const HISTORY_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
      const readCachedHistory = (sessionId) => {
        try {
          const raw = window.sessionStorage.getItem(HISTORY_CACHE_PREFIX + sessionId);
          if (raw === null) return null;
          const parsed = JSON.parse(raw);
          if (parsed === null || typeof parsed !== 'object') return null;
          if (!Number.isFinite(parsed.at) || Date.now() - parsed.at > HISTORY_CACHE_TTL_MS) return null;
          const jobs = Array.isArray(parsed.jobs)
            ? parsed.jobs.filter((job) => job !== null && typeof job === 'object' && typeof job.id === 'string')
            : [];
          const times = new Map(Array.isArray(parsed.times)
            ? parsed.times.filter((row) => Array.isArray(row) && row.length === 2 && typeof row[0] === 'string')
            : []);
          if (jobs.length === 0 && times.size === 0) return null;
          return { jobs, times };
        } catch {
          return null;
        }
      };
      const writeCachedHistory = (sessionId, jobs, times) => {
        try {
          window.sessionStorage.setItem(HISTORY_CACHE_PREFIX + sessionId, JSON.stringify({
            at: Date.now(),
            jobs,
            times: [...times.entries()],
          }));
        } catch {
          // Storage disabled or full: the cache is only a fast first paint.
        }
      };
      /** Record a conversation's merged rows for the official click lookup. */
      const indexHistory = (sessionId, jobs) => {
        for (const [id, value] of [...officialHistoryLookup]) {
          if (value.sessionId === sessionId) officialHistoryLookup.delete(id);
        }
        for (const job of jobs) {
          const ids = [job.id, ...(Array.isArray(job.registryIds) ? job.registryIds : [])];
          for (const id of ids) {
            if (typeof id === 'string' && id.length > 0) officialHistoryLookup.set(id, { sessionId, job });
          }
        }
      };

      /** How long a conversation's merged history is kept after its watchers leave. */
      const IDLE_KEEP_MS = 10 * 60 * 1000;
      /** Parked conversations beyond this many are dropped oldest-first. */
      const MAX_IDLE_SESSIONS = 12;
      const LIVE_POLL_MS = 3000;
      const IDLE_POLL_MS = 15000;

      /** Stop polling one entry and time it out if nobody is watching. */
      const pollEntry = (sid, entry, intervalMs) => {
        if (entry.timer !== null) clearInterval(entry.timer);
        entry.timer = setInterval(() => {
          void refresh(sid, entry);
          if (intervalMs > LIVE_POLL_MS) sweepIdle();
        }, intervalMs);
      };
      /** Drop one conversation's merged rows and its id lookup entries. */
      const dropSession = (sessionId) => {
        const entry = sessions.get(sessionId);
        if (entry === undefined) return false;
        entry.disposed = true;
        if (entry.timer !== null) {
          clearInterval(entry.timer);
          entry.timer = null;
        }
        sessions.delete(sessionId);
        for (const [id, value] of [...officialHistoryLookup]) {
          if (value.sessionId === sessionId) officialHistoryLookup.delete(id);
        }
        return entry.jobs.length > 0 || entry.times.size > 0;
      };
      /** Keep parked conversations bounded; idle ones expire after a while. */
      const sweepIdle = () => {
        const now = Date.now();
        let dropped = false;
        for (const [sessionId, entry] of [...sessions]) {
          if (entry.refs === 0 && now - entry.idleSince > IDLE_KEEP_MS) {
            dropped = dropSession(sessionId) || dropped;
          }
        }
        const idle = [...sessions.entries()]
          .filter(([, entry]) => entry.refs === 0)
          .sort((left, right) => left[1].idleSince - right[1].idleSince);
        while (idle.length > MAX_IDLE_SESSIONS) {
          const [sessionId] = idle.shift();
          dropped = dropSession(sessionId) || dropped;
        }
        if (dropped) publish();
      };

      /**
       * Follow the live roster exactly as before, and keep saved history for
       * the conversation. History is PARKED when the last watcher leaves
       * instead of being dropped: the sidebar's drawer and the official panel
       * release their watch on every tab switch, and a dropped roster made the
       * drawer vanish until the next fetch settled. Parked rows are polled
       * slowly and expire after a while, so deletions still show up.
       */
      const watchRowsWrapper = function (sessionId) {
        const sid = String(sessionId);
        let entry = sessions.get(sid);
        if (entry === undefined) {
          // Paint last time's rows at once (a reload's fresh fetch can take a
          // moment); the poll below replaces them with the live answer.
          const cached = readCachedHistory(sid);
          entry = {
            refs: 0,
            jobs: cached?.jobs ?? [],
            times: cached?.times ?? new Map(),
            loading: false,
            disposed: false,
            signature: null,
            timer: null,
            idleSince: 0,
          };
          sessions.set(sid, entry);
          if (entry.jobs.length > 0 || entry.times.size > 0) {
            indexHistory(sid, entry.jobs);
            publish();
          }
        }
        entry.refs += 1;
        if (entry.idleSince !== 0 || entry.timer === null) {
          entry.idleSince = 0;
          void refresh(sid, entry);
          pollEntry(sid, entry, LIVE_POLL_MS);
        }
        const releaseLive = originalWatchRows.call(service, sessionId);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          try { releaseLive(); } catch { /* already released */ }
          entry.refs = Math.max(0, entry.refs - 1);
          if (entry.refs > 0 || entry.disposed) return;
          entry.idleSince = Date.now();
          pollEntry(sid, entry, IDLE_POLL_MS);
        };
      };
      state.getSnapshot = getSnapshotWrapper;
      service.watchRows = watchRowsWrapper;
      return () => {
        for (const sessionId of [...sessions.keys()]) {
          const entry = sessions.get(sessionId);
          entry.disposed = true;
          if (entry.timer !== null) clearInterval(entry.timer);
          entry.timer = null;
        }
        sessions.clear();
        for (const [id, value] of [...officialHistoryLookup]) {
          if (value.sessionId !== undefined) officialHistoryLookup.delete(id);
        }
        if (state.getSnapshot === getSnapshotWrapper) state.getSnapshot = originalGetSnapshot;
        if (service.watchRows === watchRowsWrapper) service.watchRows = originalWatchRows;
      };
    }

    /**
     * Enhance the official session panel's background-jobs section:
     *  - its automatic fold starts expanded, so jobs are visible without a click;
     *  - clicking one of this plugin's rows opens the sidebar's fullscreen log
     *    instead of the small inline drawer.
     *
     * Only ids known to this plugin's `/jobs` list are intercepted; official
     * native jobs keep their built-in behavior. The enhancement relies on the
     * official panel's data attributes. If a future DSH release changes that
     * markup, it simply stops matching and the official UI remains intact.
     */
    function installOfficialPanelEnhancement(t) {
      if (typeof document === 'undefined' || document.body === null) return () => {};
      const canOpenLog = ReactDOMClient !== null && typeof ReactDOMClient.createRoot === 'function';
      const managed = new Map();
      let refreshSeq = 0;
      let refreshTimer = null;
      let poll = null;
      let observer = null;
      let overlay = null;
      let style = null;
      let sectionPresent = false;
      let userCollapsed = false;
      const autoFolds = new WeakSet();
      const DETAIL_ATTR = 'data-dsh-sw-detail';
      const CLEANUP_ATTR = 'data-dsh-sw-cleanup';
      const ACTIONS_ATTR = 'data-dsh-sw-official-actions';
      const VIEW_ATTR = 'data-dsh-sw-view';
      const CONFIRM_ATTR = 'data-dsh-sw-cleanup-confirm';
      let confirmPopover = null;
      let confirmAnchor = null;

      const closeConfirm = () => {
        if (confirmPopover === null) return;
        confirmPopover.remove();
        confirmPopover = null;
        confirmAnchor = null;
      };

      const closeOverlay = () => {
        if (overlay === null) return;
        const current = overlay;
        overlay = null;
        try { current.root.unmount(); } catch { /* already gone */ }
        current.container.remove();
      };
      const openOverlay = (job) => {
        if (!canOpenLog) return;
        closeOverlay();
        const container = document.createElement('div');
        container.setAttribute('data-dsh-sw-official-log', '');
        document.body.appendChild(container);
        const root = ReactDOMClient.createRoot(container);
        overlay = { container, root };
        root.render(h(OfficialJobLogOverlay, { job, t, onClose: closeOverlay }));
      };
      const refresh = async () => {
        const seq = ++refreshSeq;
        try {
          const data = await request('/jobs?all=1&titles=0');
          if (seq !== refreshSeq) return;
          const next = new Map();
          for (const job of Array.isArray(data?.jobs) ? data.jobs : []) {
            if (typeof job?.id !== 'string' || job.id.length === 0) continue;
            next.set(job.id, job);
            // An official row can still carry an id the job was registered
            // under in an earlier plugin lifetime; recognize it as this job so
            // the full-log interaction is kept instead of the inline drawer.
            for (const alias of Array.isArray(job.registryIds) ? job.registryIds : []) {
              if (typeof alias === 'string' && alias.length > 0) next.set(alias, job);
            }
          }
          managed.clear();
          for (const [id, job] of next) managed.set(id, job);
          const section = document.querySelector('[data-session-panel-activities="background-jobs"]');
          if (section !== null) markRows(section);
        } catch {
          // The official panel keeps its own job data; this enhancement just
          // waits for the next successful read.
        }
      };
      const scheduleRefresh = () => {
        if (refreshTimer !== null) return;
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          void refresh();
        }, 300);
      };
      /**
       * Mark this plugin's rows so the stylesheet can drop the now-redundant
       * chevron, and put a visible "View" button in its place (a row press
       * already opens the fullscreen log, but the button makes that obvious).
       * Native job rows, which still expand inline, are left untouched.
       */
      const markRows = (section) => {
        const viewLabel = t('bgViewLog');
        const viewTitle = t('bgViewLogTitle');
        for (const row of section.querySelectorAll('[data-activity-row]')) {
          const id = row.getAttribute('data-activity-row');
          const existing = row.querySelector(`[${VIEW_ATTR}]`);
          const job = id === null
            ? undefined
            : (managed.get(id) ?? officialHistoryLookup.get(id)?.job);
          if (job === undefined) {
            row.removeAttribute('data-dsh-sw-job-row');
            if (existing !== null) existing.remove();
            continue;
          }
          if (!row.hasAttribute('data-dsh-sw-job-row')) row.setAttribute('data-dsh-sw-job-row', '');
          let button = existing;
          if (button === null) {
            button = document.createElement('button');
            button.type = 'button';
            button.setAttribute(VIEW_ATTR, '');
            const chevron = row.querySelector(':scope > [data-activity-action="expand"]');
            if (chevron !== null) row.insertBefore(button, chevron);
            else row.appendChild(button);
          }
          if (button.textContent !== viewLabel) button.textContent = viewLabel;
          if (button.title !== viewTitle) button.title = viewTitle;
          if (button.getAttribute('aria-label') !== viewTitle) button.setAttribute('aria-label', viewTitle);
        }
      };
      /** The conversation a background-jobs section belongs to. */
      const sessionIdOf = (section) => {
        const panel = section.closest('[data-session-panel]');
        const id = panel?.id ?? '';
        const prefix = 'dsh-session-panel-';
        return id.startsWith(prefix) ? id.slice(prefix.length) : '';
      };
      /** Whether this sidebar tab can actually be opened right now. */
      const canOpenSidebar = () => {
        const service = betterSidebarService;
        if (service === null || typeof service.openTab !== 'function') return false;
        return typeof service.isTabEnabled !== 'function' || service.isTabEnabled(JOBS_TAB_ID) === true;
      };

      /**
       * A small confirmation bubble anchored under a button. Clicking outside
       * (or pressing Escape) closes it; only the explicit confirm button sends
       * the cleanup request, so a second click is genuinely required.
       */
      const openConfirm = (anchor, sessionId, onConfirmed) => {
        if (confirmPopover !== null && confirmAnchor === anchor) {
          closeConfirm();
          return;
        }
        closeConfirm();
        const box = document.createElement('div');
        box.setAttribute(CONFIRM_ATTR, '');
        box.setAttribute('role', 'dialog');
        const message = document.createElement('div');
        message.setAttribute('data-dsh-sw-confirm-message', '');
        message.textContent = t('bgOfficialCleanupConfirm');
        const actions = document.createElement('div');
        actions.setAttribute('data-dsh-sw-confirm-actions', '');
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = t('bgOfficialCleanupCancel');
        const ok = document.createElement('button');
        ok.type = 'button';
        ok.setAttribute('data-dsh-sw-confirm-ok', '');
        ok.textContent = t('bgOfficialCleanupOk');
        cancel.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          closeConfirm();
        });
        ok.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (ok.disabled) return;
          ok.disabled = true;
          cancel.disabled = true;
          void Promise.resolve(onConfirmed()).then(() => {
            closeConfirm();
          }, (failure) => {
            message.textContent = `${t('bgCleanupFailed')}：${failure?.message ?? failure}`;
            message.setAttribute('data-dsh-sw-confirm-error', '');
            ok.disabled = false;
            cancel.disabled = false;
          });
        });
        actions.append(cancel, ok);
        box.append(message, actions);
        document.body.appendChild(box);
        const rect = anchor.getBoundingClientRect();
        const width = box.offsetWidth > 0 ? box.offsetWidth : 240;
        const height = box.offsetHeight > 0 ? box.offsetHeight : 80;
        const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
        let top = rect.bottom + 6;
        if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
        box.style.left = `${left}px`;
        box.style.top = `${top}px`;
        confirmPopover = box;
        confirmAnchor = anchor;
      };

      const requestCleanup = async (sessionId) => {
        await request('/jobs/cleanup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session: sessionId }),
        });
        void refresh();
      };

      /**
       * Put small "Details" and "Clear" controls at the right edge of the
       * 后台任务 title row, just before the section drag handle. Details opens
       * the better-sidebar jobs tab for this conversation and only appears
       * while that optional plugin and its tab are usable; Clear removes this
       * conversation's finished jobs after a confirmation bubble.
       */
      const syncDetail = (section) => {
        // `data-session-panel-activities` sits on the activity list inside the
        // section body; the title lives on the containing panel section.
        const owner = section.closest('[data-session-panel-section]') ?? section;
        const heading = owner.querySelector('h2');
        const sessionId = sessionIdOf(section);
        if (heading === null || sessionId === '') {
          const stale = owner.querySelector(`[${ACTIONS_ATTR}]`);
          if (stale !== null) stale.remove();
          closeConfirm();
          return;
        }
        let container = owner.querySelector(`[${ACTIONS_ATTR}]`);
        if (container === null) {
          container = document.createElement('div');
          container.setAttribute(ACTIONS_ATTR, '');
          heading.after(container);
        }
        if (heading.nextElementSibling !== container) heading.after(container);
        const detailLabel = t('bgOpenSidebar');
        let detail = container.querySelector(`[${DETAIL_ATTR}]`);
        if (!canOpenSidebar()) {
          if (detail !== null) detail.remove();
          detail = null;
        } else if (detail === null) {
          const control = document.createElement('button');
          control.type = 'button';
          control.setAttribute(DETAIL_ATTR, '');
          control.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!canOpenSidebar()) return;
            const service = betterSidebarService;
            if (sessionId === '' || service === null) return;
            // An already-open tab may be left on "All conversations": reset it
            // before focusing it. A fresh tab already defaults to this session.
            window.dispatchEvent(new CustomEvent('dsh-shell-switch:show-session-jobs', { detail: { sessionId } }));
            try {
              service.openTab({ type: JOBS_TAB_ID, target: 'right' }, { sessionId });
            } catch (error) {
              try { console.error('[dsh-shell-switch] open jobs sidebar failed:', error); } catch { /* ignore */ }
            }
            // The session panel is an overlay on the conversation; the sidebar
            // now owns the view, so close the panel instead of leaving both.
            const toggle = document.getElementById(`dsh-session-panel-toggle-${sessionId}`);
            if (toggle instanceof HTMLElement && toggle.getAttribute('aria-expanded') === 'true') toggle.click();
          });
          detail = control;
        }
        const cleanupLabel = t('bgCleanupHint');
        let cleanup = container.querySelector(`[${CLEANUP_ATTR}]`);
        if (cleanup === null) {
          cleanup = document.createElement('button');
          cleanup.type = 'button';
          cleanup.setAttribute(CLEANUP_ATTR, '');
          cleanup.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openConfirm(cleanup, sessionId, () => requestCleanup(sessionId));
          });
        }
        // Re-appending the same nodes on every sync would produce a childList
        // mutation, wake the observer below, and sync again forever. Only
        // touch the DOM when the controls are not already in place.
        if (detail !== null) {
          if (detail.parentNode !== container || cleanup.parentNode !== container || detail.nextSibling !== cleanup) {
            container.replaceChildren(detail, cleanup);
          }
        } else if (cleanup.parentNode !== container) {
          container.replaceChildren(cleanup);
        }
        if (detail !== null) {
          if (detail.textContent !== t('bgDetail')) detail.textContent = t('bgDetail');
          if (detail.title !== detailLabel) detail.title = detailLabel;
          if (detail.getAttribute('aria-label') !== detailLabel) detail.setAttribute('aria-label', detailLabel);
        }
        if (cleanup.textContent !== t('bgCleanup')) cleanup.textContent = t('bgCleanup');
        if (cleanup.title !== cleanupLabel) cleanup.title = cleanupLabel;
        if (cleanup.getAttribute('aria-label') !== cleanupLabel) cleanup.setAttribute('aria-label', cleanupLabel);
      };
      const sync = () => {
        const section = document.querySelector('[data-session-panel-activities="background-jobs"]');
        if (section === null) {
          if (sectionPresent) {
            sectionPresent = false;
            userCollapsed = false;
          }
          return;
        }
        if (!sectionPresent) {
          sectionPresent = true;
          userCollapsed = false;
          scheduleRefresh();
        }
        markRows(section);
        syncDetail(section);
        if (userCollapsed) return;
        const fold = section.querySelector('[data-activity-fold]');
        if (fold !== null && fold.getAttribute('aria-expanded') === 'false' && !autoFolds.has(fold)) {
          autoFolds.add(fold);
          fold.click();
        }
      };
      const onClick = (event) => {
        const target = event.target instanceof Element ? event.target : null;
        if (target === null) return;
        const fold = target.closest('[data-session-panel-activities="background-jobs"] [data-activity-fold]');
        if (fold !== null) {
          // Remember a human collapse for this panel opening; auto-expansion
          // must not fight a deliberate click.
          if (event.isTrusted) userCollapsed = fold.getAttribute('aria-expanded') === 'true';
          return;
        }
        if (!canOpenLog || target.closest('[data-stop-state], [data-activity-actions]') !== null) return;
        const row = target.closest('[data-session-panel-activities="background-jobs"] [data-activity-row]');
        if (row === null) return;
        const id = row.getAttribute('data-activity-row');
        const job = id === null ? undefined : (managed.get(id) ?? officialHistoryLookup.get(id)?.job);
        if (job === undefined) return;
        // Keep the official row from opening its small inline drawer.
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        openOverlay(job);
      };
      const relevant = (mutations) => {
        for (const mutation of mutations) {
          const target = mutation.target instanceof Element
            ? mutation.target
            : (mutation.target.parentElement ?? null);
          if (target !== null && target.closest(
            '[data-session-panel-section="background-jobs"], [data-session-panel-activities="background-jobs"]',
          ) !== null) return true;
          for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
            if (!(node instanceof Element)) continue;
            if (node.matches('[data-session-panel-activities="background-jobs"]')
              || node.querySelector('[data-session-panel-activities="background-jobs"]') !== null) return true;
          }
        }
        return false;
      };
      document.addEventListener('click', onClick, true);
      const onDocumentClick = (event) => {
        if (confirmPopover === null) return;
        const target = event.target instanceof Node ? event.target : null;
        if (target !== null && (confirmPopover.contains(target)
          || (confirmAnchor instanceof Node && confirmAnchor.contains(target)))) return;
        closeConfirm();
      };
      const onDocumentKey = (event) => {
        if (confirmPopover === null || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        closeConfirm();
      };
      document.addEventListener('click', onDocumentClick);
      document.addEventListener('keydown', onDocumentKey, true);
      // The sidebar may mount after this panel; re-run the heading control
      // check whenever its presence changes.
      presenceListeners.add(sync);
      style = document.createElement('style');
      style.setAttribute('data-dsh-sw-official-panel', '');
      style.textContent = '[data-session-panel-activities="background-jobs"] '
        + '[data-activity-row][data-dsh-sw-job-row] > [data-activity-action="expand"] { display: none !important; }'
        + '[data-session-panel-activities="background-jobs"] [' + VIEW_ATTR + '] {'
        + ' display: inline-flex; flex: none; align-items: center; height: 20px; padding: 0 5px;'
        + ' border: 0; border-radius: var(--dsw-radius-xs, 4px); background: transparent;'
        + ' color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 11px; line-height: 20px; cursor: pointer; }'
        + '[data-session-panel-activities="background-jobs"] [' + VIEW_ATTR + ']:hover {'
        + ' color: var(--dsw-alias-label-primary);'
        + ' background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }'
        + '[data-session-panel-activities="background-jobs"] [' + VIEW_ATTR + ']:focus-visible {'
        + ' outline: var(--dsw-focus-ring-width, 2px) solid'
        + ' var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }'
        + '[' + ACTIONS_ATTR + '] { position: absolute; right: 28px; top: 50%; z-index: 2; display: inline-flex;'
        + ' align-items: center; gap: 2px; transform: translateY(-50%); }'
        + '[' + DETAIL_ATTR + '], [' + CLEANUP_ATTR + '] { display: inline-flex; flex: none; align-items: center;'
        + ' height: 20px; padding: 0 4px; border: 0; border-radius: var(--dsw-radius-xs, 4px); background: transparent;'
        + ' color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 11px; line-height: 20px; cursor: pointer; }'
        + '[' + DETAIL_ATTR + ']:hover, [' + CLEANUP_ATTR + ']:hover { color: var(--dsw-alias-label-primary);'
        + ' background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }'
        + '[' + DETAIL_ATTR + ']:focus-visible, [' + CLEANUP_ATTR + ']:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid'
        + ' var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }';
      style.textContent += '[' + CONFIRM_ATTR + '] { position: fixed; z-index: 10000; box-sizing: border-box; width: 240px;'
        + ' padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;'
        + ' background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);'
        + ' box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18); font-size: 12px; line-height: 1.5; }'
        + '[' + CONFIRM_ATTR + '] [data-dsh-sw-confirm-error] { color: var(--dsw-alias-state-error-primary); }'
        + '[' + CONFIRM_ATTR + '] [data-dsh-sw-confirm-actions] { display: flex; justify-content: flex-end; gap: 6px; margin-top: 10px; }'
        + '[' + CONFIRM_ATTR + '] button { height: 24px; padding: 0 8px; border: 1px solid var(--dsw-alias-border-l1);'
        + ' border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer; }'
        + '[' + CONFIRM_ATTR + '] button:hover { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }'
        + '[' + CONFIRM_ATTR + '] button[data-dsh-sw-confirm-ok] { border-color: transparent; background: var(--dsw-alias-state-error-primary); color: #fff; }'
        + '[' + CONFIRM_ATTR + '] button:disabled { opacity: 0.5; cursor: default; }';
      document.head.appendChild(style);
      observer = new MutationObserver((mutations) => {
        if (!relevant(mutations)) return;
        sync();
        scheduleRefresh();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      sync();
      void refresh();
      poll = setInterval(() => {
        if (document.querySelector('[data-session-panel-activities="background-jobs"]') !== null) void refresh();
      }, 5000);

      return () => {
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('click', onDocumentClick);
        document.removeEventListener('keydown', onDocumentKey, true);
        presenceListeners.delete(sync);
        if (observer !== null) observer.disconnect();
        if (refreshTimer !== null) clearTimeout(refreshTimer);
        if (poll !== null) clearInterval(poll);
        if (style !== null) style.remove();
        closeConfirm();
        closeOverlay();
      };
    }

    /**
     * Enhance dsh-better-sidebar's "任务管理 → 后台任务" drawer:
     *  - clicking a row opens this plugin's fullscreen log for jobs it owns, so
     *    jobs whose output the host observer cannot read still show their logs;
     *  - a small "Details" button in the drawer bar jumps to this plugin's
     *    dedicated 后台任务 tab for the same conversation.
     *
     * Native jobs keep better-sidebar's own output window. CSS-module class
     * suffixes are matched instead of full hashed names so a rebuild of the
     * other plugin does not break this enhancement.
     */
    function installBetterSidebarDrawerEnhancement(t, getOfficialJobs) {
      if (typeof document === 'undefined' || document.body === null) return () => {};
      const canOpenLog = ReactDOMClient !== null && typeof ReactDOMClient.createRoot === 'function';
      const JUMP_ATTR = 'data-dsh-sw-drawer-jump';
      let overlay = null;
      let observer = null;
      let poll = null;
      let refreshTimer = null;
      let refreshSeq = 0;
      const byLabel = new Map();
      const byId = new Map();

      const normalize = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
      const classEnds = (el, suffix) => el instanceof Element
        && typeof el.className === 'string'
        && el.className.split(/\s+/).some((name) => name.endsWith(suffix));
      /**
       * Every mounted jobs drawer. The workbench keeps an inactive tab's pane
       * in the DOM (hidden), so more than one drawer can exist at a time; each
       * of them gets the jump button so whichever becomes visible has it.
       */
      const isJobsDrawer = (el) => el instanceof Element
        && (classEnds(el, '_jobsDrawer') || /^(后台任务|Background jobs|Jobs)$/.test((el.getAttribute('aria-label') ?? '').trim()));
      // The workbench can render its panes in separate roots (a tab opened in a
      // split pane is not nested in the sidebar's [data-dsh-better-sidebar]
      // element), so look for the drawer sections document-wide.
      const findDrawers = () => {
        const found = [];
        for (const section of document.querySelectorAll('section')) {
          if (isJobsDrawer(section)) found.push(section);
        }
        return found;
      };
      const findDrawer = () => findDrawers()[0] ?? null;
      const drawerOf = (el) => {
        if (!(el instanceof Element)) return null;
        if (isJobsDrawer(el)) return el;
        if (el.matches('[data-dsh-better-sidebar]')) return findDrawer();
        const section = el.closest('section');
        return section !== null && isJobsDrawer(section) ? section : null;
      };
      const matchJob = (label) => byLabel.get(normalize(label));
      const matchRow = (button) => {
        const exact = matchJob(button.getAttribute('title') ?? '');
        if (exact !== undefined) return exact;
        const aria = normalize(button.getAttribute('aria-label') ?? '');
        if (aria === '') return undefined;
        for (const [key, job] of byLabel) {
          if (aria === key || aria.startsWith(`${key} `)) return job;
        }
        return undefined;
      };
      /**
       * The official job id behind one drawer row. This plugin merges its own
       * saved history into the official roster, so a row whose record only
       * lives here still carries an official id; looking that id up is more
       * reliable than matching the command text alone.
       */
      const officialJobIdOf = (button) => {
        const service = typeof getOfficialJobs === 'function' ? getOfficialJobs() : undefined;
        let snapshot;
        try {
          snapshot = service?.state?.getSnapshot?.();
        } catch {
          return '';
        }
        const rows = snapshot?.rows;
        if (rows === null || typeof rows !== 'object') return '';
        const aria = normalize(button.getAttribute('aria-label') ?? '');
        if (aria === '') return '';
        for (const list of Object.values(rows)) {
          if (!Array.isArray(list)) continue;
          for (const row of list) {
            const label = normalize(row?.label);
            if (label === '' || typeof row?.id !== 'string') continue;
            if (aria === label || aria.startsWith(`${label} `)) return row.id;
          }
        }
        return '';
      };
      /** Resolve one drawer row to this plugin's job record, when it owns it. */
      const resolveRow = (button) => matchRow(button) ?? byId.get(officialJobIdOf(button));
      const closeOverlay = () => {
        if (overlay === null) return;
        const current = overlay;
        overlay = null;
        try { current.root.unmount(); } catch { /* already gone */ }
        current.container.remove();
      };
      const openOverlay = (job) => {
        if (!canOpenLog) return;
        closeOverlay();
        const container = document.createElement('div');
        container.setAttribute('data-dsh-sw-drawer-log', '');
        document.body.appendChild(container);
        const root = ReactDOMClient.createRoot(container);
        overlay = { container, root };
        root.render(h(OfficialJobLogOverlay, { job, t, onClose: closeOverlay }));
      };
      const sessionIdOfDrawer = (section) => {
        for (const button of section.querySelectorAll('button')) {
          if (!classEnds(button, '_jobsRowMain')) continue;
          const job = resolveRow(button);
          if (job !== undefined && typeof job.sessionId === 'string' && job.sessionId !== '') return job.sessionId;
        }
        const surface = section.closest('[data-sidebar-surface]');
        const header = surface?.querySelector('[class*="subagentHeader"]')?.textContent ?? '';
        const sep = header.indexOf('·');
        const title = sep >= 0 ? header.slice(sep + 1).trim() : '';
        if (title !== '') {
          for (const job of byId.values()) {
            if (job.sessionTitle === title && typeof job.sessionId === 'string' && job.sessionId !== '') return job.sessionId;
          }
        }
        return '';
      };
      /** The tab-bar ancestor that hosts the clicked drawer's pane, if any. */
      const owningTabHost = (section) => {
        let node = section instanceof Element ? section.parentElement : null;
        for (let depth = 0; node !== null && depth < 16; depth += 1, node = node.parentElement) {
          if (node.querySelector('[role="tab"]') !== null) return node;
        }
        return null;
      };
      /**
       * Whether a tab button is this plugin's jobs page. Native right-sidebar
       * tabs carry neither an id nor aria-controls (only data-dockkit-tab), so
       * fall back to the title this plugin registered for the tab.
       */
      const isJobsTab = (tab) => {
        const id = tab.getAttribute('id') ?? '';
        const controls = tab.getAttribute('aria-controls') ?? '';
        if (id.includes(JOBS_TAB_ID) || controls.includes(JOBS_TAB_ID)) return true;
        const expected = normalize(t('bgNav'));
        if (expected === '') return false;
        const title = normalize(tab.textContent ?? '').replace(/^[^\p{L}\p{N}]+/u, '');
        return title === expected;
      };
      const jumpToTab = (section) => {
        const sessionId = sessionIdOfDrawer(section);
        if (sessionId !== '') {
          window.dispatchEvent(new CustomEvent('dsh-shell-switch:show-session-jobs', { detail: { sessionId } }));
        }
        // Stay inside the strip that owns this drawer's pane. Clicking a jobs
        // tab in another strip (the bottom workbench while the user is in the
        // right sidebar, say) would pop a second panel — that must not happen.
        const host = owningTabHost(section);
        if (host !== null) {
          const tab = [...host.querySelectorAll('[role="tab"]')].find(isJobsTab) ?? null;
          if (tab !== null) {
            if (tab.getAttribute('aria-selected') !== 'true') tab.click();
            return;
          }
          const service = betterSidebarService;
          if (service === null || typeof service.openTab !== 'function') return;
          // Not open in this strip yet: open it in the same surface. DSH's
          // native right sidebar (dockkit) hosts its own strip; the plugin's
          // bottom workbench is the other surface.
          const target = host.querySelector('[data-dockkit-strip-tabs]') !== null ? 'right' : 'bottom';
          try {
            service.openTab({ type: JOBS_TAB_ID, target }, sessionId === '' ? {} : { sessionId });
          } catch (error) {
            try { console.error('[dsh-shell-switch] open jobs sidebar failed:', error); } catch { /* ignore */ }
          }
          return;
        }
        // No owning strip found (detached pane): use any open jobs tab, else
        // open the bottom workbench tab.
        const loose = [...document.querySelectorAll('[role="tab"]')].find(isJobsTab) ?? null;
        if (loose !== null) {
          if (loose.getAttribute('aria-selected') !== 'true') loose.click();
          return;
        }
        const service = betterSidebarService;
        if (service === null || typeof service.openTab !== 'function') return;
        try {
          service.openTab({ type: JOBS_TAB_ID, target: 'bottom' }, sessionId === '' ? {} : { sessionId });
        } catch (error) {
          try { console.error('[dsh-shell-switch] open jobs sidebar failed:', error); } catch { /* ignore */ }
        }
      };
      const sync = () => {
        const drawers = findDrawers();
        if (drawers.length === 0) return;
        const label = t('bgDrawerJump');
        const title = t('bgDrawerJumpTitle');
        for (const section of drawers) {
          if (getComputedStyle(section).position === 'static') section.style.position = 'relative';
          let jump = section.querySelector(`[${JUMP_ATTR}]`);
          if (jump === null) {
            jump = document.createElement('button');
            jump.type = 'button';
            jump.setAttribute(JUMP_ATTR, '');
            jump.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              event.stopImmediatePropagation();
              jumpToTab(jump.parentElement);
            });
          }
          if (jump.parentNode !== section) section.appendChild(jump);
          if (jump.textContent !== label) jump.textContent = label;
          if (jump.title !== title) jump.title = title;
          if (jump.getAttribute('aria-label') !== title) jump.setAttribute('aria-label', title);
          const width = Math.round(jump.getBoundingClientRect().width);
          if (width > 0 && section.style.getPropertyValue('--dsh-sw-jump-w') !== `${width}px`) {
            section.style.setProperty('--dsh-sw-jump-w', `${width}px`);
          }
          // Sit the button on the right, immediately left of the collapse
          // chevron the drawer bar ends with. A missing chevron falls back to
          // the right edge of the pane.
          const bar = section.querySelector('[class*="_jobsDrawerBar"]');
          const chevron = section.querySelector('[class*="_jobsDrawerChev"]');
          if (bar !== null) {
            const sectionRect = section.getBoundingClientRect();
            const barRect = bar.getBoundingClientRect();
            const chevRect = chevron === null ? null : chevron.getBoundingClientRect();
            const jumpRect = jump.getBoundingClientRect();
            const jumpHeight = Math.round(jumpRect.height) || 24;
            const right = chevRect !== null && chevRect.width > 0
              ? Math.max(8, Math.round(sectionRect.right - chevRect.left + 8))
              : 8;
            jump.style.left = 'auto';
            jump.style.right = `${right}px`;
            jump.style.top = `${Math.round(barRect.top - sectionRect.top + (barRect.height - jumpHeight) / 2)}px`;
          }
        }
      };
      const refresh = async () => {
        const seq = ++refreshSeq;
        try {
          const data = await request('/jobs?all=1');
          if (seq !== refreshSeq) return;
          byLabel.clear();
          byId.clear();
          for (const job of Array.isArray(data?.jobs) ? data.jobs : []) {
            if (typeof job?.id !== 'string' || job.id.length === 0) continue;
            byId.set(job.id, job);
            for (const alias of Array.isArray(job.registryIds) ? job.registryIds : []) {
              if (typeof alias === 'string' && alias.length > 0) byId.set(alias, job);
            }
            // Better-sidebar shows the raw command from the official registry,
            // while this plugin may give the same job a human-friendly label.
            for (const key of [job.command, job.label]) {
              const label = normalize(key);
              if (label !== '' && !byLabel.has(label)) byLabel.set(label, job);
            }
          }
          sync();
        } catch {
          // Keep the last known jobs; the next poll will retry.
        }
      };
      const scheduleRefresh = () => {
        if (refreshTimer !== null) return;
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          void refresh();
        }, 300);
      };
      const onClick = (event) => {
        if (!canOpenLog) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target === null) return;
        const jump = target.closest(`[${JUMP_ATTR}]`);
        if (jump !== null) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          jumpToTab(jump.parentElement);
          return;
        }
        const main = target.closest('button');
        if (main === null || !classEnds(main, '_jobsRowMain')) return;
        const section = main.closest('section');
        if (section === null || drawerOf(section) !== section) return;
        const job = resolveRow(main);
        if (job === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        openOverlay(job);
      };
      const relevant = (mutations) => {
        for (const mutation of mutations) {
          const target = mutation.target instanceof Element
            ? mutation.target
            : (mutation.target.parentElement ?? null);
          if (target !== null && drawerOf(target) !== null) return true;
          for (const node of [...mutation.addedNodes, ...mutation.removedNodes]) {
            if (!(node instanceof Element)) continue;
            if (node.hasAttribute('data-dsh-better-sidebar') || drawerOf(node) !== null) return true;
            // React mounts a whole tasks pane in one insertion: the jobs drawer
            // sits inside the added subtree, not at its root. Without this the
            // 更多 button and row interception would wait for the 3 s poll.
            if (node.querySelector?.('section') !== null) {
              for (const section of node.querySelectorAll('section')) {
                if (isJobsDrawer(section)) return true;
              }
            }
          }
        }
        return false;
      };
      const style = document.createElement('style');
      style.setAttribute('data-dsh-sw-drawer-enhancement', '');
      style.textContent = `[${JUMP_ATTR}] { position: absolute; right: 8px; top: 0; z-index: 6;`
        + ' display: inline-flex; flex: none; align-items: center; height: 24px; padding: 0 9px;'
        + ' border: 1px solid color-mix(in srgb, currentColor 24%, transparent); border-radius: 12px; background: transparent;'
        + ' color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 11px; line-height: 22px; cursor: pointer; }'
        + `[${JUMP_ATTR}]:hover { color: var(--dsw-alias-label-primary);`
        + ' background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }'
        + `[${JUMP_ATTR}]:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid`
        + ' var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }'
        + 'section:has(>[data-dsh-sw-drawer-jump]) > [aria-expanded]'
        + ' { padding-right: calc(var(--dsh-sw-jump-w, 48px) + 34px); }';
      document.head.appendChild(style);
      document.addEventListener('click', onClick, true);
      presenceListeners.add(sync);
      observer = new MutationObserver((mutations) => {
        if (!relevant(mutations)) return;
        sync();
        scheduleRefresh();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const onResize = () => sync();
      window.addEventListener('resize', onResize);
      window.addEventListener('scroll', onResize, true);
      sync();
      void refresh();
      poll = setInterval(() => {
        sync();
        if (document.querySelector('[data-dsh-better-sidebar]') !== null) void refresh();
      }, 3000);

      return () => {
        document.removeEventListener('click', onClick, true);
        window.removeEventListener('resize', onResize);
        window.removeEventListener('scroll', onResize, true);
        presenceListeners.delete(sync);
        if (observer !== null) observer.disconnect();
        if (refreshTimer !== null) clearTimeout(refreshTimer);
        if (poll !== null) clearInterval(poll);
        style.remove();
        closeOverlay();
      };
    }

    /**
     * The Background-jobs page. Two views (this conversation / all), a per-
     * session tree, a streaming log per job, and a per-row stop button.
     *
     * Polls the host `/jobs` surface while visible and there is anything
     * running; a manual refresh is always available.
     */
    function JobsPanel(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => key;
      const scope = props.scope ?? {};
      const ctx = props.ctx;
      const visible = props.visible !== false;
      const sessionId = String(scope.sessionId ?? '');
      // betterSidebar passes a jump-to-conversation callback for tabs; use it to
      // offer "go to the originating conversation" on each job / group.
      // "Go to conversation" opens the owning conversation in the MAIN view.
      // Do NOT use onSubagentJump: that callback opens a *subagent* tab
      // (service.openTab({ type: 'subagent' })), i.e. the Tasks page — not the
      // conversation. The correct path (per betterSidebar's own builtin) is the
      // workspace face's `openSession`, which owns main-view selection.
      const jumpTo = (targetSessionId) => {
        if (!targetSessionId || targetSessionId === sessionId) return;
        try {
          const workspace = ctx && typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined;
          if (workspace && typeof workspace.openSession === 'function') {
            workspace.openSession(targetSessionId);
            return;
          }
          const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
          if (sessions && typeof sessions.open === 'function') {
            sessions.open(targetSessionId);
            return;
          }
        } catch (err) {
          try { console.error('[dsh-shell-switch] open conversation failed:', err); } catch {}
        }
      };
      const [view, setView] = React.useState('session'); // 'session' | 'all'
      // The configured default is the opening filter; the shell settings page
      // owns it. Read the cached state for an immediate first paint, then
      // refresh from the host and follow every publish (including a save made
      // in the settings page while this tab is already open).
      const [shellUi, setShellUi] = React.useState(readStateCache);
      useStateSubscription(setShellUi);
      const defaultJobFilter = normalizeJobFilter(shellUi?.ui?.bgDefaultFilter);
      const [jobFilter, setJobFilter] = React.useState(
        () => normalizeJobFilter(readStateCache()?.ui?.bgDefaultFilter),
      ); // 'all' | 'running' | 'failed'
      const filterTouched = React.useRef(false);
      const appliedDefaultJobFilter = React.useRef(defaultJobFilter);
      React.useEffect(() => {
        if (appliedDefaultJobFilter.current === defaultJobFilter) return;
        appliedDefaultJobFilter.current = defaultJobFilter;
        if (!filterTouched.current) setJobFilter(defaultJobFilter);
      }, [defaultJobFilter]);
      React.useEffect(() => {
        let active = true;
        // No settings page visit yet means no cached payload; ask the host once.
        // Publishing the reply seeds every other view too.
        void request('/state').then((next) => {
          if (active) publishState(next);
        }).catch(() => {});
        return () => { active = false; };
      }, []);
      const [data, setData] = React.useState(null); // { active, groups, total } or { jobs }
      const [error, setError] = React.useState(null);
      // Confirmation bubble for "Clear ended" in this sidebar tab. Holds the
      // clicked button, its viewport rect and the cleanup scope.
      const [cleanupConfirm, setCleanupConfirm] = React.useState(null);
      const cleanupConfirmBox = React.useRef(null);
      React.useEffect(() => {
        if (cleanupConfirm === null) return undefined;
        const onDown = (event) => {
          const box = cleanupConfirmBox.current;
          if (box !== null && event.target instanceof Node && box.contains(event.target)) return;
          if (cleanupConfirm.anchor instanceof Element && cleanupConfirm.anchor.contains(event.target)) return;
          setCleanupConfirm(null);
        };
        const onKey = (event) => {
          if (event.key === 'Escape') setCleanupConfirm(null);
        };
        const onViewportChange = () => setCleanupConfirm(null);
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', onViewportChange);
        window.addEventListener('scroll', onViewportChange, true);
        return () => {
          document.removeEventListener('mousedown', onDown, true);
          document.removeEventListener('keydown', onKey, true);
          window.removeEventListener('resize', onViewportChange);
          window.removeEventListener('scroll', onViewportChange, true);
        };
      }, [cleanupConfirm]);
      const [expanded, setExpanded] = React.useState(() => new Set());
      const [openLog, setOpenLog] = React.useState(null); // jobId
      const [logText, setLogText] = React.useState({});
      const [logLoaded, setLogLoaded] = React.useState({}); // successful read, even when empty
      const [logFollow, setLogFollow] = React.useState(true); // auto-scroll to newest
      const [busy, setBusy] = React.useState({});
      React.useEffect(() => {
        if (openLog === null) return undefined;
        const onKey = (event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          setOpenLog(null);
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [openLog]);
      const [autoCleanup, setAutoCleanup] = React.useState({ enabled: true, keep: 50 });
      // Quick one-shot commands (finished successfully within seconds) are noise
      // for this panel: it exists to watch long-running services. Hidden by
      // default, and the choice sticks across sessions. The state mirrors the
      // checkbox label ("hide …"): checked means hiding is on, so the checkbox
      // never reads unchecked while rows are actually being hidden.
      const [copiedJob, setCopiedJob] = React.useState(null);
      const copyTimer = React.useRef(null);
      React.useEffect(() => () => { if (copyTimer.current !== null) clearTimeout(copyTimer.current); }, []);
      const [hideQuick, setHideQuick] = React.useState(() => {
        try { return window.localStorage.getItem('dsh-shell-switch:hideQuick') !== '0'; } catch { return true; }
      });
      const toggleHideQuick = () => setHideQuick((value) => {
        const next = !value;
        try { window.localStorage.setItem('dsh-shell-switch:hideQuick', next ? '1' : '0'); } catch { /* private mode */ }
        return next;
      });
      // The official session panel's "Details" button opens this sidebar tab;
      // when the tab already exists and was left on "All conversations", bring
      // it back to this conversation's list.
      React.useEffect(() => {
        const onShow = (event) => {
          const target = event?.detail?.sessionId;
          if (typeof target !== 'string' || target !== sessionId) return;
          setView('session');
          // The Details shortcut is an explicit "open the sidebar list", so it
          // uses the configured default filter for this conversation.
          filterTouched.current = false;
          setJobFilter(defaultJobFilter);
        };
        window.addEventListener('dsh-shell-switch:show-session-jobs', onShow);
        return () => window.removeEventListener('dsh-shell-switch:show-session-jobs', onShow);
      }, [sessionId, defaultJobFilter]);
      /** Split a job list into what the panel shows and what it hides. */
      const splitQuick = (jobs) => {
        if (!Array.isArray(jobs)) return { visible: [], hidden: 0, quickCount: 0 };
        const quickCount = jobs.filter((job) => job.quickSuccess === true).length;
        if (!hideQuick) return { visible: jobs, hidden: 0, quickCount };
        const visible = jobs.filter((job) => job.quickSuccess !== true);
        return { visible, hidden: jobs.length - visible.length, quickCount };
      };
      const collapsed = React.useRef(new Set());
      // Per-job read offsets live in a ref, not state: advancing the offset must
      // not re-run the polling effect (which state would, causing tight refetch
      // loops). The effect reads/writes this ref only.
      const logOffsetRef = React.useRef({});
      const logEpochRef = React.useRef({});
      // Each list request gets a generation. Only the newest request for the
      // view/session currently on screen may update the panel: an older reply
      // arriving after a switch, refresh or cleanup must not overwrite it.
      const loadSeqRef = React.useRef(0);
      const currentViewRef = React.useRef(view);
      currentViewRef.current = view;
      const currentSessionRef = React.useRef(sessionId);
      currentSessionRef.current = sessionId;

      const load = React.useCallback(async () => {
        const seq = ++loadSeqRef.current;
        const requestedView = view;
        const requestedSession = sessionId;
        try {
          const query = view === 'all' ? '/jobs?all=1' : `/jobs?session=${encodeURIComponent(sessionId)}`;
          const next = await request(query);
          if (seq !== loadSeqRef.current
            || currentViewRef.current !== requestedView
            || currentSessionRef.current !== requestedSession) return;
          setData(next);
          if (next && next.autoCleanup) setAutoCleanup(next.autoCleanup);
          setError(null);
        } catch (failure) {
          if (seq !== loadSeqRef.current
            || currentViewRef.current !== requestedView
            || currentSessionRef.current !== requestedSession) return;
          setError(`${t('bgLoadFailed')}：${failure.message}`);
        }
      }, [view, sessionId, t]);

      // Async actions (kill/remove/cleanup/settings) must refresh whatever
      // view and conversation are current when they finish, not the closure
      // that was current when the click started.
      const loadRef = React.useRef(load);
      loadRef.current = load;

      // A scope switch starts from an empty panel: showing the previous
      // conversation's rows until the new response arrives would let a click
      // act on the wrong job (or leave them stranded if the new load fails).
      React.useEffect(() => {
        setData(null);
        setError(null);
      }, [view, sessionId]);

      // Initial + view-change load.
      React.useEffect(() => { void load(); }, [load]);

      // Poll while visible and something is alive.
      React.useEffect(() => {
        if (!visible) return undefined;
        const anyLive = () => {
          if (data === null) return true;
          const all = data.jobs ?? [...(data.active ?? []), ...((data.groups ?? []).flatMap((g) => g.jobs))];
          return all.some((job) => job.status === 'running' || job.status === 'stopping' || job.status === 'orphan');
        };
        if (!anyLive()) return undefined;
        const timer = setInterval(() => { void load(); }, 4000);
        return () => clearInterval(timer);
      }, [visible, data, load]);

      // Poll the open job's log. Offset is kept in a ref so advancing it does
      // not restart this effect; the effect depends only on which job is open.
      React.useEffect(() => {
        if (openLog === null || !visible) return undefined;
        const jobId = openLog;
        let cancelled = false;
        let timer = null;
        const tick = async () => {
          try {
            const offset = logOffsetRef.current[jobId] ?? 0;
            const epoch = logEpochRef.current[jobId];
            const query = new URLSearchParams();
            query.set('offset', String(offset));
            if (Number.isFinite(epoch) && epoch >= 0) query.set('epoch', String(epoch));
            const read = await request(`/jobs/${encodeURIComponent(jobId)}/log?${query.toString()}`);
            if (cancelled) return;
            const chunk = typeof read.text === 'string' ? read.text : '';
            if (read.reset === true) setLogText((prev) => ({ ...prev, [jobId]: chunk }));
            else if (chunk.length > 0) setLogText((prev) => ({ ...prev, [jobId]: (prev[jobId] ?? '') + chunk }));
            // A successful empty read is a completed load, not perpetual
            // "Loading…": stopped commands often legitimately produce no log.
            setLogLoaded((prev) => ({ ...prev, [jobId]: true }));
            logOffsetRef.current[jobId] = typeof read.offset === 'number' ? read.offset : offset;
            if (Number.isFinite(read.epoch)) logEpochRef.current[jobId] = read.epoch;
          } catch {
            // A missing log file (just started) is not an error worth surfacing.
          } finally {
            // Schedule the next poll only after this one finished, so slow
            // responses cannot overlap and append the same offset twice.
            if (!cancelled) timer = setTimeout(() => { void tick(); }, 1500);
          }
        };
        void tick();
        return () => {
          cancelled = true;
          if (timer !== null) clearTimeout(timer);
        };
      }, [openLog, visible]);

      const kill = async (jobId) => {
        setBusy((prev) => ({ ...prev, [jobId]: true }));
        try {
          await request(`/jobs/${encodeURIComponent(jobId)}/kill`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ reason: 'stopped from sidebar' }),
          });
          await loadRef.current();
        } catch (failure) {
          setError(`${t('bgKillFailed')}：${failure.message}`);
        } finally {
          setBusy((prev) => ({ ...prev, [jobId]: false }));
        }
      };

      const removeJob = async (jobId) => {
        setBusy((prev) => ({ ...prev, [jobId]: true }));
        try {
          await request(`/jobs/${encodeURIComponent(jobId)}/remove`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          // Forget this job's cached log so a same-named future job starts clean.
          setOpenLog((cur) => (cur === jobId ? null : cur));
          setLogText((prev) => { const copy = { ...prev }; delete copy[jobId]; return copy; });
          setLogLoaded((prev) => { const copy = { ...prev }; delete copy[jobId]; return copy; });
          delete logOffsetRef.current[jobId];
          delete logEpochRef.current[jobId];
          await loadRef.current();
        } catch (failure) {
          setError(`${t('bgCleanupFailed')}：${failure.message}`);
        } finally {
          setBusy((prev) => ({ ...prev, [jobId]: false }));
        }
      };

      /** Delete every stopped job in this conversation (or all in 全部 view). */
      const cleanupStopped = async (sessionIdArg) => {
        await request('/jobs/cleanup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(typeof sessionIdArg === 'string' && sessionIdArg.length > 0 ? { session: sessionIdArg } : {}),
        });
        setOpenLog(null);
        await loadRef.current();
      };

      /** Show the confirmation bubble under a "Clear ended" button. */
      const openCleanupConfirm = (event, sessionIdArg) => {
        event.preventDefault();
        event.stopPropagation();
        const anchor = event.currentTarget;
        const rect = anchor.getBoundingClientRect();
        const scopeArg = typeof sessionIdArg === 'string' && sessionIdArg.length > 0 ? sessionIdArg : null;
        setCleanupConfirm((current) => {
          if (current !== null && current.anchor === anchor) return null;
          return { anchor, rect, scopeArg };
        });
      };

      /** Run the cleanup only after the bubble's confirm button is clicked. */
      const confirmCleanupStopped = async () => {
        if (cleanupConfirm === null || cleanupConfirm.busy === true) return;
        const scopeArg = cleanupConfirm.scopeArg;
        setCleanupConfirm((current) => (current === null ? null : { ...current, busy: true, error: null }));
        try {
          await cleanupStopped(scopeArg);
          setCleanupConfirm(null);
        } catch (failure) {
          setCleanupConfirm((current) => (current === null
            ? null
            : { ...current, busy: false, error: `${t('bgCleanupFailed')}：${failure.message}` }));
        }
      };

      const updateAutoCleanup = async (next) => {
        const merged = { enabled: next.enabled !== undefined ? next.enabled : autoCleanup.enabled, keep: next.keep !== undefined ? next.keep : autoCleanup.keep };
        setAutoCleanup(merged);
        try {
          const applied = await request('/jobs/auto-cleanup', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(merged),
          });
          setAutoCleanup({ enabled: applied.enabled, keep: applied.keep });
          await loadRef.current();
        } catch (failure) {
          setError(`${t('bgCleanupFailed')}：${failure.message}`);
        }
      };

      const toggleGroup = (key) => {
        const set = collapsed.current;
        if (set.has(key)) set.delete(key); else set.add(key);
        setExpanded(new Set(set));
      };

      /** Copy one job's command to the clipboard, briefly confirming on the button. */
      const copyCommand = async (job) => {
        const value = job.command || job.label || '';
        let ok = false;
        try {
          await navigator.clipboard.writeText(value);
          ok = true;
        } catch {
          try {
            const area = document.createElement('textarea');
            area.value = value;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            ok = document.execCommand('copy');
            area.remove();
          } catch { ok = false; }
        }
        if (!ok) return;
        setCopiedJob(job.id);
        if (copyTimer.current !== null) clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopiedJob(null), 1500);
      };

      /** How a non-live job ended: manual stop, tool-call stop, normal exit or failure. */
      const endKind = (job) => jobEndKind(job);

      const statusLabel = (job) => jobStatusLabel(job, t);

      /** Only running is green and only failure is red; every other state stays neutral. */
      const statusTone = (job) => jobStatusTone(job);

      const renderJob = (job, opts) => {
        const options = opts ?? {};
        const live = job.status === 'running' || job.status === 'stopping' || job.status === 'orphan';
        const neutralParts = [];
        if (job.pid) neutralParts.push(`pid ${job.pid}`);
        if (job.promoted) neutralParts.push(t('bgPromoted'));
        const neutral = neutralParts.join(' · ');
        const approved = job.sandbox?.enforcement === 'bg-unconfined-approved' ? t('bgApprovedUnconfined') : '';
        const commandText = typeof job.command === 'string' ? job.command.trim() : '';
        const showCommand = commandText.length > 0 && commandText !== String(job.label ?? '').trim();
        const status = statusLabel(job);
        const duration = elapsed(job.startedAt, job.endedAt, t);
        const tone = statusTone(job);
        const meta = [neutral, status, approved, duration].filter(Boolean).join(' · ');
        return h('div', { key: job.id },
          h('div', { style: { ...jobStyles.job, ...(options.border === true ? jobStyles.jobBorder : null) } },
            h('span', { style: jobStyles.dot(tone), title: status }),
            h('div', { style: jobStyles.jobMain },
              h('span', { style: jobStyles.label, title: job.command ?? job.label }, job.label),
              showCommand ? h('span', { style: jobStyles.command, title: commandText }, commandText) : null,
              h('span', { style: jobStyles.meta, title: meta },
                neutral ? h('span', { style: jobStyles.metaParts }, neutral) : null,
                h('span', { style: { ...jobStyles.metaStatus, color: tone } }, status),
                approved ? h('span', { style: jobStyles.metaParts }, approved) : null,
                h('span', { style: jobStyles.metaTime }, duration))),
            h('div', { style: jobStyles.jobActions },
              h('button', { type: 'button', className: 'dsh-sw-copy', style: jobStyles.btnLog, title: job.command || job.label, onClick: () => copyCommand(job) }, copiedJob === job.id ? t('bgCopied') : t('bgCopyCommand')),
              h('button', { type: 'button', className: 'dsh-sw-log', style: jobStyles.btnLog, onClick: () => setOpenLog(job.id) }, t('bgOpenLog')),
              live
                ? h('button', { type: 'button', className: 'dsh-sw-danger', style: jobStyles.btnDanger, disabled: busy[job.id] === true, onClick: () => kill(job.id) }, busy[job.id] ? t('bgKilling') : t('bgKill'))
                : h('button', { type: 'button', className: 'dsh-sw-clean', style: jobStyles.btnLog, disabled: busy[job.id] === true, title: t('bgCleanupHint'), onClick: () => removeJob(job.id) }, t('bgCleanup')))));
      };

      /** Is a job live (running/stopping/orphan)? */
      const isLive = (job) => job.status === 'running' || job.status === 'stopping' || job.status === 'orphan';
      const matchesJobFilter = (job) => {
        if (jobFilter === 'running') return isLive(job);
        if (jobFilter === 'failed') return !isLive(job) && endKind(job) === 'failed';
        return true;
      };
      const filterEmptyText = () => jobFilter === 'running' ? t('bgFilterEmptyRunning') : jobFilter === 'failed' ? t('bgFilterEmptyFailed') : null;

      /**
       * One conversation group. Inside it jobs split into a RUNNING section and
       * a STOPPED section, each with its own sub-header. The stopped header
       * carries a "clean up" action; live jobs are never cleaned. `ownerId`
       * (another conversation) makes the header a jump target too.
       */
      const renderGroup = (key, title, jobs, opts) => {
        if (!Array.isArray(jobs) || jobs.length === 0) return null;
        const options = opts ?? {};
        const collapsible = options.collapsible === true;
        const plain = options.plain === true;
        const current = options.current === true;
        const isCollapsed = collapsible && collapsed.current.has(key);
        const canJump = Boolean(options.ownerId) && options.ownerId !== sessionId;
        const live = jobs.filter(isLive);
        const stopped = jobs.filter((job) => !isLive(job));

        const sectionHead = (subKey, label, count, withCleanup, withBorder) => h('div', {
          key: subKey,
          style: { ...jobStyles.sectionHead, ...(withBorder ? jobStyles.sectionHeadBorder : null) },
        },
          h('span', { style: jobStyles.sectionLabel }, label),
          h('span', { style: jobStyles.groupCount }, `${count}`),
          h('span', { style: jobStyles.spacer }),
          withCleanup && count > 0
            ? h('button', {
              type: 'button',
              className: 'dsh-sw-act',
              style: jobStyles.btnLog,
              title: t('bgCleanupHint'),
              onClick: (e) => { openCleanupConfirm(e, options.cleanupSession); },
            }, t('bgCleanupStopped'))
            : null);

        const rows = (list) => list.map((job, index) => renderJob(job, { border: index > 0 }));

        const head = plain ? null : h('div', {
          style: { ...jobStyles.groupHead, ...(collapsible ? jobStyles.groupHeadClickable : null) },
          role: collapsible ? 'button' : undefined,
          tabIndex: collapsible ? 0 : undefined,
          onClick: collapsible ? () => toggleGroup(key) : undefined,
          onKeyDown: collapsible ? (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleGroup(key); }
          } : undefined,
        },
          h('span', { style: jobStyles.caret }, collapsible ? (isCollapsed ? '▸' : '▾') : ''),
          h('span', { style: { ...jobStyles.groupTitle, ...(current ? { color: 'var(--dsw-alias-label-primary)' } : null) }, title }, title),
          h('span', { style: jobStyles.groupCount }, `· ${jobs.length}`),
          h('span', { style: jobStyles.spacer }),
          canJump
            ? h('button', { type: 'button', className: 'dsh-sw-jump', style: jobStyles.btnLog, title: t('bgJump'), onClick: (e) => { e.stopPropagation(); try { jumpTo(options.ownerId); } catch {} } }, `${t('bgJump')} →`)
            : null);

        const card = h('div', { style: jobStyles.card },
          live.length > 0
            ? h('div', { key: 'run' },
              sectionHead('run', t('bgRunningGroup'), live.length, false, false),
              rows(live))
            : null,
          stopped.length > 0
            ? h('div', { key: 'stop' },
              sectionHead('stop', t('bgStoppedGroup'), stopped.length, true, live.length > 0),
              rows(stopped))
            : null);

        return h('div', { key, style: jobStyles.group }, head, isCollapsed ? null : card);
      };

      /** Group a flat job list by owner session, this conversation first. */
      const groupByOwner = (jobs) => {
        const byOwner = new Map();
        for (const job of jobs) {
          const key = job.sessionId || '';
          if (!byOwner.has(key)) byOwner.set(key, []);
          byOwner.get(key).push(job);
        }
        return byOwner;
      };

      const total = data === null ? 0 : (data.jobs ? data.jobs.length : (data.total ?? 0));
      const body = [];
      let hiddenQuick = 0;
      let collapsibleKeys = [];
      let quickTotal = 0;
      let visibleTotal = 0;
      if (data !== null) {
        if (view === 'all' && Array.isArray(data.jobs)) {
          const split = splitQuick(data.jobs);
          hiddenQuick = split.hidden;
          quickTotal = split.quickCount;
          const visible = split.visible.filter(matchesJobFilter);
          visibleTotal = visible.length;
          const byOwner = groupByOwner(visible);
          const mine = byOwner.get(sessionId) ?? [];
          byOwner.delete(sessionId);
          if (mine.length > 0) {
            // The current conversation is collapsible too, so 全部折叠/展开
            // controls every group shown here, including this session.
            collapsibleKeys.push('this');
            body.push(renderGroup('this', t('bgThis'), mine, { current: true, collapsible: true, cleanupSession: sessionId }));
          }
          let index = 0;
          for (const [owner, jobs] of byOwner) {
            index += 1;
            collapsibleKeys.push(`g${index}`);
            const title = owner ? sessionLabel(jobs[0]) || shortSession(owner) : t('bgNoOwner');
            body.push(renderGroup(`g${index}`, title, jobs, { collapsible: true, ownerId: owner, cleanupSession: owner }));
          }
          if (visible.length === 0) {
            body.push(h('div', { key: 'empty', style: jobStyles.empty }, filterEmptyText() ?? (hiddenQuick > 0 ? t('bgQuickOnly') : t('bgEmpty'))));
          }
        } else if (view === 'session') {
          // This-conversation view shows ONLY this conversation's jobs. Other
          // conversations live in the 全部 view — earlier they leaked in here,
          // which read as "本会话 shows other sessions' jobs".
          const split = splitQuick(Array.isArray(data.active) ? data.active : []);
          const active = split.visible.filter(matchesJobFilter);
          hiddenQuick = split.hidden;
          quickTotal = split.quickCount;
          visibleTotal = active.length;
          if (active.length === 0) {
            body.push(h('div', { key: 'empty', style: jobStyles.empty }, filterEmptyText() ?? (hiddenQuick > 0 ? t('bgQuickOnly') : t('bgEmptySession'))));
            // Only offer the way to 全部 when this conversation is empty; a
            // non-empty list already has the 全部会话 tab right above it.
            const otherCount = splitQuick((Array.isArray(data.groups) ? data.groups : [])
              .flatMap((g) => g.jobs ?? [])).visible.filter(matchesJobFilter).length;
            if (otherCount > 0) {
              body.push(h('button', {
                key: 'other-hint',
                type: 'button',
                className: 'dsh-sw-jump',
                style: { ...jobStyles.btnLog, alignSelf: 'center', margin: '2px auto 0' },
                onClick: () => setView('all'),
              }, `${t('bgOtherHint')} ${otherCount} · ${t('bgViewAll')} →`));
            }
          } else {
            body.push(renderGroup('this', t('bgThis'), active, { current: true, plain: true, cleanupSession: sessionId }));
          }
        }
      }

      const anyCollapsed = collapsibleKeys.some((key) => collapsed.current.has(key));
      const toggleAllGroups = () => {
        const set = collapsed.current;
        if (anyCollapsed) {
          for (const key of collapsibleKeys) set.delete(key);
        } else {
          for (const key of collapsibleKeys) set.add(key);
        }
        setExpanded(new Set(set));
      };
      const confirmRect = cleanupConfirm === null ? null : cleanupConfirm.rect;
      const confirmWidth = 260;
      const confirmLeft = confirmRect === null
        ? 8
        : Math.max(8, Math.min(confirmRect.right - confirmWidth, window.innerWidth - confirmWidth - 8));
      let confirmTop = confirmRect === null ? 8 : confirmRect.bottom + 6;
      if (confirmRect !== null && confirmTop + 140 > window.innerHeight - 8) {
        confirmTop = Math.max(8, confirmRect.top - 130);
      }
      const confirmMessage = cleanupConfirm === null
        ? ''
        : cleanupConfirm.scopeArg === null ? t('bgCleanupConfirmAll') : t('bgCleanupConfirm');
      const confirmPopover = cleanupConfirm === null
        ? null
        : h('div', {
          ref: cleanupConfirmBox,
          role: 'dialog',
          'aria-modal': 'false',
          style: {
            position: 'fixed',
            zIndex: 10000,
            left: `${confirmLeft}px`,
            top: `${confirmTop}px`,
            width: `${confirmWidth}px`,
            boxSizing: 'border-box',
            padding: '10px 12px',
            border: '1px solid var(--dsw-alias-border-l1)',
            borderRadius: '10px',
            background: 'var(--dsw-alias-bg-layer-1)',
            color: 'var(--dsw-alias-label-primary)',
            boxShadow: '0 6px 20px rgba(0, 0, 0, 0.18)',
            fontSize: '12px',
            lineHeight: '1.5',
          },
          onClick: (event) => event.stopPropagation(),
        },
          h('div', null, confirmMessage),
          cleanupConfirm.error !== undefined
            ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', marginTop: '6px' } }, cleanupConfirm.error)
            : null,
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', marginTop: '10px' } },
            h('button', {
              type: 'button',
              style: jobStyles.toolBtn,
              disabled: cleanupConfirm.busy === true,
              onClick: () => setCleanupConfirm(null),
            }, t('bgOfficialCleanupCancel')),
            h('button', {
              type: 'button',
              className: 'dsh-sw-danger',
              style: {
                ...jobStyles.btnDanger,
                borderColor: 'transparent',
                background: 'var(--dsw-alias-state-error-primary)',
                color: '#fff',
                opacity: cleanupConfirm.busy === true ? 0.5 : 1,
              },
              disabled: cleanupConfirm.busy === true,
              onClick: () => { void confirmCleanupStopped(); },
            }, t('bgOfficialCleanupOk'))));
      const openJob = openLog === null || data === null
        ? undefined
        : (data.jobs ?? [
          ...(Array.isArray(data.active) ? data.active : []),
          ...((Array.isArray(data.groups) ? data.groups : []).flatMap((group) => group.jobs ?? [])),
        ]).find((job) => job.id === openLog);
      const logModal = openJob === undefined
        ? null
        : h(LogView, {
          job: openJob,
          t,
          text: logText[openJob.id] ?? '',
          loading: logLoaded[openJob.id] !== true,
          forceFull: true,
          onExitFull: () => setOpenLog(null),
        });
      return h('div', { style: jobStyles.root },
        h('style', null, jobCss),
        h('div', { style: jobStyles.toolbar },
          h('div', { style: jobStyles.seg },
            h('button', { type: 'button', style: jobStyles.segBtn(view === 'session'), 'aria-pressed': view === 'session', onClick: () => setView('session') }, t('bgThis')),
            h('button', { type: 'button', style: jobStyles.segBtn(view === 'all'), 'aria-pressed': view === 'all', onClick: () => setView('all') }, t('bgAll'))),
          h('span', { style: jobStyles.countPill }, data === null ? '…' : `${visibleTotal}`),
          h('span', { style: jobStyles.spacer }),
          h('div', { style: jobStyles.seg },
            ...[['all', 'bgFilterAll'], ['running', 'bgFilterRunning'], ['failed', 'bgFilterFailed']].map(([key, label]) =>
              h('button', {
                key, type: 'button',
                style: jobStyles.segBtn(jobFilter === key),
                'aria-pressed': jobFilter === key,
                onClick: () => {
                  filterTouched.current = true;
                  setJobFilter(key);
                },
              }, t(label)))),
          view === 'all' && collapsibleKeys.length > 0
            ? h('button', { type: 'button', className: 'dsh-sw-act', style: jobStyles.toolBtn, onClick: toggleAllGroups }, anyCollapsed ? t('bgExpandAll') : t('bgCollapseAll'))
            : null,
          h('button', { type: 'button', className: 'dsh-sw-act', style: jobStyles.toolBtn, title: t('bgCleanupHint'), onClick: (e) => openCleanupConfirm(e, view === 'session' ? sessionId : undefined) }, t('bgCleanupStopped')),
          h('button', { type: 'button', className: 'dsh-sw-act', style: jobStyles.toolBtn, onClick: () => load() }, t('bgRefresh'))),
        h('div', { style: jobStyles.options },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '2px' } },
            jobToggle(autoCleanup.enabled === true, (checked) => updateAutoCleanup({ enabled: checked }), t('bgAutoCleanup'), t('bgAutoHint')),
            autoCleanup.enabled
              ? h('span', { style: { ...jobStyles.optLabel, cursor: 'default' }, title: t('bgAutoHint') },
                h('span', null, `(${t('bgAutoKeep')}`),
                h('input', {
                  type: 'number', min: 0, max: 999, value: autoCleanup.keep,
                  style: jobStyles.optNum,
                  onChange: (e) => {
                    const n = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(n)) updateAutoCleanup({ keep: Math.max(0, n) });
                  },
                }),
                h('span', null, `${t('bgAutoKeepUnit')})`))
              : null),
          jobToggle(
            hideQuick,
            toggleHideQuick,
            `${t('bgHideQuick')}${quickTotal > 0 ? t('bgQuickCount').replace('{n}', String(quickTotal)) : ''}`,
            t('bgQuickOnly')),
          h('button', {
            type: 'button',
            className: 'dsh-sw-act',
            title: t('bgQuickSettings'),
            'aria-label': t('bgQuickSettings'),
            style: { ...jobStyles.toolBtn, marginLeft: 'auto', padding: '2px 6px', lineHeight: '18px', fontSize: '14px' },
            onClick: () => { openShellSettings(t); },
          }, '⚙')),
        error !== null ? h('div', { style: jobStyles.err, role: 'alert' }, error) : null,
        h('div', { style: jobStyles.scroller }, body),
        confirmPopover,
        logModal);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-shell-switch: locale');
        // The official session panel already renders background jobs. Add two
        // local affordances to its section: start unfolded, and open this
        // plugin's rows in the sidebar's fullscreen log instead of the inline
        // drawer. Guarded so an older/incompatible panel markup is untouched.
        ctx.effect(() => installOfficialPanelEnhancement(t), 'dsh-shell-switch: official panel enhancements');
        // Better-sidebar's Tasks page folds a compact jobs drawer into the same
        // view; make its logs readable and add a jump to this plugin's jobs tab.
        let officialJobsClient = null;
        ctx.effect(
          () => installBetterSidebarDrawerEnhancement(t, () => officialJobsClient),
          'dsh-shell-switch: better-sidebar jobs drawer',
        );
        // The official background-jobs section only reads the live registry;
        // merge this plugin's saved finished jobs so reopening a conversation
        // shows the same history there as in the sidebar.
        ctx.inject(['jobs'], (jobsCtx) => {
          jobsCtx.effect(() => {
            officialJobsClient = jobsCtx.jobs
              ?? (typeof jobsCtx.get === 'function' ? jobsCtx.get('jobs') : undefined)
              ?? null;
            return () => { officialJobsClient = null; };
          }, 'dsh-shell-switch: official jobs client');
          jobsCtx.effect(() => installOfficialJobHistory(jobsCtx), 'dsh-shell-switch: official job history');
        });
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'shell-switch',
          order: 12,
          label: () => t('nav'),
          locale: NS,
          inject: () => ({ t }),
        }, ShellSection));
        // The bundle's own page (Plugins → Installed → this plugin) shows the
        // same Shell settings between the short description and the parts
        // list, so the plugin page is useful without rendering the README.
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-shell-switch',
          locale: NS,
          inject: () => ({ t }),
        }, (slotProps) => h(ShellSection, { ...slotProps, compact: true })));
        // The shell a command runs in is a per-command choice, so it also gets a
        // compact switch in the composer tool row (conversation.input.left) —
        // next to the permission control, one click instead of a dialog path.
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'shell-switch-composer',
          order: 30,
          locale: NS,
          inject: () => ({ t }),
        }, ComposerShellPicker));
        // The official Terminal/Shell settings page (ui-settings-shell) is an
        // official plugins.item `shell` detail page. Add the shell selector
        // there through the public detail-section slot instead of a second
        // settings page only. It renders nothing for any other page.
        ctx.slots.inject('plugins.detail.section', () => ctx.slots.register({
          name: 'plugins.detail.section',
          id: 'shell-switch-shell-page',
          order: 60,
          locale: NS,
          inject: () => ({ t }),
        }, ShellPluginsDetailSection));
        // Replace only the shell tool rows. Other tools keep the host's own
        // cards. Priority -1 intentionally shadows the shipped bash/pwsh view.
        for (const toolKey of ['bash', 'pwsh']) {
          ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
            { name: 'tool.call.toolview', key: toolKey, priority: -1 },
            (slotProps) => h(ShellToolCard, { ...slotProps, t }),
          ));
        }
        // A background job call gets the same expandable shell-card treatment:
        // its label and job state in the row, the command and the job's live
        // log in the body. bg_start returns as soon as the process is detached,
        // so the card itself follows the job until it ends.
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
          { name: 'tool.call.toolview', key: 'bg_start' },
          (slotProps) => h(BackgroundStartCard, { ...slotProps, t }),
        ));
        // Register the background-jobs page into dsh-better-sidebar. That
        // plugin is OPTIONAL, so `betterSidebar` is not declared in this
        // plugin's module-level `inject` (a missing service would block the
        // whole client from loading). Instead `ctx.inject([...], cb)` runs the
        // callback exactly when the service becomes available and never when it
        // is absent — the correct optional-dependency form. A plain
        // `ctx.get('betterSidebar')` inside `ctx.effect` raced the service and
        // ran before it existed, so the tab silently never registered.
        ctx.inject(['betterSidebar'], (serviceCtx) => {
          serviceCtx.effect(() => {
            setBetterSidebarPresent(true);
            return () => setBetterSidebarPresent(false);
          }, 'dsh-shell-switch: better-sidebar presence');
          serviceCtx.effect(() => {
            const service = serviceCtx.betterSidebar ?? (typeof serviceCtx.get === 'function' ? serviceCtx.get('betterSidebar') : undefined);
            if (service === undefined || typeof service.registerTab !== 'function') return () => {};
            const dispose = service.registerTab({
              id: JOBS_TAB_ID,
              title: () => t('bgNav'),
              description: () => t('bgDescription'),
              icon: () => h('span', { style: { fontSize: '15px' } }, '▤'),
              order: 62,
              single: true,
              component: (props) => h(JobsPanel, { ...props, t }),
            });
            betterSidebarService = service;
            // The presence effect above may have fired before this service
            // reference was stored; notify again now that opening a tab works.
            setBetterSidebarPresent(true);
            return () => {
              if (betterSidebarService === service) betterSidebarService = null;
              if (typeof dispose === 'function') dispose();
            };
          }, 'dsh-shell-switch: better-sidebar jobs tab');
        });
        // The terminal client remembers a preferred shell in localStorage. Keep
        // that preference aligned while following is enabled, including when
        // the user never opens this Settings page before opening a terminal.
        ctx.inject(['webTerminals'], (serviceCtx) => {
          serviceCtx.effect(() => {
            const service = serviceCtx.webTerminals ?? serviceCtx.get?.('webTerminals');
            terminalService = service;
            let active = true;
            void request('/state').then((next) => {
              if (active) syncTerminalPreference(next);
            }).catch(() => {});
            return () => {
              active = false;
              if (terminalService === service) terminalService = undefined;
            };
          }, 'dsh-shell-switch: terminal preference sync');
        });
      },
    };
  },
});
