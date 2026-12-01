// The invariants of the real plugin corpus check (scripts/corpus-check.ts), as pure functions over what Forge's
// scanner returns: no disk, no network, no Forge imports, so the unit tests feed them tiny hand-written plugins.
// Each check has a stable id; a finding names the plugin, the dialect it was read as, the file and what is wrong.

/** The checks, in report order. */
export const CHECK_IDS = ['duplicate-server', 'foreign-file', 'unknown-variable', 'scan-runtime-agree', 'lossless-json', 'data-dir-ready', 'zero-components', 'nested-marketplace', 'root-skill', 'dropped-link', 'host-tool-mention', 'scan-error'] as const
export type CheckId = typeof CHECK_IDS[number]

/** Examples a summary shows per check; the JSON report keeps every finding. */
export const EXAMPLES_PER_CHECK = 10

/** `fail` counts against `--strict`; `info` is reported (an environment variable a part reads) but never fails. */
export type Severity = 'fail' | 'info'

export interface Finding {
  readonly check: CheckId
  readonly severity: Severity
  /** The plugin, as the corpus knows it (`<marketplace>!<entry>`, `<repo>`, `fixtures/<dir>`). */
  readonly plugin: string
  /** The dialect the plugin was read as. */
  readonly dialect: string
  readonly file?: string
  /** A short label of the kind of finding inside the check, for grouping. */
  readonly kind: string
  readonly detail: string
  /** The tool names a finding is about, for a check that ranks them across plugins (`host-tool-mention`). */
  readonly tools?: readonly string[]
}

/** The parts of a scanned component the checks read (a structural subset of core's `ForeignComponent`). */
export interface ComponentLike {
  readonly id: string
  readonly kind: string
  readonly name: string
  readonly path?: string
  readonly declaredName?: string
  readonly transport?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly notStarted?: unknown
  readonly surface?: string
  readonly originalKind?: string
  readonly configPath?: string
  readonly bodyPath?: string
  readonly events?: readonly string[]
  readonly handlerTypes?: readonly string[]
}

export interface PluginLike {
  readonly manifest: Readonly<Record<string, unknown>>
  readonly components: readonly ComponentLike[]
}

type Draft = Omit<Finding, 'plugin' | 'dialect'>

// ---------------------------------------------------------------------------------------------------------------
// duplicate-server
// ---------------------------------------------------------------------------------------------------------------

/**
 * Two MCP parts of one plugin under the same declared server name, or two that launch the same thing (command and
 * arguments, or URL, after variable expansion): either way the harness runs one server and Forge would mount two.
 * @param expand - Forge's own variable expansion for this plugin.
 */
export function duplicateServers(plugin: PluginLike, expand: (text: string) => string): Draft[] {
  const servers = plugin.components.filter(component => component.kind === 'mcp')
  const out: Draft[] = []
  const byName = new Map<string, ComponentLike[]>()
  for (const server of servers) {
    const name = server.declaredName ?? server.name
    byName.set(name, [...byName.get(name) ?? [], server])
  }
  for (const [name, group] of byName) {
    if (group.length < 2) continue
    out.push({
      check: 'duplicate-server',
      severity: 'fail',
      kind: 'same-name',
      file: group.map(server => server.path ?? '(inline)').join(', '),
      detail: `server "${name}" is declared ${group.length} times, mounted as ${group.map(server => server.name).join(', ')}`,
    })
  }
  const byLaunch = new Map<string, ComponentLike[]>()
  for (const server of servers) {
    const key = launchKey(server, expand)
    if (key !== undefined) byLaunch.set(key, [...byLaunch.get(key) ?? [], server])
  }
  for (const group of byLaunch.values()) {
    const names = new Set(group.map(server => server.declaredName ?? server.name))
    // One declared name is reported above already.
    if (group.length < 2 || names.size < 2) continue
    out.push({
      check: 'duplicate-server',
      severity: 'fail',
      kind: 'same-launch',
      file: group.map(server => server.path ?? '(inline)').join(', '),
      detail: `servers ${[...names].join(', ')} launch the same ${group[0]?.url !== undefined ? `URL ${expand(group[0].url)}` : 'command and arguments'}`,
    })
  }
  return out
}

/** What a server starts or connects to, after expansion; undefined when it names neither a command nor a URL. */
export function launchKey(server: ComponentLike, expand: (text: string) => string): string | undefined {
  if (server.command !== undefined) return JSON.stringify(['command', expand(server.command), (server.args ?? []).map(expand)])
  if (server.url !== undefined) return JSON.stringify(['url', expand(server.url)])
  return undefined
}

// ---------------------------------------------------------------------------------------------------------------
// foreign-file
// ---------------------------------------------------------------------------------------------------------------

/** The dialects whose documented file set is encoded; the others are not judged yet. */
export const FOREIGN_FILE_DIALECTS: ReadonlySet<string> = new Set(['claude-code'])

/** A manifest path as written (`./a/b/`, `a/b`, `.`) as a root-relative POSIX path without `./` or a trailing `/` (`''` is the root). */
export function normalizePath(path: string): string {
  const posix = path.replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')
  return posix === '.' ? '' : posix
}

/** The string paths a manifest key names (one path, an array, or `undefined`); objects inside an array are skipped. */
export function declaredPaths(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value === undefined ? [] : [value]
  return list.filter((item): item is string => typeof item === 'string').map(normalizePath)
}

