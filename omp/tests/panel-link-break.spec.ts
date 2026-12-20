import { expect, test } from 'bun:test'
import { indentedLinks } from '../src/panel-text'

const url = 'https://github.com/o/r/pull/12'
const draw = (text: string) => indentedLinks(text, 2, 80, Infinity, t => t).map(l => l.trim())

test('without OSC 8 the URL text is not followed by text on its line', () => {
  expect(draw(`[#12](${url})（head 1234abcd）`)).toEqual([`#12 (${url})`, '（head 1234abcd）'])
  expect(draw(`[#12](${url}), then merge`)).toEqual([`#12 (${url})`, ', then merge'])
})

test('with OSC 8 the text stays on the link line', () => {
  const link = (_u: string, t: string) => `<${t}>`
  expect(indentedLinks(`[a](${url})（b）`, 2, 80, Infinity, t => t, link).map(l => l.trim())).toEqual([
    '\x1b[4m<a>\x1b[24m（b）',
  ])
})

test('a break after the link is not doubled', () => {
  expect(draw(`[a](${url})\nnext\n\nlast`)).toEqual([`a (${url})`, 'next', '', 'last'])
})

test('a bare URL followed by Japanese ends its line with or without OSC 8', () => {
  const bare = 'https://github.com/o/r/pull/9'
  const link = (_u: string, t: string) => `<${t}>`
  expect(draw(`see ${bare}（b）`)).toEqual([`see ${bare}`, '（b）'])
  expect(indentedLinks(`see ${bare}（b）`, 2, 80, Infinity, t => t, link).map(l => l.trim())).toEqual([
    `see ${bare}`,
    '（b）',
  ])
})

test('a paragraph break after a link stays as written', () => {
  expect(draw(`See [a](${url})\n\n**Next**: do X`)).toEqual([`See a (${url})`, '', 'Next: do X'])
})
