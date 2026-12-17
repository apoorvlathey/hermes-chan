import assert from 'node:assert/strict'
import test from 'node:test'
import { linkMentions, parseSessionLink } from '../src/renderer/src/sessionLinks'

test('session links retain profile and ID without consuming prose or code', () => {
  const text = 'Open @session:default/local-123 and paste: @session:legacy.'
  const linked = linkMentions(text)
  const links = [...linked.matchAll(/\]\(([^)]+)\)/g)]
  assert.deepEqual(links.map(m => parseSessionLink(m[1])), [
    { profile: 'default', id: 'local-123' }, { profile: undefined, id: 'legacy' }
  ])
  assert.match(linked, /\) and paste: .*\)\.$/)
  const code = '`@session:default/abc`\n~~~md\n@session:default/def\n~~~\n```\n@session:default/ghi\n```'
  assert.equal(linkMentions(code), code)
})

test('deep links, encoded fragments and malformed references', () => {
  for (const href of ['conduit://session/id?profile=work', 'hermes://session/work/id', '#session/work%2Fid', '@session:work/id']) {
    assert.deepEqual(parseSessionLink(href), { id: 'id', profile: 'work' })
  }
  assert.equal(parseSessionLink('hermes://session/%ff'), null)
  assert.equal(parseSessionLink('hermes://session/work/id?profile=other'), null)
  assert.equal(linkMentions('[Open](conduit://session/id?profile=work) @session:work/id').trim(), '[Open](conduit://session/id?profile=work)')
})
