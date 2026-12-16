import test from 'node:test'
import assert from 'node:assert/strict'
import { parseBalance, BalanceTracker } from '../src/balanceCheck.js'

// parseBalance — số dư chat của server VN + định dạng quốc tế
test('parses Vietnamese thousands format with currency suffix', () => {
  assert.equal(parseBalance('1.234.567 xu'), 1234567)
  assert.equal(parseBalance('Bạn có 1.234 xu'), 1234)
})

test('parses labeled balance line', () => {
  assert.equal(parseBalance('Số dư: 1000'), 1000)
  assert.equal(parseBalance('[Economy] Số dư của bạn: 2.500 xu!'), 2500)
})

test('parses dollar format with comma thousands', () => {
  assert.equal(parseBalance('Balance: $1,234'), 1234)
  assert.equal(parseBalance('$12,345,678'), 12345678)
})

test('parses decimal comma when both separators present', () => {
  assert.equal(parseBalance('1.234,56'), 1234.56)
})

test('strips minecraft color codes and diacritics', () => {
  assert.equal(parseBalance('§a§lSố dư: §f1.000 §7xu'), 1000)
  const nfd = 'Số dư: 1000'.normalize('NFD')
  assert.equal(parseBalance(nfd), 1000)
})

test('returns null when no number present', () => {
  assert.equal(parseBalance('Bạn không có đủ tiền'), null)
  assert.equal(parseBalance(''), null)
  assert.equal(parseBalance(null), null)
  assert.equal(parseBalance(undefined), null)
})

test('single dot with one or two decimals stays decimal', () => {
  assert.equal(parseBalance('1.5'), 1.5)
  assert.equal(parseBalance('12.34'), 12.34)
})

// BalanceTracker — streak không tăng và cảnh báo
function tracker (opts) {
  return new BalanceTracker({ noGainAlertAfter: 5, recoverAfterFlat: 0, reAlertEvery: 10, ...opts })
}

test('baseline record sets reference without alerting', () => {
  const t = tracker()
  const r = t.record(1000)
  assert.equal(r.status, 'baseline')
  assert.equal(r.alert, false)
  assert.equal(t.flatStreak, 0)
})

test('increases reset the streak', () => {
  const t = tracker()
  t.record(1000)
  assert.equal(t.record(1001).status, 'increased')
  assert.equal(t.record(1001).status, 'flat')
  assert.equal(t.record(1500).status, 'increased')
  assert.equal(t.flatStreak, 0)
})

test('alert fires once when streak reaches threshold, then every reAlertEvery', () => {
  const t = tracker()
  t.record(1000)
  const alerts = []
  for (let i = 0; i < 25; i++) {
    const r = t.record(1000)
    if (r.alert) alerts.push(t.flatStreak)
  }
  // streak đạt 5 lần đầu -> alert tại streak 5, rồi 15, 25
  assert.deepEqual(alerts, [5, 15, 25])
})

test('no alert before threshold', () => {
  const t = tracker()
  t.record(1000)
  for (let i = 0; i < 4; i++) assert.equal(t.record(1000).alert, false)
})

test('decrease is ignored for alerting but updates the reference', () => {
  const t = tracker()
  t.record(1000)
  t.record(1000)
  t.record(1000)
  const r = t.record(900)
  assert.equal(r.status, 'decreased')
  assert.equal(r.alert, false)
  assert.equal(t.flatStreak, 0)
  // tham chiếu mới là 900
  assert.equal(t.record(900).status, 'flat')
})

test('recover flag follows recoverAfterFlat and stays off by default', () => {
  const off = tracker()
  off.record(1000)
  for (let i = 0; i < 30; i++) assert.equal(off.record(1000).recover, false)

  const on = tracker({ recoverAfterFlat: 10 })
  on.record(1000)
  for (let i = 0; i < 9; i++) assert.equal(on.record(1000).recover, false)
  assert.equal(on.record(1000).recover, true)
})

test('reset clears reference and streak', () => {
  const t = tracker()
  t.record(1000)
  t.record(1000)
  t.reset()
  assert.equal(t.flatStreak, 0)
  assert.equal(t.record(2000).status, 'baseline')
})