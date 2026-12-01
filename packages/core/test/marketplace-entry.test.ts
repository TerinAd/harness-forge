import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as core from '../src/index.js'
import { assess, combineEntry, entryManifestOf, inputOfSpec, isMarketplaceOnly, parseRemoteInput, readMarketplace, recordEntry, scanPlugin, scanRoot } from '../src/index.js'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'hf-entry-'))
  roots.push(root)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

const skill = (name: string): string => `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody of ${name}.\n`
const names = (root: string, options: Parameters<typeof scanPlugin>[1] = { source: 'claude-code' }): string[] => scanPlugin(root, options).plugin.components.map(component => `${component.kind}:${component.name}`).sort()

/** anthropics/skills' layout: two entries at the marketplace root, each listing its own skills. */
const SKILLS_MARKET = {
  '.claude-plugin/marketplace.json': JSON.stringify({
    name: 'anthropic-agent-skills',
    owner: { name: 'Anthropic' },
    plugins: [
      { name: 'document-skills', source: './', strict: false, skills: ['./skills/xlsx', './skills/pdf'] },
      { name: 'example-skills', source: './', strict: false, skills: ['./skills/art'] },
    ],
  }),
  'skills/xlsx/SKILL.md': skill('xlsx'),
  'skills/pdf/SKILL.md': skill('pdf'),
  'skills/pdf/REFERENCE.md': '# Reference\n',
  'skills/art/SKILL.md': skill('art'),
  'README.md': '# Skills\n',
}

