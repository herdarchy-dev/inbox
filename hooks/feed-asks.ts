import type { Item, Ledger, WatchedFeed } from '../types'
import type { FeedFile } from './feed'

export const MAX_ASKS_FEED_ROWS = 40
const STOPPED_KEY = 'inbox/feed-stopped'
const REJECTED_KEY = 'inbox/feed-rejected'
const MORE_KEY = 'inbox/feed-more'
const RESERVED_KEYS = new Set([STOPPED_KEY, REJECTED_KEY, MORE_KEY])

type SourceRow = { key: string; ask: string; detail: string; at: number }

export const stoppedAsk = (displayName: string) => `${displayName} is not running`
export const rejectedAsk = (displayName: string, reason: string) => `${displayName} feed rejected: ${reason}`

function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const cut = normalized.lastIndexOf('/')
  return cut >= 0 ? normalized.slice(cut + 1) : normalized
}

function fileDisplayName(path: string): string {
  const base = basenameOf(path)
  return base.endsWith('.json') && base.length > 5 ? base.slice(0, -5) : base || path
}

export function formatStaleDuration(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) {
    const hours = ms / 3_600_000
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`
  }
  if (ms >= 60_000 && ms % 60_000 === 0) {
    const minutes = ms / 60_000
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  }
  const seconds = Math.max(1, Math.ceil(ms / 1_000))
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`
}

const sourceUnder = (source: string, root: string) => {
  const base = root.replace(/[\\/]+$/, '')
  return source === base || source.startsWith(`${base}/`) || source.startsWith(`${base}\\`)
}

export function managedAsksSources(ledger: Ledger, files: FeedFile[]): Set<string> {
  const kept = new Set((ledger.watchedFeeds ?? []).map(f => f.feedSource))
  for (const file of files) if (file.feed?.target === 'asks' || file.feed === null) kept.add(file.path)
  // Keep rejected rows on unchanged files whose mtime did not change since the prior poll.
  const present = new Set(files.map(f => f.path))
  for (const item of ledger.items)
    if (item.sourceManaged === true && item.feedKey === REJECTED_KEY && item.feedSource && present.has(item.feedSource))
      kept.add(item.feedSource)
  return kept
}

/**
 * Reconciles writer-declared asks feeds (`target: 'asks'`) and rejected feed files into source-managed task asks.
 * Caps open rows per asks feed to `MAX_ASKS_FEED_ROWS` (39 rows plus a count row), adds a stopped ask when a watched
 * feed declaring `staleAfterMs` goes stale or missing, and adds a rejected ask when a feed file fails validation.
 */
export function applyAsksFeeds(
  ledger: Ledger,
  root: string,
  files: FeedFile[],
  now: number,
  feedTtlMs: number,
): Ledger {
  const feeds = new Map((ledger.watchedFeeds ?? []).map(f => [f.feedSource, f]))
  for (const { path, feed } of files)
    if (feed?.target === 'asks')
      feeds.set(path, {
        source: feed.source,
        displayName: feed.displayName ?? feed.source,
        feedSource: path,
        writtenAt: feed.writtenAt,
        ...(feed.staleAfterMs !== undefined ? { staleAfterMs: feed.staleAfterMs } : {}),
        ...(feed.noExpiry ? { noExpiry: true } : {}),
      })
    else if (feed) feeds.delete(path)

  let next = ledger
  for (const seen of [...feeds.values()])
    if (sourceUnder(seen.feedSource, root)) {
      const file = files.find(f => f.path === seen.feedSource)
      next = applyAsksFeed(next, seen, file, now, feedTtlMs)
      if (!file && seen.staleAfterMs === undefined) feeds.delete(seen.feedSource)
    }

  next = applyUnwatchedRejections(next, root, files, feeds, now)

  const read = [...feeds.values()]
  return JSON.stringify(read) === JSON.stringify(ledger.watchedFeeds ?? []) ? next : { ...next, watchedFeeds: read }
}

