import { expect, test } from 'claude-code/testing'

import { fetchPrs, TASK_OWNER_FETCH_LIMIT } from '../hooks/host-prs'
import type { Run } from '../hooks/gh'
import { NO_PR_SHARED } from '../hooks/pr-fetch'
import { taskPrCiState } from '../hooks/pr-query'
import { emptySession } from '../hooks/session-files'
import { taskOwnerKey } from '../hooks/task-facts'
import type { SessionHost } from '../hooks/session-host'
import { prNodeOf, prsAnswerOf, queriedPrs } from './gh-answers'
import type { PrAnswer, ViewJson } from './gh-answers'
import type { Session, TaskNode } from '../types'

const NOW = 1_000_000

const viewJson = (ref: string, state = 'OPEN'): ViewJson => {
  const [repo, number] = ref.split('#') as [string, string]
  return { number: Number(number), title: `Work ${number}`, url: `https://github.com/${repo}/pull/${number}`, state }
}

type Answer = { exitCode: number; stdout: string; stderr: string }

function ghStandIn(answerOf: (number: string, repo: string) => PrAnswer) {
  const queried: string[][] = []
  const commands: string[][] = []
  const run = async (args: string[]): Promise<Answer> => {
    commands.push(args)
    if (!args.includes('graphql')) return { exitCode: 1, stdout: '', stderr: 'no pull requests found' }
    const query = args.find(arg => arg.startsWith('query='))!.slice('query='.length)
    queried.push(queriedPrs(query).map(pr => `${pr.repo}#${pr.number}`))
    return { exitCode: 0, stdout: prsAnswerOf(query, answerOf, 'me'), stderr: '' }
  }

  return { run, queried, commands }
}

function hostOf(run: (args: string[]) => Promise<Answer>, start: Session, ownerRun?: Run, queue = '') {
  let state = start
  let shared = NO_PR_SHARED
  const host: Pick<SessionHost<Session>, 'now' | 'read' | 'update' | 'gh' | 'run' | 'taskReportQueue'> = {
    now: () => NOW,
    taskReportQueue: async () => queue,
    read: async () => state,
    update: async change => (state = await change(state)),
    run: ownerRun,
    gh: {
      shared: {
        read: async () => shared,
        write: async change => {
          shared = change(shared)
        },
      },
      find: async () => 'gh',
      forget: () => {},
      run: () => run,
      noteMissing: () => {},
    },
  }

  return { host, state: () => state }
}

const taskWithOwner = (id: string, agent: string): TaskNode => ({
  ...taskWithPr(id, `https://github.com/acme/app/pull/${id.slice(1) || '1'}`),
  links: { owner: { machine: 'local', agent } },
})

const taskWithPr = (id: string, pr: string): TaskNode => ({
  id,
  parentId: null,
  status: 'working',
  weight: 1,
  title: 'Build the feature',
  detail: '',
  notes: [],
  createdAt: NOW,
  updatedAt: NOW,
  history: [],
  links: { pr },
})

test('tracked merged PRs complete and save a task history event', async () => {
  const ref = 'acme/app#7'
  const url = 'https://github.com/acme/app/pull/7'
  const base = emptySession()
  const start = { ...base, ledger: { ...base.ledger, prs: [ref] }, taskTree: [taskWithPr('t1', url)] }
  const gh = ghStandIn((number, repo) => {
    const view = viewJson(`${repo}#${number}`, 'MERGED')
    view.statusCheckRollupState = 'FAILURE'
    view.statusCheckRollup = [{ __typename: 'CheckRun', name: 'tests', status: 'COMPLETED', conclusion: 'SUCCESS' }]
    return { node: prNodeOf(view) }
  })
  const { host, state } = hostOf(gh.run, start)

  await fetchPrs(host, false)

  expect(gh.queried).toEqual([[ref]])
  expect(state().taskTree[0]).toMatchObject({
    status: 'done',
    history: [{ source: 'pr', kind: 'completed', detail: url }],
  })
  expect(state().taskPrCiStates[url]).toBe('failing')
})

test('untracked closed PRs warn, and a failed GitHub fetch changes no task fact or warning', async () => {
  const url = 'https://github.com/acme/app/pull/8'
  const start = { ...emptySession(), taskTree: [taskWithPr('t1', url)] }
  const successful = ghStandIn((number, repo) => ({ node: prNodeOf(viewJson(`${repo}#${number}`, 'CLOSED')) }))
  const first = hostOf(successful.run, start)

  await fetchPrs(first.host, false)

  expect(first.state().taskTree[0]?.status).toBe('working')
  expect(first.state().taskFactWarnings).toEqual([{ taskId: 't1', pr: url, message: 'PR closed without merge' }])

  const failed = hostOf(async () => ({ exitCode: 1, stdout: '', stderr: 'HTTP 502' }), start)
  await fetchPrs(failed.host, false)
  expect(failed.state().taskTree).toEqual(start.taskTree)
  expect(failed.state().taskFactWarnings).toEqual([])
})

