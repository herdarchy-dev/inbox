import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createInbox } from '../src/host'
import { deps, endWorld, makeCtx, pi, startWorld, state, w } from './host-harness'

beforeEach(startWorld)
afterEach(endWorld)

test('asks feed lines are counted asks in the panel, a stale or gone feed says it stopped, and progress feeds stay out', async () => {
  const root = join(w.dir, 'feeds')
  mkdirSync(root)
  const write = (source: string, title: string, writtenAt: number, displayName?: string) =>
    writeFileSync(
      join(root, `${source}.json`),
      JSON.stringify({
        version: 1,
        source,
        ...(displayName ? { displayName, target: 'asks', noExpiry: true, staleAfterMs: 240_000 } : {}),
        writtenAt,
        entries: [{ key: `${source}/1`, state: 'working', title, detail: 'Waiting.', at: writtenAt }],
      }),
    )
  write('herdarchy-mail', 'worker-a has not answered meta', w.clock, 'Herdarchy mail')
  write('herdarchy-patrol', 'worker-b is stuck on a dialog', w.clock - 300_000, 'Herdarchy patrol')
  write('herdr-meta-patrol', 'Train the model', w.clock)
  const inbox = createInbox(pi(), { ...deps(), feedPath: root })
  await inbox.feedWhenDue(makeCtx())
  const titles = async () => (await inbox.screen(makeCtx())).view.needsYou.tasks.map(r => r.title)

  expect(await titles()).toEqual([
    'worker-a has not answered meta',
    'worker-b is stuck on a dialog',
    'Herdarchy patrol is not running',
  ])
  expect((await inbox.screen(makeCtx())).view.needsYou.count).toBe(3)
  expect(state().ledger.findings.map((f: { title: string }) => f.title)).toEqual(['Train the model'])

  unlinkSync(join(root, 'herdarchy-mail.json'))
  await inbox.feedWhenDue(makeCtx())
  expect(await titles()).toEqual([
    'worker-b is stuck on a dialog',
    'Herdarchy patrol is not running',
    'Herdarchy mail is not running',
  ])
})
