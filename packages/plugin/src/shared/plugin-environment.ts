/**
 * The runtime environment each harness documents for its plugins' parts, in
 * one place: the variables, the fields of each kind of part where `${NAME}`
 * resolves, what is exported to the processes a part starts, and the data
 * directory's guarantee. Every consumer (the MCP mount, direct and through the
 * capability catalog; the hooks runner; command and skill rendering with its
 * `!` lines and `@file` references; the invocation rules of `allowed-tools`;
 * agent prompts) reads this table and keeps no list of its own.
 *
 * Sources:
 * - Claude Code: https://code.claude.com/docs/en/plugins/manifest-reference.md,
 *   "Environment variables" and "Where each variable resolves"; skill
 *   variables `${CLAUDE_SKILL_DIR}` and `${CLAUDE_SESSION_ID}`:
 *   https://code.claude.com/docs/en/skills.md; `${VAR}` and `${VAR:-default}`
 *   in `.mcp.json`: https://code.claude.com/docs/en/mcp.md ("Environment
 *   variable expansion in `.mcp.json`"); `${user_config.KEY}` and `CLAUDE_PLUGIN_OPTION_<KEY>`: the same page,
 *   "Reference a saved value" and "Fields that run through a shell".
 * - Codex: plugin hooks receive `PLUGIN_ROOT`, `PLUGIN_DATA`,
 *   `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA`
 *   (https://developers.openai.com/codex/hooks, "Plugin hooks";
 *   https://developers.openai.com/codex/plugins/build); plugin MCP servers
 *   reach `CODEX_HOME` and `CODEX_MCP_NODE_PATH` through their `env_vars`.
 * - Agent Plugins: https://agent-plugins.org/specification §9 and
 *   https://agent-plugins.org/client-implementers/mcp-runtime.
 * - OpenCode documents no plugin variables: a plugin is a module that receives
 *   `{ project, directory, worktree, … }` (https://opencode.ai/docs/plugins/).
 *
 * @module @kirkchinese/harness-forge
 */
import { lstatSync, mkdirSync, opendirSync, type Dir } from 'node:fs'
import { join } from 'node:path'
import { codexHome } from '@kirkchinese/harness-forge-core'
import { removeTree } from './remove-tree.js'

/** The harnesses whose plugin environment differs. */
export type EnvironmentDialect = 'claude-code' | 'codex' | 'agent-plugins' | 'opencode'

/**
 * The kinds of plugin part with their own environment. `content` is a skill's,
 * command's or agent's Markdown body; `content-shell` the `` !`cmd` `` and
 * ```` ```! ```` lines in it; `invocation-rule` the `allowed-tools` and
 * `disallowed-tools` rules of its frontmatter.
 */
export type PartKind = 'hook-command' | 'monitor' | 'mcp-stdio' | 'mcp-remote' | 'lsp' | 'content' | 'content-shell' | 'invocation-rule' | 'mod' | 'opencode-plugin'

/** A field of a part where `${NAME}` may stand. */
export type PartField = 'command' | 'args' | 'env' | 'cwd' | 'url' | 'headers' | 'headersHelper' | 'workspaceFolder' | 'body' | 'rule'

/** The variables any harness gives its plugins. */
export type PluginVariable =
  | 'CLAUDE_PLUGIN_ROOT' | 'CLAUDE_PLUGIN_DATA' | 'CLAUDE_PROJECT_DIR' | 'CLAUDE_SKILL_DIR' | 'CLAUDE_SESSION_ID'
  | 'PLUGIN_ROOT' | 'PLUGIN_DATA'
  | 'CODEX_HOME' | 'CODEX_MCP_NODE_PATH'

