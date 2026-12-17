import { describe, expect, test } from 'claude-code/testing'

import { bandCounts } from '../hooks/band'
import { applyFeedFiles, FEED_TTL_MS, parseFeed, parseFeedDetail } from '../hooks/feed'
import { formatStaleDuration, MAX_ASKS_FEED_ROWS, rejectedAsk, stoppedAsk } from '../hooks/feed-asks'
import type { Feed, FeedEntry, FeedFile } from '../hooks/feed'
import { EMPTY } from '../hooks/ledger'
import { applyUpdate } from '../hooks/ledger-update'
import { CLAUDE_CODE } from '../hooks/model-text'
import type { Update } from '../hooks/reply-parse'
import { recordClose } from '../hooks/tools'
import { inboxView, perTurnStatus } from '../hooks/view'
import type { Ledger } from '../types'

const ROOT = '/feeds'
const OTHER = `${ROOT}/herdr-local.json`
const NOW = 1_000_000_000
const STALE_MS = 240_000

const entry = (change: Partial<FeedEntry> = {}): FeedEntry => ({
  key: 'mail/m1/stopped',
  state: 'working',
  title: 'worker-a has not answered meta',
  detail: 'Asked: "Which branch should I rebase on?"',
  at: NOW,
  ...change,
})
const second = entry({ key: 'mail/m2/late', state: 'working', title: 'meta has unread mail', detail: 'Two asks.' })
const asksFeed = (
  source: string,
  displayName: string,
  writtenAt: number,
  entries: FeedEntry[],
  opts: Partial<Pick<Feed, 'staleAfterMs' | 'noExpiry'>> = { staleAfterMs: STALE_MS, noExpiry: true },
): Feed =>
  parseFeed(
    JSON.stringify({
      version: 1,
      source,
      displayName,
      target: 'asks',
      ...opts,
      writtenAt,
      entries,
    }),
  )!
const progressFeed = (source: string, writtenAt: number, ...entries: FeedEntry[]): Feed =>
  parseFeed(JSON.stringify({ version: 1, source, writtenAt, entries }))!
const viewOf = (ledger: Ledger) =>
  inboxView({
    ledger,
    lastActions: {},
    notes: {},
    turns: { turnsStarted: 0, turnsApplied: 0 },
    extraSteps: {},
    settleWindowMs: 9_000,
    status: perTurnStatus(false, 'none'),
    now: NOW,
    replies: {},
    discarded: {},
    shownSince: null,
    lastTypedMessageAt: null,
    listInput: null,
  })
const asks = (ledger: Ledger) => viewOf(ledger).needsYou.tasks.map(r => r.title)
// The band reads only each row tab's count; these feeds add nothing to PRs.
const band = (ledger: Ledger) =>
  bandCounts({ ...viewOf(ledger), prs: { count: 0 } } as unknown as Parameters<typeof bandCounts>[0])
const close = (ledger: Ledger, id: string) =>
  recordClose(CLAUDE_CODE, ledger, { id, reason: 'tidying up' }, NOW, { lastActions: {}, turnStartedAt: null })

