import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { h, render } from 'preact'
import { Window } from 'happy-dom'

import { applyFeed, applyFeedFiles, parseFeed } from '../../hooks/feed'
import { EMPTY } from '../../hooks/ledger'
import { viewOf } from '../src/core'
import { emptyState } from '../src/state'
import { shownTabs } from '../../hooks/tabs'

const window = new Window()
Object.assign(globalThis, {
  window,
  document: window.document,
  Event: window.Event,
  matchMedia: window.matchMedia.bind(window),
})
const { tabState } = await import('../src/tab-state')
const { TabBar } = await import('../src/tab-chrome')
after(() => window.happyDOM.close())

test('Progress feed entries stay saved while the removed Codex tab does not draw them', () => {
  const now = Date.now()
  const state = emptyState('s1')
  state.ledger = applyFeed(
    EMPTY,
    parseFeed(
      JSON.stringify({
        version: 1,
        source: 'herdr-meta-patrol',
        writtenAt: now,
        entries: [
          {
            key: 'machine/worker',
            state: 'working',
            title: 'Implement the progress feed',
            detail: 'Update state.',
            at: now,
          },
        ],
      }),
    )!,
    now,
  )
  const view = viewOf(state, now)
  assert.equal(state.ledger.findings[0]?.kind, 'progress')
  assert.equal(state.ledger.findings[0]?.title, 'Implement the progress feed')
  assert.ok(!shownTabs(true, true).some(tab => tab.id === 'findings'))
  assert.ok(!view.needsYou.legacyFindings.some(row => row.title === 'Implement the progress feed'))
})

test('the Codex tab draws untracked live work as a warning banner', () => {
  const now = Date.now()
  const state = emptyState('s1')
  state.ledger.untrackedWork = [
    {
      key: 'herdr/local/meta-worker/untracked-work',
      title: 'meta-worker',
      detail: 'working agent has no open item',
      at: now,
      feedSource: '/feed/herdr-local.json',
    },
  ]
  const view = { ...viewOf(state, now), thread: 's1', devPage: '', isFetchingPrs: false, isGhMissing: false }
  tabState.view = view
  tabState.tab = 'needsYou'
  const root = document.createElement('div')
  render(h(TabBar, { v: view }), root)
  assert.match(root.textContent ?? '', /Untracked work/)
  assert.match(root.textContent ?? '', /meta-worker/)
})

test('the Codex tab lists asks feed lines as tasks in Asks and counts them on its badge, and leaves progress feeds out', () => {
  const now = Date.now()
  const state = emptyState('s1')
  const file = (source: string, title: string, asks = false) => ({
    path: `/feeds/${source}.json`,
    feed: parseFeed(
      JSON.stringify({
        version: 1,
        source,
        ...(asks ? { displayName: source, target: 'asks', noExpiry: true, staleAfterMs: 240_000 } : {}),
        writtenAt: now,
        entries: [{ key: `${source}/1`, state: 'working', title, detail: 'Waiting.', at: now }],
      }),
    ),
  })
  state.ledger = applyFeedFiles(
    EMPTY,
    '/feeds',
    [
      file('herdarchy-mail', 'worker-a has not answered meta', true),
      file('herdarchy-patrol', 'worker-b is stuck on a dialog', true),
      file('herdr-meta-patrol', 'Train the model', false),
    ],
    now,
  )
  const view = { ...viewOf(state, now), thread: 's1', devPage: '', isFetchingPrs: false, isGhMissing: false }
  assert.deepEqual(
    view.needsYou.tasks.map(row => row.title),
    ['worker-a has not answered meta', 'worker-b is stuck on a dialog'],
  )
  assert.equal(view.needsYou.count, 2)
  tabState.view = view
  tabState.tab = 'needsYou'
  const root = document.createElement('div')
  render(h(TabBar, { v: view }), root)
  assert.equal(root.querySelector('.count.tone-needsYou')?.textContent, '2')
})