/** Where a part lives and runs: what the variables stand for. */
export interface PartPlaces {
  readonly pluginRoot?: string
  readonly dataDir?: string
  readonly projectDir?: string
  readonly skillDir?: string
  readonly sessionId?: string
  /** The plugin's `userConfig` values as text (saved, else the declared default), by option key; see `user-config.ts`. */
  readonly options?: Readonly<Record<string, string>>
  /**
   * The keys of the plugin's sensitive options. Content (a skill's or agent's text) never shows their value, whatever
   * `options` holds: it gets `sensitiveOptionPlaceholder(key)` instead.
   */
  readonly sensitiveOptions?: readonly string[]
}

/** One variable: its value for a part, and whether it names a directory. */
interface VariableSpec {
  readonly value: (places: PartPlaces) => string | undefined
  readonly directory: boolean
  /** The plugin's data directory, which exists before anything that can reference it runs. */
  readonly data?: true
}

/** Every variable. */
export const PLUGIN_VARIABLES: Readonly<Record<PluginVariable, VariableSpec>> = {
  CLAUDE_PLUGIN_ROOT: { value: places => places.pluginRoot, directory: true },
  CLAUDE_PLUGIN_DATA: { value: places => places.dataDir, directory: true, data: true },
  CLAUDE_PROJECT_DIR: { value: places => places.projectDir, directory: true },
  CLAUDE_SKILL_DIR: { value: places => places.skillDir, directory: true },
  CLAUDE_SESSION_ID: { value: places => places.sessionId, directory: false },
  PLUGIN_ROOT: { value: places => places.pluginRoot, directory: true },
  PLUGIN_DATA: { value: places => places.dataDir, directory: true, data: true },
  CODEX_HOME: { value: () => codexHome(), directory: true },
  // DSH runs on Node.js: the Node.js Codex would bundle is the one running DSH.
  CODEX_MCP_NODE_PATH: { value: () => process.execPath, directory: false },
}

/** What one kind of part receives in one harness. */
export interface PartContract {
  /** Fields where `${NAME}` resolves. */
  readonly fields: readonly PartField[]
  /** Variables `${NAME}` resolves to, whatever the environment holds. */
  readonly resolves: readonly PluginVariable[]
  /** Variables `${NAME}` resolves to when neither the settings nor the environment set them (the harness provides them). */
  readonly provides?: readonly PluginVariable[]
  /** Whether any other `${VAR}` and `${VAR:-default}` reads the environment; otherwise it stays as written. */
  readonly environment?: true
  /** Variables set in the process environment of what the part starts, after its own configured `env`. */
  readonly exports: readonly PluginVariable[]
  /** `CLAUDE_PLUGIN_OPTION_<KEY>` is exported for each user-config option. */
  readonly options?: true
  /**
   * The fields where `${user_config.KEY}` is substituted with the option's value: "substituted in MCP server config,
   * LSP server config, exec-form hook `args`" (manifest-reference.md, "Reference a saved value"); hooks.md: "the
   * value is substituted into `command` and into each `args` element as a plain string", exec form only (a
   * shell-form command that references one fails instead). An option with no value becomes empty text, never the
   * reference as written; a part that needs a required one waits for it (`missingOptions`).
   *
   * With `body` (skill and agent content): "In skill and agent content, only non-sensitive values are substituted,
   * and a sensitive value there becomes a placeholder". The documentation words neither the placeholder nor an unset
   * option, so Harness Forge's own are `sensitiveOptionPlaceholder` and `unsetOptionPlaceholder`; a part never
   * waits for a required option there. Only the text a plugin that declares options is read for (`places.options`).
   */
  readonly userConfig?: readonly PartField[]
  /** Whether Harness Forge runs this kind of part; a declared kind it does not run is listed for the gaps only. */
  readonly runs: boolean
  /** The documentation the row follows. */
  readonly source: string
}

