import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { writeConfigAtomic } from '../src/configStore.js'
import { lockVelocity, unlockVelocity } from '../src/velocity.js'
import { MiningBot, MiningManager } from '../src/botManager.js'

test('atomic config replaces complete JSON and removes temporary file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxmining-test-'))
  const file = path.join(dir, 'config.json')
  try {
    writeConfigAtomic(file, { value: 1 })
    writeConfigAtomic(file, { value: 2 })
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { value: 2 })
    assert.deepEqual(fs.readdirSync(dir), ['config.json'])
  } finally {
    fs.unlinkSync(file)
    fs.rmdirSync(dir)
  }
})

test('failed config write leaves runtime and account instances untouched', () => {
  const config = { servers: [{ host: 'test', port: 25565 }], accounts: [{ username: 'a', password: 'p' }] }
  const manager = Object.assign(Object.create(MiningManager.prototype), {
    config, configPath: path.join(os.tmpdir(), 'missing-boxmining-parent', 'config.json'),
    reconcileAccounts: () => assert.fail('must not reconcile before successful persistence')
  })
  assert.throws(() => manager.saveConfig({ flow: { hotbarSlot: 2 } }))
  assert.equal(manager.config, config)
})

test('velocity packet is modified before existing Mineflayer listeners run', () => {
  const client = new EventEmitter()
  const bot = { _client: client, entity: { id: 7 } }
  let velocity
  client.on('entity_velocity', packet => { velocity = { ...packet.velocity } })
  lockVelocity(bot)
  client.emit('entity_velocity', { entityId: 7, velocity: { x: 10, y: 20, z: 30 } })
  assert.deepEqual(velocity, { x: 0, y: 0, z: 0 })
  unlockVelocity(bot)
  assert.equal(client.listenerCount('entity_velocity'), 1)
})

test('three deaths in ten minutes enable two-minute rejoin backoff', () => {
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    flowGeneration: 0, deathTimes: [], deathCount: 0,
    log () {}, emitState () {}, stopRecoveryMonitor () {}, removeLookDownListeners () {},
    teardownBot () { this.bot = null }, scheduleReconnect () {}, reconnectConfig: { enabled: true }
  })
  for (let i = 0; i < 3; i++) {
    instance.bot = { clearControlStates () {} }
    instance.miningActive = true
    instance.deathReconnectPending = false
    instance.handleFarmDeath(instance.bot)
  }
  assert.equal(instance.deathCount, 3)
  assert.ok(instance.deathBackoffUntil - Date.now() > 119000)
})

test('server rejection watchdog clears farming state and requests recovery', () => {
  let recovered = 0
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    bot: {}, miningActive: true, recovery: { enabled: true },
    log () {}, doRecovery () { recovered++ }
  })
  instance.handleMiningMessage('autoclick disabled')
  assert.equal(instance.miningActive, false)
  assert.equal(recovered, 1)
})

test('null per-account flow explicitly removes overrides', () => {
  const manager = Object.assign(Object.create(MiningManager.prototype), {
    config: { servers: [{ host: 'test', port: 25565 }], accounts: [{ username: 'a', password: 'p', flow: { warpSlot: 20 } }] },
    bots: new Map(), log () {}, getState () { return this.config }
  })
  manager.saveConfig({ accounts: [{ username: 'a', password: '***', flow: null }] })
  assert.equal(manager.config.accounts[0].flow, undefined)
})

test('invalid reconnect types and invalid port are rejected', () => {
  const errors = MiningManager.prototype.validateConfig.call({}, {
    servers: [{ host: 'test', port: 70000 }], accounts: [{ username: 'a' }],
    reconnect: { enabled: 'false', delayMs: -1 }
  })
  assert.equal(errors.length, 3)
})
