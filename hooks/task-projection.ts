import { parseFeed } from './feed'
import type { Feed, FeedEntry } from './feed'
import { currentTaskText } from './task-text'
import { taskFactsAfterTreeUpdate } from './task-mismatches'
import { pruneFinishedTaskRoots } from './task-prune'
import { TASK_HISTORY_LIMIT, TASK_NODE_LIMIT } from './task-tree'
import type { Item, Session, TaskHistoryEvent, TaskNode, TaskOwner, TaskStatusMismatch, TaskTree } from '../types'

const TASK_PROJECTION_VERSION = 1

export type ProjectionFiles = {
  acquireLock(path: string, sessionId: string): Promise<boolean>
  releaseLock(path: string, sessionId: string): Promise<void>
  exists(path: string): Promise<boolean>
  read(path: string): Promise<string | null>
  writeAtomic(path: string, text: string): Promise<void>
}

type TaskTreeExportWarning = 'status-conflict'

type ExportedTaskNode = {
  id: string
  parent_id: string | null
  title: string
  status: TaskNode['status']
  created_at: string
  updated_at: string
  weight: number
  detail: string
  notes: string[]
  history: TaskHistoryEvent[]
  owner: TaskOwner | null
  pr: string | null
  issue: string | null
  warnings: TaskTreeExportWarning[]
}

type TaskTreeExport = {
  schema: 1
  session_id: string
  saved_at: string
  tasks: ExportedTaskNode[]
  asks: Item[]
}

export type TaskTreeHandoff = { sourceSessionId: string; tree: TaskTree | null; asks: Item[] }

type AtomicProjectionFiles = {
  mkdir?: (path: string) => Promise<void>
  write(path: string, text: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  remove(path: string): Promise<void>
  nonce(): string
}

/** Writes beside the destination, then renames into place so readers see either complete snapshot. */
export async function writeProjectionAtomically(path: string, text: string, files: AtomicProjectionFiles) {
  const temporary = `${path}.${files.nonce()}.tmp`
  try {
    await files.mkdir?.(path.slice(0, path.lastIndexOf('/')) || '/')
    await files.write(temporary, text)
    await files.rename(temporary, path)
  } catch (error) {
    await files.remove(temporary).catch(() => undefined)
    throw error
  }
}

export function taskTreeExport(
  sessionId: string,
  tree: TaskTree,
  mismatches: readonly TaskStatusMismatch[],
  savedAt: number,
  asks: readonly Item[] = [],
): TaskTreeExport {
  const warningKeys = new Map<string, Set<TaskTreeExportWarning>>()
  for (const mismatch of mismatches) {
    const keys = warningKeys.get(mismatch.taskId) ?? new Set<TaskTreeExportWarning>()
    keys.add('status-conflict')
    warningKeys.set(mismatch.taskId, keys)
  }

  return {
    schema: 1,
    session_id: sessionId,
    saved_at: new Date(savedAt).toISOString(),
    tasks: tree.map(task => ({
      id: task.id,
      parent_id: task.parentId,
      title: task.title,
      status: task.status,
      created_at: new Date(task.createdAt).toISOString(),
      updated_at: new Date(task.updatedAt).toISOString(),
      weight: task.weight,
      detail: task.detail,
      notes: [...task.notes],
      history: task.history.map(event => ({ ...event })),
      owner: task.links?.owner ? { ...task.links.owner } : null,
      pr: task.links?.pr ?? null,
      issue: task.links?.issue ?? null,
      warnings: [...(warningKeys.get(task.id) ?? [])],
    })),
    asks: asks.map(item => ({ ...item })),
  }
}

const VALID_TASK_STATUSES: readonly TaskNode['status'][] = ['working', 'queued', 'waits-on-other', 'done', 'dropped']
const VALID_HISTORY_KINDS: readonly TaskHistoryEvent['kind'][] = [
  'created',
  'updated',
  'moved',
  'completed',
  'detail',
  'note',
  'imported',
]

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return fallback
}

