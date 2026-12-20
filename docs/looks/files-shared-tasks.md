# Files: shared task modules

Part of [the look map](../looks.md#files).

| File | Role |
| --- | --- |
| `hooks/task-tree.ts` | Shared module. Pure task-tree operations, validated task links, bounded notes and history, the durable marker for a PR merge already applied to a task, weighted progress segments and percentage, and the Status subject and milestone migration used by `upgradeSession`. |
| `hooks/task-prune.ts` | Shared module. Keeps the newest finished task roots and removes older roots with their subtrees. |
| `hooks/task-mismatches.ts` | Shared module. Applies explicit task-status conflict and retraction lines from Status, clears a mismatch when a successful task update agrees with its claim, and upgrades saved mismatch state. |
| `hooks/task-text.ts` | Shared module. The current task text, chosen by the newer of its detail and latest note with its time. |
| `hooks/task-projection.ts` | Shared task-tree projection, task-tree and open-ask handoff format, and the operations hosts provide for locking and atomic publication. |
| `hooks/task-facts.ts` | Shared module. Applies linked PR states, retains the PR-closed warning, and maps owner state (including `gone`, when Herdr reports no such agent) into stalled times and weighted task progress. |
| `hooks/task-report.ts` | Shared module. Reads the owner's latest report queue through each host's filesystem adapter, applies report status to Timeline tasks, and adds report and linked PR facts to rows and detail. |
