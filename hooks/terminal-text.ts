import { desktopLines, desktopTextPt } from './desktop-metrics'
import { cellWidth, cutForEllipsis } from './text'
import { DOT } from './rows'
import { breakAfterLinks, breakAfterUrls, parseInline, type Span } from './inline'
import { wrapText } from './line-wrap'

/**
 * `spans` cut to what desktop draws in `limit` lines `widthPt` wide, with an ellipsis when cut. With `isCutAtWord`, the
 * cut falls between words, and inside a word only when no word of the last line fits beside the ellipsis.
 */
export function desktopSpanLines(
  spans: TerminalSpan[],
  widthPt: number,
  limit: number,
  { isCutAtWord = false } = {},
): TerminalSpan[] {
  const words = spans.map(s => ({ ...s, text: s.text.replace(/[^\S\u00a0]+/g, ' ') }))
  const text = words.map(s => s.text).join('')
  const lines = desktopLines(text, widthPt)
  if (lines.length <= limit) return words
  const fits = (withEllipsis: string) => desktopTextPt(withEllipsis) <= widthPt
  const lastLine = lines[limit - 1]!
  const last = (isCutAtWord ? cutAtWord(lastLine, fits) : null) ?? cutForEllipsis(lastLine, fits)
  let shownEnd = 0
  for (const line of lines.slice(0, limit - 1)) shownEnd = text.indexOf(line, shownEnd) + line.length
  let room = text.indexOf(lines[limit - 1]!, shownEnd) + last.length
  const kept: TerminalSpan[] = []
  for (const s of words) {
    if (room <= 0) break
    kept.push({ ...s, text: s.text.slice(0, room) })
    room -= s.text.length
  }
  const isMuted = kept.at(-1)?.isMuted

  return [...kept, { text: '…', ...(isMuted ? { isMuted } : {}) }]
}
/** The most words from the start of `line` that `fit` with an ellipsis after them, or null when not even one does. */
function cutAtWord(line: string, fits: (withEllipsis: string) => boolean): string | null {
  const lineWords = line.split(' ')
  for (let n = lineWords.length; n > 0; n--) {
    const head = lineWords
      .slice(0, n)
      .join(' ')
      .replace(/[\s.,;:]+$/, '')
    if (head && fits(`${head}…`)) return head
  }
  return null
}
export const LEADING_DOT = new RegExp(`^${DOT}`)
export type TreePos = 'mid' | 'last' | 'pass'
const TREE_DEPTH = 200
export const SELECTION_BAR = Array<string>(TREE_DEPTH).fill('▌').join('\n')
const treeTexts = new Map<string, string>()

export function treeText(pos: TreePos, lead: number): string {
  const key = `${pos}:${lead}`
  const cached = treeTexts.get(key)
  if (cached !== undefined) return cached
  const text = [
    ...Array<string>(lead).fill('│'),
    pos === 'last' ? '└─' : pos === 'mid' ? '├─' : '│',
    ...Array<string>(TREE_DEPTH).fill(pos === 'last' ? ' ' : '│'),
  ].join('\n')
  treeTexts.set(key, text)

  return text
}

export function lineCount(text: string, width: number): number {
  return wrapText(text, width, cellWidth).length
}

export type TerminalSpan = Span & {
  isMuted?: true
  isNeedsYou?: true
  isDone?: true
  isUnbroken?: true
}

/** `isBroken` is false for text the engine's `Markdown` draws whole when it fits, which has no line break after a URL. */
export function terminalTextLines(text: string, width: number, limit = Infinity, isBroken = true): TerminalSpan[][] {
  if (!text) return []
  const parsed = parseInline(text)
  const plain = isBroken ? breakAfterUrls(parsed) : parsed
  const spans = breakAfterLinks(plain, isBroken)
  const fallback = spans.map(span => {
    if (!span.link) return span
    const { link, ...plain } = span

    return { ...plain, text: `${span.text} (${link})` }
  })

  const links = spans.filter(span => span.link).length
  const budget = terminalSpanLines(fallback, width).length + links

  return links > 0 && budget > limit
    ? terminalSpanLines(
        plain.map(({ link: _link, ...span }) => span),
        width,
        limit,
      )
    : terminalSpanLines(spans, width, limit)
}