for (const [source, displayName] of [
  ['herdarchy-mail', 'Herdarchy mail'],
  ['herdarchy-patrol', 'Herdarchy patrol'],
] as const)
  describe(`asks feed (${source})`, () => {
    const path = `${ROOT}/${source}.json`
    const file = (writtenAt: number, ...entries: FeedEntry[]): FeedFile => ({
      path,
      feed: asksFeed(source, displayName, writtenAt, entries),
    })
    const stopped = (ledger: Ledger) => ledger.items.filter(i => i.ask === stoppedAsk(displayName))

    test('puts open lines in Asks and the band, past the 6-hour drop with noExpiry, until removed', () => {
      const old = entry({ at: NOW - FEED_TTL_MS * 2 })
      const done = entry({ key: 'mail/m3/stopped', state: 'done', title: 'Answered' })
      const ledger = applyFeedFiles(EMPTY, ROOT, [file(NOW, old, second, done)], NOW)

      expect(ledger.findings).toEqual([])
      expect(ledger.items).toMatchObject([
        { kind: 'task', ask: old.title, detail: old.detail, sourceManaged: true, feedKey: old.key },
        { kind: 'task', ask: second.title, detail: second.detail, sourceManaged: true, feedKey: second.key },
      ])
      expect(asks(ledger)).toEqual([old.title, second.title])
      expect(viewOf(ledger).needsYou.count).toBe(2)
      expect(band(ledger)).toMatchObject([{ id: 'needsYou', count: 2 }])
      expect(viewOf(ledger).needsYou.tasks.every(r => r.actions.length === 0)).toBe(true)

      const later = NOW + FEED_TTL_MS * 2
      const same = applyFeedFiles(ledger, ROOT, [file(later, old, second)], later)
      expect(same.items.map(i => i.id)).toEqual(ledger.items.map(i => i.id))
      expect(applyFeedFiles(same, ROOT, [file(later, old, second)], later)).toBe(same)

      const answered = applyFeedFiles(same, ROOT, [file(later, second)], later)
      expect(answered.items.map(i => i.feedKey)).toEqual([second.key])
      expect(viewOf(answered).needsYou.count).toBe(1)
    })

    test('keeps the time a row first showed when a later pass stamps it with the pass time', () => {
      const first = applyFeedFiles(EMPTY, ROOT, [file(NOW, entry({ at: NOW }))], NOW)
      const later = NOW + 120_000
      const next = applyFeedFiles(first, ROOT, [file(later, entry({ at: later }))], later)

      expect(next.items).toBe(first.items)
      expect(next.items).toMatchObject([{ feedKey: entry().key, at: NOW }])
    })

    test('closes findings an older build made from the same path', () => {
      const legacy = applyFeedFiles(EMPTY, ROOT, [{ path, feed: progressFeed('herdr-meta-patrol', NOW, second) }], NOW)
      expect(legacy.findings).toHaveLength(1)
      const ledger = applyFeedFiles(legacy, ROOT, [file(NOW, second)], NOW)

      expect(ledger.findings).toEqual([])
      expect(ledger.items.map(i => i.feedKey)).toEqual([second.key])
    })

    test('refuses the agent and the inbox model a close of its rows', () => {
      const stale = NOW + STALE_MS + 1
      const ledger = applyFeedFiles(EMPTY, ROOT, [file(NOW, entry())], stale)
      expect(asks(ledger)).toEqual([entry().title, stoppedAsk(displayName)])

      for (const item of ledger.items) {
        const r = close(ledger, item.id)
        expect(r.ledger).toBe(ledger)
        expect(r.result).toMatch(/^Not closed:/)
      }
      const update: Update = {
        closed: ledger.items.map(i => ({ id: i.id, outcome: 'done' })),
        added: [],
        helped: [],
        updated: [],
        asked: [],
        todos: [],
      }
      expect(applyUpdate(ledger, update, stale, 1).items).toEqual(ledger.items)
    })

    test('says once it stopped when stale or gone, and reports rejected files visibly', () => {
      expect(applyFeedFiles(EMPTY, ROOT, [], NOW)).toBe(EMPTY)

      const fresh = applyFeedFiles(EMPTY, ROOT, [file(NOW, entry())], NOW + STALE_MS)
      expect(fresh.watchedFeeds).toEqual([
        { source, displayName, feedSource: path, writtenAt: NOW, staleAfterMs: STALE_MS, noExpiry: true },
      ])
      expect(stopped(fresh)).toEqual([])

      // Unchanged file (feed: undefined) keeps rows and last writtenAt; stale triggers stopped row.
      const late = NOW + STALE_MS + 1
      const stale = applyFeedFiles(fresh, ROOT, [{ path, feed: undefined }], late)
      expect(stopped(stale)).toMatchObject([{ kind: 'task', sourceManaged: true, at: NOW }])
      expect(stopped(stale)[0]?.detail).toContain('has not changed for over 4 minutes')
      expect(asks(stale)).toEqual([entry().title, stoppedAsk(displayName)])
      expect(band(stale)).toMatchObject([{ id: 'needsYou', count: 2 }])
      expect(applyFeedFiles(stale, ROOT, [{ path, feed: undefined }], late + 60_000)).toBe(stale)

      const back = applyFeedFiles(stale, ROOT, [file(late, entry())], late)
      expect(stopped(back)).toEqual([])
      expect(asks(back)).toEqual([entry().title])

      const gone = applyFeedFiles(back, ROOT, [{ path: OTHER, feed: progressFeed('herdr-meta-patrol', late) }], late)
      expect(asks(gone)).toEqual([stoppedAsk(displayName)])
      expect(stopped(gone)[0]?.detail).toContain('feed file is gone')
      expect(viewOf(gone).needsYou.count).toBe(1)

      const rejected = applyFeedFiles(
        back,
        ROOT,
        [{ path, feed: null, error: 'file exceeds 256 KiB' }],
        late + STALE_MS + 1,
      )
      expect(asks(rejected)).toEqual([
        entry().title,
        rejectedAsk(displayName, 'file exceeds 256 KiB'),
        stoppedAsk(displayName),
      ])
    })

    test('keeps its rows through the retirement of other source-managed rows', () => {
      const ledger = applyFeedFiles(EMPTY, ROOT, [file(NOW, entry())], NOW)
      const legacy = {
        ...ledger,
        items: [
          ...ledger.items,
          { ...ledger.items[0]!, id: 'i99', feedSource: `${ROOT}/meta-open-items.json`, feedKey: 'task/legacy' },
        ],
      }

      expect(applyFeedFiles(legacy, ROOT, [file(NOW, entry())], NOW).items.map(i => i.feedKey)).toEqual([entry().key])
    })
  })

