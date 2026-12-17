import type { Finding, Item, Ledger, PatrolOwnerSnapshot, TaskOwnerState } from '../types'
import { closeFinding } from './ledger-close'

export type FeedEntry = {
  key: string
  state: 'queued' | 'working' | 'idle' | 'blocked' | 'done'
  title: string
  detail: string
  at: number
  kind?: 'work' | 'task'
  owner?: { machine: string; agent: string }
  signalKey?: string
}
type FeedWarning = { key: string; title: string; detail: string; at: number }
export type Feed = { version: 1; source: string; writtenAt: number; entries: FeedEntry[]; warnings?: FeedWarning[] } & {
  projected?: true
}
export type FeedFile = { path: string; feed: Feed | null | undefined }

export const FEED_TTL_MS = 6 * 60 * 60 * 1000
export const FEED_POLL_MS = 30_000
export const MAX_FEED_FILE_BYTES = 256 * 1024
/** How old a Herdarchy feed's `writtenAt` may get before Asks says it stopped. */
export const HERDARCHY_FEED_STALE_MS = 240_000
const HERDARCHY_PREFIX = 'herdarchy-'
const STOPPED_KEY = 'inbox/feed-stopped'
/** Whether a feed is one Herdarchy writes, such as `herdarchy-mail`: its open lines are asks only the feed removes. */
const isHerdarchy = (source: string) => source.startsWith(HERDARCHY_PREFIX)
/** The ask that says a Herdarchy feed stopped, as "Herdarchy mail is not running" for `herdarchy-mail`. */
export const stoppedAsk = (source: string) => `Herdarchy ${source.slice(HERDARCHY_PREFIX.length)} is not running`

export function parseFeed(text: string): Feed | null {
  try {
    const feed: unknown = JSON.parse(text)
    if (!feed || typeof feed !== 'object') return null
    const f = feed as Record<string, unknown>
    if (
      f.version !== 1 ||
      !validSource(f.source) ||
      !validTime(f.writtenAt) ||
      !Array.isArray(f.entries) ||
      (f.warnings !== undefined && !Array.isArray(f.warnings))
    )
      return null
    if (f.projected === true)
      return f.source === 'meta-open-items'
        ? { version: 1, source: f.source, writtenAt: f.writtenAt, entries: [], projected: true }
        : null
    if (f.entries.length > 40) return null
    const keys = new Set<string>()
    const entries: FeedEntry[] = []
    for (const value of f.entries) {
      if (!value || typeof value !== 'object') return null
      const e = value as Record<string, unknown>
      if (
        typeof e.key !== 'string' ||
        e.key.length === 0 ||
        e.key.length > 100 ||
        keys.has(e.key) ||
        !['queued', 'working', 'idle', 'blocked', 'done'].includes(e.state as string) ||
        typeof e.title !== 'string' ||
        e.title.length === 0 ||
        typeof e.detail !== 'string' ||
        !validTime(e.at) ||
        (e.kind !== undefined && !['work', 'task'].includes(e.kind as string)) ||
        (e.owner !== undefined && !validOwner(e.owner)) ||
        (e.signalKey !== undefined &&
          (typeof e.signalKey !== 'string' || e.signalKey.length === 0 || e.signalKey.length > 100))
      )
        return null
      if (f.source === 'meta-open-items' && (e.kind === undefined || e.owner === undefined)) return null
      keys.add(e.key)
      entries.push({ ...e, title: e.title.slice(0, 120), detail: e.detail.slice(0, 600) } as FeedEntry)
    }

    const warningKeys = new Set<string>()
    const warnings: FeedWarning[] = []
    for (const value of (f.warnings as unknown[] | undefined) ?? []) {
      if (!value || typeof value !== 'object') return null
      const w = value as Record<string, unknown>
      if (
        typeof w.key !== 'string' ||
        w.key.length === 0 ||
        w.key.length > 100 ||
        warningKeys.has(w.key) ||
        typeof w.title !== 'string' ||
        w.title.length === 0 ||
        typeof w.detail !== 'string' ||
        !validTime(w.at)
      )
        return null
      warningKeys.add(w.key)
      warnings.push({ key: w.key, title: w.title.slice(0, 120), detail: w.detail.slice(0, 600), at: w.at })
    }
    if (warnings.length > 40) return null

    return { version: 1, source: f.source, writtenAt: f.writtenAt, entries, warnings }
  } catch {
    return null
  }
}

