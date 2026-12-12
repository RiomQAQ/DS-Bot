import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stableCacheKey } from '../src/host/cache-key.js'

test('stableCacheKey returns undefined for a whitespace-only namespace, like an empty one', () => {
  assert.equal(stableCacheKey('   ', 'session-1'), undefined)
  assert.equal(stableCacheKey('\t\n', 'session-1'), undefined)
  assert.equal(stableCacheKey(' \t ', 'session-1'), undefined)
  assert.equal(stableCacheKey('\r\n', 'session-1'), undefined)
  assert.equal(stableCacheKey('\u00a0', 'session-1'), undefined)
})

test('stableCacheKey still rejects an empty or non-string namespace and non-string parts', () => {
  assert.equal(stableCacheKey('', 'session-1'), undefined)
  assert.equal(stableCacheKey(undefined, 'session-1'), undefined)
  assert.equal(stableCacheKey(null, 'session-1'), undefined)
  assert.equal(stableCacheKey('session', 1), undefined)
  assert.equal(stableCacheKey('session', 'ok', null), undefined)
})

test('stableCacheKey keeps the exact digest format for valid non-empty namespaces', () => {
  assert.equal(
    stableCacheKey('title', 'child'),
    'h:title:d83dddaa1fcc2be1f5b36e6fce0ddf237c32052c997b6ea5eee3d06b',
  )
  assert.equal(
    stableCacheKey('session', 'parent'),
    'h:session:aa7146c329a46bfee44067baa5a006656f6f07cde50c6d6339b478',
  )
  assert.equal(
    stableCacheKey('session', 'session-1'),
    'h:session:9183a16f27c50548a290456ffeb054b99fa02bc490ec85106b510e',
  )
  for (const [namespace, ...parts] of [['title', 'child'], ['session', 'parent'], ['compact', 'compact']]) {
    const key = stableCacheKey(namespace, ...parts)
    assert.match(key, /^h:[\x21-\x7E]{1,62}$/, 'valid namespace keys stay a clamped one-way digest')
    assert.equal(key.length, 64, 'valid namespace keys keep their exact 64-character total length')
  }
})
