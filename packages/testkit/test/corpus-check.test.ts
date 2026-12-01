import { describe, expect, it } from 'vitest'
import {
  changeGroup,
  CHECK_IDS,
  claudeForeignFile,
  compareHooks,
  componentDiff,
  groupChanges,
  partsOf,
  pathPattern,
  declaredPaths,
  DOCUMENTED_VARIABLES,
  droppedLinks,
  duplicateServers,
  EMPTY_DIGEST,
  environmentOf,
  hostToolMentions,
  EXAMPLES_PER_CHECK,
  firstNonJsonPath,
  foreignFiles,
  normalizePath,
  referencesDataDir,
  renderMarkdown,
  rootSkill,
  rootSkillNotLoaded,
  summarize,
  unknownVariables,
  variableRefs,
  zeroComponents,
  type ComponentLike,
  type Finding,
  type RuntimeTable,
} from '../../../scripts/corpus-check/checks.ts'

/** Forge's expansion as the check uses it, reduced to the two variable families these plugins name. */
const expand = (text: string): string => text
  .replace(/\$\{(?:CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}/gu, '/root')
  .replace(/\$\{(?:CLAUDE_PLUGIN_DATA|PLUGIN_DATA)\}/gu, '/data')

const server = (name: string, fields: Partial<ComponentLike> = {}): ComponentLike => ({ id: `p:mcp:${name}`, kind: 'mcp', name, transport: 'stdio', ...fields })

describe('duplicate-server', () => {
  it('finds one server declared in two files (arxiv: mcp.json and .mcp.json)', () => {
    const drafts = duplicateServers({
      manifest: {},
      components: [
        server('arxiv', { path: 'mcp.json', command: 'uvx', args: ['arxiv-mcp-server'] }),
        server('arxiv-203dd837', { declaredName: 'arxiv', path: '.mcp.json', command: 'uvx', args: ['arxiv-mcp-server'] }),
      ],
    }, expand)
    expect(drafts).toHaveLength(1)
    expect(drafts[0]).toMatchObject({ kind: 'same-name', file: 'mcp.json, .mcp.json' })
  })

  it('finds two names that launch the same thing once their variables are expanded', () => {
    const drafts = duplicateServers({
      manifest: {},
      components: [
        server('devtools', { command: 'npx', args: ['--prefix', '${CLAUDE_PLUGIN_DATA}', 'pkg'] }),
        server('devtools-portable', { command: 'npx', args: ['--prefix', '${PLUGIN_DATA}', 'pkg'] }),
        server('remote', { transport: 'streamable-http', url: 'https://example.com/mcp' }),
      ],
    }, expand)
    expect(drafts.map(draft => draft.kind)).toEqual(['same-launch'])
  })

  it('leaves distinct servers alone', () => {
    expect(duplicateServers({ manifest: {}, components: [server('a', { command: 'a' }), server('b', { command: 'b' })] }, expand)).toEqual([])
  })
})

describe('foreign-file', () => {
  it('reads a manifest path as Claude Code does', () => {
    expect(normalizePath('./skills/')).toBe('skills')
    expect(normalizePath('.')).toBe('')
    expect(declaredPaths(['./a/', { inline: true }, 'b'])).toEqual(['a', 'b'])
    expect(declaredPaths(undefined)).toEqual([])
  })

  it('flags an mcp.json a Claude Code plugin ships for other harnesses', () => {
    const reason = claudeForeignFile(server('arxiv', { path: 'mcp.json' }), {})
    expect(reason?.kind).toBe('mcp-file')
    expect(claudeForeignFile(server('arxiv', { path: '.mcp.json' }), {})).toBeUndefined()
    // The manifest's inline map (the scanner labels it plugin.json) and a file it names.
    expect(claudeForeignFile(server('a', { path: 'plugin.json' }), { mcpServers: { a: {} } })).toBeUndefined()
    expect(claudeForeignFile(server('a', { path: '.claude-plugin/plugin.json' }), { mcpServers: { a: {} } })).toBeUndefined()
    expect(claudeForeignFile(server('a', { path: '.claude-plugin/plugin.json' }), {})?.kind).toBe('mcp-file')
    expect(claudeForeignFile(server('a', { path: 'config/mcp.json' }), { mcpServers: './config/mcp.json' })).toBeUndefined()
  })

  it('reads skills as <dir>/SKILL.md only, and only the listed ones for a marketplace-root entry', () => {
    const skill = (path: string): ComponentLike => ({ id: `p:skill:${path}`, kind: 'skill', name: path, path })
    expect(claudeForeignFile(skill('skills/pdf/SKILL.md'), {})).toBeUndefined()
    expect(claudeForeignFile(skill('SKILL.md'), {})).toBeUndefined()
    expect(claudeForeignFile(skill('skills/pdf/FORMS.md'), { skills: ['./skills/pdf'] })?.kind).toBe('skill-flat-md')
    const listed = { skills: ['./skills/xlsx'] }
    expect(claudeForeignFile(skill('skills/xlsx/SKILL.md'), listed, { skillsReplaceDefault: true })).toBeUndefined()
    expect(claudeForeignFile(skill('skills/docx/SKILL.md'), listed, { skillsReplaceDefault: true })?.kind).toBe('skill-not-listed')
    expect(claudeForeignFile(skill('skills/docx/SKILL.md'), listed)).toBeUndefined()
  })

  it('knows which keys replace their default folder', () => {
    const command = (path: string): ComponentLike => ({ id: 'p:command:x', kind: 'command', name: 'x', path })
    expect(claudeForeignFile(command('commands/x.md'), {})).toBeUndefined()
    expect(claudeForeignFile(command('commands/x.md'), { commands: ['./extras/'] })?.kind).toBe('command-file')
    const monitor = (path: string): ComponentLike => ({ id: 'p:ui:m', kind: 'ui', name: 'm', surface: 'monitor', path })
    expect(claudeForeignFile(monitor('monitors/monitors.json'), {})).toBeUndefined()
    expect(claudeForeignFile(monitor('monitors/other.json'), {})?.kind).toBe('monitor-file')
    expect(claudeForeignFile({ id: 'p:hooks:inline', kind: 'hooks', name: 'inline' }, { hooks: { Stop: [] } })).toBeUndefined()
    expect(claudeForeignFile({ id: 'p:hooks:x', kind: 'hooks', name: 'x', path: 'hooks/other.json' }, {})?.kind).toBe('hooks-file')
  })

  it('judges only the dialects whose file set is encoded', () => {
    const plugin = { manifest: {}, components: [server('arxiv', { path: 'mcp.json' })] }
    expect(foreignFiles(plugin, 'claude-code')).toHaveLength(1)
    expect(foreignFiles(plugin, 'codex')).toEqual([])
  })
})

describe('unknown-variable', () => {
  it('parses references with defaults and user_config keys', () => {
    expect(variableRefs('${A} ${B:-x} ${user_config.token} $C ${1}')).toEqual([
      { name: 'A', fallback: false },
      { name: 'B', fallback: true },
      { name: 'user_config.token', fallback: false },
    ])
  })

  it('judges each reference against the runtime table of the part\'s harness', () => {
    // Forge's expansion here resolves the Claude path variables and leaves `${user_config.*}` as written.
    const forge = (text: string): string => text.replace(/\$\{(?:CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA|CLAUDE_PROJECT_DIR)\}/gu, '/x')
    const drafts = unknownVariables([
      { file: 'mcp.json', part: 'p:mcp:a', kind: 'mcp-stdio', field: 'args', text: '--prefix ${PLUGIN_DATA}' },
      { file: '.mcp.json', part: 'p:mcp:b', kind: 'mcp-stdio', field: 'args', text: '${CLAUDE_PLUGIN_ROOT}/s ${user_config.token} ${user_config.missing}' },
      { file: '.mcp.json', part: 'p:mcp:b', kind: 'mcp-stdio', field: 'env', text: '${HOME} ${HOME}' },
    ], 'claude-code', DOCUMENTED_VARIABLES, { userConfig: { token: {} } }, forge)
    const kinds = drafts.map(draft => `${draft.kind}:${draft.severity}`).sort()
    expect(kinds).toEqual(['env:info', 'forge-leaves-literal:fail', 'forge-leaves-literal:fail', 'other-dialect:fail', 'user-config-undeclared:fail'])
    expect(drafts.find(draft => draft.kind === 'env')?.detail).toContain('(2×)')
  })

  it('takes a channel\'s userConfig as declared for its server (manifest-reference.md#channels; sym-mesh-channel)', () => {
    const texts = [{ file: '.mcp.json', part: 'p:mcp:claude-sym-mesh', kind: 'mcp-stdio' as const, field: 'env', text: '${user_config.relay_url}' }]
    const manifest = { channels: [{ server: 'claude-sym-mesh', userConfig: { relay_url: { type: 'string' } } }] }
    // Forge's runtime substitutes saved options; the check judges only the declaration.
    const forge = (text: string): string => text.replace(/\$\{user_config\.[A-Za-z0-9_]+\}/gu, 'value')
    expect(unknownVariables(texts, 'claude-code', DOCUMENTED_VARIABLES, manifest, forge).filter(draft => draft.severity === 'fail')).toEqual([])
    expect(unknownVariables(texts, 'claude-code', DOCUMENTED_VARIABLES, {}, forge).map(draft => draft.kind)).toContain('user-config-undeclared')
  })

  it('knows a harness that expands only some fields and reads no environment (Agent Plugins)', () => {
    const drafts = unknownVariables([
      { part: 'p:mcp:a', kind: 'mcp-stdio', field: 'command', text: '${PLUGIN_ROOT}/bin/server' },
      { part: 'p:mcp:a', kind: 'mcp-stdio', field: 'args', text: '${PLUGIN_DATA} ${HOME}' },
    ], 'agent-plugins', DOCUMENTED_VARIABLES, {}, text => text.replace('${PLUGIN_DATA}', '/data'))
    expect(drafts.map(draft => draft.kind).sort()).toEqual(['field-not-expanded', 'kept-literal'])
    expect(environmentOf('agent-skills')).toBe('claude-code')
  })

  it('reports a variable the harness resolves that Forge leaves as written', () => {
    const drafts = unknownVariables([{ part: 'p:mcp:a', kind: 'mcp-stdio', field: 'args', text: '${CLAUDE_PROJECT_DIR}' }], 'claude-code', DOCUMENTED_VARIABLES, {}, text => text)
    expect(drafts.map(draft => draft.kind)).toEqual(['forge-leaves-literal'])
  })
})

describe('scan-runtime-agree', () => {
  const table = (entries: Record<string, Array<{ type: string; reason?: string }>>): RuntimeTable =>
    new Map(Object.entries(entries).map(([event, handlers]) => [event, [{ handlers }]]))

  it('agrees when both read the same events and handler types', () => {
    expect(compareHooks({ events: ['Stop'], handlerTypes: ['command'] }, table({ Stop: [{ type: 'command' }] }))).toEqual([])
  })

  it('reports events and handler types only one side sees', () => {
    const drafts = compareHooks({ events: ['PreToolUse', 'Stop'], handlerTypes: ['command', 'prompt'] }, table({ Stop: [{ type: 'command' }, { type: 'invalid', reason: 'prompt handler has no "prompt"' }] }))
    expect(drafts.map(draft => draft.kind)).toEqual(['hook-events', 'hook-handler-type'])
    expect(drafts[1]?.detail).toContain('prompt handler has no "prompt"')
  })
})

describe('lossless-json', () => {
  it('names the first value that does not survive JSON', () => {
    expect(firstNonJsonPath({ a: [1, 'x', null, { b: true }] })).toBeUndefined()
    expect(firstNonJsonPath({ a: { b: undefined } })).toBe('$.a.b (undefined)')
    expect(firstNonJsonPath({ n: Number.NaN })).toBe('$.n (NaN)')
    expect(firstNonJsonPath({ m: new Map() })).toBe('$.m (Map)')
    const cycle: Record<string, unknown> = {}
    cycle['self'] = cycle
    expect(firstNonJsonPath(cycle)).toBe('$.self (cycle)')
    // A shared, non-cyclic object is fine.
    const shared = { x: 1 }
    expect(firstNonJsonPath({ a: shared, b: shared })).toBeUndefined()
  })
})

describe('data-dir-ready', () => {
  it('sees the data directory in any launch field, in either spelling', () => {
    const data = ['CLAUDE_PLUGIN_DATA', 'PLUGIN_DATA']
    expect(referencesDataDir(server('a', { args: ['--prefix', '${CLAUDE_PLUGIN_DATA}'] }), data)).toBe(true)
    expect(referencesDataDir(server('a', { env: { CACHE: '${PLUGIN_DATA}/cache' } }), data)).toBe(true)
    expect(referencesDataDir(server('a', { args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] }), data)).toBe(false)
    // Only what the harness resolves: Claude Code leaves `${PLUGIN_DATA}` alone.
    expect(referencesDataDir(server('a', { args: ['${PLUGIN_DATA}'] }), data, DOCUMENTED_VARIABLES['claude-code']?.['mcp-stdio'])).toBe(false)
  })
})

