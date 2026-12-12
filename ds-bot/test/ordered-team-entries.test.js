import assert from 'node:assert/strict'
import { test } from 'node:test'
import { orderedTeamEntries } from '../src/client/sidebar-order.js'

test('orderedTeamEntries returns [] for a nullish roster', () => {
  assert.deepEqual(orderedTeamEntries(null, () => 0), [])
  assert.deepEqual(orderedTeamEntries(undefined, () => 0), [])
})

test('orderedTeamEntries treats a missing or non-function updatedAtOf as zero activity', () => {
  const roster = { bots: [{ id: 'b1' }] }
  assert.deepEqual(orderedTeamEntries(roster), [{ kind: 'bot', item: { id: 'b1' } }])
  assert.deepEqual(orderedTeamEntries(roster, 'not-a-function'), [{ kind: 'bot', item: { id: 'b1' } }])
  assert.deepEqual(orderedTeamEntries(roster, null), [{ kind: 'bot', item: { id: 'b1' } }])
})

test('orderedTeamEntries keeps recent-activity-first ordering with a real updatedAtOf', () => {
  const roster = { bots: [{ id: 'a' }, { id: 'b' }] }
  const updatedAtOf = id => ({ a: 10, b: 20 }[id])
  assert.deepEqual(orderedTeamEntries(roster, updatedAtOf).map(entry => entry.item.id), ['b', 'a'])
})
