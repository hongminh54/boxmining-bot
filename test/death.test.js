import test from 'node:test'
import assert from 'node:assert/strict'
import { MiningBot } from '../src/botManager.js'

function fixture () {
  const calls = []
  const bot = {
    pathfinder: { stop: () => calls.push('path-stop') },
    clearControlStates: () => calls.push('clear-controls')
  }
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    bot,
    miningActive: true,
    recoveryRunning: false,
    flowRunning: false,
    online: true,
    manuallyStopped: false,
    manualMiningStop: false,
    deathReconnectPending: false,
    flowGeneration: 4,
    reconnectConfig: { enabled: true },
    stopRecoveryMonitor: () => calls.push('monitor-stop'),
    removeLookDownListeners: () => calls.push('look-stop'),
    log: () => {},
    emitState: () => calls.push('state'),
    teardownBot () { calls.push('teardown'); this.bot = null },
    scheduleReconnect: () => calls.push('reconnect')
  })
  return { instance, bot, calls }
}

test('farm death cancels current flow and disconnects before scheduling one reconnect', () => {
  const { instance, bot, calls } = fixture()
  instance.handleFarmDeath(bot)
  assert.equal(instance.flowGeneration, 5)
  assert.equal(instance.deathReconnectPending, true)
  assert.equal(instance.miningActive, false)
  assert.equal(instance.online, false)
  assert.equal(instance.lastFlowStep, 'death-reconnect')
  assert.deepEqual(calls, ['monitor-stop', 'look-stop', 'path-stop', 'clear-controls', 'teardown', 'reconnect', 'state'])
  instance.handleFarmDeath(bot)
  assert.equal(calls.filter(call => call === 'reconnect').length, 1)
})

test('death during farm recovery also reconnects', () => {
  const { instance, bot, calls } = fixture()
  instance.miningActive = false
  instance.recoveryRunning = true
  instance.handleFarmDeath(bot)
  assert.equal(instance.recoveryRunning, false)
  assert.ok(calls.includes('reconnect'))
})

test('ignores deaths outside farming, manual stops and stale connections', () => {
  for (const mode of ['idle', 'manual-stop', 'manual-mining-stop', 'stale', 'pending']) {
    const { instance, bot, calls } = fixture()
    if (mode === 'idle') instance.miningActive = false
    if (mode === 'manual-stop') instance.manuallyStopped = true
    if (mode === 'manual-mining-stop') instance.manualMiningStop = true
    if (mode === 'pending') instance.deathReconnectPending = true
    instance.handleFarmDeath(mode === 'stale' ? {} : bot)
    assert.deepEqual(calls, [], mode)
    assert.equal(instance.flowGeneration, 4)
  }
})

test('pending death invalidates flow even before connection teardown', () => {
  const { instance } = fixture()
  assert.equal(instance.isBotValid(4), true)
  instance.deathReconnectPending = true
  assert.equal(instance.isBotValid(4), false)
})

test('manual Stop prevents scheduling a reconnect', () => {
  const { instance } = fixture()
  instance.manuallyStopped = true
  instance.reconnectConfig = { enabled: true }
  MiningBot.prototype.scheduleReconnect.call(instance)
  assert.equal(instance.reconnectTimer, undefined)
})

test('action abort tears down once and resets transient state without counting a death', () => {
  const { instance, calls } = fixture()
  Object.assign(instance, {
    flowRunning: true, dailyActive: true, recoveryAttempts: 5,
    miningConfirmedAt: 123, lastMineChatAt: 123, lastChatAt: 123,
    farmingSince: 123, driftStreak: 4, recoveryBackoffUntil: Date.now() + 600000,
    deathCount: 2
  })
  instance.abortFlow(4, 'warp click failed')
  instance.abortFlow(4, 'late error')
  assert.equal(instance.flowGeneration, 5)
  assert.equal(instance.flowRunning, false)
  assert.equal(instance.dailyActive, false)
  assert.equal(instance.lastFlowStep, 'error-reconnect')
  assert.equal(instance.lastError, 'warp click failed')
  assert.equal(instance.deathCount, 2)
  assert.equal(instance.recoveryAttempts, 0)
  assert.equal(instance.miningConfirmedAt, 0)
  assert.equal(instance.lastMineChatAt, 0)
  assert.equal(instance.lastChatAt, 0)
  assert.equal(instance.farmingSince, null)
  assert.equal(instance.recoveryBackoffUntil, 0)
  assert.deepEqual(calls, ['monitor-stop', 'look-stop', 'path-stop', 'clear-controls', 'teardown', 'reconnect', 'state'])
})

test('recovery requests disconnect instead of moving or restarting flow in place', async () => {
  for (const type of ['look', 'move', 'tool']) {
    const { instance, calls } = fixture()
    instance.runFlow = () => assert.fail('must not run flow on the old connection')
    instance.moveToTarget = () => assert.fail('must not move on the old connection')
    await instance.doRecovery(type)
    assert.equal(instance.bot, null)
    assert.equal(instance.lastDisconnectReason, `recovery required: ${type}`)
    assert.equal(calls.filter(call => call === 'reconnect').length, 1)
  }
})

test('stale failures and manually stopped sessions cannot reset a connection', () => {
  for (const mode of ['stale', 'manual-stop', 'pending']) {
    const { instance, bot, calls } = fixture()
    if (mode === 'manual-stop') instance.manuallyStopped = true
    if (mode === 'pending') instance.deathReconnectPending = true
    instance.resetFlowConnection(mode === 'stale' ? {} : bot, 'late error')
    assert.deepEqual(calls, [])
  }
})

test('flow exception disconnects instead of leaving an idle online bot', async () => {
  const { instance, calls } = fixture()
  instance.flow = { loginCommands: ['/login test'], commandDelayMs: 0 }
  instance.safeChat = async () => { throw new Error('command failed') }
  await instance.runFlow()
  assert.equal(instance.bot, null)
  assert.equal(instance.flowRunning, false)
  assert.equal(instance.lastError, 'flow error: command failed')
  assert.equal(calls.filter(call => call === 'reconnect').length, 1)
})

test('reconnect scheduling is idempotent while a timer already exists', () => {
  const { instance } = fixture()
  instance.reconnectTimer = { existing: true }
  instance.reconnectAttempts = 1
  MiningBot.prototype.scheduleReconnect.call(instance)
  assert.equal(instance.reconnectAttempts, 1)
  assert.deepEqual(instance.reconnectTimer, { existing: true })
})
