import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inlineUntrusted } from '../src/shared/quoted-text-fence.js'

test('inlineUntrusted returns an empty string for a non-positive maxLen', () => {
  assert.equal(inlineUntrusted('hello', 0), '')
  assert.equal(inlineUntrusted('hello', -5), '')
})

test('inlineUntrusted keeps the full text under a positive maxLen', () => {
  assert.equal(inlineUntrusted('hello', 200), 'hello')
})

test("inlineUntrusted preserves normal positive maxLen behavior", () => {
  assert.equal(inlineUntrusted("hello world", 5), "hell…")
})
