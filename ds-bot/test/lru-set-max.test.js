import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lruSet } from '../src/shared/lru.js'

// A Map whose delete throws when the map is already empty, so a negative `max`
// (which would otherwise loop forever re-deleting a non-existent key) fails
// deterministically instead of hanging the test runner.
class GuardedMap extends Map {
  delete(key) {
    if (this.size === 0) throw new Error('delete called on empty map (negative max infinite-loop guard)')
    return super.delete(key)
  }
}

test('lruSet clears the map when max is NaN', () => {
  const map = new Map()
  lruSet(map, 'a', 1, NaN)
  assert.equal(map.size, 0, 'NaN max should clear the map instead of keeping the entry')
})

test('lruSet clears the map instead of looping forever when max is negative', () => {
  const map = new GuardedMap()
  assert.doesNotThrow(() => lruSet(map, 'a', 1, -1))
  assert.equal(map.size, 0, 'negative max should clear the map')
})
