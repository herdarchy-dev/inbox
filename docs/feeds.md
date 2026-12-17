# Feed contract

Inbox reads JSON snapshot files from `INBOX_FEED` (a single file or a directory of `*.json` files, skipping symlinks). When `INBOX_FEED` is unset and the Herdr pane agent is named `meta`, Inbox reads `$HOME/.local/state/inbox/feeds`.

Each file is a whole snapshot of one writer's current rows. Keys present in the snapshot open or update rows; keys omitted from the next snapshot close them.

## Document shape (`version: 1`)

```json
{
  "version": 1,
  "source": "herdarchy-mail",
  "displayName": "Herdarchy mail",
  "target": "asks",
  "noExpiry": true,
  "staleAfterMs": 240000,
  "writtenAt": 1700000000000,
  "entries": [
    {
      "key": "mail/m1/silent",
      "state": "working",
      "title": "worker-a has not answered meta",
      "detail": "Asked 12m ago.",
      "at": 1700000000000
    }
  ]
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `version` | yes | Must be `1`. |
| `source` | yes | Non-empty writer identifier. |
| `writtenAt` | yes | Snapshot time in Unix milliseconds (`>= 0`). |
| `entries` | yes | Array of entries (`{ key, state, title, detail, at }`). `state` is `queued`, `working`, `idle`, `blocked`, or `done` (`idle` and `done` close rows). |
| `displayName` | no | Human-readable writer name (1–80 UTF-16 units). Defaults to `source`. |
| `target` | no | `'progress'` (default, hidden Progress findings) or `'asks'` (source-managed task asks shown in Asks and counted in the band). |
| `noExpiry` | no | For `target: 'asks'`, when `true`, open entries are not expired after 6 hours. |
| `staleAfterMs` | no | Positive liveness bound in ms. Once an asks feed has been read, if the file is gone or `now - writtenAt > staleAfterMs`, Inbox adds `"<displayName> is not running"`. |
| `warnings` | no | Optional array of up to 40 warning rows (`{ key, title, detail, at }`). |

## Limits and errors

- **File size**: files over 256 KiB are rejected before parsing.
- **Keys**: 1–100 UTF-16 units, unique within a file. Reserved keys (`inbox/feed-stopped`, `inbox/feed-rejected`, `inbox/feed-more`) are ignored on writer entries.
- **Text cutting**: `title` is cut to 120 and `detail` to 600 UTF-16 units without splitting surrogate pairs.
- **Row cap**: `target: 'progress'` (default) feeds are rejected if they contain more than 40 entries. `target: 'asks'` writers may emit all open rows within the 256 KiB file limit; when more than 40 open rows are present, Inbox shows the first 39 and adds `"<N> more from <displayName>"`.
- **Rejected files**: any feed file that fails size or schema validation shows `"<name> feed rejected: <reason>"` in Asks until the file is fixed or removed.
- **Row age**: asks rows keep the earliest `at` they were seen with, even if a writer stamps pass time.
