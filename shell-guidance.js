/**
 * Model-facing dialect guidance for the shared shell tools.
 *
 * The plugin mounts DSH's official `bash` tool for every bash-family shell and
 * the official `pwsh` tool for PowerShell. Those tools describe bash / pwsh,
 * so when the selected shell is a different dialect — zsh, ksh, POSIX sh
 * (dash/ash/BusyBox), fish, cmd.exe, Nushell or Windows PowerShell 5.1 — the
 * model would keep writing syntax that the selected shell rejects. This module
 * turns the resolved shell into a short system-prompt note; plain bash or
 * PowerShell 7 returns an empty string, which withdraws the section because the
 * tool description already applies.
 *
 * fish, cmd.exe and Nushell run in their own syntax: they are selectable, but
 * the plugin's tool is still the bash tool, so their note also says the support
 * is best-effort and the command must be written in that shell's syntax.
 *
 * The text depends only on the dialect, never on install paths or version
 * strings, so re-selecting another copy of the same shell does not churn the
 * prompt.
 */

import { isPowerShell } from './argv.js';

/** System-prompt section name; also used by tests and the troubleshooting skill. */
export const DIALECT_SECTION_NAME = 'tool:shell-switch-dialect';

const ZSH_GUIDANCE = `The \`bash\` tool on this machine runs commands with zsh, not bash. zsh accepts most bash syntax, but mind these differences:
- An unmatched glob is an error (\`no matches found\`), not an empty list: quote the pattern, use \`find\`, or \`setopt null_glob\` inside a subshell.
- Arrays are 1-indexed; \`readarray\` and \`mapfile\` do not exist, \`\${var,,}\`-style case conversion is unavailable, and unquoted parameter expansion does not split into words.
- Non-interactive zsh does not read \`~/.zshrc\`, so aliases and functions from it are unavailable.
- If a command fails on zsh syntax or glob errors, rewrite it in POSIX syntax instead of retrying the same command.`;

const KSH_GUIDANCE = `The \`bash\` tool on this machine runs commands with ksh, not bash. Use POSIX syntax plus portable ksh features (\`typeset\`, \`[[ ]]\`, \`$(( ))\`); bash-only builtins and expansions such as \`readarray\`/\`mapfile\`, \`source\`, \`declare\` and \`\${var,,}\` may be unavailable. Prefer \`.\` over \`source\` and \`printf\` over \`echo -e\`. If a command fails on a bash-only construct, rewrite it in POSIX syntax instead of retrying the same command.`;

const POSIX_GUIDANCE = `The \`bash\` tool on this machine runs commands with a POSIX shell (dash, ash or BusyBox sh), not bash. Write strict POSIX sh:
- No \`[[ ]]\`, arrays, \`source\` (use \`.\`), \`function\` keyword, brace expansion (\`{a,b}\`), here-strings (\`<<<\`), \`$'...'\` or \`(( ))\`; use \`[ ]\`, \`printf\` and \`$(( ))\` instead.
- \`set -o pipefail\` is not portable (dash rejects it); check exit codes explicitly instead.
- \`echo -e\` is unreliable; use \`printf\`.
- On BusyBox only the installed applets exist and their options are reduced.
If a command fails with \`Bad substitution\`, \`not found\` or \`unexpected ...\`, rewrite it in POSIX syntax instead of retrying the same command.`;

const FISH_GUIDANCE = `The \`bash\` tool on this machine runs commands with fish, not bash. fish is supported on a best-effort basis and its syntax differs from bash; the tool still describes itself as a bash tool, so write fish syntax from the first try.
- Set variables with \`set NAME value\`, export with \`set -gx NAME value\`, erase with \`set -e NAME\`. There is no \`export NAME=value\`, \`local\`, \`unset\`, or POSIX \`NAME=value command\` prefix; use \`env NAME=value command\` for a one-off variable.
- No \`[[ ]]\` or \`(( ))\`: use \`test ...\` / \`[ ... ]\` and \`math\`. No \`\${VAR:-default}\`. The last exit status is \`$status\`, not \`$?\`.
- Functions are \`function name; ...; end\` (no \`name() { ... }\`); \`if\`/\`for\`/\`while\` blocks end with \`end\` (no \`fi\`, \`done\`, \`esac\`).
- Command substitution can be written \`(command)\`; positional arguments are \`$argv[1]\`, not \`$1\`. No \`$'...'\`, \`<<<\`, or \`{a,b}\` brace expansion.
- Pipelines, \`;\`, \`&&\`, \`||\` and \`2>&1\` work.
If fish reports a parse error (\`Unknown command\`, \`Expected ...\`, \`Missing end\`), rewrite the command in fish syntax instead of retrying the same command.`;