const CLAUDE_REFERENCE = 'https://code.claude.com/docs/en/plugins/manifest-reference.md#where-each-variable-resolves'
const CLAUDE_PATHS: readonly PluginVariable[] = ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR']
const CODEX_HOOK_EXPORTS: readonly PluginVariable[] = ['PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA']
const PORTABLE: readonly PluginVariable[] = ['PLUGIN_ROOT', 'PLUGIN_DATA']
/**
 * What a Claude Code plugin's processes are given beyond Claude Code's own names: Agent Plugins' `PLUGIN_ROOT` and
 * `PLUGIN_DATA`. Harness Forge is not Claude Code, and plugins tell another host by them: Anthropic's
 * security-guidance prints only the standard hook output, without Claude Code's separate `{"async": true}` line, when
 * the host "passes PLUGIN_ROOT and does not identify itself as Claude Code" (its `hooks/_base.py`). Claude Code exports
 * neither, so a plugin written for it does not rely on them. They are exported only: fields resolve Claude Code's names.
 */
const CLAUDE_EXPORTS: readonly PluginVariable[] = [...CLAUDE_PATHS, ...PORTABLE]
/** A kind of part Harness Forge does not run: nothing resolves and nothing is exported. */
const NOT_RUN = { fields: [], resolves: [], exports: [], runs: false } as const

/**
 * The runtime environment of every kind of part, per harness. A kind a
 * harness does not have is absent.
 */