const validTime = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0
const validSource = (s: unknown): s is string => typeof s === 'string' && s.length > 0
const validOwner = (value: unknown): value is { machine: string; agent: string } => {
  if (!value || typeof value !== 'object') return false
  const owner = value as Record<string, unknown>
  return (
    validSource(owner.machine) && validSource(owner.agent) && owner.machine.length <= 80 && owner.agent.length <= 80
  )
}

const patrolOwnerOf = (key: string) => {
  const match = /^herdr\/([^/]+)\/(?:root\/)?([^/]+)$/.exec(key)
  return match ? { machine: match[1]!, agent: match[2]! } : null
}

const patrolOwnerState = (state: FeedEntry['state']): TaskOwnerState => (state === 'queued' ? 'working' : state)

export function applyFeed(ledger: Ledger, feed: Feed, now: number, source = ''): Ledger {
  if (feed.source === 'meta-open-items') return applyMetaOpenItems(ledger, emptyMetaFeed, now, source)
  // `applyHerdarchyFeeds` turns these into asks; this only closes findings an older build made from them.
  if (isHerdarchy(feed.source)) return applyFeed(ledger, emptyFeed, now, source)
  const keys = new Set(feed.entries.map(e => e.key))
  // Older versions could overwrite a hand finding's feedKey/feedSource while
  // matching by title. Treat those unmarked saved rows as hand findings.
  const owns = (f: Finding) => f.feedOwned === true && f.feedKey !== undefined && f.feedSource === source
  const staleClosed = ledger.closedFindings.some(f => owns(f) && !keys.has(f.feedKey!))
  let next = staleClosed
    ? {
        ...ledger,
        closedFindings: ledger.closedFindings.map(f =>
          owns(f) && !keys.has(f.feedKey!) ? { ...f, feedKey: undefined, feedSource: undefined } : f,
        ),
      }
    : ledger

  for (const entry of feed.entries) {
    let finding = next.findings.find(f => owns(f) && f.feedKey === entry.key)
    const isClosed = next.closedFindings.some(f => owns(f) && f.feedKey === entry.key)
    const isSettled = entry.state === 'done' || entry.state === 'idle'
    if (!finding && (isSettled || isClosed || now - entry.at >= FEED_TTL_MS)) continue
    const owner = entry.owner ?? (feed.source === 'herdr-meta-patrol' ? patrolOwnerOf(entry.key) : null) ?? undefined
    const updated: Finding = {
      ...finding,
      id: finding?.id ?? `f${next.nextId}`,
      kind: 'progress',
      title: entry.title,
      detail: detailOf(entry),
      path: null,
      at: entry.at,
      feedKey: entry.key,
      feedSource: source,
      feedOwned: true,
      ...(owner ? { owner: { ...owner } } : {}),
      ...(feed.source === 'herdr-meta-patrol' && owner
        ? { ownerFact: { state: patrolOwnerState(entry.state), since: entry.at } }
        : {}),
    }
    if (!owner) {
      delete updated.owner
      delete updated.ownerFact
    } else if (feed.source !== 'herdr-meta-patrol') delete updated.ownerFact
    if (!finding) next = { ...next, findings: [...next.findings, updated], nextId: next.nextId + 1 }
    else if (
      finding.kind !== updated.kind ||
      finding.title !== updated.title ||
      finding.detail !== updated.detail ||
      finding.path !== updated.path ||
      finding.at !== updated.at ||
      finding.feedKey !== updated.feedKey ||
      finding.feedSource !== updated.feedSource ||
      JSON.stringify(finding.owner) !== JSON.stringify(updated.owner) ||
      JSON.stringify(finding.ownerFact) !== JSON.stringify(updated.ownerFact)
    )
      next = { ...next, findings: next.findings.map(f => (f.id === finding!.id ? updated : f)) }
    if (isSettled) next = closeFinding(next, updated.id, { how: 'update', outcome: `done: ${entry.detail}` }, now)
  }

  for (const finding of next.findings)
    if (owns(finding) && !keys.has(finding.feedKey!))
      next = closeFinding(next, finding.id, { how: 'update', outcome: 'done: no longer reported' }, now)

  return next
}

function normalizedPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