/** Restores open tasks from a previous session's exported snapshot while preserving timestamps and history. */
export function taskTreeFromExport(text: string, currentSessionId: string, now: number): TaskTree | null {
  try {
    const parsed = JSON.parse(text) as Partial<TaskTreeExport>
    if (parsed?.schema !== 1 || !Array.isArray(parsed.tasks)) return null
    if (typeof parsed.session_id === 'string' && parsed.session_id === currentSessionId) return null
    const rawTasks = (parsed.tasks as unknown[]).filter(
      (task): task is Partial<ExportedTaskNode> =>
        !!task &&
        typeof task === 'object' &&
        typeof (task as Partial<ExportedTaskNode>).id === 'string' &&
        (task as Partial<ExportedTaskNode>).id!.trim().length > 0 &&
        typeof (task as Partial<ExportedTaskNode>).title === 'string' &&
        (task as Partial<ExportedTaskNode>).title!.trim().length > 0 &&
        typeof (task as Partial<ExportedTaskNode>).status === 'string' &&
        VALID_TASK_STATUSES.includes((task as Partial<ExportedTaskNode>).status as TaskNode['status']) &&
        (task as Partial<ExportedTaskNode>).status !== 'done' &&
        (task as Partial<ExportedTaskNode>).status !== 'dropped',
    )
    const accepted: { id: string; raw: Partial<ExportedTaskNode> }[] = []
    const seen = new Set<string>()
    for (const raw of rawTasks) {
      if (accepted.length >= TASK_NODE_LIMIT) break
      const id = raw.id!.trim()
      if (seen.has(id)) continue
      seen.add(id)
      accepted.push({ id, raw })
    }
    const openIds = new Set(accepted.map(item => item.id))
    const parentById = new Map<string, string | null>()
    for (const { id, raw } of accepted) {
      const candidate = typeof raw.parent_id === 'string' ? raw.parent_id.trim() : ''
      parentById.set(id, candidate && openIds.has(candidate) && candidate !== id ? candidate : null)
    }
    const safeParent = (id: string): string | null => {
      const parent = parentById.get(id) ?? null
      if (!parent) return null
      const trail = new Set<string>([id])
      let current: string | null = parent
      while (current !== null) {
        if (trail.has(current)) return null
        trail.add(current)
        current = parentById.get(current) ?? null
      }
      return parent
    }
    const tree: TaskTree = accepted.map(({ id, raw }) => {
      const updatedAt = parseTimestamp(raw.updated_at, now)
      const createdAt = parseTimestamp(raw.created_at, updatedAt)
      const parentId = safeParent(id)
      const weight = typeof raw.weight === 'number' && Number.isFinite(raw.weight) && raw.weight >= 0.1 ? raw.weight : 1
      const detail = typeof raw.detail === 'string' ? raw.detail : ''
      const notes = Array.isArray(raw.notes) ? raw.notes.filter((note): note is string => typeof note === 'string') : []
      const history: TaskHistoryEvent[] = Array.isArray(raw.history)
        ? raw.history
            .filter(
              (event): event is TaskHistoryEvent =>
                !!event &&
                typeof event === 'object' &&
                Number.isFinite(event.at) &&
                typeof event.source === 'string' &&
                event.source.length > 0 &&
                VALID_HISTORY_KINDS.includes(event.kind),
            )
            .slice(-TASK_HISTORY_LIMIT)
        : [{ at: createdAt, source: 'handoff', kind: 'imported' }]
      const links: TaskNode['links'] = {}
      const ownerAgent = typeof raw.owner?.agent === 'string' ? raw.owner.agent.trim() : ''
      const ownerMachine = typeof raw.owner?.machine === 'string' ? raw.owner.machine.trim() : ''
      if (ownerAgent && ownerMachine) links.owner = { agent: ownerAgent, machine: ownerMachine }
      if (typeof raw.pr === 'string' && raw.pr.trim()) links.pr = raw.pr.trim()
      if (typeof raw.issue === 'string' && raw.issue.trim()) links.issue = raw.issue.trim()
      return {
        id,
        parentId,
        status: raw.status as TaskNode['status'],
        weight,
        title: raw.title!.trim(),
        detail,
        notes,
        createdAt,
        updatedAt,
        history: history.length > 0 ? history : [{ at: createdAt, source: 'handoff', kind: 'imported' }],
        ...(Object.keys(links).length > 0 ? { links } : {}),
      }
    })
    return tree.length > 0 ? tree : null
  } catch {
    return null
  }
}

