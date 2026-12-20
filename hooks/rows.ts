import type { Item, Closed, PressKind, Finding } from '../types'
import { closedState } from './ledger-close'
import type { ClosedState } from './ledger-close'
import { clipLabel, ago, cutForEllipsis } from './text'
import { linkLabel } from './inline'
import { capitalized } from './press-labels'
import type { HelpStep } from './help-steps'
import type { RowPress } from './presses'
import { offersUndo } from './pressed'
import { RUNNING_MARK, SUBJECT_MARKS, CLOSED_MARKS } from './help'
import { canUndoClose } from './timing'
import { baseName } from './open-targets'
import type { Feedback } from './feedback'
import type { InboxView } from './view'

export const OPTIONS_FOLD_AT = 5
export const OPTION_LABEL_CHARS = 32
/**
 * The dot between parts of a drawn line, as "title · 3m ago", set apart by spaces wider than a space. The one before
 * it is a figure space, which never breaks, so a wrapped line ends with the dot instead of starting with it.
 */
export const DOT = '\u2007·\u2002'

export const NEEDS_YOU_GROUPS: { kind: Item['kind']; title: string; list: 'questions' | 'tasks' }[] = [
  { kind: 'question', title: 'Questions', list: 'questions' },
  { kind: 'task', title: 'Tasks', list: 'tasks' },
]
export const CLOSED_SHOWN = 3

export type ClosedDelivery = 'held' | 'sending' | 'queued' | 'unconfirmed' | { error: string; canUndo: boolean } | null

export type RowState =
  | { is: 'open' }
  | { is: 'handedOff' }
  | { is: 'held'; label: string; at: number }
  | {
      is: 'settled'
      label: string
      at: number
      canUndo: boolean
      /** The held answer's deadline, so each look ends Undo when it is sent. */
      undoUntil?: number
      /** Whether this kind of close offers Undo while Undo lasts. `canUndo` is whether Undo is on offer now. */
      offersUndo: boolean
      delivery: ClosedDelivery
      closedAs: ClosedState
      /** The words of a reply sent after the close, which the label reads with. */
      reply?: string
    }

export type SettledState = Extract<RowState, { is: 'settled' }>

/**
 * The state of a row closed at `at`, drawn in place with its outcome. Its close sets whether it offers Undo. An
 * answer pressed in the inbox offers it too, while its message waits for the settle window to pass.
 */
export function closedRowState(
  closed: Pick<Closed, 'how' | 'outcome' | 'isSentToAgent'> & { askedAs?: string },
  at: number,
  now: number,
  settleWindowMs: number,
  delivery: ClosedDelivery,
  isPressedAnswer = false,
  answerUndoUntil?: number,
): SettledState {
  const canUndoAnswer = isPressedAnswer && delivery === 'held' && answerUndoUntil !== undefined && now < answerUndoUntil

  return {
    is: 'settled',
    label: outcomeLabel(closed),
    at,
    canUndo: canUndoAnswer || canUndoClose(closed, at, now, settleWindowMs),
    ...(canUndoAnswer ? { undoUntil: answerUndoUntil } : {}),
    offersUndo: isPressedAnswer || offersUndo(closed),
    closedAs: closedState(closed),
    delivery,
  }
}

export type Look = 'terminal' | 'desktop' | 'codex' | 'omp' | 'herdr'
export type ModLook = Exclude<Look, 'codex' | 'omp' | 'herdr'>

export const isTerminalLike = (look: Look) => look === 'terminal' || look === 'omp'

export type ActionEmphasis = 'primary' | 'normal' | 'quiet'
export type ActionIcon = 'done' | 'retry' | 'open' | 'copy' | 'run'

export const ROW_COPY = {
  retry: 'Try again',
  send: 'Send',
  cancel: 'Cancel',
  discard: 'Discard',
  clickField: 'Click the field to type',
  relevantFile: 'Relevant file: ',
  allOptions: (count: number) => `All ${count} options`,
  undo: 'Undo',
  reopen: 'Reopen',
} as const

