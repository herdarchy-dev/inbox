import type { Away, DemoCopy, Dialog, LastAction, Ledger, RowNote, Session } from '../types'
import { emptySession, upgradeSession, type SavedSession } from './session-files'
import { sessionToolFields, TOOL_FIELDS } from './tool-schemas'
import { recorded } from './session-presses'
import { CLAUDE_CODE } from './model-text'
import type { AgentTool } from './tools'
import { exclusiveKeys, orderedKeys } from './session-host'
import { withDemoPresence } from './demo'
import { sessionView, type SessionView } from './session-view'
import { SETTLED_MS, type Holds } from './timing'
import { taskReminderSession } from './task-reminder'
import { taskTreeFromStatus } from './task-tree'
import { taskTreeWithReports } from './task-report'
import type { TaskTreeHandoff } from './task-projection'

/** The drawn conversation's session. `revision` counts its writes, so a write computed from an older one is retried. */
export type ModSession = Session & { revision: number }

export const NO_SESSION: ModSession = { ...emptySession(), revision: 0 }
export const PRESENT: Away = { lastActiveAt: 0, isAway: false, minute: 0 }
export const READ_FAILED_TEXT = 'Could not read the inbox.'
export const PR_POLL_MS = 2 * 60_000
export const AWAY_MS = 15 * 60_000
/** The conversations whose Status calls run one after another. They do not hold `queue`, so a ledger call never waits for one. */
export const resultsOrder = orderedKeys()

/** The conversation the session runs. /clear, /resume and /branch move it to another id, and each move is a new generation. */
export const conversation = { id: '', root: '', generation: 0 }

export type Owner = { id: string; generation: number }

export function currentOwner(): Owner {
  return { id: conversation.id, generation: conversation.generation }
}

export function isCurrent(owner: Owner): boolean {
  return owner.id === conversation.id && owner.generation === conversation.generation
}

export const MAX_TRIES = 20

/** Whether a session change touches saved fields; turn activity alone stays in memory. */
export function hasSavedChange(before: Session, after: Session): boolean {
  return (Object.keys(after) as (keyof Session)[]).some(key => key !== 'turn' && before[key] !== after[key])
}

/** A session change that landed: the session it read and the one it wrote, and whether that session is the drawn one. */
export type Changed = { before: Session; after: Session; isDrawn: boolean }

export type SavedRecord = SavedSession & { savedAt: number }

export const sessionKey = (id: string) => `s:${id}`

/** The conversations whose per-reply update runs now. */
export const updating = exclusiveKeys()

/**
 * The session a look draws: `session`, with the ledger, PR views, presses and turn counts of the sample while it shows,
 * and the sample's place and presence.
 */
function drawnSession(
  session: Session,
  drawn: Pick<DemoCopy, 'ledger' | 'stop' | 'prViews' | 'lastActions' | 'turns'>,
  isDemo: boolean,
  now: number,
): Session {
  const { ledger, stop, prViews, lastActions, turns } = drawn
  const s = {
    ...session,
    ledger,
    taskTree: isDemo ? taskTreeFromStatus(ledger.overview) : session.taskTree,
    stop,
    prViews,
    lastActions,
    presence: { ...session.presence, ...turns },
  }

  return isDemo ? withDemoPresence(s, now) : s
}

/** Builds the view state after the mod has read the engine-owned values. */
export function drawnState(
  session: Session,
  notes: Record<string, RowNote>,
  demo: DemoCopy | null,
  isDemoRecording: boolean,
  unreadable: string | null,
  conversationId: string,
  now: number,
  holds: Holds,
  settleWindowMs: number,
  taskReportQueue = '',
): DemoCopy & {
  patrolOwners: Ledger['patrolOwners']
  view: SessionView
  isDemo: boolean
  showsDemoNotices: boolean
  isUnread: boolean
  now: number
} {
  const { ledger, stop, prViews, lastActions, presence } = session
  const turns = { turnsStarted: presence.turnsStarted, turnsApplied: presence.turnsApplied }
  const drawn: DemoCopy = demo ?? {
    ledger,
    stop,
    prViews,
    lastActions,
    notes,
    turns,
    timelineTaskTree: session.taskTree,
  }
  const isUnread = demo === null && unreadable === conversationId
  const timelineTaskTree = taskTreeWithReports(drawn.timelineTaskTree, taskReportQueue, drawn.ledger.patrolOwners ?? [])
  const view = sessionView(
    drawnSession(session, drawn, demo !== null, now),
    now,
    settleWindowMs,
    holds,
    drawn.notes,
    timelineTaskTree,
  )

  return {
    ...drawn,
    patrolOwners: drawn.ledger.patrolOwners,
    timelineTaskTree,
    lastActions: view.lastActions,
    view,
    isDemo: demo !== null,
    showsDemoNotices: demo !== null && !isDemoRecording,
    isUnread,
    now,
  }
}

/** The `CLAUDE_CODE_ENTRYPOINT` values the desktop app gives the Claude Code sessions it starts. */
export const DESKTOP_APP_ENTRYPOINTS = ['claude-desktop', 'claude-desktop-3p']

/** An update a reload cut off reads as failed, so the next one catches up. */
export function cutOffUpdate<S extends Session>(s: S): S {
  return s.presence.isUpdating ? { ...s, presence: { ...s.presence, isUpdating: false, ledgerState: 'failed' } } : s
}

export function withPersonLine<S extends Session>(s: S, line: string): S {
  return { ...s, turn: { ...s.turn, person: s.turn.person === null ? line : `${s.turn.person}\n\n${line}` } }
}