/** `spans` wrapped at word breaks to `width` cells, cut after `limit` lines with an ellipsis. */
export function terminalSpanLines(spans: TerminalSpan[], width: number, limit = Infinity): TerminalSpan[][] {
  if (spans.every(s => !s.text) || limit < 1) return []
  const size = Math.max(1, width)
  type Character = { text: string; span: TerminalSpan }
  const text = spans.map(span => (span.isUnbroken ? span.text.replaceAll(' ', '\u00a0') : span.text)).join('')
  const starts: number[] = []
  let at = 0
  for (const span of spans) {
    starts.push(at)
    at += span.text.length
  }
  const lines: Character[][] = wrapText(text, size, cellWidth).map(line => {
    const characters: Character[] = [...line.prefix].map(text => ({ text, span: { text } }))
    spans.forEach((span, index) => {
      const start = Math.max(line.sourceStart, starts[index]!)
      const end = Math.min(line.sourceEnd, starts[index]! + span.text.length)
      if (end > start)
        for (const character of span.text.slice(start - starts[index]!, end - starts[index]!))
          characters.push({ text: character, span })
    })
    return characters
  })
  const kept = lines.slice(0, limit)
  if (kept.length < lines.length) {
    const last = kept.at(-1)!
    const shown = cutForEllipsis(last.map(c => c.text).join(''), t => cellWidth(t) <= size)
    while (cellWidth(last.map(c => c.text).join('')) > cellWidth(shown)) last.pop()
    const isMuted = last.at(-1)?.span.isMuted
    last.push({ text: '…', span: { text: '…', ...(isMuted ? { isMuted } : {}) } })
  }
  return kept.map(characters => {
    const runs: TerminalSpan[] = []
    let previous: TerminalSpan | undefined
    for (const character of characters) {
      if (previous === character.span) runs.at(-1)!.text += character.text
      else {
        runs.push({ ...character.span, text: character.text })
        previous = character.span
      }
    }
    return runs
  })
}

/** The same line breaks as the terminal, measured in desktop points when supplied with `desktopTextPt`. */
export function wrappedSpanLines(
  spans: TerminalSpan[],
  width: number,
  measure: (text: string) => number,
): TerminalSpan[][] {
  const text = spans.map(span => span.text).join('')
  const starts: number[] = []
  let at = 0
  for (const span of spans) {
    starts.push(at)
    at += span.text.length
  }
  return wrapText(text, width, measure).map(line => {
    const output: TerminalSpan[] = line.prefix ? [{ text: line.prefix }] : []
    spans.forEach((span, index) => {
      const start = Math.max(line.sourceStart, starts[index]!)
      const end = Math.min(line.sourceEnd, starts[index]! + span.text.length)
      if (end > start) output.push({ ...span, text: span.text.slice(start - starts[index]!, end - starts[index]!) })
    })
    return output
  })
}

export const glued = (after: string) => after.replace(/(?<=.)[ \u2002]/gs, c => (c === ' ' ? '\u00a0' : '\u2007'))
// The Codex tab wraps a suffix too long for one line between words, so this does too. Claude Code's terminal
// wraps only at a plain space, not at DOT's en space, so a suffix that moves to the next line follows a plain one.
export const unbroken = (after: string, title: string, fits: (text: string) => boolean) => {
  const lastWord = title.slice(Math.max(0, title.trimEnd().lastIndexOf(' ') + 1))
  if (fits(lastWord + after)) return glued(after)
  const dot = after.startsWith(DOT) ? `${DOT.trimEnd()} ` : ''
  const rest = after.slice(dot.length)
  const firstBreak = rest.indexOf(' ')

  return dot + (fits(rest) || firstBreak < 0 ? glued(rest) : glued(rest.slice(0, firstBreak)) + rest.slice(firstBreak))
}
