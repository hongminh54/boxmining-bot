import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AutoResetGuard } from '../src/autoReset.js'

const BASE = {
  enabled: true,
  kickThreshold: 4,
  windowMin: 10,
  stableMin: 5,
  softResetMax: 3,
  softResetWindowMin: 60,
  cooldownMin: [2, 5, 15],
  minExitIntervalMin: 10
}

// Clock điều khiển được để mô phỏng cửa sổ thời gian.
function clock (start = 1_000_000_000) {
  let t = start
  return { now: () => t, set: (v) => { t = v }, advanceMin: (m) => { t += m * 60_000 } }
}

function tempStateFile () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoreset-'))
  return path.join(dir, 'auto-reset-state.json')
}

// ---- ngưỡng kick trong cửa sổ ----

test('cycles dưới threshold trả null', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: BASE, now: c.now })
  assert.equal(g.noteCycle('kick 1'), null)
  assert.equal(g.noteCycle('kick 2'), null)
  assert.equal(g.noteCycle('kick 3'), null)
})

test('đủ 4 cycles trong 10 phút escalation đầu tiên: cooldown 2 phút (level 1)', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: BASE, now: c.now })
  g.noteCycle('kick')
  g.noteCycle('kick')
  g.noteCycle('kick')
  const r = g.noteCycle('kick')
  assert.deepEqual(r, { action: 'cooldown', ms: 2 * 60_000, level: 1 })
})

test('cycles nằm ngoài windowMin bị prune — kick rải rác không bao giờ escalation', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: BASE, now: c.now })
  g.noteCycle('kick')
  g.noteCycle('kick')
  g.noteCycle('kick')
  c.advanceMin(11) // 3 cycle cũ hết cửa sổ
  assert.equal(g.noteCycle('kick'), null)
  g.noteCycle('kick')
  assert.equal(g.noteCycle('kick'), null) // mới 2 trong cửa sổ hiện tại
})

// ---- leo thang cooldown ----

test('escalation thứ 2 cooldown 5 phút (level 2), thứ 3 process-reset', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: BASE, now: c.now })
  for (let i = 0; i < 4; i++) g.noteCycle('kick') // escalation 1
  for (let i = 0; i < 4; i++) {
    const r = g.noteCycle('kick')
    if (i === 3) assert.deepEqual(r, { action: 'cooldown', ms: 5 * 60_000, level: 2 })
  }
  for (let i = 0; i < 3; i++) g.noteCycle('kick')
  const r = g.noteCycle('kick')
  assert.deepEqual(r, { action: 'process-reset' })
})

test('escalations cũ quá softResetWindowMin bị prune — không process-reset', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: BASE, now: c.now })
  for (let i = 0; i < 4; i++) g.noteCycle('kick') // escalation 1
  for (let i = 0; i < 4; i++) g.noteCycle('kick') // escalation 2
  c.advanceMin(61) // escalations hết cửa sổ 60 phút
  for (let i = 0; i < 3; i++) g.noteCycle('kick')
  assert.deepEqual(g.noteCycle('kick'), { action: 'cooldown', ms: 2 * 60_000, level: 1 })
})

// ---- guard chống crash-loop qua state file ----

test('markProcessReset ghi stateFile; guard mới trong minExitInterval chỉ cooldown 15 phút, không process-reset', () => {
  const file = tempStateFile()
  const c = clock()
  const g1 = new AutoResetGuard({ config: BASE, now: c.now, stateFile: file })
  for (let i = 0; i < 11; i++) g1.noteCycle('kick')
  assert.deepEqual(g1.noteCycle('kick'), { action: 'process-reset' })
  g1.markProcessReset()
  assert.ok(fs.existsSync(file))

  c.advanceMin(5) // vẫn trong interval 10 phút
  const g2 = new AutoResetGuard({ config: BASE, now: c.now, stateFile: file })
  let last = null
  for (let i = 0; i < 20; i++) last = g2.noteCycle('kick')
  assert.equal(last.action, 'cooldown')
  assert.equal(last.ms, 15 * 60_000)

  c.advanceMin(6) // qua interval
  const g3 = new AutoResetGuard({ config: BASE, now: c.now, stateFile: file })
  for (let i = 0; i < 11; i++) g3.noteCycle('kick')
  assert.deepEqual(g3.noteCycle('kick'), { action: 'process-reset' })
})

