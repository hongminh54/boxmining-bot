import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MiningBot } from '../src/botManager.js'
import { BalanceTracker } from '../src/balanceCheck.js'

// Fixture: MiningBot "chết" không cần mineflayer — chỉ phần scheduler /bal.
function fixture (balCheck = {}) {
  const logs = []
  const chats = []
  const recoveries = []
  const bot = new EventEmitter()
  bot._client = {}
  bot.currentWindow = null
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    bot,
    flowGeneration: 0,
    miningActive: true,
    flowRunning: false,
    recoveryRunning: false,
    dailyActive: false,
    deathReconnectPending: false,
    manualMiningStop: false,
    manuallyStopped: false,
    balCheckConfig: { enabled: true, command: '/bal', minChatGapMs: 0, responseTimeoutMs: 80, ...balCheck },
    balanceTracker: new BalanceTracker({ noGainAlertAfter: 5, recoverAfterFlat: 0, ...balCheck }),
    balance: null,
    balanceAt: null,
    _balFails: 0,
    _balTimer: null,
    _balWait: null,
    log (message, level = 'info') { logs.push({ message, level }) },
    emitState () {},
    doRecovery (type) { recoveries.push(type) },
    safeChat (message) { chats.push(message) }
  })
  return { instance, bot, logs, chats, recoveries }
}

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms))

test('sends /bal while mining and records the parsed balance', async () => {
  const f = fixture()
  setTimeout(() => f.bot.emit('messagestr', '§aSố dư: §f1.000 §7xu'), 10)
  await f.instance.runBalanceCheck()
  assert.deepEqual(f.chats, ['/bal'])
  assert.equal(f.instance.balance, 1000)
  assert.ok(f.instance.balanceAt > 0)
  assert.equal(f.bot.listenerCount('messagestr'), 0, 'listener phải được gỡ sau check')
})

test('does not send /bal while the flow is running', async () => {
  const f = fixture()
  f.instance.flowRunning = true
  await f.instance.runBalanceCheck()
  assert.deepEqual(f.chats, [])
})

test('does not send /bal when mining is inactive', async () => {
  const f = fixture()
  f.instance.miningActive = false
  await f.instance.runBalanceCheck()
  assert.deepEqual(f.chats, [])
})

test('does not send /bal while a GUI window is open', async () => {
  const f = fixture()
  f.bot.currentWindow = { slots: [] }
  await f.instance.runBalanceCheck()
  assert.deepEqual(f.chats, [])
})

test('timeout without a number is a failed check and does not spam', async () => {
  const f = fixture({ responseTimeoutMs: 30 })
  setTimeout(() => f.bot.emit('messagestr', 'Lệnh này không có số dư'), 5)
  await f.instance.runBalanceCheck()
  assert.equal(f.instance.balance, null)
  assert.equal(f.instance._balFails, 1)
  assert.ok(f.logs.some(l => l.level === 'warn' && l.message.includes('balance')))
  assert.equal(f.bot.listenerCount('messagestr'), 0)
})

test('stalled balance warns via Discord-worthy log at threshold', async () => {
  const f = fixture()
  f.instance.balanceTracker.value = 1000
  f.instance.balanceTracker.flatStreak = 4
  setTimeout(() => f.bot.emit('messagestr', '1000 xu'), 5)
  await f.instance.runBalanceCheck()
  assert.equal(f.instance.balanceTracker.flatStreak, 5)
  const warn = f.logs.find(l => l.level === 'warn')
  assert.ok(warn && warn.message.includes('kẹt'), 'phải có log warn về tiền kẹt')
})

test('recoverAfterFlat triggers doRecovery when enabled', async () => {
  const f = fixture({ recoverAfterFlat: 2 })
  f.instance.balanceTracker.value = 1000
  f.instance.balanceTracker.flatStreak = 1
  setTimeout(() => f.bot.emit('messagestr', '1000 xu'), 5)
  await f.instance.runBalanceCheck()
  assert.deepEqual(f.recoveries, ['balance'])
})