describe('zero-components and root-skill', () => {
  const skill = (path: string): ComponentLike => ({ id: `p:skill:${path}`, kind: 'skill', name: path, path })

  it('fails a plugin read as nothing and notes one whose digest hashed no file', () => {
    expect(zeroComponents({ manifest: {}, components: [] }).map(draft => [draft.kind, draft.severity])).toEqual([['no-components', 'fail']])
    expect(zeroComponents({ manifest: {}, components: [server('a')], fingerprint: { contentDigest: EMPTY_DIGEST } }).map(draft => draft.severity)).toEqual(['info'])
    expect(zeroComponents({ manifest: {}, components: [skill('SKILL.md')], fingerprint: { contentDigest: 'ab' } })).toEqual([])
  })

  it('notes a plugin with nothing its harness loads as empty-plugin, with the reason, and fails one whose loadable files Forge missed', () => {
    const empty = zeroComponents({ manifest: {}, components: [] }, false, { loadable: [], notes: ['skills/ holds loose .md files; a skill is a <name>/SKILL.md folder'] })
    expect(empty.map(draft => [draft.kind, draft.severity, draft.detail])).toEqual([['empty-plugin', 'info', 'nothing the harness loads: skills/ holds loose .md files; a skill is a <name>/SKILL.md folder']])
    expect(zeroComponents({ manifest: {}, components: [] }, false, { loadable: [], notes: [] })[0]?.detail).toContain('README')
    const missed = zeroComponents({ manifest: {}, components: [] }, false, { loadable: ['SKILL.md'], notes: [] })
    expect(missed.map(draft => [draft.kind, draft.severity])).toEqual([['no-components', 'fail']])
    expect(missed[0]?.detail).toContain('would load SKILL.md')
  })

  it('notes a source that is a marketplace as nested-marketplace, not a plugin read as nothing', () => {
    expect(zeroComponents({ manifest: {}, components: [] }, true).map(draft => [draft.check, draft.severity])).toEqual([['nested-marketplace', 'info']])
    expect(zeroComponents({ manifest: {}, components: [skill('skills/a/SKILL.md')] }, true)).toEqual([])
  })

  it('fails a root SKILL.md no skill reads', () => {
    expect(rootSkill(true, []).map(draft => draft.kind)).toEqual(['no-skill'])
    expect(rootSkill(true, [skill('SKILL.md')])).toEqual([])
    expect(rootSkill(true, [skill('skills/a/SKILL.md')]).map(draft => [draft.kind, draft.severity])).toEqual([['root-ignored', 'info']])
    expect(rootSkill(false, [])).toEqual([])
  })

  it('notes a root SKILL.md the harness itself does not load, with the reason (portfolio-review, aomi-build as Codex)', () => {
    const none = { skillsFolder: false, skillsKey: false }
    expect(rootSkillNotLoaded('claude-code', none)).toBeUndefined()
    expect(rootSkillNotLoaded('agent-skills', { skillsFolder: true, skillsKey: false })).toBeUndefined()
    expect(rootSkillNotLoaded('claude-code', { skillsFolder: false, skillsKey: true })).toContain('declares skills')
    expect(rootSkillNotLoaded('claude-code', { skillsFolder: true, skillsKey: false })).toContain('skills/ folder')
    expect(rootSkillNotLoaded('codex', none)).toContain('loader.rs')
    expect(rootSkill(true, [], rootSkillNotLoaded('codex', none)).map(draft => [draft.kind, draft.severity])).toEqual([['not-loaded', 'info']])
  })
})