/** Whether `path` is the declared path itself or inside it. */
function under(path: string, declared: readonly string[]): boolean {
  return declared.some(base => base === '' || path === base || path.startsWith(`${base}/`))
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a manifest value is, or holds, an inline object (`hooks`, `mcpServers`). */
function hasInline(value: unknown): boolean {
  return isObject(value) || (Array.isArray(value) && value.some(isObject))
}

/**
 * Why Claude Code would not read the file a component comes from, or undefined when it does. Encodes
 * https://code.claude.com/docs/en/plugins/manifest-reference.md ("Fields", "Standard layout"): `.mcp.json` and
 * `mcpServers`; `hooks/hooks.json` and `hooks`; `.lsp.json` and `lspServers`; `commands/`, `agents/`, `skills/`,
 * `output-styles/`, `workflows/`, `themes/`, `monitors/monitors.json`, `bin/`, each or the manifest key that
 * replaces or adds to it.
 */
export function claudeForeignFile(component: ComponentLike, manifest: Readonly<Record<string, unknown>>, context: ForeignFileContext = {}): ForeignReason | undefined {
  const path = component.path === undefined ? undefined : normalizePath(component.path)
  const experimental = isObject(manifest['experimental']) ? manifest['experimental'] : {}
  switch (component.kind) {
    case 'mcp': {
      if (path === '.mcp.json') return undefined
      // A manifest's inline map: labelled `plugin.json` by older scanners, by its own path since component provenance.
      if (isManifestPath(path) && hasInline(manifest['mcpServers'])) return undefined
      if (path !== undefined && declaredPaths(manifest['mcpServers']).includes(path)) return undefined
      return foreign('mcp-file', `${path ?? '(no file)'} is not read by Claude Code: it reads .mcp.json, mcpServers in .claude-plugin/plugin.json and the files mcpServers names`)
    }
    case 'hooks': {
      if (path === undefined || path === '' || isManifestPath(path)) return hasInline(manifest['hooks']) ? undefined : foreign('hooks-inline', 'inline hooks that plugin.json does not declare')
      if (path === 'hooks/hooks.json' || declaredPaths(manifest['hooks']).includes(path)) return undefined
      return foreign('hooks-file', `${path} is not read by Claude Code: it reads hooks/hooks.json and the files hooks names`)
    }
    case 'skill': {
      if (path === undefined) return undefined
      for (const base of declaredPaths(manifest['skills'])) {
        const prefix = base === '' ? '' : `${base}/`
        if (path === `${prefix}SKILL.md` || new RegExp(`^${escape(prefix)}[^/]+/SKILL\\.md$`, 'u').test(path)) return undefined
      }
      if (!/(?:^|\/)SKILL\.md$/u.test(path)) return foreign('skill-flat-md', `${path} is a Markdown file, not a skill: Claude Code reads only <dir>/SKILL.md`)
      if (context.skillsReplaceDefault === true) return foreign('skill-not-listed', `${path} is not one of the skills the marketplace entry lists; an entry at the marketplace root loads only those`)
      if (/^skills\/[^/]+\/SKILL\.md$/u.test(path)) return undefined
      if (path === 'SKILL.md') return manifest['skills'] === undefined ? undefined : foreign('skill-root', 'a root SKILL.md is a single skill only with no skills key')
      return foreign('skill-path', `${path} is not a skill Claude Code reads: it reads <dir>/SKILL.md folders under skills/ or the skills paths`)
    }
    case 'command': {
      if (path === undefined || isManifestPath(path)) return isObject(manifest['commands']) ? undefined : foreign('command-inline', 'an inline command plugin.json does not declare')
      const commands = manifest['commands']
      if (isObject(commands)) {
        const sources = Object.values(commands).flatMap(entry => isObject(entry) && typeof entry['source'] === 'string' ? [normalizePath(entry['source'])] : [])
        return sources.includes(path) ? undefined : foreign('command-file', `${path} is not a source of the commands map`)
      }
      const declared = declaredPaths(commands)
      if (commands !== undefined) return under(path, declared) ? undefined : foreign('command-file', `${path} is outside the commands paths, which replace commands/`)
      return path.startsWith('commands/') && path.endsWith('.md') ? undefined : foreign('command-file', `${path} is not under commands/`)
    }
    case 'agent': {
      if (path === undefined) return undefined
      const declared = declaredPaths(manifest['agents'])
      if (declared.length > 0) return under(path, declared) ? undefined : foreign('agent-file', `${path} is outside the agents paths, which replace agents/`)
      return path.startsWith('agents/') ? undefined : foreign('agent-file', `${path} is not under agents/`)
    }
    case 'ui': {
      if (path === undefined) return undefined
      switch (component.surface) {
        case 'output-style': return defaultOr(path, 'output-styles', manifest['outputStyles'], 'output-style-file')
        case 'workflow': return defaultOr(path, 'workflows', manifest['workflows'], 'workflow-file')
        case 'theme': return defaultOr(path, 'themes', experimental['themes'] ?? manifest['themes'], 'theme-file')
        case 'monitor': {
          const declared = declaredPaths(experimental['monitors'] ?? manifest['monitors'])
          if (declared.length > 0 ? declared.includes(path) : path === 'monitors/monitors.json') return undefined
          return foreign('monitor-file', `${path} is not read by Claude Code: it reads one monitors file, monitors/monitors.json or experimental.monitors`)
        }
        case 'statusline':
          // A status line found in an installer script is Forge's own report, not a file the harness reads.
          return /(?:^|\/)plugin\.json$/u.test(path) ? foreign('statusline-field', 'statusLine is not a plugin.json field Claude Code reads') : undefined
        default: return undefined
      }
    }
    case 'other': {
      if (component.originalKind === 'app-connector') return foreign('app-connector', `${path ?? 'apps'} is a Codex app connector; Claude Code plugins have none`)
      return undefined
    }
    default:
      return undefined
  }
}

/** The Claude Code manifest, as a component's file. */
function isManifestPath(path: string | undefined): boolean {
  return path === 'plugin.json' || path === '.claude-plugin/plugin.json'
}

function defaultOr(path: string, folder: string, declared: unknown, kind: string): ForeignReason | undefined {
  const paths = declaredPaths(declared)
  if (paths.length > 0) return under(path, paths) ? undefined : foreign(kind, `${path} is outside the declared paths, which replace ${folder}/`)
  return path.startsWith(`${folder}/`) ? undefined : foreign(kind, `${path} is not under ${folder}/`)
}

/** Why a harness does not read a component's file: a short kind to group by, and the sentence. */
export interface ForeignReason {
  readonly kind: string
  readonly why: string
}

function foreign(kind: string, why: string): ForeignReason {
  return { kind, why }
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** What the plugin's own files do not say about where it came from. */
export interface ForeignFileContext {
  /**
   * The plugin is a Claude marketplace entry whose source is the marketplace root and which lists `skills`: "only
   * those subdirectories load, and the plugin's default `skills/` directory isn't scanned" (manifest-reference.md,
   * "How entry fields combine with plugin.json").
   */
  readonly skillsReplaceDefault?: boolean
}

/** `foreign-file` findings of a plugin read as `dialect`; none for a dialect whose file set is not encoded. */
export function foreignFiles(plugin: PluginLike, dialect: string, context: ForeignFileContext = {}): Draft[] {
  if (!FOREIGN_FILE_DIALECTS.has(dialect)) return []
  const out: Draft[] = []
  for (const component of plugin.components) {
    const reason = claudeForeignFile(component, plugin.manifest, context)
    if (reason === undefined) continue
    out.push({ check: 'foreign-file', severity: 'fail', kind: reason.kind, ...(component.path !== undefined ? { file: component.path } : {}), detail: `${component.id}: ${reason.why}` })
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// unknown-variable
// ---------------------------------------------------------------------------------------------------------------

/** The kinds of part whose `${…}` the check reads, as the runtime table (`plugin-environment.ts`) names them. */
export type VariablePartKind = 'mcp-stdio' | 'mcp-remote' | 'hook-command'

/** What one kind of part resolves in one harness: the shape of the runtime table's `PartContract` the check reads. */
export interface VariableContract {
  readonly fields: readonly string[]
  readonly resolves: readonly string[]
  readonly provides?: readonly string[]
  /** Any other `${VAR}` and `${VAR:-default}` reads the environment; otherwise it stays as written. */
  readonly environment?: boolean
}

/** Harness → part kind → contract: the runtime table (`PLUGIN_ENVIRONMENT`) of the build being checked. */
export type VariableTable = Readonly<Record<string, Readonly<Partial<Record<string, VariableContract>>>>>

/**
 * For a build from before the runtime table: the variables each harness documents. Claude Code: manifest-reference.md,
 * "Environment variables"; Agent Plugins: §9.2; Codex: `CODEX_HOME` and `CODEX_MCP_NODE_PATH` for plugin servers.
 */
export const DOCUMENTED_VARIABLES: VariableTable = (() => {
  const claude: VariableContract = { fields: ['command', 'args', 'env', 'cwd', 'url', 'headers'], resolves: ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR'], environment: true }
  const portable: VariableContract = { fields: ['args', 'env', 'cwd'], resolves: ['PLUGIN_ROOT', 'PLUGIN_DATA'] }
  const codex: VariableContract = { fields: ['command', 'args', 'env', 'cwd', 'url', 'headers'], resolves: [], provides: ['CODEX_HOME', 'CODEX_MCP_NODE_PATH'], environment: true }
  return {
    'claude-code': { 'mcp-stdio': claude, 'mcp-remote': claude, 'hook-command': claude },
    'agent-plugins': { 'mcp-stdio': portable, 'mcp-remote': { fields: [], resolves: [] }, 'hook-command': claude },
    codex: { 'mcp-stdio': codex, 'mcp-remote': codex, 'hook-command': { fields: ['command', 'args'], resolves: ['PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA'] } },
  }
})()

/** The table's harness for a scan source: Agent Skills and community dialects run with Claude Code's (`environmentDialect`). */
export function environmentOf(source: string): string {
  return source === 'codex' || source === 'agent-plugins' || source === 'opencode' ? source : 'claude-code'
}

/** A contract of the table; a kind the harness lacks runs with Claude Code's, as `partContract` reads it. */
function contractOf(table: VariableTable, source: string, kind: string): VariableContract | undefined {
  return table[environmentOf(source)]?.[kind] ?? table['claude-code']?.[kind]
}

/** One `${…}` reference: its name (`user_config.token`, `HOME`) and whether it has a `:-default`. */
export interface VariableRef {
  readonly name: string
  readonly fallback: boolean
}

/** The `${NAME}`, `${NAME:-default}` and `${user_config.KEY}` references in a text. */
export function variableRefs(text: string): VariableRef[] {
  const out: VariableRef[] = []
  for (const match of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_.]*)(:-[^}]*)?\}/gu)) out.push({ name: match[1] ?? '', fallback: match[2] !== undefined })
  return out
}