/** The stop banner's button: Resume, and Resuming… while its message is on its way. */
export function resumeLabel(isSending: boolean): string {
  return isSending ? 'Resuming…' : 'Resume'
}

/**
 * The press a Closed line offers: Undo after its notification was refused, else Reopen on a row the person dismissed,
 * which stays reachable for the rest of the session. Reopening loses nothing, since a dismissal sent nothing.
 */
export function closedLineAction(d: {
  id: string
  how: Closed['how']
  delivery: ClosedDelivery
}): { label: string; press: RowPress } | null {
  if (canUndoRefused(d.delivery)) return { label: ROW_COPY.undo, press: { id: d.id, action: 'undo' } }
  return d.how === 'dismissed' ? { label: ROW_COPY.reopen, press: { id: d.id, action: 'undo' } } : null
}

export type ActionView = {
  press: RowPress
  label: string
  kind: PressKind
  emphasis: ActionEmphasis
  icon?: ActionIcon
  isPrimary: boolean
  isFolded: boolean
  isFollowUp: boolean
  hotkey?: string
  /** Its press is out, so it draws dim and ignores another press until the press settles. */
  isOut: boolean
}

export type RowView = {
  id: string
  type: 'question' | 'task' | 'finding'
  /** The question's number in the batch the person can answer by number, as the agent's message numbers it. */
  number: number | null
  title: string
  at: number | null
  detail: string | null
  fileName: string | null
  replyKind: 'answer' | 'reply'
  item: Item | null
  finding: Finding | null
  document: string | null
  documentPreview: string | null
  steps: HelpStep[]
  state: RowState
  feedback: Feedback | null
  actions: ActionView[]
  /** The effect of each answer button, in button order. A folded button's effect is folded with it. */
  optionDescriptions: OptionDescription[]
  /** All answer effects, including missing-effect markers, for the terminal and desktop looks. */
  optionEffects: OptionDescription[]
  /**
   * "Holds up" and the names of the open subjects an open ask holds up, comma-separated, as the Status call linked them.
   * A look draws it on a next build, which draws the Status.
   */
  holdsUpLine: string | null
  /** "Why", the recommended option and the agent's reason for it, on a question whose record gave one. */
  recLine: string | null
  /**
   * What happened before the agent asked. Looks that already draw question context keep using this field.
   */
  contextLine: string | null
  /** What happened before the question, or the missing-background marker for the terminal and desktop looks. */
  contextDisplayLine: string | null
  /** The previous question, the owner's reply, and what changed, shown before a replacement question. */
  replacementLine: string | null
}

export const NO_BACKGROUND_GIVEN = 'No background given'
export const NO_EFFECT_GIVEN = 'No effect given'

export function questionContextOf(item: Pick<Item, 'context'> | null): string {
  const context = item?.context

  return context?.trim() ? context : NO_BACKGROUND_GIVEN
}

export function replacementLineOf(item: Pick<Item, 'replaced'> | null, now = 0): string | null {
  const replaced = item?.replaced
  if (!replaced) return null
  const replies = replaced.replies
    .map(reply => `"${clipLabel(reply.text, 120)}" (${ago(Math.max(0, now - reply.at))})`)
    .join(' / ')
  return [
    `Previous question: ${clipLabel(replaced.ask, 100)}`,
    'Your words on the previous question → What changed',
    `${replies} → ${clipLabel(replaced.change, 120)}`,
  ].join('\n')
}

/** Only a question has a recorded context line. */
export function contextLineOf(type: RowView['type'], item: Pick<Item, 'context'> | null): string | null {
  return type === 'question' ? item?.context || null : null
}

/** Only a question gets a missing-background marker; tasks and findings do not. */
export function contextDisplayLineOf(type: RowView['type'], item: Pick<Item, 'context'> | null): string | null {
  return type === 'question' ? questionContextOf(item) : null
}

