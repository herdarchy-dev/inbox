import { expect, test } from 'claude-code/testing'

import { applyTaskOwnerFacts, observedTaskOwnerFact, taskOwnerKey, taskOwnerLabel } from '../hooks/task-facts'
import type { TaskNode } from '../types'

const NOW = 1_000_000
const owner = { machine: 'local', agent: 'worker-1' }
const task = (change: Partial<TaskNode> = {}): TaskNode => ({
  id: 'task-1',
  parentId: null,
  status: 'working',
  weight: 1,
  title: 'Build the feature',
  detail: '',
  notes: [],
  createdAt: NOW,
  updatedAt: NOW,
  history: [],
  links: { owner },
  ...change,
})

test('idle and done owners do not stall a working task', () => {
  const original = [task()]
  const idle = { [taskOwnerKey(owner)]: { state: 'idle' as const, since: NOW - 15 * 60_000 } }
  const done = { [taskOwnerKey(owner)]: { state: 'done' as const, since: NOW - 120_000 } }

  expect(applyTaskOwnerFacts(original, idle).stalledSince).toEqual({})
  expect(applyTaskOwnerFacts(original, done).stalledSince).toEqual({})
  expect(original[0]?.status).toBe('working')
})

test('unknown owner state adds no marker', () => {
  expect(applyTaskOwnerFacts([task()], {})).toMatchObject({ stalledSince: {} })
})

test('blocked and unreachable owners mark a working task stalled and format owner labels', () => {
  const blocked = { [taskOwnerKey(owner)]: { state: 'blocked' as const, since: NOW - 120_000 } }
  const remote = { machine: 'gpu-box', agent: 'korch' }
  const unreachable = { [taskOwnerKey(remote)]: { state: 'unreachable' as const, since: NOW - 60_000 } }

  expect(applyTaskOwnerFacts([task()], blocked).stalledSince).toEqual({ 'task-1': NOW - 120_000 })
  expect(applyTaskOwnerFacts([task({ links: { owner: remote } })], unreachable).stalledSince).toEqual({
    'task-1': NOW - 60_000,
  })
  expect(taskOwnerLabel(owner, blocked)).toBe('worker-1 · blocked')
  expect(taskOwnerLabel(remote, unreachable)).toBe('korch@gpu-box · unreachable')

  const gone = { [taskOwnerKey(owner)]: { state: 'gone' as const, since: NOW - 30_000 } }
  expect(applyTaskOwnerFacts([task()], gone).stalledSince).toEqual({ 'task-1': NOW - 30_000 })
  expect(applyTaskOwnerFacts([task({ status: 'waits-on-other' })], gone).stalledSince).toEqual({})
  expect(taskOwnerLabel(owner, gone)).toBe('worker-1 · gone')
})

test('a repeated non-working observation retains its start time', () => {
  expect(observedTaskOwnerFact({ state: 'blocked', since: 10 }, 'blocked', 20)).toEqual({ state: 'blocked', since: 10 })
  expect(observedTaskOwnerFact({ state: 'working', since: 10 }, 'idle', 20)).toEqual({ state: 'idle', since: 20 })
})
