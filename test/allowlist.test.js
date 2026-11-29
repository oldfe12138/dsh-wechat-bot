import assert from 'node:assert/strict'
import test from 'node:test'
import { createAllowlist } from '../src/security/allowlist.js'

test('an empty allowlist denies everybody, including the pairing owner', async () => {
  const allowlist = createAllowlist({})
  const admission = await allowlist.admit('wxid_owner', 'hello')
  assert.equal(admission.allowed, false)
  assert.equal(admission.reason, 'unknown')
})

test('a listed sender passes without stripping anything', async () => {
  const allowlist = createAllowlist({ allowed: ['wxid_owner'] })
  const admission = await allowlist.admit('wxid_owner', 'run the tests')
  assert.deepEqual(admission, { allowed: true, reason: 'listed' })
})

test('a pairing code must lead the message and is consumed', async () => {
  const allowlist = createAllowlist({ pairingCode: 'ABCD-1234' })
  const rejected = await allowlist.admit('wxid_new', 'hi, ABCD-1234')
  assert.equal(rejected.allowed, false)
  assert.equal(rejected.reason, 'missing-code')

  const admitted = await allowlist.admit('wxid_new', 'ABCD-1234 list my files')
  assert.equal(admitted.allowed, true)
  assert.equal(admitted.reason, 'paired')
  assert.equal(admitted.text, 'list my files')
  assert.equal(allowlist.has('wxid_new'), true)
})

test('pairing fires onAdmit exactly once and only for new senders', async () => {
  const admitted = []
  const allowlist = createAllowlist({ pairingCode: 'C', onAdmit: (id) => admitted.push(id) })
  await allowlist.admit('wxid_a', 'C hello')
  await allowlist.admit('wxid_a', 'C again')
  assert.deepEqual(admitted, ['wxid_a'])
})

test('a sender without the code stays out and gets a distinct reason', async () => {
  const allowlist = createAllowlist({ pairingCode: 'C', allowed: ['wxid_b'] })
  assert.equal((await allowlist.admit('wxid_c', 'hello')).reason, 'missing-code')
  assert.equal(allowlist.has('wxid_c'), false)
  assert.deepEqual(allowlist.list(), ['wxid_b'])
})
