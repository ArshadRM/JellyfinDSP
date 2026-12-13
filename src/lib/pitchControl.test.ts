import { test } from 'node:test'
import assert from 'node:assert/strict'

import { isAppleTouchDevice, offersAdjustPitch } from './pitchControl.ts'

/**
 * Which devices get the "Adjust Pitch" checkbox.
 *
 * The rule comes from the device probe (iPhone 18.7.8 / Safari 18.7.8, four runs): the element
 * exposes `preservesPitch` and accepting a write to it changes nothing — the pitch stays at the
 * base frequency at 0.9/0.7/0.6/0.5× even with `preservesPitch = false` on the element. The
 * property WebKit's pitch-preserving playback actually honours, `webkitPreservesPitch`, is absent
 * in that build. A checkbox that the browser ignores is worse than no checkbox: it promises a
 * behaviour the device cannot deliver.
 */

const iphone187 = {
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Version/18.7.8 Mobile/15E148 Safari/604.1',
  platform: 'iPhone',
  maxTouchPoints: 1,
  preservesPitch: true,
  webkitPreservesPitch: false,
}

const ipadOS13 = {
  // iPadOS 13+ defaults to the desktop UA: `navigator.platform` stays 'MacIntel'.
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Version/18.7.8 Safari/605.1.15',
  platform: 'MacIntel',
  maxTouchPoints: 5,
  preservesPitch: true,
  webkitPreservesPitch: false,
}

const desktopSafari = {
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Version/18.7.8 Safari/605.1.15',
  platform: 'MacIntel',
  maxTouchPoints: 0,
  preservesPitch: true,
  webkitPreservesPitch: true,
}

const desktopChrome = {
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/149.0.0.0 Safari/537.36',
  platform: 'Win32',
  maxTouchPoints: 0,
  preservesPitch: true,
  webkitPreservesPitch: true,
}

const androidChrome = {
  userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/149.0.0.0 Mobile Safari/537.36',
  platform: 'Linux armv8l',
  maxTouchPoints: 5,
  preservesPitch: true,
  webkitPreservesPitch: true,
}

test('an iPhone whose element has no webkitPreservesPitch does not get the checkbox', () => {
  const offer = offersAdjustPitch(iphone187)
  assert.equal(offer.offered, false)
  assert.ok(offer.note, 'a hidden control needs an explanation on screen')
  assert.match(offer.note as string, /pitch/i)
})

test('a touch-capable MacIntel is iPadOS, not a desktop Mac', () => {
  assert.equal(isAppleTouchDevice(ipadOS13), true)
  assert.equal(offersAdjustPitch(ipadOS13).offered, false)
})

test('a touch-free Safari on the same UA keeps the checkbox', () => {
  const offer = offersAdjustPitch(desktopSafari)
  assert.equal(offer.offered, true)
  assert.equal(offer.note, null)
})

test('touch is not what makes a device iOS', () => {
  assert.equal(isAppleTouchDevice(androidChrome), false)
  assert.equal(offersAdjustPitch(androidChrome).offered, true)
})

test('the checkbox is about the property WebKit honours, not the Apple badge', () => {
  // A desktop WebKit build that exposes webkitPreservesPitch can honour the setting; the
  // control stays where the browser can act on it.
  assert.equal(isAppleTouchDevice(desktopSafari), false)
  assert.equal(offersAdjustPitch({ ...iphone187, webkitPreservesPitch: true }).offered, false,
    'an iPhone is an iPhone: the write is ignored there whatever the property list says')
})

test('an empty UA never hides the control', () => {
  assert.equal(offersAdjustPitch({ ...desktopChrome, userAgent: '', maxTouchPoints: 0 }).offered, true)
})