/** Restores the tasks and complete open ask records from a previous session's snapshot. */
export function taskTreeHandoffFromExport(text: string, currentSessionId: string, now: number): TaskTreeHandoff | null {
  try {
    const parsed = JSON.parse(text) as Partial<TaskTreeExport>
    if (
      parsed?.schema !== 1 ||
      !Array.isArray(parsed.tasks) ||
      typeof parsed.session_id !== 'string' ||
      parsed.session_id === currentSessionId
    )
      return null
    const asks: Item[] = []
    const seen = new Set<string>()
    for (const ask of Array.isArray(parsed.asks) ? parsed.asks : []) {
      if (
        !ask ||
        typeof ask !== 'object' ||
        typeof ask.id !== 'string' ||
        !ask.id.trim() ||
        (ask.kind !== 'question' && ask.kind !== 'task') ||
        typeof ask.ask !== 'string' ||
        !ask.ask.trim() ||
        !Array.isArray(ask.options) ||
        !Array.isArray(ask.helps) ||
        !Number.isSafeInteger(ask.turn) ||
        seen.has(ask.id)
      )
        continue
      seen.add(ask.id)
      asks.push({ ...ask })
    }
    const tree = taskTreeFromExport(text, currentSessionId, now)
    return tree || asks.length > 0 ? { sourceSessionId: parsed.session_id, tree, asks } : null
  } catch {
    return null
  }
}

type ProjectionResult<S extends Session> =
  | { kind: 'disabled' }
  | { kind: 'written'; session: S; invalidReportPath: string | null }
  | { kind: 'conflict' }
  | { kind: 'failed'; reason: string; session: S; invalidReportPath: string | null }

const taskState = (status: TaskNode['status']): FeedEntry['state'] =>
  status === 'done' || status === 'dropped' ? 'done' : status === 'waits-on-other' ? 'blocked' : 'working'

/** One feed row for every open task, using the same current-text rule as Timeline. */
export function projectedTaskEntries(tree: TaskTree): FeedEntry[] {
  return tree.flatMap(task => {
    if (task.status === 'done' || task.status === 'dropped') return []
    const current = currentTaskText(task)
    return [
      {
        key: task.id,
        kind: 'task',
        state: taskState(task.status),
        title: task.title,
        detail: current?.text ?? '',
        at: current?.at ?? task.createdAt,
        ...(task.links?.owner ? { owner: { ...task.links.owner } } : {}),
      },
    ]
  })
}

const taskProjectionFeed = (tree: TaskTree, now: number): Feed => ({
  version: 1,
  source: 'meta-open-items',
  writtenAt: now,
  entries: projectedTaskEntries(tree),
  projected: true,
})

function importedStatus(state: FeedEntry['state']): TaskNode['status'] {
  return state === 'blocked' ? 'waits-on-other' : state === 'idle' ? 'working' : state
}

/** Merges hand-written entries without replacing saved status or non-empty current text. */
export function mergeProjectedTasks(tree: TaskTree, feed: Feed): TaskTree {
  let next = tree
  for (const entry of feed.entries) {
    const current = next.find(task => task.id === entry.key)
    if (current) {
      const fillText = currentTaskText(current) === null && entry.detail !== ''
      if ((!entry.owner || current.links?.owner) && !fillText) continue
      next = next.map(task =>
        task.id === current.id
          ? {
              ...task,
              ...(fillText
                ? {
                    detail: entry.detail,
                    updatedAt: Math.max(task.updatedAt, entry.at),
                    history: [
                      ...task.history.slice(-(TASK_HISTORY_LIMIT - 1)),
                      { at: entry.at, source: 'meta-open-items', kind: 'detail', detail: entry.detail },
                    ],
                  }
                : {}),
              links: { ...task.links, ...(entry.owner && !task.links?.owner ? { owner: { ...entry.owner } } : {}) },
            }
          : task,
      )
      continue
    }
    if (next.length >= TASK_NODE_LIMIT) throw new Error('the task tree is full; the projection import was not saved')
    next = [
      ...next,
      {
        id: entry.key,
        parentId: null,
        status: importedStatus(entry.state),
        weight: 1,
        title: entry.title,
        detail: entry.detail,
        notes: [],
        createdAt: entry.at,
        updatedAt: entry.at,
        history: [{ at: entry.at, source: 'meta-open-items', kind: 'imported', detail: entry.detail }],
        ...(entry.owner ? { links: { owner: { ...entry.owner } } } : {}),
      },
    ]
  }
  return next
}

