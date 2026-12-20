export type TaskStatus = 'working' | 'queued' | 'waits-on-other' | 'done' | 'dropped'

/** A reply's explicit task-status claim that conflicts with the task tree. */
export type TaskStatusMismatch = { taskId: string; claim: TaskStatus; savedStatus: TaskStatus; at: number }

export type TaskHistoryEvent = {
  at: number
  source: string
  kind: 'created' | 'updated' | 'moved' | 'completed' | 'detail' | 'note' | 'imported'
  detail?: string
}

export type TaskOwner = {
  agent: string
  machine: string
}

export type TaskOwnerState = 'working' | 'idle' | 'blocked' | 'done' | 'unreachable' | 'gone'

/** The first time this host observed the owner in its current non-working state. */
export type TaskOwnerFact = { state: TaskOwnerState; since: number }

export type TaskOwnerFacts = Record<string, TaskOwnerFact>

/** Live agent or machine snapshot imported from a `herdr-meta-patrol` feed file. */
export type PatrolOwnerSnapshot = {
  machine: string
  agent: string
  state: TaskOwnerState
  detail: string
  at: number
  feedSource: string
}

export type TaskProgressSegments = {
  total: number
  done: number
  working: number
  stalled: number
  waiting: number
  queued: number
}

export type TaskLinks = {
  pr?: string
  issue?: string
  owner?: TaskOwner
}

export type TaskPrState = 'OPEN' | 'CLOSED' | 'MERGED'
export type TaskPrCiState = 'passing' | 'failing' | 'pending' | 'not-run'

export type TaskFactWarning = { taskId: string; pr: string; message: 'PR closed without merge' }

export type TaskNode = {
  id: string
  parentId: string | null
  status: TaskStatus
  weight: number
  title: string
  detail: string
  notes: string[]
  createdAt: number
  updatedAt: number
  history: TaskHistoryEvent[]
  goalId?: string
  streamId?: string
  mergedIntoId?: string
  /** The linked PR whose merge fact completed this task, retained if bounded history rolls over. */
  prMergedApplied?: string
  links?: TaskLinks
}

export type TaskTree = TaskNode[]