describe('a marketplace entry is also manifest (code.claude.com marketplace-reference "Strict mode")', () => {
  it('loads only the skills an entry at the marketplace root lists, so two entries of one repository do not duplicate each other', () => {
    for (const [name, expected] of [['document-skills', ['skill:pdf', 'skill:xlsx']], ['example-skills', ['skill:art']]] as const) {
      const root = tree(SKILLS_MARKET)
      const index = readMarketplace(root)
      const entry = index.entries.find(item => item.name === name)!
      recordEntry(root, entryManifestOf(index, entry))
      expect(names(root)).toEqual(expected)
      expect(scanRoot(root, 'claude-code').name).toBe(name)
    }
  })

  it('reads the entry of a version in Claude Code\'s install cache from the marketplace\'s local copy', () => {
    const home = tree({})
    const plugins = join(home, '.claude', 'plugins')
    const market = join(plugins, 'marketplaces', 'anthropic-agent-skills')
    const cached = join(plugins, 'cache', 'anthropic-agent-skills', 'document-skills', '1a2b3c4d5e6f')
    for (const [path, content] of Object.entries(SKILLS_MARKET)) {
      for (const base of [market, cached]) {
        mkdirSync(join(base, path, '..'), { recursive: true })
        writeFileSync(join(base, path), content)
      }
    }
    writeFileSync(join(plugins, 'known_marketplaces.json'), JSON.stringify({ 'anthropic-agent-skills': { installLocation: market } }))
    const plugin = scanRoot(cached, 'claude-code')
    expect(plugin.name).toBe('document-skills')
    expect(plugin.components.map(component => component.name).sort()).toEqual(['pdf', 'xlsx'])
  })

  it('recognizes a copy an earlier Harness Forge wrote the entry into as plugin.json, so re-deriving it picks the entry up', () => {
    const root = tree({ ...SKILLS_MARKET, '.claude-plugin/plugin.json': JSON.stringify({ name: 'document-skills', skills: ['./skills/xlsx', './skills/pdf'] }) })
    expect(names(root, { source: 'claude-code', forgeCopy: true })).toEqual(['skill:pdf', 'skill:xlsx'])
  })

  it('reads a plugin.json that equals the entry anywhere else as the plugin\'s own, so a strict: false entry conflicts ("present | false | one or more | conflict")', () => {
    const root = tree({ ...SKILLS_MARKET, '.claude-plugin/plugin.json': JSON.stringify({ name: 'document-skills', skills: ['./skills/xlsx', './skills/pdf'] }) })
    expect(names(root)).toEqual(['skill:art', 'skill:pdf', 'skill:xlsx'])
    const own = { name: 'p', skills: ['./shared'] }
    const entry = { name: 'p', atMarketplaceRoot: false, fields: { name: 'p', source: './p', strict: false, skills: ['./shared'] } }
    expect(combineEntry(own, entry).conflict).toBe('Plugin p has conflicting manifests: both plugin.json and marketplace entry specify components')
    expect(combineEntry(own, entry, { forgeCopy: true }).conflict).toBeUndefined()
    expect(combineEntry({ name: 'p', skills: ['./own'] }, entry, { forgeCopy: true }).conflict).toBeDefined()
  })

  it('does not read marketplace.json for a folder loaded as it is ("--plugin-dir … doesn\'t read marketplace.json")', () => {
    const root = tree({ ...SKILLS_MARKET, '.claude-plugin/plugin.json': JSON.stringify({ name: 'document-skills' }) })
    expect(names(root)).toEqual(['skill:art', 'skill:pdf', 'skill:xlsx'])
  })

  it('combines entry fields with plugin.json as the strict-mode table says', () => {
    const entry = (fields: Record<string, unknown>, atMarketplaceRoot = false): core.EntryManifest => ({ name: 'p', fields: { name: 'p', source: './p', ...fields }, atMarketplaceRoot })
    // No plugin.json: the entry is the manifest, its own fields left out; hooks only as an inline object.
    const alone = combineEntry(undefined, entry({ description: 'd', mcpServers: { a: { command: 'x' } }, hooks: './h.json', category: 'c' }))
    expect(alone.manifest).toEqual({ name: 'p', description: 'd', mcpServers: { a: { command: 'x' } } })
    expect(alone.problems).toEqual([expect.objectContaining({ code: 'entry-hooks-unsupported', message: expect.stringContaining('not yet supported in a marketplace entry') })])
    // plugin.json present, strict unset: components appended, a replacing key keeps its default folder, mcpServers do not apply.
    const own = { name: 'own', skills: './extra', hooks: { PreToolUse: [{ hooks: [] }], Stop: [{ hooks: [] }] } }
    const appended = combineEntry(own, entry({ skills: ['./more', './extra/'], commands: './cmds/x.md', hooks: { Stop: [{ matcher: 'e', hooks: [] }] }, mcpServers: { a: {} } }))
    expect(appended.conflict).toBeUndefined()
    expect(appended.manifest).toEqual({
      name: 'own',
      skills: ['./extra', './more'],
      commands: ['./commands', './cmds/x.md'],
      hooks: [{ PreToolUse: [{ hooks: [] }] }, { Stop: [{ matcher: 'e', hooks: [] }] }],
    })
    expect(appended.replacedHookEvents).toEqual(['Stop'])
    // strict: false with components and a plugin.json: the plugin does not load.
    const conflict = combineEntry(own, entry({ strict: false, agents: './a.md' }))
    expect(conflict.conflict).toBe('Plugin p has conflicting manifests: both plugin.json and marketplace entry specify components')
    // strict: false without components: plugin.json, as with true.
    expect(combineEntry(own, entry({ strict: false, description: 'x' })).manifest).toEqual(own)
    expect(combineEntry(own, entry({ strict: false, description: 'x' })).conflict).toBeUndefined()
  })

  it('reads nothing of a plugin whose strict: false entry conflicts with its plugin.json', () => {
    const root = tree({ '.claude-plugin/plugin.json': '{"name":"p"}', 'skills/a/SKILL.md': skill('a') })
    const plugin = scanPlugin(root, { source: 'claude-code', entry: { name: 'p', fields: { name: 'p', strict: false, skills: ['./skills/a'] }, atMarketplaceRoot: false } }).plugin
    expect(plugin.components).toEqual([])
    expect(plugin.warnings.map(warning => warning.code)).toContain('entry-conflict')
  })

  it('replaces the matchers a manifest hooks file declares for the events the entry names, and keeps the others', () => {
    const root = tree({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'p', hooks: './extra.json' }),
      'extra.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'old' }] }], PreToolUse: [{ hooks: [{ type: 'command', command: 'kept' }] }] } }),
    })
    const plugin = scanPlugin(root, { source: 'claude-code', entry: { name: 'p', fields: { name: 'p', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'new' }] }] } }, atMarketplaceRoot: false } }).plugin
    const hooks = plugin.components.filter(component => component.kind === 'hooks')
    expect(hooks).toHaveLength(1)
    expect(JSON.stringify(hooks[0])).toContain('"new"')
    expect(JSON.stringify(hooks[0])).toContain('"kept"')
    expect(JSON.stringify(hooks[0])).not.toContain('"old"')
  })
})