function importedFeed(text: string): Feed | null {
  const parsed = parseFeed(text)
  return parsed?.source === 'meta-open-items' ? parsed : null
}

/** Serializes writes by path and holds the exclusive lock until release. */
export function createTaskProjection(files: ProjectionFiles, path: string | null) {
  const held = new Map<string, string>()
  const bySession = new Map<string, string>()
  const tails = new Map<string, Promise<unknown>>()

  const ordered = <T>(path: string, run: () => Promise<T>): Promise<T> => {
    const result = (tails.get(path) ?? Promise.resolve()).then(run)
    const tail = result.catch(() => undefined)
    tails.set(path, tail)
    void tail.then(() => {
      if (tails.get(path) === tail) tails.delete(path)
    })
    return result
  }

  const releaseNow = async (sessionId: string): Promise<void> => {
    const path = bySession.get(sessionId)
    if (!path || held.get(path) !== sessionId) return
    bySession.delete(sessionId)
    held.delete(path)
    await files.releaseLock(path, sessionId).catch(() => undefined)
  }

  const release = async (sessionId: string): Promise<void> => {
    const path = bySession.get(sessionId)
    if (!path) return
    await ordered(path, () => releaseNow(sessionId))
  }

  return {
    sync<S extends Session>(
      sessionId: string,
      session: S,
      now: number,
      save: (change: (current: S) => S) => Promise<S>,
    ): Promise<ProjectionResult<S>> {
      if (!path) return Promise.resolve({ kind: 'disabled' })
      if (session.taskTreeProjectionConflictReported) return Promise.resolve({ kind: 'conflict' })
      return ordered(path, async () => {
        let current = session
        let invalidReportPath: string | null = null
        const previous = bySession.get(sessionId)
        try {
          if (previous && previous !== path) await releaseNow(sessionId)
          if (held.get(path) !== sessionId) {
            if (held.has(path) || !(await files.acquireLock(path, sessionId))) return { kind: 'conflict' }
            held.set(path, sessionId)
            bySession.set(sessionId, path)
          }
          const preProjection = `${path}.pre-projection`
          const preserveOriginal = !(await files.exists(preProjection))
          const needsImport = current.taskTreeProjectionVersion < TASK_PROJECTION_VERSION
          const original = needsImport || preserveOriginal ? await files.read(path) : null
          const invalidFeed = original !== null && original.trim() !== '' && !importedFeed(original)

          if (needsImport) {
            const feed = original && original.trim() !== '' ? importedFeed(original) : null
            current = await save(saved => {
              const taskTree = pruneFinishedTaskRoots(
                feed ? mergeProjectedTasks(saved.taskTree, feed) : saved.taskTree,
              ).tree
              return {
                ...saved,
                taskTree,
                ...taskFactsAfterTreeUpdate(taskTree, saved),
                taskTreeProjectionVersion: TASK_PROJECTION_VERSION,
                taskTreeProjectionInvalidAt: invalidFeed
                  ? (saved.taskTreeProjectionInvalidAt ?? now)
                  : saved.taskTreeProjectionInvalidAt,
              }
            })
          } else if (invalidFeed && current.taskTreeProjectionInvalidAt === null) {
            current = await save(saved => ({ ...saved, taskTreeProjectionInvalidAt: now }))
          }

          const invalidAt = current.taskTreeProjectionInvalidAt
          const invalidPath = invalidAt === null ? null : `${path}.invalid-${new Date(invalidAt).toISOString()}`
          if (invalidFeed && original !== null && invalidPath && !(await files.exists(invalidPath)))
            await files.writeAtomic(invalidPath, original)
          if (preserveOriginal && original !== null) await files.writeAtomic(preProjection, original)
          if (invalidPath && (await files.exists(invalidPath)) && !current.taskTreeProjectionInvalidReported) {
            current = await save(saved => ({ ...saved, taskTreeProjectionInvalidReported: true }))
            invalidReportPath = invalidPath
          }
          const feed = taskProjectionFeed(current.taskTree, now)
          await files.writeAtomic(path, `${JSON.stringify(feed, null, 2)}\n`)
          return { kind: 'written', session: current, invalidReportPath }
        } catch (error) {
          return {
            kind: 'failed',
            reason: error instanceof Error ? error.message : String(error),
            session: current,
            invalidReportPath,
          }
        }
      })
    },
    release,
  }
}
