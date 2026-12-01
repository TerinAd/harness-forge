import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Session } from '@deepseek-ai/dsh-session'
import { planPlugin, scanPlugin, type HookComponent, type ForeignPlugin } from '@kirkchinese/harness-forge-core'
import { mountKindOf } from '../src/forge/contract.js'
import { HookBroker, type HookObservation } from '../src/hooks/broker.js'
import { hookSource, readHookTable } from '../src/hooks/config.js'
import { createForeignShell } from '../src/hooks/shell.js'
import { itemOf } from '../src/workbench/overview.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** Records the label it is given, and the value of the option beside it, when it runs. */
const HOOK_SCRIPT = `
const fs = require('fs')
fs.appendFileSync(process.env.CLAUDE_PLUGIN_DATA + '/seen.jsonl', JSON.stringify({ label: process.argv[2], value: process.argv[3] }) + '\\n')
`

const DECLARED = { token: { type: 'string', title: 'T', description: 'T' } }

/** A PreToolUse file with one handler that uses the undeclared `missing` and one that uses the declared `token`. */
function plugin(userConfig: object | undefined = DECLARED): ForeignPlugin {
  const root = mkdtempSync(join(tmpdir(), 'hf-hook-undeclared-'))
  roots.push(root)
  mkdirSync(join(root, '.claude-plugin'), { recursive: true })
  mkdirSync(join(root, 'hooks'), { recursive: true })
  writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'p', ...(userConfig !== undefined ? { userConfig } : {}) }))
  writeFileSync(join(root, 'hook.js'), HOOK_SCRIPT)
  const handler = (label: string, option: string): object => ({ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/hook.js', label, `\${user_config.${option}}`] })
  writeFileSync(join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [handler('bad', 'missing'), handler('good', 'token')] }] } }))
  return scanPlugin(root, { source: 'claude-code' }).plugin
}

const hooksOf = (item: ForeignPlugin): HookComponent => item.components.find((component): component is HookComponent => component.kind === 'hooks')!

describe('a hooks file with one handler that uses an undeclared ${user_config.KEY}', () => {
  it('is still mounted: the file is not left out because of one handler', () => {
    const item = plugin()
    const action = planPlugin(item).actions.find(candidate => candidate.kind === 'mount-hooks')!
    expect(mountKindOf(action, hooksOf(item))).toBe('hooks')
  })

  it('reads Partly works in the overview, naming the option, with nothing waiting for configuration', () => {
    const part = itemOf(plugin(), undefined, [], undefined, { token: 'secret' }).parts.find(candidate => candidate.kind === 'hooks')
    expect(part).toMatchObject({ state: 'partial', reasons: [{ code: 'user-config-undeclared', detail: '${user_config.missing}' }] })
    expect(part?.portGap).toBeUndefined()
  })

  it('reads Works when the option is declared', () => {
    const part = itemOf(plugin({ ...DECLARED, missing: { type: 'string', title: 'M', description: 'M' } }), undefined, [], undefined, { token: 'secret', missing: 'x' }).parts.find(candidate => candidate.kind === 'hooks')
    expect(part).toMatchObject({ state: 'works', reasons: [] })
  })

  it('runs the handler that uses a declared option, and does not start the one that uses the undeclared option', async () => {
    const item = plugin()
    const component = hooksOf(item)
    const root = item.root
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const ctx = {
      fiber: { state: 2, parent: { fiber: { state: 2 } } },
      get: () => undefined,
      on(name: string, listener: (...args: unknown[]) => unknown) {
        listeners.set(name, [...listeners.get(name) ?? [], listener])
        return () => {}
      },
    }
    const observations: HookObservation[] = []
    const broker = new HookBroker(ctx as unknown as Context, {
      shell: createForeignShell(),
      dataRoot: join(root, 'data'),
      observe: (observation) => { observations.push(observation) },
      agentName: () => undefined,
      environment: () => ({}),
      permissionRules: () => ({ allow: [], deny: [], ask: [] }),
      hooksDisabled: () => false,
    })
    const stop = broker.install()
    try {
      broker.add(hookSource(component.id, item, root, readHookTable(component.configPath), 'plugin', { token: 'secret' }))
      const call = { name: 'pwsh', arguments: { command: 'ls' }, callId: 'call-1', agent: { session: Session.create('s' as never), options: { provider: 'p', model: 'm' }, inject: () => {}, steer: () => {}, followup: () => {}, cancel: () => {} }, signal: new AbortController().signal }
      await listeners.get('tools/pre-execute')?.[0]?.(call, async () => ({ kind: 'allow' }))
      await broker.drain()
    } finally {
      await stop()
    }
    const seenFile = join(root, 'seen.jsonl')
    expect(existsSync(seenFile)).toBe(true)
    expect(readFileSync(seenFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { label: string; value: string })).toEqual([{ label: 'good', value: 'secret' }])
    expect(observations.filter(observation => observation.ok)).toHaveLength(1)
    expect(observations.filter(observation => !observation.ok)).toEqual([expect.objectContaining({ componentId: component.id, detail: expect.stringContaining('${user_config.missing}') })])
  }, 30_000)
})