/**
 * Gives an empty task tree the handoff's tasks, and adds its open asks once per source session; the source stays marked
 * after the recipient closes them. An ask's turn counted the outgoing session's prompts, and the mod compares it with
 * this session's turns, so the asks count back from -1 in their old order, before this session's first prompt.
 */
export function withTaskTreeHandoff<S extends Session>(s: S, handoff: TaskTreeHandoff): S {
  const taskTree = handoff.tree && s.taskTree.length === 0 ? handoff.tree : s.taskTree
  const isNewSource = handoff.asks.length > 0 && !s.askHandoffSources.includes(handoff.sourceSessionId)
  if (taskTree === s.taskTree && !isNewSource) return s
  const held = new Set(s.ledger.items.map(item => item.id))
  const carried = isNewSource ? handoff.asks.filter(item => !held.has(item.id)) : []
  const lastTurn = Math.max(...carried.map(item => item.turn))
  const asks = carried.map(item => ({ ...item, turn: item.turn - lastTurn - 1 }))
  const nextId = asks.reduce(
    (next, item) => Math.max(next, Number(/^i(\d+)$/.exec(item.id)?.[1] ?? 0) + 1),
    s.ledger.nextId,
  )
  return {
    ...s,
    taskTree,
    askHandoffSources: isNewSource ? [...s.askHandoffSources, handoff.sourceSessionId] : s.askHandoffSources,
    ledger: asks.length > 0 ? { ...s.ledger, items: [...s.ledger.items, ...asks], nextId } : s.ledger,
  }
}

export const needsSessionCatchUp = (
  isEmpty: boolean,
  presence: Session['presence'],
  isUnread: boolean,
  turns: number | null,
): boolean =>
  presence.ledgerState !== 'current' ||
  presence.turnsStarted > presence.turnsApplied ||
  (!isUnread && isEmpty && (turns ?? 0) > 0)

export const withDialog = (dialogs: Dialog[], dialog: Dialog): Dialog[] => [
  ...dialogs.filter(x => x.key !== dialog.key),
  dialog,
]

export const withoutDialog = (dialogs: Dialog[], key: string | null): Dialog[] =>
  key === null ? [] : dialogs.filter(x => x.key !== key)

export const latestHiddenNote = (
  notes: Record<string, RowNote>,
  drawnIds: ReadonlySet<string>,
  now: number,
): RowNote | undefined =>
  Object.entries(notes)
    .filter(([id, n]) => !drawnIds.has(id) && now - n.at < SETTLED_MS)
    .map(([, n]) => n)
    .sort((a, b) => b.at - a.at)[0]

/** Row presses keep only their PR records, whose rows outlive a conversation's items. */
export function withoutRowActions(lastActions: Record<string, LastAction>): Record<string, LastAction> {
  return Object.fromEntries(Object.entries(lastActions).filter(([k]) => !/^[if]\d+$/.test(k)))
}

/** The mod's answer to an inbox tool call in `s`, which asks only for fields the conversation's agent has. */
function answerToolCall(s: Session, tool: AgentTool, input: Record<string, unknown>, now: number) {
  const answer = recorded(CLAUDE_CODE, s, tool, input, now, sessionToolFields(s))

  return { ...answer, changedSavedState: hasSavedChange(s, answer.state) }
}

export function answerToolCallWithReminder(
  s: Session,
  tool: AgentTool,
  input: Record<string, unknown>,
  now: number,
  isMainAgent: boolean,
  isTasksCall: boolean,
) {
  const answer = answerToolCall(s, tool, input, now)
  const counted = taskReminderSession(answer.state, isMainAgent, isTasksCall)

  return { ...answer, state: counted.session, reminder: counted.reminder }
}

/** How the mod came to load a conversation: as the mod started, or after /clear, /resume or a fork in the session. */
export type LoadedBy = 'mod-start' | 'clear' | 'resume' | 'fork'

/**
 * `drawn` with the tool fields of the conversation the mod loads. Claude Code keeps the tools of a conversation's first
 * request when it resumes on a later build, so only a conversation the mod saw start gets this build's fields: one with
 * no turns as the mod starts, or one that /clear began. A saved conversation keeps what it saved, and a fork its
 * parent's. Any other, and one an older build saved, gets 0.3.0's.
 */
export function withLoadedToolFields<S extends Session>(
  drawn: S,
  by: LoadedBy,
  saved: SavedRecord | undefined,
  parent: SavedRecord | undefined,
  turns: number | null,
): S {
  const isSeenStarting = by === 'clear' || (by === 'mod-start' && turns === 0)
  const forkFields = () => (parent ? upgradeSession(parent).toolFields : drawn.toolFields)
  const toolFields = saved
    ? upgradeSession(saved).toolFields
    : by === 'fork'
      ? forkFields()
      : isSeenStarting
        ? TOOL_FIELDS
        : null

  return toolFields === drawn.toolFields ? drawn : { ...drawn, toolFields }
}

/**
 * `loaded`, a saved session, brought back into the drawn conversation `drawn`. A message it still waited on reads
 * unconfirmed, and its sent records go.
 */
export function broughtBack(drawn: Session, loaded: Session): Session {
  const lastActions = Object.fromEntries(
    Object.entries(loaded.lastActions).map(([id, a]) => [
      id,
      a.delivery?.state === 'queued' ? { ...a, delivery: { ...a.delivery, state: 'unconfirmed' as const } } : a,
    ]),
  )
  // The stop and the turn belong to the process that saved them. Whether a turn runs now is this process's.
  const { isTurnRunning } = drawn.presence

  return cutOffUpdate({
    ...loaded,
    lastActions,
    sent: [],
    stop: null,
    turn: emptySession().turn,
    presence: { ...loaded.presence, isTurnRunning },
  })
}
