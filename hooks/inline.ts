export type Span = {
  text: string
  bold?: true
  italic?: true
  code?: true
  strike?: true
  /** An https URL. A link to anything else stays plain text. */
  link?: string
}

// Code first, so markers inside it stay literal.
const INLINE =
  /`([^`\n]+)`|\*\*(?=\S)(.+?)(?<=\S)\*\*(?!\*)|~~(?=\S)(.+?)(?<=\S)~~|(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])|(?<!\w)_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)|\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)/gi

/** A normalized HTTPS href the desktop Link accepts, or null for an unsafe or overlong destination. */
export function httpsHref(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) return null
    const href = parsed.origin + [parsed.pathname, parsed.search, parsed.hash].join('').replace(/@/g, '%40')

    return href.length <= 2048 ? href : null
  } catch {
    return null
  }
}

/** The spans of `text`, with bold, italic, strikethrough, code and https links. Bold may hold italic. */
export function parseInline(text: string, outer: Omit<Span, 'text'> = {}): Span[] {
  const spans: Span[] = []
  let at = 0
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) spans.push({ ...outer, text: text.slice(at, m.index) })
    const [, code, bold, strike, star, under, label, url] = m
    if (code !== undefined) spans.push({ ...outer, text: code, code: true })
    else if (bold !== undefined) spans.push(...parseInline(bold, { ...outer, bold: true }))
    else if (strike !== undefined) spans.push(...parseInline(strike, { ...outer, strike: true }))
    else if (star !== undefined || under !== undefined)
      spans.push({ ...outer, text: star ?? under ?? '', italic: true })
    else {
      const href = httpsHref(url ?? '')
      spans.push(
        href ? { ...outer, text: label ?? '', link: href } : { ...outer, text: `${label ?? ''} (${url ?? ''})` },
      )
    }
    at = m.index + m[0].length
  }
  if (at < text.length) spans.push({ ...outer, text: text.slice(at) })

  return spans
}

/** The visible labels in `text`, without valid link destinations. */
export function linkLabel(text: string): string {
  return parseInline(text)
    .map(span => span.text)
    .join('')
}

const URL_CHARS = "A-Za-z0-9\\-._~:/?#\\[\\]@!$&'()*+,;=%"
const URL_THEN_WIDE = new RegExp(`(https?://[${URL_CHARS}]+)(?=[^\\s\\x00-\\x7f])`, 'g')
const BARE_URL_END = new RegExp(`https?://[${URL_CHARS}]+$`)

/**
 * `spans` with a line break after each span `ends` picks, when text follows it on the same line. Spaces there give way
 * to the break, and a line break already there, with or without spaces before it, stays as written.
 */
function breakAfter(spans: Span[], ends: (span: Span) => boolean): Span[] {
  const out: Span[] = []
  let held: Span[] = []
  let isPending = false
  for (const span of spans) {
    if (isPending && !span.text.trim()) held.push(span)
    else if (isPending) {
      const text = span.text.replace(/^[^\S\n]+/, '')
      const kept = held.filter(h => h.text.includes('\n'))
      if (kept.length > 0) out.push(...kept, span)
      else out.push(...(text.startsWith('\n') ? [] : [{ text: '\n' }]), { ...span, text })
      held = []
      isPending = ends(span)
    } else {
      out.push(span)
      isPending = ends(span)
    }
  }
  return [...out, ...held]
}

/**
 * `spans` with a line break after each link that text follows. A terminal without a native link draws the URL as text
 * right after the label, so text written straight after a link would run on from the URL and break its click target.
 * `isOn` is false for a look that draws no URL text.
 */
export function breakAfterLinks(spans: Span[], isOn = true): Span[] {
  return isOn ? breakAfter(spans, span => span.link !== undefined) : spans
}

/**
 * `spans` with a line break after a bare URL that a non-ASCII character follows straight away, and after a URL that
 * ends a span of code or bold text when more text follows. A URL cannot hold non-ASCII characters here: one written
 * raw ends at its first, so write it percent-encoded.
 */
export function breakAfterUrls(spans: Span[]): Span[] {
  const inText = spans.map(span => (span.link ? span : { ...span, text: span.text.replace(URL_THEN_WIDE, '$1\n') }))

  return breakAfter(inText, span => !span.link && BARE_URL_END.test(span.text))
}

/** The spans of `text` with every URL a terminal draws as text ended by a line break, or just parsed when `isOn` is false. */
export function urlBreaks(text: string, isOn = true): Span[] {
  const spans = parseInline(text)

  return isOn ? breakAfterLinks(breakAfterUrls(spans)) : spans
}

/** What `text` reads as with its link labels only, as `urlBreaks` breaks it. */
export function shownText(text: string): string {
  return urlBreaks(text)
    .map(span => span.text)
    .join('')
}

/** The HTTPS links in `text`, in order. */
export function inlineLinks(text: string): { label: string; url: string }[] {
  return parseInline(text).flatMap(span => (span.link ? [{ label: span.text, url: span.link }] : []))
}

/** Cuts by visible characters; if it must cut markup, the visible label is kept without a partial link. */
export function cutInline(text: string, max: number): string {
  const visible = linkLabel(text)

  return visible.length > max ? visible.slice(0, max) : text.trim()
}
