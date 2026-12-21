import { expect, test } from 'claude-code/testing'
import { terminalTextLines } from '../hooks/terminal-text'

const URL = 'https://github.com/o/r/pull/12'
const drawn = (text: string, width = 80, limit = Infinity) =>
  terminalTextLines(text, width, limit).map(line => line.map(s => s.text).join(''))

test('text written straight after a link starts on a new line', () => {
  expect(drawn(`[#12](${URL})（head 1234abcd, +12/-3）`)).toEqual(['#12', '（head 1234abcd, +12/-3）'])
})

test('ASCII punctuation after a link starts on a new line', () => {
  expect(drawn(`See [#12](${URL}), then merge.`)).toEqual(['See #12', ', then merge.'])
})

test('a link inside a paragraph adds one break, not a blank line', () => {
  expect(drawn(`Before [a](${URL}) middle\nnext line [b](${URL})\n\nlast`)).toEqual([
    'Before a',
    'middle',
    'next line b',
    '',
    'last',
  ])
  expect(drawn(`[a](${URL})\nnext`)).toEqual(['a', 'next'])
})

test('a link at the end of the text adds no break', () => {
  expect(drawn(`Read [PR](${URL})`)).toEqual(['Read PR'])
})

test('a link inside a limited paragraph keeps the text main keeps when the host draws no URL', () => {
  expect(drawn(`See [a](${URL}) and [b](${URL}) then do X`, 80, 2).join(' ')).toContain('then do X')
  expect(drawn(`See [a](${URL}) then X`, 80, 1)).toEqual(['See a then X'])
})

test('a link followed by only spaces, or by another link, adds no empty line and keeps its label whole', () => {
  expect(drawn(`Read [PR](${URL}) `)).toEqual(['Read PR'])
  expect(drawn(`[a](${URL})[b](${URL})`)).toEqual(['a', 'b'])
})

test('a bare URL, or one in code, followed by non-ASCII text ends its line', () => {
  expect(drawn(`see https://github.com/o/r/pull/9（tail）`)).toEqual(['see https://github.com/o/r/pull/9', '（tail）'])
  expect(drawn('`https://github.com/o/r/pull/9`（tail）')).toEqual(['https://github.com/o/r/pull/9', '（tail）'])
  expect(drawn('https://github.com/o/r/pull/9 （tail）')).toEqual(['https://github.com/o/r/pull/9 （tail）'])
})

test('paragraph breaks after a link stay as written', () => {
  expect(drawn(`See [a](${URL})\n\n**Next**: do X`)).toEqual(['See a', '', 'Next: do X'])
  expect(drawn(`See [a](${URL})\n\n[b](${URL}) here`)).toEqual(['See a', '', 'b', 'here'])
  expect(drawn(`See [a](${URL})\n\n\`code\` here`)).toEqual(['See a', '', 'code here'])
  expect(drawn(`See [a](${URL}) \n\nnext para`)).toEqual(['See a', '', 'next para'])
  expect(drawn(`[a](${URL})  \nnext`)).toEqual(['a', 'next'])
})

test('text the engine draws whole, such as a PR thread comment, takes no line break after a link', () => {
  const broken = (text: string, limit = Infinity) =>
    terminalTextLines(text, 60, limit, false).map(line => line.map(s => s.text).join(''))
  expect(broken(`See [a](${URL}) then X`)).toEqual(['See a then X'])
  expect(broken(`See [a](${URL}) and [b](${URL}) then do X`, 2)).toEqual(['See a and b then do X'])
  expect(broken('see https://github.com/o/r/pull/9（tail）')).toEqual(['see https://github.com/o/r/pull/9（tail）'])
})
