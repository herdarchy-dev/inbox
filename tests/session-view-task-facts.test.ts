import { expect, test } from 'claude-code/testing'

import { applyFeed, applyFeedFiles } from '../hooks/feed'
import type { Feed } from '../hooks/feed'
import { EMPTY } from '../hooks/ledger'
import { sessionView } from '../hooks/session-view'
import { emptySession } from '../hooks/session-files'
import { taskOwnerKey } from '../hooks/task-facts'
import type { TaskNode } from '../types'

const NOW = 1_000_000
const owner = { machine: 'local', agent: 'worker-1' }
const task: TaskNode = {
  id: 'task-1',
  parentId: null,
  status: 'working',
  weight: 2,
  title: 'Build the feature',
  detail: '',
  notes: [],
  createdAt: NOW,
  updatedAt: NOW,
  history: [],
  links: { owner },
}

test('a blocked owner stalls a working task while idle keeps it in progress with a live owner label', () => {
  const since = NOW - 20 * 60_000
  const blocked = sessionView(
    {
      ...emptySession(),
      taskTree: [task],
      taskOwnerFacts: { [taskOwnerKey(owner)]: { state: 'blocked', since } },
    },
    NOW,
    30_000,
  )
  expect(blocked.taskStalledSince).toEqual({ 'task-1': since })
  expect(blocked.taskProgressSegments).toMatchObject({ total: 2, stalled: 2, working: 0 })
  expect(blocked.statusPage.progressSegments).toMatchObject({ total: 2, stalled: 2, working: 0 })
  expect(blocked.timeline.rows[0]?.ownerLabel).toBe('worker-1 · blocked')

  const idle = sessionView(
    {
      ...emptySession(),
      taskTree: [task],
      taskOwnerFacts: { [taskOwnerKey(owner)]: { state: 'idle', since } },
    },
    NOW,
    30_000,
  )
  expect(idle.taskStalledSince).toEqual({})
  expect(idle.timeline.rows[0]?.ownerLabel).toBe('worker-1 · idle')
  expect(idle.timeline.progressCard.statusLabel).toBe('In progress')
})

test('a four-segment remote root patrol feed populates owner state and marks unreachable machines stalled', () => {
  const patrol: Feed = {
    version: 1,
    source: 'herdr-meta-patrol',
    writtenAt: NOW,
    entries: [
      {
        key: 'herdr/builder/root/korch',
        state: 'done',
        title: 'korch: done',
        detail: 'Waiting on review',
        at: NOW - 60_000,
      },
    ],
  }
  const ledger = applyFeedFiles(EMPTY, '/feed', [{ path: '/feed/herdr-builder.json', feed: patrol }], NOW)
  const remoteTask = { ...task, links: { owner: { machine: 'builder', agent: 'korch' } } }
  const settled = sessionView({ ...emptySession(), ledger, taskTree: [remoteTask] }, NOW, 30_000)
  expect(settled.taskStalledSince).toEqual({})
  expect(settled.timeline.rows[0]?.ownerLabel).toBe('korch@builder · done')

  const unreachableFeed: Feed = {
    ...patrol,
    entries: [
      ...patrol.entries,
      {
        key: 'herdr/builder/_machine',
        state: 'blocked',
        title: 'builder: unreachable',
        detail: 'unreachable since 01:22',
        at: NOW - 10_000,
      },
    ],
  }
  const unreachableLedger = applyFeedFiles(
    EMPTY,
    '/feed',
    [{ path: '/feed/herdr-builder.json', feed: unreachableFeed }],
    NOW,
  )
  const unreachable = sessionView({ ...emptySession(), ledger: unreachableLedger, taskTree: [remoteTask] }, NOW, 30_000)
  expect(unreachable.taskStalledSince).toEqual({ 'task-1': NOW - 10_000 })
  expect(unreachable.timeline.rows[0]?.ownerLabel).toBe('korch@builder · unreachable')
})

test('a remote Progress row without explicit owner state and time stays unmarked', () => {
  const feed: Feed = {
    version: 1,
    source: 'herdr-meta-patrol',
    writtenAt: NOW,
    entries: [{ key: 'remote/work', state: 'blocked', title: 'Remote work', detail: 'Waiting.', at: NOW - 60_000 }],
  }
  const ledger = applyFeed(EMPTY, feed, NOW, '/feed/remote.json')

  expect(sessionView({ ...emptySession(), ledger }, NOW, 30_000).feedStalledSince).toEqual({})
})

test('a remote patrol row with an agent key and state time marks its Progress row', () => {
  const feed: Feed = {
    version: 1,
    source: 'herdr-meta-patrol',
    writtenAt: NOW,
    entries: [
      {
        key: 'herdr/builder/worker-2',
        state: 'blocked',
        title: 'Remote work',
        detail: 'Waiting.',
        at: NOW - 20 * 60_000,
      },
    ],
  }
  const ledger = applyFeed(EMPTY, feed, NOW, '/feed/remote.json')
  const view = sessionView(
    {
      ...emptySession(),
      ledger,
      taskTree: [{ ...task, links: { owner: { machine: 'builder', agent: 'worker-2' } } }],
    },
    NOW,
    30_000,
  )

  expect(view.taskStalledSince).toEqual({ 'task-1': NOW - 20 * 60_000 })
  expect(view.feedStalledSince).toEqual({ f1: NOW - 20 * 60_000 })
})

test('a patrol owner that is no longer reported does not keep markers or warnings', () => {
  const path = '/feed/remote.json'
  const patrol: Feed = {
    version: 1,
    source: 'herdr-meta-patrol',
    writtenAt: NOW,
    entries: [
      {
        key: 'herdr/builder/worker-2',
        state: 'blocked',
        title: 'Remote work',
        detail: 'Waiting.',
        at: NOW,
      },
    ],
  }
  const emptyPatrol: Feed = { version: 1, source: 'herdr-meta-patrol', writtenAt: NOW + 1, entries: [] }
  const ledger = applyFeed(applyFeed(EMPTY, patrol, NOW, path), emptyPatrol, NOW + 1, path)
  const view = sessionView(
    {
      ...emptySession(),
      ledger,
      taskTree: [{ ...task, links: { owner: { machine: 'builder', agent: 'worker-2' } } }],
    },
    NOW + 1,
    30_000,
  )

  expect(ledger.closedFindings[0]?.ownerFact).toEqual({ state: 'blocked', since: NOW })
  expect(view.taskStalledSince).toEqual({})
  expect(view.feedStalledSince).toEqual({})
  expect(view.taskFactWarnings).toEqual([])
})

test('a gone owner shows on working rows only: a queued row never shows gone, and its other owner states stay', () => {
  const since = NOW - 60_000
  const queued = { ...task, id: 'task-2', status: 'queued' as const, links: { owner } }
  const gone = sessionView(
    {
      ...emptySession(),
      taskTree: [task, queued],
      taskOwnerFacts: { [taskOwnerKey(owner)]: { state: 'gone', since } },
    },
    NOW,
    30_000,
  )
  expect(gone.timeline.rows.map(row => row.ownerLabel)).toEqual(['worker-1 · gone', 'worker-1'])

  const idle = sessionView(
    {
      ...emptySession(),
      taskTree: [queued],
      taskOwnerFacts: { [taskOwnerKey(owner)]: { state: 'idle', since } },
    },
    NOW,
    30_000,
  )
  expect(idle.timeline.rows[0]?.ownerLabel).toBe('worker-1 · idle')
})