describe('skills are directories holding SKILL.md (manifest-reference "Path-only fields")', () => {
  it('never reads a loose Markdown file in a skills folder as a skill', () => {
    const root = tree({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'p', skills: ['./more'] }),
      'skills/README.md': '# Skills\n',
      'skills/CLAUDE.md': '# Notes\n',
      'skills/a/SKILL.md': skill('a'),
      'more/GUIDE.md': '# Guide\n',
      'more/b/SKILL.md': skill('b'),
    })
    expect(names(root)).toEqual(['skill:a', 'skill:b'])
    for (const source of ['codex', 'agent-plugins'] as const) {
      expect(scanPlugin(tree({ 'skills/README.md': '# x\n', 'skills/a/SKILL.md': skill('a'), 'plugin.json': JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'p' }) }), { source }).plugin.components.map(component => component.name)).toEqual(['a'])
    }
  })

  it('refuses a skills path that names a SKILL.md file, as Claude Code does, and reads a listed folder that is a skill as one', () => {
    const root = tree({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'p', skills: ['./extra/one/SKILL.md', './solo'] }),
      'extra/one/SKILL.md': skill('one'),
      'solo/SKILL.md': skill('solo'),
      'solo/inner/SKILL.md': skill('inner'),
    })
    const plugin = scanPlugin(root, { source: 'claude-code' }).plugin
    expect(plugin.components.map(component => component.name)).toEqual(['solo'])
    expect(plugin.warnings).toContainEqual(expect.objectContaining({ code: 'skill-path-file', message: 'path is a file; skills entries must be directories containing SKILL.md: extra/one/SKILL.md' }))
  })

  it('reads a skill reached both from skills/ and from a manifest path once (skill-provenance)', () => {
    const root = tree({ '.claude-plugin/plugin.json': JSON.stringify({ name: 'p', skills: ['./skills/open', './skills/close'] }), 'skills/open/SKILL.md': skill('open'), 'skills/close/SKILL.md': skill('close') })
    expect(names(root)).toEqual(['skill:close', 'skill:open'])
  })

  it('keeps the first of two skills with one name and invents no suffixed name (lintconfig)', () => {
    const root = tree({ '.claude-plugin/plugin.json': JSON.stringify({ name: 'p', skills: ['./.claude/skills/LintConfig'] }), 'skills/LintConfig/SKILL.md': skill('LintConfig'), '.claude/skills/LintConfig/SKILL.md': skill('LintConfig') })
    const plugin = scanPlugin(root, { source: 'claude-code' }).plugin
    expect(plugin.components.map(component => `${component.name} ${component.path ?? ''}`)).toEqual(['lintconfig skills/LintConfig/SKILL.md'])
    expect(plugin.warnings.map(warning => warning.code)).toContain('skill-name-taken')
  })

  it('reads a listed folder that is a skill as one skill, not its nested skills (opensearch)', () => {
    const root = tree({ '.claude-plugin/plugin.json': JSON.stringify({ name: 'p', skills: ['./skills/os'] }), 'skills/os/SKILL.md': skill('os'), 'skills/os/cloud/SKILL.md': skill('cloud') })
    expect(names(root)).toEqual(['skill:os'])
  })

  it('says that agents written as objects are not paths (droidforge)', () => {
    const root = tree({ '.claude-plugin/plugin.json': JSON.stringify({ name: 'p', agents: [{ name: 'a', file: 'agents/a.md' }] }), 'agents/a.md': '---\nname: a\n---\nA\n' })
    const plugin = scanPlugin(root, { source: 'claude-code' }).plugin
    expect(plugin.components).toEqual([])
    expect(plugin.warnings.map(warning => warning.code)).toEqual(expect.arrayContaining(['default-ignored', 'path-not-string']))
  })
})