const CMD_GUIDANCE = `The \`bash\` tool on this machine runs commands with cmd.exe, not bash. cmd.exe is supported on a best-effort basis and its syntax differs from bash; the tool still describes itself as a bash tool, so write cmd syntax from the first try.
- Environment variables: \`set NAME=value\`, read with \`%NAME%\` (not \`$NAME\`); there is no \`export\`.
- No \`[[ ]]\`, \`$( )\`, backticks, \`\${...}\`, single-quote quoting, \`~\`, \`#\` comments (use \`rem\`), or \`;\` command chaining; quote paths with double quotes. \`&&\` and \`||\` work.
- Conditionals: \`if exist file (...) else (...)\`, \`if %ERRORLEVEL% neq 0 (...)\`; loops: \`for /f "delims=" %i in (...) do (...)\` (\`%%i\` inside a .bat/.cmd file). The last status is \`%ERRORLEVEL%\`, not \`$?\`.
- Use Windows paths (\`C:\\...\`) and built-ins such as \`dir\`, \`type\`, \`copy\`, \`move\`, \`del\`, \`mkdir\`, \`findstr\`, \`where\`; there is no \`rm\`, \`ls\`, \`cat\`, or \`grep\`. \`echo.\` prints a blank line.
If cmd reports \`'...' is not recognized as an internal or external command\` or a syntax error, rewrite the command in cmd syntax instead of retrying the same command.`;

const NU_GUIDANCE = `The \`bash\` tool on this machine runs commands with Nushell, not bash. Nushell is supported on a best-effort basis and its syntax differs from bash; the tool still describes itself as a bash tool, so write nu syntax from the first try.
- Bind values with \`let name = value\`; environment variables are \`$env.NAME\` (assign with \`$env.NAME = "value"\`); there is no \`export\` and no POSIX \`$VAR\` expansion.
- Data flows as structured values, not text: use \`^program\` to run an external program (for example \`^ls\`), and pipelines built from nu commands (\`where\`, \`select\`, \`get\`).
- No \`[[ ]]\`, \`name() { ... }\`, \`$( )\`, or \`for ... do ... done\`: use \`if cond { ... } else { ... }\`, \`for x in list { ... }\`, and \`def name [] { ... }\`. Blocks use braces, not \`then/fi/done/esac\`.
If nu reports a parse error or a type mismatch, rewrite the command in Nushell syntax instead of retrying the same command.`;

const LEGACY_POWERSHELL_GUIDANCE = `The \`pwsh\` tool on this machine runs Windows PowerShell 5.1 (\`powershell.exe\`), not PowerShell 7. Avoid PowerShell 7-only syntax: \`&&\`/\`||\` pipeline chains, \`??\` and \`??=\`, the \`? :\` ternary, \`ForEach-Object -Parallel\`, \`Test-Json\` and \`Join-String\`. Chain commands with \`;\` and check \`$LASTEXITCODE\` or \`$?\` instead, and use \`ConvertFrom-Json\` for JSON.`;

/** Whether a PowerShell shell record is the legacy Windows PowerShell 5.1. */
function isLegacyPowerShell(shell) {
  if (!isPowerShell(shell)) return false;
  if (shell.id === 'powershell') return true;
  if (/[/\\]windowspowershell[/\\]/i.test(String(shell.path ?? ''))) return true;
  const major = /^(\d+)/.exec(String(shell.version ?? ''));
  return major !== null && Number(major[1]) < 6;
}

/**
 * Dialect note for one resolved shell, or `''` when the tool description
 * already matches the shell (bash-family bash, PowerShell 7, embedded Niubash).
 * @param {Record<string, unknown> | undefined | null} shell - resolved shell entry.
 * @returns {string} prompt section text (English, like the shipped tool descriptions).
 */
export function shellGuidance(shell) {
  if (shell === null || typeof shell !== 'object') return '';
  if (shell.compatible === false) return '';
  if (isLegacyPowerShell(shell)) return LEGACY_POWERSHELL_GUIDANCE;
  switch (shell.family) {
    case 'zsh': return ZSH_GUIDANCE;
    case 'ksh': return KSH_GUIDANCE;
    case 'posix': return POSIX_GUIDANCE;
    case 'fish': return FISH_GUIDANCE;
    case 'cmd': return CMD_GUIDANCE;
    case 'nu': return NU_GUIDANCE;
    default: return '';
  }
}