/** Resolves configured and discovered paths before deciding which feed is the task projection. */
export async function skippedFeedPaths(
  files: FeedFile[],
  skippedPaths: string[],
  paths: { resolve(path: string): string | Promise<string>; realpath(path: string): Promise<string | null> },
): Promise<string[]> {
  if (skippedPaths.length === 0) return []
  const canonical = async (path: string) => {
    const absolute = await paths.resolve(path)
    return (await paths.realpath(absolute).catch(() => null)) ?? absolute
  }
  const skipped = new Set(await Promise.all(skippedPaths.map(canonical)))
  const aliases = new Set(skippedPaths.map(normalizedPath))
  for (const path of skipped) aliases.add(normalizedPath(path))
  for (const file of files) if (skipped.has(await canonical(file.path))) aliases.add(normalizedPath(file.path))
  return [...aliases]
}

export function applyFeedFiles(
  ledger: Ledger,
  root: string,
  files: FeedFile[],
  now: number,
  skippedPaths: string[] = [],
): Ledger {
  const skipped = new Set(skippedPaths.map(normalizedPath))
  let next = ledger
  const priorSources = new Set(
    [...ledger.findings, ...ledger.closedFindings, ...ledger.items].map(f => f.feedSource).filter(Boolean),
  )
  for (const source of priorSources)
    if (skipped.has(normalizedPath(source!))) next = applyFeed(next, emptyMetaFeed, now, source!)
  const activeFiles = files.filter(file => !skipped.has(normalizedPath(file.path)))
  const present = new Set(activeFiles.map(f => f.path))
  next = clearRetiredSourceManaged(next, now)
  const sources = new Set(
    [...next.findings, ...next.closedFindings, ...next.items].map(f => f.feedSource).filter(Boolean),
  )
  for (const source of sources)
    if (sourceUnder(source!, root) && !present.has(source!)) next = applyFeed(next, emptyFeed, now, source)
  for (const file of activeFiles) if (file.feed) next = applyFeed(next, file.feed, now, file.path)
  next = applyHerdarchyFeeds(next, root, activeFiles, now)
  const validPaths = new Set(activeFiles.filter(file => file.feed).map(file => file.path))
  const carriedWarnings = (next.untrackedWork ?? []).filter(
    w => !sourceUnder(w.feedSource, root) || (present.has(w.feedSource) && !validPaths.has(w.feedSource)),
  )
  const currentWarnings = activeFiles.flatMap(file =>
    file.feed ? (file.feed.warnings ?? []).map(w => ({ ...w, feedSource: file.path })) : [],
  )
  const untrackedWork = [...carriedWarnings, ...currentWarnings]
  if (JSON.stringify(untrackedWork) !== JSON.stringify(next.untrackedWork ?? [])) next = { ...next, untrackedWork }
  const carriedOwners = (next.patrolOwners ?? []).filter(
    o => !sourceUnder(o.feedSource, root) || (present.has(o.feedSource) && !validPaths.has(o.feedSource)),
  )
  const currentOwners: PatrolOwnerSnapshot[] = activeFiles.flatMap(file =>
    file.feed?.source === 'herdr-meta-patrol'
      ? file.feed.entries.flatMap(entry => {
          const owner = entry.owner ?? patrolOwnerOf(entry.key)
          return owner
            ? [
                {
                  machine: owner.machine,
                  agent: owner.agent,
                  state: patrolOwnerState(entry.state),
                  detail: entry.detail,
                  at: entry.at,
                  feedSource: file.path,
                },
              ]
            : []
        })
      : [],
  )
  const patrolOwners = [...carriedOwners, ...currentOwners]
  if (JSON.stringify(patrolOwners) !== JSON.stringify(next.patrolOwners ?? [])) next = { ...next, patrolOwners }
  for (const finding of next.findings)
    if (
      finding.feedOwned === true &&
      !finding.sourceManaged &&
      finding.feedKey &&
      finding.feedSource &&
      now - finding.at >= FEED_TTL_MS
    )
      next = closeFinding(next, finding.id, { how: 'update', outcome: 'done: feed entry expired' }, now)
  return next
}

type SourceRow = { key: string; ask: string; detail: string; at: number }
type HerdarchyFeed = NonNullable<Ledger['herdarchyFeeds']>[number]

/**
 * Herdarchy's feeds, as asks: each open line is a task in Asks, kept past the 6-hour drop, that only its feed changes or
 * removes. Once this inbox has read a feed, a feed that is gone or older than `HERDARCHY_FEED_STALE_MS` adds one more
 * ask that says it stopped. A file the host did not reread keeps its rows and its last `writtenAt`.
 */
