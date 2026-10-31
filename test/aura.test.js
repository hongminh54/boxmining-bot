import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { enableAura, isAuraEnabledMessage } from '../src/aura.js'

function fixture () {
  const bot = new EventEmitter()
  const clicks = []
  const commands = []
  let valid = true
  bot.currentWindow = null
  bot.closeWindow = () => { bot.currentWindow = null }
  bot.clickWindow = async (...args) => {
    clicks.push(args)
    bot.emit('messagestr', 'Đã bật HƯ VÔ LUÂN (Cấp 2)')
  }
  const open = (name = 'ender_eye') => {
    const win = { slots: Array(81).fill(null), inventoryStart: 45 }
    win.slots[13] = { name }
    bot.currentWindow = win
    bot.emit('windowOpen', win)
    return win
  }
  const options = {
    isValid: () => valid,
    sendCommand: async command => { commands.push(command); open() },
    log: () => {},
    guiTimeoutMs: 70,
    confirmTimeoutMs: 70,
    retryDelayMs: 1
  }
  return { bot, clicks, commands, options, open, invalidate: () => { valid = false } }
}

function assertClean (bot) {
  for (const event of ['messagestr', 'windowOpen', 'end']) {
    assert.equal(bot.listenerCount(event), 0, event)
  }
}

test('accepts any aura level, color codes, whitespace and decomposed Unicode', () => {
  for (const text of [
    'Đã bật HƯ VÔ LUÂN (Cấp 1)',
    '[Aura] §aĐã bật HƯ VÔ LUÂN (Cấp 2)',
    'Đã bật HƯ VÔ LUÂN (Cấp 99)'.normalize('NFD'),
    'Đã  bật HƯ VÔ LUÂN'
  ]) assert.equal(isAuraEnabledMessage(text), true, text)
  for (const text of ['Đã tắt HƯ VÔ LUÂN (Cấp 2)', 'Đã bật aura khác', 'HƯ VÔ LUÂN']) {
    assert.equal(isAuraEnabledMessage(text), false, text)
  }
})

test('opens /aura, clicks slot 13 and catches immediate chat before continuing', async () => {
  const f = fixture()
  assert.equal(await enableAura(f.bot, f.options), true)
  assert.deepEqual(f.commands, ['/aura'])
  assert.deepEqual(f.clicks, [[13, 0, 0]])
  assert.equal(f.bot.currentWindow, null)
  assertClean(f.bot)
})

test('waits for slot data arriving after windowOpen', async () => {
  const f = fixture()
  f.options.sendCommand = async () => {
    const win = f.open('air')
    setTimeout(() => { win.slots[13] = { name: 'ender_eye' } }, 10)
  }
  assert.equal(await enableAura(f.bot, f.options), true)
  assert.equal(f.clicks.length, 1)
  assertClean(f.bot)
})

test('wrong item never gets clicked and retries are bounded', async () => {
  const f = fixture()
  let attempts = 0
  f.options.sendCommand = async () => { attempts++; f.open('diamond') }
  await assert.rejects(enableAura(f.bot, f.options), /sau 3 lần/)
  assert.equal(attempts, 3)
  assert.equal(f.clicks.length, 0)
  assertClean(f.bot)
})

test('missing GUI fails without clicking', async () => {
  const f = fixture()
  f.options.sendCommand = async () => {}
  await assert.rejects(enableAura(f.bot, f.options), /sau 3 lần/)
  assert.equal(f.clicks.length, 0)
  assertClean(f.bot)
})

test('missing confirmation fails without clicking a second time', async () => {
  const f = fixture()
  f.bot.clickWindow = async (...args) => { f.clicks.push(args) }
  await assert.rejects(enableAura(f.bot, f.options), /không nhận được chat/)
  assert.equal(f.clicks.length, 1)
  assertClean(f.bot)
})

test('disconnect cancels confirmation and cleans up listeners', async () => {
  const f = fixture()
  f.bot.clickWindow = async () => { f.invalidate(); f.bot.emit('end') }
  assert.equal(await enableAura(f.bot, f.options), false)
  assertClean(f.bot)
})

test('flow invalidation cancels an outstanding GUI wait', async () => {
  const f = fixture()
  f.options.sendCommand = async () => { f.invalidate() }
  assert.equal(await enableAura(f.bot, f.options), false)
  assertClean(f.bot)
})

test('command or click errors clean up listeners and the aura window', async () => {
  for (const operation of ['sendCommand', 'clickWindow']) {
    const f = fixture()
    const fail = async () => { throw new Error('test failure') }
    if (operation === 'sendCommand') f.options.sendCommand = fail
    else f.bot.clickWindow = fail
    await assert.rejects(enableAura(f.bot, f.options), /test failure/)
    assert.equal(f.bot.currentWindow, null)
    assertClean(f.bot)
  }
})