/** A text a part reads, with where it is. */
export interface PartText {
  readonly file?: string
  readonly part: string
  readonly kind: VariablePartKind
  readonly field: string
  readonly text: string
}

/**
 * Classify every `${…}` a plugin's parts read when read as `source`, against the runtime table:
 * - `other-dialect`: a variable another harness's same kind of part resolves and this one does not (`${PLUGIN_DATA}`
 *   in a Claude Code `.mcp.json`);
 * - `user-config-undeclared`: `${user_config.KEY}` with no such `userConfig` option, top-level or a channel's (Claude Code substitutes it in MCP
 *   configuration, manifest-reference.md "Reference a saved value");
 * - `forge-leaves-literal`: a reference Forge's own expansion leaves as written where the harness substitutes it;
 * - `field-not-expanded` (info): in a field the harness does not expand (Agent Plugins' `command`);
 * - `kept-literal` (info): a harness that reads no environment keeps it as written;
 * - `env` (info): read from the person's environment.
 * @param expand - Forge's expansion of one field of one kind of part, to see what it leaves.
 */
export function unknownVariables(texts: readonly PartText[], source: string, table: VariableTable, manifest: Readonly<Record<string, unknown>>, expand: (text: string, kind: VariablePartKind) => string): Draft[] {
  // A channel's own `userConfig` declares options too: "Saved values substitute into `${user_config.KEY}` references in
  // the server's `env`" (https://code.claude.com/docs/en/plugins/manifest-reference.md#channels).
  const channels = Array.isArray(manifest['channels']) ? manifest['channels'] : []
  const declared = new Set([manifest['userConfig'], ...channels.map(channel => isObject(channel) ? channel['userConfig'] : undefined)].flatMap(options => Object.keys(isObject(options) ? options : {})))
  const counts = new Map<string, { kind: string; severity: Severity; files: Set<string>; count: number; detail: string }>()
  const note = (key: string, kind: string, severity: Severity, file: string | undefined, detail: string): void => {
    const entry = counts.get(key) ?? { kind, severity, files: new Set<string>(), count: 0, detail }
    entry.count++
    if (file !== undefined) entry.files.add(file)
    counts.set(key, entry)
  }
  const own = environmentOf(source)
  for (const text of texts) {
    const contract = contractOf(table, source, text.kind)
    if (contract === undefined) continue
    for (const ref of variableRefs(text.text)) {
      const reference = `\${${ref.name}}`
      if (ref.name.startsWith('user_config.')) {
        if (own !== 'claude-code' && own !== 'agent-plugins') continue
        const key = ref.name.slice('user_config.'.length)
        if (!declared.has(key)) note(`undeclared:${ref.name}`, 'user-config-undeclared', 'fail', text.file, `${reference} names no userConfig option`)
        if (expand(reference, text.kind).includes('${')) note(`literal:${ref.name}`, 'forge-leaves-literal', 'fail', text.file, `${reference} in ${text.kind} ${text.field} is substituted by Claude Code, left as written by Forge`)
        continue
      }
      if (!contract.fields.includes(text.field)) {
        note(`field:${text.field}:${ref.name}`, 'field-not-expanded', 'info', text.file, `${reference} in ${text.kind} ${text.field}, a field ${own} does not expand`)
        continue
      }
      if (contract.resolves.includes(ref.name) || contract.provides?.includes(ref.name) === true) {
        if (expand(reference, text.kind) === reference) note(`literal:${ref.name}`, 'forge-leaves-literal', 'fail', text.file, `${reference} in ${text.kind} ${text.field} is resolved by ${own}, left as written by Forge`)
        continue
      }
      const owners = Object.keys(table).filter(other => other !== own && table[other]?.[text.kind]?.resolves.includes(ref.name) === true)
      if (owners.length > 0) {
        note(`other:${ref.name}`, 'other-dialect', 'fail', text.file, `${reference} is resolved by ${owners.join(', ')} ${text.kind} parts, not ${own}'s`)
      } else if (contract.environment !== true) {
        note(`kept:${ref.name}`, 'kept-literal', 'info', text.file, `${reference} is kept as written: ${own} ${text.kind} reads no environment`)
      } else {
        note(`env:${ref.name}`, 'env', 'info', text.file, `${reference}${ref.fallback ? ' (with a default)' : ''} is read from the environment`)
      }
    }
  }
  return [...counts.values()].map(entry => ({
    check: 'unknown-variable' as const,
    severity: entry.severity,
    kind: entry.kind,
    ...(entry.files.size > 0 ? { file: [...entry.files].join(', ') } : {}),
    detail: `${entry.detail} (${entry.count}×)`,
  }))
}