function applyAsksFeed(
  ledger: Ledger,
  seen: WatchedFeed,
  file: FeedFile | undefined,
  now: number,
  feedTtlMs: number,
): Ledger {
  const isOwn = (i: Item) => i.sourceManaged === true && i.feedSource === seen.feedSource
  const feed = file?.feed?.target === 'asks' ? file.feed : null
  const rows: SourceRow[] = []

  if (feed) {
    const open = feed.entries.filter(
      e =>
        e.state !== 'done' &&
        e.state !== 'idle' &&
        !RESERVED_KEYS.has(e.key) &&
        (seen.noExpiry || now - e.at < feedTtlMs),
    )
    const shown = open.length > MAX_ASKS_FEED_ROWS ? open.slice(0, MAX_ASKS_FEED_ROWS - 1) : open
    for (const e of shown) rows.push({ key: e.key, ask: e.title, detail: e.detail, at: e.at })
    if (open.length > MAX_ASKS_FEED_ROWS) {
      const hidden = open.slice(MAX_ASKS_FEED_ROWS - 1)
      rows.push({
        key: MORE_KEY,
        ask: `${hidden.length} more from ${seen.displayName}`,
        detail: `Showing the first ${MAX_ASKS_FEED_ROWS - 1} of ${open.length} open rows.`,
        at: Math.min(...hidden.map(e => e.at)),
      })
    }
  } else if (file && (file.feed === undefined || file.feed === null)) {
    for (const i of ledger.items) {
      if (!isOwn(i) || i.feedKey === STOPPED_KEY || i.feedKey === REJECTED_KEY) continue
      if (!seen.noExpiry && now - (i.at ?? 0) >= feedTtlMs) continue
      rows.push({ key: i.feedKey ?? '', ask: i.ask, detail: i.detail ?? '', at: i.at ?? 0 })
    }
  }

  if (file?.feed === null) {
    const reason = file.error ?? 'invalid feed file'
    rows.push({
      key: REJECTED_KEY,
      ask: rejectedAsk(seen.displayName, reason),
      detail: `Inbox ignored ${basenameOf(seen.feedSource)} because it was not valid (${reason}).`,
      at: now,
    })
  } else if (file && file.feed === undefined) {
    const priorRejected = ledger.items.find(i => isOwn(i) && i.feedKey === REJECTED_KEY)
    if (priorRejected)
      rows.push({
        key: REJECTED_KEY,
        ask: priorRejected.ask,
        detail: priorRejected.detail ?? '',
        at: priorRejected.at ?? now,
      })
  }

  if (seen.staleAfterMs !== undefined && (!file || now - seen.writtenAt > seen.staleAfterMs))
    rows.push({
      key: STOPPED_KEY,
      ask: stoppedAsk(seen.displayName),
      detail: file
        ? `Its feed has not changed for over ${formatStaleDuration(seen.staleAfterMs)}, so what it reports will not show here.`
        : 'Its feed file is gone, so what it reports will not show here.',
      at: seen.writtenAt,
    })

  return reconcileRows(ledger, seen.feedSource, rows)
}

function applyUnwatchedRejections(
  ledger: Ledger,
  root: string,
  files: FeedFile[],
  watched: Map<string, WatchedFeed>,
  now: number,
): Ledger {
  let next = ledger
  const present = new Set(files.map(f => f.path))
  for (const file of files) {
    if (watched.has(file.path)) continue
    if (file.feed === null) {
      const reason = file.error ?? 'invalid feed file'
      const name = fileDisplayName(file.path)
      next = reconcileRows(next, file.path, [
        {
          key: REJECTED_KEY,
          ask: rejectedAsk(name, reason),
          detail: `Inbox ignored ${basenameOf(file.path)} because it was not valid (${reason}).`,
          at: now,
        },
      ])
    } else if (file.feed) {
      next = reconcileRows(next, file.path, [])
    }
  }
  const staleRejected = next.items.some(
    i =>
      i.sourceManaged === true &&
      i.feedKey === REJECTED_KEY &&
      i.feedSource &&
      sourceUnder(i.feedSource, root) &&
      !watched.has(i.feedSource) &&
      !present.has(i.feedSource),
  )
  if (!staleRejected) return next
  return {
    ...next,
    items: next.items.filter(
      i =>
        !(
          i.sourceManaged === true &&
          i.feedKey === REJECTED_KEY &&
          i.feedSource &&
          sourceUnder(i.feedSource, root) &&
          !watched.has(i.feedSource) &&
          !present.has(i.feedSource)
        ),
    ),
  }
}

function reconcileRows(ledger: Ledger, feedSource: string, rows: SourceRow[]): Ledger {
  const isOwn = (i: Item) => i.sourceManaged === true && i.feedSource === feedSource
  const keys = new Set(rows.map(r => r.key))
  let next = ledger.items.some(i => isOwn(i) && !keys.has(i.feedKey ?? ''))
    ? { ...ledger, items: ledger.items.filter(i => !isOwn(i) || keys.has(i.feedKey ?? '')) }
    : ledger
  for (const row of rows) {
    const found = next.items.find(i => isOwn(i) && i.feedKey === row.key)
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
      feedSource,
    }
    next = found
      ? { ...next, items: next.items.map(i => (i.id === found.id ? item : i)) }
      : { ...next, items: [...next.items, item], nextId: next.nextId + 1 }
  }
  return next
}
