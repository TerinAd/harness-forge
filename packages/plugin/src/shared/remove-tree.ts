/**
 * Removing a folder that holds read-only files.
 *
 * Git writes the pack files and loose objects of a repository read-only. Node's recursive `rmSync` removes them on
 * Linux and macOS, and on Windows in an official Node build; DSH's desktop app runs Harness Forge in Electron,
 * whose `rmSync` refuses a folder holding a read-only file on Windows with `EPERM`
 * (https://github.com/kirkchinese/harness-forge/issues/23). Clearing the attribute first removes the folder the same
 * way on every runtime.
 *
 * @module @kirkchinese/harness-forge
 */
import { chmodSync, lstatSync, readdirSync, rmSync, type RmOptions } from 'node:fs'
import { join } from 'node:path'

/**
 * Give the owner write access to `path` and to everything under it, so that nothing in it is read-only. Links are
 * left alone and never followed: these folders hold content from the network and from plugins, and a link in them
 * may lead anywhere (Node reports a Windows junction as a link too). Only the owner's write bit is added (and, for a
 * folder, the owner's read and search bits, to go into it), which on Windows is what clears the read-only
 * attribute; no one else's permissions change.
 */
export function makeWritable(path: string): void {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) return
  const writable = stat.mode | (stat.isDirectory() ? 0o700 : 0o200)
  if (writable !== stat.mode) {
    try {
      chmodSync(path, writable & 0o7777)
    } catch {
      // Gone, or not the owner's: the removal reports anything that matters.
    }
  }
  if (!stat.isDirectory()) return
  let entries: string[] = []
  try {
    entries = readdirSync(path)
  } catch {
    // Unreadable: the removal reports what is left.
  }
  for (const entry of entries) makeWritable(join(path, entry))
}

/** Remove `path` and everything under it, read-only files included (see {@link makeWritable}). */
export function removeTree(path: string, options: Pick<RmOptions, 'maxRetries'> = {}): void {
  makeWritable(path)
  rmSync(path, { recursive: true, force: true, ...options })
}