// ---------------------------------------------------------------------------------------------------------------
// scan-runtime-agree
// ---------------------------------------------------------------------------------------------------------------

/** A runtime hook table, as `parseHookTable` returns it, reduced to handler types and invalid reasons. */
export type RuntimeTable = ReadonlyMap<string, ReadonlyArray<{ readonly handlers: ReadonlyArray<{ readonly type: string; readonly reason?: string }> }>>

/** Where the scan of a hooks part and the runtime's reading of the same source differ. */
export function compareHooks(scan: { readonly events?: readonly string[]; readonly handlerTypes?: readonly string[] }, runtime: RuntimeTable): Draft[] {
  const out: Draft[] = []
  const scanEvents = [...scan.events ?? []].sort()
  const runtimeEvents = [...runtime.keys()].sort()
  if (JSON.stringify(scanEvents) !== JSON.stringify(runtimeEvents)) {
    out.push({ check: 'scan-runtime-agree', severity: 'fail', kind: 'hook-events', detail: `scan events [${scanEvents.join(', ')}] but runtime events [${runtimeEvents.join(', ')}]` })
  }
  const runtimeTypes = new Set<string>()
  const reasons = new Set<string>()
  for (const groups of runtime.values()) {
    for (const group of groups) {
      for (const handler of group.handlers) {
        if (handler.type === 'invalid') reasons.add(handler.reason ?? 'invalid')
        else runtimeTypes.add(handler.type)
      }
    }
  }
  for (const type of scan.handlerTypes ?? []) {
    if (runtimeTypes.has(type)) continue
    out.push({ check: 'scan-runtime-agree', severity: 'fail', kind: 'hook-handler-type', detail: `scan reports handler type "${type}", the runtime runs none of them${reasons.size > 0 ? ` (${[...reasons].join('; ')})` : ''}` })
  }
  for (const type of runtimeTypes) {
    if (!(scan.handlerTypes ?? []).includes(type)) out.push({ check: 'scan-runtime-agree', severity: 'fail', kind: 'hook-handler-type', detail: `the runtime runs handler type "${type}", which the scan does not report` })
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// lossless-json
// ---------------------------------------------------------------------------------------------------------------

/**
 * The first path in `value` that is not lossless JSON (the rule of `isRemoteJsonValue`: no `undefined`, non-finite
 * number, `-0`, function, class instance, cycle or sparse array), or undefined when it all is.
 */
export function firstNonJsonPath(value: unknown, path = '$', ancestors: Set<object> = new Set()): string | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return undefined
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? undefined : `${path} (${String(value)})`
  if (typeof value !== 'object') return `${path} (${typeof value})`
  if (ancestors.has(value)) return `${path} (cycle)`
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) return `${path}[${index}] (hole)`
        const bad = firstNonJsonPath(value[index], `${path}[${index}]`, ancestors)
        if (bad !== undefined) return bad
      }
      return undefined
    }
    const prototype: unknown = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return `${path} (${(value as object).constructor?.name ?? 'object'})`
    for (const [key, item] of Object.entries(value)) {
      const bad = firstNonJsonPath(item, `${path}.${key}`, ancestors)
      if (bad !== undefined) return bad
    }
    return undefined
  } finally {
    ancestors.delete(value)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// data-dir-ready
// ---------------------------------------------------------------------------------------------------------------

/**
 * Whether a server's launch fields reference a data variable the harness resolves for it: the variables the runtime
 * table marks `data` (`CLAUDE_PLUGIN_DATA`, `PLUGIN_DATA`) that the contract `resolves`.
 */
export function referencesDataDir(server: ComponentLike, dataVariables: readonly string[], contract?: VariableContract): boolean {
  const names = contract === undefined ? dataVariables : dataVariables.filter(name => contract.resolves.includes(name))
  const texts = [server.command ?? '', ...(server.args ?? []), ...Object.values(server.env ?? {}), server.cwd ?? '']
  return texts.some(text => variableRefs(text).some(ref => names.includes(ref.name)))
}

// ---------------------------------------------------------------------------------------------------------------
// zero-components, root-skill
// ---------------------------------------------------------------------------------------------------------------

/** SHA-256 of empty input: a `contentDigest` that hashed no file. */
export const EMPTY_DIGEST = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

/** The reason an empty plugin is empty when nothing more specific explains it. */
export const NO_PART_FILES = 'only files that are no plugin part (README, docs, code)'

/**
 * What a plugin root holds for its harness, read from disk by the runner: `loadable`, the files or manifest keys the
 * harness would load as parts (Claude Code's standard layout and component keys,
 * https://code.claude.com/docs/en/plugins/manifest-reference.md#standard-layout); `notes`, why what is there is not
 * one (loose Markdown in skills/, a missing path, the plugin in a subfolder).
 */
export interface RootFacts {
  readonly loadable: readonly string[]
  readonly notes: readonly string[]
}

/**
 * A plugin read as nothing: no part at all (fails), or parts but a content digest of empty input, so the fingerprint
 * that tells an update from the installed copy covers no file (info: inline-only parts are legitimate).
 */
export function zeroComponents(plugin: PluginLike & { readonly fingerprint?: { readonly contentDigest?: string } }, marketplace = false, root?: RootFacts): Draft[] {
  // A source that is a marketplace has no parts in Claude Code either: "Claude Code doesn't read marketplace.json, so a
  // plugin under plugins/ doesn't load" (https://code.claude.com/docs/en/plugins/troubleshooting.md). Forge offers to
  // open it as a marketplace.
  if (plugin.components.length === 0 && marketplace) return [{ check: 'nested-marketplace', severity: 'info', kind: 'marketplace-source', detail: 'the source is a marketplace, not a plugin' }]
  // A plugin with nothing its harness loads is empty there too: Forge's "No plugin parts found" is the right answer.
  if (plugin.components.length === 0 && root !== undefined && root.loadable.length === 0) {
    return [{ check: 'zero-components', severity: 'info', kind: 'empty-plugin', detail: `nothing the harness loads: ${root.notes.length > 0 ? root.notes.join('; ') : NO_PART_FILES}` }]
  }
  if (plugin.components.length === 0) return [{ check: 'zero-components', severity: 'fail', kind: 'no-components', detail: `the scan found no part${root !== undefined ? `, though the harness would load ${root.loadable.slice(0, EXAMPLES_PER_CHECK).join(', ')}` : ''}` }]
  if (plugin.fingerprint?.contentDigest === EMPTY_DIGEST) {
    return [{ check: 'zero-components', severity: 'info', kind: 'empty-content-digest', detail: `${plugin.components.length} part(s) but the content digest hashed no file (${plugin.components.map(component => component.kind).join(', ')})` }]
  }
  return []
}

/**
 * A `SKILL.md` at the plugin root that no skill part reads: with no skill at all it fails; beside other skills it is
 * info. `notLoaded`: why the harness itself does not load it (see {@link rootSkillNotLoaded}), which makes it info.
 */
export function rootSkill(rootHasSkill: boolean, components: readonly ComponentLike[], notLoaded?: string): Draft[] {
  if (!rootHasSkill) return []
  const skills = components.filter(component => component.kind === 'skill')
  if (skills.some(skill => normalizePath(skill.path ?? '') === 'SKILL.md')) return []
  if (notLoaded !== undefined) return [{ check: 'root-skill', severity: 'info', kind: 'not-loaded', file: 'SKILL.md', detail: `SKILL.md at the root is not loaded: ${notLoaded}` }]
  return skills.length === 0
    ? [{ check: 'root-skill', severity: 'fail', kind: 'no-skill', file: 'SKILL.md', detail: 'SKILL.md at the root, and the scan has no skill' }]
    : [{ check: 'root-skill', severity: 'info', kind: 'root-ignored', file: 'SKILL.md', detail: `SKILL.md at the root is not read; the scan has ${skills.length} other skill(s)` }]
}

/** Claude Code's rule: "A plugin with `SKILL.md` at its root, no `skills/`, and no `skills` key loads as a single skill". */
export const CLAUDE_ROOT_SKILL_DOC = 'https://code.claude.com/docs/en/plugins/manifest-reference.md#standard-layout'
/** Codex reads skills from the manifest's `skills` paths, else `skills/` (`plugin_skill_roots`, `default_skill_roots`). */
export const CODEX_SKILL_ROOTS_DOC = 'https://github.com/openai/codex/blob/main/codex-rs/core-plugins/src/loader.rs'

/**
 * Why the harness a plugin is read as does not load its root `SKILL.md`, or undefined when it does: Claude Code loads
 * it only with no `skills/` folder and no `skills` key ({@link CLAUDE_ROOT_SKILL_DOC}); Agent Skills always (the root
 * is the skill); Codex, Agent Plugins and OpenCode read skills only from skill folders ({@link CODEX_SKILL_ROOTS_DOC}).
 */
export function rootSkillNotLoaded(dialect: string, facts: { readonly skillsFolder: boolean; readonly skillsKey: boolean }): string | undefined {
  if (dialect === 'agent-skills') return undefined
  if (dialect !== 'claude-code') return `${dialect} reads skills only from skill folders, not a root SKILL.md (${dialect === 'codex' ? CODEX_SKILL_ROOTS_DOC : 'its layout contract'})`
  if (facts.skillsKey) return `the manifest or marketplace entry declares skills, and Claude Code then loads no root SKILL.md (${CLAUDE_ROOT_SKILL_DOC})`
  if (facts.skillsFolder) return `there is a skills/ folder, and Claude Code then loads no root SKILL.md (${CLAUDE_ROOT_SKILL_DOC})`
  return undefined
}

/**
 * Links Forge's copy of a fetched plugin leaves out (`copyTree`): one that stays inside the plugin fails, as Claude
 * Code rejects only "a symlink that leads outside the plugin" (https://code.claude.com/docs/en/plugins/loading.md);
 * one that leaves it is information.
 */
export function droppedLinks(links: ReadonlyArray<{ readonly path: string; readonly inside: boolean }>): Draft[] {
  return links.map(link => link.inside
    ? { check: 'dropped-link' as const, severity: 'fail' as const, kind: 'inside-link', file: link.path, detail: `${link.path} links to a file inside the plugin, and Forge's copy leaves it out` }
    : { check: 'dropped-link' as const, severity: 'info' as const, kind: 'outside-link', file: link.path, detail: `${link.path} links outside the plugin; left out, as Claude Code also rejects it` })
}

// ---------------------------------------------------------------------------------------------------------------
// host-tool-mention
// ---------------------------------------------------------------------------------------------------------------

/**
 * A backticked name the text asks the model to call. Group 1: right after a calling verb (`call`, `invoke`, 调用).
 * Group 2: right after a weaker verb (`use`, `run`, 使用), which also introduces options and parameters, so it
 * counts only for names that cannot be one (see {@link hostToolMentions}). Group 3: right before "tool".
 */
const CALLED = /(?:\b(?:call|calls|calling|invoke|invokes|invoking)\s+(?:the\s+)?|调用\s*)`([^`\s]+)`|(?:\b(?:use|uses|using|run|runs)\s+(?:the\s+)?|使用\s*)`([^`\s]+)`|`([^`\s]+)`\s*(?:\(\))?\s*(?:\bMCP\s+)?(?:\btools?\b|工具)/giu
/** What follows a backticked name when the text goes on to call it a tool. */
const TOOL_NOUN = /^\s*(?:\(\))?\s*(?:\bMCP\s+)?(?:\btools?\b|工具)/iu
/** A backticked name shaped like a tool: snake_case, `mcp__server__tool`, or a CamelCase name a harness uses. */
const TOOL_SHAPE = /^(?:mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+|[A-Z][a-z]+(?:[A-Z][a-z]+)+)$/u

/** What a plugin's skills may name without it being someone else's tool. */
export interface ToolVocabulary {
  /** DSH's own tools. */
  readonly dsh: ReadonlySet<string>
  /** Tools of other harnesses (Claude Code, Codex) that DSH does not have under that name. */
  readonly otherHarness: ReadonlySet<string>
  /** The plugin's MCP servers, as declared. */
  readonly servers: ReadonlySet<string>
  /** Tool names the plugin's servers are known to have (from the sandbox), when known. */
  readonly serverTools?: ReadonlySet<string>
  /** The plugin's own skill, command and agent names. */
  readonly own: ReadonlySet<string>
  /** Whether DSH maps a foreign tool name to one of its own (packages/plugin/src/hooks/vocabulary.ts `dshToolsFor`). */
  readonly mapped?: (name: string) => boolean
}

/** Markdown without fenced code blocks: code is shown, not an instruction to call a tool. */
function prose(body: string): string {
  return body.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gmu, '')
}

/** How many tool names the one "unverified" finding of a plugin with MCP servers spells out in its detail. */
const UNVERIFIED_NAMES_SHOWN = 5

/**
 * Backticked tool-shaped names a skill body tells the model to call, which are neither DSH tools nor the plugin's own
 * (informational: the shape is a heuristic; the counts are for judging precision). Kinds:
 * - `other-harness-tool`: a Claude Code or Codex tool from the curated list (`otherHarnessTools` in `sources.json`),
 *   one finding per name, whichever way the text words the call.
 * - `unknown-tool`: any other name, when the plugin declares no MCP server, one finding per name. A bare snake_case
 *   name counts only after a calling verb (`call`, `invoke`) or before "tool"; after `use` or `run` it is as likely an
 *   option or a parameter.
 * - `unknown-with-mcp`: the same names when the plugin does declare servers, so each may be one of their tools, as
 *   `ownServerTools` in `hook-dependency.ts` also assumes while a server's tools are not known. One finding per
 *   plugin, naming how many names are unverified; the names are in `tools`.
 */
export function hostToolMentions(skills: ReadonlyArray<{ readonly path?: string; readonly body: string }>, vocabulary: ToolVocabulary): Draft[] {
  const found = new Map<string, { kind: string; files: Set<string>; count: number }>()
  for (const skill of skills) {
    for (const line of prose(skill.body).split('\n')) {
      for (const match of line.matchAll(CALLED)) {
        const name = (match[1] ?? match[2] ?? match[3] ?? '').replace(/\(\)$/u, '')
        if (!TOOL_SHAPE.test(name) || vocabulary.dsh.has(name) || vocabulary.mapped?.(name) === true || vocabulary.own.has(name) || vocabulary.serverTools?.has(name) === true) continue
        const server = /^mcp__([A-Za-z0-9_-]+?)__/u.exec(name)?.[1]
        if (server !== undefined && [...vocabulary.servers].some(own => server === own || server.endsWith(`_${own}`))) continue
        const camel = /^[A-Z]/u.test(name)
        if (camel && !vocabulary.otherHarness.has(name)) continue
        const listed = vocabulary.otherHarness.has(name)
        const weak = match[2] !== undefined && !TOOL_NOUN.test(line.slice((match.index ?? 0) + match[0].length))
        if (weak && !listed && server === undefined) continue
        const kind = listed ? 'other-harness-tool' : vocabulary.servers.size > 0 ? 'unknown-with-mcp' : 'unknown-tool'
        const entry = found.get(name) ?? { kind, files: new Set<string>(), count: 0 }
        entry.count++
        if (skill.path !== undefined) entry.files.add(skill.path)
        found.set(name, entry)
      }
    }
  }
  const drafts: Draft[] = []
  const unverified: Array<{ name: string; files: Set<string>; count: number }> = []
  for (const [name, entry] of found) {
    if (entry.kind === 'unknown-with-mcp') {
      unverified.push({ name, ...entry })
      continue
    }
    drafts.push({
      check: 'host-tool-mention' as const,
      severity: 'info' as const,
      kind: entry.kind,
      file: [...entry.files].join(', '),
      detail: `\`${name}\` (${entry.count}×) is named as a tool to call, and is neither a DSH tool nor the plugin's own`,
      tools: [name],
    })
  }
  if (unverified.length > 0) {
    const shown = unverified.slice(0, UNVERIFIED_NAMES_SHOWN).map(item => `\`${item.name}\``).join(', ')
    drafts.push({
      check: 'host-tool-mention' as const,
      severity: 'info' as const,
      kind: 'unknown-with-mcp',
      file: [...new Set(unverified.flatMap(item => [...item.files]))].join(', '),
      detail: `${unverified.length} unverified tool name${unverified.length === 1 ? '' : 's'} (${unverified.reduce((sum, item) => sum + item.count, 0)}×), which the plugin's own MCP server${vocabulary.servers.size === 1 ? '' : 's'} may provide: ${shown}${unverified.length > UNVERIFIED_NAMES_SHOWN ? ', …' : ''}`,
      tools: unverified.map(item => item.name),
    })
  }
  return drafts
}