test('caps asks feeds over 40 open rows to 39 rows plus a count row', () => {
  const path = `${ROOT}/herdarchy-mail.json`
  const entries = Array.from({ length: MAX_ASKS_FEED_ROWS + 5 }, (_, i) =>
    entry({ key: `mail/m${i}/silent`, title: `finding ${i}`, at: NOW + i }),
  )
  const ledger = applyFeedFiles(
    EMPTY,
    ROOT,
    [{ path, feed: asksFeed('herdarchy-mail', 'Herdarchy mail', NOW, entries) }],
    NOW,
  )

  expect(ledger.items).toHaveLength(MAX_ASKS_FEED_ROWS)
  expect(ledger.items[MAX_ASKS_FEED_ROWS - 2]?.ask).toBe('finding 38')
  expect(ledger.items[MAX_ASKS_FEED_ROWS - 1]).toMatchObject({
    feedKey: 'inbox/feed-more',
    ask: '6 more from Herdarchy mail',
    detail: 'Showing the first 39 of 45 open rows.',
    at: NOW + 39,
  })
  expect(viewOf(ledger).needsYou.count).toBe(MAX_ASKS_FEED_ROWS)

  // Exactly 40 open rows need no overflow row.
  const exact = applyFeedFiles(
    ledger,
    ROOT,
    [{ path, feed: asksFeed('herdarchy-mail', 'Herdarchy mail', NOW + 1000, entries.slice(0, MAX_ASKS_FEED_ROWS)) }],
    NOW + 1000,
  )
  expect(exact.items).toHaveLength(MAX_ASKS_FEED_ROWS)
  expect(exact.items.some(i => i.feedKey === 'inbox/feed-more')).toBe(false)
})

test('reports unwatched rejected feed files in Asks and clears them when fixed or removed', () => {
  const path = `${ROOT}/herdarchy-mail.json`
  const rejected = applyFeedFiles(EMPTY, ROOT, [{ path, feed: null, error: 'invalid JSON' }], NOW)
  expect(asks(rejected)).toEqual(['herdarchy-mail feed rejected: invalid JSON'])
  // Unchanged rejected file keeps its row without churn.
  expect(applyFeedFiles(rejected, ROOT, [{ path, feed: undefined }], NOW + 10_000)).toBe(rejected)
  // Deleting the file clears the rejected row.
  expect(applyFeedFiles(rejected, ROOT, [], NOW + 20_000).items).toEqual([])
  // Fixing the file as a valid feed clears the rejected row.
  const fixed = applyFeedFiles(
    rejected,
    ROOT,
    [{ path, feed: asksFeed('herdarchy-mail', 'Herdarchy mail', NOW + 20_000, [entry()]) }],
    NOW + 20_000,
  )
  expect(asks(fixed)).toEqual([entry().title])
})