export function recLineOf(item: Item | null): string | null {
  return item?.rec && item.recReason ? `Why ${item.rec}: ${item.recReason}` : null
}

export function documentPreviewLine(row: Pick<RowView, 'document' | 'documentPreview'>): string | null {
  if (!row.document) return null

  return `Report preview: ${row.documentPreview || baseName(row.document) || 'Markdown document'}`
}

type OptionDescription = { label: string; description: string; isMissing: boolean; isFolded: boolean }

type OptionDescriptionLine = { label: string; suffix: string; suffixTone: 'muted' | null }

/** The shared one-line drawing plan for an option effect. A missing effect's suffix stays whole as its label shrinks. */
export function optionDescriptionLine(
  option: OptionDescription,
  fits?: (line: string) => boolean,
): OptionDescriptionLine {
  const suffix = `: ${option.description}`
  const label =
    option.isMissing && fits && !fits(`${option.label}${suffix}`)
      ? `${cutForEllipsis(option.label, candidate => fits(`${candidate}${suffix}`))}…`
      : option.label

  return { label, suffix, suffixTone: option.isMissing ? 'muted' : null }
}

export function optionDescriptionsOf(
  item: Pick<Item, 'optionDescriptions'> | null,
  actions: ActionView[],
): OptionDescription[] {
  if (!item) return []

  return actions.flatMap(a => {
    if (a.press.action !== 'answer') return []
    const descriptions = item.optionDescriptions
    if (!descriptions || !Object.hasOwn(descriptions, a.press.option)) return []
    const description = descriptions[a.press.option]!

    return [
      {
        label: clipLabel(linkLabel(a.press.option), OPTION_LABEL_CHARS),
        description,
        isMissing: false,
        isFolded: a.isFolded,
      },
    ]
  })
}

/** Every answer effect for the terminal and desktop row plan, including those missing from a record. */
export function optionEffectsOf(
  item: Pick<Item, 'optionDescriptions'> | null,
  actions: ActionView[],
): OptionDescription[] {
  if (!item) return []

  return actions.flatMap(a => {
    if (a.press.action !== 'answer') return []
    const descriptions = item.optionDescriptions ?? {}
    const description = Object.hasOwn(descriptions, a.press.option) ? descriptions[a.press.option] : undefined
    const isMissing = !description?.trim()

    return [
      {
        label: clipLabel(linkLabel(a.press.option), OPTION_LABEL_CHARS),
        description: isMissing ? NO_EFFECT_GIVEN : description!,
        isMissing,
        isFolded: a.isFolded,
      },
    ]
  })
}

/** The option descriptions a row shows: all of them once its folded options show, else the unfolded ones. */
export function shownOptionDescriptions(row: RowView, isShowingAll: boolean): OptionDescription[] {
  return row.optionDescriptions.filter(o => isShowingAll || !o.isFolded)
}

export function shownOptionEffects(row: Pick<RowView, 'optionEffects'>, isShowingAll: boolean): OptionDescription[] {
  return row.optionEffects.filter(o => isShowingAll || !o.isFolded)
}

/** A row's handle in text the agent reads: its number, as "1)", or "•". */
export function rowHandle(row: Pick<RowView, 'number'>): string {
  return row.number === null ? '•' : `${row.number})`
}

/** A row's title as a look draws it. The terminal and omp start a numbered question's title with its number. */
export function rowTitle(row: Pick<RowView, 'number' | 'title'>, look: Look): string {
  return isTerminalLike(look) && row.number !== null ? `${rowHandle(row)} ${row.title}` : row.title
}

export function replyHint(row: RowView, agent: string): string {
  return row.replyKind === 'answer' ? 'Your answer' : `Your reply to ${agent}`
}

/**
 * A look that fills the recommended answer's button passes `fits`, its own measure of whether a label fits that
 * button. Where "(recommended)" would not fit, the fill alone marks the recommended answer.
 */