// ---------------------------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------------------------

export interface CheckSummary {
  readonly id: CheckId
  /** Distinct plugins with at least one failing finding. */
  readonly pluginsFailing: number
  readonly failing: number
  readonly info: number
  /** Failing findings per kind (informational ones when none fails), most plugins first. */
  readonly kinds: ReadonlyArray<{ readonly kind: string; readonly plugins: number; readonly findings: number }>
  /** For a check whose findings name tools: the {@link TOOLS_PER_KIND} most widespread per kind, by plugins naming them. */
  readonly tools?: ReadonlyArray<{ readonly kind: string; readonly tool: string; readonly plugins: number }>
  readonly examples: readonly Finding[]
}

/** Tool names a summary lists per kind; the JSON report's findings keep every one. */
export const TOOLS_PER_KIND = 10
/** Findings of a kind that stay listed per plugin in the summary, all of them, however many other findings there are. */
export const VISIBLE_KINDS: Readonly<Partial<Record<CheckId, readonly string[]>>> = { 'host-tool-mention': ['other-harness-tool'] }

/** The tools findings name, ranked by distinct plugins within each kind (undefined when no finding names one). */
function toolRanking(findings: readonly Finding[]): CheckSummary['tools'] {
  const byKind = new Map<string, Map<string, Set<string>>>()
  for (const finding of findings) {
    for (const tool of finding.tools ?? []) {
      const tools = byKind.get(finding.kind) ?? new Map<string, Set<string>>()
      tools.set(tool, (tools.get(tool) ?? new Set<string>()).add(finding.plugin))
      byKind.set(finding.kind, tools)
    }
  }
  if (byKind.size === 0) return undefined
  return [...byKind].sort(([a], [b]) => a.localeCompare(b)).flatMap(([kind, tools]) => [...tools]
    .map(([tool, plugins]) => ({ kind, tool, plugins: plugins.size }))
    .sort((a, b) => b.plugins - a.plugins || a.tool.localeCompare(b.tool))
    .slice(0, TOOLS_PER_KIND))
}