describe('a root SKILL.md (manifest-reference "Standard layout": "A plugin with SKILL.md at its root, no skills/, and no skills key loads as a single skill")', () => {
  /** claude-community claude-dev-standards and kessai-kun: a repository entry with no plugin.json, only SKILL.md, README and LICENSE. */
  const SINGLE = { 'SKILL.md': skill('dev-standards'), 'README.md': '# Dev standards\n', 'LICENSE': 'MIT\n' }
  const urlEntry = (name: string) => ({ name, fields: { source: { source: 'url', url: `https://github.com/acme/${name}.git` } }, atMarketplaceRoot: false })
  /** As RemotePlugins.applyEntry records an entry fetched from another repository in its copy. */
  const record = (root: string, name: string): void => {
    mkdirSync(join(root, '.claude-plugin'), { recursive: true })
    recordEntry(root, urlEntry(name))
  }

  it('is the plugin\'s one skill when a marketplace entry is its only manifest ("The manifest is optional")', () => {
    const root = tree(SINGLE)
    record(root, 'claude-dev-standards')
    expect(names(root, { source: 'claude-code', forgeCopy: true })).toEqual(['skill:dev-standards'])
  })

  it('is the plugin\'s one skill beside an .mcp.json and a package.json, with no plugin.json (eu-ai-act-compliance)', () => {
    const root = tree({ ...SINGLE, 'package.json': '{"name":"eu-ai-act-compliance-mcp"}', '.mcp.json': JSON.stringify({ mcpServers: { act: { command: 'python', args: ['server.py'] } } }) })
    record(root, 'eu-ai-act-compliance')
    expect(names(root, { source: 'claude-code', forgeCopy: true })).toEqual(['mcp:act', 'skill:dev-standards'])
  })

  it('is not read when the manifest has a skills key or there is a skills/ folder', () => {
    expect(names(tree({ ...SINGLE, '.claude-plugin/plugin.json': JSON.stringify({ name: 'p', skills: ['./.claude/skills/review'] }) }))).toEqual([])
    expect(names(tree({ ...SINGLE, 'skills/other/SKILL.md': skill('other') }))).toEqual(['skill:other'])
  })
})

describe('a remote MCP server with no URL (mcp.md "Connection failures and unconfigured servers")', () => {
  it('is not started, and not possible, because Claude Code does not connect to it either', () => {
    const root = tree({ '.claude-plugin/plugin.json': '{"name":"p"}', '.mcp.json': JSON.stringify({ mcpServers: { gmail: { type: 'http', url: '' }, cal: { type: 'http' }, ok: { type: 'http', url: 'https://mcp.example.com/mcp' } } }) })
    const plugin = scanPlugin(root, { source: 'claude-code' }).plugin
    const by = new Map(plugin.components.map(component => [component.name, component]))
    expect(by.get('gmail')).toMatchObject({ notStarted: { reason: 'unsupported', code: 'no-url', detail: expect.stringContaining('declares no URL; Claude Code skips it too') } })
    expect(by.get('cal')).toMatchObject({ notStarted: { code: 'no-url' } })
    expect(by.get('ok')).not.toHaveProperty('notStarted')
    expect(core.planPlugin(plugin).actions.filter(action => action.description.includes('unstarted')).length).toBe(2)
    expect(assess(plugin).gaps.filter(gap => gap.summary.includes('declares no URL'))).toHaveLength(2)
  })
})

describe('an MCP server with neither a command nor a URL (README: "An MCP server whose transport cannot be determined is skipped")', () => {
  it('is not started, and not possible, instead of a planned mount the runtime refuses', () => {
    // claude-community backlink-intelligence: connector placeholders with a description and example servers only.
    const root = tree({ '.claude-plugin/plugin.json': '{"name":"p"}', '.mcp.json': JSON.stringify({ '~~serp_data': { description: 'DataForSEO', exampleServers: ['dataforseo-mcp'] }, ok: { command: 'node', args: ['s.js'] } }) })
    const plugin = scanPlugin(root, { source: 'claude-code' }).plugin
    const by = new Map(plugin.components.map(component => [component.name, component]))
    expect(by.get('serp-data')).toMatchObject({ transport: 'unknown', notStarted: { reason: 'unsupported', code: 'unknown-transport', detail: expect.stringContaining('neither a command nor a URL') } })
    expect(by.get('ok')).not.toHaveProperty('notStarted')
    expect(core.planPlugin(plugin).actions.filter(action => action.description.includes('unstarted'))).toHaveLength(1)
    expect(assess(plugin).gaps.filter(gap => gap.componentId === by.get('serp-data')?.id).map(gap => gap.kind)).toEqual(['unsupported-transport'])
  })
})

