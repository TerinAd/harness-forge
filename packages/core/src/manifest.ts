/**
 * Read-only plugin scanner for the portable Agent Plugins format and the
 * Claude Code / Codex dialects, driven by each dialect's layout contract
 * (`dialects/layout-contract.ts`). It never executes a foreign file and never
 * writes to the plugin root.
 * @module @kirkchinese/harness-forge-core
 */
import { readdirSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import {
  booleanValue,
  parseSkillFrontmatter,
  readMarkdownAsset,
  toolList,
  type MarkdownAsset,
} from './frontmatter.js'
import { childId, kebabCase, pluginId, uniqueName } from './naming.js'
import { fingerprintPlugin } from './fingerprint.js'
import { hookTableSummary, readHookEventTable, type HookEventTable } from './hook-table.js'
import { detectLicense } from './license.js'
import { codexSkillPolicy } from './dialects/codex/skill-policy.js'
import { codexMcpServer, notStartedBy } from './dialects/codex/mcp-server.js'
import { ENTRY_RECORD_FILE, combineEntry, entryOfPluginRoot, type EntryManifest } from './marketplace.js'
import { usesAgentMcpSchema, usesAgentPluginSchema, validateAgentMcp, validateAgentPlugin } from './schema.js'
import { HARNESS_MANIFESTS, SKILL_FILE, SKILL_PATH_IS_FILE, layoutFor, type LayoutContract, type LayoutPart, type LayoutRule } from './dialects/layout-contract.js'
import {
  childDirectories,
  isDirectory,
  isFile,
  isInside,
  isPlainObject,
  leadsToShare,
  readJsonObject,
  readText,
  realOrLexical,
  resolveInside,
  stem,
  stringArrayField,
  stringField,
  toPosix,
} from './paths.js'
import type {
  AgentComponent,
  BlockedHandler,
  CodeComponent,
  CommandComponent,
  ComponentKind,
  ForeignComponent,
  ForeignPlugin,
  HookComponent,
  ManifestKind,
  McpComponent,
  PluginWarning,
  SkillComponent,
  SourceId,
  SourceRef,
  UiComponent,
} from './types.js'

const AGENT_PLUGINS_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'

/** A manifest discovered at a plugin root. */
export interface DetectedManifest {
  readonly kind: ManifestKind
  readonly path: string
  readonly data: Record<string, unknown>
  /** A manifest file that is there but is not a JSON object: the plugin cannot be read as its author meant. */
  readonly invalid?: string
}

/** Options for {@link scanPlugin}. */
export interface ScanOptions {
  /** The connector that requested the scan; used for ids and provenance. */
  readonly source: SourceId
  /** Marketplace identity to attach to the source ref. */
  readonly market?: SourceRef['market']
  /** Explicit manifest path; otherwise auto-detected. */
  readonly manifestPath?: string
  /** Plugin name to use instead of the manifest's (user and project asset sets). */
  readonly name?: string
  /** A manifest a dialect builds for a folder that has none on disk, used instead of detection. */
  readonly manifest?: { readonly kind: ManifestKind; readonly data: Record<string, unknown> }
  /**
   * The Claude Code marketplace entry the plugin was installed from, combined with its `plugin.json`
   * ({@link combineEntry}); `null` for none. Unset: the entry the folder itself records ({@link entryOfPluginRoot}).
   */
  readonly entry?: EntryManifest | null
  /**
   * The root is a copy in Harness Forge's own store of remote plugins, where an earlier Forge may have written the
   * entry into `plugin.json`. Only there is a `plugin.json` equal to the entry read as no `plugin.json`.
   */
  readonly forgeCopy?: boolean
}

/** The result of a scan, including non-fatal warnings. */
export interface ScanResult {
  readonly plugin: ForeignPlugin
}

/** Detect the manifest convention at a plugin root. */
export function detectManifest(root: string, explicitPath?: string, source?: SourceId): DetectedManifest | undefined {
  const defaultCandidates: Array<{ path: string; kind: ManifestKind }> = source === 'claude-code'
    ? [
        { path: join(root, '.claude-plugin', 'plugin.json'), kind: 'claude-code' },
        { path: join(root, 'plugin.json'), kind: 'agent-plugins' },
        { path: join(root, 'package.json'), kind: 'package' },
      ]
    : source === 'codex'
      ? [
          { path: join(root, 'plugin.json'), kind: 'agent-plugins' },
          { path: join(root, '.codex-plugin', 'plugin.json'), kind: 'codex' },
          { path: join(root, 'package.json'), kind: 'package' },
        ]
      : source === 'opencode'
        ? [
            { path: join(root, 'opencode.json'), kind: 'opencode' },
            { path: join(root, 'opencode.jsonc'), kind: 'opencode' },
            { path: join(root, 'package.json'), kind: 'package' },
          ]
        : [
            { path: join(root, 'plugin.json'), kind: 'agent-plugins' },
            { path: join(root, '.codex-plugin', 'plugin.json'), kind: 'codex' },
            { path: join(root, '.claude-plugin', 'plugin.json'), kind: 'claude-code' },
            { path: join(root, 'opencode.json'), kind: 'opencode' },
            { path: join(root, 'opencode.jsonc'), kind: 'opencode' },
            { path: join(root, 'package.json'), kind: 'package' },
          ]
  const candidates: Array<{ path: string; kind: ManifestKind }> = explicitPath === undefined
    ? defaultCandidates
    : [{
        path: explicitPath,
        kind: explicitPath.includes('.claude-plugin') ? 'claude-code'
          : explicitPath.includes('.codex-plugin') ? 'codex'
            : explicitPath.endsWith('.jsonc') ? 'opencode' : 'unknown',
      }]
  let invalid: string | undefined
  for (const candidate of candidates) {
    if (!isFile(candidate.path)) continue
    if (candidate.path.endsWith('.jsonc')) {
      // JSONC is not parsed here; the OpenCode connector owns comment handling.
      return { kind: 'opencode', path: candidate.path, data: {} }
    }
    const data = readJsonObject(candidate.path)
    if (data === undefined) {
      // package.json is only a fallback; a broken plugin manifest is the author's mistake to report.
      if (candidate.kind !== 'package') invalid ??= candidate.path
      continue
    }
    const kind = candidate.kind === 'agent-plugins'
      ? classifyPortableManifest(data)
      : candidate.kind === 'unknown' && candidate.path.endsWith('plugin.json')
        ? classifyPortableManifest(data)
        : candidate.kind
    // A valid fallback (package.json, a portable root manifest) does not hide a broken plugin manifest before it.
    return { kind, path: candidate.path, data, ...(invalid !== undefined ? { invalid } : {}) }
  }
  // A Claude plugin may omit plugin.json and rely on the standard layout.
  if (source !== 'codex' && source !== 'opencode' && looksLikeClaudeLayout(root)) {
    return { kind: 'claude-code', path: join(root, '.claude-plugin', 'plugin.json'), data: {}, ...(invalid !== undefined ? { invalid } : {}) }
  }
  return invalid === undefined ? undefined : { kind: 'unknown', path: invalid, data: {}, invalid }
}

function classifyPortableManifest(data: Record<string, unknown>): ManifestKind {
  const schema = stringField(data, '$schema')
  if (schema === AGENT_PLUGINS_SCHEMA) return 'agent-plugins'
  // Codex accepts the portable schema; a root plugin.json without a recognized
  // schema is reported as unknown rather than silently treated as portable.
  if (schema !== undefined && schema.includes('agent-plugins.org')) return 'agent-plugins'
  return 'unknown'
}

function looksLikeClaudeLayout(root: string): boolean {
  return hasLayoutDirectory(root, ['skills', 'commands', 'agents', 'hooks', 'output-styles', 'workflows']) || isFile(join(root, '.mcp.json'))
}

/**
 * Whether `root` holds one of the named plugin-layout directories. A directory
 * that is itself a skill (it has a `SKILL.md`) is a skill folder that happens
 * to be called `agents` or `hooks`, not a layout directory.
 */
export function hasLayoutDirectory(root: string, names: readonly string[]): boolean {
  return names.some(name => isDirectory(join(root, name)) && !isFile(join(root, name, 'SKILL.md')))
}

/**
 * Scan one plugin directory. The scan is read-only and tolerant: a malformed
 * component produces a warning, not a thrown error. Every part is read through
 * the dialect's layout contract (`dialects/layout-contract.ts`): only the files
 * and manifest keys that dialect's harness reads, combined as it combines them.
 * @param root - absolute plugin root.
 * @param options - connector identity and optional marketplace facts.
 * @returns a fully populated {@link ForeignPlugin}.
 */
export function scanPlugin(root: string, options: ScanOptions): ScanResult {
  const warnings: PluginWarning[] = []
  const detected: DetectedManifest | undefined = options.manifest !== undefined
    ? { kind: options.manifest.kind, path: root, data: options.manifest.data }
    : detectManifest(root, options.manifestPath, options.source)
  let manifest = detected?.data ?? {}
  let manifestKind = detected?.kind ?? 'unknown'
  // Codex can combine a portable root plugin.json with a .codex-plugin
  // overlay. Only the Codex dialect merges it; a Claude scan must not be
  // shadowed by a co-located Codex overlay.
  const overlay = options.source === 'codex' || manifestKind === 'codex'
    ? readJsonObject(join(root, '.codex-plugin', 'plugin.json'))
    : undefined
  const portableRoot = detected?.kind === 'agent-plugins'
  if (overlay !== undefined) {
    // A key neither declares stays absent: the manifest a scan returns holds no undefined fields.
    const merged: Record<string, unknown> = { ...manifest, ...overlay }
    for (const key of ['skills', 'mcpServers', 'hooks']) {
      const value = overlay[key] ?? manifest[key]
      if (value === undefined) delete merged[key]
      else merged[key] = value
    }
    manifest = merged
    manifestKind = 'codex'
  }
  const contract = layoutFor(manifestKind, options.source, portableRoot && options.source === 'codex')
  // A Claude Code plugin installed from a marketplace is read with its entry, which is also manifest.
  const entry = contract.id === 'claude-code' && options.manifest === undefined
    ? options.entry === undefined ? entryOfPluginRoot(root, options.name, { forgeCopy: options.forgeCopy === true }) : options.entry ?? undefined
    : undefined
  const combined = entry !== undefined
    ? combineEntry(detected !== undefined && detected.kind === 'claude-code' && isFile(detected.path) ? manifest : undefined, entry, { forgeCopy: options.forgeCopy === true })
    : undefined
  if (combined !== undefined && combined.conflict === undefined) manifest = combined.manifest
  // Codex reading a portable package takes its OpenAI settings (hooks, apps) from `extensions.com.openai`, or from
  // the overlay when that object is absent; skills and MCP servers stay in their fixed places.
  const openAi = isPlainObject(detected?.data['extensions']) ? (detected.data['extensions'] as Record<string, unknown>)['com.openai'] : undefined
  const layoutManifest = contract.id === 'codex-portable' ? (isPlainObject(openAi) ? openAi : overlay ?? {}) : manifest
  const manifestFile = contract.id === 'codex-portable'
    ? (isPlainObject(openAi) ? 'plugin.json#extensions.com.openai' : '.codex-plugin/plugin.json')
    : detected === undefined || options.manifest !== undefined ? '' : toPosix(relative(root, detected.path))
  const rawName = options.name ?? stringField(manifest, 'name') ?? basename(root)
  const name = kebabCase(rawName)
  const id = pluginId(options.source, name)
  const components: ForeignComponent[] = []

  const push = (component: ForeignComponent): void => {
    components.push(component)
  }
  const warn = (code: string, message: string, extra: Partial<PluginWarning> = {}): void => {
    warnings.push({ code, message, ...extra })
  }
  for (const problem of combined?.problems ?? []) warn(problem.code, problem.message)
  if (detected?.invalid !== undefined) warn('manifest-invalid', `${toPosix(relative(root, detected.invalid))} is not valid JSON`, { path: toPosix(relative(root, detected.invalid)) })
  // A manifest that names a schema nobody here knows is not a plugin this scanner can read as meant; judged as found,
  // before a Codex overlay is merged over it (which would make the result look like a Codex manifest).
  const schema = stringField(detected?.data ?? {}, '$schema')
  if (detected?.kind === 'unknown' && schema !== undefined) warn('manifest-schema-unknown', `${toPosix(relative(root, detected?.path ?? root))} declares an unknown schema: ${schema}`, { path: toPosix(relative(root, detected?.path ?? root)) })

  if (usesAgentPluginSchema(manifest)) {
    for (const error of validateAgentPlugin(manifest)) warn('schema-invalid', `plugin.json: ${error}`, { path: 'plugin.json' })
  }
  noteOtherHarnesses(root, contract, detected !== undefined && options.manifest === undefined && isFile(detected.path), warn)

  const reader: LayoutReader = {
    root,
    plugin: id,
    contract,
    manifest: layoutManifest,
    manifestFile: combined !== undefined && manifestFile.length === 0 ? ENTRY_RECORD_FILE.replace(/\\/gu, '/') : manifestFile,
    warn,
    skillsReplaceDefault: combined?.skillsReplaceDefault === true,
    replacedHookEvents: combined?.replacedHookEvents ?? [],
  }
  // A strict: false entry that also declares components: Claude Code does not load the plugin, so nothing is read.
  if (combined?.conflict === undefined) {
    addSkills(reader, push, new Set<string>())
    addCommands(reader, push, new Set<string>())
    addAgents(reader, push, new Set<string>())
    addHooks(reader, push)
    addMcp(reader, contract.id === 'codex' || contract.id === 'codex-portable', push)
    addUi(reader, manifest, manifestKind, push)
    addCode(root, id, manifest, components, push, warn)
  }
  // A hooks file that only lists a mod's modules has no hooks of its own: the modules are the code components.
  for (let index = components.length - 1; index >= 0; index--) {
    const component = components[index]
    if (component?.kind === 'hooks' && component.events.length === 0 && component.modules.length > 0) components.splice(index, 1)
  }
  addUnmapped(reader, manifest, push)

  const ref: SourceRef = {
    kind: options.source,
    root,
    manifestPath: detected?.path ?? join(root, 'plugin.json'),
    manifestKind,
    ...(options.market !== undefined ? { market: options.market } : {}),
  }
  const version = stringField(manifest, 'version')
  const description = stringField(manifest, 'description')
  const license = stringField(manifest, 'license') ?? detectLicense(root)
  const homepage = stringField(manifest, 'homepage')
  const repository = stringField(manifest, 'repository')
  const plugin: ForeignPlugin = {
    id,
    source: options.source,
    name,
    ...(version !== undefined ? { version } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(license !== undefined ? { license } : {}),
    ...(homepage !== undefined ? { homepage } : {}),
    ...(repository !== undefined ? { repository } : {}),
    root,
    ref,
    components,
    warnings,
    manifest,
  }
  return { plugin: { ...plugin, fingerprint: fingerprintPlugin(plugin) } }
}

// ---------------------------------------------------------------------------
// Reading through the layout contract
// ---------------------------------------------------------------------------

type Warn = (code: string, message: string, extra?: Partial<PluginWarning>) => void

/** What every part reader needs: the plugin, its contract, and the manifest object its keys are read from. */
interface LayoutReader {
  readonly root: string
  readonly plugin: string
  readonly contract: LayoutContract
  readonly manifest: Record<string, unknown>
  /** The manifest file the keys are in, relative to the root (for provenance); empty when built, not read. */
  readonly manifestFile: string
  readonly warn: Warn
  /** A marketplace entry at the marketplace root lists the skills: the default `skills/` is not scanned. */
  readonly skillsReplaceDefault?: boolean
  /** Hook events a marketplace entry's matchers replace in what the manifest declares. */
  readonly replacedHookEvents?: readonly string[]
}

/** The manifest value that declares a part: the first of its keys present, or none for a fixed location. */
function declaredPart(reader: LayoutReader, rule: LayoutRule): { readonly key: string; readonly value: unknown } | undefined {
  if (rule.combine === 'fixed') return undefined
  for (const key of rule.keys) {
    let value: unknown = reader.manifest
    for (const segment of key.split('.')) value = isPlainObject(value) ? value[segment] : undefined
    if (value !== undefined) return { key, value }
  }
  return undefined
}

/** The paths a declared value names (one string, or the strings of an array), resolved inside the root. */
function declaredPaths(reader: LayoutReader, key: string, value: unknown): string[] {
  const entries = typeof value === 'string' ? [value] : Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
  // "agents, skills, outputStyles, workflows, and experimental.themes take one path or an array of paths": anything else
  // is a type mismatch, which Claude Code does not load.
  if (Array.isArray(value) && entries.length < value.length) reader.warn('path-not-string', `"${key}" holds ${value.length - entries.length} entr${value.length - entries.length === 1 ? 'y' : 'ies'} that ${value.length - entries.length === 1 ? 'is' : 'are'} not a path; they are not read`)
  const out: string[] = []
  for (const entry of entries) {
    const resolved = resolveInside(reader.root, entry)
    if (resolved === undefined) reader.warn('path-escape', `${key} path escapes the plugin root: ${entry}`)
    else out.push(resolved)
  }
  return out
}

/** Where to read a replace/add/fixed part from: its defaults, the declared paths, or both, as the rule combines them. */
function partLocations(reader: LayoutReader, rule: LayoutRule): { readonly locations: string[]; readonly declared?: { readonly key: string; readonly value: unknown } } {
  const declared = declaredPart(reader, rule)
  const defaults = rule.defaults.map(location => join(reader.root, location))
  if (declared === undefined) return { locations: defaults }
  const paths = declaredPaths(reader, declared.key, declared.value)
  if (rule.combine === 'replace') noteIgnoredDefault(reader, rule, declared.key, paths)
  return { locations: rule.combine === 'replace' ? paths : [...defaults, ...paths], declared }
}

/**
 * A default location a manifest key replaces, while it is there, is not read. Claude Code says so in the same words
 * ("Default <folder>/ folder is ignored because the manifest sets "<key>""), unless a declared path is inside it.
 */
function noteIgnoredDefault(reader: LayoutReader, rule: LayoutRule, key: string, paths: readonly string[]): void {
  for (const location of rule.defaults) {
    const absolute = join(reader.root, location)
    const folder = isDirectory(absolute)
    if (!folder && !isFile(absolute)) continue
    if (paths.some(path => isInside(absolute, path))) continue
    reader.warn('default-ignored', `Default ${location}${folder ? '/ folder' : ''} is ignored because the manifest sets "${key}"`, { path: location })
  }
}

/** An info note naming the other harnesses' manifests a plugin ships, which this read leaves alone. */
function noteOtherHarnesses(root: string, contract: LayoutContract, ownManifest: boolean, warn: Warn): void {
  const others = HARNESS_MANIFESTS.filter(({ path }) => {
    if (contract.manifests.includes(path)) return false
    const file = join(root, path)
    if (!isFile(file)) return false
    // A root plugin.json is an Agent Plugins manifest only with that schema; package metadata of other tools often uses the name.
    return path !== 'plugin.json' || usesAgentPluginSchema(readJsonObject(file) ?? {})
  }).map(({ label }) => label)
  if (others.length === 0) return
  const unique = [...new Set(others)]
  const using = ownManifest ? `using the ${contract.label} one` : `reading it as a ${contract.label} plugin`
  warn('other-harness-manifests', `also has manifests for ${unique.join(', ')}; ${using}`, { severity: 'info' })
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

function addSkills(reader: LayoutReader, push: (component: SkillComponent) => void, used: Set<string>): void {
  const rule = reader.contract.parts.skills
  if (rule === undefined) return
  const { root, plugin, warn } = reader
  const { locations: read, declared } = partLocations(reader, rule)
  const defaults = new Set(rule.defaults.map(location => join(root, location)))
  // An entry at the marketplace root that lists skills: "only those subdirectories load, and the plugin's default
  // skills/ directory isn't scanned".
  const locations = reader.skillsReplaceDefault === true && declared !== undefined ? read.filter(location => !defaults.has(location)) : read
  const claude = reader.contract.id === 'claude-code'
  // Each skill is one SKILL.md, read once however many locations reach it.
  const bodies: Array<{ readonly body: string; readonly fallback: string }> = []
  for (const location of locations) {
    const listed = declared !== undefined && !defaults.has(location)
    if (isFile(location) && /SKILL\.md$/iu.test(location)) {
      // Claude Code: "A `skills` entry in the manifest that points at a `SKILL.md` file rather than its directory".
      if (claude) warn('skill-path-file', `${SKILL_PATH_IS_FILE}: ${toPosix(relative(root, location))}`, { path: toPosix(relative(root, location)) })
      else bodies.push({ body: location, fallback: stem(dirname(location)) })
      continue
    }
    if (isDirectory(location)) {
      // A listed directory may be one skill itself ("skills": ["."]), else a folder of skill directories.
      if (listed && isFile(join(location, SKILL_FILE))) bodies.push({ body: join(location, SKILL_FILE), fallback: basename(location) })
      else for (const child of childDirectories(location)) if (isFile(join(location, child, SKILL_FILE))) bodies.push({ body: join(location, child, SKILL_FILE), fallback: child })
      continue
    }
    if (listed) warn('skill-missing', `skills path is neither a directory nor SKILL.md: ${toPosix(relative(root, location))}`)
  }
  const rootSkill = reader.contract.rootSkill
  const rootFile = join(root, SKILL_FILE)
  // A root SKILL.md the skills folder wins over (Claude Code) is a single skill only when there is no skills/ and no
  // manifest skills key. With or without plugin.json: "The manifest is optional", and a package.json beside it is no
  // manifest of Claude Code's.
  if (rootSkill?.wins === 'skills-folder' && !isDirectory(join(root, 'skills')) && declared === undefined && isFile(rootFile)) {
    bodies.push({ body: rootFile, fallback: kebabCase(basename(root)) })
  }
  // A root skill that wins: skill folders inside it are its own files, which the person is told were not read as skills.
  if (rootSkill?.wins === 'root' && locations.includes(rootFile)) {
    const nested = [root, join(root, 'skills')].flatMap(folder => childDirectories(folder)
      .filter(child => isFile(join(folder, child, SKILL_FILE)))
      .map(child => toPosix(relative(root, join(folder, child)))))
    if (nested.length > 0) warn('nested-skills-ignored', `SKILL.md at the root makes the folder one skill; ${nested.join(', ')} are read as its files, not as skills of their own`, { severity: 'info' })
  }
  // No harness reads a loose Markdown file in a skills folder as a skill: "Each skill is a directory containing
  // SKILL.md" (Claude Code), "immediate child directories containing a regular SKILL.md" (Agent Plugins).
  const seen = new Set<string>()
  for (const { body, fallback } of bodies) {
    const real = realOrLexical(body)
    if (seen.has(real)) continue
    seen.add(real)
    addSkillFile(root, plugin, body, fallback, push, warn, used, claude)
  }
}

function addSkillFile(
  root: string,
  plugin: string,
  bodyPath: string,
  fallbackName: string,
  push: (component: SkillComponent) => void,
  warn: (code: string, message: string, extra?: Partial<PluginWarning>) => void,
  used: Set<string>,
  firstWins = false,
): void {
  const relativePath = toPosix(relative(root, bodyPath))
  if (!isInsideRoot(root, bodyPath)) {
    warn('path-escape', `skill path escapes the plugin root: ${relativePath}`, { path: relativePath })
    return
  }
  const asset = readMarkdownAsset(bodyPath)
  if (asset === undefined) {
    warn('skill-unreadable', `cannot read skill: ${relativePath}`, { path: relativePath })
    return
  }
  const parsed = parseSkillFrontmatter(asset.data, fallbackName)
  // Two skills of one name in one plugin: Claude Code documents no way to tell them apart, so the first one read is
  // the skill, never a name it would not have.
  if (firstWins && used.has(kebabCase(parsed.frontmatter.name))) {
    warn('skill-name-taken', `${relativePath} is a second skill named "${parsed.frontmatter.name}"; the first one read is used`, { path: relativePath })
    return
  }
  for (const warning of parsed.warnings) warn(warning.code, warning.message, { path: relativePath })
  // Codex's `agents/openai.yaml`: a skill Codex may not choose on its own, and its short description.
  const policy = codexSkillPolicy(dirname(bodyPath))
  const frontmatter = {
    ...parsed.frontmatter,
    ...(parsed.frontmatter.description.length === 0 && policy.description !== undefined ? { description: policy.description } : {}),
    ...(policy.implicit === false ? { modelInvocable: false } : {}),
  }
  const name = uniqueName(frontmatter.name, used, `${plugin}:${relativePath}`)
  used.add(name)
  push({
    id: childId(plugin, 'skill', name),
    kind: 'skill',
    name,
    path: relativePath,
    description: frontmatter.description,
    bodyPath,
    resourceBase: dirname(bodyPath),
    frontmatter,
    ...(frontmatter.metadata !== undefined ? { metadata: frontmatter.metadata } : {}),
  })
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function addCommands(reader: LayoutReader, push: (component: CommandComponent) => void, used: Set<string>): void {
  const rule = reader.contract.parts.commands
  if (rule === undefined) return
  const { root, plugin, warn } = reader
  const declared = declaredPart(reader, rule)
  if (declared !== undefined && isPlainObject(declared.value) && rule.shapes.includes('map')) {
    const sources: string[] = []
    for (const [name, entry] of Object.entries(declared.value)) {
      if (!isPlainObject(entry)) {
        warn('command-invalid', `command "${name}" is not an object`)
        continue
      }
      const source = stringField(entry, 'source')
      const content = stringField(entry, 'content')
      if (source !== undefined && content !== undefined) {
        warn('command-invalid', `command "${name}" declares both source and content`)
        continue
      }
      if (source !== undefined) {
        const path = resolveInside(root, source)
        if (path === undefined || !isFile(path)) {
          warn('command-missing', `command "${name}" source is missing or escapes the plugin root: ${source}`)
          continue
        }
        sources.push(path)
        addCommandFile(root, plugin, path, name, push, warn, used)
      } else if (content !== undefined) {
        const target = uniqueName(name, used, `${plugin}:inline:${name}`)
        used.add(target)
        push({
          id: childId(plugin, 'command', target),
          kind: 'command',
          name: target,
          description: stringField(entry, 'description') ?? '',
          body: content,
          bodyPath: '',
          frontmatter: entry,
          ...(reader.manifestFile.length > 0 ? { path: reader.manifestFile, declaredIn: `${reader.manifestFile}#${declared.key}` } : {}),
        })
      } else {
        warn('command-invalid', `command "${name}" has neither source nor content`)
      }
    }
    // The object map replaces the default commands/ scan as a path list does.
    noteIgnoredDefault(reader, rule, declared.key, sources)
    return
  }
  const { locations } = partLocations(reader, rule)
  for (const commandsPath of locations) {
    if (isFile(commandsPath)) {
      addCommandFile(root, plugin, commandsPath, stem(commandsPath), push, warn, used, dirname(commandsPath))
    } else if (isDirectory(commandsPath)) {
      for (const file of walkMarkdown(commandsPath)) {
        const relativePath = relative(commandsPath, file).replace(/\\/gu, '/')
        const namespace = relativePath.includes('/') ? relativePath.slice(0, relativePath.lastIndexOf('/')) : undefined
        addCommandFile(root, plugin, file, stem(file), push, warn, used, commandsPath, namespace)
      }
    }
  }
}

function addCommandFile(
  root: string,
  plugin: string,
  path: string,
  fallbackName: string,
  push: (component: CommandComponent) => void,
  warn: (code: string, message: string, extra?: Partial<PluginWarning>) => void,
  used: Set<string>,
  namespaceRoot?: string,
  namespace?: string,
): void {
  if (!isInsideRoot(root, path)) {
    warn('path-escape', `command path escapes the plugin root: ${toPosix(relative(root, path))}`)
    return
  }
  const asset = readMarkdownAsset(path)
  if (asset === undefined) {
    warn('command-unreadable', `cannot read command: ${toPosix(relative(root, path))}`)
    return
  }
  const rawName = stringField(asset.data, 'name') ?? fallbackName
  const target = uniqueName(namespace === undefined ? rawName : `${namespace.replace(/\//gu, '-')}-${rawName}`, used, `${plugin}:${path}`)
  used.add(target)
  const description = stringField(asset.data, 'description') ?? ''
  push({
    id: childId(plugin, 'command', target),
    kind: 'command',
    name: target,
    path: toPosix(relative(root, path)),
    description,
    ...(namespace !== undefined ? { namespace } : {}),
    invocationName: namespace === undefined ? rawName : `${namespace.replace(/\//gu, ':')}:${rawName}`,
    bodyPath: path,
    body: asset.body,
    frontmatter: asset.data,
  })
  void namespaceRoot
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

function addAgents(reader: LayoutReader, push: (component: AgentComponent) => void, used: Set<string>): void {
  const rule = reader.contract.parts.agents
  if (rule === undefined) return
  const { root, plugin, warn } = reader
  const { locations } = partLocations(reader, rule)
  for (const agentPath of locations) {
    const files = isDirectory(agentPath) ? walkMarkdown(agentPath) : isFile(agentPath) ? [agentPath] : []
    for (const file of files) {
      const asset = readMarkdownAsset(file)
      if (asset === undefined) {
        warn('agent-unreadable', `cannot read agent: ${toPosix(relative(root, file))}`)
        continue
      }
      const rawName = stringField(asset.data, 'name') ?? stem(file)
      const name = uniqueName(rawName, used, `${plugin}:${file}`)
      used.add(name)
      push({
        id: childId(plugin, 'agent', name),
        kind: 'agent',
        name,
        path: toPosix(relative(root, file)),
        description: stringField(asset.data, 'description') ?? '',
        bodyPath: file,
        body: asset.body,
        frontmatter: asset.data,
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

function addHooks(reader: LayoutReader, push: (component: HookComponent) => void): void {
  const rule = reader.contract.parts.hooks
  if (rule === undefined) return
  const { root, plugin, warn } = reader
  const configs = new Set<string>()
  const inline: Array<Record<string, unknown>> = []
  const addConfig = (entry: unknown, key: string): void => {
    if (typeof entry === 'string') {
      const resolved = resolveInside(root, entry)
      if (resolved === undefined) warn('path-escape', `${key} path escapes the plugin root: ${entry}`)
      else if (isFile(resolved)) configs.add(resolved)
      else warn('hooks-missing', `hooks file is missing: ${entry}`)
    } else if (isPlainObject(entry)) {
      inline.push(entry)
    } else if (Array.isArray(entry)) {
      for (const item of entry) addConfig(item, key)
    }
  }
  const declared = declaredPart(reader, rule)
  // Merge: the default file first, then what the manifest declares; replace: the manifest's instead of the default.
  if (declared === undefined || rule.combine === 'merge') {
    for (const location of rule.defaults) if (isFile(join(root, location))) configs.add(join(root, location))
  }
  const defaultConfigs = new Set(configs)
  if (declared !== undefined) {
    addConfig(declared.value, declared.key)
    if (rule.combine === 'replace') noteIgnoredDefault(reader, rule, declared.key, [...configs])
  }
  // A marketplace entry's hooks replace the manifest's matchers for the events they name: a file the manifest declares
  // is read without those events, as part of the inline configuration (Claude Code's strict mode).
  const replaced = reader.replacedHookEvents ?? []
  if (replaced.length > 0) {
    for (const path of [...configs]) {
      if (defaultConfigs.has(path)) continue
      const events = readJsonObject(path)?.['hooks']
      if (!isPlainObject(events)) continue
      configs.delete(path)
      inline.unshift(Object.fromEntries(Object.entries(events).filter(([event]) => !replaced.includes(event))))
    }
  }
  for (const path of configs) {
    const data = readJsonObject(path)
    if (data === undefined) {
      warn('hooks-unreadable', `cannot parse hooks file: ${toPosix(relative(root, path))}`)
      continue
    }
    const table = readHookEventTable(data)
    const modules: string[] = []
    for (const modulePath of table.modules) {
      const resolved = resolve(dirname(path), modulePath)
      if (!isInside(root, resolved)) warn('path-escape', `hook module escapes the plugin root: ${modulePath}`)
      else modules.push(resolved)
    }
    const summary = hookTableSummary(table)
    const undeclared = undeclaredHookOptions(reader, table)
    push({
      id: childId(plugin, 'hooks', stem(path)),
      kind: 'hooks',
      name: stem(path),
      path: toPosix(relative(root, path)),
      configPath: path,
      ...summary,
      modules,
      description: `${summary.events.length} event(s)`,
      ...(undeclared.length > 0 ? { blockedHandlers: undeclared } : {}),
    })
  }
  // Inline configurations are one component, their event groups merged in declaration order.
  if (inline.length > 0 && declared !== undefined) addInlineHooks(reader, declared.key, inline, push)
}

function addInlineHooks(reader: LayoutReader, key: string, tables: ReadonlyArray<Record<string, unknown>>, push: (component: HookComponent) => void): void {
  const data: Record<string, unknown> = {}
  for (const table of tables) {
    for (const [event, groups] of Object.entries(table)) {
      data[event] = Array.isArray(data[event]) && Array.isArray(groups) ? [...data[event] as unknown[], ...groups] : groups
    }
  }
  const table = readHookEventTable(data)
  const summary = hookTableSummary(table)
  const undeclared = undeclaredHookOptions(reader, table)
  if (summary.events.length === 0) reader.warn('hooks-invalid', 'inline hooks have no event groups')
  push({
    id: childId(reader.plugin, 'hooks', 'inline'),
    kind: 'hooks',
    name: 'inline',
    configPath: '',
    inline: data,
    ...summary,
    modules: [],
    description: 'inline hook configuration',
    ...(reader.manifestFile.length > 0 ? { declaredIn: `${reader.manifestFile}#${key}` } : {}),
    ...(undeclared.length > 0 ? { blockedHandlers: undeclared } : {}),
  })
}

/**
 * The handlers of a hooks value that Harness Forge does not start: a command handler whose `command` (or its Windows
 * override) or exec-form `args` reference an option the manifest never declares.
 *
 * Claude Code reports "a `${user_config.KEY}` reference to an option the manifest doesn't declare" as an error only for
 * an MCP server, as a check of `claude plugin validate`
 * (https://code.claude.com/docs/en/plugins/manifest-reference.md#validate-the-manifest). Neither the manifest reference
 * nor the hooks reference says what it does with an undeclared option in a hook. They do say that in exec form "the
 * value is substituted into `command` and into each `args` element as a plain string", and, under "Fields that run
 * through a shell", that a shell-form plugin hook whose `command` references `${user_config.*}` fails with an error
 * instead of running. So this is Harness Forge's decision: such a handler does not start (`HandlerRunner.command`
 * fails it the way it fails the shell-form case) and the other handlers of the file run. Only Claude Code's manifest has
 * `userConfig`.
 */
function undeclaredHookOptions(reader: LayoutReader, table: HookEventTable): BlockedHandler[] {
  if (reader.contract.id !== 'claude-code') return []
  const declared = declaredOptionKeys(reader.manifest)
  return [...table.events].flatMap(([event, groups]) => groups.flatMap(group => group.handlers.flatMap((handler): BlockedHandler[] => {
    const keys = undeclaredHandlerOptions(handler, declared)
    return keys.length > 0 ? [{ event, command: typeof handler['command'] === 'string' ? handler['command'] : '', code: 'user-config-undeclared', options: keys.map(key => `\${user_config.${key}}`) }] : []
  })))
}

/**
 * The undeclared `${user_config.KEY}` keys a command handler references in its `command`, Windows command or `args`;
 * none for another handler type. The scan and the run read a handler through this one function, so they agree.
 * @param declared - the keys the manifest declares (`declaredOptionKeys`).
 */
export function undeclaredHandlerOptions(
  handler: { readonly type?: unknown; readonly command?: unknown; readonly commandWindows?: unknown; readonly command_windows?: unknown; readonly args?: unknown },
  declared: ReadonlySet<string>,
): string[] {
  if (handler.type !== 'command') return []
  const args = Array.isArray(handler.args) ? handler.args : []
  const texts = [handler.command, handler.commandWindows, handler.command_windows, ...args].filter((text): text is string => typeof text === 'string')
  return undeclaredKeys(texts, declared)
}

// ---------------------------------------------------------------------------
// Parts with no DSH mapping yet
// ---------------------------------------------------------------------------

/**
 * LSP servers, app connectors, `bin/` executables and install-time user
 * config have no DSH mapping yet. They become `other` components so the gap
 * is visible instead of the plugin looking smaller than it is. Each is read
 * only for a dialect whose contract has it.
 */
function addUnmapped(reader: LayoutReader, manifest: Record<string, unknown>, push: (component: ForeignComponent) => void): void {
  const { root, plugin, contract } = reader
  const add = (originalKind: string, name: string, description: string, path?: string): void => {
    push({
      id: childId(plugin, 'other', `${originalKind}-${name}`),
      kind: 'other',
      originalKind,
      name: `${originalKind}-${name}`,
      description,
      ...(path !== undefined ? { path } : {}),
    })
  }
  const lsp = contract.parts.lspServers
  if (lsp !== undefined) {
    for (const [name, server] of readNamedMaps(reader, lsp, 'lspServers')) add('lsp-server', kebabCase(name), `LSP server "${name}"`, server.path)
  }
  const apps = contract.parts.apps
  if (apps !== undefined) {
    const { locations } = partLocations(reader, apps)
    const file = locations.find(isFile)
    if (file !== undefined) add('app-connector', 'apps', 'Hosted app connector; runs only inside its own harness', toPosix(relative(root, file)))
  }
  // Claude Code's standard layout: "Files here are on the Bash tool's PATH while the plugin is enabled".
  if (contract.id === 'claude-code' && isDirectory(join(root, 'bin'))) add('bin', 'path', 'Executables the harness adds to PATH for shell tools', 'bin')
  if (isPlainObject(manifest['userConfig'])) add('user-config', 'settings', `Install-time settings: ${Object.keys(manifest['userConfig']).join(', ')}`)
}

// ---------------------------------------------------------------------------
// Named maps: MCP and LSP servers
// ---------------------------------------------------------------------------

/** One named entry of an MCP or LSP map, with the file it is in and, for a manifest key, which key. */
interface NamedEntry {
  readonly raw: unknown
  /** The file it is declared in, relative to the root. */
  readonly path: string
  /** `<manifest>#<key>` when declared inline in a manifest. */
  readonly declaredIn?: string
}

/**
 * The entries of a part made of named maps (`.mcp.json`, `.lsp.json` and the manifest key), read in the order the
 * contract gives and combined by name: under `merge` a name declared later replaces the earlier one, under `replace`
 * a declared value is read instead of the default file. One name is always one entry.
 */
function readNamedMaps(reader: LayoutReader, rule: LayoutRule, label: string): Map<string, NamedEntry> {
  const { root, warn } = reader
  const entries = new Map<string, NamedEntry>()
  const take = (map: Record<string, unknown>, path: string, declaredIn?: string): void => {
    for (const [name, raw] of Object.entries(map)) {
      const earlier = entries.get(name)
      if (earlier !== undefined && earlier.path !== path) {
        warn(`${label === 'mcpServers' ? 'mcp' : 'lsp'}-replaced`, `${label === 'mcpServers' ? 'MCP' : 'LSP'} server "${name}" in ${declaredIn ?? path} replaces the one in ${earlier.declaredIn ?? earlier.path}`, { path, severity: 'info' })
      }
      entries.set(name, { raw, path, ...(declaredIn !== undefined ? { declaredIn } : {}) })
    }
  }
  const takeFile = (file: string, key?: string): void => {
    const relativePath = toPosix(relative(root, file))
    if (/\.(?:mcpb|dxt)$/iu.test(file)) {
      warn('mcp-bundle-unsupported', `${key ?? label} names an MCP bundle, which Harness Forge does not unpack: ${relativePath}`, { path: relativePath })
      return
    }
    const data = readJsonObject(file)
    if (data === undefined) {
      if (key !== undefined) warn(`${label === 'mcpServers' ? 'mcp' : 'lsp'}-unreadable`, `${key} file is missing or not JSON: ${relativePath}`, { path: relativePath })
      return
    }
    if (label === 'mcpServers' && usesAgentMcpSchema(data)) {
      for (const error of validateAgentMcp(data)) warn('schema-invalid', `${relativePath}: ${error}`, { path: relativePath })
    }
    take(isPlainObject(data[label]) ? data[label] : data, relativePath)
  }
  const declared = declaredPart(reader, rule)
  if (declared === undefined || rule.combine === 'merge' || rule.combine === 'fixed') {
    for (const location of rule.defaults) if (isFile(join(root, location))) takeFile(join(root, location))
  }
  if (declared === undefined) return entries
  const inline = reader.manifestFile.length > 0 ? reader.manifestFile : 'plugin.json'
  const declaredIn = `${inline}#${declared.key}`
  const files: string[] = []
  const one = (value: unknown): void => {
    if (typeof value === 'string') {
      if (/^https?:\/\//iu.test(value)) {
        warn('mcp-bundle-unsupported', `${declared.key} names an MCP bundle URL, which Harness Forge does not download: ${value}`)
        return
      }
      const resolved = resolveInside(root, value)
      if (resolved === undefined) warn('path-escape', `${declared.key} path escapes the plugin root: ${value}`)
      else {
        files.push(resolved)
        takeFile(resolved, declared.key)
      }
    } else if (isPlainObject(value)) {
      take(value, inline, declaredIn)
    }
  }
  if (Array.isArray(declared.value) && rule.shapes.includes('mixed-array')) for (const value of declared.value) one(value)
  else one(declared.value)
  if (rule.combine === 'replace') noteIgnoredDefault(reader, rule, declared.key, files)
  return entries
}

/**
 * A plugin's MCP servers, one per declared name (see {@link readNamedMaps}).
 * A Codex plugin's entries are read as Codex reads them ({@link codexMcpServer});
 * any server marked `enabled: false` is kept, marked as not started, since no
 * harness starts a server its configuration switches off.
 */
function addMcp(reader: LayoutReader, codex: boolean, push: (component: McpComponent) => void): void {
  const rule = reader.contract.parts.mcpServers
  if (rule === undefined) return
  const { plugin, warn } = reader
  // Names differ, but two may register as the same (`cua_repl`, `cua-repl`): the later one gets a suffix.
  const seen = new Set<string>()
  for (const [name, entry] of readNamedMaps(reader, rule, 'mcpServers')) {
    const raw = entry.raw
    if (!isPlainObject(raw)) {
      warn('mcp-invalid', `MCP server "${name}" is not an object`)
      continue
    }
    const serverName = uniqueName(name, seen, `${plugin}:${entry.path}:${name}`)
    seen.add(serverName)
    const id = childId(plugin, 'mcp', serverName)
    const provenance = entry.declaredIn !== undefined ? { declaredIn: entry.declaredIn } : {}
    if (codex) {
      push({ ...codexMcpServer(raw, { id, name: serverName, declaredName: name, path: entry.path, scope: 'plugin', disabledCode: 'disabled-in-plugin' }), ...provenance })
      continue
    }
    const transport = mcpTransport(raw)
    const undeclared = reader.contract.id === 'claude-code' ? undeclaredOptionRefs(raw, reader.manifest, name) : []
    const notStarted = raw['enabled'] === false ? notStartedBy('disabled-in-plugin')
      : noUrl(raw, transport) ? notStartedBy('no-url')
        : transport === 'stdio' && stringField(raw, 'command') === undefined ? notStartedBy('no-command')
          : transport === 'unknown' ? notStartedBy('unknown-transport')
            : undeclared.length > 0 ? undeclaredOptions(undeclared) : undefined
    const command = stringField(raw, 'command')
    const url = stringField(raw, 'url')
    const args = stringArrayField(raw, 'args')
    const env = stringRecord(raw['env'])
    const headers = stringRecord(raw['headers'])
    const cwd = stringField(raw, 'cwd')
    push({
      id,
      kind: 'mcp',
      name: serverName,
      declaredName: name,
      path: entry.path,
      ...provenance,
      description: stringField(raw, 'description') ?? `${transport} MCP server`,
      transport,
      ...(command !== undefined ? { command } : {}),
      ...(args.length > 0 ? { args } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(notStarted !== undefined ? { notStarted } : {}),
    })
  }
}

/** A `${user_config.KEY}` reference. */
const USER_CONFIG_REF = /\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}/gu

/**
 * The `${user_config.KEY}` references in a server's configuration that name no option: "a `${user_config.KEY}`
 * reference to an option the manifest doesn't declare" is one of the errors Claude Code reports
 * (https://code.claude.com/docs/en/plugins/manifest-reference.md#validate-the-manifest). An option is declared in the
 * manifest's `userConfig`, or in the `userConfig` of a channel whose `server` this is ("Saved values substitute into
 * `${user_config.KEY}` references in the server's `env`", #channels).
 */
function undeclaredOptionRefs(raw: Record<string, unknown>, manifest: Record<string, unknown>, server: string): string[] {
  const texts = ['command', 'url', 'cwd'].map(key => stringField(raw, key)).concat(stringArrayField(raw, 'args'), Object.values(stringRecord(raw['env']) ?? {}), Object.values(stringRecord(raw['headers']) ?? {}))
  return undeclaredKeys(texts, declaredOptionKeys(manifest, server))
}

/**
 * The option keys the manifest declares: its `userConfig`, and the `userConfig` of the channels of `server`; with no
 * `server`, of every channel (a hook is no server's, and a key declared by a channel is not called undeclared).
 */
export function declaredOptionKeys(manifest: Record<string, unknown>, server?: string): Set<string> {
  const channels = Array.isArray(manifest['channels']) ? manifest['channels'].filter(isPlainObject) : []
  return new Set([manifest['userConfig'], ...channels.filter(channel => server === undefined || channel['server'] === server).map(channel => channel['userConfig'])]
    .flatMap(options => isPlainObject(options) ? Object.keys(options) : []))
}

/** The `${user_config.KEY}` keys the texts reference that are not declared, in order of appearance. */
function undeclaredKeys(texts: ReadonlyArray<string | undefined>, declared: ReadonlySet<string>): string[] {
  const keys = texts.flatMap(text => text === undefined ? [] : [...text.matchAll(USER_CONFIG_REF)].map(match => match[1] ?? ''))
  return [...new Set(keys)].filter(key => !declared.has(key))
}

/** Not started: the server would run with the references as written, or ask for options the plugin never declared. */
function undeclaredOptions(keys: readonly string[]): NonNullable<McpComponent['notStarted']> {
  const base = notStartedBy('user-config-undeclared')
  return { ...base, detail: base.detail.replace('${user_config.KEY}', keys.map(key => `\${user_config.${key}}`).join(', ')) }
}

/** The remote transports, which connect to a `url`. */
const REMOTE_TYPES = new Set(['http', 'streamable-http', 'streamableHttp', 'sse', 'ws'])

/**
 * A remote server with an empty or missing `url`: "A remote server whose configuration has an empty `url` shows as
 * `not configured` … and Claude Code doesn't attempt to connect to it. A plugin can include a placeholder entry like
 * this for a connector you configure later" (https://code.claude.com/docs/en/mcp#connection-failures-and-unconfigured-servers).
 */
function noUrl(raw: Record<string, unknown>, transport: McpComponent['transport']): boolean {
  const declared = stringField(raw, 'type') ?? stringField(raw, 'transport')
  const remote = (declared !== undefined && REMOTE_TYPES.has(declared)) || (transport === 'unknown' && 'url' in raw)
  return remote && stringField(raw, 'command') === undefined && (stringField(raw, 'url') ?? '').trim().length === 0
}

function mcpTransport(raw: Record<string, unknown>): McpComponent['transport'] {
  const declared = stringField(raw, 'type') ?? stringField(raw, 'transport')
  if (declared === 'stdio' || declared === 'streamable-http' || declared === 'sse') return declared
  if (declared === 'http' || declared === 'streamableHttp') return 'streamable-http'
  if (stringField(raw, 'command') !== undefined) return 'stdio'
  if (stringField(raw, 'url') !== undefined) return 'streamable-http'
  return 'unknown'
}

function stringRecord(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!isPlainObject(value)) return undefined
  const entries = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

// ---------------------------------------------------------------------------
// UI / workflows / monitors
// ---------------------------------------------------------------------------

/** The UI parts a contract may list, with the surface each becomes and the files that count in a directory. */
const UI_PARTS: ReadonlyArray<{ readonly part: LayoutPart; readonly surface: UiComponent['surface']; readonly file: RegExp }> = [
  { part: 'outputStyles', surface: 'output-style', file: /\.md$/u },
  { part: 'themes', surface: 'theme', file: /\.json$/u },
  { part: 'workflows', surface: 'workflow', file: /\.js$/u },
  { part: 'monitors', surface: 'monitor', file: /\.json$/u },
]

/**
 * Why a `statusLine` in a plugin manifest is not a part: Claude Code's manifest fields have none, and it strips an
 * unrecognized top-level key (https://code.claude.com/docs/en/plugins/manifest-reference.md#unrecognized-fields).
 * A plugin's status line is real only when the person's own settings point at it (an installer that writes them).
 */
export const STATUSLINE_NOT_READ = 'statusLine in plugin.json is not read by Claude Code; a status line comes from your own settings'

function addUi(reader: LayoutReader, manifest: Record<string, unknown>, kind: ManifestKind, push: (component: UiComponent) => void): void {
  const { root, plugin } = reader
  const add = (surface: UiComponent['surface'], path: string, name: string, declaredIn?: string): void => {
    const inside = path.length > 0 && isInsideRoot(root, path)
    const relativePath = inside ? toPosix(relative(root, path)) : undefined
    // A plugin's one status line is "statusline", not "statusline-statusline".
    const label = name === surface ? surface : `${surface}-${name}`
    push({
      id: childId(plugin, 'ui', label),
      kind: 'ui',
      name: label,
      surface,
      ...(relativePath !== undefined ? { path: relativePath } : {}),
      ...(inside ? { specPath: path } : {}),
      ...(declaredIn !== undefined ? { declaredIn } : {}),
      description: surface,
    })
  }
  for (const { part, surface, file } of UI_PARTS) {
    const rule = reader.contract.parts[part]
    if (rule === undefined) continue
    const declared = declaredPart(reader, rule)
    // Monitors may be declared inline, as the array itself.
    if (declared !== undefined && Array.isArray(declared.value) && rule.shapes.includes('inline') && declared.value.some(isPlainObject)) {
      noteIgnoredDefault(reader, rule, declared.key, [])
      const manifestPath = reader.manifestFile.length > 0 ? join(root, reader.manifestFile) : ''
      add(surface, manifestPath, 'inline', `${reader.manifestFile}#${declared.key}`)
      continue
    }
    for (const location of partLocations(reader, rule).locations) {
      if (isFile(location)) add(surface, location, stem(location))
      else for (const found of walkFiles(location, name => file.test(name))) add(surface, found, stem(found))
    }
  }
  // `statusLine` is no plugin.json field ({@link STATUSLINE_NOT_READ}): "An unrecognized top-level key is stripped".
  if (manifest['statusLine'] !== undefined) {
    reader.warn('statusline-not-read', STATUSLINE_NOT_READ, { severity: 'info', ...(reader.manifestFile.length > 0 ? { path: reader.manifestFile } : {}) })
  }
  if (kind === 'claude-code') {
    // Plugins cannot set statusLine themselves; one that ships a status line has a script that writes
    // it into the user's settings.json (claude-hud's install.mjs). That script names the surface.
    const installer = walkFiles(root, name => /\.(?:mjs|cjs|js|ts)$/u.test(name), 1)
      .filter(file => !/[\\/](?:node_modules|tests?|dist|src|verify|maintainer)[\\/]/u.test(relative(root, file)))
      // The installer itself names the surface best: install/setup scripts first.
      .sort((a, b) => Number(/install|setup/iu.test(stem(b))) - Number(/install|setup/iu.test(stem(a))))
      .find(file => /\bstatusLine\b/u.test(readText(file) ?? '') && /settings\.json/u.test(readText(file) ?? ''))
    if (installer !== undefined) add('statusline', installer, 'statusline')
  }
}

// ---------------------------------------------------------------------------
// Code plugins
// ---------------------------------------------------------------------------

function addCode(
  root: string,
  plugin: string,
  manifest: Record<string, unknown>,
  components: readonly ForeignComponent[],
  push: (component: CodeComponent) => void,
  warn: (code: string, message: string, extra?: Partial<PluginWarning>) => void,
): void {
  const used = new Set<string>()
  const seen = new Set<string>()
  for (const component of components) {
    if (component.kind !== 'hooks') continue
    for (const modulePath of component.modules) {
      if (seen.has(modulePath)) continue
      seen.add(modulePath)
      if (!isInsideRoot(root, modulePath)) {
        warn('path-escape', `code module escapes the plugin root: ${toPosix(relative(root, modulePath))}`)
        continue
      }
      const name = uniqueName(stem(modulePath), used, modulePath)
      used.add(name)
      push({
        id: childId(plugin, 'code', name),
        kind: 'code',
        name,
        runtime: 'claude-mod',
        entryPath: modulePath,
        path: toPosix(relative(root, modulePath)),
        apiVersion: typeof manifest['types'] === 'string' ? 'claude-mod-types' : 'claude-mod',
        description: 'Claude Code mod hooks module',
      })
    }
  }
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

function safeEntries(root: string): Array<{ name: string; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }> {
  // On a link to a network share the path is not on: as unreadable (see `leadsToShare`).
  if (leadsToShare(root)) return []
  try {
    return readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
}

function walkMarkdown(root: string): string[] {
  return walkFiles(root, name => name.toLowerCase().endsWith('.md'))
}

/** Files under a directory, following linked directories and files once each. */
/** Files under `root` whose name passes `predicate`; `maxDepth` levels of directories below it (all by default). */
function walkFiles(root: string, predicate: (name: string) => boolean, maxDepth = Number.POSITIVE_INFINITY): string[] {
  const out: string[] = []
  const visited = new Set<string>()
  const visit = (dir: string, depth: number): void => {
    const real = realOrLexical(dir)
    if (visited.has(real)) return
    visited.add(real)
    for (const entry of safeEntries(dir)) {
      const path = join(dir, entry.name)
      const linked = entry.isSymbolicLink()
      if (entry.isDirectory() || (linked && isDirectory(path))) {
        if (depth < maxDepth && entry.name !== 'node_modules' && entry.name !== '.git') visit(path, depth + 1)
      }
      else if ((entry.isFile() || (linked && isFile(path))) && predicate(entry.name)) out.push(path)
    }
  }
  if (isDirectory(root)) visit(root, 0)
  return out.sort((a, b) => a.localeCompare(b, 'en'))
}

function isInsideRoot(root: string, path: string): boolean {
  return isInside(root, path)
}

// Re-exported here to keep the scanner self-contained for new connectors.
export type { MarkdownAsset }
