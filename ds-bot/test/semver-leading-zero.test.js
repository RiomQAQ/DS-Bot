import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseSemver } from '../src/shared/semver.js'

test('parseSemver returns null for leading-zero core components', () => {
  assert.equal(parseSemver('01.2.3'), null)
  assert.equal(parseSemver('1.02.3'), null)
})

test('parseSemver returns null for a leading-zero numeric prerelease identifier', () => {
  assert.equal(parseSemver('1.0.0-01'), null)
})

test('parseSemver keeps legal versions with v-prefix, zero, and alphabetic prereleases', () => {
  assert.notEqual(parseSemver('0.1.0'), null)
  assert.notEqual(parseSemver('1.0.0-0'), null)
  assert.notEqual(parseSemver('v1.2.3'), null)
  assert.notEqual(parseSemver('1.0.0-alpha.1'), null)
})
