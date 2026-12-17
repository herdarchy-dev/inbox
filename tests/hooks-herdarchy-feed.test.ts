import { expect, mock, test } from 'claude-code/testing'

import { FEED_POLL_MS, HERDARCHY_FEED_STALE_MS } from '../hooks/feed'
import { w, world } from './hooks-world'
import { BAND, PANE, sidebarTokens } from './hooks-helpers'

const NOW = 1_000_000_000
const feedFile = (source: string, title: string, state: string) =>
  JSON.stringify({
    version: 1,
    source,
    writtenAt: NOW,
    entries: [{ key: `${source}/1`, state, title, detail: 'Asked about the rebase.', at: NOW }],
  })

for (const look of ['terminal', 'desktop'] as const)
  test(`the ${look} look shows Herdarchy feed lines in Asks and the band, and says when a feed stops`, async ($, on) => {
    const clock = mock.clock(on, { now: NOW })
    world($, on, [], { INBOX_FEED: '/feeds', HERDR_PANE_ID: 'p1' })
    w.folders.push('/feeds')
    w.written['/feeds/herdarchy-mail.json'] = feedFile('herdarchy-mail', 'worker-a has not answered meta', 'blocked')
    w.written['/feeds/herdarchy-patrol.json'] = feedFile('herdarchy-patrol', 'worker-b is stuck on a dialog', 'working')
    w.written['/feeds/herdr-local.json'] = feedFile('herdr-meta-patrol', 'Train the model', 'working')
    await $.session.start({ cwd: '/tmp/project', surface: look, isInteractive: true })
    await clock.advance(FEED_POLL_MS)
    await clock.settle()
    const pane = await $.ui.mount({ ...PANE, surface: look, props: { ...PANE.props, bodyColumns: 120 } })
    await clock.settle()
    // An open row draws its title as text. A closed one draws it as its title button's label in the terminal, and as
    // its row client's title on desktop.
    const shown = async () =>
      [
        ...(await pane.findAll({ type: 'Text' })).map(t => t.text ?? ''),
        ...(await pane.findAll({ type: 'Button' })).map(b => String(b.props.label ?? '')),
        ...(await pane.findAll({ type: 'Client' })).map(c => String((c.props.props as { title?: string }).title ?? '')),
      ].join('\n')

    expect(await shown()).toContain('worker-a has not answered meta')
    expect(await shown()).toContain('Asked about the rebase.')
    expect(await shown()).not.toContain('Blocked: ')
    expect(await shown()).toContain('worker-b is stuck on a dialog')
    expect(await shown()).not.toContain('Train the model')
    expect(sidebarTokens()['inbox-needs-you']).toBe('2')
    if (look === 'terminal')
      expect(
        await (await $.ui.mount({ plugin: 'inbox', surface: look, ...BAND })).find({ text: /Asks 2/ }),
      ).toBeDefined()

    await clock.advance(HERDARCHY_FEED_STALE_MS + FEED_POLL_MS)
    await clock.settle()
    expect(await shown()).toContain('Herdarchy mail is not running')
    expect(await shown()).toContain('Herdarchy patrol is not running')
    expect(await shown()).toContain('worker-a has not answered meta')
    expect(sidebarTokens()['inbox-needs-you']).toBe('4')
  })
