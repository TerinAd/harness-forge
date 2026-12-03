import { execFileSync } from 'node:child_process'
import type * as Fs from 'node:fs'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseRemoteInput, type GitSpec } from '@kirkchinese/harness-forge-core'

/**
 * DSH runs Harness Forge inside Electron, whose recursive `rmSync` refuses a directory holding a read-only
 * file with `EPERM`, where a plain Node clears the attribute itself and succeeds. Git writes the pack files
 * of a checkout read-only, so this is the shape the fetcher meets. The mock below makes plain Node behave
 * like Electron, so a removal that does not clear the attribute first fails here too.
 */
const refuseReadOnly: { on: boolean } = { on: true }

/** Whether any file at or under `path` carries the read-only attribute; a link is not followed, as `rmSync` does not. */
function holdsReadOnly(path: string): boolean {
  let stat: Fs.Stats
  try {
    stat = lstatSync(path)
  } catch {
    return false
  }
  if (stat.isSymbolicLink()) return false
  if (stat.isDirectory()) {
    let entries: string[]
    try {
      entries = readdirSync(path)
    } catch {
      return false
    }
    return entries.some(entry => holdsReadOnly(join(path, entry)))
  }
  return (stat.mode & 0o200) === 0
}

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>()
  return {
    ...fs,
    rmSync: ((path: Fs.PathLike, options?: Fs.RmOptions) => {
      if (refuseReadOnly.on && options?.recursive === true && holdsReadOnly(String(path))) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rm '${String(path)}'`), { code: 'EPERM', path: String(path) })
      }
      return (fs.rmSync as (path: Fs.PathLike, options?: Fs.RmOptions) => void)(path, options)
    }) as typeof fs.rmSync,
  }
})

const { RemoteFetcher } = await import('../src/forge/remote/fetch.js')
const { HarnessForge } = await import('../src/forge/service.js')
const { removePluginData } = await import('../src/shared/plugin-environment.js')
const { makeWritable, removeTree } = await import('../src/shared/remove-tree.js')

const temporary: string[] = []
function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-forge-readonly-'))
  temporary.push(root)
  return root
}
const forges: Array<{ dispose(): Promise<void> }> = []
afterEach(async () => {
  for (const forge of forges.splice(0)) await forge.dispose()
  refuseReadOnly.on = false
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true })
  refuseReadOnly.on = true
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=T', ...args], { cwd, encoding: 'utf8' }).trim()
}

/** A repository of `files`, whose checkout git writes with read-only pack files. */
function repo(files: Record<string, string>): { url: string; sha: string } {
  const dir = tempRoot()
  git(dir, 'init', '-q', '-b', 'main')
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  git(dir, 'add', '.')
  git(dir, 'commit', '-qm', 'initial')
  return { url: pathToFileURL(dir).href, sha: git(dir, 'rev-parse', 'HEAD') }
}

const SKILL = '---\nname: one\ndescription: One skill\n---\n\nONE-BODY\n'

describe('the git fetcher where removing a read-only file is EPERM', { timeout: 60_000 }, () => {
  it('checks out a repository whose pack files git wrote read-only', async () => {
    const source = repo({ '.claude-plugin/plugin.json': '{"name":"demo"}', 'skills/one/SKILL.md': SKILL })
    const fetcher = new RemoteFetcher(tempRoot())
    const { dir, sha } = await fetcher.checkout(parseRemoteInput(source.url) as GitSpec)
    expect(sha).toBe(source.sha)
    // No repository is left: `.git` holds only the table of the checkout's links.
    expect(existsSync(join(dir, '.git', 'HEAD'))).toBe(false)
    expect(readdirSync(join(dir, '.git'))).toEqual(['harness-forge-links.json'])
    expect(existsSync(join(dir, 'skills/one/SKILL.md'))).toBe(true)
  })

  it('keeps no read-only file in the cache after a checkout', async () => {
    const source = repo({ 'a.txt': 'a' })
    const root = tempRoot()
    await new RemoteFetcher(root).checkout(parseRemoteInput(source.url) as GitSpec)
    expect(holdsReadOnly(join(root, 'cache'))).toBe(false)
  })
})

/** A file git would leave: read-only. */
function readOnlyFile(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, 'pack')
  chmodSync(path, 0o444)
}

describe('removing folders where a read-only file is EPERM', { timeout: 60_000 }, () => {
  it('sweeps what a failed fetch left in the cache before Get plugins opens a source', async () => {
    const source = repo({ '.claude-plugin/plugin.json': '{"name":"demo"}', 'skills/one/SKILL.md': SKILL })
    const root = tempRoot()
    const forge = new HarnessForge({ get: () => undefined } as never, join(root, 'state.json'), join(root, 'data'), {})
    forges.push(forge)
    await forge.start()
    // What 0.6.1 left after this error: the temporary checkout's .git, holding only git's read-only pack file.
    const leftover = join(root, 'data', 'remote', 'cache', 'git', '0123456789abcdef01234567', '.tmp-b2cc4d147859')
    readOnlyFile(join(leftover, '.git', 'objects', 'pack', 'pack-1.pack'))
    expect((await forge.remote.open(source.url)).kind).toBe('plugin')
    expect(existsSync(leftover)).toBe(false)
  })

  it("removes a plugin's data folder that holds read-only files, such as a git clone of its own", () => {
    const data = join(tempRoot(), 'data')
    readOnlyFile(join(data, 'clone', '.git', 'objects', 'pack', 'pack-1.pack'))
    removePluginData(data)
    expect(existsSync(data)).toBe(false)
  })

  it('never follows a link out of the folder it clears, and adds only the owner write bit', () => {
    const root = tempRoot()
    const outside = join(root, 'outside')
    readOnlyFile(join(outside, 'secret.txt'))
    if (process.platform !== 'win32') chmodSync(outside, 0o750)
    const tree = join(root, 'tree')
    readOnlyFile(join(tree, 'pack.pack'))
    symlinkSync(outside, join(tree, 'link'), 'dir')
    if (process.platform !== 'win32') {
      chmodSync(join(tree, 'pack.pack'), 0o440)
      makeWritable(tree)
      // Group and others keep what they had.
      expect(statSync(join(tree, 'pack.pack')).mode & 0o777).toBe(0o640)
    }
    removeTree(tree)
    expect(existsSync(tree)).toBe(false)
    // What the link leads to is not touched: still there, still read-only.
    expect(existsSync(join(outside, 'secret.txt'))).toBe(true)
    expect(statSync(join(outside, 'secret.txt')).mode & 0o200).toBe(0)
    if (process.platform !== 'win32') expect(statSync(outside).mode & 0o777).toBe(0o750)
  })
})