test('expires asks rows after 6 hours when noExpiry is omitted and formats custom stale durations', () => {
  const path = `${ROOT}/custom.json`
  const old = entry({ at: NOW - FEED_TTL_MS })
  const fresh = entry({ key: 'mail/m2/fresh', title: 'fresh row', at: NOW })
  const feed = asksFeed('custom', 'Custom monitor', NOW, [old, fresh], { staleAfterMs: 90_000 })
  const ledger = applyFeedFiles(EMPTY, ROOT, [{ path, feed }], NOW)
  expect(asks(ledger)).toEqual(['fresh row'])

  const stale = applyFeedFiles(ledger, ROOT, [{ path, feed: undefined }], NOW + 90_001)
  expect(stale.items.find(i => i.feedKey === 'inbox/feed-stopped')?.detail).toContain('90 seconds')
  expect(formatStaleDuration(60_000)).toBe('1 minute')
  expect(formatStaleDuration(3_600_000)).toBe('1 hour')
  expect(formatStaleDuration(7_200_000)).toBe('2 hours')
})

test('cuts overlong titles and details without splitting UTF-16 surrogate pairs', () => {
  const title = `a${'😀'.repeat(60)}`
  const detail = `b${'😀'.repeat(300)}`
  const parsed = parseFeedDetail(
    JSON.stringify({
      version: 1,
      source: 'herdarchy-mail',
      target: 'asks',
      writtenAt: NOW,
      entries: [entry({ title, detail })],
    }),
  )
  expect(parsed.feed).not.toBeNull()
  const out = parsed.feed!.entries[0]!
  expect(out.title.length).toBe(119)
  expect(out.title).toBe(`a${'😀'.repeat(59)}`)
  expect(out.detail.length).toBe(599)
  expect(out.detail).toBe(`b${'😀'.repeat(299)}`)
})

test('switching an asks feed to progress clears its asks and unwatches it; deleting a non-liveness asks feed unwatches it', () => {
  const path = `${ROOT}/switch.json`
  const asAsks = applyFeedFiles(EMPTY, ROOT, [{ path, feed: asksFeed('switch', 'Switch feed', NOW, [entry()]) }], NOW)
  expect(asks(asAsks)).toEqual([entry().title])
  expect(asAsks.watchedFeeds).toHaveLength(1)

  const asProgress = applyFeedFiles(
    asAsks,
    ROOT,
    [{ path, feed: progressFeed('switch', NOW + STALE_MS * 2, second) }],
    NOW + STALE_MS * 2,
  )
  expect(asProgress.items).toEqual([])
  expect(asProgress.watchedFeeds).toEqual([])
  expect(asProgress.findings).toMatchObject([{ feedKey: second.key }])

  const noStale = applyFeedFiles(
    EMPTY,
    ROOT,
    [{ path, feed: asksFeed('switch', 'Switch feed', NOW, [entry()], { noExpiry: true }) }],
    NOW,
  )
  expect(noStale.watchedFeeds).toHaveLength(1)
  const deleted = applyFeedFiles(noStale, ROOT, [], NOW + 1_000)
  expect(deleted.items).toEqual([])
  expect(deleted.watchedFeeds).toEqual([])
})

test('feeds without target asks stay hidden Progress outside Asks regardless of source prefix', () => {
  for (const source of ['herdr-meta-patrol', 'claude-subagent-hook', 'herdarchy-legacy']) {
    const ledger = applyFeedFiles(
      EMPTY,
      ROOT,
      [{ path: OTHER, feed: progressFeed(source, NOW, second) }],
      NOW + STALE_MS * 10,
    )

    expect(ledger.items).toEqual([])
    expect(ledger.findings).toMatchObject([{ kind: 'progress', feedKey: second.key, feedOwned: true }])
    expect(ledger.watchedFeeds).toBeUndefined()
    expect(viewOf(ledger).needsYou.count).toBe(0)
    expect(band(ledger)).toEqual([])
    expect(close(ledger, ledger.findings[0]!.id).ledger.findings).toEqual([])
    const gone = applyFeedFiles(ledger, ROOT, [], NOW + STALE_MS * 10)
    expect(gone.items).toEqual([])
    expect(gone.closedFindings).toMatchObject([{ feedKey: second.key, outcome: 'done: no longer reported' }])
  }
})