test('maps task PR CI states, including no rollup', () =>
  expect(['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED', undefined].map(taskPrCiState).join()).toBe(
    'passing,failing,failing,pending,pending,not-run',
  ))

test('a GitHub Enterprise task PR is queried on its own host and a merge completes its task', async () => {
  const url = 'https://git.example.org/acme/app/pull/17'
  const start = { ...emptySession(), taskTree: [taskWithPr('t1', url)] }
  const ghe = ghStandIn((number, repo) => ({
    node: prNodeOf({
      number: Number(number),
      title: 'Work',
      url: `https://git.example.org/${repo}/pull/${number}`,
      state: 'MERGED',
    }),
  }))
  const { host, state } = hostOf(ghe.run, start)

  await fetchPrs(host, false)

  const hostQueries = ghe.commands.filter(args => args.includes('graphql') && args.includes('--hostname'))
  expect(hostQueries).toHaveLength(1)
  expect(hostQueries[0]).toContain('git.example.org')
  expect(ghe.commands.filter(args => args.includes('graphql') && !args.includes('--hostname'))).toEqual([])
  expect(ghe.queried).toEqual([['acme/app#17']])
  expect(state().taskTree[0]).toMatchObject({
    status: 'done',
    history: [{ source: 'pr', kind: 'completed', detail: url }],
  })
})

test('a task PR URL with a port is not sent to gh and does not show a fetch error', async () => {
  const url = 'https://git.example.org:8443/acme/app/pull/18'
  const start = { ...emptySession(), taskTree: [taskWithPr('t1', url)] }
  const gh = ghStandIn(() => null)
  const { host, state } = hostOf(gh.run, start)

  await fetchPrs(host, false)

  expect(gh.commands.filter(args => args.includes('graphql'))).toEqual([])
  expect(state().taskTree[0]?.status).toBe('working')
  expect(state().taskFactWarnings).toEqual([])
})

test('untracked task PR checks are capped at eight per poll and continue after the saved cursor', async () => {
  const tasks = Array.from({ length: 10 }, (_, n) =>
    taskWithPr(`t${n + 1}`, `https://github.com/acme/app/pull/${n + 1}`),
  )
  const start = { ...emptySession(), taskTree: tasks }
  const gh = ghStandIn((number, repo) => ({ node: prNodeOf(viewJson(`${repo}#${number}`)) }))
  const { host, state } = hostOf(gh.run, start)

  await fetchPrs(host, false)
  expect(gh.queried).toEqual([Array.from({ length: 8 }, (_, n) => `acme/app#${n + 1}`)])
  expect(state().taskPrFactCursor).toBe('https://github.com/acme/app/pull/8')

  await fetchPrs(host, false)
  expect(gh.queried[1]).toEqual([
    'acme/app#9',
    'acme/app#10',
    'acme/app#1',
    'acme/app#2',
    'acme/app#3',
    'acme/app#4',
    'acme/app#5',
    'acme/app#6',
  ])
})

test('each owner pass gets the named local Herdr status and keeps its first idle time', async () => {
  const owner = { machine: 'local', agent: 'worker-1' }
  const key = taskOwnerKey(owner)
  const start = {
    ...emptySession(),
    taskTree: [taskWithOwner('t1', owner.agent)],
    taskOwnerFacts: { [key]: { state: 'idle' as const, since: NOW - 15 * 60_000 } },
  }
  const calls: string[][] = []
  const run: Run = async args => {
    calls.push(args)
    return {
      code: 0,
      stdout: JSON.stringify({ result: { agent: { agent_status: 'idle' } } }),
      stderr: '',
    }
  }
  const gh = ghStandIn(() => null)
  const { host, state } = hostOf(gh.run, start, run)

  await fetchPrs(host, false)
  await fetchPrs(host, false)

  expect(calls).toEqual([['herdr', 'agent', 'get', owner.agent]])
  expect(state().taskOwnerFacts[key]).toEqual({ state: 'idle', since: NOW - 15 * 60_000 })
})

test('failed owner lookups leave task facts and warnings unchanged', async () => {
  const start = { ...emptySession(), taskTree: [taskWithOwner('t1', 'worker-1')] }
  const run: Run = async () => ({ code: -1, stdout: '', stderr: 'not found' })
  const gh = ghStandIn(() => null)
  const { host, state } = hostOf(gh.run, start, run)

  await fetchPrs(host, false)

  expect(state().taskTree).toEqual(start.taskTree)
  expect(state().taskOwnerFacts).toEqual({})
  expect(state().taskFactWarnings).toEqual([])
})