describe('dropped-link', () => {
  it('fails a link inside the plugin that the copy left out, and notes one leading outside', () => {
    const drafts = droppedLinks([{ path: 'skills/x/SKILL.md', inside: true }, { path: 'shared', inside: false }])
    expect(drafts.map(draft => [draft.kind, draft.severity])).toEqual([['inside-link', 'fail'], ['outside-link', 'info']])
  })
})

describe('host-tool-mention', () => {
  const vocabulary = { dsh: new Set(['web_fetch', 'Bash']), otherHarness: new Set(['TodoWrite', 'create_spaces_artifact']), servers: new Set<string>(), own: new Set(['make_deck']) }

  it('reports tool-shaped names a skill tells the model to call, by kind, and is never a failure', () => {
    const drafts = hostToolMentions([{ path: 'skills/deck/SKILL.md', body: [
      'Call `create_spaces_artifact` to publish, then use `TodoWrite`.',
      'Use `web_fetch` and `Bash`, or the `make_deck` skill.',
      'Call `fetch_report_data` twice; call `fetch_report_data()` again.',
      'The `file_path` argument is a path.',
      '```',
      'call `inside_code_block`',
      '```',
    ].join('\n') }], vocabulary)
    expect(drafts.map(draft => [draft.detail.split(' ')[0], draft.kind]).sort()).toEqual([
      ['`TodoWrite`', 'other-harness-tool'],
      ['`create_spaces_artifact`', 'other-harness-tool'],
      ['`fetch_report_data`', 'unknown-tool'],
    ])
    expect(drafts.every(draft => draft.severity === 'info')).toBe(true)
    expect(drafts.find(draft => draft.detail.startsWith('`fetch_report_data`'))?.detail).toContain('(2×)')
  })

  it('counts a foreign tool name DSH maps to one of its own as available, not as another harness\'s', () => {
    const drafts = hostToolMentions([{ body: 'Use `AskUserQuestion` to ask, then call `TodoWrite`.' }], {
      ...vocabulary,
      otherHarness: new Set(['AskUserQuestion', 'TodoWrite']),
      mapped: name => name === 'AskUserQuestion',
    })
    expect(drafts.map(draft => draft.detail.split(' ')[0])).toEqual(['`TodoWrite`'])
  })

  it('leaves the tools of the plugin\'s own servers alone and hedges when it has servers', () => {
    const drafts = hostToolMentions([{ body: 'Call `mcp__plugin_x_drawio__create`, then call `export_png`.' }], { ...vocabulary, servers: new Set(['drawio']) })
    expect(drafts.map(draft => draft.kind)).toEqual(['unknown-with-mcp'])
  })
})

