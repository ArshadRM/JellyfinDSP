import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createAutoSignInBudget, isDefaultGuestCreds } from './autoSignIn.ts'

/**
 * "Just press the login button."
 *
 * The app's sign-in form defaults to the username `Guest` with an empty password, and a
 * Jellyfin server with a password-less Guest account accepts that through
 * `/Users/AuthenticateByName`. The automatic path the app had (`authenticateAsGuest`)
 * asks `/Users/Public` first and gives up when that list is empty — a server that hides
 * its users, or a Guest account that is not on the public list, therefore shows the sign-in
 * form to a visitor whose form would have worked if anything had pressed it.
 *
 * Two rules keep that from becoming a request storm:
 *  - it fires ONLY for the default Guest credentials. A visitor who typed a name and a
 *    password is not being asked to sign in again by a background retry.
 *  - it is budgeted per server URL, and the budget refills only on a success. A server
 *    that keeps refusing spends the budget and stops; a server that revokes tokens every
 *    now and then gets one re-login each time it needs one.
 */

test('the default Guest credentials are Guest with no password, case- and space-insensitive', () => {
  assert.equal(isDefaultGuestCreds('Guest', ''), true)
  assert.equal(isDefaultGuestCreds('guest', ''), true)
  assert.equal(isDefaultGuestCreds('  GUEST  ', ''), true)
})

test('anything a visitor typed is not the default Guest sign-in', () => {
  assert.equal(isDefaultGuestCreds('durian', ''), false)
  assert.equal(isDefaultGuestCreds('Guest', 'hunter2'), false)
  assert.equal(isDefaultGuestCreds('', ''), false)
  assert.equal(isDefaultGuestCreds('   ', ''), false)
  assert.equal(isDefaultGuestCreds('Guest ', ' '), false)
})

test('the budget spends per server URL and stops at the cap', () => {
  const budget = createAutoSignInBudget(2)

  assert.equal(budget.exhausted('http://a:8096'), false)
  budget.spend('http://a:8096')
  assert.equal(budget.attempts('http://a:8096'), 1)
  assert.equal(budget.exhausted('http://a:8096'), false)
  budget.spend('http://a:8096')
  assert.equal(budget.exhausted('http://a:8096'), true)
  budget.spend('http://a:8096')
  assert.equal(budget.attempts('http://a:8096'), 2, 'a spent budget never spends again')
})

test('a server that keeps refusing does not spend another server budget', () => {
  const budget = createAutoSignInBudget(1)

  budget.spend('http://a:8096')
  assert.equal(budget.exhausted('http://a:8096'), true)
  assert.equal(budget.exhausted('http://b:8096'), false)
  budget.spend('http://b:8096')
  assert.equal(budget.attempts('http://b:8096'), 1)
})

test('a success refills the budget — a revoked token deserves a re-login, forever', () => {
  const budget = createAutoSignInBudget(2)

  budget.spend('http://a:8096')
  budget.spend('http://a:8096')
  assert.equal(budget.exhausted('http://a:8096'), true)

  budget.reset('http://a:8096')
  assert.equal(budget.attempts('http://a:8096'), 0)
  assert.equal(budget.exhausted('http://a:8096'), false)
})

test('a refilled budget can be spent again, so the cap bounds failures, not logins', () => {
  const budget = createAutoSignInBudget(1)

  for (let round = 0; round < 5; round += 1) {
    assert.equal(budget.exhausted('http://a:8096'), false)
    budget.spend('http://a:8096')
    budget.reset('http://a:8096')
  }
  assert.equal(budget.attempts('http://a:8096'), 0)
})