// ---- noteSpawn: ổn định thì quên cycle cũ ----

test('noteSpawn xóa cycles khi im lặng ≥ stableMin', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: BASE, now: c.now })
  g.noteCycle('kick')
  c.advanceMin(6)
  g.noteSpawn()
  g.noteCycle('kick')
  g.noteCycle('kick')
  assert.equal(g.noteCycle('kick'), null) // chỉ 2 → chưa đủ threshold
})

test('noteSpawn KHÔNG xóa cycles khi vừa bị kick gần đó (< stableMin)', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: BASE, now: c.now })
  g.noteCycle('kick')
  g.noteCycle('kick')
  g.noteCycle('kick')
  c.advanceMin(1) // kick mới 1 phút trước — spawn ngay sau đó không được xóa
  g.noteSpawn()
  assert.deepEqual(g.noteCycle('kick'), { action: 'cooldown', ms: 2 * 60_000, level: 1 })
})

// ---- manual reset & disabled ----

test('reset() xóa sạch mọi bộ đếm', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: BASE, now: c.now })
  g.noteCycle('kick')
  g.noteCycle('kick')
  g.noteCycle('kick')
  g.reset()
  assert.equal(g.noteCycle('kick'), null)
})

test('enabled=false luôn trả null', () => {
  const c = clock()
  const g = new AutoResetGuard({ config: { ...BASE, enabled: false }, now: c.now })
  for (let i = 0; i < 50; i++) assert.equal(g.noteCycle('kick'), null)
})
// ---- Wiring: MiningBot.handleAutoResetCycle + schema ----

import { MiningBot } from '../src/botManager.js'
import { validateConfig } from '../src/configSchema.js'

function botFixture (overrides = {}) {
  const logs = []
  const exits = []
  const stateFile = tempStateFile()
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    deathBackoffUntil: 0,
    autoReset: new AutoResetGuard({ config: BASE, now: () => Date.now(), stateFile }),
    processExit: (code) => exits.push(code),
    log (message, level = 'info') { logs.push({ message, level }) },
    ...overrides
  })
  return { instance, logs, exits, stateFile }
}

test('handleAutoResetCycle: 4 cycle đầu → đặt deathBackoffUntil ≥ now+2 phút, log error', () => {
  const f = botFixture()
  const before = Date.now()
  for (let i = 0; i < 4; i++) f.instance.handleAutoResetCycle('kicked: test')
  assert.ok(f.instance.deathBackoffUntil >= before + 2 * 60_000)
  assert.ok(f.logs.some(l => l.level === 'error' && /auto-reset/i.test(l.message)))
  assert.deepEqual(f.exits, [], 'chưa được exit process')
})

test('handleAutoResetCycle: escalation thứ 3 → processExit(42) + ghi state file', () => {
  const f = botFixture()
  for (let i = 0; i < 12; i++) f.instance.handleAutoResetCycle('kicked: test')
  assert.deepEqual(f.exits, [42])
  assert.ok(fs.existsSync(f.stateFile), 'phải ghi state file chống crash-loop')
})

test('validateConfig từ chối autoReset.enabled không phải boolean và kickThreshold âm', () => {
  const problems = validateConfig({ autoReset: { enabled: 'yes', kickThreshold: -1 } })
  assert.ok(problems.some(p => p.includes('autoReset.enabled')))
  assert.ok(problems.some(p => p.includes('autoReset.kickThreshold')))
})