describe('host-tool-mention precision and summary', () => {
  const vocabulary = { dsh: new Set(['web_fetch']), otherHarness: new Set(['TodoWrite', 'create_spaces_artifact']), servers: new Set<string>(), own: new Set<string>() }
  const names = (drafts: ReadonlyArray<{ readonly tools?: readonly string[] }>): string[] => drafts.flatMap(draft => [...(draft.tools ?? [])]).sort()

  it('skips a snake_case name after "use" or "run", which is as likely an option or a parameter', () => {
    const drafts = hostToolMentions([{ body: 'Use `max_results` to cap the list. Run `output_path` last.' }], vocabulary)
    expect(drafts).toEqual([])
  })

  it('still reports a snake_case name after "call", "invoke" or before "tool", and a listed name after any verb', () => {
    const drafts = hostToolMentions([{ body: [
      'Call `fetch_report_data` first, invoke `list_rows`, and the `send_digest` tool mails it.',
      'Use `create_spaces_artifact` or run `TodoWrite` to track it.',
    ].join('\n') }], vocabulary)
    expect(names(drafts)).toEqual(['TodoWrite', 'create_spaces_artifact', 'fetch_report_data', 'list_rows', 'send_digest'])
    expect(drafts.filter(draft => draft.kind === 'other-harness-tool').map(draft => draft.tools?.[0]).sort()).toEqual(['TodoWrite', 'create_spaces_artifact'])
  })

  it('makes one "unverified" finding of a plugin with MCP servers, with every name in tools, and keeps listed names apart', () => {
    const drafts = hostToolMentions([{ path: 'skills/a/SKILL.md', body: 'Call `list_pages`, call `take_snapshot`, call `new_page` and call `create_spaces_artifact`.' }], { ...vocabulary, servers: new Set(['browser']) })
    expect(drafts.map(draft => draft.kind).sort()).toEqual(['other-harness-tool', 'unknown-with-mcp'])
    const unverified = drafts.find(draft => draft.kind === 'unknown-with-mcp')
    expect(unverified?.tools).toEqual(['list_pages', 'take_snapshot', 'new_page'])
    expect(unverified?.detail).toContain('3 unverified tool names')
  })

  it('summarises by kind and tool name, and keeps other-harness findings listed per plugin', () => {
    const finding = (plugin: string, kind: string, tool: string): Finding => ({ check: 'host-tool-mention', severity: 'info', plugin, dialect: 'codex', kind, detail: `\`${tool}\``, tools: [tool] })
    const findings: Finding[] = [
      finding('m!a', 'other-harness-tool', 'create_spaces_artifact'),
      finding('m!b', 'other-harness-tool', 'create_spaces_artifact'),
      finding('m!c', 'unknown-tool', 'shared_helper'),
      finding('m!d', 'unknown-tool', 'shared_helper'),
      finding('m!e', 'unknown-tool', 'shared_helper'),
      finding('m!e', 'unknown-tool', 'rare_helper'),
    ]
    const check = summarize(findings).find(item => item.id === 'host-tool-mention')
    expect(check?.tools).toEqual([
      { kind: 'other-harness-tool', tool: 'create_spaces_artifact', plugins: 2 },
      { kind: 'unknown-tool', tool: 'shared_helper', plugins: 3 },
      { kind: 'unknown-tool', tool: 'rare_helper', plugins: 1 },
    ])
    expect(check?.examples.map(example => example.plugin)).toEqual(['m!a', 'm!b'])
    const many = Array.from({ length: 60 }, (_, index) => finding(`m!p${index}`, 'other-harness-tool', 'create_spaces_artifact'))
    expect(summarize(many).find(item => item.id === 'host-tool-mention')?.examples).toHaveLength(60)
    const markdown = renderMarkdown({ meta: {}, sources: [], summary: summarize(findings), environment: [] })
    expect(markdown).toContain('| other-harness-tool | `create_spaces_artifact` | 2 |')
    expect(markdown).toContain('| unknown-tool | `shared_helper` | 3 |')
    expect(markdown).not.toContain('m!c')
  })
})

