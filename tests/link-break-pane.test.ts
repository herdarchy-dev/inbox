import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { w, world } from './hooks-world'
import { PANE, selectRow } from './hooks-helpers'

const URL = 'https://github.com/o/r/pull/9'

async function draw($: Engine, on: On, surface: 'terminal' | 'desktop', placement: 'dock' | 'inline', record: object) {
  const clock = mock.clock(on, { now: 1_000_000 })
  world($, on, [])
  w.paneState = { isShown: true, isFocused: true }
  await $.session.start({ cwd: '/tmp/project', surface, isInteractive: true })
  await $.tool.call({
    tool: 'mcp__inbox__record',
    kind: 'question',
    options: ['Yes', 'No'],
    rec: 'Yes',
    ...record,
  } as never)
  await clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, placement, bodyColumns: 100 } })
  await selectRow(pane, 'i1')
  await clock.settle()

  return (await pane.findAll({ type: 'Text' })).map(t => t.text ?? '')
}

for (const placement of ['dock', 'inline'] as const)
  for (const surface of ['terminal', 'desktop'] as const)
    test(`the ${surface} pane in ${placement} placement ${surface === 'terminal' ? 'ends' : 'does not end'} the line after a link in a question's context, reason and detail`, async ($, on) => {
      const texts = await draw($, on, surface, placement, {
        ask: 'Merge it?',
        context: `Context [PR 9](${URL})（ctx tail）`,
        detail: `Detail [PR 9](${URL})（det tail）`,
        why: `see [PR 9](${URL})（why tail）`,
      })
      for (const tail of ['ctx tail', 'det tail', 'why tail']) {
        const line = texts.find(t => t.includes(tail) && t.includes('PR 9'))
        expect(line, tail).toBeDefined()
        expect(/PR 9\n+（/.test(line!), `${tail}: ${JSON.stringify(line)}`).toBe(surface === 'terminal')
      }
    })

test('a selected inline row counts the line its title gains after a link, so its body is clipped one line shorter', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  world($, on, [])
  w.paneState = { isShown: true, isFocused: true }
  await $.session.start({ cwd: '/tmp/project', surface: 'terminal', isInteractive: true })
  const detail = Array.from({ length: 12 }, (_, n) => `detail line ${n + 1}`).join('\n')
  for (const ask of [`Merge [PR 9](${URL})？`, 'Ship the release now？'])
    await $.tool.call({ tool: 'mcp__inbox__record', kind: 'question', ask, detail, options: ['Yes', 'No'] } as never)
  await clock.settle()
  const pane = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, placement: 'inline', bodyColumns: 100, scroll: { offset: 0, bodyRows: 14 } },
  })
  const shown = async (id: string) => {
    await selectRow(pane, id)
    await clock.settle()
    const texts = (await pane.findAll({ type: 'Text' })).map(t => t.text ?? '')

    return Math.max(0, ...[...texts.join('\n').matchAll(/detail line (\d+)/g)].map(m => Number(m[1])))
  }
  const [linked, plain] = [await shown('i1'), await shown('i2')]
  expect(linked).toBe(plain - 1)
})