test('stopMining clears the scheduler timer and pending wait', async () => {
  const f = fixture({ checkIntervalMinMs: 1000000, checkIntervalMaxMs: 1000000 })
  f.instance.startBalanceCheck()
  assert.ok(f.instance._balTimer, 'timer phải được hẹn')
  // Mô phỏng một check đang chờ response
  const pending = f.instance.runBalanceCheck()
  f.instance.stopBalanceCheck()
  assert.equal(f.instance._balTimer, null)
  assert.equal(f.instance._balWait, null)
  assert.equal(f.bot.listenerCount('messagestr'), 0)
  await pending
})

test('increased balance resets the streak and clears previous warnings', async () => {
  const f = fixture()
  f.instance.balanceTracker.value = 1000
  f.instance.balanceTracker.flatStreak = 7
  setTimeout(() => f.bot.emit('messagestr', '1500 xu'), 5)
  await f.instance.runBalanceCheck()
  assert.equal(f.instance.balanceTracker.flatStreak, 0)
  assert.equal(f.instance.balance, 1500)
  assert.ok(!f.logs.some(l => l.level === 'warn'))
})
// Task 3: config validation cho section balCheck
import { validateConfig } from '../src/configSchema.js'

function baseConfig (balCheck) {
  return { servers: [{ host: 'test', port: 25565 }], accounts: [{ username: 'a' }], balCheck }
}

test('valid balCheck config passes validation', () => {
  const problems = validateConfig(baseConfig({
    enabled: true, command: '/bal', checkIntervalMinMs: 30000, checkIntervalMaxMs: 60000,
    jitterMs: 5000, responseTimeoutMs: 10000, noGainAlertAfter: 5, recoverAfterFlat: 0, minChatGapMs: 3000
  }))
  assert.deepEqual(problems, [])
})

test('invalid balCheck values are rejected', () => {
  const problems = validateConfig(baseConfig({
    enabled: 'yes', command: '', checkIntervalMinMs: -5, recoverAfterFlat: 'abc'
  }))
  assert.ok(problems.some(p => p.includes('balCheck.enabled')))
  assert.ok(problems.some(p => p.includes('balCheck.command')))
  assert.ok(problems.some(p => p.includes('balCheck.checkIntervalMinMs')))
  assert.ok(problems.some(p => p.includes('balCheck.recoverAfterFlat')))
})

test('missing balCheck section stays valid (feature off by default)', () => {
  assert.deepEqual(validateConfig(baseConfig(undefined)), [])
})

// Fix sau self-review: cancel phải khác timeout (không log fail, không reschedule)
test('cancelled check neither logs failure nor reschedules', async () => {
  const f = fixture()
  const pending = f.instance.runBalanceCheck()
  f.instance.stopBalanceCheck()
  await pending
  assert.equal(f.instance._balFails, 0, 'cancel không được tính là fail')
  assert.ok(!f.logs.some(l => l.level === 'warn'), 'cancel không được log warn')
  assert.equal(f.instance._balTimer, null, 'cancel không được hẹn lại')
})

test('busy reschedule stops when the session is gone or mining was stopped manually', async () => {
  const stopped = fixture()
  stopped.instance.manuallyStopped = true
  await stopped.instance.runBalanceCheck()
  assert.equal(stopped.instance._balTimer, null)

  const offline = fixture()
  offline.instance.bot._client.ended = true
  await offline.instance.runBalanceCheck()
  assert.equal(offline.instance._balTimer, null)

  const manualMining = fixture()
  manualMining.instance.manualMiningStop = true
  await manualMining.instance.runBalanceCheck()
  assert.equal(manualMining.instance._balTimer, null)

  // Còn phiên sống + chỉ đang bận flow -> vẫn hẹn lại để thử tiếp
  const busy = fixture()
  busy.instance.flowRunning = true
  await busy.instance.runBalanceCheck()
  assert.ok(busy.instance._balTimer, 'bận flow thật sự thì phải thử lại sau')
  busy.instance.stopBalanceCheck()
})
