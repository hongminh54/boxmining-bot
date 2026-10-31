import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MiningBot, MiningManager } from '../src/botManager.js'
import { redactSecrets } from '../src/secrets.js'

function miningFixture () {
  const bot = new EventEmitter()
  bot.entity = {}
  bot.setQuickBarSlot = () => {}
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    bot, flow: {}, flowGeneration: 1, miningActive: false,
    recovery: { enabled: true }, lastMessage: '', manager: { emit () {} },
    log () {}, emitState () {}, startRecoveryMonitor () {},
    safeChat: async () => bot.emit('messagestr', 'Đã bật autoclick regen. Gõ lại /autoclick để tắt.')
  })
  return { bot, instance }
}

test('farm captures immediate server confirmation and cleans listeners', async () => {
  const { instance, bot } = miningFixture()
  assert.equal(await instance.startMining(1), true)
  assert.equal(instance.miningActive, true)
  assert.equal(bot.listenerCount('messagestr'), 0)
  assert.equal(bot.listenerCount('end'), 0)
})

test('confirmation timeout never marks farming active', async () => {
  const { instance } = miningFixture()
  instance.safeChat = async () => {}
  const original = instance.waitForMiningConfirm
  instance.waitForMiningConfirm = function (_, gen) { return original.call(this, 20, gen) }
  assert.equal(await instance.startMining(1), false)
  assert.equal(instance.miningActive, false)
  assert.equal(instance.lastMiningResult, 'timeout')
})

test('success containing toggle instructions never triggers recovery', () => {
  const { instance } = miningFixture()
  instance.miningActive = true
  instance.doRecovery = () => assert.fail('unexpected recovery')
  instance.handleMiningMessage('Đã bật autoclick regen. Gõ lại /autoclick để tắt.')
})

test('explicit rejection clears farm state, manual mining stop blocks recovery', async () => {
  const { instance } = miningFixture()
  instance.miningActive = true
  instance.manualMiningStop = true
  instance.handleMiningMessage('Đã tắt autoclick')
  assert.equal(instance.miningActive, false)
  await instance.doRecovery('look')
  assert.equal(instance.recoveryRunning, undefined)
})

test('cancelled confirmation never reuses an earlier success', async () => {
  const { instance, bot } = miningFixture()
  instance.miningConfirmedAt = Date.now()
  const waiting = instance.waitForMiningConfirm(500, 1)
  instance.flowGeneration++
  assert.equal(await waiting, false)
  assert.equal(bot.listenerCount('messagestr'), 0)
})

test('Stop All cancels remaining batch starts', async () => {
  const started = []
  const manager = Object.assign(Object.create(MiningManager.prototype), {
    config: { accounts: [{}, {}] }, bots: new Map(),
    startBot: index => started.push(index), getState: () => ({})
  })
  const pending = manager.startAll()
  manager.stopAll()
  await pending
  assert.deepEqual(started, [1])
})

test('removing first account preserves second account secret and flow by username', () => {
  const manager = Object.assign(Object.create(MiningManager.prototype), {
    config: { servers: [{ host: 'example', port: 25565 }], accounts: [
      { username: 'first', password: 'one', flow: { warpSlot: 16 } },
      { username: 'second', password: 'two', flow: { warpSlot: 20 } }
    ] }, bots: new Map(), log () {}, getState () { return this.config }
  })
  manager.saveConfig({ accounts: [{ username: 'second', password: '***' }] })
  assert.equal(manager.config.accounts[0].password, 'two')
  assert.equal(manager.config.accounts[0].flow.warpSlot, 20)
})

test('changed or removed account instances are stopped and removed', () => {
  let stopped = 0
  const manager = Object.assign(Object.create(MiningManager.prototype), {
    bots: new Map([[1, { username: 'first', password: 'one', auth: 'offline', stop () { stopped++ } }]])
  })
  manager.reconcileAccounts({ accounts: [{ username: 'second', password: 'two' }] })
  assert.equal(stopped, 1)
  assert.equal(manager.bots.size, 0)
})

test('renaming an account retains its own password using original username', () => {
  const manager = Object.assign(Object.create(MiningManager.prototype), {
    config: { servers: [{ host: 'example', port: 25565 }], accounts: [{ username: 'old', password: 'own-secret' }] },
    bots: new Map(), log () {}, getState () { return this.config }
  })
  manager.saveConfig({ accounts: [{ username: 'new', originalUsername: 'old', password: '***' }] })
  assert.equal(manager.config.accounts[0].password, 'own-secret')
  assert.equal(manager.config.accounts[0].username, 'new')
})

test('bot log and chat never expose login credentials', () => {
  const messages = []
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    username: 'a', chatLog: [], manager: { log: (_, message) => messages.push(message), emit () {} }
  })
  instance.log('chat: /login private')
  instance.pushChat('/login private', 'out')
  assert.ok(!JSON.stringify(messages).includes('private'))
  assert.ok(!JSON.stringify(instance.chatLog).includes('private'))
})

test('login credentials are redacted in outbound chat and client config', () => {
  assert.equal(redactSecrets('chat: /login sensitive'), 'chat: /login [REDACTED]')
  assert.equal(redactSecrets('/register one two'), '/register [REDACTED]')
  const result = MiningManager.prototype.sanitizeConfigForClient.call({}, {
    flow: { loginCommands: ['/login sensitive'] },
    accounts: [{ username: 'a', password: 'secret', flow: { loginCommands: ['/login private'] } }]
  })
  assert.ok(!JSON.stringify(result).includes('sensitive'))
  assert.ok(!JSON.stringify(result).includes('private'))
  assert.equal(result.accounts[0].password, '***')
})
