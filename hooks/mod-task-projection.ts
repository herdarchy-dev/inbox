import { createTaskProjection, taskTreeHandoffFromExport, writeProjectionAtomically } from './task-projection'
import { modTaskTreeExport } from './mod-task-tree-export'
import { withTaskTreeHandoff } from './mod-sessions'
import { isBlankLedger } from './ledger'
import type { ProjectionFiles, TaskTreeHandoff } from './task-projection'
import type { Run } from './gh'
import type { Session } from '../types'

const COMMAND_TIMEOUT_MS = 10_000

type ModProjectionFs = {
  exists(path: string): Promise<boolean>
  read(path: string): Promise<string>
  write(path: string, text: string): Promise<void>
  home(): Promise<string | undefined>
  handoff(): Promise<string | undefined>
  projection(): Promise<string | undefined>
  now(): Promise<number>
  log(text: string): void
}

/** Claude Code's engine has no rename or exclusive-create operation, so use its process runner for both. */
export async function modTaskProjection(fs: ModProjectionFs, run: Run) {
  const path = (await fs.projection()) ?? null
  const nonce = () => `${Date.now()}-${Math.random()}`
  const parent = (path: string) => {
    return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) || '/' : '.'
  }
  const command = async (argv: string[]) => {
    const result = await run(argv, { cwd: '/', timeoutMs: COMMAND_TIMEOUT_MS })
    if (result.code !== 0) throw new Error(result.stderr.trim() || `command failed: ${argv[0]}`)
  }
  const files: ProjectionFiles = {
    acquireLock: async path => {
      await command(['mkdir', '-p', '--', parent(path)])
      const lock = `${path}.lock`
      const result = await run(['mkdir', '--', lock], { cwd: '/', timeoutMs: COMMAND_TIMEOUT_MS })
      if (result.code === 0) return true
      if (await fs.exists(lock).catch(() => false)) return false
      throw new Error(result.stderr.trim() || 'could not acquire the task projection lock')
    },
    releaseLock: path => command(['rmdir', '--', `${path}.lock`]).catch(() => undefined),
    exists: path => fs.exists(path),
    read: async path => ((await fs.exists(path)) ? fs.read(path) : null),
    writeAtomic: (path, text) =>
      writeProjectionAtomically(path, text, {
        write: (temporary, contents) => fs.write(temporary, contents),
        rename: async (temporary, destination) => void (await command(['mv', '-f', '--', temporary, destination])),
        remove: temporary => command(['rm', '-f', '--', temporary]),
        nonce,
      }),
  }
  const exportTree = modTaskTreeExport({
    home: fs.home,
    now: fs.now,
    write: fs.write,
    run,
    nonce,
    log: fs.log,
  })
  const applyHandoff = async (
    sessionId: string,
    hasTasks: () => Promise<boolean>,
    hasImportedAsks: (sourceSessionId: string) => Promise<boolean>,
    writeHandoff: (handoff: TaskTreeHandoff) => Promise<unknown>,
  ) => {
    const trimmed = (await fs.handoff())?.trim()
    if (!trimmed) return
    try {
      if (!(await fs.exists(trimmed))) return
      const [text, now] = await Promise.all([fs.read(trimmed), fs.now()])
      const handoff = text ? taskTreeHandoffFromExport(text, sessionId, now) : null
      if (!handoff) return
      const [isImported, isPopulated] = await Promise.all([hasImportedAsks(handoff.sourceSessionId), hasTasks()])
      const asks = isImported ? [] : handoff.asks
      const tree = isPopulated ? null : handoff.tree
      if (asks.length > 0 || tree) await writeHandoff({ ...handoff, tree, asks })
    } catch {}
  }
  return {
    enabled: path !== null,
    ...createTaskProjection(files, path),
    exportTree,
    exportSnapshot: (sessionId: string, session: Parameters<typeof exportTree>[2]) =>
      exportTree(sessionId, session, session),
    applyHandoff,
  }
}

export type ModTaskProjection = Awaited<ReturnType<typeof modTaskProjection>>

/**
 * Applies the startup snapshot to the fresh Claude session through its normal save path. Returns whether the ledger
 * was blank before, since carried asks are not a sign that this conversation's own turns were read.
 */
export async function applyModTaskHandoff(
  projection: ModTaskProjection | null,
  sessionId: string,
  isLoading: () => boolean,
  readSession: () => Promise<Session>,
  commit: (change: (session: Session) => Session) => Promise<unknown>,
): Promise<boolean> {
  const wasBlank = isBlankLedger((await readSession()).ledger)
  await projection?.applyHandoff(
    sessionId,
    async () => !isLoading() || (await readSession()).taskTree.length > 0,
    async sourceSessionId => (await readSession()).askHandoffSources.includes(sourceSessionId),
    handoff => (isLoading() ? commit(session => withTaskTreeHandoff(session, handoff)) : Promise.resolve()),
  )
  return wasBlank
}