describe('a stdio MCP server with no command', () => {
  it('is not started, and not possible, as one with neither a command nor a URL', () => {
    const root = tree({ '.claude-plugin/plugin.json': '{"name":"p"}', '.mcp.json': JSON.stringify({ mcpServers: { stdio: { type: 'stdio' }, ok: { type: 'stdio', command: 'node' } } }) })
    const plugin = scanPlugin(root, { source: 'claude-code' }).plugin
    const by = new Map(plugin.components.map(component => [component.name, component]))
    expect(by.get('stdio')).toMatchObject({ transport: 'stdio', notStarted: { reason: 'unsupported', code: 'no-command', detail: expect.stringContaining('no command') } })
    expect(by.get('ok')).not.toHaveProperty('notStarted')
    expect(core.planPlugin(plugin).actions.filter(action => action.description.includes('unstarted'))).toHaveLength(1)
  })
})

describe('an MCP server that uses ${user_config.KEY} (manifest-reference.md#user-configuration, #channels)', () => {
  const MESH = { mcpServers: { 'claude-sym-mesh': { command: 'npx', args: ['-y', '@sym-bot/mesh-channel@0.6.0'], env: { SYM_RELAY_URL: '${user_config.relay_url}', SYM_RELAY_TOKEN: '${user_config.relay_token}' } } } }

  it('starts when a channel of that server declares the options (sym-mesh-channel)', () => {
    const manifest = { name: 'sym-mesh-channel', channels: [{ server: 'claude-sym-mesh', userConfig: { relay_url: { type: 'string', title: 'Relay URL', description: 'URL' }, relay_token: { type: 'string', title: 'Token', description: 'Token', sensitive: true } } }] }
    const plugin = scanPlugin(tree({ '.claude-plugin/plugin.json': JSON.stringify(manifest), '.mcp.json': JSON.stringify(MESH) }), { source: 'claude-code' }).plugin
    expect(plugin.components.find(component => component.kind === 'mcp')).not.toHaveProperty('notStarted')
  })

  it('is not started, and not possible, when no option is declared: "a ${user_config.KEY} reference to an option the manifest doesn\'t declare" is an error', () => {
    const plugin = scanPlugin(tree({ '.claude-plugin/plugin.json': '{"name":"p","userConfig":{"other":{"type":"string","title":"O","description":"O"}}}', '.mcp.json': JSON.stringify(MESH) }), { source: 'claude-code' }).plugin
    expect(plugin.components.find(component => component.kind === 'mcp')).toMatchObject({
      notStarted: { reason: 'unsupported', code: 'user-config-undeclared', detail: expect.stringContaining('${user_config.relay_url}, ${user_config.relay_token}') },
    })
    expect(core.planPlugin(plugin).actions.filter(action => action.kind === 'mount-mcp' && !action.description.includes('unstarted'))).toEqual([])
  })
})