export const PLUGIN_ENVIRONMENT: Readonly<Record<EnvironmentDialect, Readonly<Partial<Record<PartKind, PartContract>>>>> = {
  'claude-code': {
    'hook-command': { fields: ['command', 'args'], resolves: CLAUDE_PATHS, exports: CLAUDE_EXPORTS, options: true, userConfig: ['command', 'args'], runs: true, source: CLAUDE_REFERENCE },
    // Harness Forge has no monitors: they are listed as a part it does not run.
    monitor: { ...NOT_RUN, fields: ['command'], resolves: CLAUDE_PATHS, source: CLAUDE_REFERENCE },
    // `cwd` is not a Claude Code field; a server imported from another harness's settings may have one, read like `command`.
    'mcp-stdio': { fields: ['command', 'args', 'env', 'cwd'], resolves: CLAUDE_PATHS, environment: true, exports: CLAUDE_EXPORTS, userConfig: ['command', 'args', 'env'], runs: true, source: CLAUDE_REFERENCE },
    // `headersHelper` is not run (see the MCP row's gaps); it rejects `${user_config.*}` in Claude Code too.
    'mcp-remote': { fields: ['url', 'headers'], resolves: CLAUDE_PATHS, environment: true, exports: [], userConfig: ['url', 'headers'], runs: true, source: CLAUDE_REFERENCE },
    lsp: { ...NOT_RUN, fields: ['command', 'args', 'env', 'workspaceFolder'], resolves: CLAUDE_PATHS, exports: CLAUDE_PATHS, source: CLAUDE_REFERENCE },
    // The skills page adds `${CLAUDE_SKILL_DIR}` and `${CLAUDE_SESSION_ID}` (https://code.claude.com/docs/en/skills.md).
    // `${user_config.KEY}` is documented for skill and agent content, not for a command's.
    content: { fields: ['body'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR', 'CLAUDE_SESSION_ID'], exports: [], userConfig: ['body'], runs: true, source: CLAUDE_REFERENCE },
    // A shell line is part of the body: its variables resolve inline. Harness Forge hands every value to the shell as
    // an environment reference (see `render.ts`), so the paths are exported too; nothing else the body runs gets them,
    // as the Bash tool does not ("not present in the environment of commands Claude runs through the Bash tool").
    'content-shell': { fields: ['body'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR', 'CLAUDE_SESSION_ID'], exports: CLAUDE_PATHS, runs: true, source: CLAUDE_REFERENCE },
    // `allowed-tools` rules may name a path (https://code.claude.com/docs/en/skills.md, "Pre-approve tools for a skill").
    'invocation-rule': { fields: ['rule'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR'], exports: [], runs: true, source: 'https://code.claude.com/docs/en/skills.md' },
    // A mod reads `$.plugin.root`, not a variable (https://code.claude.com/docs/en/plugins/mods/reference.md).
    mod: { fields: [], resolves: [], exports: [], runs: true, source: 'https://code.claude.com/docs/en/plugins/mods/reference.md' },
  },
  codex: {
    'hook-command': { fields: ['command', 'args'], resolves: CODEX_HOOK_EXPORTS, exports: CODEX_HOOK_EXPORTS, runs: true, source: 'https://developers.openai.com/codex/hooks' },
    // Codex gives a plugin's MCP servers `CODEX_HOME` and `CODEX_MCP_NODE_PATH`, which reach a server through its
    // `env_vars` (read here as `${NAME}`). It documents no plugin root or data variable for them; Harness Forge gives
    // them the names its plugin hooks get, so a `.mcp.json` shared with Claude Code keeps working.
    'mcp-stdio': { fields: ['command', 'args', 'env', 'cwd'], resolves: CODEX_HOOK_EXPORTS, provides: ['CODEX_HOME', 'CODEX_MCP_NODE_PATH'], environment: true, exports: CODEX_HOOK_EXPORTS, runs: true, source: 'https://developers.openai.com/codex/config-reference' },
    'mcp-remote': { fields: ['url', 'headers'], resolves: CODEX_HOOK_EXPORTS, environment: true, exports: [], runs: true, source: 'https://developers.openai.com/codex/config-reference' },
    // Codex's skills and custom prompts expand no plugin variable; a Claude Code style body keeps Claude Code's.
    content: { fields: ['body'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR', 'CLAUDE_SESSION_ID'], exports: [], runs: true, source: CLAUDE_REFERENCE },
    'content-shell': { fields: ['body'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR', 'CLAUDE_SESSION_ID'], exports: CLAUDE_PATHS, runs: true, source: CLAUDE_REFERENCE },
    'invocation-rule': { fields: ['rule'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR'], exports: [], runs: true, source: 'https://code.claude.com/docs/en/skills.md' },
  },
  'agent-plugins': {
    // §9.2: `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` in `args`, `env` values and `cwd`, nothing else; §9.1: both set last.
    'mcp-stdio': { fields: ['args', 'env', 'cwd'], resolves: PORTABLE, exports: PORTABLE, runs: true, source: 'https://agent-plugins.org/specification#92-placeholder-expansion' },
    'mcp-remote': { fields: [], resolves: [], exports: [], runs: true, source: 'https://agent-plugins.org/client-implementers/mcp-runtime' },
    // Agent Skills define no variables; a body written for Claude Code keeps Claude Code's.
    content: { fields: ['body'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR', 'CLAUDE_SESSION_ID'], exports: [], runs: true, source: CLAUDE_REFERENCE },
    'content-shell': { fields: ['body'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR', 'CLAUDE_SESSION_ID'], exports: CLAUDE_PATHS, runs: true, source: CLAUDE_REFERENCE },
    'invocation-rule': { fields: ['rule'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR'], exports: [], runs: true, source: 'https://code.claude.com/docs/en/skills.md' },
    // Hooks are a client extension; one written for Claude Code runs with Claude Code's environment.
    'hook-command': { fields: ['command', 'args'], resolves: CLAUDE_PATHS, exports: CLAUDE_EXPORTS, options: true, userConfig: ['command', 'args'], runs: true, source: CLAUDE_REFERENCE },
  },
  opencode: {
    // A plugin module receives `{ project, directory, worktree, … }`, not variables.
    'opencode-plugin': { fields: [], resolves: [], exports: [], runs: true, source: 'https://opencode.ai/docs/plugins/' },
    // OpenCode's commands, agents and skills use Claude Code's syntax for their bodies where they share it.
    content: { fields: ['body'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR', 'CLAUDE_SESSION_ID'], exports: [], runs: true, source: CLAUDE_REFERENCE },
    'content-shell': { fields: ['body'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR', 'CLAUDE_SESSION_ID'], exports: CLAUDE_PATHS, runs: true, source: CLAUDE_REFERENCE },
    'invocation-rule': { fields: ['rule'], resolves: [...CLAUDE_PATHS, 'CLAUDE_SKILL_DIR'], exports: [], runs: true, source: 'https://code.claude.com/docs/en/skills.md' },
  },
}

/** The environment a plugin of this source runs with: Agent Skills and a person's own assets use Claude Code's. */
export function environmentDialect(source: string | undefined): EnvironmentDialect {
  return source === 'codex' || source === 'agent-plugins' || source === 'opencode' ? source : 'claude-code'
}

/** One part's contract; a kind its harness does not have runs with Claude Code's. */
export function partContract(dialect: EnvironmentDialect, kind: PartKind): PartContract {
  return PLUGIN_ENVIRONMENT[dialect][kind] ?? PLUGIN_ENVIRONMENT['claude-code'][kind] ?? NOT_RUN_CONTRACT
}

const NOT_RUN_CONTRACT: PartContract = { ...NOT_RUN, source: CLAUDE_REFERENCE }

/** What stands in skill and agent content for a sensitive option: its value never does. */
export function sensitiveOptionPlaceholder(key: string): string {
  return `[sensitive option ${key}]`
}

/** What stands in skill and agent content for an option with no value. */
export function unsetOptionPlaceholder(key: string): string {
  return `[option ${key} is not set]`
}

/**
 * What `${user_config.KEY}` stands for in skill and agent content: the value of a non-sensitive option, a
 * placeholder for a sensitive one (decided by key, so a value that reached `options` is still never read) and for
 * one with no value. Undefined where the plugin declares no options: the reference stays as written.
 */
export function contentOptionText(key: string, places: PartPlaces): string | undefined {
  if (places.options === undefined) return undefined
  if (places.sensitiveOptions?.includes(key) === true) return sensitiveOptionPlaceholder(key)
  return (Object.hasOwn(places.options, key) ? places.options[key] : undefined) ?? unsetOptionPlaceholder(key)
}

/** How a path reaches a part: as written, or with forward slashes (Claude Code on Windows, except exec form and PowerShell). */
export type Slashes = 'native' | 'forward'

function styled(value: string | undefined, variable: PluginVariable, slashes: Slashes): string | undefined {
  return value !== undefined && slashes === 'forward' && PLUGIN_VARIABLES[variable].directory ? value.replace(/\\/gu, '/') : value
}

/** A variable's value for a part, or undefined when the part has no such place. */
export function variableValue(variable: PluginVariable, places: PartPlaces, slashes: Slashes = 'native'): string | undefined {
  return styled(PLUGIN_VARIABLES[variable].value(places), variable, slashes)
}

/** What else `${VAR}` reads, for a part whose contract reads the environment. */
export interface EnvironmentSources {
  /** The `env` of the imported harness settings, read first. */
  readonly settings?: Readonly<Record<string, string>>
  /** The environment DSH runs in. */
  readonly env?: NodeJS.ProcessEnv
}

/**
 * Expand the `${NAME}` references of one field's text the way the part's
 * harness does: its own variables (a variable whose place the part lacks
 * stays as written), then, where the contract reads the environment, any
 * `${VAR}` and `${VAR:-default}` from the settings, the environment and what
 * the harness provides; an unset one without a default becomes empty text.
 * Elsewhere every other reference stays as written. Where the contract
 * substitutes `userConfig`, `${user_config.KEY}` becomes the option's value
 * (empty text without one); in skill and agent content (`userConfig` has `body`) it becomes the value of a
 * non-sensitive option and a placeholder otherwise (`contentOptionText`). A replacement is not scanned again.
 */
export function expandField(text: string, contract: PartContract, places: PartPlaces, sources: EnvironmentSources = {}, slashes: Slashes = 'native'): string {
  const env = sources.env ?? process.env
  const expand = (name: string, fallback: string | undefined, whole: string): string => {
    if ((contract.resolves as readonly string[]).includes(name)) return variableValue(name as PluginVariable, places, slashes) ?? whole
    if (contract.environment !== true) return whole
    const provided = (contract.provides as readonly string[] | undefined)?.includes(name) === true ? variableValue(name as PluginVariable, places) : undefined
    const resolved = [sources.settings?.[name], env[name], provided].find(value => value !== undefined && value.length > 0)
    return resolved ?? fallback ?? ''
  }
  // A scan: `/\$\{(NAME)(?::-([^}]*))?\}/g` reads to the end from every unclosed `${NAME:-`, quadratic.
  let out = ''
  let index = 0
  let close = -1
  for (;;) {
    const start = text.indexOf('${', index)
    if (close < start + 2) close = text.indexOf('}', start + 2)
    if (start === -1 || close === -1) return out + text.slice(index)
    const inner = text.slice(start + 2, close)
    const option = contract.userConfig !== undefined ? /^user_config\.([A-Za-z_][A-Za-z0-9_]*)$/u.exec(inner) : null
    if (option !== null) {
      const content = contract.userConfig?.includes('body') === true
      const shown = content ? contentOptionText(option[1] ?? '', places) : (places.options?.[option[1] ?? ''] ?? '')
      // Content of a plugin that declares no options keeps the reference as written.
      out += shown === undefined ? text.slice(index, close + 1) : text.slice(index, start) + shown
      index = close + 1
      continue
    }
    const match = contract.environment === true ? /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/su.exec(inner) : /^([A-Za-z_][A-Za-z0-9_]*)$/u.exec(inner)
    if (match === null) {
      out += text.slice(index, start + 2)
      index = start + 2
      continue
    }
    out += text.slice(index, start) + expand(match[1] ?? '', match[2], text.slice(start, close + 1))
    index = close + 1
  }
}

/** The part's own variables a text references as `${NAME}`. */
export function referencedVariables(text: string, contract: PartContract): PluginVariable[] {
  const found = new Set<PluginVariable>()
  for (const match of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)) {
    if ((contract.resolves as readonly string[]).includes(match[1] ?? '')) found.add(match[1] as PluginVariable)
  }
  return [...found]
}

/**
 * The variables exported to a process the part starts (with
 * `CLAUDE_PLUGIN_OPTION_<KEY>` for each option where the harness exports
 * them), set over its configured `env`. A variable whose place the part
 * lacks is not set.
 */
export function exportedEnvironment(contract: PartContract, places: PartPlaces, options: Readonly<Record<string, string>> = places.options ?? {}, slashes: Slashes = 'native'): Record<string, string> {
  const env: Record<string, string> = {}
  for (const variable of contract.exports) {
    const value = variableValue(variable, places, slashes)
    if (value !== undefined) env[variable] = value
  }
  if (contract.options === true) {
    for (const [key, value] of Object.entries(options)) env[optionVariable(key)] = value
  }
  return env
}

/**
 * The variable an option is exported as: "`CLAUDE_PLUGIN_OPTION_<KEY>`: exported to hook processes for every option,
 * with `<KEY>` uppercased" (manifest-reference.md, "Reference a saved value").
 */
export function optionVariable(key: string): string {
  return `CLAUDE_PLUGIN_OPTION_${key.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}`
}

/** The variable names a contract's shell may read from the exported environment (`${NAME}`), for PowerShell's `${env:NAME}`. */
export function exportedNames(contract: PartContract): readonly PluginVariable[] {
  return contract.exports
}

/**
 * Mode of a plugin's data directory on POSIX: only the person's own account
 * reads it, as it may hold credentials and caches a plugin writes. Windows
 * ignores the mode; the directory inherits the profile's ACL.
 */
const DATA_DIRECTORY_MODE = 0o700

/**
 * A plugin's data directory under Harness Forge's data area, never Claude
 * Code's `~/.claude/plugins/data`: `<dataRoot>/<id>`, where `<id>` is the
 * plugin's id with every character other than a letter, digit, `_` or `-`
 * replaced by `-`, as Claude Code names its own (`${CLAUDE_PLUGIN_DATA}` in
 * https://code.claude.com/docs/en/plugins/manifest-reference.md#environment-variables).
 * A plugin id is `<source>:<name>` and keeps it across updates and harness
 * moves, so the directory is kept too; the `<source>-` prefix keeps it apart
 * from Harness Forge's own folders there (`remote`, `mcp-auth`, …).
 */
export function pluginDataDir(dataRoot: string, pluginId: string): string {
  return join(dataRoot, pluginId.replace(/[^A-Za-z0-9_-]/gu, '-'))
}

/**
 * Create a plugin's data directory if it does not exist yet: Claude Code
 * creates it "on first reference", and Agent Plugins "before launch" (§9.1).
 * Idempotent and cheap; a directory that exists keeps its mode.
 * @returns the directory.
 */
export function ensurePluginData(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: DATA_DIRECTORY_MODE })
  return dir
}

/**
 * Make sure the data directory exists before a part that can reach it runs:
 * when the contract exports a data variable, or one of the texts references
 * one. Nothing happens for a part without a data directory.
 */
export function ensureDataFor(contract: PartContract, places: PartPlaces, texts: readonly string[] = []): void {
  if (places.dataDir === undefined) return
  const reaches = contract.exports.some(variable => PLUGIN_VARIABLES[variable].data === true)
    || texts.some(text => referencedVariables(text, contract).some(variable => PLUGIN_VARIABLES[variable].data === true))
  if (reaches) ensurePluginData(places.dataDir)
}

/**
 * The most files and folders counted for a data directory's size: npm's
 * `node_modules` there can hold tens of thousands, and the Remove dialog
 * waits for the count. Past it the size is a lower bound.
 */
export const DATA_SIZE_MAX_ENTRIES = 50_000

/** The longest the count may take, in milliseconds: a slow or huge folder gives a lower bound rather than a frozen dialog. */
export const DATA_SIZE_MAX_MS = 2_000

/**
 * A data directory's size in bytes (links not followed), whether it exists, and whether the count stopped early,
 * at {@link DATA_SIZE_MAX_ENTRIES} entries or after `budgetMs`. A folder is read entry by entry, so a flat folder
 * of millions of files costs the cap, not its size.
 */
export function pluginDataSize(dir: string, budgetMs = DATA_SIZE_MAX_MS): { readonly exists: boolean; readonly bytes: number; readonly partial: boolean } {
  let bytes = 0
  let entries = 0
  const deadline = Date.now() + budgetMs
  const pending = [dir]
  try {
    if (!lstatSync(dir).isDirectory()) return { exists: false, bytes: 0, partial: false }
  } catch {
    return { exists: false, bytes: 0, partial: false }
  }
  while (pending.length > 0) {
    const current = pending.pop()!
    let folder: Dir
    try {
      folder = opendirSync(current)
    } catch {
      continue
    }
    try {
      for (let entry = folder.readSync(); entry !== null; entry = folder.readSync()) {
        if (++entries > DATA_SIZE_MAX_ENTRIES || Date.now() >= deadline) return { exists: true, bytes, partial: true }
        const path = join(current, entry.name)
        try {
          const stat = lstatSync(path)
          if (stat.isDirectory()) pending.push(path)
          else bytes += stat.size
        } catch {
          // Gone while counting.
        }
      }
    } catch {
      // Unreadable part way: what was counted stands.
    } finally {
      try { folder.closeSync() } catch { /* already closed */ }
    }
  }
  return { exists: true, bytes, partial: false }
}

/**
 * Delete a plugin's data directory, as Claude Code does when a plugin is
 * uninstalled from the last place it is installed unless `--keep-data` is
 * given (https://code.claude.com/docs/en/plugins/cli-reference.md#plugin-uninstall).
 * Harness Forge's copy is its own, so removing the plugin here is that last place. Read-only files in it, such as a
 * git clone the plugin keeps there, go too (see `removeTree`).
 */
export function removePluginData(dir: string): void {
  removeTree(dir, { maxRetries: 3 })
}