describe('--compare', () => {
  const component = (kind: string, name: string, fields: Partial<ComponentLike> = {}): ComponentLike => ({ id: `p:${kind}:${name}`, kind, name, ...fields })

  it('reports nothing when both builds read the same parts', () => {
    const parts = [component('skill', 'a', { path: 'skills/a/SKILL.md' }), component('mcp', 'srv')]
    expect(componentDiff(parts, [...parts])).toBeUndefined()
  })

  it('lists added and removed parts and the MCP server count', () => {
    const change = componentDiff(
      [component('mcp', 'arxiv', { path: 'mcp.json' }), component('mcp', 'arxiv-203dd837', { declaredName: 'arxiv', path: '.mcp.json' }), component('hooks', 'hooks', { path: 'hooks/hooks.json' })],
      [component('mcp', 'arxiv', { path: '.mcp.json' }), component('command', 'go', { path: 'commands/go.md' })],
    )
    expect(change).toMatchObject({ mcpBefore: 2, mcpAfter: 1 })
    expect(change?.removed.map(part => part.key)).toEqual(['mcp:arxiv-203dd837', 'hooks:hooks'])
    expect(change?.added.map(part => part.key)).toEqual(['command:go'])
  })

  it('groups a dropped hash-suffixed duplicate apart from other losses', () => {
    const after = partsOf([component('mcp', 'arxiv')])
    expect(changeGroup('removed', { key: 'mcp:arxiv-203dd837', declaredName: 'arxiv', path: '.mcp.json' }, 'claude-code', after)).toBe('dropped duplicate MCP server (claude-code)')
    expect(changeGroup('removed', { key: 'mcp:other', path: 'mcp.json' }, 'claude-code', after)).toBe('removed mcp from mcp.json (claude-code)')
    expect(changeGroup('removed', { key: 'skill:forms', path: 'skills/pdf/FORMS.md' }, 'claude-code', after)).toBe('removed skill from skills/…/*.md (claude-code)')
    expect(pathPattern(undefined)).toBe('(inline)')
    expect(pathPattern('./skills/a/SKILL.md')).toBe('skills/…/SKILL.md')
    expect(pathPattern('hooks/hooks.json')).toBe('hooks/hooks.json')
  })

  it('ranks causes by plugins affected', () => {
    const before = partsOf([component('mcp', 'a'), component('mcp', 'a-0123abcd', { declaredName: 'a' })])
    const after = partsOf([component('mcp', 'a')])
    const change = { added: [], removed: [before[1]!], mcpBefore: 2, mcpAfter: 1 }
    const groups = groupChanges([
      { plugin: 'p1', dialect: 'claude-code', change, before, after },
      { plugin: 'p2', dialect: 'claude-code', change, before, after },
      { plugin: 'p3', dialect: 'codex', change: { added: [{ key: 'skill:x', path: 'skills/x/SKILL.md' }], removed: [], mcpBefore: 0, mcpAfter: 0 }, before: [], after: [] },
    ])
    expect(groups.map(group => [group.group, group.plugins])).toEqual([['dropped duplicate MCP server (claude-code)', 2], ['added skill from skills/…/SKILL.md (codex)', 1]])
  })
})