test('owner fetches are bounded to five local owners per pass', async () => {
  const tasks = Array.from({ length: TASK_OWNER_FETCH_LIMIT + 2 }, (_, index) =>
    taskWithOwner(`t${index}`, `worker-${index}`),
  )
  const start = { ...emptySession(), taskTree: tasks }
  const calls: string[][] = []
  const run: Run = async args => {
    calls.push(args)
    return {
      code: 0,
      stdout: JSON.stringify({ result: { agent: { agent_status: 'working' } } }),
      stderr: '',
    }
  }
  const gh = ghStandIn(() => null)
  const { host } = hostOf(gh.run, start, run)

  await fetchPrs(host, false)

  expect(calls).toHaveLength(TASK_OWNER_FETCH_LIMIT)
  expect(calls.every(args => args.slice(0, 3).join(' ') === 'herdr agent get')).toBe(true)
})

test('a missing owner is recorded as gone', async () => {
  const start = { ...emptySession(), taskTree: [taskWithOwner('t1', 'worker-1')] }
  const run: Run = async () => ({
    code: 1,
    stdout: '',
    stderr: JSON.stringify({ error: { code: 'agent_not_found' } }),
  })
  const { host, state } = hostOf(ghStandIn(() => null).run, start, run)

  await fetchPrs(host, false)

  expect(Object.values(state().taskOwnerFacts).map(fact => fact.state)).toEqual(['gone'])
})

test('a queued task owner is still asked about, so its idle state shows', async () => {
  const queued = { ...taskWithOwner('t1', 'worker-1'), status: 'queued' as const }
  const start = { ...emptySession(), taskTree: [queued] }
  const run: Run = async () => ({
    code: 0,
    stdout: JSON.stringify({ result: { agent: { agent_status: 'idle' } } }),
    stderr: '',
  })
  const { host, state } = hostOf(ghStandIn(() => null).run, start, run)

  await fetchPrs(host, false)

  expect(Object.values(state().taskOwnerFacts).map(fact => fact.state)).toEqual(['idle'])
})

test('an owner only a queued task names is never recorded as gone, but one a working task names is', async () => {
  const queued = { ...taskWithOwner('t1', 'not-started'), status: 'queued' as const }
  const run: Run = async () => ({
    code: 1,
    stdout: '',
    stderr: JSON.stringify({ error: { code: 'agent_not_found' } }),
  })
  const only = hostOf(ghStandIn(() => null).run, { ...emptySession(), taskTree: [queued] }, run)
  await fetchPrs(only.host, false)
  expect(only.state().taskOwnerFacts).toEqual({})

  const both = hostOf(
    ghStandIn(() => null).run,
    { ...emptySession(), taskTree: [queued, taskWithOwner('t2', 'not-started')] },
    run,
  )
  await fetchPrs(both.host, false)
  expect(Object.values(both.state().taskOwnerFacts).map(fact => fact.state)).toEqual(['gone'])
})

test('a queued task whose owner has reported shows as started, so a missing owner is recorded as gone', async () => {
  const queued = { ...taskWithOwner('t1', 'w'), status: 'queued' as const }
  const run: Run = async () => ({
    code: 1,
    stdout: '',
    stderr: JSON.stringify({ error: { code: 'agent_not_found' } }),
  })
  const queue = JSON.stringify({ from: 'w', machine: 'local', text: 'STATUS running', t: NOW / 1000 })
  const { host, state } = hostOf(ghStandIn(() => null).run, { ...emptySession(), taskTree: [queued] }, run, queue)

  await fetchPrs(host, false)

  expect(Object.values(state().taskOwnerFacts).map(fact => fact.state)).toEqual(['gone'])
})

test('a missing queued-only owner drops its earlier idle fact instead of keeping it', async () => {
  const queued = { ...taskWithOwner('t1', 'q'), status: 'queued' as const }
  const key = taskOwnerKey({ machine: 'local', agent: 'q' })
  const start = {
    ...emptySession(),
    taskTree: [queued],
    taskOwnerFacts: { [key]: { state: 'idle' as const, since: NOW - 60_000 } },
  }
  const run: Run = async () => ({
    code: 1,
    stdout: '',
    stderr: JSON.stringify({ error: { code: 'agent_not_found' } }),
  })
  const { host, state } = hostOf(ghStandIn(() => null).run, start, run)

  await fetchPrs(host, false)

  expect(state().taskOwnerFacts).toEqual({})
})
