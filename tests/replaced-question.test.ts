import { expect, test } from 'claude-code/testing'

import { contextDisplayLineOf, replacementLineOf } from '../hooks/rows'
import { EMPTY } from '../hooks/ledger'
import { addAgentItem } from '../hooks/ledger-update'
import { CLAUDE_CODE } from '../hooks/model-text'
import { TOOL_FIELDS } from '../hooks/tool-schemas'
import { recordClose, recordItem } from '../hooks/tools'

const ask = {
  kind: 'question' as const,
  ask: 'Which cache should the API use?',
  options: ['Redis', 'Memcached'],
  rec: null,
  helps: [],
}
const recorded = () => addAgentItem({ ...EMPTY, turn: 1 }, ask, 1000).ledger

test('closing a question saves the exact user reply and time, and its replacement carries the whole exchange', () => {
  const presses = { lastActions: {}, turnStartedAt: 1800, personReply: 'Why are there two options?' }
  const first = recordClose(
    CLAUDE_CODE,
    recorded(),
    { id: 'i1', reason: 'explained why the file opens this way', reply: 'Why are there two options?' },
    2000,
    presses,
  )
  expect(first.ledger.closed[0]?.item?.replies).toEqual([{ text: 'Why are there two options?', at: 1800 }])
  expect(first.result).toContain('pass replaces: i1')

  const wrongQuote = recordClose(
    CLAUDE_CODE,
    recorded(),
    { id: 'i1', reason: 'explained it', reply: 'this is a paraphrase' },
    2000,
    presses,
  )
  expect(wrongQuote.result).toContain("reply must quote the user's latest message exactly")
  expect(wrongQuote.ledger.items).toHaveLength(1)

  const longPaste = `${'log line\n'.repeat(400)}Please ask one question at a time.`
  const lateQuote = recordClose(
    CLAUDE_CODE,
    recorded(),
    { id: 'i1', reason: 'split the question', reply: 'Please ask one question at a time.' },
    2000,
    { ...presses, personReply: longPaste },
  )
  expect(lateQuote.ledger.closed[0]?.item?.replies).toEqual([{ text: 'Please ask one question at a time.', at: 1800 }])

  const noChangeReason = recordClose(
    CLAUDE_CODE,
    recorded(),
    { id: 'i1', reply: 'Why are there two options?' },
    2000,
    presses,
  )
  expect(noChangeReason.result).toContain('short reason for what changed')
  expect(noChangeReason.ledger.items).toHaveLength(1)

  const next = recordItem(
    CLAUDE_CODE,
    first.ledger,
    { kind: 'question', ask: 'Should this file open in the editor?', options: ['Yes', 'No'], replaces: 'i1' },
    2100,
    TOOL_FIELDS,
  )
  const replacement = next.ledger.items.find(item => item.id === 'i2')!
  expect(replacement.replaced).toEqual({
    ask: 'Which cache should the API use?',
    replies: [{ text: 'Why are there two options?', at: 1800 }],
    change: 'explained why the file opens this way',
    closedAt: 2000,
  })

  const display = replacementLineOf(replacement, 3000)
  expect(display).toContain('Your words on the previous question → What changed')
  expect(display).toContain('Why are there two options?')
  expect(display).toContain('explained why the file opens this way')
  expect(contextDisplayLineOf('question', replacement)).toBe('No background given')

  const invalid = recordItem(
    CLAUDE_CODE,
    first.ledger,
    { kind: 'question', ask: 'Another question?', options: ['Yes'], replaces: 'i9' },
    2200,
    TOOL_FIELDS,
  )
  expect(invalid.result).toContain('closed question with a saved reply')
  expect(invalid.ledger).toBe(first.ledger)
})

test('replacement block keeps the shared English labels with English question text', () => {
  const display = replacementLineOf(
    {
      replaced: {
        ask: 'Why does this file open here?',
        replies: [{ text: 'What is this?', at: 0 }],
        change: 'Explained why the file opens this way.',
        closedAt: 2000,
      },
    },
    120000,
  )

  expect(display).toBe(
    [
      'Previous question: Why does this file open here?',
      'Your words on the previous question → What changed',
      '"What is this?" (2m ago) → Explained why the file opens this way.',
    ].join('\n'),
  )
})

test('replacement block keeps the shared English labels with Japanese question text', () => {
  const display = replacementLineOf(
    {
      replaced: {
        ask: 'なぜこのファイルはここで開くの？',
        replies: [{ text: '何これ？', at: 0 }],
        change: '開き方の理由を説明した。',
        closedAt: 2000,
      },
    },
    120000,
  )

  expect(display).toBe(
    [
      'Previous question: なぜこのファイルはここで開くの？',
      'Your words on the previous question → What changed',
      '"何これ？" (2m ago) → 開き方の理由を説明した。',
    ].join('\n'),
  )
})
