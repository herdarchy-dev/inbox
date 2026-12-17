import { describe, expect, test } from 'claude-code/testing'

import { bandCounts } from '../hooks/band'
import { applyFeedFiles, FEED_TTL_MS, HERDARCHY_FEED_STALE_MS, parseFeed, stoppedAsk } from '../hooks/feed'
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

const entry = (change: Partial<FeedEntry> = {}): FeedEntry => ({
  key: 'mail/m1/stopped',
  state: 'blocked',
  title: 'worker-a has not answered meta',
  detail: 'Asked: "Which branch should I rebase on?"',
  at: NOW,
  ...change,
})
const working = entry({ key: 'mail/m2/late', state: 'working', title: 'meta has unread mail', detail: 'Two asks.' })
const feedOf = (source: string, writtenAt: number, ...entries: FeedEntry[]): Feed =>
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

for (const source of ['herdarchy-mail', 'herdarchy-patrol'])
  describe(`the ${source} feed`, () => {
    const path = `${ROOT}/${source}.json`
    const file = (writtenAt: number, ...entries: FeedEntry[]): FeedFile => ({
      path,
      feed: feedOf(source, writtenAt, ...entries),
    })
    const stopped = (ledger: Ledger) => ledger.items.filter(i => i.ask === stoppedAsk(source))

    test('puts its open lines in Asks and the band, past the 6-hour drop, until the feed stops reporting them', () => {
      const old = entry({ at: NOW - FEED_TTL_MS * 2 })
      const done = entry({ key: 'mail/m3/stopped', state: 'done', title: 'Answered' })
      const ledger = applyFeedFiles(EMPTY, ROOT, [file(NOW, old, working, done)], NOW)

      expect(ledger.findings).toEqual([])
      expect(ledger.items).toMatchObject([
        { kind: 'task', ask: old.title, detail: old.detail, sourceManaged: true, feedKey: old.key },
        { kind: 'task', ask: working.title, detail: working.detail, sourceManaged: true, feedKey: working.key },
      ])
      expect(asks(ledger)).toEqual([old.title, working.title])
      expect(viewOf(ledger).needsYou.count).toBe(2)
      expect(band(ledger)).toMatchObject([{ id: 'needsYou', count: 2 }])
      expect(viewOf(ledger).needsYou.tasks.every(r => r.actions.length === 0)).toBe(true)

      const later = NOW + FEED_TTL_MS * 2
      const same = applyFeedFiles(ledger, ROOT, [file(later, old, working)], later)
      expect(same.items.map(i => i.id)).toEqual(ledger.items.map(i => i.id))
      expect(applyFeedFiles(same, ROOT, [file(later, old, working)], later)).toBe(same)

      const answered = applyFeedFiles(same, ROOT, [file(later, working)], later)
      expect(answered.items.map(i => i.feedKey)).toEqual([working.key])
      expect(viewOf(answered).needsYou.count).toBe(1)
    })

    test('keeps the time a row first showed when a later pass stamps it with the pass time', () => {
      const first = applyFeedFiles(EMPTY, ROOT, [file(NOW, entry({ at: NOW }))], NOW)
      const later = NOW + 120_000
      const next = applyFeedFiles(first, ROOT, [file(later, entry({ at: later }))], later)

      expect(next.items).toBe(first.items)
      expect(next.items).toMatchObject([{ feedKey: entry().key, at: NOW }])
    })

    test('closes the findings an older build made from the feed', () => {
      const legacy = applyFeedFiles(EMPTY, ROOT, [{ path, feed: feedOf('herdr-meta-patrol', NOW, working) }], NOW)
      expect(legacy.findings).toHaveLength(1)
      const ledger = applyFeedFiles(legacy, ROOT, [file(NOW, working)], NOW)

      expect(ledger.findings).toEqual([])
      expect(ledger.items.map(i => i.feedKey)).toEqual([working.key])
    })

    test('refuses the agent and the inbox model a close of its rows', () => {
      const stale = NOW + HERDARCHY_FEED_STALE_MS + 1
      const ledger = applyFeedFiles(EMPTY, ROOT, [file(NOW, entry())], stale)
      expect(asks(ledger)).toEqual([entry().title, stoppedAsk(source)])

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

    test('says once it stopped when its feed goes stale or away, and only after it was read', () => {
      expect(applyFeedFiles(EMPTY, ROOT, [], NOW)).toBe(EMPTY)

      const fresh = applyFeedFiles(EMPTY, ROOT, [file(NOW, entry())], NOW + HERDARCHY_FEED_STALE_MS)
      expect(fresh.herdarchyFeeds).toEqual([{ source, feedSource: path, writtenAt: NOW }])
      expect(stopped(fresh)).toEqual([])

      // A host that did not reread an unchanged file passes no feed for it: the rows and the last writtenAt carry.
      const late = NOW + HERDARCHY_FEED_STALE_MS + 1
      const stale = applyFeedFiles(fresh, ROOT, [{ path, feed: undefined }], late)
      expect(stopped(stale)).toMatchObject([{ kind: 'task', sourceManaged: true, at: NOW }])
      expect(stopped(stale)[0]?.detail).toContain('has not changed for over 4 minutes')
      expect(asks(stale)).toEqual([entry().title, stoppedAsk(source)])
      expect(band(stale)).toMatchObject([{ id: 'needsYou', count: 2 }])
      expect(applyFeedFiles(stale, ROOT, [{ path, feed: undefined }], late + 60_000)).toBe(stale)

      const back = applyFeedFiles(stale, ROOT, [file(late, entry())], late)
      expect(stopped(back)).toEqual([])
      expect(asks(back)).toEqual([entry().title])

      const gone = applyFeedFiles(back, ROOT, [{ path: OTHER, feed: feedOf('herdr-meta-patrol', late) }], late)
      expect(asks(gone)).toEqual([stoppedAsk(source)])
      expect(stopped(gone)[0]?.detail).toContain('feed file is gone')
      expect(viewOf(gone).needsYou.count).toBe(1)

      const unread = applyFeedFiles(back, ROOT, [{ path, feed: null }], late + HERDARCHY_FEED_STALE_MS + 1)
      expect(asks(unread)).toEqual([entry().title, stoppedAsk(source)])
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

test('names each stopped Herdarchy feed in plain words', () => {
  expect(stoppedAsk('herdarchy-mail')).toBe('Herdarchy mail is not running')
  expect(stoppedAsk('herdarchy-patrol')).toBe('Herdarchy patrol is not running')
})

test('shows a mail feed as the sweep writes it: its sweep row, findings and count row, each detail as written', () => {
  const path = `${ROOT}/herdarchy-mail.json`
  const sweep = entry({
    key: 'mail/sweep/failed',
    title: 'The mail sweep failed',
    detail: 'At 13:40 the agent list failed.',
  })
  const more = entry({
    key: 'mail/more',
    title: '3 more mail findings are not shown',
    detail: 'Inbox takes at most 40 rows.',
  })
  const pass = (at: number) => ({
    path,
    feed: feedOf('herdarchy-mail', at, ...[sweep, entry(), more].map(e => ({ ...e, at }))),
  })
  const ledger = applyFeedFiles(EMPTY, ROOT, [pass(NOW)], NOW)

  expect(ledger.items.map(i => [i.ask, i.detail, i.at])).toEqual(
    [sweep, entry(), more].map(e => [e.title, e.detail, NOW]),
  )
  expect(viewOf(ledger).needsYou.count).toBe(3)
  expect(applyFeedFiles(ledger, ROOT, [pass(NOW + 120_000)], NOW + 120_000).items).toBe(ledger.items)
})

test('keeps both Herdarchy feeds apart: each has its own rows and its own stopped row', () => {
  const mail = { path: `${ROOT}/herdarchy-mail.json`, feed: feedOf('herdarchy-mail', NOW, entry()) }
  const patrol = { path: `${ROOT}/herdarchy-patrol.json`, feed: feedOf('herdarchy-patrol', NOW, working) }
  const both = applyFeedFiles(EMPTY, ROOT, [mail, patrol], NOW)
  expect(asks(both)).toEqual([entry().title, working.title])

  const late = NOW + HERDARCHY_FEED_STALE_MS + 1
  const mailOnly = applyFeedFiles(both, ROOT, [{ ...mail, feed: feedOf('herdarchy-mail', late, entry()) }], late)
  expect(asks(mailOnly)).toEqual([entry().title, stoppedAsk('herdarchy-patrol')])
  expect(viewOf(mailOnly).needsYou.count).toBe(2)
})

test('a feed whose source does not start with herdarchy- stays hidden Progress outside Asks, as before', () => {
  for (const source of ['herdr-meta-patrol', 'claude-subagent-hook', 'mail-herdarchy']) {
    const ledger = applyFeedFiles(
      EMPTY,
      ROOT,
      [{ path: OTHER, feed: feedOf(source, NOW, working) }],
      NOW + HERDARCHY_FEED_STALE_MS * 10,
    )

    expect(ledger.items).toEqual([])
    expect(ledger.findings).toMatchObject([{ kind: 'progress', feedKey: working.key, feedOwned: true }])
    expect(ledger.herdarchyFeeds).toBeUndefined()
    expect(viewOf(ledger).needsYou.count).toBe(0)
    expect(band(ledger)).toEqual([])
    expect(close(ledger, ledger.findings[0]!.id).ledger.findings).toEqual([])
    const gone = applyFeedFiles(ledger, ROOT, [], NOW + HERDARCHY_FEED_STALE_MS * 10)
    expect(gone.items).toEqual([])
    expect(gone.closedFindings).toMatchObject([{ feedKey: working.key, outcome: 'done: no longer reported' }])
  }
})