function applyHerdarchyFeeds(ledger: Ledger, root: string, files: FeedFile[], now: number): Ledger {
  const feeds = new Map((ledger.herdarchyFeeds ?? []).map(f => [f.source, f]))
  for (const { path, feed } of files)
    if (feed && isHerdarchy(feed.source))
      feeds.set(feed.source, { source: feed.source, feedSource: path, writtenAt: feed.writtenAt })
  let next = ledger
  for (const seen of feeds.values())
    if (sourceUnder(seen.feedSource, root))
      next = applyHerdarchyFeed(
        next,
        seen,
        files.find(f => f.path === seen.feedSource),
        now,
      )
  const read = [...feeds.values()]

  return JSON.stringify(read) === JSON.stringify(ledger.herdarchyFeeds ?? []) ? next : { ...next, herdarchyFeeds: read }
}

function applyHerdarchyFeed(ledger: Ledger, seen: HerdarchyFeed, file: FeedFile | undefined, now: number): Ledger {
  const isOwn = (i: Item) => i.sourceManaged === true && i.feedSource === seen.feedSource
  const feed = file?.feed?.source === seen.source ? file.feed : null
  const rows: SourceRow[] = feed
    ? feed.entries
        .filter(e => e.state !== 'done' && e.state !== 'idle' && e.key !== STOPPED_KEY)
        .map(e => ({ key: e.key, ask: e.title, detail: e.detail, at: e.at }))
    : file
      ? ledger.items
          .filter(i => isOwn(i) && i.feedKey !== STOPPED_KEY)
          .map(i => ({ key: i.feedKey ?? '', ask: i.ask, detail: i.detail ?? '', at: i.at ?? 0 }))
      : []
  if (!file || now - seen.writtenAt > HERDARCHY_FEED_STALE_MS)
    rows.push({
      key: STOPPED_KEY,
      ask: stoppedAsk(seen.source),
      detail: file
        ? 'Its feed has not changed for over 4 minutes, so what it reports will not show here.'
        : 'Its feed file is gone, so what it reports will not show here.',
      at: seen.writtenAt,
    })
  const keys = new Set(rows.map(r => r.key))
  let next = ledger.items.some(i => isOwn(i) && !keys.has(i.feedKey ?? ''))
    ? { ...ledger, items: ledger.items.filter(i => !isOwn(i) || keys.has(i.feedKey ?? '')) }
    : ledger
  for (const row of rows) {
    const found = next.items.find(i => isOwn(i) && i.feedKey === row.key)
    // A writer may stamp every row with its pass time; the row keeps the time it first showed.
    const at = Math.min(found?.at ?? row.at, row.at)
    if (found && found.ask === row.ask && found.detail === row.detail && found.at === at) continue
    const item: Item = {
      ...found,
      id: found?.id ?? `i${next.nextId}`,
      kind: 'task',
      label: null,
      ask: row.ask,
      detail: row.detail,
      options: [],
      rec: null,
      helps: [],
      turn: 0,
      at,
      from: 'record',
      sourceManaged: true,
      feedKey: row.key,
      feedSource: seen.feedSource,
    }
    next = found
      ? { ...next, items: next.items.map(i => (i.id === found.id ? item : i)) }
      : { ...next, items: [...next.items, item], nextId: next.nextId + 1 }
  }

  return next
}

function clearRetiredSourceManaged(ledger: Ledger, now: number, source?: string): Ledger {
  const herdarchy = new Set((ledger.herdarchyFeeds ?? []).map(f => f.feedSource))
  const matches = (entry: { sourceManaged?: true; feedSource?: string }) =>
    entry.sourceManaged === true &&
    !herdarchy.has(entry.feedSource ?? '') &&
    (source === undefined || entry.feedSource === source)
  let next = ledger.items.some(matches) ? { ...ledger, items: ledger.items.filter(i => !matches(i)) } : ledger
  for (const finding of next.findings)
    if (matches(finding))
      next = closeFinding(next, finding.id, { how: 'update', outcome: 'done: no longer reported' }, now)
  return next
}

function applyMetaOpenItems(ledger: Ledger, _feed: Feed, now: number, source: string): Ledger {
  return clearRetiredSourceManaged(ledger, now, source)
}

const emptyFeed: Feed = { version: 1, source: '', writtenAt: 0, entries: [] }
const emptyMetaFeed: Feed = { version: 1, source: 'meta-open-items', writtenAt: 0, entries: [] }
const sourceUnder = (source: string, root: string) => {
  const base = root.replace(/[\\/]+$/, '')
  return source === base || source.startsWith(`${base}/`) || source.startsWith(`${base}\\`)
}

const detailOf = (entry: FeedEntry) => (entry.state === 'blocked' ? `Blocked: ${entry.detail}` : entry.detail)