/** Per check: counts, kinds ranked by how many plugins they affect, and the first {@link EXAMPLES_PER_CHECK} examples. */
export function summarize(findings: readonly Finding[], examples = EXAMPLES_PER_CHECK): CheckSummary[] {
  return CHECK_IDS.map(id => {
    const own = findings.filter(finding => finding.check === id)
    const failing = own.filter(finding => finding.severity === 'fail')
    const kinds = new Map<string, { plugins: Set<string>; findings: number }>()
    // An informational check (or one with only information this run) ranks its information instead.
    for (const finding of failing.length > 0 ? failing : own) {
      const entry = kinds.get(finding.kind) ?? { plugins: new Set<string>(), findings: 0 }
      entry.plugins.add(finding.plugin)
      entry.findings++
      kinds.set(finding.kind, entry)
    }
    const ranked = failing.length > 0 ? failing : own
    const tools = toolRanking(ranked)
    const visible = VISIBLE_KINDS[id]
    // With a ranking, the summary lists tools, not findings; only the kinds that are real findings keep their examples.
    const shown = tools !== undefined && visible !== undefined ? ranked.filter(finding => visible.includes(finding.kind)) : ranked.slice(0, examples)
    return {
      id,
      pluginsFailing: new Set(failing.map(finding => finding.plugin)).size,
      failing: failing.length,
      info: own.length - failing.length,
      kinds: [...kinds].map(([kind, entry]) => ({ kind, plugins: entry.plugins.size, findings: entry.findings })).sort((a, b) => b.plugins - a.plugins || b.findings - a.findings || a.kind.localeCompare(b.kind)),
      ...(tools !== undefined ? { tools } : {}),
      examples: shown,
    }
  })
}