export function actionLabel(
  action: Pick<ActionView, 'label' | 'isPrimary'>,
  fits?: (label: string) => boolean,
): string {
  if (!action.isPrimary) return action.label
  const marked = `${action.label} (recommended)`

  return fits && !fits(marked) ? action.label : marked
}

export function fieldExit(row: RowView): 'cancel' | 'discard' {
  return row.state.is === 'held' ? 'discard' : 'cancel'
}

export function isWaitingRow(row: RowView): boolean {
  return row.state.is === 'open'
}

/** The count a group's title shows: its rows that wait on the person. A look draws no count when it is 0. */
export function waitingCount(rows: readonly (RowView | undefined)[]): number {
  return rows.filter(r => r !== undefined && isWaitingRow(r)).length
}

/** Whether a handed-off row's last press is done: its send arrived, or its open or copy worked. */
export function isHandedOffDone(row: Pick<RowView, 'state' | 'feedback'>): boolean {
  const f = row.feedback

  return row.state.is === 'handedOff' && (f?.is === 'done' || (f?.is === 'local' && f.result.state === 'done'))
}

/**
 * The mark of a row's result: what came of it. The terminal and omp draw it before the result, and desktop and Codex
 * in the row's mark column. `isRunning` says the look draws its running mark in place of `text`, as on the Status,
 * while what the row sent is on its way.
 */
export type ResultMark = { text: string; isRunning: boolean; tone?: 'done' }

const RUNNING_RESULT: ResultMark = { text: RUNNING_MARK, isRunning: true }

/**
 * A row's result mark: a settled row's, or a handed-off row's, which runs while its message is on its way and is ✓
 * once its press is done. It is blank otherwise, as while the message is unconfirmed, and keeps its place, so the
 * result does not move when its mark arrives. An open row's runs while the agent works on its Talk press, as beside
 * "Explaining…", so a long reply never looks like a stuck press. Null on any other open row.
 */
export function rowResultMark(row: Pick<RowView, 'state' | 'feedback'>): ResultMark | null {
  if (row.state.is === 'settled') return settledMark(row.state)
  const f = row.feedback
  if (row.state.is === 'open' && f?.is === 'working') return RUNNING_RESULT
  if (row.state.is !== 'handedOff' || !f) return null
  if (f.is === 'sending' || f.is === 'queued') return RUNNING_RESULT
  return isHandedOffDone(row)
    ? { text: SUBJECT_MARKS.done.mark, isRunning: false, tone: 'done' }
    : { text: '', isRunning: false }
}

/** Whether what a row sent is still on its way to the agent: `unconfirmed` and a refused send are not. */
function isSendMoving(delivery: ClosedDelivery): boolean {
  return delivery === 'sending' || delivery === 'queued'
}

export function allRows(v: InboxView): RowView[] {
  return [...v.needsYou.questions, ...v.needsYou.tasks, ...v.findings.rows]
}

export function settledRowIds(rows: RowView[]): string[] {
  return rows.filter(r => r.state.is === 'settled').map(r => r.id)
}

/** The Closed lines a fold lists: the newest CLOSED_SHOWN, or every one once the person opened the earlier ones. */
export function closedShown<T extends { id: string }>(
  closed: readonly T[],
  drawnSettled: ReadonlySet<string>,
  isAllShown = false,
): T[] {
  const listed = closed.filter(d => !drawnSettled.has(d.id))

  return isAllShown ? listed : listed.slice(0, CLOSED_SHOWN)
}

export function closedTotal(closed: { id: string }[], drawnSettled: ReadonlySet<string>): number {
  return closedHistoryPlan(closed, drawnSettled).total
}

export type ClosedHistoryPlan<T> = { rows: T[]; total: number }

/** The closed rows shared by each look, newest first. */
export function closedHistoryPlan<T extends { id: string }>(
  closed: readonly T[],
  drawnSettled: ReadonlySet<string>,
): ClosedHistoryPlan<T> {
  const rows = closed.filter(d => !drawnSettled.has(d.id))

  return { rows, total: rows.length }
}

