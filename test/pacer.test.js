import assert from 'node:assert/strict'
import test from 'node:test'
import { createPacer } from '../src/bridge/pacer.js'

/** A clock the test drives by hand. */
function clock() {
  let now = 0
  const sleeps = []
  return {
    sleeps,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
    advance: (ms) => {
      now += ms
    },
  }
}

test('the first send is never delayed', async () => {
  const time = clock()
  const pacer = createPacer({ intervalMs: 1200, jitter: 0, now: time.now, sleep: time.sleep })
  await pacer.acquire()
  assert.deepEqual(time.sleeps, [])
})

test('a second send right after the first waits the interval', async () => {
  const time = clock()
  const pacer = createPacer({ intervalMs: 1200, jitter: 0, now: time.now, sleep: time.sleep })
  await pacer.acquire()
  await pacer.acquire()
  assert.deepEqual(time.sleeps, [1200])
  assert.equal(pacer.used, 2)
})

test('a send after the interval waits for nothing', async () => {
  const time = clock()
  const pacer = createPacer({ intervalMs: 1200, jitter: 0, now: time.now, sleep: time.sleep })
  await pacer.acquire()
  time.advance(2000)
  await pacer.acquire()
  assert.deepEqual(time.sleeps, [])
})

test('the rolling window stops a burst even when the interval is satisfied', async () => {
  const time = clock()
  const pacer = createPacer({ intervalMs: 0, jitter: 0, window: { messages: 3, ms: 10_000 }, now: time.now, sleep: time.sleep })
  await pacer.acquire()
  await pacer.acquire()
  await pacer.acquire()
  await pacer.acquire()
  // The 4th had to wait for the 1st to leave the window.
  assert.equal(time.sleeps.length, 1)
  assert.equal(time.sleeps[0], 10_001)
  // Everything older than the window was pruned at once, leaving just this send.
  assert.equal(pacer.used, 1)
})

test('window timestamps expire so a later burst is not blocked forever', async () => {
  const time = clock()
  const pacer = createPacer({ intervalMs: 0, jitter: 0, window: { messages: 2, ms: 1000 }, now: time.now, sleep: time.sleep })
  await pacer.acquire()
  await pacer.acquire()
  time.advance(5000)
  await pacer.acquire()
  assert.equal(pacer.used, 1, 'the older sends left the window')
})

test('jitter only ever stretches the wait, never shortens it below the floor', async () => {
  const time = clock()
  // random() near 1 is the longest possible spread: 1200 * 1.25.
  const pacer = createPacer({ intervalMs: 1200, jitter: 0.25, now: time.now, sleep: time.sleep, random: () => 0.999 })
  await pacer.acquire()
  await pacer.acquire()
  assert.deepEqual(time.sleeps, [1500])
})

test('a metronome is not produced: different draws give different gaps', async () => {
  const first = clock()
  const pacerA = createPacer({ intervalMs: 1200, jitter: 0.25, now: first.now, sleep: first.sleep, random: () => 0 })
  await pacerA.acquire()
  await pacerA.acquire()

  const second = clock()
  const pacerB = createPacer({ intervalMs: 1200, jitter: 0.25, now: second.now, sleep: second.sleep, random: () => 0.9 })
  await pacerB.acquire()
  await pacerB.acquire()

  assert.deepEqual(first.sleeps, [1200], 'the floor is kept when the draw is zero')
  assert.notDeepEqual(second.sleeps, first.sleeps)
})

test('the daily ceiling refuses instead of waiting forever', async () => {
  const time = clock()
  const pacer = createPacer({ intervalMs: 0, jitter: 0, dailyCap: 2, now: time.now, sleep: time.sleep })
  await pacer.acquire()
  await pacer.acquire()
  await assert.rejects(() => pacer.acquire(), /daily send limit reached \(2\/2\)/)
  assert.equal(pacer.sentToday, 2)
})

test('the daily counter rolls over at local midnight', async () => {
  const day = new Date(2026, 10, 29, 23, 59, 0).getTime()
  let now = day
  const pacer = createPacer({ intervalMs: 0, jitter: 0, dailyCap: 1, now: () => now, sleep: async () => {} })
  await pacer.acquire()
  await assert.rejects(() => pacer.acquire())
  // A minute later it is a new local day.
  now = day + 2 * 60 * 1000
  await pacer.acquire()
  assert.equal(pacer.sentToday, 1)
})