describe('a hook handler that uses an undeclared ${user_config.KEY}', () => {
  const handler = (args: string[], command = 'node'): object => ({ type: 'command', command, args })
  const hooks = (...handlers: object[]): string => JSON.stringify({ hooks: { Stop: [{ hooks: handlers }] } })
  const OTHER = '{"name":"p","userConfig":{"other":{"type":"string","title":"O","description":"O"}}}'
  const hooksOf = (plugin: ReturnType<typeof scanPlugin>['plugin']) => plugin.components.find(component => component.kind === 'hooks')
  const gapsOf = (plugin: ReturnType<typeof scanPlugin>['plugin']) => assess(plugin).gaps.filter(gap => gap.componentId === hooksOf(plugin)?.id)

  it('blocks only that handler, and its gap is not one that makes the whole part impossible', () => {
    const plugin = scanPlugin(tree({ '.claude-plugin/plugin.json': OTHER, 'hooks/hooks.json': hooks(handler(['${CLAUDE_PLUGIN_ROOT}/ok.js', '${user_config.other}'], 'node'), handler(['${CLAUDE_PLUGIN_ROOT}/bad.js', '${user_config.token}', '${user_config.region}', '${user_config.other}'], 'bad')) }), { source: 'claude-code' }).plugin
    expect(hooksOf(plugin)).toMatchObject({ blockedHandlers: [{ event: 'Stop', command: 'bad', code: 'user-config-undeclared', options: ['${user_config.token}', '${user_config.region}'] }] })
    expect(hooksOf(plugin)).not.toHaveProperty('notStarted')
    expect(gapsOf(plugin)).toEqual([expect.objectContaining({ kind: 'other', suggestedAction: 'skip', summary: expect.stringContaining('${user_config.token}, ${user_config.region}') })])
    expect(gapsOf(plugin).map(gap => gap.kind)).not.toContain('external-requirement')
    expect(core.planPlugin(plugin).actions.find(action => action.kind === 'mount-hooks')?.description).toMatch(/^Mount hook bridge/u)
  })

  it('blocks a handler whose command itself names an undeclared option, in an inline hooks object of the manifest', () => {
    const manifest = { name: 'p', hooks: { Stop: [{ hooks: [{ type: 'command', command: '${user_config.runner}' }, { type: 'command', command: 'node' }] }] } }
    const plugin = scanPlugin(tree({ '.claude-plugin/plugin.json': JSON.stringify(manifest) }), { source: 'claude-code' }).plugin
    expect(hooksOf(plugin)).toMatchObject({ blockedHandlers: [{ event: 'Stop', command: '${user_config.runner}', options: ['${user_config.runner}'] }] })
    expect(hooksOf(plugin)?.blockedHandlers).toHaveLength(1)
  })

  it('blocks a handler whose only the Windows command names an undeclared option', () => {
    for (const field of ['commandWindows', 'command_windows']) {
      const hooksFile = hooks({ type: 'command', command: 'node', [field]: '${user_config.runner}' })
      const plugin = scanPlugin(tree({ '.claude-plugin/plugin.json': OTHER, 'hooks/hooks.json': hooksFile }), { source: 'claude-code' }).plugin
      expect(hooksOf(plugin)).toMatchObject({ blockedHandlers: [{ options: ['${user_config.runner}'] }] })
    }
  })

  it('blocks nothing when the option is declared, or the handlers use none', () => {
    const declared = '{"name":"p","userConfig":{"token":{"type":"string","title":"T","description":"T","sensitive":true}}}'
    expect(hooksOf(scanPlugin(tree({ '.claude-plugin/plugin.json': declared, 'hooks/hooks.json': hooks(handler(['run.js', '${user_config.token}'])) }), { source: 'claude-code' }).plugin)).not.toHaveProperty('blockedHandlers')
    const plain = scanPlugin(tree({ '.claude-plugin/plugin.json': OTHER, 'hooks/hooks.json': hooks(handler(['${CLAUDE_PLUGIN_ROOT}/run.js'])) }), { source: 'claude-code' }).plugin
    expect(hooksOf(plain)).not.toHaveProperty('blockedHandlers')
    expect(gapsOf(plain)).toEqual([])
  })

  it('leaves the MCP server of the same plugin as it was', () => {
    const plugin = scanPlugin(tree({ '.claude-plugin/plugin.json': OTHER, 'hooks/hooks.json': hooks(handler(['${user_config.token}'])), '.mcp.json': JSON.stringify({ mcpServers: { ok: { command: 'node', args: ['s.js'] } } }) }), { source: 'claude-code' }).plugin
    expect(plugin.components.find(component => component.kind === 'mcp')).not.toHaveProperty('notStarted')
  })
})

describe('a source that is itself a marketplace', () => {
  it('is a marketplace, not a plugin, and can be opened as one', () => {
    const root = tree({ '.claude-plugin/marketplace.json': JSON.stringify({ name: 'm', owner: { name: 'o' }, plugins: [{ name: 'x', source: './plugins/x' }] }), 'plugins/x/skills/a/SKILL.md': skill('a') })
    expect(scanRoot(root, 'claude-code').components).toEqual([])
    expect(isMarketplaceOnly(root, 0)).toBe(true)
    expect(isMarketplaceOnly(tree({ 'README.md': '#' }), 0)).toBe(false)
    const sha = 'a'.repeat(40)
    for (const input of ['acme/repo', 'https://github.com/acme/repo/tree/main/sub', 'https://git.example.com/x/y.git', 'npm:@acme/pkg']) {
      const spec = parseRemoteInput(input)
      expect(parseRemoteInput(inputOfSpec(spec, spec.kind === 'npm' ? '1.0.0' : sha)!)).toMatchObject({ kind: spec.kind, ...(spec.kind === 'git' ? { url: spec.url, sha, ...(spec.subpath !== undefined ? { subpath: spec.subpath } : {}) } : {}) })
    }
  })
})