/** The environment variables parts read, by name, with how many plugins read each (most first). */
export function environmentVariables(findings: readonly Finding[]): Array<{ readonly name: string; readonly plugins: number }> {
  const names = new Map<string, Set<string>>()
  for (const finding of findings) {
    if (finding.check !== 'unknown-variable' || finding.kind !== 'env') continue
    const name = /\$\{([^}:]+)/u.exec(finding.detail)?.[1]
    if (name !== undefined) names.set(name, (names.get(name) ?? new Set()).add(finding.plugin))
  }
  return [...names].map(([name, plugins]) => ({ name, plugins: plugins.size })).sort((a, b) => b.plugins - a.plugins || a.name.localeCompare(b.name))
}

/** The longest text a summary cell shows; the JSON report keeps all of it. */
export const CELL_LENGTH = 240

/** Markdown for one cell: no pipes or newlines, at most {@link CELL_LENGTH} characters. */
function cell(text: string): string {
  const flat = text.replace(/\r?\n/gu, ' ')
  return (flat.length > CELL_LENGTH ? `${flat.slice(0, CELL_LENGTH - 1)}…` : flat).replace(/\|/gu, '\\|')
}

/** The short Markdown summary of a report. */
export function renderMarkdown(report: { readonly meta: Readonly<Record<string, unknown>>; readonly sources: ReadonlyArray<Readonly<Record<string, unknown>>>; readonly summary: readonly CheckSummary[]; readonly environment: ReadonlyArray<{ name: string; plugins: number }>; readonly sandbox?: ReadonlyArray<Readonly<Record<string, unknown>>>; readonly compare?: { readonly base: string; readonly changed: number; readonly groups: ReadonlyArray<{ readonly group: string; readonly plugins: number; readonly parts: number; readonly examples: readonly string[] }> } }): string {
  const lines: string[] = ['# Harness Forge real plugin corpus check', '']
  for (const [key, value] of Object.entries(report.meta)) lines.push(`- ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
  lines.push('', '## Sources', '', '| Source | Commit | Plugins in it | Entries in other repositories | Skipped |', '| --- | --- | --- | --- | --- |')
  for (const source of report.sources) lines.push(`| ${cell(String(source['label']))} | ${cell(String(source['sha'] ?? source['error'] ?? '').slice(0, 12))} | ${String(source['plugins'] ?? '')} | ${cell(JSON.stringify(source['external'] ?? {}))} | ${cell(JSON.stringify(source['skipped'] ?? {}))} |`)
  lines.push('', '## Checks', '', '| Check | Plugins failing | Failing findings | Info |', '| --- | --- | --- | --- |')
  for (const check of report.summary) lines.push(`| \`${check.id}\` | ${check.pluginsFailing} | ${check.failing} | ${check.info} |`)
  for (const check of report.summary) {
    if (check.failing === 0 && check.info === 0) continue
    lines.push('', `### \`${check.id}\``, '')
    if (check.kinds.length > 0) lines.push(`Kinds: ${check.kinds.map(kind => `${kind.kind} (${kind.plugins} plugins)`).join(', ')}`, '')
    if (check.tools !== undefined) {
      lines.push('Tools named, by kind and by how many plugins name them (the first ' + TOOLS_PER_KIND + ' of each kind; every plugin is in `corpus-report.json`):', '', '| Kind | Tool | Plugins |', '| --- | --- | --- |')
      for (const entry of check.tools) lines.push(`| ${entry.kind} | \`${entry.tool}\` | ${entry.plugins} |`)
      lines.push('', check.examples.length > 0 ? 'Findings of kinds that stay listed per plugin:' : 'No finding of a kind that stays listed per plugin.', '')
      if (check.examples.length === 0) continue
    }
    lines.push('| Plugin | Dialect | File | Detail |', '| --- | --- | --- | --- |')
    for (const example of check.examples) lines.push(`| ${cell(example.plugin)} | ${example.dialect} | ${cell(example.file ?? '')} | ${cell(example.detail)} |`)
  }
  if (report.environment.length > 0) {
    lines.push('', '## Environment variables parts read (info)', '', report.environment.slice(0, 30).map(entry => `\`${entry.name}\` (${entry.plugins})`).join(', '))
  }
  if (report.sandbox !== undefined && report.sandbox.length > 0) {
    lines.push('', '## Allowlist sandbox', '', '| Plugin | Dialect | Server | Data dir ready | Start | Tools |', '| --- | --- | --- | --- | --- | --- |')
    for (const run of report.sandbox) {
      const tools = run['tools'] !== undefined ? String(run['tools']) : run['toolsWithDataDir'] !== undefined ? `${String(run['toolsWithDataDir'])} (data dir made)` : ''
      lines.push(`| ${cell(String(run['plugin']))} | ${String(run['dialect'])} | ${cell(String(run['server']))} | ${cell(String(run['dataDir'] ?? ''))} | ${cell(String(run['start'] ?? ''))} | ${tools} |`)
    }
  }
  if (report.compare !== undefined) {
    lines.push('', `## Compared with ${report.compare.base}`, '', `${report.compare.changed} plugin reads changed their components.`, '', '| Cause | Plugins | Parts | Examples |', '| --- | --- | --- | --- |')
    for (const group of report.compare.groups) lines.push(`| ${cell(group.group)} | ${group.plugins} | ${group.parts} | ${cell(group.examples.slice(0, 3).join('; '))} |`)
  }
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------------------------------------------
// --compare: what a scanner change adds or drops
// ---------------------------------------------------------------------------------------------------------------

/** One component on one side of a comparison: `kind:name`, and the file it came from. */
export interface ComparedPart {
  readonly key: string
  readonly path?: string
  /** For an MCP server, the name its plugin declared it under. */
  readonly declaredName?: string
}

/** How one plugin, read as one dialect, differs between two builds. */
export interface ComponentChange {
  readonly added: readonly ComparedPart[]
  readonly removed: readonly ComparedPart[]
  readonly mcpBefore: number
  readonly mcpAfter: number
}

export function partsOf(components: readonly ComponentLike[]): ComparedPart[] {
  return components.map(component => ({
    key: `${component.kind}:${component.name}`,
    ...(component.path !== undefined ? { path: component.path } : {}),
    ...(component.declaredName !== undefined ? { declaredName: component.declaredName } : {}),
  }))
}

/** The components only one build reads, or undefined when both read the same set and the same number of MCP servers. */
export function componentDiff(before: readonly ComponentLike[], after: readonly ComponentLike[]): ComponentChange | undefined {
  const left = partsOf(before)
  const right = partsOf(after)
  const keys = (parts: readonly ComparedPart[]): Set<string> => new Set(parts.map(part => part.key))
  const added = right.filter(part => !keys(left).has(part.key))
  const removed = left.filter(part => !keys(right).has(part.key))
  const mcpBefore = before.filter(component => component.kind === 'mcp').length
  const mcpAfter = after.filter(component => component.kind === 'mcp').length
  return added.length === 0 && removed.length === 0 && mcpBefore === mcpAfter ? undefined : { added, removed, mcpBefore, mcpAfter }
}

/** A file path reduced to what groups like changes: config files by name, others by top folder and extension. */
export function pathPattern(path: string | undefined): string {
  if (path === undefined || path.length === 0) return '(inline)'
  const posix = normalizePath(path)
  const parts = posix.split('/')
  const file = parts.at(-1) ?? posix
  if (/\.json$/u.test(file) && parts.length <= 2) return posix
  if (file === 'SKILL.md') return parts.length <= 1 ? 'SKILL.md' : `${parts[0]}/…/SKILL.md`
  const extension = /\.[^.]+$/u.exec(file)?.[0] ?? ''
  return parts.length === 1 ? `*${extension}` : `${parts[0]}/…/*${extension}`
}

/**
 * The likely cause a change is grouped under: a dropped `-<hash>` MCP server whose declared name the other build
 * still serves is a merged duplicate; anything else is grouped by kind, dialect and the files it came from.
 */
export function changeGroup(sign: 'added' | 'removed', part: ComparedPart, dialect: string, other: readonly ComparedPart[]): string {
  const [kind] = part.key.split(':')
  if (sign === 'removed' && kind === 'mcp' && /-[0-9a-f]{8}$/u.test(part.key)) {
    const declared = part.declaredName ?? part.key.slice('mcp:'.length).replace(/-[0-9a-f]{8}$/u, '')
    if (other.some(item => item.key === `mcp:${declared}` || item.declaredName === declared)) return `dropped duplicate MCP server (${dialect})`
  }
  return `${sign} ${kind} from ${pathPattern(part.path)} (${dialect})`
}

/** Changes grouped by cause, most plugins first. */
export function groupChanges(changes: ReadonlyArray<{ readonly plugin: string; readonly dialect: string; readonly change: ComponentChange; readonly after: readonly ComparedPart[]; readonly before: readonly ComparedPart[] }>): Array<{ readonly group: string; readonly plugins: number; readonly parts: number; readonly examples: readonly string[] }> {
  const groups = new Map<string, { plugins: Set<string>; parts: number; examples: string[] }>()
  const add = (group: string, plugin: string, example: string): void => {
    const entry = groups.get(group) ?? { plugins: new Set<string>(), parts: 0, examples: [] }
    entry.plugins.add(plugin)
    entry.parts++
    if (entry.examples.length < EXAMPLES_PER_CHECK) entry.examples.push(example)
    groups.set(group, entry)
  }
  for (const { plugin, dialect, change, before, after } of changes) {
    for (const part of change.removed) add(changeGroup('removed', part, dialect, after), plugin, `${plugin}: -${part.key} (${part.path ?? 'inline'})`)
    for (const part of change.added) add(changeGroup('added', part, dialect, before), plugin, `${plugin}: +${part.key} (${part.path ?? 'inline'})`)
  }
  return [...groups].map(([group, entry]) => ({ group, plugins: entry.plugins.size, parts: entry.parts, examples: entry.examples })).sort((a, b) => b.plugins - a.plugins || b.parts - a.parts || a.group.localeCompare(b.group))
}