describe('report', () => {
  const finding = (check: Finding['check'], plugin: string, kind: string, severity: Finding['severity'] = 'fail'): Finding => ({ check, plugin, kind, severity, dialect: 'claude-code', detail: `${kind} in ${plugin}` })

  it('counts plugins per check and ranks kinds by plugins affected', () => {
    const findings = [
      finding('foreign-file', 'a', 'mcp-file'),
      finding('foreign-file', 'a', 'skill-flat-md'),
      finding('foreign-file', 'b', 'skill-flat-md'),
      finding('unknown-variable', 'a', 'env', 'info'),
    ]
    const summary = summarize(findings)
    expect(summary.map(check => check.id)).toEqual([...CHECK_IDS])
    const foreign = summary.find(check => check.id === 'foreign-file')
    expect(foreign).toMatchObject({ pluginsFailing: 2, failing: 3, info: 0 })
    expect(foreign?.kinds.map(kind => kind.kind)).toEqual(['skill-flat-md', 'mcp-file'])
    expect(summary.find(check => check.id === 'unknown-variable')).toMatchObject({ pluginsFailing: 0, info: 1 })
  })

  it('keeps at most EXAMPLES_PER_CHECK examples and renders Markdown without breaking tables', () => {
    const many = Array.from({ length: EXAMPLES_PER_CHECK + 5 }, (_, index) => finding('scan-error', `p${index}`, 'scan'))
    const summary = summarize(many)
    expect(summary.find(check => check.id === 'scan-error')?.examples).toHaveLength(EXAMPLES_PER_CHECK)
    const markdown = renderMarkdown({ meta: { commit: 'abc' }, sources: [{ label: 'a|b', sha: '0123456789abcdef' }], summary, environment: [] })
    expect(markdown).toContain('a\\|b')
    expect(markdown).toContain('| `scan-error` | 15 | 15 | 0 |')
  })
})