export function foldLabel(total: number): string {
  return `${total} closed`
}

/** The button under a Closed list that lists the rest of it, or null when the list shows every line. */
export function earlierLabel(total: number, shown: number): string | null {
  return total > shown ? `Show ${total - shown} earlier` : null
}

export function shortAgo(ms: number): string {
  const age = ago(ms)

  return age === 'just now' ? 'now' : age.replace(/ ago$/, '')
}

/** A sent message's step on its way to the agent, as its row reads it. `arrived` covers a message with no delivery record. */
type SendStep = 'sending' | 'queued' | 'unconfirmed' | 'arrived'

function sendStepOf(delivery: ClosedDelivery): SendStep {
  return delivery === 'queued' || delivery === 'unconfirmed' ? delivery : delivery === 'sending' ? 'sending' : 'arrived'
}

/** A reply's words on one line: its line breaks and runs of spaces become one space. */
function replyLine(words: string): string {
  return words.replace(/\s+/g, ' ').trim()
}

/**
 * What a press reads at each step of its message's way. `label` is what it reads at rest: the answer chosen, or its
 * done label, as "Replied". A reply reads with the words the person typed in every step, and names itself, since
 * free words have no button on the row to recognize them by. An answer's option is one of the row's own buttons.
 */
export function deliveryLabel(step: SendStep, label: string, reply?: string): string {
  if (reply !== undefined) {
    const words = replyLine(reply)
    switch (step) {
      case 'sending':
        return `Sending reply: ${words}`
      case 'queued':
        return `Queued reply: ${words}`
      case 'unconfirmed':
        return `Reply not confirmed: ${words}`
      case 'arrived':
        return `Replied: ${words}`
    }
  }
  switch (step) {
    case 'queued':
      return `Queued: ${label}`
    case 'unconfirmed':
      return `Not confirmed: ${label}`
    default:
      return label
  }
}

/** A settled row's mark: the one its line in the Closed list draws, so a row keeps its mark when it folds. */
export function settledMark(state: Pick<SettledState, 'delivery' | 'closedAs'>): ResultMark {
  return closedMark(state.closedAs, state.delivery)
}

/** A closed row's mark, as `CLOSED_MARKS` gives it: running while what it sent is on its way, else blank until it arrives. */
export function closedMark(state: ClosedState, delivery: ClosedDelivery): ResultMark {
  if (isSendMoving(delivery)) return RUNNING_RESULT
  return { text: delivery === null ? CLOSED_MARKS[state] : '', isRunning: false }
}

/** Whether a closed row offers Undo after its notification was refused. */
export function canUndoRefused(delivery: ClosedDelivery): boolean {
  return delivery !== null && typeof delivery === 'object' && delivery.canUndo
}

/**
 * The tone of a settled row's label: done once nothing it sent is on its way and the row did not lapse, so a
 * "Not sent" or unconfirmed result never reads as success. A look that draws the label as muted text after the
 * title draws it muted either way.
 */
export function settledTone(state: Pick<SettledState, 'delivery' | 'closedAs'>): 'done' | 'muted' {
  return state.delivery === null && state.closedAs === 'handled' ? 'done' : 'muted'
}

/** A settled row's label with its message's step, as "Queued: Yes", or a reply's words as "Replied: Call it hello". */
export function settledLabel(label: string, delivery: ClosedDelivery, reply?: string): string {
  if (delivery && typeof delivery === 'object') return `${label} · Not sent: ${delivery.error}`
  return deliveryLabel(sendStepOf(delivery), label, reply)
}

/** A closed record's outcome as a look shows it. A finding a question replaced says where it went. */
export function outcomeLabel(c: { outcome: string; askedAs?: string }): string {
  return c.askedAs ? 'Now a question in Asks' : capitalized(c.outcome)
}
